// An update of the instance bringing its apps along, the scheduled check and what every admin page then
// shows, over the same fakes a deploy runs on, with each app's own runs really run.
import { beforeEach, describe, expect, test } from "vitest";
import { appRoute, appStep, deployEnv, githubEvent, newRun, type AppContext } from "./app-routes.ts";
import type { App, Source } from "./apps.ts";
import { CHECKS_MISSED } from "./checks.ts";
import { type Progress, type Run } from "./deploy.ts";
import { FakeBuilder, World } from "./fake-world.ts";
import { ITSELF, startInstanceRun } from "./instance-runs.ts";
import { driveInstance, MemoryApps } from "./memory-apps.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { notices } from "./notices.ts";
import { applyChange } from "./record.ts";
import { active, advance, Pulse } from "./runs.ts";
import type { InstanceRecord, Viewer } from "./setup.ts";
import { queueUpdate, startUpdate, updateStep, type Update, type UpdateProgress } from "./updates.ts";

const SUPER: Viewer = { email: "ann@example.com", role: "super" };
const BOB: Viewer = { email: "bob@example.com", role: "app" };
const HOST = "platform.acme.workers.dev";
const NAME = "platform-deployed";

let world: World;
let apps: MemoryApps;
let record: InstanceRecord;
let version: string;
let clock: number;

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input)).pathname;
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  if (path.endsWith("/access/apps")) return ok([{ id: "app", aud: "aud", domain: HOST, same_site_cookie_attribute: "lax", http_only_cookie_attribute: true }]);
  if (path.endsWith("/access/policies")) return ok([{ id: "p", name: "platform super admin" }]);
  if (path.endsWith("/access/policies/p")) return ok({ id: "p", include: [{ email: { email: "ann@example.com" } }, { email: { email: "bob@example.com" } }] });
  if (path.endsWith("/durable_objects/namespaces")) return ok([{ id: "ns-builder", class: "Builder", script: "platform" }]);
  if (path.endsWith("/releases/latest")) return Response.json({ tag_name: "v1" });
  return world.fetch(input, init);
}) as typeof fetch;

const ctx = (): AppContext => ({
  store: { get: async () => record, change: async (c) => (record = applyChange(record, c)!) },
  apps,
  self: { version: "v", host: HOST },
  secrets: { CLOUDFLARE_API_TOKEN: "cf", NEON_API_KEY: "neon", RESEND_API_KEY: "resend" },
  fetcher,
  builder: () => Object.assign(new FakeBuilder(), { uploads: true }),
  release: async () => ({ commit: version, machine: "new" }),
});

const env = async (app: string) => ({ ...deployEnv(ctx(), record, HOST, await apps.secrets(app)), now: () => new Date(clock) });

// What happens while a run says something, as an admin's change meanwhile.
let during: ((run: Run) => Promise<void>) | undefined;

// Runs whatever is queued, each app's runs and the instance's updates side by side, to the end.
const storages = new Map<string, MemoryStorage>();
const storage = (key: string) => storages.get(key) ?? storages.set(key, new MemoryStorage()).get(key)!;
async function settle(limit = 3_000) {
  for (let i = 0; i < limit; i++) {
    const queued = apps.queued.splice(0);
    for (const run of queued) await storage(run.app).put("runs", [...((await storage(run.app).get<Run[]>("runs")) ?? []), run]);
    let busy = false;
    for (const app of await apps.list()) {
      if (!((await storage(app.name).get<Run[]>("runs")) ?? []).some(active)) continue;
      busy = true;
      await advance<Run, Progress>(storage(app.name), {
        pulse: new Pulse(),
        now: () => clock,
        start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }),
        ended: async (run, { patch }) => void (await apps.patch(run.app, patch)),
        step: async (run, progress, save) => appStep(ctx(), record, HOST, run, async (r) => (await during?.(r), save(r)), progress),
      });
      apps.history.set(app.name, (await storage(app.name).get<Run[]>("runs"))!);
    }
    await storage(NAME).put("runs", await apps.updates(NAME));
    if ((await apps.updates(NAME)).some(active)) {
      busy = true;
      await advance<Update, UpdateProgress>(storage(NAME), {
        pulse: new Pulse(),
        now: () => clock,
        start: startUpdate,
        step: async (run, progress, save) => updateStep({ ctx: ctx(), record, env: await env(""), release: async () => ({ commit: version, machine: "new" }) }, run, save, progress),
      });
      apps.updated.set(NAME, (await storage(NAME).get<Update[]>("runs"))!);
    }
    clock += 1_000;
    if (!busy && !apps.queued.length) return;
  }
  throw new Error("the runs never end");
}

