// Stopping a deploy: at once while it is queued or building, and never once it changes the app, over the
// same fakes a deploy runs on, with each app's runs kept and run as its Durable Object does.
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { appRoute, appStep, appStopped, githubEvent, newRun, type AppContext } from "./app-routes.ts";
import type { App, Source } from "./apps.ts";
import { sameTarget, stopDeploy, type Progress, type Run } from "./deploy.ts";
import { COMMIT, FakeBuilder, World } from "./fake-world.ts";
import { ITSELF, startInstanceRun } from "./instance-runs.ts";
import { driveInstance, MemoryApps } from "./memory-apps.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { notices } from "./notices.ts";
import { applyChange } from "./record.ts";
import { active, advance, enqueue, Pulse, runs } from "./runs.ts";
import type { InstanceRecord, Viewer } from "./setup.ts";
import { testApp } from "./test-keys.ts";

const ANN: Viewer = { email: "ann@example.com", role: "super" };
const BOB: Viewer = { email: "bob@example.com", role: "app" };
const HOST = "platform.acme.workers.dev";
const MAIN = { kind: "prod" } as const;

let world: World;
let apps: RunningApps;
let record: InstanceRecord;
let machines: Map<string, FakeBuilder>;
// What the next machines started are like.
let made: Partial<FakeBuilder>;
let clock: number;
let gh: string;

beforeAll(async () => void (gh = JSON.stringify(await testApp("acme"))));

class RunningApps extends MemoryApps {
  storages = new Map<string, MemoryStorage>();
  // Whether a step of each app's runs, as its Durable Object remembers.
  pulses = new Map<string, Pulse>();
  pulse(app: string) {
    return this.pulses.get(app) ?? this.pulses.set(app, new Pulse()).get(app)!;
  }
  storage(app: string) {
    return this.storages.get(app) ?? this.storages.set(app, new MemoryStorage()).get(app)!;
  }
  override async runs(app: string) {
    return runs<Run>(this.storage(app));
  }
  override async enqueue(run: Run) {
    const storage = this.storage(run.app);
    await enqueue(storage, run, sameTarget(run), storage.alarm, clock);
  }
  override stopRun(app: string, id: string, by: string) {
    return stopDeploy(this.storage(app), { id, by, stepping: this.pulse(app).alive(clock), now: clock }, machine);
  }
}

const machine = (run: string) => machines.get(run) ?? machines.set(run, Object.assign(new FakeBuilder(), { uploads: true }, made)).get(run)!;

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input)).pathname;
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  if (path.endsWith("/access/apps")) return ok([{ id: "app", aud: "aud", domain: HOST, same_site_cookie_attribute: "lax", http_only_cookie_attribute: true }]);
  if (path.endsWith("/access/policies")) return ok([{ id: "p", name: "platform super admin" }]);
  if (path.endsWith("/access/policies/p")) return ok({ id: "p", include: [{ email: { email: "ann@example.com" } }, { email: { email: "bob@example.com" } }] });
  return world.fetch(input, init);
}) as typeof fetch;

const ctx = (): AppContext => ({
  store: { get: async () => record, change: async (c) => (record = applyChange(record, c)!) },
  apps,
  self: { version: "v", host: HOST },
  secrets: { CLOUDFLARE_API_TOKEN: "cf", NEON_API_KEY: "neon", RESEND_API_KEY: "resend", GITHUB_APP: gh },
  fetcher,
  builder: machine,
  release: async () => ({ commit: COMMIT, machine: "new" }),
});

// One alarm of an app's, and every one until nothing is left to run.
async function alarm(app = "pages") {
  await advance<Run, Progress>(apps.storage(app), {
    pulse: apps.pulse(app),
    now: () => clock,
    start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }),
    ended: async (run, { patch }) => void (await apps.patch(run.app, patch)),
    stopped: (run) => appStopped(ctx(), record, HOST, run),
    step: (run, progress, save, stopping) => appStep(ctx(), record, HOST, run, save, progress, stopping),
  });
}
async function settle(app = "pages") {
  for (let i = 0; (await apps.runs(app)).some(active); i++) {
    if (i > 200) throw new Error("the runs never end");
    await alarm(app);
  }
}

const queue = async (over: Partial<Run> = {}) => {
  const run = { ...newRun("pages", "deploy", MAIN, "main", "ann@example.com"), ...over };
  await apps.enqueue(run);
  return run.id;
};
const read = async (id: string) => (await apps.runs("pages")).find((r) => r.id === id)!;
const stop = async (run: string, who = ANN, app = "pages") => {
  const response = await appRoute(new Request(`https://${HOST}/`, { method: "POST", body: JSON.stringify({ run }) }), `${app}/stop`, who, ctx());
  return (await response.json()) as { done: string[]; error?: string };
};
// Runs a deploy until its machine, `on` when not the one it builds on, is asked for `path`, whose answer
// does not come; hands back that alarm.
async function until(id: string, path: string, on = id) {
  machine(on).hangAt = path;
  const times = () => machine(on).asked.filter((p) => p === path).length;
  const before = times();
  while (active(await read(id))) {
    let ended = false;
    const step = alarm().finally(() => (ended = true));
    while (!ended && times() === before) await new Promise((done) => setTimeout(done, 1));
    if (times() > before) return { step };
  }
  throw new Error(`the machine was never asked for ${path}: ${JSON.stringify(await read(id))}`);
}

