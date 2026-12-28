// An update of the instance bringing its apps along, the scheduled check and what every admin page then
// shows, over the same fakes a deploy runs on, with each app's own runs really run.
import { beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { appRoute, appStep, deployEnv, githubEvent, newRun, type AppContext } from "./app-routes.ts";
import type { App, Source } from "./apps.ts";
import { CHECKS_MISSED } from "./checks.ts";
import { watchGitHubApp } from "./complete.ts";
import { sameTarget, stopDeploy, type Progress, type Run } from "./deploy.ts";
import { FakeBuilder, World } from "./fake-world.ts";
import { ITSELF, startInstanceRun } from "./instance-runs.ts";
import { MAILER_FRAMEWORK } from "./mailer.ts";
import { driveInstance, MemoryApps } from "./memory-apps.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { notices } from "./notices.ts";
import { applyChange } from "./record.ts";
import { active, advance, enqueue, Pulse } from "./runs.ts";
import type { InstanceRecord, Viewer } from "./setup.ts";
import { sourceRoute } from "./source-routes.ts";
import { PERMISSIONS, type GitHubApp } from "./github.ts";
import { testApp } from "./test-keys.ts";
import { queueUpdate, startUpdate, updateStep, waitsFor, type Update, type UpdateProgress, type Version } from "./updates.ts";

const SUPER: Viewer = { email: "ann@example.com", role: "super" };
const BOB: Viewer = { email: "bob@example.com", role: "app" };
const HOST = "platform.acme.workers.dev";
const NAME = "platform-deployed";

let world: World;
let apps: MemoryApps;
let record: InstanceRecord;
let version: string;
let clock: number;
let gh: GitHubApp;
// What merging a repo's upstream into it answers, by its name.
let merges: Record<string, Record<string, unknown>>;

// The framework every app installs.
let framework: string;
// What GitHub says at a path, beside what the world knows.
let onGitHub: Record<string, unknown>;

beforeAll(async () => {
  gh = await testApp("acme");
});

// A build machine that merges too; GitHub tells the instance of each push at once.
class Machine extends FakeBuilder {
  override uploads = true;
  override framework = framework;
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/git/merge") return super.fetch(request);
    const target = (JSON.parse(await request.text()) as { target: string }).target.split("/")[1]!;
    const answer = merges[target]!;
    if (target === "pages" && answer.commit) await githubEvent(ctx(), "push", { repository: { id: 7 }, ref: "refs/heads/main", after: answer.commit, pusher: { name: "platform" } });
    return Response.json(answer);
  }
}

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input)).pathname;
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  if (path.endsWith("/access/apps")) return ok([{ id: "app", aud: "aud", domain: HOST, same_site_cookie_attribute: "lax", http_only_cookie_attribute: true }]);
  if (path.endsWith("/access/policies")) return ok([{ id: "p", name: "platform super admin" }]);
  if (path.endsWith("/access/policies/p")) return ok({ id: "p", include: [{ email: { email: "ann@example.com" } }, { email: { email: "bob@example.com" } }] });
  if (path.endsWith("/durable_objects/namespaces")) return ok([{ id: "ns-builder", class: "Builder", script: "platform" }]);
  if (onGitHub[path]) return Response.json(onGitHub[path]);
  if (path === `/repos/acme/${NAME}/installation` || path === "/users/acme/installation") return Response.json({ id: 5, account: { login: "acme", type: "Organization" }, permissions: PERMISSIONS });
  if (path.endsWith("/releases/latest") || path.endsWith("/releases/tags/v1")) return Response.json({ tag_name: "v1" });
  return world.fetch(input, init);
}) as typeof fetch;

const ctx = (): AppContext => ({
  store: { get: async () => record, change: async (c) => (record = applyChange(record, c)!) },
  apps,
  self: { version: "v", host: HOST },
  secrets: { CLOUDFLARE_API_TOKEN: "cf", NEON_API_KEY: "neon", RESEND_API_KEY: "resend", GITHUB_APP: JSON.stringify(gh) },
  fetcher,
  builder: () => new Machine(),
  release: async () => ({ commit: version, machine: "new" }),
});

