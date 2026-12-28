// An update of a Source, the instance's own included, is a run: the release a person was shown, merged, and
// then followed to its end, each app's deploy, or Cloudflare's build of the instance, the restart onto
// it and its new build machine. It shows on the Source's row, on every admin's page and to agents.
// docs/design.md section 16, Sources and Updating, is the design.

import { nameOf, targetsOf } from "./app-setup.ts";
import { deployEnv, github, newCheck, newRun, random, runsOf, type AppContext } from "./app-routes.ts";
import type { Source, Target, Upstream } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import { machineStep, MachineStopped, readyMachine, STEP_TRIES, type Builder, type DeployEnv, type Run } from "./deploy.ts";
import { checkApp, GitHubRepo, installUrl, type CloudflareBuild, type Repo } from "./github.ts";
import type { Release } from "./release.ts";
import { list } from "./resources.ts";
import { active, Reporter, retries, stop, type Place, type RunRecord, type RunStorage, type Say, type StopAnswer, type StopAsk, type Wait } from "./runs.ts";
import { PLATFORM_SOURCE, type InstanceRecord } from "./setup.ts";

export interface Version {
  ref: string;
  commit: string;
}

export interface Update extends RunRecord {
  kind: "update";
  source: string;
  // The release it merges, the one whose commits were shown, or the one merged already, to finish.
  to?: Version;
  // The waiting releases of Sources shown with the instance's own, which its update brings in too, by Source.
  bring?: Record<string, Version>;
  // The instance's own Source, which Cloudflare builds.
  instance?: true;
  // Its first: the upstream cloned into the new repo, at the version the Source was adopted at.
  clone?: true;
  // The commit an update before this one merged and did not get live everywhere, to finish.
  again?: string;
  // Only brings every app to the version the instance already runs, this one, as after it came by a push.
  converging?: string;
  // The deploys the merge's push started, each app's run once it has one, and then the checks that bring
  // each app, and each preview of it, to how it should be set up; `started` is the one this update queued,
  // where `run` may be someone else's that stands in for it.
  deploys?: { app: string; pr?: number; check?: true; run?: string; started?: string }[];
  // The version of the instance it was stopped under, which the scheduled check then brings no app to.
  left?: string;
  // The instance runs its new version and this brings its apps along, so what waited for that goes ahead.
  bringing?: true;
  // It failed only because runs of apps, or updates of Sources, did, each of which says why itself.
  blamed?: true;
  // Where a person goes about it: the build, or what lets the instance see it.
  link?: { label: string; url: string };
  // Cloudflare's list of builds, while the instance can't see which is this one's.
  builds?: string;
  // The updates of Sources that go with the instance's, whose apps they deploy; `started` ones it queued itself.
  sources?: { source: string; update: string; started?: true }[];
}

export interface Carry {
  found?: Version;
  // The Source's newest commit before the merge.
  head?: string;
  // The commit the instance ran when the update started.
  before?: string;
  mergedAt?: number;
  // When Cloudflare said its build was done, and when the instance first ran it.
  builtAt?: number;
  // What was said once already, so each is said once.
  said: string[];
  waitingSince?: number;
  // Since when a clone waits for GitHub to put the App on its repo.
  askedSince?: number;
  // Of a Source that had the newest already: the apps that run it, to be checked.
  current?: string[];
  // Whether what is checked at the end is listed in the run's deploys.
  listed?: true;
  // When that was.
  since?: number;
}

export interface UpdateProgress extends Place<Carry> {
  restarts?: number;
}

export interface UpdateEnv {
  ctx: AppContext;
  record: InstanceRecord;
  env: DeployEnv;
  release: () => Promise<Release>;
}

export const startUpdate = (): UpdateProgress => ({ step: 0, tries: 0, carry: { said: [] } });

// GitHub sends a push within seconds; past this the instance queues the deploys itself.
export const PUSH_WAIT_MS = 60_000;
// How long Cloudflare is given to put its build on the commit before the page says none has shown.
export const CHECK_WAIT_MS = 5 * 60_000;
// Cloudflare stops a build at 20 minutes; this leaves it time to be queued.
export const BUILD_WAIT_MS = 45 * 60_000;
// How long the instance is given to run the version Cloudflare says it deployed.
export const RESTART_WAIT_MS = 10 * 60_000;

// How long GitHub is given to put the App on a repo the instance just made.
export const REACH_WAIT_MS = 60_000;

// Apps an update checks or deploys at once, each deploy on up to two machines of its own, of which there are ten.
const AT_ONCE = 4;

const DEPLOY_LOOK: Wait = { wait: 3_000 };
const BUILD_LOOK: Wait = { wait: 5_000 };

const short = (commit: string) => commit.slice(0, 7);
const minutes = (ms: number) => Math.round(ms / 60_000);
export const full = (repo: { owner: string; name: string }) => `${repo.owner}/${repo.name}`;

// An upstream's newest release, the only thing an update takes; none while it has made none.
export async function newestRelease(repo: GitHubRepo): Promise<Version | undefined> {
  const ref = await repo.latestRelease();
  return ref === undefined ? undefined : { ref, commit: await repo.commit(`tags/${ref}`) };
}

type Named = { owner: string; name: string };

export interface GitWork {
  from: Named;
  into: Named & { defaultBranch: string };
  commit: string;
  // The release the commit must be, which the machine checks too.
  tag?: string | undefined;
  base?: string | undefined;
  by: string;
  message: string;
}

