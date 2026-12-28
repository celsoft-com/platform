// What is wrong now and what puts it right, shown at the top of every admin page and to agents until it
// is dealt with: each failed run nothing has made good since, each app the scheduled check found not set
// up as it should be, and each scheduled check that does not go through. Never kept: worked out from the
// runs and checks themselves, so one goes by itself once what it is about is right.

import { toConnectAgain } from "./agents.ts";
import { factsOf, nameOf, targetKey, targetsOf } from "./app-setup.ts";
import { manages, sees, workOn, type AppContext } from "./app-routes.ts";
import type { App, Target } from "./apps.ts";
import { CHECKS_MISSED } from "./checks.ts";
import type { Run } from "./deploy.ts";
import { ITSELF, type InstanceRun } from "./instance-runs.ts";
import { emptyBy } from "./emptying.ts";
import { MCP_PATH } from "./connector.ts";
import { active, type RunRecord } from "./runs.ts";
import { ADMIN_PATH, type InstanceRecord, type Viewer } from "./setup.ts";
import { updateView, type Update, type UpdateView } from "./updates.ts";

export interface Notice {
  id: string;
  title: string;
  // What is wrong, in sentences; a run says its own.
  problems: string[];
  // The run that failed, or the one now putting it right, or, for a moment, the one that did.
  run?: Run | UpdateView | InstanceRun;
  app?: string;
  // What its button asks the admin API, for a viewer who may.
  button?: { label: string; route: string; body: Record<string, unknown> };
  // Where a person puts it right, outside the instance.
  link?: { label: string; url: string };
}

// How long what was put right from here still shows that it was.
const SHOWN_MS = 2 * 60_000;
const just = (run: { finishedAt?: string }) => Date.now() - Date.parse(run.finishedAt ?? "") < SHOWN_MS;

export async function notices(ctx: AppContext, record: InstanceRecord, who: Viewer): Promise<Notice[]> {
  const apps = (await ctx.apps.list()).filter((a) => sees(who, a));
  const found = await Promise.all([...(manages(who) ? [troubles(ctx, record), ofSources(ctx, record, who)] : []), ...apps.map((a) => ofApp(ctx, who, a))]);
  return [...found.flat(), ...ofConnectors(ctx, record, who)];
}

// A connector from before connector keys lapsed stopped working with the version that made them, which its
// person learns here, not only from the client that no longer answers.
function ofConnectors(ctx: AppContext, record: InstanceRecord, who: Viewer): Notice[] {
  return toConnectAgain(record, who).map((a) => ({
    id: `connector/${a.id}`,
    title: `${a.name} is to be connected again`,
    problems: [`${a.name} acted as ${a.by} with a key that never lapsed. Connectors get keys that lapse now, so that one stopped working. In ${a.name}, connect https://${ctx.self.host}${MCP_PATH} again, as ${a.by}, and this goes away; or drop it if nobody uses it.`],
    ...(manages(who) && !who.agent ? { button: { label: "Drop it", route: "agents/revoke", body: { id: a.id } } } : {}),
  }));
}

// The last of a kind of run when it failed, or when it tries again what the one before it failed.
function unsettled<R extends RunRecord>(runs: R[]): R | undefined {
  const last = runs.at(-1);
  return last?.state === "failed" || (active(last) && runs.at(-2)?.state === "failed") ? last : undefined;
}

async function ofApp(ctx: AppContext, who: Viewer, app: App): Promise<Notice[]> {
  const all = await ctx.apps.runs(app.name);
  if (app.removing) return ofRemoval(who, app, all);
  const runs = workOn(all);
  const targets = new Map<string, Target>([...targetsOf(app), ...runs.map((r) => r.target)].map((t) => [targetKey(t), t]));
  return [...targets].flatMap(([key, target]) => ofTarget(app, key, target, runs.filter((r) => targetKey(r.target) === key)) ?? []).concat(manages(who) ? ofRetiring(who, app, all) : []);
}

// Deleting for good is a person's to try again, on these pages, as it was theirs to ask for.
const again = (may: boolean, run: Run | undefined, route: string, body: Record<string, unknown>) => (may && !active(run) ? { button: { label: "Try again", route, body } } : {});

function ofRemoval(who: Viewer, app: App, all: Run[]): Notice[] {
  const removals = all.filter((r) => r.kind === "remove");
  const run = unsettled(removals);
  if (!run && removals.length) return [];
  const body = { confirm: app.name, data: run?.data === true };
  return [{ id: `${app.name}/remove`, app: app.name, title: `${app.name} was not removed`, ...(run ? { problems: [], run } : { problems: ["Its removal did not start."] }), ...again(manages(who) && !who.agent, run, `apps/${app.name}/remove`, body) }];
}