// The scheduled check, or one a person asked for.
async function check(by = ITSELF) {
  await startInstanceRun(ctx(), "check", by);
  return driveInstance(ctx(), "check");
}

const last = async (app: string) => (await apps.runs(app)).at(-1)!;
const shown = (who = SUPER) => notices(ctx(), record, who);
// An update of the instance whose new version runs already: what is left of any, however it came.
async function update() {
  await queueUpdate(ctx(), NAME, "ann@example.com", "v2", true, version);
  await settle();
  return (await apps.updates(NAME)).at(-1)!;
}
const repair = async (app: string, body = {}, who = SUPER) => {
  const response = await appRoute(new Request(`https://${HOST}/`, { method: "POST", body: JSON.stringify(body) }), `${app}/repair`, who, ctx());
  return (await response.json()) as { done: string[]; error?: string; run?: string };
};

const SOURCE: Source = { name: "pages", repo: { owner: "celsoft-com", ownerId: 1, name: "pages", id: 7, private: false, defaultBranch: "main" }, addedBy: "", addedAt: "" };
const newApp = (name: string): App => ({ name, source: "pages", dir: "", address: `${name}.acme.dev`, zone: { id: "z1", name: "acme.dev" }, admins: name === "pages" ? ["bob@example.com"] : [], build: {}, resources: {}, previews: [], addedBy: "", addedAt: "" });

beforeEach(async () => {
  world = new World();
  apps = new MemoryApps();
  storages.clear();
  during = undefined;
  version = "a".repeat(40);
  clock = Date.now();
  record = { state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "aud", host: HOST, repo: { owner: "acme", name: NAME, branch: "main" }, source: { ref: "v1", commit: version }, convergedOn: version };
  apps.sourceRecords.set("pages", SOURCE);
  for (const name of ["pages", "blog"]) {
    await apps.put(newApp(name));
    await apps.enqueue(newRun(name, "deploy", { kind: "prod" }, "main", "ann@example.com"));
    await settle();
    expect(await last(name)).toMatchObject({ state: "done" });
  }
  world.calls = [];
});

const writes = () => world.calls.filter((c) => c.method !== "GET" && c.url.host !== "api.github.com").map((c) => `${c.method} ${c.url.pathname}`);

describe("an update of the instance", () => {
  // As the version before left every app: it kept nothing of what a deploy learned, and gave no uploads bucket.
  async function older() {
    for (const app of await apps.list()) {
      await apps.put({ ...app, setups: undefined } as unknown as App);
      const worker = world.scripts.get(app.name)!;
      worker.bindings = worker.bindings!.filter((b) => b.name !== "UPLOADS");
      world.buckets.delete(`${app.name}--uploads`);
    }
  }

  test("that expects a new bucket gives it to every app that has none, with no other click", async () => {
    await older();
    const run = await update();
    expect(run).toMatchObject({ state: "done", deploys: [{ app: "pages" }, { app: "blog" }] });
    for (const app of ["pages", "blog"]) {
      expect(world.buckets.has(`${app}--uploads`)).toBe(true);
      expect(world.scripts.get(app)!.bindings).toContainEqual({ type: "r2_bucket", name: "UPLOADS", bucket_name: `${app}--uploads` });
    }
    expect(await shown()).toEqual([]);
  });

  test("with nothing to do changes nothing", async () => {
    await older();
    await update();
    world.calls = [];
    const again = await update();
    expect(again.state).toBe("done");
    expect(again.done.slice(-3)).toEqual(["pages: Everything the app needs is in place; nothing had to change.", "blog: Everything the app needs is in place; nothing had to change.", "Every app has everything this version gives it."]);
    expect(writes()).toEqual([]);
  });

  test("that can't put one app right fails, and that app's reason and button are on every admin page until it is", async () => {
    world.buckets.delete("pages--uploads");
    world.refuse.set("POST /r2/buckets", { status: 400, message: "bucket limit reached" });
    expect(await update()).toMatchObject({ state: "failed", error: expect.stringContaining("pages is not set up as it should be") });
    expect(await last("blog")).toMatchObject({ kind: "check", state: "done" });
    const [notice, ...others] = await shown();
    expect(others).toEqual([]);
    expect(notice).toMatchObject({ title: "pages is not set up as it should be", run: { error: expect.stringContaining("bucket limit reached") }, button: { label: "Put it right", route: "apps/pages/repair", body: {} } });
    // An app admin sees their own app's, and only that.
    expect((await shown(BOB)).map((n) => n.app)).toEqual(["pages"]);

    world.refuse.clear();
    const { run } = await repair("pages");
    expect((await shown())[0]).toMatchObject({ title: "pages is not set up as it should be", run: { id: run, state: "queued" } });
    expect((await shown())[0]).not.toHaveProperty("button");
    await settle();
    expect(await shown()).toEqual([expect.objectContaining({ title: "pages is right again", problems: [] })]);
    expect(world.buckets.has("pages--uploads")).toBe(true);
  });
});