// What the machine that clones and merges is handed: the one token that writes the repo. It is a
// machine of its own, never a build's, and no app code runs there.
export async function gitInput(ctx: AppContext, { from, into, commit, tag, base, by, message }: GitWork): Promise<string> {
  const gh = github(ctx);
  const { token, workflows } = await new GitHubRepo(into.owner, into.name, gh, ctx.fetcher).writeToken();
  const sourceToken = await new GitHubRepo(from.owner, from.name, gh, ctx.fetcher).token();
  return JSON.stringify({ source: full(from), commit, ...(tag ? { tag } : {}), target: full(into), branch: into.defaultBranch, token, workflows, ...(sourceToken ? { sourceToken } : {}), ...(base ? { base } : {}), author: { name: by, email: by }, message });
}

// Queues an update of a Source, or answers with the one already under way, so asking twice updates once.
export async function queueUpdate(ctx: AppContext, source: string, by: string, to: Version | undefined, { instance, converging, bring, cause }: { instance?: boolean; converging?: string; bring?: Record<string, Version>; cause?: RunRecord["cause"] } = {}): Promise<{ update: Update; already: boolean }> {
  const last = (await ctx.apps.updates(source)).at(-1);
  // One that only brings the apps along never stands in for an update asked for, which goes after it.
  if (last && active(last) && (converging || !last.converging)) return { update: last, already: true };
  // One stopped after its merge left Cloudflare's build going, so there is nothing to build again.
  const again = last?.state === "failed" ? (last.commit ?? last.again) : last?.state === "stopped" && !last.commit ? last.again : undefined;
  const update: Update = { ...fresh(source, by, to?.ref ?? ""), ...(to && !converging ? { to } : {}), ...(instance ? { instance: true } : {}), ...(converging ? { converging } : {}), ...(bring && Object.keys(bring).length ? { bring } : {}), ...(again ? { again } : {}), ...(cause ? { cause } : {}) };
  await ctx.apps.enqueueUpdate(update, ctx.self.host);
  return { update, already: false };
}

// A run in the middle of a sentence.
function named(run: Run | Update): string {
  if (run.kind === "update") return `the ${run.clone ? "clone" : "update"} of ${run.source}`;
  if (run.kind === "retire") return `the retiring of ${run.worker}`;
  return `the ${{ deploy: "deploy", check: "setup check", cleanup: "cleanup", remove: "removal", owner: "owner reset" }[run.kind]} of ${nameOf(run.app, run.target)}`;
}

// Whether an update of a Source follows this run to its end: one it started, or that stands in for one.
const follows = (update: Update | undefined, run: Run) => update !== undefined && (run.cause?.run === update.id || Boolean(update.deploys?.some((d) => d.run === run.id)));

// The runs of an app, of those not ended, that its Source's update under way needs to end: each it follows,
// and what is queued before one, since an app's runs go one at a time.
function needed(update: Update | undefined, its: Run[]): Run[] {
  const last = its.findLastIndex((r) => follows(update, r));
  return its.filter((r, i) => i <= last && (r.state === "queued" || follows(update, r)));
}

// Every app's runs and every Source's updates not ended yet, without the runs that are part of an update.
async function work(ctx: AppContext): Promise<{ running: (Run | Update)[]; queued: (Run | Update)[] }> {
  const [sources, apps] = await Promise.all([ctx.apps.sources(), ctx.apps.list()]);
  const updates = (await Promise.all(sources.map((s) => ctx.apps.updates(s.name)))).flat().filter(active);
  const going = new Map(updates.filter((u) => u.state === "running").map((u) => [u.source, u]));
  const runs = await Promise.all(apps.map(async (a) => {
    const its = (await ctx.apps.runs(a.name)).filter(active);
    const part = needed(going.get(a.source), its);
    return its.filter((r) => !part.includes(r));
  }));
  const all = [...runs.flat(), ...updates];
  return { running: all.filter((r) => r.state === "running"), queued: all.filter((r) => r.state === "queued") };
}

// The update of the instance that everything queued waits for, until its new version runs. Only the first
// in the queue counts, since the ones after it may wait for a run it started.
async function updating(ctx: AppContext, record: InstanceRecord): Promise<Update | undefined> {
  const own = record.repo && (await ctx.apps.updates(record.repo.name)).find(active);
  return own && !own.bringing ? own : undefined;
}

// What an update of the instance starts after, and what is queued behind the one under way.
export async function around(ctx: AppContext, record: InstanceRecord): Promise<{ first: (Run | Update)[]; after: (Run | Update)[] }> {
  const { running, queued } = await work(ctx);
  return { first: running, after: (await updating(ctx, record)) ? queued : [] };
}

// What a queued run waits for, in words. The instance's update waits for all that is running, which its
// push would cut off, unless someone had it go ahead; one that only brings the apps along pushes nothing.
// Any other run waits for the instance's update until the new version runs, but for what an update of a
// Source under way needs to end, since the instance's waits for that. And so that each app deploys once, an
// app's deploy or check waits for its Source's update until that is merged.
export async function waitsFor(ctx: AppContext, record: InstanceRecord, run: Run | Update): Promise<string | undefined> {
  if (run.kind === "update" && run.instance) {
    const first = run.converging || run.ahead ? [] : (await work(ctx)).running;
    return first.length ? `Waiting for ${list(first.map(named))}` : undefined;
  }
  const own = await updating(ctx, record);
  const source = run.kind === "update" ? undefined : (await ctx.apps.get(run.app))?.source;
  const update = source === undefined ? undefined : (await ctx.apps.updates(source)).find(active);
  if (own) {
    const goes = !own.ahead && run.kind !== "update" && update?.state === "running" && needed(update, (await ctx.apps.runs(run.app)).filter(active)).some((r) => r.id === run.id);
    if (!goes) return "Waiting for the update of this instance";
  }
  if ((run.kind !== "deploy" && run.kind !== "check") || run.target.kind !== "prod") return undefined;
  return update && !update.clone && !update.deploys ? `Waiting for the update of ${source}` : undefined;
}