const env = async (app: string) => ({ ...deployEnv(ctx(), record, HOST, await apps.secrets(app)), now: () => new Date(clock) });

// What happens while a run says something, as an admin's change meanwhile.
let during: ((run: Run) => Promise<void>) | undefined;

// What happens once between two of its steps.
let each: (() => Promise<void>) | undefined;

// Whether the instance's update starts without asking, as when a run starts in the same moment.
let unasked: boolean;

// Runs whatever is queued, each app's runs and the instance's updates side by side, to the end.
const storages = new Map<string, MemoryStorage>();
const storage = (key: string) => storages.get(key) ?? storages.set(key, new MemoryStorage()).get(key)!;
async function settle(limit = 3_000) {
  for (let i = 0; i < limit; i++) {
    const queued = apps.queued.splice(0);
    for (const run of queued) await enqueue(storage(run.app), run, sameTarget(run), null, clock);
    let busy = false;
    for (const app of await apps.list()) {
      if (!((await storage(app.name).get<Run[]>("runs")) ?? []).some(active)) continue;
      busy = true;
      await advance<Run, Progress>(storage(app.name), {
        pulse: new Pulse(),
        now: () => clock,
        waits: (run) => waitsFor(ctx(), record, run),
        start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }),
        ended: async (run, { patch }) => void (await apps.patch(run.app, patch)),
        step: async (run, progress, save) => appStep(ctx(), record, HOST, run, async (r) => (await during?.(r), save(r)), progress),
      });
      apps.history.set(app.name, (await storage(app.name).get<Run[]>("runs"))!);
    }
    for (const name of [NAME, "pages"]) {
      const key = `source/${name}`;
      await storage(key).put("runs", await apps.updates(name));
      if (!(await apps.updates(name)).some(active)) continue;
      busy = true;
      await advance<Update, UpdateProgress>(storage(key), {
        pulse: new Pulse(),
        now: () => clock,
        waits: async (run) => (unasked && run.instance ? undefined : waitsFor(ctx(), record, run)),
        start: startUpdate,
        step: async (run, progress, save) => updateStep({ ctx: ctx(), record, env: await env(""), release: async () => ({ commit: version, machine: "new" }) }, run, async (r) => (await save(r), void apps.updated.set(name, (await storage(key).get<Update[]>("runs"))!)), progress),
      });
      apps.updated.set(name, (await storage(key).get<Update[]>("runs"))!);
    }
    await each?.();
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
  await queueUpdate(ctx(), NAME, "ann@example.com", undefined, { instance: true, converging: version });
  await settle();
  return (await apps.updates(NAME)).at(-1)!;
}
const repair = async (app: string, body = {}, who = SUPER) => {
  const response = await appRoute(new Request(`https://${HOST}/`, { method: "POST", body: JSON.stringify(body) }), `${app}/repair`, who, ctx());
  return (await response.json()) as { done: string[]; error?: string; run?: string };
};

const SOURCE: Source = { name: "pages", repo: { owner: "acme", ownerId: 1, name: "pages", id: 7, private: false, defaultBranch: "main" }, addedBy: "", addedAt: "" };
const newApp = (name: string): App => ({ name, source: "pages", dir: "", address: `${name}.acme.dev`, zone: { id: "z1", name: "acme.dev" }, admins: name === "pages" ? ["bob@example.com"] : [], build: {}, resources: {}, previews: [], addedBy: "", addedAt: "" });

