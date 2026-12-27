// Runs: work that takes more than a moment, shown step by step where a person started it. A run is
// queued with others of its kind and runs one at a time, one step to a Durable Object alarm. While a
// step runs it keeps pushing the next alarm a few seconds ahead, so one cut off, by a new version of the
// instance or at the 15 minutes an alarm may run, is tried again within seconds from where its run had got to.
// A run says only what is true: what it is doing now and since when, what it finished, what it could
// not see, and what stopped it.

import { SetupError } from "./cloudflare.ts";

export const RUNS_KEPT = 30;
// How often a step under way pushes its alarm ahead, and how far.
export const BEAT_MS = 3_000;
export const WATCH_MS = 10_000;
// How long without a beat before a step this same Durable Object started counts as cut off.
export const SILENT_MS = 30_000;
// Tries in a row that may fail before the run does, as while the instance restarts onto a new version.
export const MISSES = 20;

// Cloudflare's own word that a call failed only because what answers it was restarted.
export const passes = (error: unknown) => Boolean((error as { retryable?: boolean })?.retryable || (error as { durableObjectReset?: boolean })?.durableObjectReset);

// What every run says of itself, whatever it does.
export interface RunRecord {
  id: string;
  ref: string;
  commit?: string;
  by: string;
  state: "queued" | "running" | "done" | "failed";
  // The step under way, and since when.
  doing?: { what: string; since: string };
  done: string[];
  warnings: string[];
  // What stopped it, and the step that was under way.
  error?: string;
  stopped?: string;
  // The last lines of what stopped it, when it has a log.
  log?: string[];
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export const active = (run: RunRecord | undefined) => run?.state === "queued" || run?.state === "running";

// Where a run is: the step it is on, how many times that step was tried, and what earlier steps carry.
export interface Place<C = unknown> {
  step: number;
  tries: number;
  carry: C;
  // Set once the step under way answered that it waits.
  waiting?: true;
  // How many tries of it in a row failed in a way that passes.
  missed?: number;
}

// A step's answer when what it waits for has not happened yet: look again, on the same step, after this long.
export interface Wait {
  wait: number;
}

// How a step says what it does, as it does it.
export class Reporter<R extends RunRecord = RunRecord> {
  constructor(
    readonly run: R,
    private readonly save: (run: R) => Promise<void>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async doing(what: string) {
    if (this.run.doing?.what === what) return;
    this.run.doing = { what, since: this.now().toISOString() };
    await this.save(this.run);
  }

  async done(line: string) {
    this.run.done.push(line);
    await this.save(this.run);
  }

  async warn(line: string) {
    this.run.warnings.push(line);
    await this.save(this.run);
  }
}

export type Say = Pick<Reporter, "doing" | "done" | "warn">;

// The part of a Durable Object's storage runs are kept in.
export interface RunStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

// Whether the step that threw this is tried again, so nothing it needs is to be cleaned up.
export const retries = (error: unknown, { waiting, missed = 0 }: Place) => !(error instanceof SetupError) && Boolean(waiting || passes(error)) && missed + 1 < MISSES;

// Whether a step runs right now. Each Durable Object holds one in memory, so a restart, which ends the
// step, forgets it, and an alarm that comes while a step still runs never starts it a second time.
export class Pulse {
  private last?: number | undefined;

  alive(now: number): boolean {
    return this.last !== undefined && now - this.last < SILENT_MS;
  }