// What the runs an update starts say started them.
export const causeOf = (update: Update): NonNullable<RunRecord["cause"]> => ({ what: update.instance ? (update.converging ? "the check of every app" : "the update of this instance") : `the update of ${update.source}`, run: update.id });

const fresh = (source: string, by: string, ref: string): Update => ({ id: `${Date.now().toString(36)}-${random(4)}`, kind: "update", source, ref, by, state: "queued", done: [], warnings: [], queuedAt: new Date().toISOString() });

// Queues the clone of a Source's upstream into its repo, or answers with the one under way.
export async function queueClone(ctx: AppContext, source: Source, by: string): Promise<{ update: Update; already: boolean }> {
  if (!source.cloning) throw new SetupError(`${source.name} is cloned already.`);
  const last = (await ctx.apps.updates(source.name)).at(-1);
  if (last && active(last)) return { update: last, already: true };
  const { ref, commit } = source.cloning;
  const update: Update = { ...fresh(source.name, by, ref), clone: true, commit };
  await ctx.apps.enqueueUpdate(update, ctx.self.host);
  return { update, already: false };
}

export interface UpdateView extends Omit<Update, "deploys"> {
  deploys?: { app: string; pr?: number; run?: Run }[];
}

// An update with each deploy's own run beside it, as the app's page has it.
export async function updateView(ctx: AppContext, update: Update): Promise<UpdateView> {
  const { deploys, ...rest } = update;
  if (!deploys) return rest;
  return { ...rest, deploys: await Promise.all(deploys.map(async (d) => ({ app: d.app, ...(d.pr !== undefined ? { pr: d.pr } : {}), run: (await ctx.apps.runs(d.app)).find((r) => r.id === d.run) }))) };
}

interface Step extends UpdateEnv {
  run: Update;
  say: Say;
  progress: UpdateProgress;
  carry: Carry;
  from: Named;
  into: Named & { defaultBranch: string };
  base?: string | undefined;
}

const MACHINE_STEP = 1;
const MERGE_STEP = 2;
const STEPS: ((s: Step) => Promise<boolean | Wait>)[] = [check, startMachine, merge, follow, machineOfItsOwn, converge];
const FOLLOW_STEP = 3;
// A clone starts its machine and uses it on the same steps as an update.
const CLONE_STEPS: typeof STEPS = [reach, startMachine, clone];

// Stops an update before its next step. A merge under way finishes first, since it pushes to the repo; the
// machine it would run on is destroyed while it still starts. A clone is made whole, so it goes on.
export async function stopUpdate(storage: RunStorage, ask: StopAsk, builder: (run: string) => Builder): Promise<StopAnswer> {
  let step: number | undefined;
  const answer = await stop<Update, UpdateProgress>(storage, ask, (run, progress) => ((step = progress.step), !run.clone));
  if (answer === "stopping" && step === MACHINE_STEP) await builder(mergeMachine(ask)).destroy().catch(() => undefined);
  return answer;
}

// Clears up after an update stopped under way: stops the deploys and checks it started, each by its own
// rules, and says what stays as the merge left it.
export async function updateStopped({ ctx, env, release }: UpdateEnv, run: Update, { carry }: UpdateProgress): Promise<void> {
  for (const machine of [mergeMachine(run), checkMachine(run)]) await env.builder(machine).destroy().catch(() => undefined);
  if (run.instance) run.left = releaseId(await release());
  if (run.commit) run.done.push(`What was merged into ${run.source} stays merged; no app is deployed with it by this update any more.`);
  if (run.instance && run.commit && !carry.said.includes("live")) run.done.push("Cloudflare builds the instance's new version by itself, which the instance cannot stop, so this instance runs it once that is done.");
  // Each clears up after itself in turn, stopping its own deploys.
  for (const { source, update, started } of run.sources ?? []) {
    if (!started) continue;
    const answer = await ctx.apps.stopUpdate(source, update, run.stoppedBy!).catch((error: unknown) => {
      console.error(`stopping the update of ${source}`, error);
      run.warnings.push(`The update of ${source} could not be stopped; stop it on Sources.`);
    });
    if (answer === "stopped" || answer === "stopping") run.done.push(`Stopped the update of ${source}.`);
  }
  const checks = new Set((run.deploys ?? []).flatMap((d) => d.started ?? []));
  const pushed = (r: Run) => r.kind === "deploy" && r.commit !== undefined && r.commit === run.commit && r.target.kind === "prod" && (r.by === run.by || r.by.startsWith("push by "));
  for (const app of await ctx.apps.list()) {
    const mine = (await ctx.apps.runs(app.name)).filter((r) => active(r) && (checks.has(r.id) || (app.source === run.source && pushed(r))));
    for (const r of mine) {
      const what = `${nameOf(app.name, r.target)}'s ${r.kind}`;
      const answer = await ctx.apps.stopRun(app.name, r.id, run.stoppedBy!).catch((error: unknown) => {
        console.error(`stopping ${what}`, error);
        run.warnings.push(`${what} could not be stopped; stop it on its page.`);
      });
      if (answer === "stopped" || answer === "stopping") run.done.push(`Stopped ${what}.`);
      if (answer === "changing") run.done.push(`${what} is changing it already, so that goes on to its end.`);
    }
  }
}

