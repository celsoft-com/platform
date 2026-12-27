// The scheduled check: each app and preview compared with how it should be set up, changing nothing, and
// what it finds, or could not do, kept for every admin page to show until it is dealt with. After a new
// version of the instance that no update brought, it first brings every app to it.

import { compare, nameOf, targetKey, targetsOf } from "./app-setup.ts";
import { deployEnv, github, type AppContext } from "./app-routes.ts";
import type { Target } from "./apps.ts";
import { momentary, SetupError } from "./cloudflare.ts";
import { claimed, secureAccessApp, watchGitHubApp } from "./complete.ts";
import { finishAll } from "./emptying.ts";
import { GitHubRepo } from "./github.ts";
import { active, passes, type Say } from "./runs.ts";
import { PLATFORM_SOURCE, type InstanceRecord } from "./setup.ts";
import { queueUpdate, releaseId } from "./updates.ts";

// Checks in a row that fail before it is shown, since what they ask can fail for a moment.
export const CHECKS_MISSED = 3;

export const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

const PARTS = { access: "Its sign-in", github: "Its GitHub App", buckets: "Deleting the files of what was removed", apps: "Its apps" };

// Answers what does not go through, each with its reason; the rest is checked all the same.
export async function runChecks(ctx: AppContext, say: Say): Promise<string[]> {
  if (!ctx.secrets.CLOUDFLARE_API_TOKEN) return ["This instance has no Cloudflare token; the super admin adds it in Settings."];
  const record = await claimed(ctx);
  const { cf } = deployEnv(ctx, record, ctx.self.host, {});
  const checks: Record<keyof typeof PARTS, () => Promise<unknown>> = {
    access: async () => {
      await say.doing("Checking the instance's sign-in");
      await secureAccessApp(cf, record);
      await say.done("The instance's sign-in is as it should be.");
    },
    github: async () => {
      if (!ctx.secrets.GITHUB_APP) return;
      await say.doing("Checking which repos the instance's GitHub App is on");
      if (await watchGitHubApp(ctx, () => workflowsGone(ctx, record))) await say.warn("The instance's GitHub App is on all of its owner's repos, more than it needs; the notice on every admin page says which to pick.");
      else await say.done("The instance's GitHub App is only on the repos it was given.");
    },
    buckets: async () => {
      if (!(await ctx.apps.emptying()).length) return;
      await say.doing("Deleting the buckets of what was removed that are empty now");
      for (const line of await finishAll(cf, record.account, ctx.apps)) await say.done(line);
    },
    apps: async () => {
      if (await converging(ctx, record)) await say.done("An update of the instance is bringing every app along, and checks each itself.");
      else await checkApps(ctx, record, say);
    },
  };
  const failed: string[] = [];
  for (const [what, check] of Object.entries(checks)) {
    const error = await tracked(ctx, what, check);
    if (error) failed.push(`${PARTS[what as keyof typeof PARTS]}: ${error}`);
  }
  return failed;
}

// Whether no repo holds a workflow its upstream brought any more, which only an App with the Workflows
// permission can remove, in the next update. One GitHub does not say of counts as holding one.
async function workflowsGone(ctx: AppContext, record: InstanceRecord): Promise<boolean> {
  const gh = github(ctx);
  const repo = ({ owner, name }: { owner: string; name: string }) => new GitHubRepo(owner, name, gh, ctx.fetcher);
  const clones = [
    ...(record.repo ? [{ repo: record.repo, branch: record.repo.branch, upstream: record.source && { ...PLATFORM_SOURCE, commit: record.source.commit } }] : []),
    ...(await ctx.apps.sources()).filter((s) => s.upstream).map((s) => ({ repo: s.repo, branch: s.repo.defaultBranch, upstream: s.upstream })),
  ];
  try {
    for (const { repo: into, branch, upstream } of clones) {
      const held = await repo(into).workflows(branch);
      if (!held.length) continue;
      if (!upstream) return false;
      const brought = new Set(await repo(upstream).workflows(upstream.commit));
      if (held.some((f) => brought.has(f))) return false;
    }
    return true;
  } catch (error) {
    if (passes(error)) throw error;
    console.error("looking for workflows an upstream brought", error);
    return false;
  }
}