describe("the scheduled check", () => {
  test("finds what went missing without changing it, shows it, and it goes once it is right", async () => {
    world.records = world.records.filter((r) => r.type !== "MX");
    await check();
    expect(writes()).toEqual([]);
    const found = await shown();
    // Both apps send from the one domain.
    expect(found.map((n) => n.title)).toEqual(["pages is not set up as it should be", "blog is not set up as it should be"]);
    expect(found[0]!.problems).toEqual(["The DNS record send.pages.acme.dev (MX), which email from pages.acme.dev needs, is missing."]);
    await repair("blog");
    await settle();
    await check();
    expect((await shown()).filter((n) => n.button)).toEqual([]);
  });

  test("with all in place shows nothing and changes nothing", async () => {
    await check();
    expect(await shown()).toEqual([]);
    expect(writes()).toEqual([]);
    expect(record.trouble ?? {}).toEqual({});
  });

  test("brings every app to a version of the instance that no update brought, once", async () => {
    version = "b".repeat(40);
    world.buckets.delete("blog--uploads");
    await check();
    await settle();
    expect(world.buckets.has("blog--uploads")).toBe(true);
    expect((await apps.updates(NAME)).map((u) => [u.converging, u.state, u.by])).toEqual([[version, "done", "the instance"]]);
    expect(record.convergedOn).toBe(version);
    await check();
    expect(await apps.updates(NAME)).toHaveLength(1);
  });

  test("an update of its own that never gets a build machine is tried once and shown, and the apps are compared still", async () => {
    version = "b".repeat(40);
    world.containerApps = [];
    world.buckets.delete("blog--uploads");
    for (let i = 0; i < 3; i++) {
      await check();
      await settle();
    }
    expect((await apps.updates(NAME)).map((u) => u.state)).toEqual(["failed"]);
    expect((await shown()).map((n) => n.title)).toEqual(["This instance was not updated", "blog is not set up as it should be"]);
  });

  test("compares an app as its last run left it, though that ended after the check began", async () => {
    const list = apps.list.bind(apps);
    const stale = structuredClone(await list());
    clock += 60_000;
    await apps.enqueue(newRun("blog", "deploy", { kind: "prod" }, "main", "ann@example.com"));
    await settle();
    apps.list = async () => stale.map((a) => ({ ...a, setups: { prod: { ...a.setups!.prod!, commit: "0".repeat(40) } } }));
    await check();
    apps.list = list;
    expect(await shown()).toEqual([]);
  });

  test("leaves an app alone while a run works on it", async () => {
    world.buckets.delete("blog--uploads");
    await apps.enqueue(newRun("blog", "deploy", { kind: "prod" }, "main", "ann@example.com"));
    await check();
    expect(await shown()).toEqual([]);
  });

  test("a provider failing for a moment shows nothing; one that keeps failing does, until it answers", async () => {
    world.refuse.set("GET /r2/buckets/pages--uploads", { status: 503, message: "busy" });
    for (let i = 1; i < CHECKS_MISSED; i++) await check();
    expect(await shown()).toEqual([]);
    await check();
    expect(await shown()).toEqual([expect.objectContaining({ title: "pages is not set up as it should be", problems: [expect.stringContaining("The instance could not check it: ")] })]);
    world.refuse.clear();
    await check();
    expect(await shown()).toEqual([]);
  });

  test("says what it is checking as it does, and what it found of each app, to whoever looks midway", async () => {
    world.records = world.records.filter((r) => r.type !== "MX");
    await startInstanceRun(ctx(), "check", "ann@example.com");
    const seen: string[] = [];
    const done: string[][] = [];
    const ended = await driveInstance(ctx(), "check", async (run) => {
      if (run.doing && seen.at(-1) !== run.doing.what) seen.push(run.doing.what);
      done.push((await apps.instanceRuns("check")).at(-1)!.done);
    });
    expect(seen).toEqual(["Checking the instance's sign-in", "Checking the setup of pages, 1 of 2", "Checking the setup of blog, 2 of 2"]);
    expect(done).toContainEqual(["The instance's sign-in is as it should be."]);
    expect(ended).toMatchObject({ state: "done", warnings: [expect.stringMatching(/^pages: The DNS record/), expect.stringMatching(/^blog: The DNS record/)] });
  });

  test("a check of the instance itself that keeps failing is shown to its admins, not to app admins", async () => {
    record.aud = "gone";
    for (let i = 0; i < CHECKS_MISSED; i++) await check();
    expect(await shown()).toEqual([expect.objectContaining({ title: "The instance cannot check its sign-in", problems: [expect.stringContaining("Access application is missing")], button: { label: "Check again", route: "check", body: {} } })]);
    expect(await shown(BOB)).toEqual([]);

    // Asked for again, it shows as it goes, fails with the reason, and once it goes through says so.
    await startInstanceRun(ctx(), "check", "ann@example.com");
    expect((await shown())[0]).toMatchObject({ title: "The instance cannot check its sign-in", run: { kind: "check", state: "queued" } });
    expect((await shown())[0]).not.toHaveProperty("button");
    const failed = await driveInstance(ctx(), "check");
    expect(failed).toMatchObject({ state: "failed", error: expect.stringMatching(/^Its sign-in: .*Access application is missing/), done: ["pages has everything it needs.", "blog has everything it needs."] });
    record.aud = "aud";
    await check("ann@example.com");
    expect(await shown()).toEqual([expect.objectContaining({ title: "The instance's checks go through again", run: expect.objectContaining({ state: "done" }) })]);
    expect(record.trouble).toEqual({});
  });
});