const again = (run: Update) => (run.clone ? "clone it again" : "update again");
const mergeMachine = (run: { id: string }) => `git-${run.id}`;
const checkMachine = (run: { id: string }) => `check-${run.id}`;

// Runs an update's step, by its progress; true when steps remain.
export async function updateStep(on: UpdateEnv, run: Update, save: (run: Update) => Promise<void>, progress: UpdateProgress): Promise<boolean | Wait> {
  const say = new Reporter(run, save, on.env.now);
  const step = { ...on, run, say, progress, carry: progress.carry, ...(await subject(on, run)) };
  const steps = run.clone ? CLONE_STEPS : STEPS;
  // Begun by a version of the instance that merged whatever was newest, a branch included, and cut off before it did.
  if (!run.to && !run.clone && !run.converging && (progress.step === MACHINE_STEP || progress.step === MERGE_STEP)) {
    await on.env.builder(mergeMachine(run)).destroy().catch(() => undefined);
    progress.carry = { said: [] };
    // The caller goes on to the step after this one: the first.
    progress.step = -1;
    return true;
  }
  if (progress.step !== MACHINE_STEP && progress.step !== MERGE_STEP) return steps[progress.step]!(step);
  const machine = on.env.builder(mergeMachine(run));
  try {
    if (progress.tries > STEP_TRIES) throw new SetupError(`${run.doing?.what ?? "Merging"} was cut off ${STEP_TRIES} times; ${again(run)}.`);
    return await steps[progress.step]!(step);
  } catch (error) {
    if (retries(error, progress) || (await on.env.stopping?.())) throw error;
    await machine.destroy().catch(() => undefined);
    if (!(error instanceof MachineStopped)) throw error;
    progress.restarts = (progress.restarts ?? 0) + 1;
    if (progress.restarts > STEP_TRIES) throw new SetupError(`The machine that ${run.clone ? "clones" : "merges"} was shut down ${STEP_TRIES} times, the last with: ${error.message}; ${again(run)}.`);
    await say.done(`The machine that ${run.clone ? "clones" : "merges"} was shut down (${error.message}); starting a new one.`);
    // The caller goes on to the step after this one: starting the machine.
    progress.step = MACHINE_STEP - 1;
    return true;
  }
}

// What is updated: the repo, its upstream, and the commit last taken from it.
async function subject({ ctx, record }: UpdateEnv, run: Update): Promise<Pick<Step, "from" | "into" | "base">> {
  if (run.instance) {
    if (!record.repo) throw new SetupError("Install the instance's GitHub App on its repo first.");
    return { from: PLATFORM_SOURCE, into: { owner: record.repo.owner, name: record.repo.name, defaultBranch: record.repo.branch }, base: record.source?.commit };
  }
  const source = await ctx.apps.source(run.source);
  if (!source?.upstream) throw new SetupError(`${run.source} is no longer a Source with an upstream here.`);
  return { from: source.upstream, into: source.repo, base: source.upstream.commit };
}

// Keeps what a Source, or the instance's own record, now has.
async function keep({ ctx }: UpdateEnv, run: Update, taken: Version): Promise<void> {
  if (run.instance) return void (await ctx.store.change({ kind: "set", fields: { source: taken, available: undefined } }));
  const upstream = (await ctx.apps.source(run.source))?.upstream;
  await ctx.apps.patchSource(run.source, { upstream: { ...(upstream as Upstream), ...taken }, available: undefined });
}

async function check(s: Step): Promise<boolean> {
  const { ctx, run, say, carry, from, base } = s;
  if (run.converging) {
    await say.done("This instance runs a new version, so every app is brought to it.");
    // The caller goes on to the step after this one: its build machine.
    s.progress.step = FOLLOW_STEP;
    return true;
  }
  const to = (run.to ??= await newestFor(s));
  if (!to) {
    await say.done(`${full(from)} has made no release yet, and only releases are merged, so nothing new comes in.`);
    return false;
  }
  run.ref = to.ref;
  carry.found = to;
  if (run.instance) carry.before = (await s.release()).commit;
  if (to.commit === base) {
    await say.done(`${full(from)} ${to.ref} (${short(to.commit)}) was merged before, so nothing new comes in.`);
    return true;
  }
  await say.doing(`Checking that ${to.ref} is a release of ${full(from)}`);
  const commit = await new GitHubRepo(from.owner, from.name, github(ctx), ctx.fetcher).release(to.ref);
  if (!commit) throw new SetupError(`${full(from)} has no release ${to.ref}, and only releases are merged. Look again for the newest on Sources.`);
  if (commit !== to.commit) throw new SetupError(`${full(from)}'s release ${to.ref} is ${short(commit)} now, not ${short(to.commit)}, whose changes were shown. Look again on Sources, then look at what it changes.`);
  await say.done(`${to.ref} (${short(commit)}) is a release of ${full(from)}.`);
  return true;
}

// What an update merges that was asked for on a version of the instance that updated to whatever was newest:
// the newest release, or, where the repo has a later version already, the one it has.
async function newestFor({ ctx, run, say, from, base }: Step): Promise<Version | undefined> {
  await say.doing(`Looking for the newest release of ${full(from)}`);
  const repo = new GitHubRepo(from.owner, from.name, github(ctx), ctx.fetcher);
  const found = await newestRelease(repo);
  if (!base || (found && !(await repo.contains(base, found.commit)))) return found;
  const ref = run.instance ? (await ctx.store.get())?.source?.ref : (await ctx.apps.source(run.source))?.upstream?.ref;
  return { ref: ref ?? found?.ref ?? short(base), commit: base };
}

