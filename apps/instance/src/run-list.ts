// Every run a viewer may see, in one list: each app's, each Source's updates and the instance's own.
// docs/design.md section 16, Deploying, is the design.

import { manages, sees, type AppContext } from "./app-routes.ts";
import type { Run } from "./deploy.ts";
import { INSTANCE_RUNS, ITSELF, type InstanceRun } from "./instance-runs.ts";
import { KEY_RUNS } from "./keys.ts";
import { active } from "./runs.ts";
import type { InstanceRecord, Viewer } from "./setup.ts";
import { updateView, type Update } from "./updates.ts";

export type AnyRun = Run | Update | InstanceRun;

const LISTED = 100;

// What started a run is shown to everyone who sees it, and linked only for who may open that.
export function causeFor<R extends AnyRun>(who: Viewer, run: R): R {
  return run.cause?.run && !manages(who) ? { ...run, cause: { what: run.cause.what } } : run;
}

// The scheduled checks come every 15 minutes, so of those that ended well only the last is worth a line.
const quiet = (run: InstanceRun, last: InstanceRun | undefined) => run !== last && run.by === ITSELF && run.state === "done" && !run.warnings.length;

async function every(ctx: AppContext, record: InstanceRecord, who: Viewer): Promise<AnyRun[]> {
  const apps = (await ctx.apps.list()).filter((a) => sees(who, a));
  const kinds = [...(manages(who) ? INSTANCE_RUNS : []), ...(who.role === "super" ? ([...KEY_RUNS, "install"] as const) : [])];
  const sources = manages(who) ? [...(record.repo ? [record.repo.name] : []), ...(await ctx.apps.sources()).map((s) => s.name)] : [];
  const found = await Promise.all([
    ...apps.map(async (a) => (await ctx.apps.runs(a.name)).filter((r) => manages(who) || r.kind !== "retire")),
    ...sources.map((s) => ctx.apps.updates(s)),
    ...kinds.map(async (kind) => {
      const runs = await ctx.apps.instanceRuns(kind);
      // A claim's run names the account's domains, and is only for the person it made the super admin.
      return runs.filter((r) => !quiet(r, runs.at(-1)) && (kind !== "claim" || r.by === record.email));
    }),
  ]);
  return found.flat().map((r) => causeFor(who, r));
}

// A run without its steps and its parts, which opening it gives.
export function line(run: AnyRun): AnyRun {
  const short = { ...run, done: [], warnings: [] };
  delete short.log;
  if (short.kind === "update") {
    delete short.deploys;
    delete short.sources;
  }
  return short;
}

const latest = (run: AnyRun) => run.finishedAt ?? run.startedAt ?? run.queuedAt;
const RANK = { running: 0, queued: 1, done: 2, failed: 2, stopped: 2 };

// GET runs: a line for each, those under way first, then the newest. GET runs/<id>: one with its steps,
// and, of an update, the updates and deploys that are its parts.
export async function runsRoute(ctx: AppContext, record: InstanceRecord, who: Viewer, id: string): Promise<Record<string, unknown> | undefined> {
  const runs = await every(ctx, record, who);
  const now = new Date().toISOString();
  if (!id) {
    const lines = runs.sort((a, b) => RANK[a.state] - RANK[b.state] || latest(b).localeCompare(latest(a))).slice(0, LISTED);
    return { runs: lines.map(line), now };
  }
  const run = runs.find((r) => r.id === id);
  if (!run) return undefined;
  if (run.kind !== "update") return { run, now };
  const updates = (run.sources ?? []).flatMap((s) => runs.find((r) => r.id === s.update) ?? []);
  return { run: await updateView(ctx, run), ...(updates.length ? { updates } : {}), now };
}