describe("a failed run", () => {
  test("is shown until a deploy goes through, and Try again deploys the newest of its branch", async () => {
    const make = world.files["platform.jsonc"]!;
    world.files["platform.jsonc"] = "{";
    await apps.enqueue(newRun("blog", "deploy", { kind: "prod" }, "main", "push by ann", "e".repeat(40)));
    await settle();
    expect(await shown()).toEqual([expect.objectContaining({ title: "blog did not deploy", button: { label: "Try again", route: "apps/blog/repair", body: {} } })]);
    // The app still runs its last version as it should, which does not make the failed deploy good.
    await check();
    expect(await shown()).toHaveLength(1);
    world.files["platform.jsonc"] = make;
    expect((await repair("blog")).done).toEqual(["Queued a deploy of blog again."]);
    await settle();
    expect(await last("blog")).toMatchObject({ kind: "deploy", state: "done", commit: "a".repeat(40) });
    expect((await shown()).filter((n) => n.button)).toEqual([]);
  });

  test("a preview's names it and goes once its pull request is cleaned up", async () => {
    const target = { kind: "preview", pr: 4 } as const;
    world.refuse.set("PUT /workers/domains", { status: 400, message: "no more domains" });
    await apps.enqueue(newRun("blog", "deploy", target, "feature", "pull request 4", "b".repeat(40)));
    await settle();
    expect(await shown()).toEqual([expect.objectContaining({ title: "blog's preview 4 did not deploy", button: expect.objectContaining({ body: { pr: 4 } }) })]);
    await apps.enqueue(newRun("blog", "cleanup", target, "feature", "pull request 4 closed"));
    await settle();
    expect(await shown()).toEqual([]);
  });
});

test("an address changed again while a deploy still waits on email is moved to, and the one between retired", async () => {
  const move = async (from: string, to: string) => apps.patch("blog", { address: to, moved: [...((await apps.get("blog"))!.moved ?? []), { address: from, zone: { id: "z1", name: "acme.dev" } }] });
  await move("blog.acme.dev", "b.acme.dev");
  world.mailDomains[0]!.status = "pending";
  world.verifies = false;
  during = async (run) => {
    if (!run.doing?.what.startsWith("Waiting: Resend")) return;
    during = undefined;
    await move("b.acme.dev", "c.acme.dev");
    world.mailDomains[0]!.status = "verified";
  };
  await apps.enqueue(newRun("blog", "deploy", { kind: "prod" }, "main", "ann@example.com"));
  await settle();
  expect(during).toBeUndefined();
  await apps.enqueue(newRun("blog", "deploy", { kind: "prod" }, "main", "ann@example.com"));
  await settle();
  expect(world.domains.map((d) => d.hostname).sort()).toEqual(["c.acme.dev", "pages.acme.dev"]);
});

