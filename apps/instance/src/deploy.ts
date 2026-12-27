// Deploying an app: the instance provisions everything in the app's namespace, builds the repo in
// a throwaway Container that holds none of the instance's credentials, and uploads the Worker with
// only that app's bindings. Each step reports itself on the run, which the app's page shows.

import { appsOwn, builtFacts, describe, factsOf, GONE, LOOKS, nameOf, OLDER, sendingKeys, settle, targetKey, type Facts, type Setup, type Settling } from "./app-setup.ts";
import { emptyPreview, readConfig, names, previewAddress, PREVIEWS_BRANCH, zoneFor, type App, type Placed, type Sender, type Target, type Features } from "./apps.ts";
import { Cloudflare, CloudflareFailure, SetupError, type Hyperdrive, type Zone } from "./cloudflare.ts";
import { deleteOrEmpty, expiring, type EmptyingStore } from "./emptying.ts";
import { MAILER_FRAMEWORK, oldFramework, precedes } from "./mailer.ts";
import { MACHINE_FIX, machineProblem, NO_APPLICATION } from "./machine.ts";
import { GitHubRepo, type GitHubApp } from "./github.ts";
import { Neon, NeonFailure, placement, type Branch } from "./neon.ts";
import type { Resend } from "./resend.ts";
import { type Bucket, bucketsOf, checkAddress, dnsComment, dropKeys, ensureBucket, ensureHyperdrive, hostnameOf, list, ownedDomain, ownKey, prepareEmail, type Mail } from "./resources.ts";
import { passes, Reporter, retries, shortened, stop, type Place, type RunRecord, type RunStorage, type Say, type StopAnswer, type StopAsk, type Wait } from "./runs.ts";

export interface Run extends RunRecord {
  app: string;
  // A check compares the app with how it should be set up and puts right what is missing, going on as a
  // deploy when only that does. An owner run is only the record of who reset the app's owner, never queued.
  kind: "deploy" | "cleanup" | "check" | "remove" | "retire" | "owner";
  target: Target;
  url?: string;
  // Removing the app deletes its database and files too.
  data?: true;
  // The Worker outside the instance, whose address the app took, that this retires.
  worker?: string;
  // Makes the app the default sender, by making its sending domain.
  nominates?: true;
  // Someone asked for it from what every admin page shows at the top, where it shows how it goes.
  asked?: true;
}

// A queued run for the same target is needless once a newer one is queued, since only the newest matters;
// every one is once the app is to be removed.
export const sameTarget = (run: Run) => (queued: Run) => run.kind === "remove" || (queued.kind === run.kind && queued.worker === run.worker && JSON.stringify(queued.target) === JSON.stringify(run.target));

// One build machine, started for one run and destroyed after it.
export interface Builder {
  fetch(request: Request): Promise<Response>;
  destroy(): Promise<void>;
}

export interface DeployEnv {
  account: string;
  // The instance's own Worker, whose build machine is checked before one is started, and which apps' email goes through.
  script: string;
  // Where the instance answers, for the links it puts on commits.
  host: string;
  cf: Cloudflare;
  neon?: Neon;
  resend?: Resend;
  github?: GitHubApp;
  // Where to narrow the GitHub App while it is on all its owner's repos, which no deploy goes on with.
  widened?: () => Promise<string | undefined>;
  builder: (run: string) => Builder;
  // The version of the build machine that belongs to this version of the instance.
  machine: () => Promise<string>;
  // The app's own secrets, as its admins set them.
  appSecrets: Record<string, string>;
  // What this instance made, by "hyperdrive:<name>", "bucket:<name>" or "maildomain:<name>"; nothing else is deleted.
  owned: { has(resource: string): Promise<boolean>; set(resource: string, owned: boolean): Promise<void> };
  // File buckets removing an app left to delete once empty.
  emptying: EmptyingStore;
  // Every app as stored, to find which send from a sending domain.
  apps: () => Promise<App[]>;
  sender: { get(): Promise<Sender | undefined>; set(sender: Sender | undefined): Promise<void> };
  // Who Cloudflare Access lets in to the instance: which of these it does not, and letting in every admin.
  access?: { missing(emails: string[]): Promise<string[]>; sync(): Promise<void> };
  fetcher: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  // Whether someone asked for the run under way to stop.
  stopping?: () => Promise<boolean>;
}

export const BACKUP_PREFIX = "backup-";
export const BACKUPS_KEPT = 3;
// How far apart Neon's word of when it made a project and the instance's of when it asked can be.
const ASKED_MS = 5 * 60_000;
export const UNGENERATED = "The app's schema has changes with no migration. Run `npx @celsoft/platform db generate` in the app's repo, review the SQL in drizzle/, commit it, and deploy again.";

export interface Outcome {
  // What changed in the app's record.
  patch: Partial<App>;
}

// A deploy runs as steps, each in a Durable Object alarm of its own: an alarm may run only 15
// minutes, which a cold machine and a slow build together can come near. A step cut off at that
// limit is tried again, up to STEP_TRIES times, and each step is safe to run again: the machine
// answers a step it was already asked for with the answer it has, or will have. A new version of the
// instance cuts off the step under way too, which goes on within seconds, as runs.ts says.
export const STEP_TRIES = 3;

// What a step learns for those after it. It holds the generated secrets, so it is kept beside
// the run, never on it. It names the database's Neon project and branch, never its address.
export interface Carry {
  features?: Features;
  config?: string;
  generated?: Record<string, string>;
  mail?: Mail;
  database?: Database;
  built?: Built;
  // Since when the run has waited for this version's build machine.
  waitingSince?: number;
  // What the run learned of the app, once it has built it, and how far putting its setup right has got.
  facts?: Facts;
  settling?: Settling;
}

interface Database {
  project: string;
  branch: string;
  // Which of the branch's databases, when not its first, as an empty preview's is not.
  at?: { database: string; role: string } | undefined;
  hyperdrive: string;
  forgetKeys: boolean;
  placement?: string | undefined;
  // Set, and saved, before a machine is given the address, until the password in it is changed.
  lent?: true;
}

// Where a deploy is, and what it made so far, which the caller keeps on the app however the run ends.
export interface Progress extends Place<Carry> {
  // How many times the run started over on a new machine after its machine was shut down.
  restarts?: number;
  patch: Partial<App>;
}

interface Step {
  env: DeployEnv;
  app: Placed;
  run: Run;
  say: Say;
  carry: Carry;
  patch: Partial<App>;
  source: GitHubRepo;
  n: ReturnType<typeof names>;
  hostname: string;
}

