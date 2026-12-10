import { beforeEach, describe, expect, test } from "vitest";
import type { App } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import type { Progress, Run } from "./deploy.ts";
import { advance, enqueue, runs, STEP_WATCH_MS, type Runner, type RunStorage } from "./runs.ts";

// A Durable Object's storage, which hands back copies, as the real one does.
class Storage implements RunStorage {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string) {
    return this.data.delete(key);
  }
  async setAlarm(at: number) {
    this.alarm = at;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

const NOW = 1_000_000;
const run = (id: string, over: Partial<Run> = {}): Run => ({ id, app: "pages", kind: "deploy", target: { kind: "prod" }, ref: "main", by: "ann@example.com", state: "queued", done: [], warnings: [], queuedAt: "", ...over });

let storage: Storage;
let kept: Partial<App>[];
// Each step the runner was asked for, with the tries the run's progress says.
let asked: { run: string; step: number; tries: number; resources?: unknown }[];
let step: (run: Run, progress: Progress, save: (run: Run) => Promise<void>) => Promise<boolean>;

const runner = (): Runner => ({
  now: () => NOW,
  keep: async (_app, patch) => void kept.push(patch),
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
  storage = new Storage();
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
});
