// The admin API for apps: adding one from a Source, its page, deploying it, its secrets and its
// removal, each scoped to who is asking; and the GitHub events that deploy apps by themselves.

import { factsOf, nameOf, targetKey } from "./app-setup.ts";
import { APP_NAME, CONFIG_FILE, firstOwner, HOSTNAME, names, needs, ownMail, readConfig, zoneFor, type App, type Source, type Target } from "./apps.ts";
import { Cloudflare, SetupError } from "./cloudflare.ts";
import { admitted, claimed, stored, syncAccess, watchGitHubApp, type Context } from "./complete.ts";
import { isSender, remove, runStep, STEP_TRIES, stopped, type Builder, type DeployEnv, type Progress, type Run } from "./deploy.ts";
import { emptyBy } from "./emptying.ts";
import { GitHubRepo, installUrl, type GitHubApp } from "./github.ts";
import { stillKeyed } from "./mailer.ts";
import { Neon } from "./neon.ts";
import { ownerTargets, resetOwner } from "./owner.ts";
import type { Release } from "./release.ts";
import { Resend } from "./resend.ts";
import { retirable, retire, type RetireEnv } from "./retire.ts";
import { causeFor } from "./run-list.ts";
import { active, Reporter, type Say, type Wait } from "./runs.ts";
import { causeOf } from "./updates.ts";
import { ADMIN_PATH, EMAIL, type InstanceRecord, type Viewer } from "./setup.ts";

