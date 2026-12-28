import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { App } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import { sameTarget, type Progress, type Run } from "./deploy.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { advance, BEAT_MS, enqueue as queue, goAhead, MISSES, Pulse, runs, SILENT_MS, WATCH_MS, type Runner, type Wait } from "./runs.ts";

const NOW = 1_000_000;
const run = (id: string, over: Partial<Run> = {}): Run => ({ id, app: "pages", kind: "deploy", target: { kind: "prod" }, ref: "main", by: "ann@example.com", state: "queued", done: [], warnings: [], queuedAt: "", ...over });

const enqueue = (storage: MemoryStorage, r: Run, alarm: number | null, now: number) => queue(storage, r, sameTarget(r), alarm, now);

let storage: MemoryStorage;
let kept: Partial<App>[];
// Each step the runner was asked for, with the tries the run's progress says.
let asked: { run: string; step: number; tries: number; resources?: unknown }[];
let step: (run: Run, progress: Progress, save: (run: Run) => Promise<void>) => Promise<boolean | Wait>;

// One with a pulse of its own is a Durable Object started anew.
const runner = (over: Partial<Runner<Run, Progress>> = {}): Runner<Run, Progress> => ({
  pulse: new Pulse(),
  start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }),
  now: () => NOW,
  ended: async (_run, { patch }) => void kept.push(patch),
  step: async (r, progress, save) => {
    asked.push({ run: r.id, step: progress.step, tries: progress.tries, resources: progress.patch.resources });
    return step(r, progress, save);
  },
  ...over,
});

// Three steps, the first making the app's Neon project.
const threeSteps = async (r: Run, progress: Progress, save: (run: Run) => Promise<void>) => {
  if (progress.step === 0) progress.patch.resources = { neonProject: "proj-1" };
  r.done.push(`step ${progress.step}`);
  await save(r);
  return progress.step < 2;
};

beforeEach(async () => {
  storage = new MemoryStorage();
  kept = [];
  asked = [];
  step = threeSteps;
  await enqueue(storage, run("r1"), null, NOW);
});

describe("runs, one step to an alarm", () => {
  test("each step has an alarm of its own: one a few seconds ahead before it, and one for now after it", async () => {
    expect(storage.alarm).toBe(NOW);
    let watched: number | null = null;
    step = async (r, progress, save) => ((watched = storage.alarm), threeSteps(r, progress, save));
    await advance(storage, runner());
    expect(watched).toBe(NOW + WATCH_MS);
    expect(storage.alarm).toBe(NOW);
    expect((await runs(storage))[0]).toMatchObject({ state: "running", done: ["step 0"] });

    await advance(storage, runner());
    await advance(storage, runner());
    expect(asked.map((a) => a.step)).toEqual([0, 1, 2]);
    expect((await runs(storage))[0]).toMatchObject({ state: "done", done: ["step 0", "step 1", "step 2"] });
    expect(kept).toEqual([{ resources: { neonProject: "proj-1" } }]);
    expect(storage.alarm).toBeNull();
    expect(storage.data.has("progress")).toBe(false);
  });

  test("a run asked to go ahead while its step runs knows it on its next one", async () => {
    const ahead = { by: "ann@example.com", at: new Date(NOW).toISOString() };
    step = async (r, progress, save) => {
      expect(r.ahead).toEqual(progress.step ? ahead : undefined);
      if (!progress.step) expect(await goAhead(storage, { id: r.id, by: ahead.by, stepping: true, now: NOW })).toBe(true);
      return threeSteps(r, progress, save);
    };
    for (let i = 0; i < 3; i++) await advance(storage, runner());
    expect((await runs(storage))[0]).toMatchObject({ state: "done", ahead });
    expect(await goAhead(storage, { id: "r1", by: "eve@example.com", stepping: false, now: NOW })).toBe(false);
  });

  test("a step cut off is tried again by the next alarm, with what the run made so far, and the run goes on", async () => {
    await advance(storage, runner());
    step = () => new Promise<boolean>(() => {});
    void advance(storage, runner());
    await new Promise((done) => setTimeout(done, 0));

    step = threeSteps;
    await advance(storage, runner());
    expect(asked.map(({ step, tries }) => [step, tries])).toEqual([
      [0, 1],
      [1, 1],
      [1, 2],
    ]);
    expect(asked[2]!.resources).toEqual({ neonProject: "proj-1" });
    await advance(storage, runner());
    expect((await runs(storage))[0]!.state).toBe("done");
  });

  test("a failed step ends the run, keeping what it made, and the next queued run starts on the next alarm", async () => {
    await enqueue(storage, run("r2", { target: { kind: "preview", pr: 3 } }), storage.alarm, NOW);
    step = async (r, progress, save) => {
      if (progress.step === 1) throw new SetupError("The build stopped: nope.");
      return threeSteps(r, progress, save);
    };
    await advance(storage, runner());
    await advance(storage, runner());
    const [first, second] = await runs(storage);
    expect(first).toMatchObject({ state: "failed", error: "The build stopped: nope." });
    expect(second!.state).toBe("queued");
    expect(kept).toEqual([{ resources: { neonProject: "proj-1" } }]);
    expect(storage.alarm).toBe(NOW);

    await advance(storage, runner());
    expect(asked.at(-1)).toMatchObject({ run: "r2", step: 0, tries: 1 });
  });

  test("a run left running from before runs had steps fails as interrupted, and the next queued one starts", async () => {
    storage.data.set("runs", [run("old", { state: "running" }), run("r1")]);
    await advance(storage, runner());
    const [old, r1] = await runs(storage);
    expect(old).toMatchObject({ state: "failed", error: "The run was interrupted; deploy again." });
    expect(r1!.state).toBe("running");
  });

  test("a deploy queued again while one is queued replaces it, and adds no alarm while a step runs", async () => {
    await advance(storage, runner());
    storage.alarm = NOW + WATCH_MS;
    await enqueue(storage, run("r2"), storage.alarm, NOW);
    await enqueue(storage, run("r3"), storage.alarm, NOW);
    expect((await runs(storage)).map((r) => r.id)).toEqual(["r1", "r3"]);
    expect(storage.alarm).toBe(NOW + WATCH_MS);
  });

  test("a step that waits is looked at again after its wait, on the same step, watched closely, its tries never adding up", async () => {
    let watched: number | null = null;
    let looks = 0;
    step = async () => ((watched = storage.alarm), ++looks < 5 ? { wait: 3_000 } : false);
    await advance(storage, runner());
    expect(watched).toBe(NOW + WATCH_MS);
    expect(storage.alarm).toBe(NOW + 3_000);
    for (let i = 0; i < 4; i++) await advance(storage, runner());
    expect(watched).toBe(NOW + WATCH_MS);
    expect(asked.map(({ step, tries }) => [step, tries])).toEqual(Array.from({ length: 5 }, () => [0, 1]));
    expect((await runs(storage))[0]!.state).toBe("done");
  });

  test("a restart under a run, such as the instance's onto its new version, is tried again; anything else that breaks it ends it", async () => {
    let failures = 3;
    step = async (r, progress, save) => {
      if (failures-- > 0) throw Object.assign(new Error("Durable Object reset because its code was updated."), { durableObjectReset: true });
      return threeSteps(r, progress, save);
    };
    for (let i = 0; i < 6; i++) await advance(storage, runner());
    expect((await runs(storage))[0]).toMatchObject({ state: "done", done: ["step 0", "step 1", "step 2"] });
    // None of them counted as a step cut off at its 15 minutes.
    expect(asked.every(({ tries }) => tries === 1)).toBe(true);

    await enqueue(storage, run("r2"), null, NOW);
    step = async () => {
      throw new Error("a bug");
    };
    await advance(storage, runner());
    expect((await runs(storage))[1]).toMatchObject({ state: "failed", error: "a bug" });
  });

  test(`a wait whose looks fail ${MISSES} times in a row ends the run`, async () => {
    step = async () => ({ wait: 1 });
    await advance(storage, runner());
    step = async () => {
      throw new Error("no network");
    };
    for (let i = 1; i < MISSES; i++) await advance(storage, runner());
    expect((await runs(storage))[0]!.state).toBe("running");
    await advance(storage, runner());
    expect((await runs(storage))[0]).toMatchObject({ state: "failed", error: "no network" });
  });

  test("a run says what it is doing only while it does it, and a failed one which step stopped", async () => {
    step = async (r) => {
      r.doing = { what: "Building the app", since: "2026-12-27T00:00:00Z" };
      return true;
    };
    await advance(storage, runner());
    expect((await runs(storage))[0]!.doing?.what).toBe("Building the app");
    step = async () => {
      throw new SetupError("nope");
    };
    await advance(storage, runner());
    const [failed] = await runs(storage);
    expect(failed).toMatchObject({ state: "failed", stopped: "Building the app" });
    expect(failed).not.toHaveProperty("doing");
  });
});