async function startMachine({ ctx, record, env, run, say, carry }: Step): Promise<true | Wait> {
  if (run.instance && !carry.waitingSince) {
    // Asked again now that whatever is queued knows of this update, since a run may have started as it did.
    const first = await waitsFor(ctx, record, run);
    if (first) return (await say.doing(first), DEPLOY_LOOK);
    const cut = run.ahead ? (await work(ctx)).running : [];
    if (cut.length) await once(carry, "ahead", () => say.done(`It went ahead without waiting for ${list(cut.map(named))}, as ${run.ahead!.by} chose.`));
  }
  if (!carry.waitingSince) await say.doing(`Starting a machine to ${run.clone ? "clone" : "merge"} on`);
  const wait = await readyMachine(env, env.builder(mergeMachine(run)), say, carry, again(run));
  if (wait) return wait;
  await say.done(`The machine to ${run.clone ? "clone" : "merge"} on is running.`);
  return true;
}

// GitHub puts the instance's App on a repo it made by itself, some seconds after.
async function reach({ ctx, env, say, carry, into }: Step): Promise<boolean | Wait> {
  await say.doing(`Waiting for GitHub to put the instance's App on ${full(into)}`);
  const repo = new GitHubRepo(into.owner, into.name, github(ctx), ctx.fetcher);
  if (await repo.installed()) {
    await say.done(`The instance's GitHub App is on ${full(into)}.`);
    return true;
  }
  const now = env.now().getTime();
  carry.askedSince ??= now;
  if (now - carry.askedSince < REACH_WAIT_MS) return { wait: 2_000 };
  throw new SetupError(`GitHub made ${full(into)} and did not put the instance's App on it. Add the repo to the App at ${installUrl(github(ctx)!, into as Repo)}, then clone it again.`);
}

async function clone({ ctx, env, run, say, from, into }: Step): Promise<boolean> {
  const source = (await ctx.apps.source(run.source))!;
  // Cut off after the clone was kept.
  if (!source.cloning) return false;
  const { ref, commit } = source.cloning;
  await say.doing(`Cloning ${full(from)} ${ref} into ${full(into)}`);
  const machine = env.builder(mergeMachine(run));
  await machineStep(machine, run, "Cloning", "/git/clone", await gitInput(ctx, { from, into, commit, by: run.by, message: `Clone of ${full(from)} ${ref} (${short(commit)})` }));
  await machine.destroy().catch(() => undefined);
  await say.done(`Cloned ${full(from)} at ${ref} into ${full(into)}; add apps from it.`);
  await ctx.apps.patchSource(run.source, { cloning: undefined, upstream: { ...source.upstream!, ref, commit } });
  return false;
}

async function merge(s: Step): Promise<boolean> {
  const { ctx, env, run, say, carry, from, into, base } = s;
  const found = carry.found!;
  const target = full(into);
  const version = `${full(from)} ${found.ref}`;
  const message = `Update from ${version} (${short(found.commit)})`;
  await say.doing(`Merging ${version} into ${target}`);
  const machine = env.builder(mergeMachine(run));
  if (!carry.head) {
    carry.head = await new GitHubRepo(into.owner, into.name, github(ctx), ctx.fetcher).commit(into.defaultBranch);
    // Kept before the push, so a merge asked for again knows its own work from what was there.
    await say.doing(`Merging ${version} into ${target}`);
  }
  const result = await machineStep<{ commit: string; upToDate?: boolean; conflicts?: string[] }>(machine, run, "Merging", "/git/merge", await gitInput(ctx, { from, into, commit: found.commit, tag: found.commit === base ? undefined : found.ref, base, by: run.by, message }));
  if (result.conflicts) throw new SetupError(`${version} changes what ${target} changed too, in ${result.conflicts.join(", ")}; merge it there by hand, in a commit named "${message}", then update again. Nothing was changed.`);
  await machine.destroy().catch(() => undefined);
  await keep(s, run, found);
  run.commit = result.commit;
  carry.mergedAt = env.now().getTime();
  const already = result.upToDate === true && result.commit === carry.head;
  if (!already) await say.done(`Merged ${version} into ${target} and pushed it (${short(result.commit)}).`);
  if (run.instance) return !already || alreadyMerged(s);
  const apps = (await ctx.apps.list()).filter((a) => a.source === run.source && !a.removing);
  // With nothing pushed, only an app that does not run it yet, as after a failed deploy, is deployed.
  const behind = already ? apps.filter((a) => a.deployed?.commit !== run.commit) : apps;
  run.deploys = behind.map((a) => ({ app: a.name }));
  if (already) {
    await say.done(`${target} already has ${version}${apps.length && !behind.length ? ", and every app on it runs it" : ""}.`);
    for (const { name } of behind) {
      if ((await prodRuns(ctx, name)).some((r) => active(r) && r.commit === run.commit)) continue;
      await ctx.apps.enqueue({ ...newRun(name, "deploy", { kind: "prod" }, into.defaultBranch, run.by, run.commit), cause: causeOf(run) }, ctx.self.host);
      await say.done(`Queued a deploy of ${name}, which does not run it yet.`);
    }
  }
  if (!apps.length) await say.done("No app deploys it yet.");
  carry.current = apps.filter((a) => !behind.includes(a)).map((a) => a.name);
  return apps.length > 0;
}

