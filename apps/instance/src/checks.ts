// The scheduled check: each app and preview compared with how it should be set up, changing nothing, and
// what it finds, or could not do, kept for every admin page to show until it is dealt with. After a new
// version of the instance that no update brought, it first brings every app to it.

import { compare, targetKey, targetsOf } from "./app-setup.ts";
import { deployEnv, type AppContext } from "./app-routes.ts";
import type { Target } from "./apps.ts";
import { momentary, SetupError } from "./cloudflare.ts";
import { claimed, secureAccessApp } from "./complete.ts";
import { finishAll } from "./emptying.ts";
import { active } from "./runs.ts";
import type { InstanceRecord } from "./setup.ts";
import { checkUpdates } from "./source-routes.ts";
import { queueUpdate, releaseId } from "./updates.ts";

// Checks in a row that fail before it is shown, since what they ask can fail for a moment.
export const CHECKS_MISSED = 3;

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runChecks(ctx: AppContext): Promise<void> {
  const record = await claimed(ctx);
  await guarded(ctx, "updates", () => checkUpdates(ctx));
  if (!ctx.secrets.CLOUDFLARE_API_TOKEN) return;
  const { cf } = deployEnv(ctx, record, ctx.self.host, {});
  await guarded(ctx, "access", () => secureAccessApp(cf, record));
  await guarded(ctx, "buckets", () => finishAll(cf, record.account, ctx.apps));
  await guarded(ctx, "apps", async () => {
    if (!(await converging(ctx, record))) await checkApps(ctx, record);
  });
}

// Does one of the checks, keeping what stopped it, or forgetting it once it goes through.
async function guarded(ctx: AppContext, what: string, check: () => Promise<unknown>): Promise<void> {
  let failed: { error: string } | undefined;
  try {
    await check();
  } catch (error) {
    console.error(`the scheduled check of ${what}`, error);
    failed = { error: said(error) };
  }
  const { [what]: before, ...trouble } = (await ctx.store.get())?.trouble ?? {};
  if (!failed && !before) return;
  if (failed) trouble[what] = { ...failed, since: before?.since ?? new Date().toISOString(), missed: (before?.missed ?? 0) + 1 };
  await ctx.store.change({ kind: "set", fields: { trouble } });
}

// Whether the instance is bringing its apps to its version, which it starts when it runs one it has not yet.
async function converging(ctx: AppContext, record: InstanceRecord): Promise<boolean> {
  if (!ctx.release || !record.repo) return false;
  const last = (await ctx.apps.updates(record.repo.name)).at(-1);
  if (active(last)) return true;
  const release = releaseId(await ctx.release());
  // One that stopped before it reached the apps is shown, with Try again; the apps are compared meanwhile.
  if (record.convergedOn === release || last?.converging === release) return false;
  if ((await ctx.apps.list()).length) {
    await queueUpdate(ctx, record.repo.name, "the instance", record.source?.ref ?? "", true, release);
    return true;
  }
  await ctx.store.change({ kind: "set", fields: { convergedOn: release } });
  return false;
}

async function checkApps(ctx: AppContext, record: InstanceRecord): Promise<void> {
  for (const app of await ctx.apps.list()) for (const target of targetsOf(app)) await checkApp(ctx, record, app.name, target);
}

async function checkApp(ctx: AppContext, record: InstanceRecord, name: string, target: Target): Promise<void> {
  const key = targetKey(target);
  // A run changes what is looked at, and ends with a look of its own.
  const newest = async () => {
    const last = (await ctx.apps.runs(name)).findLast((r) => targetKey(r.target) === key);
    return active(last) ? undefined : (last?.id ?? "");
  };
  const before = await newest();
  if (before === undefined) return;
  // As the last of its runs left it, which may have ended since the apps were listed.
  const app = await ctx.apps.get(name);
  if (!app || (target.kind === "preview" && !app.previews.includes(target.pr))) return;
  let problems: string[];
  let missed = 0;
  try {
    problems = await compare(deployEnv(ctx, record, ctx.self.host, await ctx.apps.secrets(app.name)), app, target);
  } catch (error) {
    if (!(error instanceof SetupError)) console.error(`checking ${app.name}`, error);
    if (momentary(error)) missed = (app.checks?.[key]?.missed ?? 0) + 1;
    problems = missed && missed < CHECKS_MISSED ? (app.checks?.[key]?.problems ?? []) : [`The instance could not check it: ${said(error)}`];
  }
  if ((await newest()) !== before) return;
  const now = await ctx.apps.get(app.name);
  if (now) await ctx.apps.patch(app.name, { checks: { ...now.checks, [key]: { at: new Date().toISOString(), problems, ...(missed ? { missed } : {}) } } });
}
