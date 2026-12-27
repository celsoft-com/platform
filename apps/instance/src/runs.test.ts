import { beforeEach, describe, expect, test } from "vitest";
import type { App } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import { sameTarget, type Progress, type Run } from "./deploy.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { advance, enqueue as queue, LOOK_WATCH_MS, MISSES, runs, STEP_WATCH_MS, type Runner, type Wait } from "./runs.ts";

const NOW = 1_000_000;
const run = (id: string, over: Partial<Run> = {}): Run => ({ id, app: "pages", kind: "deploy", target: { kind: "prod" }, ref: "main", by: "ann@example.com", state: "queued", done: [], warnings: [], queuedAt: "", ...over });

const enqueue = (storage: MemoryStorage, r: Run, alarm: number | null, now: number) => queue(storage, r, sameTarget(r), alarm, now);

let storage: MemoryStorage;
let kept: Partial<App>[];
// Each step the runner was asked for, with the tries the run's progress says.
let asked: { run: string; step: number; tries: number; resources?: unknown }[];
let step: (run: Run, progress: Progress, save: (run: Run) => Promise<void>) => Promise<boolean | Wait>;

const runner = (): Runner<Run, Progress> => ({
  start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }),
  now: () => NOW,
  ended: async (_run, { patch }) => void kept.push(patch),
  step: async (r, progress, save) => {
    asked.push({ run: r.id, step: progress.step, tries: progress.tries, resources: progress.patch.resources });
    return step(r, progress, save);
  },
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
  test("each step has an alarm of its own: one set for after the alarm limit before it, and one for now after it", async () => {
    expect(storage.alarm).toBe(NOW);
    let watched: number | null = null;
    step = async (r, progress, save) => ((watched = storage.alarm), threeSteps(r, progress, save));
    await advance(storage, runner());
    expect(watched).toBe(NOW + STEP_WATCH_MS);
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
    storage.alarm = NOW + STEP_WATCH_MS;
    await enqueue(storage, run("r2"), storage.alarm, NOW);
    await enqueue(storage, run("r3"), storage.alarm, NOW);
    expect((await runs(storage)).map((r) => r.id)).toEqual(["r1", "r3"]);
    expect(storage.alarm).toBe(NOW + STEP_WATCH_MS);
  });

  test("a step that waits is looked at again after its wait, on the same step, watched closely, its tries never adding up", async () => {
    let watched: number | null = null;
    let looks = 0;
    step = async () => ((watched = storage.alarm), ++looks < 5 ? { wait: 3_000 } : false);
    await advance(storage, runner());
    expect(watched).toBe(NOW + STEP_WATCH_MS);
    expect(storage.alarm).toBe(NOW + 3_000);
    for (let i = 0; i < 4; i++) await advance(storage, runner());
    expect(watched).toBe(NOW + LOOK_WATCH_MS);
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