const prodRuns = async (ctx: AppContext, app: string) => (await ctx.apps.runs(app)).filter((r) => r.kind === "deploy" && r.target.kind === "prod");

// The instance's repo had the newest already: this version runs it, or Cloudflare has yet to get it
// live, and is asked to build it again when the update before this one ended without that.
async function alreadyMerged({ ctx, run, say, carry, into, from, release }: Step): Promise<boolean> {
  const version = `${full(from)} ${carry.found!.ref}`;
  const repo = new GitHubRepo(into.owner, into.name, github(ctx), ctx.fetcher);
  const running = (await release()).commit;
  await say.done(`${full(into)} already has ${version}.`);
  if (!running || (await repo.contains(running, run.commit!))) {
    if (running) await say.done("This instance already runs it.");
    else await say.warn("This version was built outside git, so the instance cannot tell whether it runs it.");
    // Nothing is left to build, but its build machine may still be on its way.
    carry.said.push("live");
    return true;
  }
  if (run.again !== run.commit) return true;
  await say.doing("Asking Cloudflare to build it again");
  const commit = await repo.recommit(into.defaultBranch, run.commit!, `Build ${version} again`, { name: run.by, email: run.by });
  if (commit) {
    run.commit = commit;
    await say.done(`Pushed ${short(commit)}, the same files again, so Cloudflare builds them again.`);
  }
  return true;
}

function follow(s: Step): Promise<boolean | Wait> {
  return s.run.instance ? followBuild(s) : followDeploys(s);
}

async function once(carry: Carry, key: string, say: () => Promise<void>): Promise<void> {
  if (carry.said.includes(key)) return;
  carry.said.push(key);
  await say();
}

// Follows the deploy of each app on the Source to its end. A deploy counts as the push's when it has
// its commit, or was queued after the merge, as when a newer push replaced it in the queue.
async function followDeploys({ ctx, env, run, say, carry, into }: Step): Promise<boolean | Wait> {
  const names = new Set((await ctx.apps.list()).filter((a) => a.source === run.source && !a.removing).map((a) => a.name));
  const deploys: NonNullable<Update["deploys"]> = [];
  const waiting: string[] = [];
  const running: string[] = [];
  const failed: string[] = [];
  for (const { app } of run.deploys!) {
    if (!names.has(app)) {
      await once(carry, app, () => say.done(`${app} was removed, so it is not deployed.`));
      continue;
    }
    const prod = await prodRuns(ctx, app);
    const own = prod.findLastIndex((r) => r.commit === run.commit);
    // A later deploy has the merge too, so it stands in for one that failed.
    const later = prod.slice(own + 1).findLast((r) => own >= 0 || Date.parse(r.queuedAt) >= carry.mergedAt!);
    const found = own >= 0 && (!["failed", "stopped"].includes(prod[own]!.state) || !later) ? prod[own] : later;
    deploys.push({ app, ...(found ? { run: found.id } : {}) });
    if (!found) waiting.push(app);
    else if (active(found)) running.push(app);
    else if (found.state === "failed") failed.push(app);
    else if (found.state === "stopped") await once(carry, app, () => say.done(leftAlone(app, found)));
    else await once(carry, app, () => say.done(`${app} is live${found.url ? ` at ${found.url}` : ""}.`));
  }
  run.deploys = deploys;
  if (waiting.length && env.now().getTime() - carry.mergedAt! >= PUSH_WAIT_MS) {
    for (const app of waiting) {
      await ctx.apps.enqueue({ ...newRun(app, "deploy", { kind: "prod" }, into.defaultBranch, run.by, run.commit), cause: causeOf(run) }, ctx.self.host);
      await say.done(`GitHub had not told the instance of the push in ${PUSH_WAIT_MS / 1000} seconds, so ${app}'s deploy was queued here.`);
    }
    return DEPLOY_LOOK;
  }
  if (running.length) await say.doing(`Deploying ${[...running, ...waiting].join(", ")}`);
  else if (waiting.length) await say.doing("Waiting for GitHub to tell the instance of the push");
  if (running.length || waiting.length) return DEPLOY_LOOK;
  if (failed.length) run.blamed = true;
  if (failed.length) throw new SetupError(`${failed.join(", ")} did not deploy; ${failed.length === 1 ? "its run says" : "their runs say"} why. Once that is fixed, Try again deploys ${failed.length === 1 ? "it" : "them"} again.`);
  return true;
}

// Someone stopping one app's deploy is a choice, never the update failing.
const leftAlone = (name: string, run: Run) => `${name} stays as it was, since ${run.stoppedBy} stopped its deploy.`;

const CONCLUSIONS: Record<string, string> = { failure: "failed", cancelled: "was cancelled", timed_out: "ran out of time", skipped: "was skipped" };