const STEPS: { what: string; run: (s: Step) => Promise<void | Wait> }[] = [
  { what: "Preparing the app's address, email, database and files", run: prepare },
  { what: "Starting the build machine", run: startMachine },
  { what: "The build", run: build },
  { what: "Migrating the database", run: migrate },
  { what: "Uploading the Worker", run: upload },
  { what: "Serving the app", run: serve },
  { what: "Checking the app's setup", run: check },
];
const MACHINE_STEP = 1;
// The build machine is given up once the Worker is uploaded.
const MACHINE_DONE = 5;
const LAST_STEP = STEPS.length - 1;
// From here on a deploy changes the app: its database first, which the version live now then runs on, so
// it goes on to its end, where the app is whole again.
const MIGRATE_STEP = 3;

// Stops a deploy where nothing of the app has changed: while it is queued, or up to the end of its build,
// whose machine is destroyed whatever it is doing. That ends the step on it, and so the run. A check, which
// an update starts for each app, stops before its next step.
export async function stopDeploy(storage: RunStorage, ask: StopAsk, builder: (run: string) => Builder): Promise<StopAnswer> {
  const answer = await stop<Run, Progress>(storage, ask, (run, { step, tries }) => ["deploy", "check"].includes(run.kind) && !run.changing && (step < MIGRATE_STEP || (step === MIGRATE_STEP && tries === 0)));
  if (answer === "stopping") await builder(ask.id).destroy().catch(() => undefined);
  return answer;
}

// Clears up after a deploy stopped under way.
export async function stopped(env: DeployEnv, app: Placed, run: Run): Promise<void> {
  await env.builder(run.id).destroy().catch(() => undefined);
  // Who stopped it stays here: anyone may read a public repo's commits.
  if (run.kind === "deploy" && run.commit) await new GitHubRepo(app.repo.owner, app.repo.name, env.github, env.fetcher).status(app.name, run.commit, "error", "Stopped", `https://${env.host}/admin/apps/${app.name}`).catch(() => undefined);
}

// Runs a run's step, by its progress; true when steps remain.
export async function runStep(env: DeployEnv, app: Placed, run: Run, save: (run: Run) => Promise<void>, progress: Progress): Promise<boolean | Wait> {
  if (run.kind === "deploy") return deployStep(env, app, run, save, progress);
  if (run.kind === "check") return checkStep(env, app, run, save, progress);
  if (progress.tries > STEP_TRIES) throw new SetupError(`Cleaning up was cut off ${STEP_TRIES} times; clean up again.`);
  Object.assign(progress.patch, (await cleanup(env, app, run, save)).patch);
  return false;
}

// Whether what earlier steps kept is from a version of the instance that kept less: going on from it
// would take an app that sends email for one that sends none, or give it a key instead of the Mailer.
const older = ({ step, carry }: Progress) => (step > 0 && carry.features?.email && carry.mail?.sends === undefined) || (step > 0 && step <= MIGRATE_STEP && carry.database && !carry.database.project) || (step >= MACHINE_DONE && !carry.facts);

async function deployStep(env: DeployEnv, app: Placed, run: Run, save: (run: Run) => Promise<void>, progress: Progress): Promise<boolean | Wait> {
  const say = new Reporter(run, save, env.now);
  const target = run.target;
  const hostname = hostnameOf(app, target);
  const source = new GitHubRepo(app.repo.owner, app.repo.name, env.github, env.fetcher);
  const step = STEPS[progress.step]!;
  try {
    if (progress.tries > STEP_TRIES) throw new SetupError(`${step.what} was cut off ${STEP_TRIES} times, by new versions of the instance or at the 15 minutes a step may run; deploy again.`);
    if (progress.tries > 1) await say.done(`${step.what} was cut off; trying it again.`);
    if (older(progress)) {
      await env.builder(run.id).destroy().catch(() => undefined);
      await say.done("The instance was updated while this ran, and prepares apps differently now; starting over.");
      progress.carry = {};
      // The caller goes on to the step after this one: the first.
      progress.step = -1;
      return true;
    }
    try {
      if (progress.step > MACHINE_STEP && progress.step < MACHINE_DONE && !(await current(env, env.builder(run.id)))) throw new OldMachine();
      if (progress.step > MIGRATE_STEP || (progress.step === MIGRATE_STEP && progress.carry.database)) run.changing = true;
      const answer = await step.run({ env, app, run, say, carry: progress.carry, patch: progress.patch, source, n: names(app.name, target), hostname });
      if (answer) return answer;
    } catch (error) {
      // A machine destroyed because the run is stopped is no crash.
      if (!(error instanceof MachineStopped) || (await env.stopping?.())) throw error;
      const restarts = (progress.restarts ?? 0) + 1;
      if (restarts > STEP_TRIES) throw new SetupError(`The build had to start over on a new machine ${STEP_TRIES} times, the last because ${error.message}; deploy again.`);
      await env.builder(run.id).destroy().catch(() => undefined);
      await endMigration(env, app, run, progress.carry, say);
      progress.restarts = restarts;
      await say.done(error instanceof OldMachine ? `${step.what}: ${error.message}; starting a new one and building again.` : `${step.what}: the build machine was shut down (${error.message}), as when Cloudflare replaces it with a new version; starting a new one and building again.`);
      // The caller goes on to the step after this one: starting the machine.
      progress.step = MACHINE_STEP - 1;
      return true;
    }
    return progress.step < LAST_STEP;
  } catch (error) {
    if (retries(error, progress) || (await env.stopping?.())) throw error;
    if (run.commit) await source.status(app.name, run.commit, "failure", error instanceof Error ? error.message : "The deploy failed", `https://${env.host}/admin/apps/${app.name}`).catch(() => undefined);
    if (progress.step >= MACHINE_STEP) await env.builder(run.id).destroy().catch(() => undefined);
    await endMigration(env, app, run, progress.carry, say).catch((failed: Error) => say.warn(failed.message));
    throw error;
  }
}