test("a preview the app does not have is not repaired", async () => {
  expect((await repair("blog", { pr: 9 })).error).toBe("blog has no preview 9.");
  expect((await repair("blog", {}, BOB)).error).toBe("No such app.");
});

describe("removing an app", () => {
  const post = async (route: string, body: object = {}, who = SUPER) => (await appRoute(new Request(`https://${HOST}/`, { method: "POST", body: JSON.stringify(body) }), route, who, ctx())).json() as Promise<{ done: string[]; error?: string; run?: string }>;
  const page = async (name: string, who = SUPER) => (await appRoute(new Request(`https://${HOST}/`), name, who, ctx())).json() as Promise<Record<string, any>>;

  test("is a run whose steps show in order as they finish, the same to whoever reloads, and stay once it is gone", async () => {
    const asked = await post("blog/remove", { confirm: "blog", data: true });
    expect(asked).toMatchObject({ done: ["Queued removing blog, with its database and files."], run: expect.any(String) });
    expect(await page("blog")).toMatchObject({ app: { removing: true }, runs: [{ id: asked.run, kind: "remove", state: "queued" }, { kind: "deploy" }] });
    const doing: string[] = [];
    during = async (run) => {
      if (run.kind !== "remove" || !run.doing || doing.at(-1) === run.doing.what) return;
      doing.push(run.doing.what);
      if (doing.length !== 2) return;
      apps.history.set("blog", [structuredClone(run)]);
      // Meanwhile it is only removed: asked for again it is the same run, and nothing else is started.
      expect(await post("blog/remove", { confirm: "blog" })).toMatchObject({ run: asked.run, done: ["blog is being removed already, by ann@example.com."] });
      for (const route of ["blog/deploy", "blog/repair", "blog/settings"]) expect((await post(route)).error).toBe("blog is being removed.");
      await githubEvent(ctx(), "push", { repository: { id: 7 }, ref: "refs/heads/main", after: "f".repeat(40), pusher: { name: "ann" } });
      expect(apps.queued.map((r) => r.app)).toEqual(["pages"]);
      apps.queued = [];
    };
    await settle();
    expect(doing).toEqual([
      "Deleting the Worker blog",
      "Deleting its sending keys",
      "Deleting its DNS records",
      "Deleting the file bucket blog--uploads",
      "Deleting the file bucket blog--pr-uploads",
      "Deleting the app's Neon project",
      "Deleting the file bucket blog--files",
      "Deleting the file bucket blog--previews",
    ]);
    expect(await apps.get("blog")).toBeUndefined();
    const { removed } = await page("blog");
    expect(removed).toMatchObject({ id: asked.run, state: "done" });
    expect(removed.done[0]).toBe("Deleted the Worker blog and its address.");
    expect(removed.done.at(-1)).toBe("Removed blog.");
    expect(await page("blog", BOB)).toEqual({ error: "No such app." });
  });

  test("that fails says what it was on and why on every admin page, and Try again finishes it", async () => {
    world.refuse.set("DELETE /projects/proj-blog", { status: 400, message: "the project is locked" });
    await post("blog/remove", { confirm: "blog", data: true });
    await settle();
    expect(await last("blog")).toMatchObject({ state: "failed", stopped: "Deleting the app's Neon project", error: expect.stringContaining("the project is locked") });
    const [notice] = await shown();
    expect(notice).toMatchObject({ title: "blog was not removed", run: { state: "failed" }, button: { label: "Try again", route: "apps/blog/remove", body: { confirm: "blog", data: true } } });
    // Deleting for good is never an agent's to repeat from a notice, and the check leaves the app alone.
    expect((await shown({ ...SUPER, agent: "claude" } as Viewer))[0]).not.toHaveProperty("button");
    expect((await check()).done.join(" ")).not.toContain("blog");
    expect((await post("blog/repair")).error).toContain("stopped part way");

    world.refuse.clear();
    await post(notice!.button!.route.slice("apps/".length), notice!.button!.body);
    expect((await shown())[0]).toMatchObject({ title: "blog was not removed", run: { state: "queued" } });
    await settle();
    expect(await apps.get("blog")).toBeUndefined();
    expect(await shown()).toEqual([]);
  });

  test("that failed is undone by deploying it, which makes again what was deleted", async () => {
    world.refuse.set("DELETE /projects/proj-blog", { status: 400, message: "the project is locked" });
    await post("blog/remove", { confirm: "blog", data: true });
    await settle();
    expect(world.scripts.has("blog")).toBe(false);
    await apps.patch("blog", { admins: ["bob@example.com"] });
    expect((await post("blog/deploy", {}, BOB)).error).toContain("a platform admin removes it again");
    expect((await post("blog/deploy")).error).toBeUndefined();
    await settle();
    expect(world.scripts.has("blog")).toBe(true);
    expect((await apps.get("blog"))!.removing).toBeUndefined();
    expect(await shown()).toEqual([]);
  });

  test("leaves what still holds files listed until it is gone, and says so once it is late", async () => {
    world.holding.add("blog--files");
    await post("blog/remove", { confirm: "blog", data: true });
    await settle();
    const list = async () => (await page("")).emptying;
    expect(await list()).toEqual([{ bucket: "blog--files", app: "blog", since: expect.any(String), by: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) }]);
    expect(await shown()).toEqual([]);
    await apps.setEmptying("blog--files", { bucket: "blog--files", app: "blog", since: new Date(Date.now() - 5 * 86_400_000).toISOString() });
    expect(await shown()).toMatchObject([{ title: "The file bucket blog--files is not empty yet", button: { label: "Check again", route: "check" } }]);
    world.holding.clear();
    await check();
    expect(await list()).toBeUndefined();
    expect(await shown()).toEqual([]);
  });

  describe("and adding it back", () => {
    const addBack = async () => {
      const added = await post("add", { name: "blog", source: "pages", address: "blog.acme.dev" });
      expect(added.error).toBeUndefined();
      await settle();
      return added;
    };
    const removed = async (data: boolean) => {
      await post("blog/remove", { confirm: "blog", data });
      await settle();
      expect(await apps.get("blog")).toBeUndefined();
      return (await page("blog")).removed as Run;
    };

    test("puts it on the Neon project kept for it, saying so", async () => {
      const { resources } = (await apps.get("blog"))!;
      expect((await removed(false)).done).toContain("Kept the app's database and files; adding it back with the same name finds them.");
      expect((await addBack()).done).toContain("Found the Neon project proj-blog, kept when blog was removed; blog goes back on it.");
      expect(await last("blog")).toMatchObject({ kind: "deploy", state: "done" });
      expect((await apps.get("blog"))!.resources).toEqual(resources);
      expect([...world.projects.keys()].sort()).toEqual(["proj-1", "proj-blog"]);
    });

    test("starts with a new one after its data was deleted, whatever was kept before", async () => {
      await removed(false);
      await addBack();
      await removed(true);
      expect((await addBack()).done.join(" ")).not.toContain("Neon project");
      expect(await last("blog")).toMatchObject({ state: "done", done: expect.arrayContaining([expect.stringContaining("Made the app's own Neon project")]) });
    });

    test("reports a kept project that is gone and makes none, until the app is removed and added again", async () => {
      await removed(false);
      world.projects.delete("proj-blog");
      await addBack();
      expect(await last("blog")).toMatchObject({ state: "failed", error: expect.stringContaining("blog's Neon project proj-blog, which holds its database, is gone.") });
      expect([...world.projects.keys()]).toEqual(["proj-1"]);

      const run = await removed(false);
      expect(run.warnings).toContain("The app's Neon project proj-blog is gone, so no database is kept; adding the app back starts an empty one.");
      expect(run.done).toContain("Kept the app's files; adding it back with the same name finds them.");
      await addBack();
      expect(await last("blog")).toMatchObject({ state: "done" });
      expect(world.projects.has("proj-blog")).toBe(true);
    });

    test("an app whose project is gone is removed with its data too", async () => {
      world.projects.delete("proj-blog");
      expect((await removed(true)).done).toContain("The app's Neon project proj-blog was gone already.");
    });

    test("names a Neon project by its name that the instance does not know, and neither uses it nor makes another", async () => {
      await removed(true);
      world.projects.set("proj-theirs", { name: "blog", branches: [{ id: "br-main", name: "main", default: true }] });
      await addBack();
      expect(await last("blog")).toMatchObject({ state: "failed", error: expect.stringContaining("Neon already has a project named blog (proj-theirs) that this instance does not know as blog's") });
      expect([...world.projects.keys()].sort()).toEqual(["proj-1", "proj-theirs"]);
      expect((await apps.get("blog"))!.resources).toEqual({});
    });
  });
});