function ofRetiring(who: Viewer, app: App, all: Run[]): Notice[] {
  const retiring = all.filter((r) => r.kind === "retire");
  return [...new Set(retiring.map((r) => r.worker!))].flatMap((worker) => {
    const run = unsettled(retiring.filter((r) => r.worker === worker));
    if (!run) return [];
    return [{ id: `${app.name}/retire/${worker}`, app: app.name, title: `${worker} was not retired`, problems: [], run, ...again(who.role === "super" && !who.agent, run, "retire", { worker, dryRun: false }) }];
  });
}

function ofTarget(app: App, key: string, target: Target, runs: Run[]): Notice | undefined {
  const name = nameOf(app.name, target);
  // One stopped is nothing wrong, and changed nothing: what failed before it still did.
  const last = runs.findLast((r) => !active(r) && r.state !== "stopped");
  // A preview cleaned up holds nothing more to be right or wrong.
  if (target.kind === "preview" && last?.kind === "cleanup" && last.state === "done") return undefined;
  const check = app.checks?.[key];
  const since = (check?.at ?? "") > (last?.finishedAt ?? "");
  // A look after it that found all in place makes good a failed check, and a deploy that got as far as its own.
  const settled = since && !check!.problems.length && (last?.kind === "check" || (last?.kind === "deploy" && factsOf(app, target)?.run === last.id));
  const failed = last?.state === "failed" && !settled ? last : undefined;
  const problems = since || !failed ? (check?.problems ?? []) : [];
  const going = runs.find(active);
  const base = { id: `${app.name}/${key}`, app: app.name, problems };
  if (failed || problems.length) {
    const title = failed?.kind === "deploy" ? `${name} did not deploy` : failed?.kind === "cleanup" ? `${name} was not cleaned up` : `${name} is not set up as it should be`;
    if (going) return { ...base, title, run: going };
    return { ...base, title, ...(failed ? { run: failed } : {}), button: { label: failed && failed.kind !== "check" ? "Try again" : "Put it right", route: `apps/${app.name}/repair`, body: target.kind === "preview" ? { pr: target.pr } : {} } };
  }
  if (going?.asked) return { ...base, title: `${name} is being put right`, run: going };
  return last?.asked && last.state === "done" && just(last) ? { ...base, title: `${name} is right again`, run: last } : undefined;
}

async function ofSources(ctx: AppContext, record: InstanceRecord, who: Viewer): Promise<Notice[]> {
  const own = record.repo ? [{ name: record.repo.name, instance: true, cloning: false }] : [];
  const sources = [...own, ...(await ctx.apps.sources()).map((s) => ({ name: s.name, instance: false, cloning: Boolean(s.cloning) }))];
  const found = await Promise.all(sources.map((s) => ofSource(ctx, record, who, s)));
  return found.filter((n) => n !== undefined);
}

const wrong = (update: Update | undefined) => update?.state === "failed" && !update.blamed;

async function ofSource(ctx: AppContext, record: InstanceRecord, who: Viewer, { name, instance, cloning }: { name: string; instance: boolean; cloning: boolean }): Promise<Notice | undefined> {
  const id = `source/${name}`;
  const button = (label: string, action: string) => ({ button: { label, route: `sources/${name}/${action}`, body: {} } });
  // One stopped is nothing wrong; before it merged anything, what failed before it still did.
  const updates = (await ctx.apps.updates(name)).filter((u) => u.state !== "stopped" || u.commit);
  const last = updates.at(-1);
  if (cloning) {
    const title = `${name} is not cloned, so no app can deploy it`;
    if (last && active(last)) return updates.at(-2)?.state === "failed" ? { id, title, problems: [], run: await updateView(ctx, last) } : undefined;
    return { id, title, ...(last ? { problems: [], run: await updateView(ctx, last) } : { problems: ["Cloning its upstream into it did not finish."] }), ...(who.role === "super" ? button("Clone again", "clone") : {}) };
  }
  const title = `${instance ? "This instance" : name} was not updated`;
  if (last && active(last)) return wrong(updates.at(-2)) ? { id, title, problems: [], run: await updateView(ctx, last) } : undefined;
  if (!last || !wrong(last)) return undefined;
  // The instance stopped waiting for a version that then came: it runs it after all.
  if (instance && last.commit && (await ctx.release?.())?.commit === last.commit) return undefined;
  const may = !instance || (who.role === "super" && !who.agent);
  // Failed on a version of the instance that showed nobody what it would merge, so what waits now is looked at first.
  const waits = !last.to && !last.commit && !last.again && (instance ? record.available : (await ctx.apps.source(name))?.available);
  if (waits) return { id, title, problems: [], run: await updateView(ctx, last), ...(may ? { link: { label: `Look at ${waits.ref} on Sources`, url: `https://${ctx.self.host}${ADMIN_PATH}/sources` } } : {}) };
  return { id, title, problems: [], run: await updateView(ctx, last), ...(may ? button("Try again", "update") : {}) };
}