describe("a step under way", () => {
  let object: Runner<Run, Progress>;
  let finish: (more: boolean) => void;
  const alarm = (on = object) => advance(storage, on);
  // Ends the beats of the step under way; clearing timers also turns the clock back.
  const cutOff = () => {
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now);
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    object = runner({ now: () => Date.now() });
    step = () => new Promise<boolean>((done) => (finish = done));
  });
  afterEach(() => void vi.useRealTimers());

  test("keeps its alarm seconds ahead however long it takes, and leaves only the next one once done", async () => {
    const under = alarm();
    for (let i = 0; i < 200; i++) {
      await vi.advanceTimersByTimeAsync(BEAT_MS);
      expect(storage.alarm).toBeGreaterThan(Date.now());
      expect(storage.alarm! - Date.now()).toBeLessThanOrEqual(WATCH_MS);
    }
    finish(true);
    await under;
    const next = Date.now();
    expect(storage.alarm).toBe(next);
    await vi.advanceTimersByTimeAsync(WATCH_MS * 3);
    expect(storage.alarm).toBe(next);
  });

  test("is never run a second time by an alarm that comes while it runs, and the run goes on once it ends", async () => {
    const under = alarm();
    await vi.advanceTimersByTimeAsync(BEAT_MS);
    await alarm();
    await alarm();
    expect(asked).toHaveLength(1);
    expect(storage.alarm).toBe(Date.now() + WATCH_MS);
    finish(true);
    await under;
    void alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked.map(({ step, tries }) => [step, tries])).toEqual([[0, 1], [1, 1]]);
  });

  test("cut off by a new version is taken up by the alarm already set, seconds later", async () => {
    void alarm();
    await vi.advanceTimersByTimeAsync(60_000);
    cutOff();
    expect(storage.alarm! - Date.now()).toBeLessThanOrEqual(WATCH_MS);
    vi.setSystemTime(storage.alarm!);
    void alarm(runner({ now: () => Date.now() }));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked.map(({ step, tries }) => [step, tries])).toEqual([[0, 1], [0, 2]]);
  });

  test("cut off at the 15 minutes an alarm may run, with the instance as it was, is taken up once it has been silent a while", async () => {
    void alarm();
    await vi.advanceTimersByTimeAsync(60_000);
    cutOff();
    const cut = Date.now();
    while (asked.length < 2) {
      vi.setSystemTime(storage.alarm!);
      void alarm();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(Date.now() - cut).toBeLessThanOrEqual(SILENT_MS + WATCH_MS);
  });
});