const SOURCE: Source = { name: "pages", repo: { owner: "acme", ownerId: 1, name: "pages", id: 7, private: false, defaultBranch: "main" }, addedBy: "", addedAt: "" };
const newApp = (name: string): App => ({ name, source: "pages", dir: "", address: `${name}.acme.dev`, zone: { id: "z1", name: "acme.dev" }, admins: ["bob@example.com"], build: {}, resources: {}, previews: [], addedBy: "", addedAt: "" });

// What of the app is live: its Workers, addresses and the version it says it runs.
const live = async () => structuredClone({ scripts: [...world.scripts], domains: world.domains, deployed: (await apps.get("pages"))!.deployed });
const uploads = () => world.calls.filter((c) => c.method === "PUT" && c.url.pathname.endsWith("/workers/scripts/pages")).length;

beforeEach(async () => {
  world = new World();
  apps = new RunningApps();
  machines = new Map();
  made = {};
  clock = Date.now();
  record = { state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "aud", host: HOST, repo: { owner: "acme", name: "platform-deployed", branch: "main" }, source: { ref: "v1", commit: COMMIT }, convergedOn: COMMIT };
  apps.sourceRecords.set("pages", SOURCE);
  await apps.put(newApp("pages"));
  const first = await queue();
  await settle();
  expect(await read(first)).toMatchObject({ state: "done" });
  world.calls = [];
});

describe("a queued deploy", () => {
  test("stopped never runs, and says by whom", async () => {
    const before = await live();
    const id = await queue();
    expect(await stop(id)).toEqual({ done: ["Stopped: it was still queued, so it never ran."], run: id });
    await settle();
    await alarm();
    expect(await read(id)).toMatchObject({ state: "stopped", stoppedBy: "ann@example.com", done: [], finishedAt: expect.any(String) });
    expect(machines.has(id)).toBe(false);
    expect(world.calls).toEqual([]);
    expect(await live()).toEqual(before);
  });

  test("stopped behind one under way leaves that one going", async () => {
    const going = await queue();
    const { step } = await until(going, "/build");
    const waiting = await queue();
    await stop(waiting);
    // Its machine goes, as Cloudflare replaces one, which starts the build over.
    machine(going).hangAt = undefined;
    await machine(going).destroy();
    await step;
    await settle();
    expect((await read(waiting)).state).toBe("stopped");
    expect((await read(going)).state).toBe("done");
  });
});

