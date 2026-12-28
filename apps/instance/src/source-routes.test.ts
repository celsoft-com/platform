import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { AppContext } from "./app-routes.ts";
import type { App, Source } from "./apps.ts";
import { adoptLegacy, type LegacyApp } from "./apps.ts";
import type { Builder, Run } from "./deploy.ts";
import { deployEnv, githubEvent, newRun } from "./app-routes.ts";
import type { GitHubApp } from "./github.ts";
import { startInstanceRun } from "./instance-runs.ts";
import { driveInstance, MemoryApps } from "./memory-apps.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { notices } from "./notices.ts";
import { applyChange } from "./record.ts";
import type { Release } from "./release.ts";
import { active, advance, Pulse, runs } from "./runs.ts";
import type { InstanceRecord, Store, Viewer } from "./setup.ts";
import { sourceRoute } from "./source-routes.ts";
import { testApp } from "./test-keys.ts";
import { BUILD_WAIT_MS, CHECK_WAIT_MS, PUSH_WAIT_MS, RESTART_WAIT_MS, startUpdate, stopUpdate, updateStep, updateStopped, type Update, type UpdateProgress } from "./updates.ts";

const RECORD: InstanceRecord = { state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a", admins: ["pat@example.com"], repo: { owner: "acme", name: "platform-deployed", branch: "main" }, source: { ref: "v1", commit: "a".repeat(40) } };
const SUPER: Viewer = { email: "ann@example.com", role: "super" };
const PLATFORM: Viewer = { email: "pat@example.com", role: "platform" };
const BOB: Viewer = { email: "bob@example.com", role: "app" };
const V1 = "1".repeat(40);
const V2 = "2".repeat(40);
// Updating to the release waiting, as whoever was shown what it brings does.
const TO_V2 = { commit: V2 };
// What the merge pushes, what an earlier version of the instance was built from, and a push that builds again.
const MERGED = "c".repeat(40);
const OLD = "0".repeat(40);
const AGAIN = "f".repeat(40);

// The machine merges run on: it answers as the real one does, and records what it was handed.
class FakeGit implements Builder {
  received: Record<string, any> = {};
  destroyed = false;
  // Which version of the instance it is from.
  version = "machine-2";
  merges = 0;
  // How many merges find the machine shutting down.
  stopped = 0;
  answer: Record<string, unknown> = { commit: MERGED };
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/start") return new Response("started");
    if (pathname === "/") return Response.json({ ok: true, version: this.version });
    this.received[pathname] = JSON.parse(await request.text());
    if (this.stopped-- > 0) return Response.json({ error: "the machine is shutting down", stopped: true }, { status: 503 });
    this.merges++;
    return Response.json(this.answer);
  }
  async destroy() {
    this.destroyed = true;
  }
}

let gh: GitHubApp;
let apps: MemoryApps;
let record: InstanceRecord;
let git: FakeGit;
// Repos on GitHub by owner/name, with their id and whether private; and the repos the instance's app is on.
let repos: Map<string, { id: number; private: boolean }>;
let appOn: Set<string>;
let made: string[];
// What the instance's app may do where it is installed, and Cloudflare's checks on the instance's commits.
let granted: Record<string, string>;
let checks: Record<string, Record<string, unknown>>;
// Which commits hold which, each a "holder>held"; and the commits pushed to build again.
let holds: Set<string>;
let recommits: string[];
// The titles of the commits up to one that a comparison lists, oldest first.
let brings: Record<string, string[]>;
// The newest commit of a Source's repo, where it matters.
let heads: Record<string, string>;
let release: Release;
let clock: number;
// Each upstream's latest release and its commit.
let releases: Record<string, { tag: string; commit: string }>;
// What GitHub says as it refuses to read celsoft-com/pages, when it does.
let refuse = "";
// Whether GitHub has yet to put the app on a repo the instance just made.
let late = false;
let tokens: { repositories?: string[]; permissions: Record<string, string> }[];

beforeAll(async () => {
  gh = await testApp("acme");
});

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const ok = (result: unknown) => Response.json({ success: true, result });
  if (url.host === "api.cloudflare.com") {
    if (url.pathname.endsWith("/durable_objects/namespaces")) return ok([{ id: "ns", class: "Builder", script: "platform" }]);
    if (url.pathname.endsWith("/containers/applications")) return ok([{ id: "c", name: "platform-builder", durable_objects: { namespace_id: "ns" } }]);
  }
  if (url.host === "github.com" && url.pathname === "/login/oauth/access_token") {
    const b = JSON.parse(String(init?.body)) as { code: string };
    return Response.json(b.code === "good" ? { access_token: "gho_user" } : { error: "bad_verification_code" });
  }
  if (url.host === "api.github.com") {
    let m: RegExpExecArray | null;
    if (refuse && url.pathname.startsWith("/repos/celsoft-com/pages/")) return Response.json({ message: refuse }, { status: 403 });
    if (url.pathname === "/user") return Response.json({ login: "ann" });
    if (url.pathname === "/orgs/acme/repos" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { name: string; private: boolean };
      made.push(body.name);
      repos.set(`acme/${body.name}`, { id: 99, private: body.private });
      if (!late) appOn.add(`acme/${body.name}`);
      return Response.json({ id: 99, name: body.name, private: body.private, default_branch: "main", owner: { login: "acme", id: 2 } });
    }
    if (url.pathname === "/app") return Response.json({ owner: { type: "User" }, permissions: granted });
    if (url.pathname === "/users/acme/installation") return Response.json({ id: 5, repository_selection: "selected", account: { login: "acme", type: "User" }, permissions: granted });
    if ((m = /^\/repos\/acme\/platform-deployed\/commits\/([^/]+)\/check-runs$/.exec(url.pathname))) {
      expect(url.searchParams.get("check_name")).toBe("Workers Builds: platform");
      if (!granted.checks) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
      const check = checks[m[1]!];
      return Response.json({ check_runs: check ? [{ id: 1, name: "Workers Builds: platform", app: { slug: "cloudflare-workers-and-pages" }, details_url: "https://dash.cloudflare.com/build/1", ...check }] : [] });
    }
    if ((m = /^\/repos\/acme\/platform-deployed\/compare\/([^.]+)\.\.\.(.+)$/.exec(url.pathname))) return Response.json({ status: holds.has(`${m[2]}>${m[1]}`) ? "ahead" : "diverged" });
    if ((m = /^\/repos\/acme\/platform-deployed\/git\/commits\/([^/]+)$/.exec(url.pathname))) return Response.json({ tree: { sha: "tree" } });
    if (url.pathname === "/repos/acme/platform-deployed/git/commits") {
      recommits.push(JSON.parse(String(init?.body)).parents[0]);
      return Response.json({ sha: AGAIN });
    }
    if (url.pathname === "/repos/acme/platform-deployed/git/refs/heads/main") return Response.json({});
    if (url.pathname === "/app/installations/5/access_tokens" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { repositories?: string[]; permissions: Record<string, string> };
      tokens.push(body);
      return Response.json({ token: `ghs_${tokens.length}` });
    }
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname))) return appOn.has(m[1]!) ? Response.json({ id: 5, permissions: granted }) : Response.json({ message: "Not Found" }, { status: 404 });
    if ((m = /^\/repos\/(celsoft-com\/[^/]+)\/compare\/([^.]+)\.\.\.(.+)$/.exec(url.pathname))) {
      const commits = brings[m[3]!] ?? [];
      return Response.json({ status: holds.has(`${m[3]}>${m[2]}`) || m[2] === m[3] ? "ahead" : "diverged", total_commits: commits.length, commits: commits.map((title, i) => ({ sha: String(i).repeat(40), html_url: `https://github.com/${m![1]}/commit/${i}`, commit: { message: `${title}\n\nbody`, author: { name: "eve", date: "2026-12-27T00:00:00Z" } } })) });
    }
    if (url.pathname === "/repos/celsoft-com/platform/commits") {
      expect(url.searchParams.get("until")).toBe("2026-12-01T00:00:00Z");
      return Response.json([{ sha: V1 }]);
    }
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/releases\/tags\/([^/]+)$/.exec(url.pathname))) return releases[m[1]!]?.tag === m[2] ? Response.json({ tag_name: m[2] }) : Response.json({ message: "Not Found" }, { status: 404 });
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/releases\/latest$/.exec(url.pathname))) return releases[m[1]!] ? Response.json({ tag_name: releases[m[1]!]!.tag }) : new Response(null, { status: 404 });
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/commits\/main$/.exec(url.pathname)) && heads[m[1]!]) return new Response(heads[m[1]!]);
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/commits\/(?:tags%2F)?([^/]+)$/.exec(url.pathname))) return new Response(Object.values(releases).find((r) => r.tag === m![2])?.commit ?? V1);
    if ((m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname))) {
      const found = repos.get(`${m[1]}/${m[2]}`);
      return found ? Response.json({ id: found.id, name: m[2], private: found.private, default_branch: "main", created_at: "2026-12-01T00:00:00Z", owner: { login: m[1], id: m[1] === "acme" ? 2 : 1 } }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
  }
  throw new Error(`unexpected ${url}`);
}) as typeof fetch;