const DOING: Record<string, string> = {
  updates: "The instance cannot check for new versions",
  access: "The instance cannot check its sign-in",
  github: "The instance cannot check which repos its GitHub App is on",
  buckets: "The instance cannot finish deleting the files of what was removed",
  apps: "The instance cannot check its apps' setup",
};

async function troubles(ctx: AppContext, record: InstanceRecord): Promise<Notice[]> {
  const [looks, checks] = await Promise.all([ctx.apps.instanceRuns("look"), ctx.apps.instanceRuns("check")]);
  const found: Notice[] = Object.entries(record.trouble ?? {})
    .filter(([, t]) => t.missed >= CHECKS_MISSED)
    .map(([what, t]) => {
      const [runs, button] = what === "updates" ? [looks, { label: "Look again", route: "look", body: {} }] : [checks, { label: "Check again", route: "check", body: {} }];
      const going = runs.find(active);
      return { id: `check/${what}`, title: DOING[what] ?? "A scheduled check does not go through", problems: [t.error], ...(going ? { run: going } : { button }) };
    });
  const check = checks.find(active);
  if (record.lacking) {
    const { permissions, accept, url } = record.lacking;
    const why = permissions.some((p) => p.startsWith("Checks ")) ? " Checks lets an update show how Cloudflare's build of this instance goes." : "";
    const how = accept
      ? `The App has what it needs now (${permissions.join(", ")}), and its installation is still to accept it: open it, choose Review request, and accept the new permissions.`
      : `An App made for an earlier version lacks some of what this one uses. In its permissions, under Repository permissions, set ${permissions.join(", ")}, and save. This then says what to accept.`;
    found.push({ id: "github/lacking", title: accept ? "Accept the GitHub App's new permissions" : "Give the instance's GitHub App what it lacks", problems: [`${how}${why} It goes away by itself once done.`], link: accept ? { label: "Accept on GitHub", url } : { label: "Add on GitHub", url } });
  }
  if (record.widened) {
    const needed = [record.repo, ...(await ctx.apps.sources()).map((s) => s.repo)].flatMap((r) => (r ? [`${r.owner}/${r.name}`] : []));
    const problems = [`It reaches every repo of its owner, more than this instance needs. In its installation settings, choose Only select repositories, pick ${needed.join(", ") || "this instance's repo"}, and save. Apps deploy as before meanwhile.`];
    found.push({ id: "github/all", title: "The instance's GitHub App is on all repositories", problems, link: { label: "Installation settings", url: record.widened }, ...(check ? { run: check } : { button: { label: "Check again", route: "check", body: {} } }) });
  }
  if (record.spareWorkflows) {
    const problems = ["An older App may change the GitHub workflows of the repos it is on, which nothing here uses any more. In its permissions, set Workflows, under Repository permissions, to No access, and save."];
    found.push({ id: "github/workflows", title: "The instance's GitHub App no longer needs Workflows", problems, link: { label: "App permissions", url: record.spareWorkflows }, ...(check ? { run: check } : { button: { label: "Check again", route: "check", body: {} } }) });
  }
  for (const entry of await ctx.apps.emptying()) {
    const by = emptyBy(entry);
    if (Date.now() < Date.parse(by) + 86_400_000) continue;
    const problems = [`Its files were to expire by ${by}, and Cloudflare still holds some. Delete them in Cloudflare, R2, ${entry.bucket}; the instance's next check then deletes the bucket.`];
    found.push({ id: `bucket/${entry.bucket}`, title: `The file bucket ${entry.bucket} is not empty yet`, problems, ...(check ? { run: check } : { button: { label: "Check again", route: "check", body: {} } }) });
  }
  for (const runs of [looks, checks]) {
    const last = runs.at(-1);
    if (last?.state === "done" && last.by !== ITSELF && just(last) && runs.at(-2)?.state === "failed") found.push({ id: `check/${last.kind}`, title: "The instance's checks go through again", problems: [], run: last });
  }
  return found;
}