// Compares the app with how it should be set up and puts right what is missing, without a build; what only
// a deploy puts right, this run goes on to do, of the commit the app runs.
async function checkStep(env: DeployEnv, app: Placed, run: Run, save: (run: Run) => Promise<void>, progress: Progress): Promise<boolean | Wait> {
  const say = new Reporter(run, save, env.now);
  if (progress.tries > STEP_TRIES) throw new SetupError(`Checking the app's setup was cut off ${STEP_TRIES} times; Put it right tries again.`);
  const facts = progress.carry.facts ?? factsOf(app, run.target);
  let why: string[];
  if (facts) {
    const answer = await converge({ env, app, run, say, carry: progress.carry, patch: progress.patch }, facts);
    if (answer === true) {
      await say.done(run.done.length ? "Everything the app needs is in place now." : "Everything the app needs is in place; nothing had to change.");
      return false;
    }
    if ("wait" in answer) return answer;
    why = answer.deploy;
  } else if (run.target.kind === "preview" && !app.previews.includes(run.target.pr)) {
    // Its pull request closed while this waited its turn; made again, nothing would ever clean it up.
    await say.done(`${nameOf(app.name, run.target)} was removed, so there is nothing to check.`);
    return false;
  } else why = [app.deployed || run.target.kind === "preview" ? OLDER : "it has not deployed yet"];
  await say.done(`${nameOf(app.name, run.target)} needs a new deploy: ${why.join("; ")}. This goes on with it.`);
  run.kind = "deploy";
  // What the app holds now, which may be newer than when this was queued.
  const now = facts ?? (run.target.kind === "prod" ? app.deployed : undefined);
  if (now) Object.assign(run, { ref: now.ref, commit: now.commit });
  progress.carry = {};
  // The caller goes on to the step after this one: a deploy's first.
  progress.step = -1;
  return true;
}

// One look at the app's setup, as app-setup.ts says, keeping its facts on the app.
async function converge({ env, app, run, say, carry, patch }: Pick<Step, "env" | "app" | "run" | "say" | "carry" | "patch">, facts: Facts) {
  carry.facts = facts;
  const key = targetKey(run.target);
  try {
    const answer = await settle(env, { ...app, ...patch }, run.target, facts, say, (carry.settling ??= { tried: [], looks: 0, waited: 0 }));
    if (answer === true) patch.checks = { ...app.checks, [key]: { at: env.now().toISOString(), problems: [] } };
    return answer;
  } finally {
    patch.setups = { ...app.setups, ...patch.setups, [key]: facts };
  }
}

// The end of every deploy: nothing is done while anything it made, or anything it relies on, is missing.
async function check(s: Step): Promise<void | Wait> {
  const answer = await converge(s, s.carry.facts!);
  if (answer !== true && "deploy" in answer) {
    // What was uploaded just now can take a moment to show.
    if (++s.carry.settling!.looks < LOOKS) return { wait: 5_000 };
    throw new SetupError(`After the deploy, ${answer.deploy.join("; ")}. Cloudflare took the upload without saying why; deploy again.`);
  }
  if (answer !== true) return answer;
  await s.say.done("Everything the app needs is in place.");
  await s.source.status(s.app.name, s.run.commit!, "success", `Deployed to ${s.hostname}`, s.run.url!).catch(() => undefined);
}

// A whole deploy at once, as the tests run it. What it made goes into patch as it is made, so the
// caller keeps it even when a later step fails.
export async function deploy(env: DeployEnv, app: Placed, run: Run, save: (run: Run) => Promise<void>, patch: Partial<App> = {}): Promise<Outcome> {
  const progress: Progress = { step: 0, tries: 1, carry: {}, patch };
  for (;;) {
    const more = await deployStep(env, app, run, save, progress);
    if (!more) break;
    if (more === true) progress.step++;
    else await env.sleep(more.wait);
  }
  return { patch };
}

async function prepare({ env, app, run, say, carry, patch, source, n, hostname }: Step): Promise<void> {
  const { cf, account } = env;
  const target = run.target;
  if (env.widened) await say.doing("Checking which repos the instance's GitHub App is on");
  const widened = await env.widened?.();
  if (widened) throw new SetupError(`The instance's GitHub App is on all of its owner's repos, and nothing deploys until it is only on those it needs. In its installation settings, ${widened}, choose Only select repositories, save, and deploy again.`);
  await say.doing(`Reading ${app.repo.owner}/${app.repo.name} from GitHub`);
  const commit = run.commit ?? (await source.commit(run.ref));
  run.commit = commit;
  await say.done(`Deploying ${app.repo.owner}/${app.repo.name} at ${run.ref} (${commit.slice(0, 7)}) to ${hostname}.`);
  await source.status(app.name, commit, "pending", `Deploying to ${hostname}`, `https://${env.host}/admin/apps/${app.name}`).catch(() => undefined);

  const path = app.dir ? `${app.dir}/platform.jsonc` : "platform.jsonc";
  const text = await source.file(path, commit);
  if (text === undefined) throw new SetupError(`${path} is not in the repo at ${commit.slice(0, 7)}.`);
  const config = readConfig(text, app.name, hostname);
  for (const w of config.warnings) await say.warn(w);
  const f = config.features;
  if (target.kind === "preview" && f.email) f.previews = { sendEmailTo: await defaultSendTo(app, source, path, hostname, f.previews.sendEmailTo, say) };
  carry.features = f;
  carry.config = config.text;

  const empty = emptyPreview(app, target);
  if (empty && f.secrets.length) await say.done(`Previews of ${app.name} do not get its secrets, so this one runs without ${list(f.secrets)}.`);
  const missingSecrets = empty ? [] : f.secrets.filter((s) => !env.appSecrets[s]);
  if (missingSecrets.length) throw new SetupError(`The app needs ${missingSecrets.join(", ")}; set ${missingSecrets.length === 1 ? "it" : "them"} under the app's Secrets, then deploy again.`);

  await say.doing(`Checking that ${hostname} is free for this app`);
  await checkAddress(env, app.zone, hostname, n.worker, target.kind === "prod" ? app.takeOver : undefined);
  await say.done(`${hostname} is free for this app.`);

  const existing = await cf.script(account, n.worker);
  const workerSecrets = existing ? (await cf.secrets(account, n.worker)).map((s) => s.name) : [];
  const generated: Record<string, string> = {};
  if (f.auth && !workerSecrets.includes("BETTER_AUTH_SECRET")) generated.BETTER_AUTH_SECRET = randomSecret();

  // Email first: a sending domain Resend has no room for stops the run before anything changes.
  if (f.email) {
    await say.doing("Preparing its email");
    carry.mail = await prepareEmail(env, app, f, target, say);
  }
  carry.generated = generated;

  if (f.database) {
    const made = await prepareDatabase(env, app, target, say, patch);
    await say.doing(`Connecting the Worker ${n.worker} to its database`);
    const hyperdrive = await ensureHyperdrive(env, n.hyperdrive, await env.neon!.connectionUri(made.project, made.branch, made.at), say);
    carry.database = { project: made.project, branch: made.branch, at: made.at, hyperdrive, forgetKeys: made.copied || Boolean(generated.BETTER_AUTH_SECRET), placement: placement(made.region) };
  }

  // Whether it takes files too, only its build says.
  for (const bucket of bucketsOf(app.name, target, { files: f.files, uploads: false })) await prepareBucket(env, bucket, say);
}

