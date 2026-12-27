// The instance's own runs: work on all its Sources or apps, or on the instance itself, each kind queued
// apart so one never waits for another. The scheduled checks are these too, so a person's and theirs are one.

import { random, type AppContext } from "./app-routes.ts";
import { runChecks } from "./checks.ts";
import { SetupError } from "./cloudflare.ts";
import { findRepo, keyStep, savesKey, type Held, type KeyCarry, type KeyKind } from "./keys.ts";
import { lookForUpdates } from "./looks.ts";
import { Reporter, type Place, type RunRecord, type Wait } from "./runs.ts";

// Those any admin of the instance may start and see.
export const INSTANCE_RUNS = ["look", "check"] as const;
export type InstanceRunKind = (typeof INSTANCE_RUNS)[number] | KeyKind | "install";

export interface InstanceRun extends RunRecord {
  // look: whether each Source's upstream has a newer version; check: the instance itself and every app's
  // setup; install: which repo the instance's GitHub App was given; the rest save a secret, as keys.ts says.
  kind: InstanceRunKind;
  // GitHub's id of the installation `install` looks at.
  installation?: number;
}

// Who the scheduled checks run as.
export const ITSELF = "the instance";

export interface Asked {
  // Share one that ended within this many ms.
  within?: number;
  // What was confirmed before it started.
  done?: string[];
  installation?: number;
  held?: Held;
}

// Starts one, or answers with the one under way, or one that ended within `within` ms.
export async function startInstanceRun(ctx: AppContext, kind: InstanceRunKind, by: string, { within = 0, done = [], installation, held }: Asked = {}): Promise<{ run: InstanceRun; already: boolean }> {
  // Unguessable, since whoever claims an instance is shown its run by its id alone.
  const id = `${Date.now().toString(36)}-${random(16)}`;
  const asked: InstanceRun = { id, kind, ref: "", by, state: "queued", done, warnings: [], queuedAt: new Date().toISOString(), ...(installation ? { installation } : {}) };
  const run = await ctx.apps.joinInstanceRun(asked, ctx.self.host, within, held);
  return { run, already: run.id !== asked.id };
}

export async function instanceStep(ctx: AppContext, run: InstanceRun, save: (run: InstanceRun) => Promise<void>, progress: Place<KeyCarry>, held?: Held, now = Date.now()): Promise<boolean | Wait> {
  const say = new Reporter(run, save);
  if (savesKey(run.kind)) return keyStep({ ctx, run, say, save: () => save(run), progress, held, now });
  if (run.kind === "install") return findRepo({ ctx, run, say, save: () => save(run), progress, held, now });
  // Each is one step, so one cut off starts over, and says only what this try found.
  Object.assign(run, { done: [], warnings: [] });
  const failed = await { look: lookForUpdates, check: runChecks }[run.kind](ctx, say);
  if (failed.length) {
    // What failed names itself, and what came after it went on.
    delete run.doing;
    throw new SetupError(failed.join(" "));
  }
  return false;
}