// Does one of the checks, answering what stopped it, which is kept until it goes through.
export async function tracked(ctx: AppContext, what: string, check: () => Promise<unknown>): Promise<string | undefined> {
  let error: string | undefined;
  try {
    await check();
  } catch (caught) {
    if (passes(caught)) throw caught;
    console.error(`the check of ${what}`, caught);
    error = said(caught);
  }
  const before = (await ctx.store.get())?.trouble?.[what];
  if (error || before) await ctx.store.change({ kind: "set", fields: {}, trouble: { [what]: error ? { error, since: before?.since ?? new Date().toISOString(), missed: (before?.missed ?? 0) + 1 } : undefined } });
  return error;
}

// Whether the instance is bringing its apps to its version, which it starts when it runs one it has not yet.
async function converging(ctx: AppContext, record: InstanceRecord): Promise<boolean> {
  if (!ctx.release || !record.repo) return false;
  const last = (await ctx.apps.updates(record.repo.name)).at(-1);
  if (active(last)) return true;
  const release = releaseId(await ctx.release());
  // Someone stopped the update that brought it, or that would bring the apps to it.
  if (last?.state === "stopped" && [last.commit, last.converging, last.left].includes(release)) return false;
  // One that stopped before it reached the apps is shown, with Try again; the apps are compared meanwhile.
  if (record.convergedOn === release || last?.converging === release) return false;
  if ((await ctx.apps.list()).length) {
    await queueUpdate(ctx, record.repo.name, "the instance", record.source, { instance: true, converging: release });
    return true;
  }
  await ctx.store.change({ kind: "set", fields: { convergedOn: release } });
  return false;
}

async function checkApps(ctx: AppContext, record: InstanceRecord, say: Say): Promise<void> {
  const all = (await ctx.apps.list()).flatMap((app) => targetsOf(app).map((target) => ({ app: app.name, target })));
  for (const [i, { app, target }] of all.entries()) {
    const name = nameOf(app, target);
    await say.doing(`Checking the setup of ${name}, ${i + 1} of ${all.length}`);
    const found = await checkApp(ctx, record, app, target);
    if (!found) await say.done(`${name}: something else is working on it, so it was left alone.`);
    else if (found.length) await say.warn(`${name}: ${found.join(" ")}`);
    else await say.done(`${name} has everything it needs.`);
  }
}

// What is wrong with it, or undefined when a run works on it, or it is gone.
async function checkApp(ctx: AppContext, record: InstanceRecord, name: string, target: Target): Promise<string[] | undefined> {
  const key = targetKey(target);
  // A run changes what is looked at, and ends with a look of its own.
  const newest = async () => {
    const last = (await ctx.apps.runs(name)).findLast((r) => r.kind !== "owner" && targetKey(r.target) === key);
    return active(last) ? undefined : (last?.id ?? "");
  };
  const before = await newest();
  if (before === undefined) return undefined;
  // As the last of its runs left it, which may have ended since the apps were listed.
  const app = await ctx.apps.get(name);
  if (!app || (target.kind === "preview" && !app.previews.includes(target.pr))) return undefined;
  let problems: string[];
  let missed = 0;
  try {
    problems = await compare(deployEnv(ctx, record, ctx.self.host, await ctx.apps.secrets(app.name)), app, target);
  } catch (error) {
    if (passes(error)) throw error;
    if (!(error instanceof SetupError)) console.error(`checking ${app.name}`, error);
    if (momentary(error)) missed = (app.checks?.[key]?.missed ?? 0) + 1;
    problems = missed && missed < CHECKS_MISSED ? (app.checks?.[key]?.problems ?? []) : [`The instance could not check it: ${said(error)}`];
  }
  if ((await newest()) !== before) return undefined;
  const now = await ctx.apps.get(app.name);
  if (now) await ctx.apps.patch(app.name, { checks: { ...now.checks, [key]: { at: new Date().toISOString(), problems, ...(missed ? { missed } : {}) } } });
  return problems;
}