beforeEach(async () => {
  world = new World();
  apps = new MemoryApps();
  storages.clear();
  during = each = undefined;
  unasked = false;
  merges = {};
  onGitHub = {};
  framework = MAILER_FRAMEWORK;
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

// As the version before left every app: it kept nothing of what a deploy learned, and gave no uploads bucket.
async function older() {
  for (const app of await apps.list()) {
    await apps.put({ ...app, setups: undefined } as unknown as App);
    const worker = world.scripts.get(app.name)!;
    worker.bindings = worker.bindings!.filter((b) => b.name !== "UPLOADS");
    world.buckets.delete(`${app.name}--uploads`);
  }
}

describe("an update of the instance", () => {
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

describe("an update of the instance to the one whose Mailer sends every app's email", () => {
  const keyed = ["pages", "blog"].map((app) => ({ id: `k-${app}`, name: `platform ${app}.acme.dev from pages.acme.dev` }));

  // Both apps as the version before left them: each sends with a Resend key of its own.
  beforeEach(async () => {
    for (const app of await apps.list()) {
      await apps.put({ ...app, setups: { prod: { ...app.setups!.prod!, mail: { from: "pages.acme.dev", to: [], domain: "md-pages.acme.dev", key: `k-${app.name}` } as never } } });
      const worker = world.scripts.get(app.name)!;
      worker.bindings = worker.bindings!.filter((b) => b.name !== "EMAIL");
      worker.secrets.push("EMAIL_API_KEY");
    }
    world.keys = structuredClone(keyed);
  });

  test("ends done with apps on an older framework sending with the key they have, and each moves by itself on its first deploy with the new one", async () => {
    framework = "0.61.0";
    const mail = () => structuredClone({ keys: world.keys, domains: world.mailDomains, records: world.records });
    const before = mail();
    const sends = (app: string) => {
      const { secrets, bindings } = world.scripts.get(app)!;
      expect(secrets).toEqual(["BETTER_AUTH_SECRET", "EMAIL_API_KEY"]);
      expect(bindings).toContainEqual(expect.objectContaining({ name: "EMAIL_MODE", text: "send" }));
      expect(bindings!.some((b) => b.name === "EMAIL")).toBe(false);
    };
    expect(await update()).toMatchObject({ state: "done" });
    expect(await shown()).toEqual([]);
    // Nor does the scheduled check, another update or a push find anything to do about it.
    await check();
    expect(await update()).toMatchObject({ state: "done" });
    await githubEvent(ctx(), "push", { repository: { id: 7 }, ref: "refs/heads/main", after: "d".repeat(40), pusher: { name: "ann" } });
    await settle();
    for (const app of ["pages", "blog"]) {
      expect(await last(app)).toMatchObject({ kind: "deploy", state: "done", commit: "d".repeat(40) });
      sends(app);
    }
    expect(mail()).toEqual(before);
    expect(await shown()).toEqual([]);

    framework = MAILER_FRAMEWORK;
    await apps.enqueue(newRun("pages", "deploy", { kind: "prod" }, "main", "ann@example.com"));
    await settle();
    expect(await last("pages")).toMatchObject({ state: "done" });
    expect(world.scripts.get("pages")!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
    expect(world.scripts.get("pages")!.bindings).toContainEqual(expect.objectContaining({ type: "service", name: "EMAIL" }));
    expect(world.keys).toEqual([keyed[1]]);
    sends("blog");
    expect(await shown()).toEqual([]);
  });

  test("an app's page says it still sends with its own key, and what moves it, until it has moved", async () => {
    framework = "0.61.0";
    const note = async () => ((await (await appRoute(new Request(`https://${HOST}/`), "pages", SUPER, ctx())).json()) as { email: { note?: string } }).email.note;
    // Before the update reaches the app, too.
    expect(await note()).toContain("still sends email with a Resend key of its own, and goes on doing so");
    await update();
    expect(await note()).toContain(`npm install @celsoft/platform@^${MAILER_FRAMEWORK}`);
    const upstream = { owner: "celsoft-com", name: "pages", ref: "v0", commit: "0".repeat(40) };
    await apps.putSource({ ...SOURCE, upstream });
    expect(await note()).toContain("its Source's updates from celsoft-com/pages, and none is waiting now.");
    await apps.putSource({ ...SOURCE, upstream, available: { ref: "v1", commit: "c".repeat(40) } });
    expect(await note()).toContain("an update of its Source: v1 from celsoft-com/pages is waiting.");
    framework = MAILER_FRAMEWORK;
    await apps.enqueue(newRun("pages", "deploy", { kind: "prod" }, "main", "ann@example.com"));
    await settle();
    expect(await note()).toBeUndefined();
  });

  test("an app whose key is gone from Resend is moved once its repo takes the framework, and until then is told what to take with nothing deployed", async () => {
    framework = "0.61.0";
    await update();
    world.keys = [keyed[1]!];
    await check();
    expect((await shown()).map((n) => [n.app, n.problems])).toEqual([["pages", ["Resend no longer has the key the Worker pages sends email with."]]]);
    const live = structuredClone(world.scripts.get("pages"));
    await repair("pages");
    await settle();
    expect(await last("pages")).toMatchObject({ state: "failed", error: expect.stringContaining(`npm install @celsoft/platform@^${MAILER_FRAMEWORK}`) });
    expect(world.scripts.get("pages")).toEqual(live);
    framework = MAILER_FRAMEWORK;
    await repair("pages");
    await settle();
    expect(await shown()).toEqual([expect.objectContaining({ title: "pages is right again" })]);
    expect(world.scripts.get("pages")!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
  });

  test("moves apps that already took the framework over by itself, and deletes their keys", async () => {
    expect((await update()).state).toBe("done");
    for (const app of ["pages", "blog"]) {
      expect(world.scripts.get(app)!.bindings).toContainEqual(expect.objectContaining({ type: "service", name: "EMAIL", entrypoint: "Mailer" }));
      expect(world.scripts.get(app)!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
    }
    expect(world.keys).toEqual([]);
    expect(await shown()).toEqual([]);
  });
});

test("a deploy that changed the database's password and could not give Hyperdrive the new one leaves nothing to click: the check finds it, and an update puts it right", async () => {
  // The 2 seconds between tries pass at once.
  const timer = globalThis.setTimeout;
  const quick = vi.spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void, ms?: number) => timer(done, ms === 2_000 ? 0 : ms)) as typeof setTimeout);
  onTestFinished(() => quick.mockRestore());
  const connected = () => world.hyperdrives.find((h) => h.name === "blog")!.origin.password;
  const real = world.fetch;
  world.fetch = async (input, init) => (init?.method === "PUT" && String(input).includes("/hyperdrive/") ? Response.json({ success: false, errors: [{ code: 2012, message: "could not connect" }] }, { status: 400 }) : real(input, init));
  await apps.enqueue(newRun("blog", "deploy", { kind: "prod" }, "main", "ann@example.com"));
  await settle();
  expect(await last("blog")).toMatchObject({ state: "failed", error: expect.stringContaining("Hyperdrive could not be given the new one") });
  expect(connected()).not.toBe(world.password("br-main"));

  world.fetch = real;
  await check();
  expect((await apps.get("blog"))!.checks!["prod"]!.problems).toEqual([expect.stringContaining("The Hyperdrive connection blog may not have the database's password")]);
  expect(await update()).toMatchObject({ state: "done" });
  expect(connected()).toBe(world.password("br-main"));
  await check();
  expect((await shown()).filter((n) => n.button)).toEqual([]);
  expect((await apps.get("blog"))!.unshared).toEqual([]);
});

describe("an update of the instance while its apps' Source has a newer version waiting", () => {
  const NEWER = "c".repeat(40);
  const deploys = async (app: string) => (await apps.runs(app)).slice(1).filter((r) => r.kind === "deploy");
  const V1 = { ref: "v1", commit: "b".repeat(40) };
  const instance = (bring: Record<string, Version> = { pages: V1 }) => queueUpdate(ctx(), NAME, "ann@example.com", record.source ?? V1, { instance: true, bring });
  const newest = async () => (await apps.updates(NAME)).at(-1)!;

  beforeEach(async () => {
    await older();
    await apps.putSource({ ...SOURCE, upstream: { owner: "celsoft-com", name: "pages", ref: "v0", commit: "0".repeat(40) }, available: V1 });
    // The instance runs its own newest already; a Source's merge pushes a commit.
    merges = { [NAME]: { commit: version, upToDate: true }, pages: { commit: NEWER } };
  });

  test("deploys each app once, on that version, all at the same time", async () => {
    await instance();
    await settle();
    expect(await newest()).toMatchObject({ state: "done", deploys: [{ app: "pages" }, { app: "blog" }] });
    expect((await newest()).done).toContain("pages was updated to v1.");
    const [[one, ...more], [two, ...others]] = [await deploys("pages"), await deploys("blog")] as [Run[], Run[]];
    expect([more, others]).toEqual([[], []]);
    expect([one!, two!].map((r) => [r.state, r.commit])).toEqual([["done", NEWER], ["done", NEWER]]);
    expect(one!.startedAt! < two!.finishedAt! && two!.startedAt! < one!.finishedAt!).toBe(true);
    for (const app of ["pages", "blog"]) expect(world.buckets.has(`${app}--uploads`)).toBe(true);
  });

  test("leaves a Source waiting whose changes nobody was shown, and brings its apps along on the version they run", async () => {
    await instance({});
    await settle();
    expect((await newest()).state).toBe("done");
    expect(await apps.updates("pages")).toEqual([]);
    expect((await apps.source("pages"))!.available).toEqual(V1);
  });

  test("a deploy and an update of the Source asked for meanwhile wait, say for what, and are the ones it uses", async () => {
    await instance();
    const said = new Set<string>();
    let asked: Update | undefined;
    each = async () => {
      if (!asked && active(await newest())) {
        await appRoute(new Request(`https://${HOST}/`, { method: "POST", body: "{}" }), "blog/deploy", SUPER, ctx());
        asked = (await queueUpdate(ctx(), "pages", "ann@example.com", V1)).update;
      }
      for (const run of [(await apps.runs("blog")).at(-1), (await apps.updates("pages")).at(-1)]) if (run?.state === "queued" && run.doing) said.add(run.doing.what);
    };
    await settle();
    expect([...said]).toEqual(["Waiting for the update of this instance", "Waiting for the update of pages"]);
    expect((await apps.updates("pages")).map((u) => [u.id, u.state])).toEqual([[asked!.id, "done"]]);
    expect([(await deploys("pages")).length, (await deploys("blog")).length]).toEqual([1, 1]);
    expect((await newest()).state).toBe("done");
  });

  test("a Source that can't be merged fails it by name, and its apps are brought along on the version they run", async () => {
    merges.pages = { conflicts: ["src/worker.ts"] };
    await instance();
    await settle();
    expect(await newest()).toMatchObject({ state: "failed", blamed: true, error: expect.stringContaining("pages was not updated") });
    expect((await deploys("blog")).map((r) => [r.state, r.commit])).toEqual([["done", "a".repeat(40)]]);
    expect(world.buckets.has("blog--uploads")).toBe(true);
  });

  test("a deploy goes ahead once the update it waits for fails", async () => {
    merges[NAME] = { conflicts: ["wrangler.jsonc"] };
    await instance();
    await apps.enqueue(newRun("blog", "deploy", { kind: "prod" }, "main", "ann@example.com"));
    await settle();
    expect((await newest()).state).toBe("failed");
    expect((await deploys("blog")).map((r) => r.state)).toEqual(["done"]);
  });

  describe("asked for while other work goes on", () => {
    const deploy = (app: string) => newRun(app, "deploy", { kind: "prod" }, "main", "ann@example.com");
    const preview = (app: string) => newRun(app, "deploy", { kind: "preview", pr: 4 }, "feature", "pull request 4", "b".repeat(40));
    const own = async () => (await apps.updates(NAME)).at(-1);
    const run = async (id: string) => [...(await apps.runs("pages")), ...(await apps.runs("blog"))].find((r) => r.id === id)!;
    const source = async (route: string, body?: object, who = SUPER) => (await sourceRoute(new Request(`https://${HOST}/`, body && { method: "POST", body: JSON.stringify(body) }), route, who, ctx())).json() as Promise<Record<string, any>>;
    // Everything the instance's update said it was doing before it began.
    let said: Set<string>;
    // Does `then` once `when` holds, while all of it runs.
    const once = (when: () => Promise<boolean>, then: () => Promise<unknown>) => {
      let did = false;
      each = async () => {
        const update = await own();
        if (update?.state === "queued" && update.doing) said.add(update.doing.what);
        if (did || !(await when())) return;
        did = true;
        await then();
      };
      return () => did;
    };

    beforeEach(() => void (said = new Set()));

    test("lets a Source's update under way finish first, with the deploys it has still to start and what is queued before them", async () => {
      await queueUpdate(ctx(), "pages", "ann@example.com", V1);
      const before = preview("blog");
      once(
        async () => (await apps.updates("pages"))[0]!.state === "running",
        async () => {
          expect((await apps.updates("pages"))[0]!.commit).toBeUndefined();
          await instance({});
          await apps.enqueue(before);
        },
      );
      await settle();
      const [update] = await apps.updates("pages");
      expect(update).toMatchObject({ state: "done", commit: NEWER });
      expect(await own()).toMatchObject({ state: "done" });
      expect([...said]).toContain("Waiting for the update of pages");
      for (const app of ["pages", "blog"]) {
        const [its] = (await deploys(app)).filter((r) => r.target.kind === "prod");
        expect(its).toMatchObject({ state: "done", commit: NEWER });
        expect(its!.finishedAt! <= (await own())!.startedAt!).toBe(true);
      }
      expect((await run(before.id)).state).toBe("done");
      expect(update!.finishedAt! <= (await own())!.startedAt!).toBe(true);
    });

    test("starts only once the deploy running has ended, saying so, and what is asked for meanwhile goes after it", async () => {
      const first = deploy("blog");
      const after = deploy("pages");
      const closing = newRun("pages", "cleanup", { kind: "preview", pr: 4 }, "feature", "pull request 4 closed");
      await apps.enqueue(first);
      let shows: Record<string, any> | undefined;
      const asked = once(
        async () => (await run(first.id)).state === "running",
        async () => {
          expect((await source(NAME)).queue).toMatchObject({ first: [{ id: first.id }], after: [] });
          await instance({});
          await apps.enqueue(after);
          await apps.enqueue(closing);
          await queueUpdate(ctx(), "pages", "ann@example.com", V1);
          shows = (await source(NAME)).queue;
        },
      );
      await settle();
      expect(asked()).toBe(true);
      expect(shows).toMatchObject({ first: [{ id: first.id }], after: [{ id: after.id }, { id: closing.id }, { kind: "update", source: "pages" }] });
      expect([...said]).toEqual(["Waiting for the deploy of blog"]);
      const update = (await own())!;
      expect(update.state).toBe("done");
      expect((await run(first.id)).finishedAt! <= update.startedAt!).toBe(true);
      // The push of its Source's update took the place of the deploy asked for, as it does with no other update.
      const later = [...(await apps.runs("pages")).slice(1), ...(await apps.updates("pages"))];
      expect(later.map((r) => [r.kind, r.state])).toEqual([["cleanup", "done"], ["deploy", "done"], ["update", "done"]]);
      for (const r of later) expect(r.startedAt! > update.startedAt!).toBe(true);
      expect((await source(NAME)).queue).toEqual({ first: [], after: [] });
    });

    test("merges nothing while a run goes on that started in the same moment it did", async () => {
      const first = deploy("blog");
      await apps.enqueue(first);
      const doing = new Set<string>();
      unasked = true;
      each = async () => {
        const [update, other] = [await own(), await run(first.id)];
        if (other.state === "running" && !update) await instance({});
        if (update?.state === "running" && active(other)) {
          doing.add(update.doing?.what ?? "");
          expect(update.commit).toBeUndefined();
        }
      };
      await settle();
      expect([...doing]).toContain("Waiting for the deploy of blog");
      expect((await own())!.state).toBe("done");
    });

    // A deploy that waits for good, as on a domain nobody verifies.
    const stuck = async () => {
      world.mailDomains[0]!.status = "pending";
      world.verifies = false;
      const run = deploy("blog");
      await apps.enqueue(run);
      return run.id;
    };

    test("starts once the run it waits for is stopped", async () => {
      const first = deploy("blog");
      await apps.enqueue(first);
      once(
        async () => (await run(first.id)).state === "running",
        async () => {
          await instance({});
          await stopDeploy(storage("blog"), { id: first.id, by: "ann@example.com", stepping: false, now: clock }, () => new Machine());
        },
      );
      await settle();
      expect((await run(first.id)).state).toBe("stopped");
      expect((await run(first.id)).finishedAt! <= (await own())!.startedAt!).toBe(true);
      expect((await own())!.state).toBe("done");
    });

    test("goes ahead of a run that never ends once the super admin says so, and only then", async () => {
      const first = await stuck();
      let waited = 0;
      once(
        async () => {
          if ((await run(first)).state === "running" && !(await own())) await instance({});
          return (await own())?.state === "queued" && ++waited > 30;
        },
        async () => {
          const { id } = (await own())!;
          expect((await source(`${NAME}/ahead`, { run: id }, { email: "eve@example.com", role: "platform" } as Viewer)).error).toContain("Only the super admin");
          expect((await source(`${NAME}/ahead`, { run: id }, { ...SUPER, agent: "claude" } as Viewer)).error).toContain("An agent never");
          expect((await own())!.ahead).toBeUndefined();
          expect((await source(`${NAME}/ahead`, { run: id })).error).toBeUndefined();
          each = async () => {
            if (!(await own())!.commit) return;
            world.mailDomains[0]!.status = "verified";
          };
        },
      );
      await settle();
      expect(waited).toBeGreaterThan(30);
      const update = (await own())!;
      expect(update.state).toBe("done");
      expect(update.done).toContain("It went ahead without waiting for the deploy of blog, as ann@example.com chose.");
      expect(update.startedAt! < (await run(first)).finishedAt!).toBe(true);
      expect((await source(`${NAME}/ahead`, { run: update.id })).error).toBe("This update has ended already.");
    });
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

  test("says an older GitHub App no longer needs Workflows only once no repo holds one its upstream brought, until it is taken away", async () => {
    const WORKFLOWS = "contents/.github/workflows";
    const RELEASE = { path: ".github/workflows/release.yml", sha: "1" };
    const own = { path: ".github/workflows/mine.yml", sha: "2" };
    const app = { id: 5, repository_selection: "selected", account: { login: "acme", type: "Organization" }, permissions: { ...PERMISSIONS, workflows: "write" } };
    onGitHub = { "/users/acme/installation": app, [`/repos/acme/${NAME}/${WORKFLOWS}`]: [RELEASE, own], [`/repos/celsoft-com/platform/${WORKFLOWS}`]: [RELEASE] };
    const notice = async () => (await shown()).find((n) => n.id === "github/workflows");
    await check();
    expect(await notice()).toBeUndefined();

    onGitHub[`/repos/acme/${NAME}/${WORKFLOWS}`] = [own];
    await check();
    expect(await notice()).toMatchObject({ link: { label: "App permissions", url: `https://github.com/organizations/acme/settings/apps/${gh.slug}/permissions` } });
    // A page that opens keeps it, asking only for the App, and takes it off once the permission is gone.
    await watchGitHubApp(ctx());
    expect(await notice()).toBeDefined();
    onGitHub["/users/acme/installation"] = { ...app, permissions: PERMISSIONS };
    await watchGitHubApp(ctx());
    expect(await notice()).toBeUndefined();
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
    expect(seen).toEqual(["Checking the instance's sign-in", "Checking which repos the instance's GitHub App is on", "Checking the setup of pages, 1 of 2", "Checking the setup of blog, 2 of 2"]);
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
    expect(failed).toMatchObject({ state: "failed", error: expect.stringMatching(/^Its sign-in: .*Access application is missing/), done: ["The instance's GitHub App is only on the repos it was given.", "pages has everything it needs.", "blog has everything it needs."] });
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