export interface AppContext extends Context {
  builder?: (run: string) => Builder;
  // What this version of the instance is, as its build wrote it.
  release?: () => Promise<Release>;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export const github = (ctx: Context): GitHubApp | undefined => (ctx.secrets.GITHUB_APP ? (JSON.parse(ctx.secrets.GITHUB_APP) as GitHubApp) : undefined);

export function deployEnv(ctx: AppContext, record: InstanceRecord, host: string, appSecrets: Record<string, string>): DeployEnv {
  const { secrets, fetcher } = ctx;
  if (!secrets.CLOUDFLARE_API_TOKEN) throw new SetupError("This instance has no Cloudflare token; the super admin adds it in Settings.");
  return {
    account: record.account,
    script: record.script,
    host,
    cf: new Cloudflare(secrets.CLOUDFLARE_API_TOKEN, fetcher, true),
    ...(secrets.NEON_API_KEY ? { neon: new Neon(secrets.NEON_API_KEY, fetcher) } : {}),
    ...(secrets.RESEND_API_KEY ? { resend: new Resend(secrets.RESEND_API_KEY, fetcher) } : {}),
    ...(github(ctx) ? { github: github(ctx)!, widened: () => watchGitHubApp(ctx) } : {}),
    builder: ctx.builder ?? (() => ({ fetch: async () => Response.json({ error: "no build machine" }, { status: 500 }), destroy: async () => {} })),
    machine: async () => {
      if (!ctx.release) throw new SetupError("This version of the instance does not say which build machine is its own.");
      return (await ctx.release()).machine;
    },
    appSecrets,
    owned: { has: (r) => ctx.apps.owns(r), set: (r, owned) => ctx.apps.own(r, owned) },
    emptying: ctx.apps,
    apps: () => ctx.apps.list(),
    sender: {
      get: async () => (await ctx.store.get())?.sender,
      set: async (sender) => void (await ctx.store.change({ kind: "set", fields: { sender } })),
    },
    access: {
      missing: async (emails) => {
        const inside = await admitted(ctx, record);
        return emails.filter((e) => !inside.has(e));
      },
      sync: async () => {
        const now = await ctx.store.get();
        if (now) await syncAccess(ctx, now);
      },
    },
    fetcher,
    now: () => new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  };
}

export const random = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

export function newRun(app: string, kind: Run["kind"], target: Run["target"], ref: string, by: string, commit?: string): Run {
  const id = `${Date.now().toString(36)}-${random(4)}`;
  return { id, app, kind, target, ref, ...(commit ? { commit } : {}), by, state: "queued", done: [], warnings: [], queuedAt: new Date().toISOString() };
}

// The next step of an app's run, on the app as it is now. What a step made is kept on the app as it ends,
// so a later one that waits long never undoes what an admin changed meanwhile.
export async function appStep(ctx: AppContext, record: InstanceRecord, host: string, run: Run, save: (run: Run) => Promise<void>, progress: Progress, stopping?: () => Promise<boolean>): Promise<boolean | Wait> {
  const app = await ctx.apps.get(run.app);
  if (run.kind === "remove" || run.kind === "retire") {
    const say = new Reporter(run, save);
    const what = run.kind === "remove" ? `Removing ${run.app}` : `Retiring ${run.worker}`;
    if (progress.tries > STEP_TRIES) throw new SetupError(`${what} was cut off ${STEP_TRIES} times; Try again goes on with what is left.`);
    if (progress.tries > 1) await say.done(`${what} was cut off; going on with what is left.`);
    if (run.kind === "retire") {
      const env = retireEnv(ctx, record, host);
      await retire(env, await retirable(env, run.worker), false, say);
    } else {
      if (app) await removeApp(ctx, record, host, app, run.data === true, say);
      await say.done(`Removed ${run.app}.`);
    }
    return false;
  }
  if (!app) throw new Error(`${run.app} is no longer an app here.`);
  const source = await ctx.apps.source(app.source);
  if (!source) throw new Error(`${app.source}, the Source ${app.name} deploys, is gone.`);
  const env = { ...deployEnv(ctx, record, host, await ctx.apps.secrets(app.name)), ...(stopping ? { stopping } : {}) };
  const more = await runStep(env, { ...app, repo: source.repo }, run, save, progress);
  if (more === true && Object.keys(progress.patch).length) {
    await ctx.apps.patch(app.name, progress.patch);
    progress.patch = {};
  }
  return more;
}

// Clears up after an app's run someone stopped under way.
export async function appStopped(ctx: AppContext, record: InstanceRecord, host: string, run: Run): Promise<void> {
  const app = await ctx.apps.get(run.app);
  const source = app && (await ctx.apps.source(app.source));
  if (source) await stopped(deployEnv(ctx, record, host, {}), { ...app, repo: source.repo }, run);
}

async function removeApp(ctx: AppContext, record: InstanceRecord, host: string, app: App, data: boolean, say: Say): Promise<void> {
  const kept = await remove(deployEnv(ctx, record, host, {}), app, data, say);
  if (app.admins.length) {
    await say.doing("Updating who Cloudflare Access lets in to this instance");
    await syncAccess(ctx, record, undefined, app.name);
    await say.done(`Cloudflare Access lets nobody in as ${app.name}'s admin now.`);
  }
  // Last, so a removal that stops before finds the app again.
  await ctx.apps.delete(app.name, kept);
}

export function retireEnv(ctx: AppContext, record: InstanceRecord, host: string): RetireEnv {
  const { cf, neon, resend, account, now } = deployEnv(ctx, record, host, {});
  return { cf, ...(neon ? { neon } : {}), ...(resend ? { resend } : {}), account, script: record.script, host, apps: ctx.apps, now };
}

// Retiring a Worker outside the instance: what it would delete and keep, read while the caller waits, or
// with "dryRun": false a run on the app that took its address.
export async function retireRoute(ctx: AppContext, who: Viewer, body: Record<string, unknown>, done: string[]) {
  if (who.role !== "super") throw new SetupError("Only the super admin retires a Worker outside the instance.");
  const env = retireEnv(ctx, await claimed(ctx), ctx.self.host);
  const found = await retirable(env, body.worker);
  if (body.dryRun !== false) return retire(env, found, true, new Reporter({ done, warnings: [] as string[] } as Run, async () => {}));
  const { taker, worker } = found;
  if (taker.removing) throw new SetupError(`${taker.name} is being removed.`);
  const going = (await ctx.apps.runs(taker.name)).find((r) => active(r) && r.kind === "retire" && r.worker === worker);
  const run = going ?? { ...newRun(taker.name, "retire", { kind: "prod" }, "", who.email), worker };
  if (going) done.push(`${worker} is being retired already, by ${going.by}.`);
  else {
    await ctx.apps.enqueue(run, ctx.self.host);
    done.push(`Queued retiring ${worker}, which ${taker.name}'s page shows.`);
  }
  return { worker, app: taker.name, dryRun: false, run: run.id };
}

// Queues a deploy of the Source's newest commit, answering its run.
async function queueDeploy(ctx: AppContext, app: string, source: Source | undefined, by: string, more: Partial<Run> = {}): Promise<{ run: string }> {
  const run = { ...newRun(app, "deploy", { kind: "prod" }, source?.repo.defaultBranch ?? "main", by), ...more };
  await ctx.apps.enqueue(run, ctx.self.host);
  return { run: run.id };
}

// The runs that deploy, clean up or check an app since it was last added: not its removal, nor a Worker's retired for it, nor a reset of its owner.
export const workOn = (runs: Run[]) => runs.slice(runs.findLastIndex((r) => r.kind === "remove" && r.state === "done") + 1).filter((r) => r.kind !== "remove" && r.kind !== "retire" && r.kind !== "owner");

// A run that compares the app, or one of its previews, with how it should be set up and puts right what is
// missing; should only a deploy do that, it deploys the commit that runs now.
export async function newCheck(ctx: AppContext, app: App, target: Target, by: string): Promise<Run> {
  const deploys = target.kind === "preview" ? (await runsOf(ctx, app, target)).filter((r) => r.kind !== "cleanup") : [];
  const now = factsOf(app, target) ?? (target.kind === "prod" ? app.deployed : (deploys.at(-1) ?? { ref: `refs/pull/${target.pr}/head`, commit: undefined }));
  return newRun(app.name, "check", target, now?.ref ?? (await ctx.apps.source(app.source))?.repo.defaultBranch ?? "main", by, now?.commit);
}

export const runsOf = async (ctx: AppContext, app: App, target: Target) => workOn(await ctx.apps.runs(app.name)).filter((r) => targetKey(r.target) === targetKey(target));

// What puts an app or a preview right: the run that failed again, or, when none did, a check.
async function repair(ctx: AppContext, app: App, source: Source, target: Target, by: string, done: string[]): Promise<{ run: string }> {
  const name = nameOf(app.name, target);
  const runs = await runsOf(ctx, app, target);
  const going = runs.find(active);
  if (going) {
    done.push(`${name} is being worked on already.`);
    return { run: going.id };
  }
  // One stopped changed nothing, so what failed before it is what is left to put right.
  const last = runs.findLast((r) => r.state !== "stopped");
  if (target.kind === "preview" && !app.previews.includes(target.pr) && last?.state !== "failed") throw new SetupError(`${app.name} has no preview ${target.pr}.`);
  const again = last?.state === "failed" && last.kind !== "check" ? last : undefined;
  let run: Run;
  if (again) {
    // The newest of its branch, unless it was the commit that runs already being deployed again.
    const same = again.commit === (factsOf(app, target)?.commit ?? app.deployed?.commit);
    run = newRun(app.name, again.kind, target, target.kind === "prod" ? source.repo.defaultBranch : again.ref, by, same ? again.commit : undefined);
    done.push(`Queued ${again.kind === "cleanup" ? "the cleanup" : "a deploy"} of ${name} again.`);
  } else {
    run = await newCheck(ctx, app, target, by);
    done.push(`Queued a check of ${name}, which puts right what is missing.`);
  }
  await ctx.apps.enqueue({ ...run, asked: true }, ctx.self.host);
  return { run: run.id };
}

// Stops a deploy, the app's or a preview's, for whoever may start one.
async function stopRun(ctx: AppContext, app: App, id: string, by: string, done: string[]): Promise<{ run: string }> {
  const run = (await ctx.apps.runs(app.name)).find((r) => r.id === id);
  if (run && run.kind !== "deploy") throw new SetupError("Only a deploy or a preview's can be stopped.");
  const answer = run ? await ctx.apps.stopRun(app.name, id, by) : "none";
  if (answer === "none") throw new SetupError(`${app.name} has no such run.`);
  if (answer === "ended") throw new SetupError("This run has ended already.");
  if (answer === "changing") {
    const name = nameOf(app.name, run!.target);
    throw new SetupError(`This deploy is changing ${name} now, so it goes on to its end: stopped part way, it could leave ${name} broken.`);
  }
  done.push(answer === "stopped" ? "Stopped: it was still queued, so it never ran." : "Stopping it: its build machine is destroyed, and what is live stays as it is.");
  return { run: id };
}

export const sees = (who: Viewer, app: App) => who.role !== "app" || app.admins.includes(who.email);
export const manages = (who: Viewer) => who.role !== "app";

export async function attempt(step: (done: string[]) => Promise<unknown>): Promise<Response> {
  const done: string[] = [];
  try {
    const extra = await step(done);
    return json({ done, ...(extra && typeof extra === "object" ? extra : {}) });
  } catch (error) {
    if (error instanceof SetupError) return json({ done, error: error.message, ...(error instanceof TakeOver ? { takeOver: error.worker, ...(error.confirm ? { confirm: error.confirm } : {}) } : {}) }, 400);
    console.error(error);
    return json({ done, error: `Something went wrong that the instance did not expect: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}` }, 400);
  }
}

export const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function emails(value: unknown): string[] {
  const list = (Array.isArray(value) ? value.map(String) : text(value).split(/[\s,]+/)).map((e) => e.trim().toLowerCase()).filter(Boolean);
  const bad = list.filter((e) => !EMAIL.test(e));
  if (bad.length) throw new SetupError(`Not valid email addresses: ${bad.join(", ")}.`);
  return [...new Set(list)];
}

// Who signs in to the instance is a person's choice: an agent's key may outlive the approver's
// intent, and revoking it would leave everyone it let in.
function agentAdmins(who: Viewer, ctx: AppContext, name: string, asked: unknown, current: string[]): Response | undefined {
  if (!who.agent || asked === undefined) return undefined;
  const unchanged = () => {
    try {
      return emails(asked).sort().join() === [...current].sort().join();
    } catch {
      return false;
    }
  };
  if (unchanged()) return undefined;
  const page = `https://${ctx.self.host}${ADMIN_PATH}/apps/${name}`;
  return json({ done: [], error: `An agent never names who administers an app; a platform admin does that signed in, on ${page}.`, page }, 403);
}

// Whoever is the first owner takes the app, so that is a person's choice too.
function agentOwner(who: Viewer, ctx: AppContext, at: string, asked: unknown, allowed: string): Response | undefined {
  if (!who.agent || asked === undefined || text(asked).toLowerCase() === allowed) return undefined;
  const page = `https://${ctx.self.host}${ADMIN_PATH}/apps/${at}`;
  return json({ done: [], error: `An agent never chooses an app's first owner; a platform admin does that signed in, on ${page}.`, page }, 403);
}

function ownerAddress(value: unknown): string {
  const owner = text(value).toLowerCase();
  if (!EMAIL.test(owner)) throw new SetupError(owner ? `The first owner's address, ${owner}, is not an email address.` : "Give the first owner's email address.");
  return owner;
}

// Makes an existing account the app's owner with a new password, in prod's database or a preview's, and
// keeps that it was done, never the password, among the app's runs.
async function ownerRoute(ctx: AppContext, record: InstanceRecord, app: App, who: Viewer, body: Record<string, unknown>, done: string[]) {
  if (body.pr !== undefined && !Number.isInteger(body.pr)) throw new SetupError("A preview is named by its pull request's number.");
  const target: Target = body.pr === undefined ? { kind: "prod" } : { kind: "preview", pr: body.pr as number };
  const { neon, fetcher } = deployEnv(ctx, record, ctx.self.host, {});
  if (!neon) throw new SetupError("This instance has no Neon key; the super admin adds one in Settings, Database.");
  const startedAt = new Date().toISOString();
  done.push(...(await resetOwner({ neon, fetcher }, app, target, body.email, body.password)));
  const run: Run = { ...newRun(app.name, "owner", target, "", who.email), state: "done", done: [...done], startedAt, finishedAt: new Date().toISOString() };
  await ctx.apps.record(run);
  return { run: run.id };
}

// The app's folder in its repo, never a path that climbs out of it.
export function folder(value: unknown): string {
  const dir = text(value).replace(/^\/+|\/+$/g, "");
  if (dir && dir.split("/").some((part) => part === "" || part === "." || part === ".." || part.includes("\\"))) throw new SetupError("Name the app's folder as a path inside its repo, such as apps/web, without . or .. parts.");
  return dir;
}

function build(value: unknown): App["build"] {
  const input = (value ?? {}) as Record<string, unknown>;
  const out: App["build"] = {};
  for (const key of ["install", "build"] as const) if (typeof input[key] === "string") out[key] = (input[key] as string).trim();
  return out;
}

export async function appRoute(request: Request, route: string, who: Viewer, ctx: AppContext): Promise<Response> {
  const record = await claimed(ctx);
  const body = request.method === "POST" ? (((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>) : {};
  const post = request.method === "POST";

  if (route === "" && !post) {
    const apps = (await ctx.apps.list()).filter((a) => sees(who, a));
    const sources = await ctx.apps.sources();
    const rows = await Promise.all(apps.map(async (a) => ({ ...summary(a, sources), last: (await ctx.apps.runs(a.name)).findLast((r) => r.kind !== "retire" && r.kind !== "owner") })));
    const emptying = manages(who) ? (await ctx.apps.emptying()).map((e) => ({ ...e, by: emptyBy(e) })) : [];
    return json({ apps: rows, ...(emptying.length ? { emptying } : {}), canAdd: manages(who), now: new Date().toISOString() });
  }

  if (route === "inspect" && post) {
    if (!manages(who)) return json({ error: "Only platform admins add apps." }, 403);
    return attempt(async () => inspect(ctx, record, text(body.source), folder(body.dir)));
  }

  if (route === "add" && post) {
    if (!manages(who)) return json({ error: "Only platform admins add apps." }, 403);
    const refused = agentAdmins(who, ctx, text(body.name), body.admins, []);
    if (refused) return refused;
    // An agent names only the person it acts for.
    const owner = agentOwner(who, ctx, "new", text(body.owner) || undefined, who.email);
    if (owner) return owner;
    return attempt((done) => add(ctx, record, who, body, done));
  }

  const [name = "", action = ""] = route.split("/");
  const app = await ctx.apps.get(name);
  if (!app && action === "" && !post && manages(who)) {
    // Removed: whoever watches its page still sees how that went.
    const run = (await ctx.apps.runs(name)).findLast((r) => r.kind === "remove" && r.state === "done");
    if (run) return json({ removed: run, now: new Date().toISOString() });
  }
  if (!app || !sees(who, app)) return json({ error: "No such app." }, 404);

  const source = await ctx.apps.source(app.source);
  if (!source) return json({ error: `${app.source}, the Source ${app.name} deploys, is gone.` }, 404);

  if (action === "" && !post) {
    const declared = await ctx.apps.secrets(app.name);
    const repo = new GitHubRepo(source.repo.owner, source.repo.name, github(ctx), ctx.fetcher);
    let secretNames: string[] = Object.keys(declared);
    let installed = false;
    let auth = factsOf(app, { kind: "prod" })?.auth ?? false;
    try {
      installed = await repo.installed();
      const textAt = await repo.file(app.dir ? `${app.dir}/${CONFIG_FILE}` : CONFIG_FILE, app.deployed?.commit ?? source.repo.defaultBranch);
      if (textAt) {
        const { features } = readConfig(textAt, app.name, app.address);
        secretNames = [...new Set([...features.secrets, ...secretNames])];
        auth = Boolean(features.auth);
      }
    } catch {
      // The page still shows what it has.
    }
    const gh = github(ctx);
    return json({
      app: summary(app, [source]),
      email: { from: app.sending, ...(app.setups?.prod?.mail?.key ? { note: stillKeyed(source) } : {}), own: app.ownDomain === true, ...(app.mailDomain ? { held: app.mailDomain } : {}), sender: record.sender?.app === app.name, ...(manages(who) ? { domains: await heldDomains(ctx, record).catch(() => []) } : {}) },
      admins: app.admins,
      ...(auth ? { owner: firstOwner(app) } : {}),
      ownerTargets: ownerTargets(app),
      previewsCopyProd: app.previewsCopyProd === true,
      build: build(app.build),
      runs: (await ctx.apps.runs(app.name)).filter((r) => manages(who) || r.kind !== "retire").reverse().map((r) => causeFor(who, r)),
      // Write-only: only whether each is set.
      secrets: secretNames.map((s) => ({ name: s, set: Boolean(declared[s]) })),
      installed,
      ...(gh && !installed ? { installUrl: installUrl(gh, source.repo) } : {}),
      canManage: manages(who),
      now: new Date().toISOString(),
    });
  }
  if (!post) return json({ error: "Not found." }, 404);

  const removal = (await ctx.apps.runs(app.name)).findLast((r) => r.kind === "remove");
  if (app.removing && action !== "remove" && action !== "stop" && !(action === "deploy" && !active(removal))) {
    return json({ done: [], error: active(removal) ? `${app.name} is being removed.` : `Removing ${app.name} stopped part way; remove it again, or deploy it to keep it.` }, 400);
  }

  switch (action) {
    case "deploy":
      return attempt(async (done) => {
        if (source.cloning) throw new SetupError(`${source.repo.owner}/${source.repo.name} is not cloned yet; the super admin clones it again on Sources.`);
        if (app.removing) {
          if (!manages(who)) throw new SetupError(`Removing ${app.name} stopped part way; a platform admin removes it again, or deploys it to keep it.`);
          await ctx.apps.patch(app.name, { removing: undefined });
          if (app.admins.length) await syncAccess(ctx, record);
          done.push(`${app.name} stays; the deploy makes again what removing it had deleted, but never its data.`);
        }
        const queued = await queueDeploy(ctx, app.name, source, who.email);
        done.push(`Queued a deploy of ${source.repo.defaultBranch}.`);
        return queued;
      });
    case "stop":
      return attempt((done) => stopRun(ctx, app, text(body.run), who.email, done));
    case "repair":
      return attempt(async (done) => {
        if (source.cloning) throw new SetupError(`${source.repo.owner}/${source.repo.name} is not cloned yet; the super admin clones it again on Sources.`);
        if (body.pr !== undefined && !Number.isInteger(body.pr)) throw new SetupError("A preview is named by its pull request's number.");
        return repair(ctx, app, source, body.pr === undefined ? { kind: "prod" } : { kind: "preview", pr: body.pr as number }, who.email, done);
      });
    case "settings": {
      if (body.takeOver !== undefined && who.role !== "super") return json({ done: [], error: "Only the super admin takes an address over from a Worker outside the instance." }, 403);
      const refused = agentAdmins(who, ctx, app.name, body.admins, app.admins) ?? agentOwner(who, ctx, app.name, body.owner, firstOwner(app));
      if (refused) return refused;
      const copyProd = body.previewsCopyProd === undefined ? undefined : body.previewsCopyProd === true;
      if (who.agent && copyProd && !app.previewsCopyProd) {
        const page = `https://${ctx.self.host}${ADMIN_PATH}/apps/${app.name}`;
        return json({ done: [], error: `An agent never gives previews prod's data and secrets; a platform admin does that signed in, on ${page}.`, page }, 403);
      }
      return attempt(async (done) => {
        const patch: Partial<App> = {};
        if (body.build !== undefined) patch.build = build(body.build);
        if (body.admins !== undefined) {
          if (!manages(who)) throw new SetupError("Only platform admins change who administers an app.");
          patch.admins = emails(body.admins);
        }
        const owner = body.owner === undefined ? firstOwner(app) : ownerAddress(body.owner);
        if (owner !== firstOwner(app)) {
          if (!manages(who)) throw new SetupError("Only platform admins change an app's first owner.");
          patch.owner = owner;
        }
        if (copyProd !== undefined && copyProd !== (app.previewsCopyProd === true)) {
          if (!manages(who)) throw new SetupError("Only platform admins choose whether an app's previews copy prod.");
          patch.previewsCopyProd = copyProd ? true : undefined;
        }
        const from = body.sendFrom === undefined ? undefined : text(body.sendFrom);
        if (from !== undefined && from !== sendingChoice(app)) {
          if (!manages(who)) throw new SetupError("Only platform admins choose where an app sends email from.");
          Object.assign(patch, { ownDomain: undefined, mailDomain: undefined }, await sendFrom(ctx, record, from));
        }
        const address = body.address === undefined ? app.address : text(body.address).toLowerCase();
        if (address !== app.address) {
          if (!manages(who)) throw new SetupError("Only platform admins change an app's address.");
          const zone = await checkNewAddress(ctx, record, address, app.name);
          const others = await servedBy(ctx, record, address, app.name);
          if (others.length > 1) throw new SetupError(`${address} is served now by the Workers ${others.join(", ")}, outside this instance; remove it from them first.`);
          const [other] = others;
          if (other && who.role !== "super") throw new SetupError(`${address} is served now by the Worker ${other}, outside this instance; only the super admin can take it over.`);
          const why = `${address} is served now by the Worker ${other}, outside this instance. Moving ${app.name} there takes the address over: ${other} stops serving it once ${app.name} is deployed, and nothing else of ${other} changes.`;
          // An agent never takes an address over: the super admin saves it on the app's page, signed in, and confirms there.
          if (other && who.agent) {
            const confirm = `https://${ctx.self.host}${ADMIN_PATH}/apps/${encodeURIComponent(app.name)}?${new URLSearchParams({ address })}`;
            throw new TakeOver(other, `${why} Nothing changed: the super admin, signed in, saves the address at ${confirm} and confirms taking it over there.`, confirm);
          }
          if (other && body.takeOver !== other) throw new TakeOver(other, why);
          Object.assign(patch, { address, zone: { id: zone.id, name: zone.name }, moved: [...(app.moved ?? []).filter((m) => m.address !== address), { address: app.address, zone: app.zone }], ...(other ? { takeOver: other } : {}) });
        }
        await ctx.apps.patch(app.name, patch);
        if (patch.admins) {
          await syncAccess(ctx, record);
          done.push(patch.admins.length ? `${patch.admins.join(", ")} administer ${app.name}.` : `${app.name} has no app admins.`);
        }
        let queued: { run: string } | undefined;
        if (patch.address) {
          queued = await queueDeploy(ctx, app.name, source, who.email);
          done.push(`Queued a deploy that moves ${app.name} from ${app.address} to ${address}.`);
        } else if ("mailDomain" in patch && app.deployed) {
          queued = await queueDeploy(ctx, app.name, source, who.email);
          done.push(`Queued a deploy that sends ${app.name}'s email from ${patch.mailDomain ?? (patch.ownDomain ? "its own address" : "the default sender's domain")}.`);
        } else if (patch.owner) {
          queued = await queueDeploy(ctx, app.name, source, who.email);
        }
        if (patch.owner) done.push(`Once deployed, only ${owner} may make ${app.name}'s first account, which becomes its owner; one it already has stays its owner.`);
        if ("previewsCopyProd" in patch) done.push(patch.previewsCopyProd ? `${app.name}'s previews copy prod's data and get its secrets from their next deploy; anyone who can push a branch to ${source.repo.owner}/${source.repo.name} reads both.` : `${app.name}'s previews start empty and get none of its secrets from their next deploy.`);
        done.push("Saved.");
        return queued;
      });
    }
    case "owner": {
      // A key may outlive its approver's intent, so taking over an account is a person's alone.
      if (who.agent) {
        const page = `https://${ctx.self.host}${ADMIN_PATH}/apps/${app.name}`;
        return json({ done: [], error: `An agent never resets an app's owner; an admin does that signed in, on ${page}.`, page }, 403);
      }
      return attempt((done) => ownerRoute(ctx, record, app, who, body, done));
    }
    case "secret":
      return attempt(async (done) => {
        const key = text(body.key);
        if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new SetupError("A secret's name is UPPER_SNAKE_CASE.");
        const value = typeof body.value === "string" ? body.value : "";
        if (!value) throw new SetupError("Paste the secret's value.");
        await ctx.apps.setSecret(app.name, key, value);
        done.push(`Saved ${key}; the next deploy gives it to the app.`);
      });
    case "remove":
      return attempt(async (done) => {
        if (!manages(who)) throw new SetupError("Only platform admins remove apps.");
        if (text(body.confirm) !== app.name) throw new SetupError(`Type ${app.name} to confirm.`);
        if (app.removing && active(removal)) {
          done.push(`${app.name} is being removed already, by ${removal!.by}.`);
          return { run: removal!.id };
        }
        await isSender(deployEnv(ctx, record, ctx.self.host, {}), app);
        const run: Run = { ...newRun(app.name, "remove", { kind: "prod" }, "", who.email), ...(body.data === true ? { data: true } : {}) };
        await ctx.apps.patch(app.name, { removing: true });
        await ctx.apps.enqueue(run, ctx.self.host);
        done.push(`Queued removing ${app.name}${run.data ? ", with its database and files" : ", keeping its database and files"}.`);
        return { run: run.id };
      });
  }
  return json({ error: "Not found." }, 404);
}

// Settings, Email: the app every other sends from. One already sending from its own address takes the
// part at once; another first deploys to make its sending domain, and apps keep the old one meanwhile.
export async function nominate(ctx: AppContext, who: Viewer, name: string, done: string[]): Promise<{ run: string } | void> {
  const record = await claimed(ctx);
  const app = await ctx.apps.get(name);
  if (!app?.sending) throw new SetupError(`${name} has not deployed with email, so it cannot be the default sender yet.`);
  if (app.removing) throw new SetupError(`${name} is being removed.`);
  if (record.sender?.app === name) return void done.push(`${name} is already the default sender.`);
  const own = ownMail(app);
  const ready = app.sending === own;
  const sender = { app: name, domain: ready ? own : (record.sender?.domain ?? app.sending) };
  await ctx.store.change({ kind: "set", fields: { sender } });
  if (ready) return void done.push(`${name} is the default sender; other apps send from ${own}, each from its next deploy.`);
  const queued = await queueDeploy(ctx, name, await ctx.apps.source(app.source), who.email, { nominates: true });
  done.push(`${name} is the default sender. Queued a deploy that ${app.mailDomain ? `sends from ${own}` : `makes its sending domain ${own}`}; apps send from ${sender.domain} until then, and switch on their next deploy.`);
  return queued;
}

// The apps that could be the default sender: those that send email, with the domain each would share.
export const senders = async (ctx: AppContext) => (await ctx.apps.list()).filter((a) => a.sending && !a.removing).map((a) => ({ name: a.name, address: ownMail(a) }));

// The sending domains an app may choose: those Resend already holds and has verified, in one of the account's domains.
async function heldDomains(ctx: AppContext, record: InstanceRecord): Promise<string[]> {
  if (!ctx.secrets.RESEND_API_KEY) return [];
  const zones = await stored(ctx).zones(record.account);
  const domains = await new Resend(ctx.secrets.RESEND_API_KEY, ctx.fetcher).domains();
  return domains.filter((d) => d.status === "verified" && zoneFor(d.name, zones)).map((d) => d.name).sort();
}

// Where an app sends email from, as Add app and its settings name it: "default", the default sender's
// domain; "own", a sending domain at its address; or a domain Resend already holds.
const sendingChoice = (app: App) => app.mailDomain ?? (app.ownDomain ? "own" : "default");

async function sendFrom(ctx: AppContext, record: InstanceRecord, choice: string): Promise<Pick<App, "ownDomain" | "mailDomain">> {
  if (choice === "" || choice === "default") return {};
  if (choice === "own") return { ownDomain: true };
  const name = choice.toLowerCase();
  if (!ctx.secrets.RESEND_API_KEY) throw new SetupError("This instance has no Resend key; the super admin adds one in Settings, Email.");
  const held = (await new Resend(ctx.secrets.RESEND_API_KEY, ctx.fetcher).domains()).find((d) => d.name === name);
  if (!held) throw new SetupError(`Resend does not hold ${name}; an app sends only from a sending domain Resend already holds and has verified, or from the default sender's domain or its own address.`);
  if (held.status !== "verified") throw new SetupError(`Resend has not verified ${name} (it is ${held.status}); finish its verification in Resend, Domains (https://resend.com/domains), then choose it.`);
  if (!zoneFor(name, await stored(ctx).zones(record.account))) throw new SetupError(`${name} is not in any of this account's domains, so the instance does not manage it.`);
  return { mailDomain: name };
}

function summary(app: App, sources: Source[]) {
  const source = sources.find((s) => s.name === app.source);
  return {
    name: app.name,
    address: app.address,
    source: app.source,
    repo: source ? `${source.repo.owner}/${source.repo.name}` : "",
    dir: app.dir,
    ...(source?.upstream ? { upstream: { repo: `${source.upstream.owner}/${source.upstream.name}`, ref: source.upstream.ref, commit: source.upstream.commit } } : {}),
    deployed: app.deployed,
    ...(app.takeOver ? { takeOver: app.takeOver } : {}),
    ...(app.tookOver ? { tookOver: app.tookOver } : {}),
    available: source?.available,
    previews: app.previews,
    ...(app.removing ? { removing: true } : {}),
  };
}

// An address an app may have: a hostname in one of the account's domains, and in one the super admin
// lets apps use when they list any, overlapping no other app's. Asks the super admin to confirm taking an
// address from a Worker outside the instance; an agent is answered the page's link to confirm it at.
class TakeOver extends SetupError {
  constructor(
    readonly worker: string,
    message: string,
    readonly confirm?: string,
  ) {
    super(message);
  }
}

// Workers outside the instance serving the address now; a hostname serves one Worker at a time.
// The instance's own Worker and its apps' Workers are never offered to take an address from.
async function servedBy(ctx: AppContext, record: InstanceRecord, address: string, name: string): Promise<string[]> {
  const apps = await ctx.apps.list();
  const domains = (await stored(ctx).domains(record.account, address)).filter((d) => d.hostname === address && d.service !== name);
  for (const d of domains) {
    const app = apps.find((a) => d.service === a.name || d.service.startsWith(`${a.name}--`));
    if (d.service === record.script || app) throw new SetupError(`${address} is served by ${app ? `the app ${app.name}` : "this instance itself"}; choose another address.`);
  }
  return [...new Set(domains.map((d) => d.service))];
}

async function checkNewAddress(ctx: AppContext, record: InstanceRecord, address: string, name: string) {
  if (!HOSTNAME.test(address)) throw new SetupError("The address must be a hostname, like pages.example.com.");
  const overlaps = (other: string) => address === other || address.endsWith(`.${other}`) || other.endsWith(`.${address}`);
  for (const a of await ctx.apps.list()) {
    if (a.name === name) continue;
    if (overlaps(a.address)) throw new SetupError(`${address} overlaps ${a.name}'s address ${a.address}; each app gets an address of its own.`);
    const leaving = (a.moved ?? []).find((m) => overlaps(m.address));
    if (leaving) throw new SetupError(`${address} overlaps ${leaving.address}, which ${a.name} is moving away from; deploy ${a.name} first.`);
  }
  if (address === ctx.self.host) throw new SetupError("That is this instance's own address.");
  const zone = zoneFor(address, await stored(ctx).zones(record.account));
  if (!zone) throw new SetupError(`${address} is not in any of this account's domains; add its domain to Cloudflare first, or choose an address under one of them.`);
  if (!allowed(address, record.appDomains)) throw new SetupError(`${address} is not under a domain apps may use: ${record.appDomains!.join(", ")}. The super admin lists them in Settings, App addresses.`);
  return zone;
}

// The domains apps may use, as the super admin lists them; none listed means every one of the account's.
const allowed = (address: string, list: string[] | undefined) => !list?.length || list.some((d) => address === d || address.endsWith(`.${d}`));

// Settings, App addresses: each a domain of the account's or a subdomain of one. Apps already elsewhere
// stay where they are; only a new address is checked.
export async function appDomains(ctx: AppContext, value: unknown, done: string[]): Promise<void> {
  const record = await claimed(ctx);
  const list = [...new Set((Array.isArray(value) ? value.map(String) : []).map((d) => d.trim().toLowerCase().replace(/^\*?\./, "")).filter(Boolean))];
  const zones = await stored(ctx).zones(record.account);
  const bad = list.filter((d) => !HOSTNAME.test(d) || !zoneFor(d, zones));
  if (bad.length) throw new SetupError(`Not in any of this account's domains: ${bad.join(", ")}.`);
  await ctx.store.change({ kind: "set", fields: { appDomains: list.length ? list : undefined } });
  done.push(list.length ? `New app addresses must be under ${list.join(", ")}.` : "Apps may use any of the account's domains.");
}

// The Source an app is added from: one adopted and cloned, never the instance's own.
async function addable(ctx: AppContext, name: string): Promise<Source> {
  if (!name) throw new SetupError("Pick the Source the app deploys.");
  const source = await ctx.apps.source(name);
  if (!source) throw new SetupError(`There is no Source named ${name}; the super admin adopts one on Sources.`);
  if (source.cloning) throw new SetupError(`${source.repo.owner}/${source.repo.name} is not cloned yet; the super admin clones it again on Sources.`);
  return source;
}

// What Add app shows once a Source is picked: what the app needs.
async function inspect(ctx: AppContext, record: InstanceRecord, name: string, dir: string) {
  const source = await addable(ctx, name);
  const repo = new GitHubRepo(source.repo.owner, source.repo.name, github(ctx), ctx.fetcher);
  const path = dir ? `${dir}/${CONFIG_FILE}` : CONFIG_FILE;
  const text = await repo.file(path, source.repo.defaultBranch);
  const full = `${source.repo.owner}/${source.repo.name}`;
  if (text === undefined) throw new SetupError(`${full} has no ${path} on ${source.repo.defaultBranch}, so it is not a platform app${dir ? "" : "; if the app is in a folder, name the folder"}.`);
  const suggested = (dir ? dir.split("/").at(-1)! : (source.upstream?.name ?? source.repo.name)).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const config = readConfig(text, suggested, "app.invalid");
  const zones = (await stored(ctx).zones(record.account)).map((z) => z.name);
  return {
    repo: { owner: source.repo.owner, name: source.repo.name, private: source.repo.private, defaultBranch: source.repo.defaultBranch },
    needs: needs(config.features),
    auth: Boolean(config.features.auth),
    warnings: config.warnings,
    zones: (record.appDomains?.length ? record.appDomains : zones).slice().sort(),
    name: suggested,
    ...(config.features.email ? { email: { sender: record.sender?.domain, domains: await heldDomains(ctx, record) } } : {}),
  };
}

// Adding an app checks everything, then deploys its Source's repo; no GitHub step.
async function add(ctx: AppContext, record: InstanceRecord, who: Viewer, body: Record<string, unknown>, done: string[]) {
  const name = text(body.name);
  if (!APP_NAME.test(name)) throw new SetupError("The name must be 3 to 50 characters of a-z, 0-9 and single hyphens, starting with a letter.");
  const address = text(body.address).toLowerCase();
  const admins = emails(body.admins);
  const owner = ownerAddress(text(body.owner) || who.email);
  const dir = folder(body.dir);
  const source = await addable(ctx, text(body.source));

  if (await ctx.apps.get(name)) throw new SetupError(`There is already an app named ${name}.`);
  const cf = stored(ctx);
  if (name === record.script || (await cf.script(record.account, name))) throw new SetupError(`This Cloudflare account already has a Worker named ${name}; choose another name.`);
  const n = names(name, { kind: "prod" });
  const previews = names(name, { kind: "preview", pr: 0 });
  const taken = [
    ...((await cf.hyperdriveList(record.account)).some((h) => h.name === n.hyperdrive) && !(await ctx.apps.owns(`hyperdrive:${n.hyperdrive}`)) ? [`a Hyperdrive connection named ${n.hyperdrive}`] : []),
    ...(await Promise.all([n.bucket, n.uploads, previews.bucket, previews.uploads].map(async (b) => ((await cf.bucketExists(record.account, b)) && !(await ctx.apps.owns(`bucket:${b}`)) ? [`a file bucket named ${b}`] : [])))).flat(),
  ];
  if (taken.length) throw new SetupError(`This Cloudflare account already has ${taken.join(" and ")} that this instance did not make; choose another name.`);
  const zone = await checkNewAddress(ctx, record, address, name);
  const others = await servedBy(ctx, record, address, name);
  if (others.length) throw new SetupError(`${address} is served now by the Worker ${others.join(", ")}, outside this instance. Add the app at another address, then move it to ${address} from its Settings, which offers to take the address over.`);
  done.push(`${address} is in the account's domain ${zone.name}.`);

  const full = `${source.repo.owner}/${source.repo.name}`;
  const path = dir ? `${dir}/${CONFIG_FILE}` : CONFIG_FILE;
  const config = await new GitHubRepo(source.repo.owner, source.repo.name, github(ctx), ctx.fetcher).file(path, source.repo.defaultBranch);
  if (config === undefined) throw new SetupError(`${full} has no ${path}.`);
  const { features } = readConfig(config, name, address);
  done.push(`Read ${path} from ${full}.`);
  const email = await sendFrom(ctx, record, text(body.sendFrom));
  if (email.mailDomain) done.push(`${name} sends email from ${email.mailDomain}, which Resend holds and has verified.`);

  const resources = (await ctx.apps.kept(name)) ?? {};
  if (resources.neonProject) done.push(`Found the Neon project ${resources.neonProject}, kept when ${name} was removed; ${name} goes back on it.`);

  await ctx.apps.put({ name, source: source.name, dir, address, zone: { id: zone.id, name: zone.name }, ...email, admins, owner, build: build(body.build), resources, previews: [], addedBy: who.email, addedAt: new Date().toISOString() });
  if (admins.length) {
    await syncAccess(ctx, record);
    done.push(`Cloudflare Access lets in ${admins.join(", ")} as ${name}'s admins.`);
  }
  if (features.auth) done.push(`Only ${owner} may make ${name}'s first account, which becomes its owner.`);
  done.push(`Added ${name}.`);
  // Its page opens on that run, so what was checked here is its first steps.
  const queued = await queueDeploy(ctx, name, source, who.email, { done: [...done] });
  done.push(`Queued its first deploy of ${full}.`);
  return { name, ...queued };
}

// GitHub's events for Sources' repos: a push to the default branch deploys every app on it, unless a
// run already has that commit; a pull request from the same repo gets a preview of each. GitHub also tells
// every App when the repos it is on change, and when its new permissions are accepted.
export async function githubEvent(ctx: AppContext, event: string | null, payload: Record<string, any>): Promise<void> {
  if (event === "installation_repositories" || event === "installation") return void (await watchGitHubApp(ctx));
  const repoId = payload.repository?.id as number | undefined;
  if (!repoId) return;
  const source = (await ctx.apps.sources()).find((s) => s.repo.id === repoId);
  if (!source) return;
  const apps = (await ctx.apps.list()).filter((a) => a.source === source.name && !a.removing);
  const updates = event === "push" ? await ctx.apps.updates(source.name) : [];
  // The merge of an update someone stopped deploys nothing, though GitHub tells of its push after.
  if (updates.some((u) => u.commit === payload.after && (u.stopping || u.state === "stopped"))) return;
  const repoUrl = `https://github.com/${source.repo.owner}/${source.repo.name}`;
  // The push an update of the Source made, which GitHub may tell of before the update knows its commit.
  const update = updates.find(active);
  const merging = update && (update.commit ? update.commit === payload.after : payload.sender?.type === "Bot") ? update : undefined;
  for (const app of apps) {
    if (event === "push" && payload.ref === `refs/heads/${source.repo.defaultBranch}` && payload.after && !payload.deleted) {
      const runs = await ctx.apps.runs(app.name);
      if (runs.some((r) => r.kind === "deploy" && r.state !== "failed" && r.commit === payload.after)) continue;
      const cause = merging ? causeOf(merging) : { what: `a push to ${source.name} by ${payload.pusher?.name ?? "someone"}`, url: `${repoUrl}/commit/${payload.after}` };
      await ctx.apps.enqueue({ ...newRun(app.name, "deploy", { kind: "prod" }, source.repo.defaultBranch, `push by ${payload.pusher?.name ?? "someone"}`, payload.after), cause }, ctx.self.host);
    }
    if (event === "pull_request") {
      const pr = payload.number as number;
      const sameRepo = payload.pull_request?.head?.repo?.id === repoId;
      if (["opened", "synchronize", "reopened"].includes(payload.action) && sameRepo) {
        await ctx.apps.enqueue({ ...newRun(app.name, "deploy", { kind: "preview", pr }, payload.pull_request.head.ref, `pull request ${pr}`, payload.pull_request.head.sha), cause: { what: `pull request ${pr}`, url: `${repoUrl}/pull/${pr}` } }, ctx.self.host);
      }
      // One whose deploy failed or is still going has made things too, though it is no preview yet.
      const has = payload.action === "closed" && (app.previews.includes(pr) || (await ctx.apps.runs(app.name)).some((r) => r.target.kind === "preview" && r.target.pr === pr));
      if (has) {
        await ctx.apps.enqueue({ ...newRun(app.name, "cleanup", { kind: "preview", pr }, payload.pull_request?.head?.ref ?? "", `pull request ${pr} closed`), cause: { what: `closing pull request ${pr}`, url: `${repoUrl}/pull/${pr}` } }, ctx.self.host);
      }
    }
  }
}