describe("a deploy under way", () => {
  test("stopped during the build ends at once: its machine is destroyed, no other started, and what is live stays", async () => {
    const before = await live();
    const id = await queue();
    const { step } = await until(id, "/build");
    expect((await stop(id, BOB)).done).toEqual(["Stopping it: its build machine is destroyed, and what is live stays as it is."]);
    expect(machine(id).destroyed).toBe(true);
    await step;

    const run = await read(id);
    expect(run).toMatchObject({ state: "stopped", stoppedBy: "bob@example.com", stopped: "Building the app" });
    expect(run).not.toHaveProperty("error");
    expect(run).not.toHaveProperty("doing");
    expect(run).not.toHaveProperty("stopping");
    expect(run.done.join("\n")).not.toContain("starting a new one");
    expect(machine(id).asked.filter((p) => p === "/start")).toHaveLength(1);
    expect(machine(id).asked).not.toContain("/migrate");
    expect(await live()).toEqual(before);
    expect(uploads()).toBe(0);
    expect(apps.storage("pages").alarm).toBeNull();
    // GitHub is told it ended, and never who stopped it, which a public repo would show anyone.
    const status = world.calls.findLast((c) => c.url.pathname.includes("/statuses/"))!.body;
    expect(status).toMatchObject({ state: "error", description: "Stopped" });
  });

  test("stopped while its machine starts asks for no other", async () => {
    const id = await queue();
    const { step } = await until(id, "/start");
    await stop(id);
    await step;
    expect(await read(id)).toMatchObject({ state: "stopped", stopped: "Starting the build machine" });
    expect(machine(id).asked).toEqual(["/start"]);
  });

  test("stopped before its machine lets the step under way finish, keeping what it made, and starts none", async () => {
    const hang = world.fetch;
    let go = () => {};
    const waited = new Promise<void>((done) => (go = done));
    world.fetch = async (input, init) => (String(input).endsWith("/hyperdrive/configs") ? waited.then(() => hang(input, init)) : hang(input, init));
    // An app never deployed, so this makes its Neon project.
    world.projects.clear();
    await apps.put(newApp("pages"));
    const id = await queue();
    const step = alarm();
    await new Promise((done) => setTimeout(done, 20));
    await stop(id);
    expect((await read(id)).stopping).toMatchObject({ by: "ann@example.com" });
    go();
    await step;
    expect((await read(id)).state).toBe("stopped");
    expect((await apps.get("pages"))!.resources.neonProject).toBe("proj-1");
    expect(machine(id).asked).toEqual([]);
  });

  test("stopped while it waits its next look, or after the instance restarted under it, ends on an alarm of its own, at once", async () => {
    made = { versions: ["old"] };
    const id = await queue();
    await alarm();
    await alarm();
    const storage = apps.storage("pages");
    expect(storage.alarm).toBeGreaterThan(clock);
    await stop(id);
    expect(storage.alarm).toBe(clock);
    const asked = machine(id).asked.length;
    await alarm();
    expect(await read(id)).toMatchObject({ state: "stopped", stopped: "Waiting for Cloudflare to bring this version's build machine" });
    expect(machine(id).asked).toHaveLength(asked);
  });

  test("stopped after the build, before the database is touched, ends there", async () => {
    const id = await queue();
    while (!machine(id).asked.includes("/build")) await alarm();
    await stop(id);
    await alarm();
    expect((await read(id)).state).toBe("stopped");
    expect(machine(id).asked).not.toContain("/migrate");
  });

  test.each(["/migrate", "/bundle"])("is not stopped once it changes the app, at %s: that step and the rest finish, and it says so", async (path) => {
    const id = await queue();
    const on = path === "/migrate" ? `${id}-migrate` : id;
    const { step } = await until(id, path, on);
    const machineOfIt = machine(on);
    machineOfIt.destroyed = false;
    expect((await stop(id)).error).toBe("This deploy is changing pages now, so it goes on to its end: stopped part way, it could leave pages broken.");
    expect(await read(id)).toMatchObject({ state: "running", changing: true });
    expect(machineOfIt.destroyed).toBe(false);
    // Its machine is lost then, so it builds again, and cannot be stopped then either: the database has moved on.
    machineOfIt.hangAt = undefined;
    machine(id).hangAt = "/build";
    await machineOfIt.destroy();
    await step;
    const building = await until(id, "/build");
    expect((await stop(id)).error).toContain("goes on to its end");
    machine(id).hangAt = undefined;
    await machine(id).destroy();
    await building.step;
    await settle();
    expect(await read(id)).toMatchObject({ state: "done" });
    expect(uploads()).toBe(1);
  });
});

describe("a stopped deploy", () => {
  const stopped = async (over: Partial<Run> = {}) => {
    const id = await queue(over);
    const { step } = await until(id, "/build");
    await stop(id);
    await step;
    return id;
  };

  test("is no notice, and neither the scheduled check nor its push told again starts it", async () => {
    await stopped({ commit: COMMIT, by: "push by ann" });
    const count = (await apps.runs("pages")).length;
    await startInstanceRun(ctx(), "check", ITSELF);
    expect((await driveInstance(ctx(), "check")).state).toBe("done");
    await githubEvent(ctx(), "push", { ref: "refs/heads/main", after: COMMIT, repository: { id: 7 } });
    expect(await apps.runs("pages")).toHaveLength(count);
    expect(await notices(ctx(), record, ANN)).toEqual([]);
  });

  test("hides nothing that failed before it", async () => {
    const config = world.files["platform.jsonc"]!;
    world.files["platform.jsonc"] = "{";
    const failed = await queue({ commit: "e".repeat(40) });
    await settle();
    world.files["platform.jsonc"] = config;
    await stopped();
    expect(await notices(ctx(), record, ANN)).toEqual([expect.objectContaining({ title: "pages did not deploy", run: expect.objectContaining({ id: failed }), button: expect.objectContaining({ label: "Try again" }) })]);
  });

  test("leaves the app free to deploy again", async () => {
    await stopped();
    const id = await queue();
    await settle();
    expect((await read(id)).state).toBe("done");
  });
});

test("Stop is refused for a run that ended, one there is not, one that is no deploy, and an app one does not see", async () => {
  const [ended] = await apps.runs("pages");
  expect((await stop(ended!.id)).error).toBe("This run has ended already.");
  expect((await stop("none")).error).toBe("pages has no such run.");
  await apps.enqueue(newRun("pages", "cleanup", { kind: "preview", pr: 3 }, "main", "ann@example.com"));
  expect((await stop((await apps.runs("pages")).at(-1)!.id)).error).toBe("Only a deploy or a preview's can be stopped.");
  await apps.put({ ...newApp("blog"), admins: [] });
  expect((await stop(ended!.id, BOB, "blog")).error).toBe("No such app.");
});