// Follows Cloudflare's build of the instance until this very code runs in the new version: only that
// says it is live. How the build goes is read from the check Cloudflare puts on the commit.
async function followBuild(s: Step): Promise<boolean | Wait> {
  const { ctx, env, record, run, say, carry, into } = s;
  if (carry.said.includes("live")) return true;
  const commit = run.commit!;
  const repo = new GitHubRepo(into.owner, into.name, github(ctx), ctx.fetcher);
  const running = (await s.release()).commit;
  // Another version than it started on: this update's, or one made from a commit without it, as when a secret is saved.
  const live = running && (running === commit || running !== carry.before) ? await repo.contains(running, commit).catch(() => undefined) : false;
  if (live) {
    await once(carry, "live", () => say.done(`This instance runs ${run.ref} now (${short(running!)}).`));
    return true;
  }
  const waited = env.now().getTime() - carry.mergedAt!;
  const builds = `https://dash.cloudflare.com/${record.account}/workers/services/view/${record.script}/production/builds`;
  const found = live === undefined ? ("unanswered" as const) : await repo.build(commit, record.script).catch((error: unknown) => {
    console.error("reading Cloudflare's build", error);
    return "unanswered" as const;
  });

  if (found === "unseen") {
    await once(carry, "unseen", async () => {
      run.link = await letItSee(ctx);
      run.builds = builds;
      await say.warn("The instance cannot see how Cloudflare's build goes: its GitHub App needs Checks, read only, which is where Cloudflare says so. The build goes on without it, and this shows the new version once it runs.");
    });
    await say.doing("Cloudflare builds and deploys it, unseen until the new version runs");
  } else if (found === "unanswered") {
    await say.doing("Waiting for GitHub, which did not answer just now, to say how the build goes");
  } else if (!found) {
    await say.doing("Waiting for Cloudflare to start its build");
    if (waited >= CHECK_WAIT_MS) {
      await once(carry, "none", async () => {
        run.link = { label: "Builds on Cloudflare", url: builds };
        await say.warn(`Cloudflare has put no build on ${short(commit)} in ${minutes(CHECK_WAIT_MS)} minutes. It builds each push only while the Worker ${record.script} is connected to ${full(into)}, in its Settings, Build.`);
      });
    }
  } else {
    run.link = { label: "Open the build", url: found.url ?? builds };
    delete run.builds;
    if (found.status !== "completed") {
      const started = found.status === "in_progress";
      if (started) await once(carry, "started", () => say.done("Cloudflare started its build."));
      await say.doing(started ? "Cloudflare is building and deploying it" : "Waiting in Cloudflare's queue for its build");
    } else if (found.conclusion === "success") {
      carry.builtAt ??= env.now().getTime();
      await once(carry, "built", () => say.done(`Cloudflare built and deployed it${took(found)}.`));
      await say.doing("Restarting onto the new version");
      if (env.now().getTime() - carry.builtAt >= RESTART_WAIT_MS) throw new SetupError(`Cloudflare says its build of ${short(commit)} was done ${minutes(RESTART_WAIT_MS)} minutes ago, but this instance still runs the version before. Its deploy command must be \`npx wrangler deploy\`, in the Worker's Settings, Build; \`wrangler versions upload\` deploys nothing.`);
    } else {
      await say.doing("Cloudflare is building and deploying it");
      if (found.said.length) run.log = found.said;
      const how = CONCLUSIONS[found.conclusion ?? ""] ?? `ended as ${found.conclusion ?? "unknown"}`;
      const why = found.said.length ? "What Cloudflare said of it is below" : "Cloudflare gives no reason to the instance";
      throw new SetupError(`Cloudflare's build of ${short(commit)} ${how}, so this instance still runs the version before. ${why}; the build's log is only on its page there. Try again builds the same version once more, which is enough when Cloudflare or a download failed; when the version itself is broken, wait for a newer one.`);
    }
  }
  if (waited >= BUILD_WAIT_MS) throw new SetupError(`The new version has not shown up ${minutes(BUILD_WAIT_MS)} minutes after the merge, so the instance stopped waiting; it still runs the version before. Its builds are at ${builds}.`);
  return BUILD_LOOK;
}

function took({ startedAt, completedAt }: CloudflareBuild): string {
  const seconds = startedAt && completedAt ? Math.round((Date.parse(completedAt) - Date.parse(startedAt)) / 1000) : 0;
  return seconds > 0 ? ` in ${seconds >= 60 ? `${Math.floor(seconds / 60)}m ` : ""}${seconds % 60}s` : "";
}

// GitHub's page where the App's owner gives it Checks, or, once the App has it, accepts it.
async function letItSee(ctx: AppContext): Promise<{ label: string; url: string } | undefined> {
  const gh = github(ctx);
  if (!gh) return undefined;
  const check = await checkApp(gh, ctx.fetcher).catch(() => undefined);
  if (!check) return undefined;
  const lacks = check.app.some((p) => p.startsWith("checks"));
  return lacks || !check.installationUrl ? { label: "Give the app Checks, read only", url: check.settings } : { label: "Accept Checks, read only", url: check.installationUrl };
}

// The instance is updated once its build machine is too: Cloudflare brings that some time after the Worker.
async function machineOfItsOwn({ env, run, say, carry }: Step): Promise<boolean | Wait> {
  if (!run.instance) return true;
  if (!carry.waitingSince) await say.doing("Checking its build machine is the new version too");
  const machine = env.builder(checkMachine(run));
  const wait = await readyMachine(env, machine, say, carry, "look at it again with Update");
  if (wait) return wait;
  await machine.destroy().catch(() => undefined);
  await say.done("Its build machine is this version's too, so apps can deploy.");
  return true;
}

// What came of an app's check, in a line: what it put back, or that nothing had to change.
function outcome(name: string, run: Run): string {
  if (run.state === "stopped") return leftAlone(name, run);
  if (run.kind === "deploy") return `${name} was deployed again, and has everything it needs.`;
  return `${name}: ${run.done.slice(0, -1).join(" ") || run.done.at(-1)}`;
}

export const releaseId = (release: Release) => release.commit ?? release.machine;