// Whom a preview emails is the default branch's choice: a pull request's own list could name anyone.
async function defaultSendTo(app: Placed, source: GitHubRepo, path: string, hostname: string, theirs: string[], say: Say): Promise<string[]> {
  const branch = app.repo.defaultBranch;
  const text = await source.file(path, branch);
  let mine: string[] = [];
  try {
    if (text !== undefined) mine = readConfig(text, app.name, hostname).features.previews.sendEmailTo;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
  }
  if ([...theirs].sort().join() !== [...mine].sort().join()) await say.warn(`This pull request changes previews.sendEmailTo; previews email only ${branch}'s list (${mine.join(", ") || "nobody"}) until it merges.`);
  return mine;
}

async function prepareBucket(env: DeployEnv, bucket: Bucket, say: Say): Promise<void> {
  await say.doing(`Preparing the file bucket ${bucket.name}`);
  await ensureBucket(env, bucket, say);
}

// The build: nothing in the machine can reach anything but this app.
async function startMachine({ env, run, say, carry, source }: Step): Promise<void | Wait> {
  const builder = env.builder(run.id);
  if (!carry.waitingSince) await say.doing("Starting the build machine");
  const wait = await readyMachine(env, builder, say, carry, "deploy again");
  if (wait) return wait;
  await machineStep(builder, run, "The build", "/source", await source.tarball(run.commit!));
  await say.done("The build machine has the source.");
}

async function build(s: Step): Promise<void> {
  const { env, app, run, say, carry } = s;
  await say.doing("Building the app");
  const built = await machineStep<Built>(env.builder(run.id), run, "The build", "/build", JSON.stringify({ config: carry.config, dir: app.dir, install: app.build.install, build: app.build.build }));
  // An older build machine leaves it out, which must never read as an app that takes none.
  if (typeof built.uploads !== "boolean") throw new OldMachine();
  const plain = (word: string) => (/^[\w.+-]{1,40}$/.test(word) ? word : "(unknown)");
  await say.done(`Built with ${plain(built.manager)} and @celsoft/platform ${plain(built.framework)}.`);
  if (!built.upToDate) throw new SetupError(UNGENERATED);
  if (carry.mail?.sends && precedes(built.framework, MAILER_FRAMEWORK)) await keepKey(s, plain(built.framework));
  carry.built = built;
}

// A framework from before the Mailer sends with a key of the app's own: one its Worker has already goes on
// being used, from the domain it is for, until the app takes a framework that sends through the Mailer.
async function keepKey({ env, app, run, say, carry, n, hostname }: Step, framework: string): Promise<void> {
  const mail = carry.mail!;
  const prod = run.target.kind === "prod";
  const before = (app.moved ?? []).map((m) => hostnameOf({ ...app, address: m.address }, run.target));
  const key = await ownKey(env, n.worker, [hostname, ...before], app.setups?.[targetKey(run.target)]?.mail?.key);
  const from = key?.domain ?? mail.from;
  if (key && (from === mail.from || (prod && (await env.resend!.findDomain(from))))) {
    carry.mail = { ...mail, from, key: key.id };
    if (from !== mail.from) await say.done(`Its email goes on from ${from}, the only domain its own Resend key sends from; it moves to ${mail.from} with @celsoft/platform ${MAILER_FRAMEWORK}.`);
    return say.done(`It still sends email with a Resend key of its own, as @celsoft/platform ${framework} does. On ${MAILER_FRAMEWORK} or later it sends through the instance, and the key is deleted.`);
  }
  if (prod) throw new SetupError(oldFramework(framework));
  carry.mail = { ...mail, sends: false };
  await say.warn(`This preview emails nobody: @celsoft/platform ${framework} sends with a Resend key of its own, which this instance no longer gives. On ${MAILER_FRAMEWORK} or later it emails the addresses previews.sendEmailTo lists.`);
}

const migrateMachine = (run: Run) => `${run.id}-migrate`;

// The migrations run on a machine of their own, which gets them from GitHub and the framework from
// npm and runs nothing of the app's, since anything left behind by the app's install or build could
// take the database's address. The password in that address is changed once the migrations end.
async function migrate({ env, app, run, say, carry, source }: Step): Promise<void | Wait> {
  const { database, built } = carry;
  if (!database) return;
  const machine = env.builder(migrateMachine(run));
  if (!carry.waitingSince) await say.doing("Starting a machine to migrate the database on");
  const wait = await readyMachine(env, machine, say, carry, "deploy again");
  if (wait) return wait;
  await machineStep(machine, run, "Migrating", `/migrations?${new URLSearchParams({ dir: app.dir ?? "" })}`, await source.tarball(run.commit!));
  database.lent = true;
  await say.doing("Migrating the database");
  // Its branch was copied from prod with prod's password.
  if (run.target.kind === "preview") await changePassword(env, database);
  const uri = await env.neon!.connectionUri(database.project, database.branch, database.at);
  await machineStep(machine, run, "Migrating", "/migrate", JSON.stringify({ framework: built!.framework, drizzle: built!.drizzle, points: built!.points, config: carry.config, uri, forgetKeys: database.forgetKeys }));
  await say.done(`Migrated the database${database.forgetKeys ? ", forgetting signing keys this Worker cannot read" : ""}, on a machine that ran none of the app's code.`);
  await endMigration(env, app, run, carry, say);
}

// Gives up the machine that migrated and, where it was given the database's address, ends that address.
async function endMigration(env: DeployEnv, app: App, run: Run, { database }: Carry, say: Say): Promise<void> {
  if (!database?.lent) return;
  await env.builder(migrateMachine(run)).destroy().catch(() => undefined);
  await say.doing("Changing the database's password");
  const seconds = await changePassword(env, database);
  delete database.lent;
  await say.done(`Changed the database's password, so the address the migrations used no longer works; the app's new connections to it may have failed for up to ${seconds} seconds.`);
}

const HYPERDRIVE_TRIES = 15;