const store: Store = { get: async () => record, change: async (c) => (record = applyChange(record, c)!) };

const ctx = (): AppContext => ({
  store,
  apps,
  self: { version: "v", host: "platform.acme.workers.dev" },
  secrets: { CLOUDFLARE_API_TOKEN: "cf", GITHUB_APP: JSON.stringify(gh) },
  fetcher,
  builder: () => git,
  release: async () => release,
});

const call = async (who: Viewer, route: string, body?: unknown) => {
  const request = new Request("https://platform.acme.workers.dev/admin/api/sources", body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  const response = await sourceRoute(request, route, who, ctx());
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};

let storage: MemoryStorage;
// What becomes of a check of an app that an update queues, as the app's own runs would have it.
let checked: (run: Run) => Partial<Run>;

function endChecks() {
  for (const run of apps.queued.filter((r) => r.kind === "check")) {
    apps.queued = apps.queued.filter((r) => r !== run);
    apps.history.set(run.app, [...(apps.history.get(run.app) ?? []), { ...run, state: "done", done: ["Everything the app needs is in place; nothing had to change."], ...checked(run) }]);
  }
}

// Runs a Source's updates an alarm at a time, as its Durable Object does, for so many alarms or, by
// default, to the end; each alarm comes when the last asked for it.
async function drive(name: string, alarms = Infinity): Promise<Update> {
  await storage.put("runs", await apps.updates(name));
  for (let i = 0; i < alarms; i++) {
    if (i > 5_000) throw new Error("the update never ends");
    if (!active((await runs<Update>(storage)).findLast((u) => active(u)))) break;
    clock = Math.max(clock, storage.alarm ?? 0);
    await advance<Update, UpdateProgress>(storage, {
      pulse: new Pulse(),
      now: () => clock,
      start: startUpdate,
      stopped: async (run, progress) => updateStopped({ ctx: ctx(), record, env: deployEnv(ctx(), record, "platform.acme.workers.dev", {}), release: async () => release }, run, progress),
      step: async (run, progress, save, stopping) => {
        const env = { ...deployEnv(ctx(), record, "platform.acme.workers.dev", {}), now: () => new Date(clock), stopping };
        return updateStep({ ctx: ctx(), record, env, release: async () => release }, run, save, progress);
      },
    });
    apps.updated.set(name, await runs<Update>(storage));
    endChecks();
  }
  return (await apps.updates(name)).at(-1)!;
}

// Stops the newest update as its Durable Object does between two alarms, or, `midway`, as a step runs.
async function stop(name: string, who = SUPER, midway = false) {
  apps.stopUpdate = async (source, id, by) => {
    if (source !== name) return MemoryApps.prototype.stopUpdate.call(apps, source, id, by);
    const answer = await stopUpdate(storage, { id, by, stepping: midway, now: clock }, () => git);
    apps.updated.set(source, await runs<Update>(storage));
    return answer;
  };
  if (!midway) await storage.put("runs", await apps.updates(name));
  return call(who, `${name}/stop`, { run: (await runs<Update>(storage)).at(-1)!.id });
}

const PAGES: Source = {
  name: "pages-deployed",
  repo: { owner: "acme", ownerId: 2, name: "pages-deployed", id: 7, private: true, defaultBranch: "main" },
  upstream: { owner: "celsoft-com", name: "pages", ref: "v1", commit: V1 },
  addedBy: "ann@example.com",
  addedAt: "",
};

const app = (name: string, source = "pages-deployed"): App => ({ name, source, dir: "", address: `${name}.acme.dev`, zone: { id: "z1", name: "acme.dev" }, admins: [], build: {}, resources: {}, previews: [], addedBy: "", addedAt: "" });

beforeEach(() => {
  apps = new MemoryApps();
  record = structuredClone(RECORD);
  git = new FakeGit();
  repos = new Map([
    ["celsoft-com/pages", { id: 1, private: false }],
    ["acme/intranet", { id: 3, private: true }],
  ]);
  appOn = new Set(["acme/platform-deployed"]);
  made = [];
  refuse = "";
  late = false;
  releases = { "celsoft-com/pages": { tag: "v1", commit: V1 } };
  tokens = [];
  granted = { contents: "write", checks: "read" };
  checks = {};
  holds = new Set();
  recommits = [];
  brings = { [V2]: ["feat: old", "fix: new"], ["9".repeat(40)]: ["feat: nine"] };
  heads = {};
  release = { commit: OLD, machine: "machine-2" };
  clock = Date.now();
  storage = new MemoryStorage();
  checked = () => ({});
});

describe("adopting a Source", () => {
  test("an upstream outside the owner: GitHub lets the super admin make its repo, then the upstream is cloned into it", async () => {
    const read = await call(SUPER, "inspect", { repo: "https://github.com/celsoft-com/pages" });
    expect(read.body).toMatchObject({ clone: true, into: "acme/pages-deployed", release: "v1", repo: { owner: "celsoft-com", name: "pages" } });

    const started = await call(SUPER, "adopt", { repo: "celsoft-com/pages" });
    expect(started.body.error).toBeUndefined();
    const authorize = new URL(started.body.authorize);
    expect(authorize.searchParams.get("redirect_uri")).toBe("https://platform.acme.workers.dev/admin/github/authorized");
    expect(apps.sourceRecords.size).toBe(0);

    late = true;
    const { body } = await call(SUPER, "authorized", { code: "good", state: authorize.searchParams.get("state") });
    expect(body).toMatchObject({ done: ["Made acme/pages-deployed, private.", "Queued the clone of celsoft-com/pages into acme/pages-deployed."], run: expect.any(String) });
    expect(made).toEqual(["pages-deployed"]);

    // Its row, for whoever looks, or reloads, shows each step of the clone, which waits for GitHub itself.
    const row = async () => (await call(PLATFORM, "")).body.sources.find((s: { name: string }) => s.name === "pages-deployed");
    expect(await row()).toMatchObject({ cloning: true, last: { clone: true, state: "queued", ref: "v1" } });
    await drive("pages-deployed", 2);
    expect(await row()).toMatchObject({ last: { state: "running", doing: { what: "Waiting for GitHub to put the instance's App on acme/pages-deployed" }, done: [] } });
    appOn.add("acme/pages-deployed");
    await drive("pages-deployed", 2);
    expect(await row()).toMatchObject({ last: { state: "running", done: ["The instance's GitHub App is on acme/pages-deployed.", "The machine to clone on is running."] } });
    // Asked for meanwhile, it is the one under way.
    expect((await call(SUPER, "pages-deployed/clone", {})).body).toMatchObject({ run: body.run, done: ["pages-deployed is being cloned already, by ann@example.com."] });
    expect((await call(SUPER, "pages-deployed/remove", {})).body.error).toContain("is being cloned");
    await drive("pages-deployed");
    expect((await row()).cloning).toBeUndefined();
    expect((await row()).last).toMatchObject({ state: "done", done: [expect.anything(), expect.anything(), "Cloned celsoft-com/pages at v1 into acme/pages-deployed; add apps from it."] });

    expect(git.received["/git/clone"]).toMatchObject({ source: "celsoft-com/pages", commit: V1, target: "acme/pages-deployed", branch: "main", author: { email: "ann@example.com" } });
    const write = tokens.find((t) => t.permissions.contents === "write")!;
    expect(write.repositories).toEqual(["pages-deployed"]);
    expect(git.destroyed).toBe(true);
    expect(apps.sourceRecords.get("pages-deployed")).toMatchObject({ repo: { owner: "acme", name: "pages-deployed", id: 99 }, upstream: { owner: "celsoft-com", name: "pages", ref: "v1", commit: V1 }, addedBy: "ann@example.com" });
    expect(await notices(ctx(), record, SUPER)).toEqual([]);
  });

  const adopted = async () => {
    const state = new URL((await call(SUPER, "adopt", { repo: "celsoft-com/pages" })).body.authorize).searchParams.get("state");
    await call(SUPER, "authorized", { code: "good", state });
    return drive("pages-deployed");
  };

  test("a clone that fails names its step and stays on every page, and Clone again makes it", async () => {
    git.answer = { error: "the network went away" };
    expect(await adopted()).toMatchObject({ state: "failed", stopped: "Cloning celsoft-com/pages v1 into acme/pages-deployed", error: "Cloning stopped: the network went away." });
    expect(git.destroyed).toBe(true);
    expect(apps.sourceRecords.get("pages-deployed")!.cloning).toMatchObject({ ref: "v1", commit: V1 });
    const [notice] = await notices(ctx(), record, SUPER);
    expect(notice).toMatchObject({ title: "pages-deployed is not cloned, so no app can deploy it", run: { state: "failed" }, button: { label: "Clone again", route: "sources/pages-deployed/clone" } });
    expect((await notices(ctx(), record, PLATFORM))[0]).not.toHaveProperty("button");

    git.answer = { commit: V1 };
    expect((await call(SUPER, "pages-deployed/clone", {})).body.error).toBeUndefined();
    const [going] = await notices(ctx(), record, SUPER);
    expect(going).toMatchObject({ run: { state: "queued" } });
    expect(going).not.toHaveProperty("button");
    expect((await drive("pages-deployed")).state).toBe("done");
    expect(apps.sourceRecords.get("pages-deployed")!.cloning).toBeUndefined();
    expect((await call(SUPER, "pages-deployed/clone", {})).body.error).toBe("pages-deployed is cloned already.");
    expect(await notices(ctx(), record, SUPER)).toEqual([]);
  });

  test("a repo GitHub never puts the App on says where to add it, and one whose machine is shut down clones on another", async () => {
    late = true;
    expect(await adopted()).toMatchObject({ state: "failed", stopped: expect.stringContaining("Waiting for GitHub"), error: expect.stringMatching(/repository_ids\[\]=99, then clone it again\.$/) });
    appOn.add("acme/pages-deployed");
    git.stopped = 1;
    await call(SUPER, "pages-deployed/clone", {});
    expect(await drive("pages-deployed")).toMatchObject({ state: "done", done: expect.arrayContaining(["The machine that clones was shut down (the machine is shutting down); starting a new one."]) });
  });

  test("a repo already in the owner is adopted as it is, once the GitHub App is on it", async () => {
    expect((await call(SUPER, "inspect", { repo: "acme/intranet" })).body).toMatchObject({ clone: false, installed: false, installUrl: expect.stringContaining("repository_ids[]=3") });
    expect((await call(SUPER, "adopt", { repo: "acme/intranet" })).body.error).toContain("not on acme/intranet");
    appOn.add("acme/intranet");
    const { body } = await call(SUPER, "adopt", { repo: "acme/intranet" });
    expect(body.authorize).toBeUndefined();
    expect(apps.sourceRecords.get("intranet")).toMatchObject({ repo: { name: "intranet" } });
    expect(apps.sourceRecords.get("intranet")!.upstream).toBeUndefined();
    expect(made).toEqual([]);
  });

  test("refuses a second Source of the same upstream, the instance's own repo, and a -deployed repo no Source names", async () => {
    apps.sourceRecords.set(PAGES.name, structuredClone(PAGES));
    expect((await call(SUPER, "adopt", { repo: "celsoft-com/pages" })).body.error).toContain("pages-deployed is already a Source");
    appOn.add("acme/platform-deployed");
    repos.set("acme/platform-deployed", { id: 4, private: true });
    expect((await call(SUPER, "adopt", { repo: "acme/platform-deployed" })).body.error).toContain("this instance's own Source");
    apps.sourceRecords.clear();
    repos.set("acme/pages-deployed", { id: 50, private: true });
    expect((await call(SUPER, "adopt", { repo: "celsoft-com/pages" })).body.error).toContain("acme/pages-deployed already exists on GitHub, and no Source names it");
  });

  test("GitHub's answer works once, only for the super admin who started it", async () => {
    const state = new URL((await call(SUPER, "adopt", { repo: "celsoft-com/pages" })).body.authorize).searchParams.get("state");
    expect((await call({ ...SUPER, email: "eve@example.com" }, "authorized", { code: "good", state })).body.error).toContain("not for an Adopt you started");
    expect((await call(SUPER, "authorized", { code: "good", state })).body.error).toContain("not for an Adopt you started");
    expect(made).toEqual([]);
  });

  test("only the super admin adopts, clones again or removes; app admins never see Sources", async () => {
    apps.sourceRecords.set(PAGES.name, structuredClone(PAGES));
    expect((await call(PLATFORM, "adopt", { repo: "celsoft-com/pages" })).status).toBe(403);
    expect((await call(PLATFORM, "pages-deployed/remove", {})).status).toBe(403);
    expect((await call(PLATFORM, "pages-deployed/clone", {})).status).toBe(403);
    expect((await call(PLATFORM, "")).body).toMatchObject({ canAdopt: false });
    expect((await call(BOB, "")).status).toBe(403);
  });
});

describe("a Source's life", () => {
  beforeEach(() => {
    apps.sourceRecords.set(PAGES.name, { ...structuredClone(PAGES), available: { ref: "v2", commit: V2 } });
  });

  test("lists the instance's own Source first, then each with its apps", async () => {
    await apps.put(app("blog"));
    await apps.put(app("docs"));
    const { body } = await call(PLATFORM, "");
    expect(body.owner).toBe("acme");
    expect(body.sources).toEqual([
      { name: "platform-deployed", repo: "acme/platform-deployed", upstream: { repo: "celsoft-com/platform", ref: "v1", commit: "a".repeat(40) }, installed: true, apps: [], instance: true },
      { name: "pages-deployed", repo: "acme/pages-deployed", upstream: { repo: "celsoft-com/pages", ref: "v1", commit: V1 }, available: { ref: "v2", commit: V2 }, installed: false, apps: ["blog", "docs"] },
    ]);
  });

  test("only the super admin updates the instance's own Source, which is never removed", async () => {
    expect((await call(PLATFORM, "platform-deployed/update", {})).status).toBe(403);
    expect((await call(SUPER, "platform-deployed/remove", {})).body.error).toContain("never removed");
    expect((await call(SUPER, "platform-deployed/update", { commit: RECORD.source!.commit })).body.error).toBeUndefined();
    expect(await apps.updates("platform-deployed")).toHaveLength(1);
  });

  test("an agent, even the super admin's, never updates the instance's own code, and is sent to Sources", async () => {
    releases["celsoft-com/platform"] = { tag: "v2", commit: V2 };
    const refused = await call({ ...SUPER, agent: "claude" }, "platform-deployed/update", {});
    expect(refused.status).toBe(403);
    expect(refused.body.page).toBe("https://platform.acme.workers.dev/admin/sources");
    expect(git.received).toEqual({});
    expect(record.source).toEqual(RECORD.source);
  });

  test("Remove is refused while an app uses the Source; the repo stays on GitHub", async () => {
    await apps.put(app("blog"));
    expect((await call(SUPER, "pages-deployed/remove", {})).body.error).toContain("blog deploys pages-deployed; remove that app first");
    apps.apps.clear();
    expect((await call(SUPER, "pages-deployed/remove", {})).body.done).toEqual(["The instance no longer manages acme/pages-deployed; the repo stays on GitHub."]);
    expect(apps.sourceRecords.size).toBe(0);
  });

});

describe("looking for newer versions", () => {
  const NEW = { "celsoft-com/pages": { tag: "v3", commit: "3".repeat(40) }, "celsoft-com/platform": { tag: "v9", commit: "9".repeat(40) } };
  // As the page does on opening, and as its button does.
  const open = () => startInstanceRun(ctx(), "look", "pat@example.com", { within: 60_000 });
  const again = () => startInstanceRun(ctx(), "look", "pat@example.com");
  const page = async () => (await call(PLATFORM, "")).body;

  beforeEach(() => {
    apps.sourceRecords.set(PAGES.name, structuredClone(PAGES));
    releases = structuredClone(NEW);
  });

  test("a version pushed since the last look shows on opening the page, each step on the way too, the instance's own first", async () => {
    await open();
    expect((await page()).look).toMatchObject({ kind: "look", state: "queued" });
    const seen: string[] = [];
    await driveInstance(ctx(), "look", async () => {
      const { look } = await page();
      if (look.doing && seen.at(-1) !== look.doing.what) seen.push(look.doing.what);
    });
    expect(seen).toEqual(["Looking for a newer version of celsoft-com/platform", "Looking for a newer version of celsoft-com/pages"]);
    const { look, sources } = await page();
    expect(look).toMatchObject({ state: "done", done: ["celsoft-com/platform: v9 is the newest release.", "celsoft-com/pages: v3 is the newest release."], finishedAt: expect.any(String) });
    expect(sources.map((s: { available?: unknown }) => s.available)).toEqual([{ ref: "v9", commit: "9".repeat(40) }, { ref: "v3", commit: "3".repeat(40) }]);
  });

  test("opening it twice at once, or again soon, looks once; the button looks again", async () => {
    const [one, two] = await Promise.all([open(), open()]);
    expect([one.already, two.already]).toEqual([false, true]);
    expect(two.run.id).toBe(one.run.id);
    await driveInstance(ctx(), "look");
    expect((await open()).run.id).toBe(one.run.id);
    expect((await again()).already).toBe(false);
    expect(await apps.instanceRuns("look")).toHaveLength(2);
  });

  test("GitHub refusing shows its reason, and the other Sources are looked at all the same", async () => {
    refuse = "API rate limit exceeded";
    await open();
    const look = await driveInstance(ctx(), "look");
    expect(look).toMatchObject({ state: "failed", error: "celsoft-com/pages: GitHub refused to say whether the instance's app is installed on celsoft-com/pages (403: API rate limit exceeded).", done: ["celsoft-com/platform: v9 is the newest release."] });
    expect(look).not.toHaveProperty("stopped");
    expect(record.available).toEqual({ ref: "v9", commit: "9".repeat(40) });
    expect(record.trouble).toMatchObject({ updates: { missed: 1 } });
    refuse = "";
    await again();
    expect(await driveInstance(ctx(), "look")).toMatchObject({ state: "done" });
    expect(record.trouble).toEqual({});
  });

  test("a version merged while it looked is not shown as waiting", async () => {
    await open();
    await driveInstance(ctx(), "look", async (run) => {
      if (run.doing?.what.endsWith("celsoft-com/pages")) await apps.patchSource(PAGES.name, { upstream: { ...PAGES.upstream!, ref: "v3", commit: "3".repeat(40) } });
    });
    expect(apps.sourceRecords.get(PAGES.name)!.available).toBeUndefined();
  });

  test("a version no longer the newest stops being shown as waiting", async () => {
    apps.sourceRecords.set(PAGES.name, { ...structuredClone(PAGES), available: { ref: "v3", commit: "3".repeat(40) } });
    releases["celsoft-com/pages"] = { tag: "v1", commit: V1 };
    await open();
    expect((await driveInstance(ctx(), "look")).done.at(-1)).toBe("celsoft-com/pages: v1 is the newest release, and is here.");
    expect(apps.sourceRecords.get(PAGES.name)!.available).toBeUndefined();
  });

  test("a release older than what is here, as when it was cloned before there was one, never waits, nor does an upstream with none", async () => {
    holds.add(`${V1}>${"3".repeat(40)}`);
    delete releases["celsoft-com/platform"];
    await open();
    expect((await driveInstance(ctx(), "look")).done).toEqual(["celsoft-com/platform has made no release yet, so nothing is waiting.", "celsoft-com/pages: v3 is the newest release, and is here."]);
    expect(apps.sourceRecords.get(PAGES.name)!.available).toBeUndefined();
    expect(record.available).toBeUndefined();
  });

  test("a Source whose upstream makes no releases says so on its row until it makes one", async () => {
    const row = async () => (await page()).sources.find((r: { name: string }) => r.name === PAGES.name);
    releases = { "celsoft-com/platform": NEW["celsoft-com/platform"] };
    await again();
    await driveInstance(ctx(), "look");
    expect(await row()).toMatchObject({ unreleased: true });
    releases = structuredClone(NEW);
    await again();
    await driveInstance(ctx(), "look");
    expect(await row()).toMatchObject({ available: { ref: "v3" } });
    expect(await row()).not.toHaveProperty("unreleased");
  });

  test("an instance never updated learns the commit its repo was made from, so its first update shows what it brings", async () => {
    delete record.source;
    repos.set("acme/platform-deployed", { id: 4, private: true });
    await open();
    await driveInstance(ctx(), "look");
    expect(record.source).toEqual({ ref: "main", commit: V1 });
    expect((await call(SUPER, "platform-deployed/changes")).body.changes[0]).toMatchObject({ from: { commit: V1 }, to: { ref: "v9" }, total: 1 });
  });
});

describe("updating a Source", () => {
  beforeEach(async () => {
    apps.sourceRecords.set(PAGES.name, { ...structuredClone(PAGES), available: { ref: "v2", commit: V2 } });
    appOn.add("acme/pages-deployed");
    releases["celsoft-com/pages"] = { tag: "v2", commit: V2 };
    await apps.put(app("blog"));
  });

  const pushed = (over: Partial<Run> = {}): Run => ({ ...newRun("blog", "deploy", { kind: "prod" }, "main", "push by ann", MERGED), ...over });
  const deployed = (...list: Run[]) => apps.history.set("blog", list);
  const rows = async () => (await call(PLATFORM, "")).body.sources as { name: string; last?: Update & { deploys?: { app: string; run?: Run }[] } }[];

  test("shows each step of the merge as it happens, then each app's deploy to its end", async () => {
    const asked = await call(PLATFORM, "pages-deployed/update", TO_V2);
    expect(asked.body).toMatchObject({ done: ["Queued an update of pages-deployed."], run: expect.any(String) });
    expect(await drive("pages-deployed", 1)).toMatchObject({ state: "running", done: ["v2 (2222222) is a release of celsoft-com/pages."] });
    expect((await drive("pages-deployed", 2)).done.slice(1)).toEqual(["The machine to merge on is running.", "Merged celsoft-com/pages v2 into acme/pages-deployed and pushed it (ccccccc)."]);
    expect(git.received["/git/merge"]).toMatchObject({ source: "celsoft-com/pages", commit: V2, tag: "v2", base: V1, workflows: false, target: "acme/pages-deployed", message: "Update from celsoft-com/pages v2 (2222222)", author: { email: "pat@example.com" } });
    expect(git.destroyed).toBe(true);
    expect(apps.sourceRecords.get("pages-deployed")).toMatchObject({ upstream: { ref: "v2", commit: V2 } });
    expect(apps.sourceRecords.get("pages-deployed")!.available).toBeUndefined();

    expect((await drive("pages-deployed", 1)).doing?.what).toBe("Waiting for GitHub to tell the instance of the push");
    const run = pushed({ state: "running", done: ["The build machine has the source."] });
    deployed(run);
    expect((await drive("pages-deployed", 1)).doing?.what).toBe("Deploying blog");
    // Another admin, or a reload, reads the same, with the deploy's own steps.
    expect((await rows()).find((s) => s.name === "pages-deployed")!.last).toMatchObject({ state: "running", deploys: [{ app: "blog", run: { id: run.id, done: ["The build machine has the source."] } }] });
    expect((await call(PLATFORM, "pages-deployed")).body.runs[0].deploys[0].run.id).toBe(run.id);

    deployed({ ...run, state: "done", url: "https://blog.acme.dev" });
    const ended = await drive("pages-deployed");
    expect(ended).toMatchObject({ state: "done", commit: MERGED });
    expect(ended.done.at(-1)).toBe("blog is live at https://blog.acme.dev.");
    expect(ended).not.toHaveProperty("doing");
    expect(apps.queued).toEqual([]);
  });

  test("shows the commits it would merge, newest first, with GitHub's comparison, before anyone updates", async () => {
    const { body } = await call(PLATFORM, "pages-deployed/changes");
    expect(body.changes).toEqual([{
      source: "pages-deployed",
      upstream: "celsoft-com/pages",
      from: { ref: "v1", commit: V1 },
      to: { ref: "v2", commit: V2 },
      compare: `https://github.com/celsoft-com/pages/compare/${V1}...${V2}`,
      total: 2,
      commits: [expect.objectContaining({ title: "fix: new", by: "eve", url: "https://github.com/celsoft-com/pages/commit/1" }), expect.objectContaining({ title: "feat: old" })],
    }]);
    expect((await call(BOB, "pages-deployed/changes")).status).toBe(403);
    await apps.patchSource("pages-deployed", { available: undefined });
    expect((await call(PLATFORM, "pages-deployed/changes")).body.changes).toEqual([]);
  });

  test("an update to anything but the release waiting, or that names none, is refused and says which waits", async () => {
    expect((await call(PLATFORM, "pages-deployed/update", { commit: "3".repeat(40) })).body.error).toBe("3333333 is not the release waiting on pages-deployed, which is v2 (2222222); look at what that changes first.");
    expect((await call(PLATFORM, "pages-deployed/update", {})).body.error).toContain(`updates to it by its commit, ${V2}`);
    expect(await apps.updates("pages-deployed")).toEqual([]);
  });

  test("merges the release that was shown, even once a newer one is out", async () => {
    await call(PLATFORM, "pages-deployed/update", TO_V2);
    await apps.patchSource("pages-deployed", { available: { ref: "v3", commit: "3".repeat(40) } });
    await drive("pages-deployed", 3);
    expect(git.received["/git/merge"]).toMatchObject({ commit: V2, tag: "v2" });
  });

  test("a commit off its release tag, or that no release has, is never merged", async () => {
    await call(PLATFORM, "pages-deployed/update", TO_V2);
    releases["celsoft-com/pages"] = { tag: "v2", commit: "3".repeat(40) };
    expect(await drive("pages-deployed")).toMatchObject({ state: "failed", error: expect.stringContaining("celsoft-com/pages's release v2 is 3333333 now, not 2222222, whose changes were shown") });
    await apps.patchSource("pages-deployed", { available: { ref: "main", commit: V2 } });
    await call(PLATFORM, "pages-deployed/update", TO_V2);
    expect(await drive("pages-deployed")).toMatchObject({ state: "failed", error: expect.stringContaining("celsoft-com/pages has no release main, and only releases are merged") });
    expect(git.received).toEqual({});
  });

  describe("asked for on a version of the instance that updated to whatever was newest", () => {
    const old = (over: Partial<Update> = {}): Update => ({ id: "old", kind: "update", source: "pages-deployed", ref: "main", by: "ann@example.com", state: "queued", done: [], warnings: [], queuedAt: new Date(clock).toISOString(), ...over });
    const notice = async () => (await notices(ctx(), record, SUPER)).find((n) => n.id === "source/pages-deployed");

    test("merges the newest release, though it was queued without one, or had found a branch when it was cut off", async () => {
      apps.updated.set("pages-deployed", [old()]);
      await drive("pages-deployed", 3);
      expect(git.received["/git/merge"]).toMatchObject({ commit: V2, tag: "v2" });
      deployed(pushed({ state: "done" }));
      expect(await drive("pages-deployed")).toMatchObject({ state: "done", to: { ref: "v2", commit: V2 } });

      git.received = {};
      storage = new MemoryStorage();
      await apps.patchSource("pages-deployed", { upstream: { ...PAGES.upstream!, commit: V1 } });
      apps.updated.set("pages-deployed", [old({ state: "running" })]);
      await storage.put("progress", { run: "old", step: 2, tries: 1, carry: { said: [], found: { ref: "main", commit: "3".repeat(40) } } });
      await drive("pages-deployed", 4);
      expect(git.received["/git/merge"]).toMatchObject({ commit: V2, tag: "v2" });
    });

    test("ends done with what is here when that is later than any release, or there is none", async () => {
      holds.add(`${V1}>${V2}`);
      git.answer = { commit: MERGED, upToDate: true };
      heads["acme/pages-deployed"] = MERGED;
      await apps.put({ ...app("blog"), deployed: { ref: "main", commit: MERGED, at: "" } });
      apps.updated.set("pages-deployed", [old()]);
      expect(await drive("pages-deployed")).toMatchObject({ state: "done", to: { ref: "v1", commit: V1 } });
      expect(apps.sourceRecords.get("pages-deployed")!.upstream).toMatchObject({ ref: "v1", commit: V1 });

      storage = new MemoryStorage();
      releases = {};
      await apps.patchSource("pages-deployed", { upstream: { ...PAGES.upstream!, commit: "" } });
      apps.updated.set("pages-deployed", [old()]);
      expect(await drive("pages-deployed")).toMatchObject({ state: "done", done: ["celsoft-com/pages has made no release yet, and only releases are merged, so nothing new comes in."] });
    });

    test("one that failed there sends whoever may update it to Sources, which shows what waits, and trying it again there is no dead end", async () => {
      apps.updated.set("pages-deployed", [old({ state: "failed", error: "GitHub refused the push." })]);
      const shown = await notice();
      expect(shown).not.toHaveProperty("button");
      expect(shown!.link).toEqual({ label: "Look at v2 on Sources", url: "https://platform.acme.workers.dev/admin/sources" });
      await call(PLATFORM, "pages-deployed/update", TO_V2);
      deployed(pushed({ state: "done" }));
      expect((await drive("pages-deployed")).state).toBe("done");
      expect(await notice()).toBeUndefined();

      // Merged there already, with nothing waiting since: trying again finishes it.
      apps.updated.set("pages-deployed", [old({ state: "failed", commit: MERGED })]);
      expect((await notice())!.button).toMatchObject({ label: "Try again", route: "sources/pages-deployed/update" });
      expect((await call(PLATFORM, "pages-deployed/update", {})).body.done).toEqual(["Queued an update of pages-deployed."]);
    });
  });

  test("a merge conflict stops it on that step, naming the files, and keeps the update waiting", async () => {
    git.answer = { conflicts: ["src/worker.ts"] };
    await call(SUPER, "pages-deployed/update", TO_V2);
    const update = await drive("pages-deployed");
    expect(update).toMatchObject({ state: "failed", stopped: "Merging celsoft-com/pages v2 into acme/pages-deployed" });
    expect(update.error).toContain('in src/worker.ts; merge it there by hand, in a commit named "Update from celsoft-com/pages v2 (2222222)", then update again');
    expect(git.destroyed).toBe(true);
    expect(apps.sourceRecords.get("pages-deployed")).toMatchObject({ upstream: { ref: "v1" }, available: { ref: "v2" } });
  });

  test("a deploy that fails fails the update, naming the app; updating again deploys only what does not run it yet", async () => {
    await apps.put(app("docs"));
    await call(SUPER, "pages-deployed/update", TO_V2);
    await drive("pages-deployed", 3);
    deployed(pushed({ state: "failed", error: "The build stopped: nope." }));
    apps.history.set("docs", [{ ...pushed({ state: "done" }), app: "docs" }]);
    await apps.patch("docs", { deployed: { ref: "main", commit: MERGED, at: "" } });
    expect(await drive("pages-deployed")).toMatchObject({ state: "failed", error: expect.stringContaining("blog did not deploy") });

    git.answer = { commit: MERGED, upToDate: true };
    heads["acme/pages-deployed"] = MERGED;
    await call(SUPER, "pages-deployed/update", TO_V2);
    const again = await drive("pages-deployed", 3);
    expect(again.done.slice(-2)).toEqual(["acme/pages-deployed already has celsoft-com/pages v2.", "Queued a deploy of blog, which does not run it yet."]);
    expect(apps.queued.map((r) => [r.app, r.commit])).toEqual([["blog", MERGED]]);
  });

  test("an app whose deploy someone stopped is left as it was, and the update ends well without it", async () => {
    await call(SUPER, "pages-deployed/update", TO_V2);
    await drive("pages-deployed", 3);
    deployed(pushed({ state: "stopped", stoppedBy: "pat@example.com" }));
    clock += PUSH_WAIT_MS;
    const update = await drive("pages-deployed");
    expect(update).toMatchObject({ state: "done" });
    expect(update.done.at(-1)).toBe("blog stays as it was, since pat@example.com stopped its deploy.");
    expect(apps.queued).toEqual([]);
  });

  test("stopped while queued never runs, and stopped before the merge leaves the version waiting, with no notice", async () => {
    await call(PLATFORM, "pages-deployed/update", TO_V2);
    expect((await stop("pages-deployed", PLATFORM)).body.done).toEqual(["Stopped: it was still queued, so it never ran."]);
    await call(PLATFORM, "pages-deployed/update", TO_V2);
    await drive("pages-deployed", 1);
    git.destroyed = false;
    await stop("pages-deployed", PLATFORM);
    expect(git.destroyed).toBe(true);
    expect(await drive("pages-deployed")).toMatchObject({ state: "stopped", stoppedBy: "pat@example.com" });
    expect(git.merges).toBe(0);
    expect(apps.sourceRecords.get("pages-deployed")!.available).toMatchObject({ ref: "v2" });
    expect(await notices(ctx(), record, SUPER)).toEqual([]);
    expect((await stop("pages-deployed")).body.error).toBe("This update has ended already.");
  });

  test("stopped as it merges finishes that merge, and its push then deploys nothing", async () => {
    await call(SUPER, "pages-deployed/update", TO_V2);
    await drive("pages-deployed", 2);
    const answered = git.fetch.bind(git);
    git.fetch = async (request) => {
      if (new URL(request.url).pathname === "/git/merge") {
        git.destroyed = false;
        await stop("pages-deployed", SUPER, true);
        expect(git.destroyed).toBe(false);
      }
      return answered(request);
    };
    const update = await drive("pages-deployed");
    expect(update).toMatchObject({ state: "stopped", commit: MERGED });
    expect(update.done.slice(-2)).toEqual(["Merged celsoft-com/pages v2 into acme/pages-deployed and pushed it (ccccccc).", "What was merged into pages-deployed stays merged; no app is deployed with it by this update any more."]);
    expect(apps.sourceRecords.get("pages-deployed")!.upstream).toMatchObject({ commit: V2 });
    await githubEvent(ctx(), "push", { ref: "refs/heads/main", after: MERGED, repository: { id: 7 } });
    expect(apps.queued).toEqual([]);
    await githubEvent(ctx(), "push", { ref: "refs/heads/main", after: "9".repeat(40), repository: { id: 7 } });
    expect(apps.queued).toHaveLength(1);
  });

  test("stopped as its apps deploy stops the deploys it started, but not one changing its app, nor anyone else's", async () => {
    for (const name of ["docs", "wiki"]) await apps.put(app(name));
    await call(SUPER, "pages-deployed/update", TO_V2);
    await drive("pages-deployed", 3);
    deployed(pushed({ id: "queued" }));
    apps.history.set("docs", [{ ...pushed({ id: "changing", state: "running", changing: true }), app: "docs" }]);
    apps.history.set("wiki", [{ ...pushed({ id: "other", state: "running", commit: "9".repeat(40) }), app: "wiki" }]);
    await drive("pages-deployed", 1);
    const asked: string[] = [];
    apps.stopRun = async (_app, id, by) => (asked.push(`${id} by ${by}`), id === "changing" ? "changing" : "stopped");
    await stop("pages-deployed");
    const update = await drive("pages-deployed");
    expect(asked).toEqual(["queued by ann@example.com", "changing by ann@example.com"]);
    expect(update.done.slice(-2)).toEqual(["Stopped blog's deploy.", "docs's deploy is changing it already, so that goes on to its end."]);
    clock += PUSH_WAIT_MS;
    await drive("pages-deployed");
    expect(apps.queued).toEqual([]);
  });

  test("with every app on the newest already, an update deploys none and checks each", async () => {
    git.answer = { commit: MERGED, upToDate: true };
    heads["acme/pages-deployed"] = MERGED;
    await apps.patch("blog", { deployed: { ref: "main", commit: MERGED, at: "" } });
    await call(SUPER, "pages-deployed/update", TO_V2);
    expect(await drive("pages-deployed")).toMatchObject({ state: "done", done: ["v2 (2222222) is a release of celsoft-com/pages.", "The machine to merge on is running.", "acme/pages-deployed already has celsoft-com/pages v2, and every app on it runs it.", "blog: Everything the app needs is in place; nothing had to change.", "Every app on it has everything it needs."] });
    expect(apps.history.get("blog")!.map((r) => r.kind)).toEqual(["check"]);
    expect(apps.queued).toEqual([]);
  });

  test("a push GitHub never tells the instance of is deployed anyway", async () => {
    await call(SUPER, "pages-deployed/update", TO_V2);
    await drive("pages-deployed", 4);
    expect(apps.queued).toEqual([]);
    clock += PUSH_WAIT_MS;
    const update = await drive("pages-deployed", 1);
    expect(apps.queued).toEqual([expect.objectContaining({ app: "blog", commit: MERGED })]);
    expect(update.done.at(-1)).toContain("blog's deploy was queued here");
  });

  test("an app whose deploy failed but was deployed again since, as from a pushed fix, counts as deployed", async () => {
    await call(SUPER, "pages-deployed/update", TO_V2);
    await drive("pages-deployed", 3);
    const fix = pushed({ id: "fix", commit: "9".repeat(40), state: "running" });
    deployed(pushed({ state: "failed", error: "nope" }), fix);
    expect(await drive("pages-deployed", 1)).toMatchObject({ state: "running", deploys: [{ app: "blog", run: "fix" }] });
    deployed(pushed({ state: "failed", error: "nope" }), { ...fix, state: "done" });
    expect((await drive("pages-deployed")).state).toBe("done");
  });

  test("a merge asked for again after its machine was shut down knows its own push from what was there before", async () => {
    await call(SUPER, "pages-deployed/update", TO_V2);
    git.stopped = 1;
    await drive("pages-deployed", 4);
    git.answer = { commit: MERGED, upToDate: true };
    const update = await drive("pages-deployed", 1);
    expect(update.done.at(-1)).toBe("Merged celsoft-com/pages v2 into acme/pages-deployed and pushed it (ccccccc).");
    expect(update.deploys).toEqual([{ app: "blog" }]);
  });

  test("a Source removed takes its updates with it, and is not removed while one runs", async () => {
    await apps.delete("blog");
    await call(SUPER, "pages-deployed/update", TO_V2);
    expect((await call(SUPER, "pages-deployed/remove", {})).body.error).toContain("is being updated");
    git.answer = { conflicts: ["a"] };
    await drive("pages-deployed");
    expect((await call(SUPER, "pages-deployed/remove", {})).body.error).toBeUndefined();
    expect(await apps.updates("pages-deployed")).toEqual([]);
  });

  test("asked for twice, it updates once", async () => {
    const first = await call(SUPER, "pages-deployed/update", TO_V2);
    const second = await call(PLATFORM, "pages-deployed/update", TO_V2);
    expect(second.body).toMatchObject({ run: first.body.run, done: ["pages-deployed is being updated already, by ann@example.com."] });
    expect(await apps.updates("pages-deployed")).toHaveLength(1);
  });

  test("just after the instance is updated, it waits for the new machine and never merges on the old one", async () => {
    git.version = "machine-1";
    await call(SUPER, "pages-deployed/update", TO_V2);
    const update = await drive("pages-deployed", 5);
    expect(update).toMatchObject({ state: "running", doing: { what: "Waiting for Cloudflare to bring this version's build machine" } });
    expect(git.merges).toBe(0);
    git.version = "machine-2";
    await drive("pages-deployed", 2);
    expect(git.merges).toBe(1);
  });

  test("app admins see none of it", async () => {
    await call(SUPER, "pages-deployed/update", TO_V2);
    expect((await call(BOB, "pages-deployed")).status).toBe(403);
    expect((await call(PLATFORM, "no-such-source")).status).toBe(404);
  });
});

describe("updating the instance", () => {
  const NAME = "platform-deployed";
  beforeEach(() => {
    record.available = { ref: "v2", commit: V2 };
    releases["celsoft-com/platform"] = { tag: "v2", commit: V2 };
  });

  // The repo has the newest merged already.
  const already = () => {
    git.answer = { commit: MERGED, upToDate: true };
    heads["acme/platform-deployed"] = MERGED;
    record.source = { ref: "v2", commit: V2 };
    delete record.available;
  };

  // To the first look at Cloudflare's build.
  async function merged(body: object = TO_V2) {
    await call(SUPER, `${NAME}/update`, body);
    return drive(NAME, 4);
  }

  test("shows merged, building, deployed, now running, and its build machine, across the restart onto it", async () => {
    const waiting = await merged();
    expect(git.received["/git/merge"]).toMatchObject({ source: "celsoft-com/platform", commit: V2, base: "a".repeat(40), target: "acme/platform-deployed" });
    expect(record).toMatchObject({ source: { ref: "v2", commit: V2 } });
    expect(record.available).toBeUndefined();
    expect(waiting).toMatchObject({ commit: MERGED, doing: { what: "Waiting for Cloudflare to start its build" } });

    checks[MERGED] = { status: "queued" };
    expect((await drive(NAME, 1)).doing?.what).toBe("Waiting in Cloudflare's queue for its build");
    checks[MERGED] = { status: "in_progress", started_at: "2026-12-27T03:00:00Z" };
    expect(await drive(NAME, 1)).toMatchObject({ doing: { what: "Cloudflare is building and deploying it" }, link: { label: "Open the build", url: "https://dash.cloudflare.com/build/1" } });
    checks[MERGED] = { status: "completed", conclusion: "success", started_at: "2026-12-27T03:00:00Z", completed_at: "2026-12-27T03:01:23Z" };
    expect((await drive(NAME, 2)).doing?.what).toBe("Restarting onto the new version");

    // The new version's own code goes on with it, while Cloudflare still hands out the old machine.
    release = { commit: MERGED, machine: "machine-3" };
    expect(await drive(NAME, 3)).toMatchObject({ state: "running", doing: { what: "Waiting for Cloudflare to bring this version's build machine" } });
    git.version = "machine-3";
    const ended = await drive(NAME);
    expect(ended.state).toBe("done");
    expect(ended.done).toEqual([
      "v2 (2222222) is a release of celsoft-com/platform.",
      "The machine to merge on is running.",
      "Merged celsoft-com/platform v2 into acme/platform-deployed and pushed it (ccccccc).",
      "Cloudflare started its build.",
      "Cloudflare built and deployed it in 1m 23s.",
      "This instance runs v2 now (ccccccc).",
      "Its build machine is this version's too, so apps can deploy.",
    ]);
  });

  test("shows the other Sources waiting beside its own release, and takes along only the ones sent with it", async () => {
    apps.sourceRecords.set(PAGES.name, { ...structuredClone(PAGES), available: { ref: "v2", commit: V2 } });
    expect((await call(SUPER, `${NAME}/changes`)).body.changes.map((c: { source: string; to: { ref: string } }) => [c.source, c.to.ref])).toEqual([[NAME, "v2"], ["pages-deployed", "v2"]]);
    expect((await call(SUPER, `${NAME}/update`, { ...TO_V2, sources: { "pages-deployed": "3".repeat(40) } })).body.error).toContain("3333333 is not the release waiting on pages-deployed");
    await call(SUPER, `${NAME}/update`, { ...TO_V2, sources: { "pages-deployed": V2 } });
    expect((await apps.updates(NAME)).at(-1)).toMatchObject({ to: { ref: "v2", commit: V2 }, bring: { "pages-deployed": { ref: "v2", commit: V2 } } });
  });

  test("a redeploy without the update, as saving a secret makes, is not taken for it; one made from a later commit is", async () => {
    await merged();
    release = { commit: "d".repeat(40), machine: "machine-2" };
    expect((await drive(NAME, 1)).state).toBe("running");
    release = { commit: "e".repeat(40), machine: "machine-2" };
    holds.add(`${"e".repeat(40)}>${MERGED}`);
    expect((await drive(NAME)).done).toContain("This instance runs v2 now (eeeeeee).");
  });

  test("a failed build says so with what Cloudflare wrote, word for word, a link to it, and Try again builds the same files once", async () => {
    await merged();
    checks[MERGED] = { status: "completed", conclusion: "failure", output: { title: "Workers Builds: platform", summary: "**Build ID:** [1](x)\n**Script:** platform\nError: no space left on device", text: null } };
    const failed = await drive(NAME);
    expect(failed).toMatchObject({ state: "failed", stopped: "Cloudflare is building and deploying it", log: ["Error: no space left on device"], link: { label: "Open the build", url: "https://dash.cloudflare.com/build/1" } });
    expect(failed.error).toContain("Cloudflare's build of ccccccc failed, so this instance still runs the version before. What Cloudflare said of it is below");

    already();
    const [one, two] = await Promise.all([call(SUPER, `${NAME}/update`, {}), call(SUPER, `${NAME}/update`, {})]);
    expect([one.body.error, two.body.error]).toEqual([undefined, undefined]);
    expect(await drive(NAME, 4)).toMatchObject({ commit: AGAIN, done: expect.arrayContaining(["Pushed fffffff, the same files again, so Cloudflare builds them again."]) });
    expect(recommits).toEqual([MERGED]);

    checks[AGAIN] = { status: "completed", conclusion: "success" };
    release = { commit: AGAIN, machine: "machine-2" };
    expect((await drive(NAME)).state).toBe("done");
    expect(recommits).toEqual([MERGED]);
  });

  test("Try again still finishes the merge after a try that failed before it, and after its machine was shut down", async () => {
    await merged();
    checks[MERGED] = { status: "completed", conclusion: "failure" };
    await drive(NAME);
    already();
    git.answer = { error: "the network went away" };
    await call(SUPER, `${NAME}/update`, {});
    expect(await drive(NAME)).toMatchObject({ state: "failed", again: MERGED });

    already();
    git.stopped = 1;
    await call(SUPER, `${NAME}/update`, {});
    expect(await drive(NAME, 5)).toMatchObject({ state: "running", commit: AGAIN });
    expect(recommits).toEqual([MERGED]);
  });

  test("a failed build Cloudflare says nothing of says that plainly", async () => {
    await merged();
    checks[MERGED] = { status: "completed", conclusion: "cancelled", output: { summary: "Build ID: 1" } };
    const failed = await drive(NAME);
    expect(failed.error).toContain("was cancelled, so this instance still runs the version before. Cloudflare gives no reason to the instance");
    expect(failed.log).toBeUndefined();
  });

  test("on the newest already, from a commit that holds it, it only checks the build machine", async () => {
    already();
    holds.add(`${OLD}>${MERGED}`);
    await call(SUPER, `${NAME}/update`, {});
    const update = await drive(NAME, 4);
    expect(update).toMatchObject({ state: "running", done: expect.arrayContaining(["This instance already runs it."]) });
    git.version = "machine-1";
    expect((await drive(NAME, 1)).doing?.what).toBe("Waiting for Cloudflare to bring this version's build machine");
    git.version = "machine-2";
    expect(await drive(NAME)).toMatchObject({ state: "done" });
    expect(recommits).toEqual([]);
  });

  test("brings every app and preview along at the end, the default sender first and the rest at once, and says what each needed", async () => {
    already();
    holds.add(`${OLD}>${MERGED}`);
    record.sender = { app: "pages", domain: "pages.acme.dev" };
    await apps.put({ ...app("blog"), previews: [4] });
    await apps.put(app("pages"));
    const order: string[] = [];
    checked = (run) => {
      order.push(`${run.app} ${run.target.kind}`);
      if (run.app === "pages") expect(apps.queued).toEqual([]);
      else if (run.target.kind === "prod") expect(apps.queued).toHaveLength(1);
      return run.app === "pages" ? { done: ["Put back the file bucket pages--uploads, which was missing; its files expire after a day.", "Everything the app needs is in place now."] } : run.target.kind === "prod" ? { kind: "deploy" } : {};
    };
    await call(SUPER, `${NAME}/update`, {});
    const update = await drive(NAME);
    expect(order).toEqual(["pages prod", "blog prod", "blog preview"]);
    expect(update).toMatchObject({ state: "done", deploys: [{ app: "pages", check: true }, { app: "blog" }, { app: "blog", pr: 4 }] });
    expect(update.done.slice(-4)).toEqual([
      "pages: Put back the file bucket pages--uploads, which was missing; its files expire after a day.",
      "blog was deployed again, and has everything it needs.",
      "blog's preview 4: Everything the app needs is in place; nothing had to change.",
      "Every app has everything this version gives it.",
    ]);
    expect(record.convergedOn).toBe(OLD);
    expect((await call(SUPER, NAME)).body.runs[0].deploys.map((d: { pr?: number; run?: Run }) => [d.pr, d.run?.state])).toEqual([[undefined, "done"], [undefined, "done"], [4, "done"]]);
  });

  test("stopped while Cloudflare builds ends, saying the build goes on, and the scheduled check brings no app to that version", async () => {
    await apps.put(app("blog"));
    await merged();
    expect((await call({ ...SUPER, agent: "a" }, `${NAME}/stop`, { run: "x" })).status).toBe(403);
    expect((await stop(NAME, PLATFORM)).status).toBe(403);
    await stop(NAME);
    const update = await drive(NAME);
    expect(update).toMatchObject({ state: "stopped", commit: MERGED });
    expect(update.done.at(-1)).toBe("Cloudflare builds the instance's new version by itself, which the instance cannot stop, so this instance runs it once that is done.");
    release = { commit: MERGED, machine: "machine-2" };
    await startInstanceRun(ctx(), "check", "the instance");
    await driveInstance(ctx(), "check");
    expect(await apps.updates(NAME)).toHaveLength(1);
    expect(apps.queued).toEqual([]);
  });

  test("stopped as it brings the apps along stops the checks and the updates of Sources it started, and no one else's", async () => {
    already();
    holds.add(`${OLD}>${MERGED}`);
    for (const name of ["pages-deployed", "other-deployed"]) apps.sourceRecords.set(name, { ...structuredClone(PAGES), name, available: { ref: "v2", commit: V2 } });
    await apps.put(app("docs", "intranet"));
    await call(PLATFORM, "other-deployed/update", TO_V2);
    checked = () => ({ state: "running" });
    await call(SUPER, `${NAME}/update`, { sources: { "pages-deployed": V2 } });
    await drive(NAME, 7);
    const check = apps.history.get("docs")!.at(-1)!;
    const asked: string[] = [];
    apps.stopRun = async (_app, id) => (asked.push(id), "stopping");
    await stop(NAME);
    const update = await drive(NAME);
    expect(update.state).toBe("stopped");
    expect(asked).toEqual([check.id]);
    expect(update.done.slice(-2)).toEqual(["Stopped the update of pages-deployed.", "Stopped docs's check."]);
    expect((await apps.updates("pages-deployed")).at(-1)).toMatchObject({ state: "stopped", stoppedBy: "ann@example.com" });
    expect((await apps.updates("other-deployed")).at(-1)!.state).toBe("queued");
  });

  test("one app that can't be put right fails it by name, after the rest were brought along", async () => {
    already();
    holds.add(`${OLD}>${MERGED}`);
    for (const name of ["blog", "docs", "pages"]) await apps.put(app(name));
    checked = (run) => (run.app === "blog" ? { state: "failed", error: "no room" } : {});
    await call(SUPER, `${NAME}/update`, {});
    const update = await drive(NAME);
    expect(update).toMatchObject({ state: "failed", blamed: true, error: "This instance runs its new version, but blog is not set up as it should be; its run says why. Once that is fixed, Try again puts it right." });
    expect(apps.history.get("pages")).toHaveLength(1);
    checked = () => ({});
    await call(SUPER, `${NAME}/update`, {});
    expect((await drive(NAME)).state).toBe("done");
  });

  test("without permission to read checks it warns of nothing, links to the builds, shows the build once it is given, and follows it to the new version", async () => {
    granted = { contents: "write" };
    await merged();
    const update = await drive(NAME, 3);
    expect(update).toMatchObject({ state: "running", doing: { what: "Cloudflare builds and deploys it, unseen until the new version runs" }, link: { label: "Builds on Cloudflare" } });
    expect(update.warnings ?? []).toEqual([]);
    granted = { contents: "write", checks: "read" };
    checks[MERGED] = { status: "in_progress" };
    expect(await drive(NAME, 1)).toMatchObject({ doing: { what: "Cloudflare is building and deploying it" }, link: { label: "Open the build" } });
    release = { commit: MERGED, machine: "machine-2" };
    expect((await drive(NAME)).state).toBe("done");
  });

  test("never waits forever: a build that never shows, one deployed that never runs, and one that never ends each say so", async () => {
    await merged();
    clock += CHECK_WAIT_MS;
    expect((await drive(NAME, 1)).warnings).toEqual([expect.stringContaining("Cloudflare has put no build on ccccccc in 5 minutes")]);
    clock += BUILD_WAIT_MS;
    expect(await drive(NAME)).toMatchObject({ state: "failed", error: expect.stringContaining("The new version has not shown up 45 minutes after the merge") });

    already();
    await merged({});
    checks[AGAIN] = { status: "completed", conclusion: "success" };
    await drive(NAME, 1);
    clock += RESTART_WAIT_MS;
    expect(await drive(NAME)).toMatchObject({ state: "failed", stopped: "Restarting onto the new version", error: expect.stringContaining("this instance still runs the version before") });
  });
});

test("an app stored with its own repo becomes an app on a Source made from it, shared by apps on the same repo", () => {
  const repo = { owner: "acme", ownerId: 2, name: "pages-test", id: 9, private: true, defaultBranch: "main" };
  const legacy = (name: string): LegacyApp => ({ ...app(name), repo, source: { owner: "celsoft-com", name: "pages", ref: "v1", commit: V1 }, available: { ref: "v2", commit: V2 } });
  const moved = adoptLegacy([legacy("pages-test"), legacy("family"), app("blog") as unknown as LegacyApp], []);
  expect(moved.sources).toEqual([{ name: "pages-test", repo, upstream: { owner: "celsoft-com", name: "pages", ref: "v1", commit: V1 }, available: { ref: "v2", commit: V2 }, addedBy: "", addedAt: "" }]);
  expect(moved.apps.map((a) => [a.name, a.source])).toEqual([
    ["pages-test", "pages-test"],
    ["family", "pages-test"],
  ]);
  expect(moved.apps[0]).not.toHaveProperty("repo");
  expect(moved.apps[0]).not.toHaveProperty("available");
});
