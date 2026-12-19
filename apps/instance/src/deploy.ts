// Deploying an app: the instance provisions everything in the app's namespace, builds the repo in
// a throwaway Container that holds none of the instance's credentials, and uploads the Worker with
// only that app's bindings. Each step reports itself on the run, which the app's page shows.

import { readConfig, names, ownMail, previewAddress, zoneFor, type App, type Placed, type Sender, type Target, type Features } from "./apps.ts";
import { Cloudflare, CloudflareFailure, SetupError, type Zone } from "./cloudflare.ts";
import { deleteOrEmpty, expiring, keep, type EmptyingStore } from "./emptying.ts";
import { MACHINE_FIX, machineProblem, NO_APPLICATION } from "./machine.ts";
import { GitHubRepo, type GitHubApp } from "./github.ts";
import { ident, Neon, placement, query, QueryRefused, type Branch } from "./neon.ts";
import { DomainLimit, Resend, type MailDomain } from "./resend.ts";

export interface Run {
  id: string;
  app: string;
  kind: "deploy" | "cleanup";
  target: Target;
  ref: string;
  commit?: string;
  by: string;
  state: "queued" | "running" | "done" | "failed";
  done: string[];
  warnings: string[];
  error?: string;
  // The build's last lines, when the build stopped it.
  log?: string[];
  url?: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

// One build machine, started for one run and destroyed after it.
export interface Builder {
  fetch(request: Request): Promise<Response>;
  destroy(): Promise<void>;
}

export interface DeployEnv {
  account: string;
  // The instance's own Worker, whose build machine is checked before one is started.
  script?: string;
  // Where the instance answers, for the links it puts on commits.
  host: string;
  cf: Cloudflare;
  neon?: Neon;
  resend?: Resend;
  github?: GitHubApp;
  builder: (run: string) => Builder;
  // The app's own secrets, as its admins set them.
  appSecrets: Record<string, string>;
  // What this instance made, by "hyperdrive:<name>", "bucket:<name>" or "maildomain:<name>"; nothing else is deleted.
  owned: { has(resource: string): Promise<boolean>; set(resource: string, owned: boolean): Promise<void> };
  // File buckets removing an app left to delete once empty.
  emptying: EmptyingStore;
  // Every app as stored, to find which send from a sending domain.
  apps: () => Promise<App[]>;
  sender: { get(): Promise<Sender | undefined>; set(sender: Sender | undefined): Promise<void> };
  fetcher: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}

export const BACKUP_PREFIX = "backup-";
export const BACKUPS_KEPT = 3;
export const PREVIEW_FILES_DAYS = 14;
export const VERIFY_WAIT_MS = 2 * 60_000;
export const UNGENERATED = "The app's schema has changes with no migration. Run `npx @celsoft/platform db generate` in the app's repo, review the SQL in drizzle/, commit it, and deploy again.";

export const dnsComment = (app: string) => `managed by @celsoft/platform for ${app}`;
const DNS_COMMENT = dnsComment("");
// A sending key sends only from its own domain, so its name says which.
const sendKeyName = (hostname: string, domain: string) => `platform ${hostname} from ${domain}`;
const keyFor = (name: string, hostname: string) => name === `platform ${hostname}` || name.startsWith(`platform ${hostname} from `);
const ownedDomain = (name: string) => `maildomain:${name}`;

class Reporter {
  constructor(
    readonly run: Run,
    private readonly save: (run: Run) => Promise<void>,
  ) {}

  async done(line: string) {
    this.run.done.push(line);
    await this.save(this.run);
  }