// Gives the database's owner a new password, and Hyperdrive that password, for every connection the
// instance made that logs in as that owner: an app's empty previews are databases on one branch. Answers
// how many seconds it all took, in part of which a connection held the old one. Neon has no login that
// could migrate in the owner's place: nobody holds the ADMIN option on the owner's role, which granting it takes.
async function changePassword(env: DeployEnv, { project, branch, at }: Database): Promise<number> {
  const neon = env.neon!;
  const uri = new URL(await neon.connectionUri(project, branch, at));
  const role = decodeURIComponent(uri.username);
  const connections: Hyperdrive[] = [];
  for (const h of await env.cf.hyperdriveList(env.account)) if (h.origin.host === uri.hostname && h.origin.user === role && (await env.owned.has(`hyperdrive:${h.name}`))) connections.push(h);
  const from = env.now().getTime();
  uri.password = encodeURIComponent(await onceFree(env, () => neon.resetPassword(project, branch, role, env.sleep)));
  const refused: string[] = [];
  for (const { id, name, origin } of connections) {
    uri.pathname = `/${encodeURIComponent(origin.database)}`;
    for (let tries = 1; ; tries++) {
      try {
        await env.cf.saveHyperdrive(env.account, id, name, uri.href);
        break;
      } catch (error) {
        if (tries === HYPERDRIVE_TRIES) {
          refused.push(`${name} (${(error as Error).message})`);
          break;
        }
        await env.sleep(2_000);
      }
    }
  }
  if (refused.length) throw new SetupError(`The database's password was changed, but Hyperdrive could not be given the new one for ${list(refused)}, so what connects through it cannot reach its database; deploy again.`);
  return Math.ceil((env.now().getTime() - from) / 1000);
}

async function upload({ env, app, run, say, carry, patch, n }: Step): Promise<void> {
  const { cf, account } = env;
  const builder = env.builder(run.id);
  const step = <T>(path: string, body?: BodyInit) => machineStep<T>(builder, run, "The build", path, body);
  const f = carry.features!;
  const built = carry.built!;
  await say.doing("Bundling the Worker");
  const bundle = await step<Bundle>("/bundle");
  await say.done(`Bundled the Worker (${Math.round(bundle.modules.reduce((sum, m) => sum + (m.content.length * 3) / 4, 0) / 1024)} KB).`);

  if (built.wrangler.assets) await say.doing("Uploading the static files");
  let assetsJwt: string | undefined;
  const files = Object.keys(bundle.assets.manifest).length;
  if (built.wrangler.assets) {
    const session = await cf.assetsSession(account, n.worker, bundle.assets.manifest);
    assetsJwt = session.jwt;
    if (session.buckets?.length) assetsJwt = (await step<{ jwt: string }>("/upload", JSON.stringify({ account, jwt: session.jwt, buckets: session.buckets }))).jwt;
    await say.done(`Uploaded ${session.buckets?.flat().length ?? 0} of ${files} static files; the rest were unchanged.`);
  }

  const facts: Facts = {
    run: run.id,
    at: env.now().toISOString(),
    ref: run.ref,
    commit: run.commit!,
    auth: f.auth,
    database: f.database,
    files: f.files,
    uploads: built.uploads,
    ...builtFacts(built.wrangler),
    secrets: f.secrets,
    mail: carry.mail ? { ...carry.mail, key: carry.mail.key ?? null } : null,
  };
  carry.facts = facts;
  const setup = await describe(app, run.target, facts);
  const empty = emptyPreview(app, run.target);
  for (const bucket of setup.buckets) await prepareBucket(env, bucket, say);
  const existing = await cf.script(account, n.worker);
  if (empty && existing) {
    // Made when the app's previews copied prod; an upload alone would keep them.
    const kept = appsOwn((await cf.secrets(account, n.worker)).map((s) => s.name));
    if (kept.length) await say.doing("Removing the app's secrets from the preview");
    for (const s of kept) await cf.deleteSecret(account, n.worker, s);
    if (kept.length) await say.done(`Removed the app's secrets ${list(kept)} from the preview.`);
  }
  await say.doing(`Uploading the Worker ${n.worker}`);
  const form = scriptForm({
    setup,
    wrangler: built.wrangler,
    bundle,
    hyperdrive: carry.database?.hyperdrive,
    mailer: env.script,
    secrets: { ...(empty ? {} : env.appSecrets), ...carry.generated },
    assetsJwt,
    migrationTag: existing?.migration_tag,
    placement: carry.database?.placement,
  });
  await cf.uploadScript(account, n.worker, form);
  patch.setups = { ...app.setups, [targetKey(run.target)]: facts };
  await say.done(`Uploaded the Worker ${n.worker} with only this app's bindings.`);
  // A key made at an address the app has left since carries that address's name, so only its id finds it.
  const before = app.setups?.[targetKey(run.target)]?.mail?.key;
  if (before && !facts.mail?.key && env.resend) await dropKeys(env.resend, [], [before]).catch((error: Error) => say.warn(`Could not delete the app's own sending key from before: ${error.message}`));
  if (f.database && run.target.kind === "preview") await dropPreviewData(env, app, run.target, empty ? "copy" : "empty", say);
  await builder.destroy().catch(() => undefined);
}

async function serve({ env, app, run, say, carry, patch, n, hostname }: Step): Promise<void> {
  const { cf, account } = env;
  const target = run.target;
  await say.doing(`Serving the app at ${hostname}`);
  await cf.setWorkersDev(account, n.worker, false);
  const attached = (await cf.domains(account, hostname)).filter((d) => d.hostname === hostname);
  const held = target.kind === "prod" ? attached.find((d) => d.service === app.takeOver) : undefined;
  if (held) await say.doing(`Taking ${hostname} over from the Worker ${held.service}`);
  if (held) await takeAddress(env, hostname, held, n.worker, app.zone.id, say);
  else if (!attached.some((d) => d.service === n.worker)) await cf.attachDomain(account, hostname, n.worker, app.zone.id);
  await say.done(`https://${hostname} serves the app.`);
  run.url = `https://${hostname}`;
  if (target.kind === "prod") {
    if (app.takeOver) patch.tookOver = [...(app.tookOver ?? []).filter((t) => t.worker !== app.takeOver), { worker: app.takeOver, address: hostname }];
    patch.deployed = { ref: run.ref, commit: run.commit!, at: env.now().toISOString() };
    const sending = carry.mail?.from;
    if (sending !== app.sending) patch.sending = sending;
    for (const old of app.moved ?? []) if (old.address !== app.address) await retireAddress(env, { ...app, setups: { ...app.setups, ...patch.setups } }, old, sending, say);
    if (app.sending) await releaseDomain(env, app.sending, app.name, sending, say);
    if (app.moved) patch.moved = undefined;
    if (app.takeOver) patch.takeOver = undefined;
  } else if (!app.previews.includes(target.pr)) patch.previews = [...app.previews, target.pr];
}