  // Beats until the function it answers with is called.
  async start(storage: RunStorage, now: () => number): Promise<() => void> {
    const beat = () => storage.setAlarm((this.last = now()) + WATCH_MS);
    // A beat fails only as the Durable Object restarts, when the alarm set before it goes on.
    const timer = setInterval(() => void beat().catch(() => undefined), BEAT_MS);
    const stop = () => {
      clearInterval(timer);
      this.last = undefined;
    };
    try {
      await beat();
    } catch (error) {
      stop();
      throw error;
    }
    return stop;
  }
}

export interface Runner<R extends RunRecord, P extends Place> {
  pulse: Pulse;
  // Where a run starts.
  start(): P;
  // Runs a run's step, by its progress; true when steps remain, false after the last.
  step(run: R, progress: P, save: (run: R) => Promise<void>): Promise<boolean | Wait>;
  // Called once a run ends, however it ended, to keep what it made.
  ended?(run: R, progress: P): Promise<void>;
  now(): number;
}

export async function runs<R extends RunRecord>(storage: RunStorage): Promise<R[]> {
  return (await storage.get<R[]>("runs")) ?? [];
}

const saveRuns = (storage: RunStorage, list: RunRecord[]) => storage.put("runs", list.slice(-RUNS_KEPT));

// Queues a run in place of a queued one that `same` says it makes needless.
export async function enqueue<R extends RunRecord>(storage: RunStorage, run: R, same: (queued: R) => boolean, alarm: number | null, now: number): Promise<void> {
  await saveRuns(storage, [...(await runs<R>(storage)).filter((r) => r.state !== "queued" || !same(r)), run]);
  if (alarm === null) await storage.setAlarm(now);
}

// Queues a run, unless one is under way or ended within `within` ms: that one answers for it.
export async function join<R extends RunRecord>(storage: RunStorage, run: R, within: number, alarm: number | null, now: number): Promise<R> {
  const last = (await runs<R>(storage)).at(-1);
  if (last && (active(last) || now - Date.parse(last.finishedAt ?? "") < within)) return last;
  await enqueue(storage, run, () => true, alarm, now);
  return run;
}

// One alarm's work: the next step of the run under way, else the first step of the next queued run.
export async function advance<R extends RunRecord, P extends Place>(storage: RunStorage, runner: Runner<R, P>): Promise<void> {
  if (runner.pulse.alive(runner.now())) return storage.setAlarm(runner.now() + WATCH_MS);
  const stop = await runner.pulse.start(storage, () => runner.now());
  let next: number | undefined;
  try {
    next = await turn(storage, runner);
  } finally {
    stop();
  }
  if (next === undefined) await storage.deleteAlarm();
  else await storage.setAlarm(next);
}

// Answers with when the next alarm is due, if any is.
async function turn<R extends RunRecord, P extends Place>(storage: RunStorage, runner: Runner<R, P>): Promise<number | undefined> {
  let list = await runs<R>(storage);
  let kept = await storage.get<P & { run: string }>("progress");
  const stamp = () => new Date(runner.now()).toISOString();
  let run = list.find((r) => r.state === "running" && r.id === kept?.run);
  // A run still marked running with no steps kept started before runs had steps.
  for (const r of list) if (r.state === "running" && r !== run) Object.assign(r, { state: "failed", error: "The run was interrupted; deploy again.", finishedAt: stamp() });
  if (!run) {
    run = list.find((r) => r.state === "queued");
    if (!run) {
      await storage.delete("progress");
      await saveRuns(storage, list);
      return undefined;
    }
    Object.assign(run, { state: "running", startedAt: stamp() });
    kept = { ...runner.start(), run: run.id };
  }
  const progress = kept!;
  progress.tries++;
  await storage.put("progress", progress);
  await saveRuns(storage, list);

  const current = run;
  const write = async (changed: R) => {
    list = (await runs<R>(storage)).map((r) => (r.id === changed.id ? changed : r));
    await saveRuns(storage, list);
    await storage.put("progress", progress);
  };
  let more: boolean | Wait = false;
  try {
    more = await runner.step(current, progress, write);
    delete progress.missed;
  } catch (error) {
    if (!(error instanceof SetupError)) console.error(error);
    if (retries(error, progress)) {
      progress.missed = (progress.missed ?? 0) + 1;
      // Tries count what was cut off, which this was not.
      progress.tries--;
      await write(current);
      return runner.now() + 5_000;
    }
    Object.assign(current, { state: "failed", error: error instanceof Error ? error.message : String(error), ...(current.doing ? { stopped: current.doing.what } : {}) });
  }
  if (more) {
    progress.tries = 0;
    if (more === true) {
      progress.step++;
      delete progress.waiting;
    } else progress.waiting = true;
    await write(current);
    return runner.now() + (more === true ? 0 : more.wait);
  }
  if (current.state === "running") current.state = "done";
  delete current.doing;
  await runner.ended?.(current, progress);
  current.finishedAt = stamp();
  await write(current);
  await storage.delete("progress");
  return list.some((r) => r.state === "queued") ? runner.now() : undefined;
}