// The updates of Sources an update of the instance brings in, so that their apps deploy once, on both: those
// whose waiting release was shown with the instance's own, and those under way.
async function sourcesToo({ ctx, run }: Step): Promise<NonNullable<Update["sources"]>> {
  const found: NonNullable<Update["sources"]> = [];
  for (const { name, available, cloning } of await ctx.apps.sources()) {
    if (cloning) continue;
    const going = (await ctx.apps.updates(name)).find(active);
    const to = run.bring?.[name];
    const update = going ?? (to && to.commit === available?.commit ? (await queueUpdate(ctx, name, run.by, to, { cause: causeOf(run) })).update : undefined);
    if (update) found.push({ source: name, update: update.id, ...(going ? {} : { started: true }) });
  }
  return found;
}

// Brings every app, and each preview of it, to how this version of the instance sets apps up, several at a
// time: a check of each, which puts right what is missing and deploys the app when only that does. An app
// deployed since, as by its Source's update or because someone asked, needs no check: a deploy ends with
// its own. One that fails does not hold up the rest, and fails the update at the end. The default sender's
// check goes first, since the others send from its domain.
async function converge(s: Step): Promise<boolean | Wait> {
  const { ctx, env, record, run, say, carry } = s;
  const apps = new Map((await ctx.apps.list()).map((a) => [a.name, a]));
  const first = record.sender?.app;
  if (!carry.listed) {
    const due = [...apps.values()].filter((a) => run.instance || carry.current?.includes(a.name)).sort((a, b) => Number(b.name === first) - Number(a.name === first) || a.name.localeCompare(b.name));
    const checks = due.flatMap((a) => targetsOf(a).map((t) => ({ app: a.name, ...(t.kind === "preview" ? { pr: t.pr } : {}), check: true as const })));
    carry.since = env.now().getTime();
    if (run.instance) run.sources = await sourcesToo(s);
    run.deploys = [...(run.deploys ?? []), ...checks];
    carry.listed = true;
    if (run.instance) await ctx.store.change({ kind: "set", fields: { convergedOn: releaseId(await s.release()) } });
  }
  if (run.instance) run.bringing = true;

  const updating: string[] = [];
  const unmerged: string[] = [];
  for (const { source, update } of run.sources ?? []) {
    const found = (await ctx.apps.updates(source)).find((u) => u.id === update);
    if (active(found)) updating.push(source);
    else if (found?.state === "failed" && !found.blamed) unmerged.push(source);
    else if (found?.state === "done") await once(carry, `source ${source}`, () => say.done(`${source} was updated to ${found.ref}.`));
    else if (found?.state === "stopped") await once(carry, `source ${source}`, () => say.done(`${source} goes without its update, since ${found.stoppedBy} stopped it.`));
  }

  const checks = run.deploys!.filter((d) => d.check);
  const failed: string[] = [];
  const checking: string[] = [];
  const deploying: string[] = [];
  let left = false;
  for (const entry of checks) {
    const target: Target = entry.pr === undefined ? { kind: "prod" } : { kind: "preview", pr: entry.pr };
    const name = nameOf(entry.app, target);
    const app = apps.get(entry.app);
    const mine = app ? await runsOf(ctx, app, target) : [];
    // A run someone else queued, or a push did, stands in for a check, unless it began before this version ran.
    const found = mine.find((r) => r.id === entry.run) ?? mine.findLast((r) => r.kind !== "cleanup" && (r.startedAt ? Date.parse(r.startedAt) >= (carry.since ?? 0) : active(r)));
    if (found) entry.run = found.id;
    if (found && !active(found)) {
      if (found.state === "failed") failed.push(name);
      else await once(carry, `check ${name}`, () => say.done(outcome(name, found)));
      continue;
    }
    if (!app || app.removing || (target.kind === "preview" && !app.previews.includes(target.pr))) {
      await once(carry, `check ${name}`, () => say.done(`${name} was removed, so it is not checked.`));
      continue;
    }
    if (found) (found.kind === "deploy" ? deploying : checking).push(name);
    else if (target.kind === "prod" && updating.includes(app.source)) left = true;
    else if (checking.length + deploying.length >= AT_ONCE || (first && checking.includes(first))) left = true;
    else {
      const check = { ...(await newCheck(ctx, app, target, run.by)), cause: causeOf(run) };
      await ctx.apps.enqueue(check, ctx.self.host);
      entry.run = entry.started = check.id;
      checking.push(name);
    }
  }
  if (left || checking.length || deploying.length || updating.length) {
    if (deploying.length) await say.doing(`Deploying ${list(deploying)}`);
    else if (checking.length) await say.doing(`Checking the setup of ${list(checking)}`);
    else if (updating.length) await say.doing(`Updating ${list(updating)}`);
    return DEPLOY_LOOK;
  }
  if (failed.length || unmerged.length) {
    run.blamed = true;
    const one = failed.length === 1;
    const why = [
      ...(failed.length ? [`${list(failed)} ${one ? "is" : "are"} not set up as ${one ? "it" : "they"} should be; ${one ? "its run says" : "their runs say"} why. Once that is fixed, Try again puts ${one ? "it" : "them"} right.`] : []),
      ...(unmerged.length ? [`${list(unmerged)} ${unmerged.length === 1 ? "was not updated; its own update says" : "were not updated; their own updates say"} why.`] : []),
    ];
    throw new SetupError(`${run.instance ? "This instance runs its new version, but " : ""}${why.join(" ")}`);
  }
  if (checks.length) await say.done(run.instance ? "Every app has everything this version gives it." : "Every app on it has everything it needs.");
  return false;
}