// Moves an address from the Worker serving it to this app's without leaving it unserved: the app's
// Worker is attached first, and only when Cloudflare will not attach a hostname another Worker holds
// is the old one detached first, and put back if attaching the app's then fails.
async function takeAddress(env: DeployEnv, hostname: string, held: { id: string; service: string; zone_id: string }, worker: string, zone: string, say: Say): Promise<void> {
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
async function started(env: DeployEnv, machine: Builder, again: string): Promise<void> {
  // Cloudflare's API failing for a moment says nothing of the machine, which starting it does.
  const found = await machineProblem(env.cf, env.account, env.script).catch((error: unknown) => {
    if (error instanceof CloudflareFailure && (error.status === 429 || error.status >= 500)) return undefined;
    throw error;
  });
  if (found?.missing) throw new SetupError(found.problem);
  const deadline = env.now().getTime() + 6 * 60_000;
  const unlessStopped = async () => {
    if (await env.stopping?.()) throw new SetupError("The run was stopped before its machine started.");
  };
  for (;;) {
    await unlessStopped();
    // A machine still starting can leave a request unanswered, so each ask gets its own limit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silent = new Promise<Response>((done) => (timer = setTimeout(() => done(new Response("no answer in 45 seconds", { status: 504 })), 45_000)));
    const asked = machine.fetch(new Request("http://builder/start")).catch((error: unknown) => new Response(String(error), { status: 503 }));
    const response = await Promise.race([asked, silent]).finally(() => clearTimeout(timer));
    if (response.ok) return;
    await unlessStopped();
    const text = await response.text().catch(() => "");
    if (text.includes(NO_APPLICATION)) throw new SetupError(`This instance has no build machine: Cloudflare said "${text.slice(0, 200)}". ${MACHINE_FIX}`);
    if (env.now().getTime() >= deadline) throw new SetupError(`The machine did not start in 6 minutes (${response.status}${text ? `: ${text.slice(0, 400)}` : ""}); ${again}.`);
    await env.sleep(10_000);
  }
}

// How long Cloudflare is given to bring this version's build machine after it deploys the Worker.
export const MACHINE_WAIT_MS = 30 * 60_000;
const MACHINE_LOOK_MS = 15_000;

// Cloudflare deploys a new version's Worker first and its build machine some time after, so a machine
// started in between is the old one, whose answers mean something else.
async function current(env: Pick<DeployEnv, "machine">, machine: Builder): Promise<boolean> {
  const answer = await machine.fetch(new Request("http://builder/")).catch(unanswered);
  const { version } = (await answer.json().catch(() => ({}))) as { version?: string };
  return version === (await env.machine());
}

// Starts a machine and makes sure it is this version's; while Cloudflare still hands out the old one,
// it is given up and the caller waits to try again. `carry` remembers since when, across tries.
export async function readyMachine(env: DeployEnv, machine: Builder, say: Say, carry: { waitingSince?: number }, again: string): Promise<Wait | undefined> {
  await started(env, machine, again);
  const ready = await current(env, machine).catch((error: unknown) => {
    // Cloudflare may take the old one away as it is asked.
    if (error instanceof MachineStopped) return false;
    throw error;
  });
  if (ready) {
    delete carry.waitingSince;
    return undefined;
  }
  await machine.destroy().catch(() => undefined);
  const now = env.now().getTime();
  carry.waitingSince ??= now;
  if (now - carry.waitingSince >= MACHINE_WAIT_MS) throw new SetupError(`Cloudflare has not brought this version of the instance its build machine in ${MACHINE_WAIT_MS / 60_000} minutes, and the one from the version before is never used in its place. It may still be on its way: ${again} later.`);
  await say.doing("Waiting for Cloudflare to bring this version's build machine");
  return { wait: MACHINE_LOOK_MS };
}

// The machine a step ran on was shut down, or is gone, so the run starts over on a new one.
export class MachineStopped extends SetupError {}

// What carries requests to the machine restarts with the instance's new version while the machine itself
// goes on, so that is thrown as it is and the step asked for again, of the same machine.
function unanswered(error: unknown): never {
  if (passes(error)) throw error;
  throw new MachineStopped(`the machine stopped answering: ${error instanceof Error ? error.message : String(error)}`);
}

class OldMachine extends MachineStopped {
  constructor() {
    super("the instance was updated while this ran, and its build machine is from the version before");
  }
}

// One step on a machine; what it logged before failing goes on the run.
export async function machineStep<T>(machine: Builder, run: Pick<RunRecord, "log">, what: string, path: string, body?: BodyInit): Promise<T> {
  // A streamed body must say it is sent before the answer starts.
  const init = { method: "POST", ...(body === undefined ? {} : { body }), ...(body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit;
  const response = await machine.fetch(new Request(`http://builder${path}`, init)).catch(unanswered);
  // Cloudflare, not the machine's server, answers for a machine that is gone, never in JSON.
  const result = (await response.json().catch(() => ({ error: `the machine answered ${response.status}`, stopped: response.status >= 500 }))) as T & { error?: string; log?: string[]; stopped?: boolean };
  // The app's code runs on the machine, so what it says goes only in the run's error and log, which the
  // connector gives as untrusted, never in what the run did.
  if (result.stopped) {
    console.error(`${what} was shut down`, result.error);
    throw new MachineStopped("the machine is shutting down");
  }
  if (!response.ok || result.error) {
    if (Array.isArray(result.log)) run.log = result.log.map(String);
    throw new SetupError(`${what} stopped: ${shortened(String(result.error ?? response.status))}.`);
  }
  return result;
}

interface Built {
  framework: string;
  // The versions and static points migrating needs, where the app has them.
  drizzle?: string;
  points?: Record<string, unknown>;
  manager: string;
  upToDate: boolean;
  pages: string[];
  // Whether the app takes files, so gets a bucket to hold uploads in; the build always says.
  uploads: boolean;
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

export function scriptForm(input: {
  setup: Setup;
  wrangler: Wrangler;
  bundle: Bundle;
  hyperdrive?: string | undefined;
  mailer: string;
  secrets: Record<string, string>;
  assetsJwt?: string | undefined;
  migrationTag?: string | undefined;
  placement?: string | undefined;
}): FormData {
  const { wrangler: w, bundle } = input;
  const bindings: unknown[] = [
    ...input.setup.bindings.map((b) => (b.type === "hyperdrive" ? { ...b, id: input.hyperdrive } : b.type === "service" ? { ...b, service: input.mailer } : b)),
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

function randomSecret(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function prepareDatabase(env: DeployEnv, app: App, target: Target, say: Say, patch: Partial<App>): Promise<Pick<Database, "project" | "branch" | "at"> & { region: string; copied: boolean }> {
  if (!env.neon) throw new SetupError("The app needs a database, and this instance has no Neon key; the super admin adds one in Settings, Database.");
  const neon = env.neon;
  await say.doing("Preparing the database");
  // A project an earlier try of this run made is in patch, not yet on the app.
  const known = patch.resources?.neonProject ?? app.resources.neonProject;
  let project = known ? await neon.project(known) : undefined;
  if (known && !project) throw new SetupError(`${app.name}'s Neon project ${known}, which holds its database, is gone. ${GONE}`);
  const made = !project;
  if (!project) {
    const asked = (patch.resources ?? app.resources).neonAsked;
    const others = (await neon.projects()).filter((p) => p.name === app.name);
    const other = others[0];
    // Neon held none by this name when it was asked, so one made right then is that call's, cut off before its answer was kept.
    if (other && others.length === 1 && asked && Math.abs(Date.parse(other.created_at) - Date.parse(asked)) < ASKED_MS) project = await neon.project(other.id);
    if (other && !project) throw new SetupError(`Neon already has a project named ${app.name} (${other.id}) that this instance does not know as ${app.name}'s, such as one kept from an app removed before the instance remembered them. It is left as it is, and no empty database is started beside it: rename or delete it in the Neon console (https://console.neon.tech), then deploy again.`);
    if (!project) {
      patch.resources = { ...app.resources, neonAsked: env.now().toISOString() };
      // Saves the run, and with it when Neon was asked, before it is.
      await say.doing("Making the app's own Neon project");
      project = await neon.createProject(app.name);
    }
    const { neonAsked: _, ...resources } = app.resources;
    patch.resources = { ...resources, neonProject: project.id, region: project.region_id };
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
  } else if (emptyPreview(app, target)) {
    return { project: project.id, ...(await emptyDatabase(env, project.id, prod, branches, names(app.name, target).database!, say)), region: project.region_id, copied: false };
  } else {
    const name = names(app.name, target).branch!;
    const found = branches.find((b) => b.name === name);
    if (!found) await say.doing(`Copying the prod database to the preview's branch ${name}`);
    branch = found ?? (await neon.createBranch(project.id, name, prod.id, true));
    copied = !found;
    if (copied) await say.done(`Copied the prod database to the preview's branch ${name}.`);
  }
  return { project: project.id, branch: branch.id, region: project.region_id, copied };
}

// An empty preview's database, made the first time: the preview's migrations fill it, with no row of prod's.
async function emptyDatabase(env: DeployEnv, project: string, prod: Branch, branches: Branch[], database: string, say: Say): Promise<Required<Pick<Database, "branch" | "at">>> {
  const neon = env.neon!;
  let shared = branches.find((b) => b.name === PREVIEWS_BRANCH);
  if (!shared) {
    await say.doing("Making the branch previews keep their empty databases on");
    shared = await neon.createBranch(project, PREVIEWS_BRANCH, prod.id, true, true);
    await say.done(`Made the branch ${PREVIEWS_BRANCH} for previews' empty databases, with prod's tables and none of its rows.`);
  }
  const databases = await neon.databases(project, shared.id);
  const role = databases[0]?.owner_name;
  if (!role) throw new SetupError(`The app's Neon branch ${PREVIEWS_BRANCH} has no database to take its owner from; delete the branch in Neon, then deploy again.`);
  if (!databases.some((d) => d.name === database)) {
    await say.doing(`Making the preview's empty database ${database}`);
    await onceFree(env, () => neon.createDatabase(project, shared.id, database, role));
    await say.done(`Made the preview's empty database ${database}.`);
  }
  return { branch: shared.id, at: { database, role } };
}

// Neon refuses a change, 423, while the project is still at the one before, such as a branch just made.
async function onceFree<T>(env: DeployEnv, change: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await change();
    } catch (error) {
      if (!(error instanceof NeonFailure && error.status === 423) || tries >= 15) throw error;
      await env.sleep(2_000);
    }
  }
}

// Deletes a preview's copy of prod's database, its empty one, or, as its cleanup does, whichever it has.
async function dropPreviewData(env: DeployEnv, app: App, target: Target, which: "copy" | "empty" | "any", say: Say): Promise<void> {
  const project = app.resources.neonProject;
  if (!env.neon || !project) return;
  const neon = env.neon;
  const n = names(app.name, target);
  const branches = await neon.branches(project);
  const copy = which === "empty" ? undefined : branches.find((b) => b.name === n.branch);
  if (copy) {
    await say.doing(`Deleting the preview's copy of the prod database, ${copy.name}`);
    await onceFree(env, () => neon.deleteBranch(project, copy.id));
    await say.done(`Deleted the preview's copy of the prod database, ${copy.name}.`);
  }
  const shared = which === "copy" ? undefined : branches.find((b) => b.name === PREVIEWS_BRANCH);
  if (shared && (await neon.databases(project, shared.id)).some((d) => d.name === n.database)) {
    await say.doing(`Deleting the preview's empty database ${n.database}`);
    await onceFree(env, () => neon.deleteDatabase(project, shared.id, n.database!));
    await say.done(`Deleted the preview's empty database ${n.database}.`);
  }
}

// Neon includes ten branches a project, so only the newest few backups are kept.
async function backup(env: DeployEnv, project: string, prod: Branch, branches: Branch[], say: Say): Promise<void> {
  const name = `${BACKUP_PREFIX}${env.now().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
  await say.doing("Backing up the prod database");
  await env.neon!.createBranch(project, name, prod.id, false);
  const old = branches.filter((b) => b.name.startsWith(BACKUP_PREFIX)).sort((a, b) => b.name.localeCompare(a.name)).slice(BACKUPS_KEPT - 1);
  for (const b of old) await env.neon!.deleteBranch(project, b.id);
  await say.done(`Backed up the prod database as ${name}.`);
}

// A sending domain goes once no app sends from it, and only when the instance made it: one already in
// Resend, such as an address's from before the instance, stays. `app` sends from `now` after this run.
async function releaseDomain(env: DeployEnv, name: string, app: string, now: string | undefined, say: Say): Promise<void> {
  if (!env.resend || name === now || !(await env.owned.has(ownedDomain(name)))) return;
  if ((await env.sender.get())?.domain === name) return;
  if ((await env.apps()).some((a) => a.name !== app && a.sending === name)) return;
  const domain = await env.resend.findDomain(name);
  if (domain) {
    await say.doing(`Deleting the sending domain ${name}`);
    const zone = zoneFor(name, await env.cf.zones(env.account));
    for (const r of zone ? (domain.records ?? []) : []) {
      for (const e of await env.cf.records(zone!.id, `${r.name}.${zone!.name}`)) if (e.type === r.type && e.comment?.startsWith(dnsComment(""))) await env.cf.deleteRecord(zone!.id, e.id);
    }
    await env.resend.deleteDomain(domain.id);
    await say.done(`Deleted the sending domain ${name}, which no app sends from now.`);
  }
  await env.owned.set(ownedDomain(name), false);
}

// The records the instance made below an address, except a sending domain's that Resend still holds; answers how many went.
async function dropRecords(env: DeployEnv, zone: string, app: string, under: (name: string) => boolean): Promise<number> {
  const held = env.resend ? (await env.resend.domains()).map((d) => d.name) : [];
  const needless = (await env.cf.commented(zone, dnsComment(app))).filter((r) => under(r.name) && !held.some((h) => r.name.endsWith(`.${h}`)));
  for (const record of needless) await env.cf.deleteRecord(zone, record.id);
  return needless.length;
}

// An address the app moved away from: its domains, its previews' domains and keys, and its sending
// domain and records once nothing sends from them.
async function retireAddress(env: DeployEnv, app: App, old: { address: string; zone: { id: string } }, sending: string | undefined, say: Say): Promise<void> {
  await say.doing(`Retiring the app's old address ${old.address}`);
  const ours = new Set([app.name, ...app.previews.map((pr) => names(app.name, { kind: "preview", pr }).worker)]);
  for (const hostname of [old.address, ...app.previews.map((pr) => previewAddress(pr, old.address))]) {
    for (const d of await env.cf.domains(env.account, hostname)) if (d.hostname === hostname && ours.has(d.service)) await env.cf.detachDomain(env.account, d.id);
  }
  if (env.resend) {
    await dropKeys(env.resend, [old.address, ...app.previews.map((pr) => previewAddress(pr, old.address))], [], sendingKeys(app));
    await releaseDomain(env, old.address, app.name, sending, say);
  }
  await dropRecords(env, old.zone.id, app.name, (name) => name === old.address || name.endsWith(`.${old.address}`));
  await say.done(`${old.address} no longer serves the app.`);
}

// Removes a preview: its Worker, database and sending key. Its files expire on their own.
export async function cleanup(env: DeployEnv, app: App, run: Run, save: (run: Run) => Promise<void>): Promise<Outcome> {
  const say = new Reporter(run, save, env.now);
  if (run.target.kind !== "preview") throw new SetupError("Only a preview is cleaned up.");
  const pr = run.target.pr;
  const n = names(app.name, run.target);
  await removeWorker(env, n.worker, n.hyperdrive, say);
  await dropPreviewData(env, app, run.target, "any", say);
  const key = targetKey(run.target);
  await deleteKeys(env, [previewAddress(pr, app.address)], app.setups?.[key]?.mail?.key ?? [], say);
  const without = <T>(kept: Record<string, T> | undefined) => kept && Object.fromEntries(Object.entries(kept).filter(([k]) => k !== key));
  return { patch: { previews: app.previews.filter((p) => p !== pr), ...(app.setups ? { setups: without(app.setups) } : {}), ...(app.checks ? { checks: without(app.checks) } : {}) } };
}

async function deleteKeys(env: DeployEnv, hostnames: string[], ids: string | string[], say: Say): Promise<void> {
  if (!env.resend) return;
  await say.doing("Deleting its sending keys");
  if (await dropKeys(env.resend, hostnames, [ids].flat())) await say.done("Deleted its sending keys in Resend.");
}

async function removeWorker(env: DeployEnv, worker: string, hyperdrive: string, say: Say): Promise<void> {
  await say.doing(`Deleting the Worker ${worker}`);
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
// default sender stays while other apps send email, until another is chosen. Safe to run again.
// Answers what it kept of the app's data, for the app to have again when added back.
export async function remove(env: DeployEnv, app: App, data: boolean, say: Say): Promise<App["resources"] | undefined> {
  if (await isSender(env, app)) await env.sender.set(undefined);
  for (const pr of app.previews) {
    const n = names(app.name, { kind: "preview", pr });
    await removeWorker(env, n.worker, n.hyperdrive, say);
  }
  const prod = names(app.name, { kind: "prod" });
  await removeWorker(env, prod.worker, prod.hyperdrive, say);
  for (const d of await env.cf.domains(env.account, app.address)) if (d.service === app.name) await env.cf.detachDomain(env.account, d.id);
  await deleteKeys(env, [app.address, ...app.previews.map((pr) => previewAddress(pr, app.address))], sendingKeys(app), say);
  if (env.resend) for (const name of new Set([app.sending ?? app.address, app.address])) await releaseDomain(env, name, app.name, undefined, say);
  await say.doing("Deleting its DNS records");
  if (await dropRecords(env, app.zone.id, app.name, () => true)) await say.done("Deleted the DNS records the instance made for it.");
  const previews = names(app.name, { kind: "preview", pr: 0 });
  // Held uploads are never the app's data, so they go either way.
  for (const bucket of [prod.uploads, previews.uploads]) await removeBucket(env, app.name, bucket, say);
  const id = app.resources.neonProject;
  const gone = !!id && !!env.neon && !(await env.neon.project(id));
  if (!data) {
    if (gone) await say.warn(`The app's Neon project ${id} is gone, so no database is kept; adding the app back starts an empty one.`);
    await say.done(`Kept the app's ${gone ? "" : "database and "}files; adding it back with the same name finds them.`);
    return gone ? undefined : app.resources;
  }
  if (gone) await say.done(`The app's Neon project ${id} was gone already.`);
  else if (env.neon && id) {
    await say.doing("Deleting the app's Neon project");
    await env.neon.deleteProject(id);
    await say.done("Deleted the app's Neon project and every backup in it.");
  } else if (id) await say.warn(`This instance has no Neon key, so the app's Neon project ${id} stays, with its database and backups; delete it in Neon.`);
  for (const bucket of [prod.bucket, previews.bucket]) await removeBucket(env, app.name, bucket, say);
  return undefined;
}

// Whether it is the default sender; refused while other apps send from its domain.
export async function isSender(env: DeployEnv, app: App): Promise<boolean> {
  if ((await env.sender.get())?.app !== app.name) return false;
  const others = (await env.apps()).filter((a) => a.name !== app.name && a.sending).map((a) => a.name);
  if (others.length) throw new SetupError(`${app.name} is the default sender, and ${list(others)} send${others.length === 1 ? "s" : ""} email too; choose another app to send from in Settings, Email, then remove ${app.name}.`);
  return true;
}

async function removeBucket(env: DeployEnv, app: string, bucket: string, say: Say): Promise<void> {
  await say.doing(`Deleting the file bucket ${bucket}`);
  if (!(await env.cf.bucketExists(env.account, bucket)) || !(await env.owned.has(`bucket:${bucket}`))) return;
  const entry = { bucket, since: env.now().toISOString(), app };
  if (await deleteOrEmpty(env.cf, env.account, env.emptying, entry)) {
    await env.owned.set(`bucket:${bucket}`, false);
    await say.done(`Deleted the file bucket ${bucket}.`);
  } else await say.done(expiring(entry));
}

export type { Zone };
