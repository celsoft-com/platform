// An app's runs, queued and run one at a time, one step to a Durable Object alarm. Before each step
// an alarm is set for after the 15 minutes an alarm may run, so a step cut off at that limit, or by
// a new version of the instance, is tried again from where its run had got to.

import type { App } from "./apps.ts";
import type { Progress, Run } from "./deploy.ts";

export const RUNS_KEPT = 30;
export const STEP_WATCH_MS = 16 * 60_000;

// The part of a Durable Object's storage runs are kept in.
export interface RunStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

// The run a step belongs to, beside where that run has got to.
interface Kept extends Progress {
  run: string;
}

export interface Runner {
  // Runs a run's step, by its progress; true when steps remain.
  step(run: Run, progress: Progress, save: (run: Run) => Promise<void>): Promise<boolean>;
  // What a run made, kept on its app however the run ended.
  keep(app: string, patch: Partial<App>): Promise<void>;
  now(): number;
}

export async function runs(storage: RunStorage): Promise<Run[]> {
  return (await storage.get<Run[]>("runs")) ?? [];
}

const saveRuns = (storage: RunStorage, list: Run[]) => storage.put("runs", list.slice(-RUNS_KEPT));

export async function enqueue(storage: RunStorage, run: Run, alarm: number | null, now: number): Promise<void> {
  const same = (r: Run) => r.state === "queued" && r.kind === run.kind && JSON.stringify(r.target) === JSON.stringify(run.target);
  await saveRuns(storage, [...(await runs(storage)).filter((r) => !same(r)), run]);
  if (alarm === null) await storage.setAlarm(now);
}

// One alarm's work: the next step of the run under way, else the first step of the next queued run.
export async function advance(storage: RunStorage, runner: Runner): Promise<void> {
  let list = await runs(storage);
  let kept = await storage.get<Kept>("progress");
  const stamp = () => new Date(runner.now()).toISOString();
  let run = list.find((r) => r.state === "running" && r.id === kept?.run);
  // A run still marked running with no steps kept started before runs had steps.
  for (const r of list) if (r.state === "running" && r !== run) Object.assign(r, { state: "failed", error: "The run was interrupted; deploy again.", finishedAt: stamp() });
  if (!run) {
    run = list.find((r) => r.state === "queued");
    if (!run) {
      await storage.delete("progress");
      return saveRuns(storage, list);
    }
    Object.assign(run, { state: "running", startedAt: stamp() });
    kept = { run: run.id, step: 0, tries: 0, carry: {}, patch: {} };
  }
  const progress = kept!;
  progress.tries++;
  await storage.put("progress", progress);
  await saveRuns(storage, list);
  await storage.setAlarm(runner.now() + STEP_WATCH_MS);

  const current = run;
  const write = async (changed: Run) => {
    list = (await runs(storage)).map((r) => (r.id === changed.id ? changed : r));
    await saveRuns(storage, list);
    await storage.put("progress", progress);
  };
  let more = false;
  try {
    more = await runner.step(current, progress, write);
  } catch (error) {
    if (!(error instanceof Error && error.constructor.name === "SetupError")) console.error(error);
    Object.assign(current, { state: "failed", error: error instanceof Error ? error.message : String(error) });
  }
  if (more) {
    progress.step++;
    progress.tries = 0;
    await write(current);
    return storage.setAlarm(runner.now());
  }
  if (current.state === "running") current.state = "done";
  // What the run made is kept even when it failed part way, such as the app's Neon project.
  if (Object.keys(progress.patch).length) await runner.keep(current.app, progress.patch);
  current.finishedAt = stamp();
  await write(current);
  await storage.delete("progress");
  if (list.some((r) => r.state === "queued")) await storage.setAlarm(runner.now());
  else await storage.deleteAlarm();
}