  async warn(line: string) {
    this.run.warnings.push(line);
    await this.save(this.run);
  }
}

export interface Outcome {
  // What changed in the app's record.
  patch: Partial<App>;
}

// A deploy runs as steps, each in a Durable Object alarm of its own: an alarm may run only 15
// minutes, which a cold machine and a slow build together can come near. A step cut off at that
// limit is tried again, up to STEP_TRIES times, and each step is safe to run again: the machine
// answers a step it was already asked for with the answer it has, or will have.
export const STEP_TRIES = 3;

// What a step learns for those after it. It holds the generated secrets, so it is kept beside the
// run, never on it. It names the database's Neon project and branch, never its address: each step
// that needs the address reads it from Neon.
export interface Carry {
  features?: Features;
  config?: string;
  generated?: Record<string, string>;
  email?: { vars: Record<string, string>; sending?: string | undefined };
  database?: { project: string; branch: string; hyperdrive: string; forgetKeys: boolean; placement?: string | undefined };
  built?: Built;
}

// Where a run is: the step it is on, how many times that step was tried, what earlier steps
// carry, and what the run made so far, which the caller keeps on the app however the run ends.
export interface Progress {
  step: number;
  tries: number;
  // How many times the run started over on a new machine after its machine was shut down.
  restarts?: number;
  carry: Carry;
  patch: Partial<App>;
}

interface Step {
  env: DeployEnv;
  app: Placed;
  run: Run;
  say: Reporter;
  carry: Carry;
  patch: Partial<App>;
  source: GitHubRepo;
  n: ReturnType<typeof names>;
  hostname: string;
}

const STEPS: { what: string; run: (s: Step) => Promise<void> }[] = [
  { what: "Preparing the app's address, email, database and files", run: prepare },
  { what: "Starting the build machine", run: startMachine },
  { what: "The build", run: build },
  { what: "Migrating the database", run: migrate },
  { what: "Uploading the Worker", run: upload },
  { what: "Serving the app", run: serve },
];
const MACHINE_STEP = 1;
const LAST_STEP = STEPS.length - 1;

// Runs a run's step, by its progress; true when steps remain.
export async function runStep(env: DeployEnv, app: Placed, run: Run, save: (run: Run) => Promise<void>, progress: Progress): Promise<boolean> {
  if (run.kind === "deploy") return deployStep(env, app, run, save, progress);
  if (progress.tries > STEP_TRIES) throw new SetupError(`Cleaning up was cut off ${STEP_TRIES} times; clean up again.`);
  Object.assign(progress.patch, (await cleanup(env, app, run, save)).patch);
  return false;
}

async function deployStep(env: DeployEnv, app: Placed, run: Run, save: (run: Run) => Promise<void>, progress: Progress): Promise<boolean> {
  const say = new Reporter(run, save);
  const target = run.target;
  const hostname = target.kind === "prod" ? app.address : previewAddress(target.pr, app.address);
  const source = new GitHubRepo(app.repo.owner, app.repo.name, env.github, env.fetcher);
  const step = STEPS[progress.step]!;
  try {
    if (progress.tries > STEP_TRIES) throw new SetupError(`${step.what} was cut off ${STEP_TRIES} times, each at the 15 minutes a step may run; deploy again.`);
    if (progress.tries > 1) await say.done(`${step.what} was cut off; trying it again.`);
    try {
      await step.run({ env, app, run, say, carry: progress.carry, patch: progress.patch, source, n: names(app.name, target), hostname });
    } catch (error) {
      if (!(error instanceof MachineStopped)) throw error;
      const restarts = (progress.restarts ?? 0) + 1;
      if (restarts > STEP_TRIES) throw new SetupError(`The build machine was shut down ${STEP_TRIES} times, the last during this step (${error.message}); deploy again.`);
      await env.builder(run.id).destroy().catch(() => undefined);
      progress.restarts = restarts;
      await say.done(`${step.what}: the build machine was shut down (${error.message}), as when Cloudflare replaces it with a new version; starting a new one and building again.`);
      // The caller goes on to the step after this one: starting the machine.
      progress.step = MACHINE_STEP - 1;
      return true;
    }
    return progress.step < LAST_STEP;
  } catch (error) {
    if (run.commit) await source.status(run.commit, "failure", error instanceof Error ? error.message : "The deploy failed", `https://${env.host}/admin/apps/${app.name}`).catch(() => undefined);
    if (progress.step >= MACHINE_STEP) {
      await env.builder(run.id).destroy().catch(() => undefined);
      await env.builder(migrateMachine(run.id)).destroy().catch(() => undefined);
    }
    const database = progress.carry.database;
    if (database && env.neon) await deleteRunRoles(env.neon, database.project, database.branch).catch(() => undefined);
    throw error;
  }
}

// A whole deploy at once, as the tests run it. What it made goes into patch as it is made, so the
// caller keeps it even when a later step fails.
export async function deploy(env: DeployEnv, app: Placed, run: Run, save: (run: Run) => Promise<void>, patch: Partial<App> = {}): Promise<Outcome> {
  const progress: Progress = { step: 0, tries: 1, carry: {}, patch };
  while (await deployStep(env, app, run, save, progress)) progress.step++;
  return { patch };
}

async function prepare({ env, app, run, say, carry, patch, source, n, hostname }: Step): Promise<void> {
  const { cf, account } = env;
  const target = run.target;
  const commit = run.commit ?? (await source.commit(run.ref));
  run.commit = commit;
  await say.done(`Deploying ${app.repo.owner}/${app.repo.name} at ${run.ref} (${commit.slice(0, 7)}) to ${hostname}.`);
  await source.status(commit, "pending", `Deploying to ${hostname}`, `https://${env.host}/admin/apps/${app.name}`).catch(() => undefined);

  const path = app.dir ? `${app.dir}/platform.jsonc` : "platform.jsonc";
  const text = await source.file(path, commit);
  if (text === undefined) throw new SetupError(`${path} is not in the repo at ${commit.slice(0, 7)}.`);
  const config = readConfig(text, app.name, hostname);
  for (const w of config.warnings) await say.warn(w);
  const f = config.features;
  carry.features = f;
  carry.config = config.text;

  const missingSecrets = f.secrets.filter((s) => !env.appSecrets[s]);
  if (missingSecrets.length) throw new SetupError(`The app needs ${missingSecrets.join(", ")}; set ${missingSecrets.length === 1 ? "it" : "them"} under the app's Secrets, then deploy again.`);

  await checkAddress(env, app.zone, hostname, n.worker, target.kind === "prod" ? app.takeOver : undefined);
  await say.done(`${hostname} is free for this app.`);

  const existing = await cf.script(account, n.worker);
  const workerSecrets = existing ? (await cf.secrets(account, n.worker)).map((s) => s.name) : [];
  const generated: Record<string, string> = {};
  if (f.auth && !workerSecrets.includes("BETTER_AUTH_SECRET")) generated.BETTER_AUTH_SECRET = randomSecret();

  // Email first: a sending domain Resend has no room for stops the run before anything changes.
  const email = f.email ? await prepareEmail(env, app, f, target, hostname, workerSecrets, say) : { vars: {}, generated: {} };
  Object.assign(generated, email.generated);
  carry.email = { vars: email.vars, sending: "sending" in email ? email.sending : undefined };
  carry.generated = generated;

  if (f.database) {
    const made = await prepareDatabase(env, app, target, say, patch);
    const hyperdrive = await ensureHyperdrive(env, n.hyperdrive, await env.neon!.connectionUri(made.project, made.branch), say);
    carry.database = { project: made.project, branch: made.branch, hyperdrive, forgetKeys: made.copied || Boolean(generated.BETTER_AUTH_SECRET), placement: placement(made.region) };
  }

  if (f.files) await ensureBucket(env, n.bucket, target.kind === "preview", say);
}

// The build: nothing in the machine can reach anything but this app.
async function startMachine({ env, run, say, source }: Step): Promise<void> {
  const builder = env.builder(run.id);
  await started(env, builder, say);
  await machineStep(builder, run, "The build", "/source", await source.tarball(run.commit!));
  await say.done("The build machine has the source.");
}

async function build({ env, app, run, say, carry }: Step): Promise<void> {
  const built = await machineStep<Built>(env.builder(run.id), run, "The build", "/build", JSON.stringify({ config: carry.config, dir: app.dir, ...app.build }));
  await say.done(`Built with ${built.manager} and @celsoft/platform ${built.framework}.`);
  if (!built.upToDate) throw new SetupError(UNGENERATED);
  carry.built = built;
}

// The migrations run on a machine of their own, fresh for each try, that never ran the app's
// install, build or tests: the build machine never holds the database's address. The machine logs
// in as a role made for this run alone, deleted when the step ends.
async function migrate({ env, app, run, say, carry, source, n }: Step): Promise<void> {
  const database = carry.database;
  if (!database) return;
  const built = carry.built!;
  const machine = env.builder(migrateMachine(run.id));
  await machine.destroy().catch(() => undefined);
  const access = await runAccess(env, database.project, database.branch, run, { id: database.hyperdrive, name: n.hyperdrive }, say);
  try {
    await started(env, machine, say);
    const dir = app.dir ? `?dir=${encodeURIComponent(app.dir)}` : "";
    await machineStep(machine, run, "Migrating", `/migrations${dir}`, await source.tarball(run.commit!));
    const input = { framework: built.framework, drizzle: built.drizzle, config: carry.config, points: built.points ?? {}, uri: access.uri, forgetKeys: database.forgetKeys };
    await machineStep(machine, run, "Migrating", "/migrate", JSON.stringify(input));
  } finally {
    await machine.destroy().catch(() => undefined);
    await access.end();
  }
  await say.done(`Migrated the database${database.forgetKeys ? ", forgetting signing keys this Worker cannot read" : ""}, on a machine that never built the app.`);
}

// A run cut off before deleting its role left it behind, this run's own included, as on a retry.
async function deleteRunRoles(neon: Neon, project: string, branch: string): Promise<void> {
  for (const r of await neon.roles(project, branch)) if (r.name.startsWith(RUN_ROLE_PREFIX)) await neon.deleteRole(project, branch, r.name);
}

export const migrateMachine = (run: string) => `${run}:migrate`;
export const RUN_ROLE_PREFIX = "platform_run_";
export const runRole = (run: string) => `${RUN_ROLE_PREFIX}${run.replace(/[^A-Za-z0-9]/g, "").slice(0, 40).toLowerCase()}`;

// The address the migrate machine is given, and what ends it. A role made for this run is granted
// the owner's role and acts as it from logging in, so what migrations make is the owner's; deleting
// it ends the address, and the site's own address never changes. Should the database refuse that
// grant, the owner's address is used and its password changed after, then given to Hyperdrive.
async function runAccess(env: DeployEnv, project: string, branch: string, run: Run, hyperdrive: { id: string; name: string }, say: Reporter): Promise<{ uri: string; end: () => Promise<void> }> {
  const neon = env.neon!;
  const owner = await neon.connectionUri(project, branch);
  const ownerName = decodeURIComponent(new URL(owner).username);
  const name = runRole(run.id);
  await deleteRunRoles(neon, project, branch);
  const role = await neon.createRole(project, branch, name);
  try {
    await query(env.fetcher, owner, `grant ${ident(ownerName)} to ${ident(name)}`);
    await query(env.fetcher, owner, `alter role ${ident(name)} set role to ${ident(ownerName)}`);
  } catch (error) {
    await neon.deleteRole(project, branch, name);
    if (!(error instanceof QueryRefused)) throw error;
    await say.warn(`The database would not let a role made for this run act as ${ownerName} (${error.message}), so the migrations used ${ownerName}'s own address, whose password is changed once they end.`);
    return { uri: owner, end: () => newOwnerPassword(env, project, branch, ownerName, hyperdrive, say) };
  }
  const uri = new URL(owner);
  uri.username = name;
  uri.password = role.password ?? "";
  return { uri: uri.toString(), end: () => neon.deleteRole(project, branch, name) };
}

// The site's new database connections fail from the password's change until Hyperdrive has the new one.
async function newOwnerPassword(env: DeployEnv, project: string, branch: string, role: string, hyperdrive: { id: string; name: string }, say: Reporter): Promise<void> {
  const neon = env.neon!;
  const started = env.now().getTime();
  await neon.resetPassword(project, branch, role);
  await env.cf.saveHyperdrive(env.account, hyperdrive.id, hyperdrive.name, await neon.connectionUri(project, branch));
  await say.done(`Changed ${role}'s password and gave Hyperdrive the new one; the site's new database connections failed for ${((env.now().getTime() - started) / 1000).toFixed(1)} seconds.`);
}

async function upload({ env, run, say, carry, n, hostname }: Step): Promise<void> {
  const { cf, account } = env;
  const builder = env.builder(run.id);
  const step = <T>(path: string, body?: BodyInit) => machineStep<T>(builder, run, "The build", path, body);
  const f = carry.features!;
  const built = carry.built!;
  const bundle = await step<Bundle>("/bundle");
  await say.done(`Bundled the Worker (${Math.round(bundle.modules.reduce((sum, m) => sum + (m.content.length * 3) / 4, 0) / 1024)} KB).`);

  let assetsJwt: string | undefined;
  const files = Object.keys(bundle.assets.manifest).length;
  if (built.wrangler.assets) {
    const session = await cf.assetsSession(account, n.worker, bundle.assets.manifest);
    assetsJwt = session.jwt;
    if (session.buckets?.length) assetsJwt = (await step<{ jwt: string }>("/upload", JSON.stringify({ account, jwt: session.jwt, buckets: session.buckets }))).jwt;
    await say.done(`Uploaded ${session.buckets?.flat().length ?? 0} of ${files} static files; the rest were unchanged.`);
  }

  const vars: Record<string, string> = {
    APP_URL: `https://${hostname}`,
    TRACE: run.target.kind === "preview" ? "on" : "sample",
    DEPLOY_TARGET: run.target.kind === "prod" ? "production" : "preview",
    DEPLOY_AT: env.now().toISOString(),
    DEPLOY_COMMIT: run.commit!,
    DEPLOY_BRANCH: run.ref,
    ...carry.email?.vars,
    ...(f.files && n.filesPrefix ? { FILES_PREFIX: n.filesPrefix } : {}),
  };
  const form = await scriptForm({
    worker: n.worker,
    wrangler: built.wrangler,
    bundle,
    vars,
    hyperdrive: carry.database?.hyperdrive,
    bucket: f.files ? n.bucket : undefined,
    secrets: { ...env.appSecrets, ...carry.generated },
    assetsJwt,
    migrationTag: (await cf.script(account, n.worker))?.migration_tag,
    placement: carry.database?.placement,
  });
  await cf.uploadScript(account, n.worker, form);
  await say.done(`Uploaded the Worker ${n.worker} with only this app's bindings.`);
  await builder.destroy().catch(() => undefined);
}

async function serve({ env, app, run, say, carry, patch, source, n, hostname }: Step): Promise<void> {
  const { cf, account } = env;
  const target = run.target;
  await cf.setWorkersDev(account, n.worker, false);
  const attached = (await cf.domains(account, hostname)).filter((d) => d.hostname === hostname);
  const held = target.kind === "prod" ? attached.find((d) => d.service === app.takeOver) : undefined;
  if (held) await takeAddress(env, hostname, held, n.worker, app.zone.id, say);
  else if (!attached.some((d) => d.service === n.worker)) await cf.attachDomain(account, hostname, n.worker, app.zone.id);
  await say.done(`https://${hostname} serves the app.`);
  run.url = `https://${hostname}`;
  await source.status(run.commit!, "success", `Deployed to ${hostname}`, run.url).catch(() => undefined);
  if (target.kind === "prod") {
    if (app.takeOver) patch.tookOver = [...(app.tookOver ?? []).filter((t) => t.worker !== app.takeOver), { worker: app.takeOver, address: hostname }];
    patch.deployed = { ref: run.ref, commit: run.commit!, at: env.now().toISOString() };
    const sending = carry.email?.sending;
    if (sending !== app.sending) patch.sending = sending;
    for (const old of app.moved ?? []) if (old.address !== app.address) await retireAddress(env, app, old, sending, say);
    if (app.sending) await releaseDomain(env, app.sending, app.name, sending, say);
    if (app.moved) patch.moved = undefined;
    if (app.takeOver) patch.takeOver = undefined;
  } else if (!app.previews.includes(target.pr)) patch.previews = [...app.previews, target.pr];
}

// Moves an address from the Worker serving it to this app's without leaving it unserved: the app's
// Worker is attached first, and only when Cloudflare will not attach a hostname another Worker holds
// is the old one detached first, and put back if attaching the app's then fails.
async function takeAddress(env: DeployEnv, hostname: string, held: { id: string; service: string; zone_id: string }, worker: string, zone: string, say: Reporter): Promise<void> {
  const { cf, account } = env;
  try {
    await cf.attachDomain(account, hostname, worker, zone);
  } catch (error) {
    if (!(error instanceof CloudflareFailure)) throw error;
    await cf.detachDomain(account, held.id);
    try {
      await cf.attachDomain(account, hostname, worker, zone);
    } catch (failed) {
      await cf.attachDomain(account, hostname, held.service, held.zone_id);
      throw new SetupError(`Could not attach ${hostname} to this app (${(failed as Error).message}); the Worker ${held.service} serves it again.`);
    }
  }
  for (const d of await cf.domains(account, hostname)) if (d.hostname === hostname && d.service === held.service) await cf.detachDomain(account, d.id);
  await say.done(`Took ${hostname} over from the Worker ${held.service}, which no longer serves it.`);
}

// A machine can take minutes to start, more so just after the instance is deployed, when
// Cloudflare is still placing its image: wait for it to answer before the first step.
async function started(env: DeployEnv, machine: Builder, say: Reporter): Promise<void> {
  if (env.script) {
    const found = await machineProblem(env.cf, env.account, env.script);
    if (found?.missing) throw new SetupError(found.problem);
  }
  const deadline = env.now().getTime() + 6 * 60_000;
  let said = false;
  for (;;) {
    // A machine still starting can leave a request unanswered, so each ask gets its own limit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silent = new Promise<Response>((done) => (timer = setTimeout(() => done(new Response("no answer in 45 seconds", { status: 504 })), 45_000)));
    const asked = machine.fetch(new Request("http://builder/start")).catch((error: unknown) => new Response(String(error), { status: 503 }));
    const response = await Promise.race([asked, silent]).finally(() => clearTimeout(timer));
    if (response.ok) return;
    const text = await response.text().catch(() => "");
    if (text.includes(NO_APPLICATION)) throw new SetupError(`This instance has no build machine: Cloudflare said "${text.slice(0, 200)}". ${MACHINE_FIX}`);
    if (env.now().getTime() >= deadline) throw new SetupError(`The machine did not start in 6 minutes (${response.status}${text ? `: ${text.slice(0, 400)}` : ""}); deploy again.`);
    if (!said) await say.done("Waiting for the machine to start.");
    said = true;
    await env.sleep(10_000);
  }
}

// The machine a step ran on was shut down, or is gone, so the run starts over on a new one.
export class MachineStopped extends SetupError {}

// One step on a machine; what it logged before failing goes on the run.
export async function machineStep<T>(machine: Builder, run: Run, what: string, path: string, body?: BodyInit): Promise<T> {
  // A streamed body must say it is sent before the answer starts.
  const init = { method: "POST", ...(body === undefined ? {} : { body }), ...(body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit;
  const response = await machine.fetch(new Request(`http://builder${path}`, init)).catch((error: unknown) => {
    throw new MachineStopped(`the machine stopped answering: ${error instanceof Error ? error.message : String(error)}`);
  });
  // Cloudflare, not the machine's server, answers for a machine that is gone, never in JSON.
  const result = (await response.json().catch(() => ({ error: `the machine answered ${response.status}`, stopped: response.status >= 500 }))) as T & { error?: string; log?: string[]; stopped?: boolean };
  if (result.stopped) throw new MachineStopped(result.error ?? "the machine is shutting down");
  if (!response.ok || result.error) {
    run.log = result.log;
    throw new SetupError(`${what} stopped: ${result.error ?? response.status}.`);
  }
  return result;
}

interface Built {
  framework: string;
  drizzle?: string;
  points?: Record<string, unknown>;
  manager: string;
  upToDate: boolean;
  pages: string[];
  wrangler: Wrangler;
}

// The Wrangler config the app's own framework wrote. Only what cannot reach beyond the app is
// taken from it: its settings, never a binding's target.
export interface Wrangler {
  compatibility_date: string;
  compatibility_flags?: string[];
  vars?: Record<string, unknown>;
  assets?: { not_found_handling?: string; run_worker_first?: string[] | boolean; html_handling?: string };
  durable_objects?: { bindings: { name: string; class_name: string; script_name?: string }[] };
  migrations?: { tag: string; new_sqlite_classes?: string[]; new_classes?: string[]; deleted_classes?: string[]; renamed_classes?: { from: string; to: string }[] }[];
  ratelimits?: { name: string; simple: { limit: number; period: number } }[];
}

interface Bundle {
  main: string;
  modules: { name: string; type: string; content: string }[];
  assets: { manifest: Record<string, { hash: string; size: number }>; headers?: string; redirects?: string };
}

const VAR = /^[A-Z][A-Z0-9_]*$/;

export async function scriptForm(input: {
  worker: string;
  wrangler: Wrangler;
  bundle: Bundle;
  vars: Record<string, string>;
  hyperdrive?: string | undefined;
  bucket?: string | undefined;
  secrets: Record<string, string>;
  assetsJwt?: string | undefined;
  migrationTag?: string | undefined;
  placement?: string | undefined;
}): Promise<FormData> {
  const { wrangler: w, bundle } = input;
  const plain = Object.entries({ ...(w.vars ?? {}), ...input.vars }).filter(([name, value]) => VAR.test(name) && typeof value === "string");
  const objects = (w.durable_objects?.bindings ?? []).filter((b) => !b.script_name && VAR.test(b.name));
  const bindings: unknown[] = [
    ...plain.map(([name, text]) => ({ type: "plain_text", name, text })),
    { type: "version_metadata", name: "CF_VERSION_METADATA" },
    ...(input.hyperdrive ? [{ type: "hyperdrive", name: "DB", id: input.hyperdrive }] : []),
    ...(input.bucket ? [{ type: "r2_bucket", name: "FILES", bucket_name: input.bucket }] : []),
    ...objects.map((b) => ({ type: "durable_object_namespace", name: b.name, class_name: b.class_name })),
    ...(await Promise.all((w.ratelimits ?? []).filter((r) => r.name === "AUTH_LIMIT" || r.name === "API_LIMIT").map(async (r) => ({ type: "ratelimit", name: r.name, namespace_id: await namespaceId(r.name === "AUTH_LIMIT" ? input.worker : `${input.worker}:api`), simple: { limit: Number(r.simple?.limit), period: Number(r.simple?.period) } })))),
    ...Object.entries(input.secrets).map(([name, text]) => ({ type: "secret_text", name, text })),
  ];
  const steps = pendingMigrations(w.migrations ?? [], input.migrationTag);
  const metadata = {
    main_module: bundle.main,
    compatibility_date: w.compatibility_date,
    compatibility_flags: w.compatibility_flags ?? [],
    bindings,
    // Secrets set earlier, such as the generated auth secret, stay as they are.
    keep_bindings: ["secret_text"],
    observability: { enabled: true },
    ...(input.placement ? { placement: { region: input.placement } } : {}),
    ...(steps.length ? { migrations: { ...(input.migrationTag ? { old_tag: input.migrationTag } : {}), new_tag: String(steps.at(-1)!.tag), steps: steps.map(migrationStep) } } : {}),
    ...(input.assetsJwt
      ? {
          assets: {
            jwt: input.assetsJwt,
            config: {
              ...(w.assets?.not_found_handling ? { not_found_handling: w.assets.not_found_handling } : {}),
              ...(w.assets?.html_handling ? { html_handling: w.assets.html_handling } : {}),
              ...(w.assets?.run_worker_first !== undefined ? { run_worker_first: w.assets.run_worker_first } : {}),
              ...(bundle.assets.headers ? { _headers: bundle.assets.headers } : {}),
              ...(bundle.assets.redirects ? { _redirects: bundle.assets.redirects } : {}),
            },
          },
        }
      : {}),
  };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  for (const m of bundle.modules) {
    if (!MODULE.test(m.name) || m.name === "metadata" || m.name.split("/").includes("..")) throw new SetupError(`The build made a module named ${JSON.stringify(m.name)}, which a Worker cannot take.`);
    const bytes = Uint8Array.from(atob(m.content), (c) => c.charCodeAt(0));
    form.append(m.name, new File([bytes], m.name, { type: m.type }));
  }
  return form;
}

const MODULE = /^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/;

// A migration step as the build reported it, kept to the kinds that touch only this Worker's own
// classes: anything else, such as taking classes from another Worker, never reaches Cloudflare.
function migrationStep(step: NonNullable<Wrangler["migrations"]>[number]) {
  const classes = (list: unknown) => (Array.isArray(list) ? list.filter((c): c is string => typeof c === "string") : []);
  const renamed = (Array.isArray(step.renamed_classes) ? step.renamed_classes : []).filter((r) => typeof r?.from === "string" && typeof r?.to === "string").map((r) => ({ from: r.from, to: r.to }));
  return {
    ...(step.new_classes ? { new_classes: classes(step.new_classes) } : {}),
    ...(step.new_sqlite_classes ? { new_sqlite_classes: classes(step.new_sqlite_classes) } : {}),
    ...(step.deleted_classes ? { deleted_classes: classes(step.deleted_classes) } : {}),
    ...(renamed.length ? { renamed_classes: renamed } : {}),
  };
}

// Durable Object migrations the Worker has not had yet, after the tag it last took.
export function pendingMigrations<M extends { tag: string }>(migrations: M[], current: string | undefined): M[] {
  if (!current) return migrations;
  const at = migrations.findIndex((m) => m.tag === current);
  return at < 0 ? [] : migrations.slice(at + 1);
}

// Rate limit namespaces are account-wide integers, so each Worker gets its own from its name.
export async function namespaceId(name: string): Promise<string> {
  const digest = new DataView(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name)));
  return String(1000 + (digest.getUint32(0) % 2_000_000_000));
}

function randomSecret(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

// An address is the app's only when it is free, already this Worker's, or held by the Worker an
// admin chose to take it over from: a record or any other Worker there is someone else's site.
async function checkAddress(env: DeployEnv, zone: { id: string }, hostname: string, worker: string, takeOver: string | undefined): Promise<void> {
  const owner = (await env.cf.domains(env.account, hostname)).find((d) => d.hostname === hostname)?.service;
  if (owner === worker || (owner && owner === takeOver)) return;
  if (owner) throw new SetupError(`${hostname} already serves the Worker ${owner}; remove it from that Worker first, or give the app another address.`);
  const records = (await env.cf.records(zone.id, hostname)).filter((r) => ["A", "AAAA", "CNAME"].includes(r.type));
  if (records.length) throw new SetupError(`${hostname} already has a DNS record (${records.map((r) => `${r.type} ${r.content}`).join(", ")}) the instance did not make; delete it first, or give the app another address.`);
}

async function prepareDatabase(env: DeployEnv, app: App, target: Target, say: Reporter, patch: Partial<App>): Promise<{ project: string; branch: string; region: string; copied: boolean }> {
  if (!env.neon) throw new SetupError("The app needs a database, and this instance has no Neon key; the super admin adds one in Settings, Database.");
  const neon = env.neon;
  // A project an earlier try of this run made is in patch, not yet on the app.
  const known = patch.resources?.neonProject ?? app.resources.neonProject;
  let project = known ? await neon.project(known) : undefined;
  const made = !project;
  if (!project) {
    project = await neon.createProject(app.name);
    patch.resources = { ...app.resources, neonProject: project.id, region: project.region_id };
    await say.done(`Made the app's own Neon project, Postgres ${project.pg_version} in ${project.region_id}.`);
  }
  const branches = await neon.branches(project.id);
  const prod = branches.find((b) => b.default);
  if (!prod) throw new SetupError("The app's Neon project has no default branch.");
  let branch: Branch = prod;
  let copied = false;
  if (target.kind === "prod") {
    // A database made just now holds nothing to back up.
    if (!made) await backup(env, project.id, prod, branches, say);
  } else {
    const name = `pr-${target.pr}`;
    const found = branches.find((b) => b.name === name);
    branch = found ?? (await neon.createBranch(project.id, name, prod.id, true));
    copied = !found;
    if (copied) await say.done(`Copied the prod database to the preview's branch ${name}.`);
  }
  return { project: project.id, branch: branch.id, region: project.region_id, copied };
}

// Neon includes ten branches a project, so only the newest few backups are kept.
async function backup(env: DeployEnv, project: string, prod: Branch, branches: Branch[], say: Reporter): Promise<void> {
  const name = `${BACKUP_PREFIX}${env.now().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
  await env.neon!.createBranch(project, name, prod.id, false);
  const old = branches.filter((b) => b.name.startsWith(BACKUP_PREFIX)).sort((a, b) => b.name.localeCompare(a.name)).slice(BACKUPS_KEPT - 1);
  for (const b of old) await env.neon!.deleteBranch(project, b.id);
  await say.done(`Backed up the prod database as ${name}.`);
}

// Another of the account's resources by an app's name is never reused or deleted, only named.
const notOurs = (what: string, name: string) =>
  new SetupError(`The account already has a ${what} named ${name} that this instance did not make, so it will not use or change it. Remove that ${what} if nothing needs it, or add the app under another name.`);

async function ensureHyperdrive(env: DeployEnv, name: string, uri: string, say: Reporter): Promise<string> {
  const existing = (await env.cf.hyperdriveList(env.account)).find((h) => h.name === name);
  if (existing && !(await env.owned.has(`hyperdrive:${name}`))) throw notOurs("Hyperdrive connection", name);
  await env.owned.set(`hyperdrive:${name}`, true);
  const url = new URL(uri);
  if (existing && existing.origin.host === url.hostname && existing.origin.user === decodeURIComponent(url.username)) return existing.id;
  const saved = await env.cf.saveHyperdrive(env.account, existing?.id, name, uri);
  await say.done(`${existing ? "Updated" : "Made"} the Hyperdrive connection ${name}.`);
  return saved.id;
}

async function ensureBucket(env: DeployEnv, bucket: string, preview: boolean, say: Reporter): Promise<void> {
  const exists = await env.cf.bucketExists(env.account, bucket);
  if (exists && !(await env.owned.has(`bucket:${bucket}`))) throw notOurs("file bucket", bucket);
  await env.owned.set(`bucket:${bucket}`, true);
  if (exists && (await keep(env.emptying, bucket))) {
    if (preview) await env.cf.expireBucket(env.account, bucket, PREVIEW_FILES_DAYS);
    else await env.cf.keepBucketFiles(env.account, bucket);
    await say.done(`Kept the file bucket ${bucket}, which removing the app had set to empty, and the files still in it.`);
  }
  if (!exists) {
    await env.cf.createBucket(env.account, bucket);
    if (preview) await env.cf.expireBucket(env.account, bucket, PREVIEW_FILES_DAYS);
    await say.done(`Made the file bucket ${bucket}${preview ? `, whose files expire after ${PREVIEW_FILES_DAYS} days` : ""}.`);
  }
}

// Prod sends from the default sender's domain under the app's own name, or from its own (its address, or
// a domain Resend holds it chose) when it is the default sender or set to send from its own; a preview emails only the addresses
// platform.jsonc lists, from prod's domain, and captures the rest.
async function prepareEmail(env: DeployEnv, app: App, f: Features, target: Target, hostname: string, workerSecrets: string[], say: Reporter): Promise<{ vars: Record<string, string>; generated: Record<string, string>; sending?: string }> {
  if (!env.resend) throw new SetupError("The app sends email, and this instance has no Resend key; the super admin adds one in Settings, Email.");
  const resend = env.resend;
  const generated: Record<string, string> = {};
  if (target.kind === "prod") {
    const sender = (await env.sender.get()) ?? (await firstSender(env, app));
    const next = sender.app === app.name ? { app: app.name, domain: ownMail(app) } : sender;
    const own = next.domain === ownMail(app) || app.ownDomain === true || app.mailDomain !== undefined;
    const name = own ? ownMail(app) : next.domain;
    const domain = !own ? await sharedDomain(env, app, next, say) : app.mailDomain ? await heldDomain(resend, app.mailDomain, say) : await ensureMailDomain(env, app, sender, say);
    if (JSON.stringify(next) !== JSON.stringify(await env.sender.get())) await env.sender.set(next);
    await sendingKey(resend, hostname, domain, workerSecrets, generated);
    return { vars: { EMAIL_MODE: "send", EMAIL_FROM: fromAddress(app, name) }, generated, sending: name };
  }
  const name = app.sending ?? ownMail(app);
  const vars: Record<string, string> = { EMAIL_MODE: "capture", EMAIL_FROM: fromAddress(app, name) };
  const allowed = f.previews.sendEmailTo;
  if (allowed.length) {
    const domain = await resend.findDomain(name);
    if (!domain) await say.warn(`Previews email nobody until prod has deployed and made its sending domain ${name}.`);
    else {
      vars.EMAIL_SEND_TO = allowed.join(",");
      await sendingKey(resend, hostname, domain, workerSecrets, generated);
    }
  }
  return { vars, generated };
}

// An app sending from another app's domain sends under its own name.
const fromAddress = (app: App, domain: string) => (domain === ownMail(app) ? `noreply@${domain}` : `${app.name} <noreply@${domain}>`);

// The first app to deploy with email becomes the default sender; an app that already sends from a
// sending domain at its address deployed with email first, so it takes the part over this one.
async function firstSender(env: DeployEnv, app: App): Promise<Sender> {
  const held = new Set((await env.resend!.domains()).map((d) => d.name));
  const earlier = (await env.apps())
    .filter((a) => a.name !== app.name && a.deployed && held.has(a.sending ?? ownMail(a)))
    .sort((a, b) => a.addedAt.localeCompare(b.addedAt))[0];
  return earlier ? { app: earlier.name, domain: earlier.sending ?? ownMail(earlier) } : { app: app.name, domain: ownMail(app) };
}

// A sending domain Resend already holds, used as it is: the instance neither makes its records nor deletes it.
async function heldDomain(resend: Resend, name: string, say: Reporter): Promise<MailDomain> {
  const domain = await resend.findDomain(name);
  if (domain?.status !== "verified") throw new SetupError(`The app is set to send from ${name}, and Resend ${domain ? "has not verified it" : "no longer holds it"}; ${domain ? "finish its verification in Resend, Domains (https://resend.com/domains)" : "add it back in Resend"}, or choose another sending domain in the app's settings, then deploy again; nothing was changed.`);
  await say.done(`Email sends from noreply@${name}, a sending domain Resend already holds.`);
  return domain;
}

// A key of the Worker's own for the domain it sends from, made again only when that domain changes.
async function sendingKey(resend: Resend, hostname: string, domain: MailDomain, workerSecrets: string[], generated: Record<string, string>): Promise<void> {
  const name = sendKeyName(hostname, domain.name);
  const keys = (await resend.keys()).filter((k) => keyFor(k.name, hostname));
  if (workerSecrets.includes("EMAIL_API_KEY") && keys.some((k) => k.name === name)) return;
  for (const k of keys) await resend.deleteKey(k.id);
  generated.EMAIL_API_KEY = await resend.sendingKey(name, domain.id);
}

async function dropKeys(resend: Resend, hostnames: string[]): Promise<void> {
  for (const k of await resend.keys()) if (hostnames.some((h) => keyFor(k.name, h))) await resend.deleteKey(k.id);
}

async function sharedDomain(env: DeployEnv, app: App, sender: Sender, say: Reporter): Promise<MailDomain> {
  const domain = await env.resend!.findDomain(sender.domain);
  if (!domain) throw new SetupError(`${app.name} sends email from ${sender.domain}, the default sender ${sender.app}'s domain, and Resend no longer has it; deploy ${sender.app} to make it again, or choose another default sender in Settings, Email.`);
  if (domain.status === "verified") await say.done(`Email sends from noreply@${sender.domain} as ${app.name}, through ${sender.app}'s sending domain.`);
  else await say.warn(`Resend has not verified ${sender.domain}, ${sender.app}'s sending domain, yet, so no email sends until it does; it usually finishes within the hour.`);
  return domain;
}

// Resend's records sit on names below the app's address, so the zone's own mail records are never
// touched. A domain already in Resend is used as it is and never becomes the instance's to delete.
async function ensureMailDomain(env: DeployEnv, app: App, sender: Sender, say: Reporter): Promise<MailDomain> {
  const resend = env.resend!;
  const hostname = app.address;
  let domain = await resend.findDomain(hostname);
  if (!domain) {
    try {
      domain = await resend.createDomain(hostname);
    } catch (error) {
      if (!(error instanceof DomainLimit)) throw error;
      const held = (await resend.domains()).map((d) => d.name);
      const holds = `the account holds ${held.length ? list(held) : "none the key can see"}`;
      if (sender.app !== app.name) throw new SetupError(`${app.name} is set to send from its own address, and Resend's plan has no room for ${hostname} (${holds}). Upgrade Resend, or send from ${sender.domain} by turning off its own sending domain in the app's settings, then deploy again; nothing was changed.`);
      throw new SetupError(`${app.name} sends email from its address, and Resend's plan has no room for ${hostname}: ${holds}. Delete one no app sends from in Resend, Domains (https://resend.com/domains), or upgrade Resend, then deploy again; nothing was changed.`);
    }
    await env.owned.set(ownedDomain(hostname), true);
  }
  const comment = dnsComment(app.name);
  const wanted = (domain.records ?? []).map((r) => ({ type: r.type, name: `${r.name}.${app.zone.name}`, content: r.value, ...(r.priority !== undefined ? { priority: r.priority } : {}) }));
  for (const record of wanted) {
    const existing = (await env.cf.records(app.zone.id, record.name)).filter((e) => e.type === record.type);
    if (existing.some((e) => unquote(e.content) === unquote(record.content))) continue;
    const foreign = existing.filter((e) => e.comment !== comment);
    if (foreign.length) throw new SetupError(`${record.name} already has a ${record.type} record the instance did not make; remove it, or give the app another address.`);
    for (const old of existing) await env.cf.deleteRecord(app.zone.id, old.id);
    await env.cf.createRecord(app.zone.id, record, comment);
  }
  if (domain.status === "verified") {
    await say.done(`Email sends from noreply@${hostname}.`);
    return domain;
  }
  await resend.verify(domain.id);
  for (let waited = 0; waited < VERIFY_WAIT_MS; waited += 10_000) {
    await env.sleep(10_000);
    if ((await resend.findDomain(hostname))?.status === "verified") {
      await say.done(`Resend verified ${hostname}; email sends from noreply@${hostname}.`);
      return domain;
    }
  }
  await say.warn(`Resend has not verified ${hostname} yet, so no email sends until it does; it usually finishes within the hour.`);
  return domain;
}

const list = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

// A sending domain goes once no app sends from it, and only when the instance made it: one already in
// Resend, such as an address's from before the instance, stays. `app` sends from `now` after this run.
async function releaseDomain(env: DeployEnv, name: string, app: string, now: string | undefined, say: Reporter): Promise<void> {
  if (!env.resend || name === now || !(await env.owned.has(ownedDomain(name)))) return;
  if ((await env.sender.get())?.domain === name) return;
  if ((await env.apps()).some((a) => a.name !== app && a.sending === name)) return;
  const domain = await env.resend.findDomain(name);
  if (domain) {
    const zone = zoneFor(name, await env.cf.zones(env.account));
    for (const r of zone ? (domain.records ?? []) : []) {
      for (const e of await env.cf.records(zone!.id, `${r.name}.${zone!.name}`)) if (e.type === r.type && e.comment?.startsWith(DNS_COMMENT)) await env.cf.deleteRecord(zone!.id, e.id);
    }
    await env.resend.deleteDomain(domain.id);
    await say.done(`Deleted the sending domain ${name}, which no app sends from now.`);
  }
  await env.owned.set(ownedDomain(name), false);
}

// The records the instance made below an address, except a sending domain's that Resend still holds.
async function dropRecords(env: DeployEnv, zone: string, app: string, under: (name: string) => boolean): Promise<void> {
  const held = env.resend ? (await env.resend.domains()).map((d) => d.name) : [];
  for (const record of await env.cf.commented(zone, dnsComment(app))) {
    if (under(record.name) && !held.some((h) => record.name.endsWith(`.${h}`))) await env.cf.deleteRecord(zone, record.id);
  }
}

const unquote = (value: string) => value.replace(/^"|"$/g, "");

// An address the app moved away from: its domains, its previews' domains and keys, and its sending
// domain and records once nothing sends from them.
async function retireAddress(env: DeployEnv, app: App, old: { address: string; zone: { id: string } }, sending: string | undefined, say: Reporter): Promise<void> {
  const ours = new Set([app.name, ...app.previews.map((pr) => names(app.name, { kind: "preview", pr }).worker)]);
  for (const hostname of [old.address, ...app.previews.map((pr) => previewAddress(pr, old.address))]) {
    for (const d of await env.cf.domains(env.account, hostname)) if (d.hostname === hostname && ours.has(d.service)) await env.cf.detachDomain(env.account, d.id);
  }
  if (env.resend) {
    await dropKeys(env.resend, [old.address, ...app.previews.map((pr) => previewAddress(pr, old.address))]);
    await releaseDomain(env, old.address, app.name, sending, say);
  }
  await dropRecords(env, old.zone.id, app.name, (name) => name === old.address || name.endsWith(`.${old.address}`));
  await say.done(`${old.address} no longer serves the app.`);
}

// Removes a preview: its Worker, database branch and sending key. Its files expire on their own.
export async function cleanup(env: DeployEnv, app: App, run: Run, save: (run: Run) => Promise<void>): Promise<Outcome> {
  const say = new Reporter(run, save);
  if (run.target.kind !== "preview") throw new SetupError("Only a preview is cleaned up.");
  const pr = run.target.pr;
  const n = names(app.name, run.target);
  await removeWorker(env, n.worker, n.hyperdrive, say);
  if (env.neon && app.resources.neonProject) {
    const branch = (await env.neon.branches(app.resources.neonProject)).find((b) => b.name === n.branch);
    if (branch) {
      await env.neon.deleteBranch(app.resources.neonProject, branch.id);
      await say.done(`Deleted the database branch ${branch.name}.`);
    }
  }
  if (env.resend) await dropKeys(env.resend, [previewAddress(pr, app.address)]);
  return { patch: { previews: app.previews.filter((p) => p !== pr) } };
}

async function removeWorker(env: DeployEnv, worker: string, hyperdrive: string, say: Reporter): Promise<void> {
  if (await env.cf.script(env.account, worker)) {
    await env.cf.deleteScript(env.account, worker);
    await say.done(`Deleted the Worker ${worker} and its address.`);
  }
  const h = (await env.cf.hyperdriveList(env.account)).find((x) => x.name === hyperdrive);
  if (h && (await env.owned.has(`hyperdrive:${hyperdrive}`))) {
    await env.cf.deleteHyperdrive(env.account, h.id);
    await env.owned.set(`hyperdrive:${hyperdrive}`, false);
    await say.done(`Deleted the Hyperdrive connection ${hyperdrive}.`);
  }
}

// Removes an app: every Worker, address, connection, sending domain and record the instance made
// for it. With `data`, its database and files too; without, they stay for adding it back. The
// default sender stays while other apps send email, until another is chosen.
export async function remove(env: DeployEnv, app: App, data: boolean, done: string[]): Promise<void> {
  const say = new Reporter({ done, warnings: [] } as unknown as Run, async () => {});
  const sender = await env.sender.get();
  if (sender?.app === app.name) {
    const others = (await env.apps()).filter((a) => a.name !== app.name && a.sending).map((a) => a.name);
    if (others.length) throw new SetupError(`${app.name} is the default sender, and ${list(others)} send${others.length === 1 ? "s" : ""} email too; choose another app to send from in Settings, Email, then remove ${app.name}.`);
    await env.sender.set(undefined);
  }
  for (const pr of app.previews) {
    const n = names(app.name, { kind: "preview", pr });
    await removeWorker(env, n.worker, n.hyperdrive, say);
  }
  const prod = names(app.name, { kind: "prod" });
  await removeWorker(env, prod.worker, prod.hyperdrive, say);
  for (const d of await env.cf.domains(env.account, app.address)) if (d.service === app.name) await env.cf.detachDomain(env.account, d.id);
  if (env.resend) {
    await dropKeys(env.resend, [app.address, ...app.previews.map((pr) => previewAddress(pr, app.address))]);
    for (const name of new Set([app.sending ?? app.address, app.address])) await releaseDomain(env, name, app.name, undefined, say);
  }
  await dropRecords(env, app.zone.id, app.name, () => true);
  if (!data) {
    done.push("Kept the app's database and files; adding it back with the same name finds them.");
    return;
  }
  if (env.neon && app.resources.neonProject) {
    await env.neon.deleteProject(app.resources.neonProject);
    await say.done("Deleted the app's Neon project and every backup in it.");
  }
  for (const bucket of [prod.bucket, names(app.name, { kind: "preview", pr: 0 }).bucket]) {
    if (!(await env.cf.bucketExists(env.account, bucket)) || !(await env.owned.has(`bucket:${bucket}`))) continue;
    const entry = { bucket, since: env.now().toISOString(), app: app.name };
    if (await deleteOrEmpty(env.cf, env.account, env.emptying, entry)) {
      await env.owned.set(`bucket:${bucket}`, false);
      await say.done(`Deleted the file bucket ${bucket}.`);
    } else done.push(expiring(entry));
  }
}

export type { Zone };
