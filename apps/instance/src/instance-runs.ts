// The instance's own runs: work on all its Sources or apps rather than one, each kind queued apart so
// one never waits for another. The scheduled checks are these too, so a person's and theirs are one.

import { random, type AppContext } from "./app-routes.ts";
import { runChecks } from "./checks.ts";
import { SetupError } from "./cloudflare.ts";
import { lookForUpdates } from "./looks.ts";
import { Reporter, type RunRecord } from "./runs.ts";

export const INSTANCE_RUNS = ["look", "check"] as const;
export type InstanceRunKind = (typeof INSTANCE_RUNS)[number];

export interface InstanceRun extends RunRecord {
  // look: whether each Source's upstream has a newer version; check: the instance itself and every app's setup.
  kind: InstanceRunKind;
}

// Who the scheduled checks run as.
export const ITSELF = "the instance";

// Starts one, or answers with the one under way, or one that ended within `within` ms.
export async function startInstanceRun(ctx: AppContext, kind: InstanceRunKind, by: string, within = 0): Promise<{ run: InstanceRun; already: boolean }> {
  const asked: InstanceRun = { id: `${Date.now().toString(36)}-${random(4)}`, kind, ref: "", by, state: "queued", done: [], warnings: [], queuedAt: new Date().toISOString() };
  const run = await ctx.apps.joinInstanceRun(asked, ctx.self.host, within);
  return { run, already: run.id !== asked.id };
}

export async function instanceStep(ctx: AppContext, run: InstanceRun, save: (run: InstanceRun) => Promise<void>): Promise<false> {
  // Each is one step, so one cut off starts over, and says only what this try found.
  Object.assign(run, { done: [], warnings: [] });
  const say = new Reporter(run, save);
  const failed = await { look: lookForUpdates, check: runChecks }[run.kind](ctx, say);
  if (failed.length) {
    // What failed names itself, and what came after it went on.
    delete run.doing;
    throw new SetupError(failed.join(" "));
  }
  return false;
}
