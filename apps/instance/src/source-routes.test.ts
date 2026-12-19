import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { AppContext } from "./app-routes.ts";
import type { App, Source } from "./apps.ts";
import { adoptLegacy, type LegacyApp } from "./apps.ts";
import type { Builder } from "./deploy.ts";
import type { GitHubApp } from "./github.ts";
import { MemoryApps } from "./memory-apps.ts";
import { applyChange } from "./record.ts";
import type { InstanceRecord, Store, Viewer } from "./setup.ts";
import { checkUpdates, sourceRoute } from "./source-routes.ts";
import { testApp } from "./test-keys.ts";

const RECORD: InstanceRecord = { state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a", admins: ["pat@example.com"], repo: { owner: "acme", name: "platform-deployed", branch: "main" }, source: { ref: "v1", commit: "a".repeat(40) } };
const SUPER: Viewer = { email: "ann@example.com", role: "super" };
const PLATFORM: Viewer = { email: "pat@example.com", role: "platform" };
const BOB: Viewer = { email: "bob@example.com", role: "app" };
const V1 = "1".repeat(40);
const V2 = "2".repeat(40);

// The machine merges run on: it answers as the real one does, and records what it was handed.
class FakeGit implements Builder {
  received: Record<string, any> = {};
  destroyed = false;
  answer: Record<string, unknown> = { commit: "c".repeat(40) };
  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET") return Response.json({ log: [] });
    this.received[new URL(request.url).pathname] = JSON.parse(await request.text());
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
// Each upstream's latest release and its commit.
let releases: Record<string, { tag: string; commit: string }>;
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
    if (url.pathname === "/user") return Response.json({ login: "ann" });
    if (url.pathname === "/orgs/acme/repos" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { name: string; private: boolean };
      made.push(body.name);
      repos.set(`acme/${body.name}`, { id: 99, private: body.private });
      appOn.add(`acme/${body.name}`);
      return Response.json({ id: 99, name: body.name, private: body.private, default_branch: "main", owner: { login: "acme", id: 2 } });
    }
    if (url.pathname === "/users/acme/installation") return Response.json({ id: 5, repository_selection: "selected" });
    if (url.pathname === "/app/installations/5/access_tokens" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { repositories?: string[]; permissions: Record<string, string> };
      tokens.push(body);
      return Response.json({ token: `ghs_${tokens.length}` });
    }
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname))) return appOn.has(m[1]!) ? Response.json({ id: 5 }) : Response.json({ message: "Not Found" }, { status: 404 });
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/releases\/latest$/.exec(url.pathname))) return releases[m[1]!] ? Response.json({ tag_name: releases[m[1]!]!.tag }) : new Response(null, { status: 404 });
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/commits\/([^/]+)$/.exec(url.pathname))) return new Response(Object.values(releases).find((r) => r.tag === m![2])?.commit ?? V1);
    if ((m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname))) {
      const found = repos.get(`${m[1]}/${m[2]}`);
      return found ? Response.json({ id: found.id, name: m[2], private: found.private, default_branch: "main", owner: { login: m[1], id: m[1] === "acme" ? 2 : 1 } }) : Response.json({ message: "Not Found" }, { status: 404 });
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
});

const call = async (who: Viewer, route: string, body?: unknown) => {
  const request = new Request("https://platform.acme.workers.dev/admin/api/sources", body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  const response = await sourceRoute(request, route, who, ctx());
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};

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
  releases = { "celsoft-com/pages": { tag: "v1", commit: V1 } };
  tokens = [];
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

    const { body } = await call(SUPER, "authorized", { code: "good", state: authorize.searchParams.get("state") });
    expect(body.error).toBeUndefined();
    expect(made).toEqual(["pages-deployed"]);
    expect(git.received["/git/clone"]).toMatchObject({ source: "celsoft-com/pages", commit: V1, target: "acme/pages-deployed", branch: "main", author: { email: "ann@example.com" } });
    const write = tokens.find((t) => t.permissions.contents === "write")!;
    expect(write.repositories).toEqual(["pages-deployed"]);
    expect(git.destroyed).toBe(true);
    expect(apps.sourceRecords.get("pages-deployed")).toMatchObject({ repo: { owner: "acme", name: "pages-deployed", id: 99 }, upstream: { owner: "celsoft-com", name: "pages", ref: "v1", commit: V1 }, addedBy: "ann@example.com" });
    expect(apps.sourceRecords.get("pages-deployed")!.cloning).toBeUndefined();
    expect(body.done).toContain("Cloned celsoft-com/pages at v1 into acme/pages-deployed; add apps from it.");
  });

  test("a clone that fails is marked, and Clone again makes it", async () => {
    const state = new URL((await call(SUPER, "adopt", { repo: "celsoft-com/pages" })).body.authorize).searchParams.get("state");
    git.answer = { error: "the network went away" };
    expect((await call(SUPER, "authorized", { code: "good", state })).body.error).toContain("the network went away");
    expect(apps.sourceRecords.get("pages-deployed")!.cloning).toMatchObject({ ref: "v1", commit: V1 });
    expect((await call(SUPER, "")).body.sources.find((s: { name: string }) => s.name === "pages-deployed")).toMatchObject({ cloning: true });

    git.answer = { commit: V1 };
    expect((await call(SUPER, "pages-deployed/clone", {})).body.error).toBeUndefined();
    expect(apps.sourceRecords.get("pages-deployed")!.cloning).toBeUndefined();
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

  test("a platform admin's Update merges from the commit it last took, and clears the update", async () => {
    appOn.add("acme/pages-deployed");
    await apps.put(app("blog"));
    const { body } = await call(PLATFORM, "pages-deployed/update", {});
    expect(body.error).toBeUndefined();
    expect(git.received["/git/merge"]).toMatchObject({ source: "celsoft-com/pages", commit: V2, base: V1, target: "acme/pages-deployed", message: "Update from celsoft-com/pages v2" });
    expect(apps.sourceRecords.get("pages-deployed")).toMatchObject({ upstream: { ref: "v2", commit: V2 } });
    expect(apps.sourceRecords.get("pages-deployed")!.available).toBeUndefined();
    expect(body.done).toEqual(["Merged celsoft-com/pages v2 into acme/pages-deployed; its push deploys blog."]);
  });

  test("an Update stops on files both changed, and keeps the update waiting", async () => {
    appOn.add("acme/pages-deployed");
    git.answer = { conflicts: ["src/worker.ts"] };
    expect((await call(SUPER, "pages-deployed/update", {})).body.error).toContain("in src/worker.ts; merge it there by hand");
    expect(apps.sourceRecords.get("pages-deployed")).toMatchObject({ upstream: { ref: "v1" }, available: { ref: "v2" } });
  });

  test("only the super admin updates the instance's own Source, which is never removed", async () => {
    expect((await call(PLATFORM, "platform-deployed/update", {})).status).toBe(403);
    expect((await call(SUPER, "platform-deployed/remove", {})).body.error).toContain("never removed");
    releases["celsoft-com/platform"] = { tag: "v2", commit: V2 };
    expect((await call(SUPER, "platform-deployed/update", {})).body.error).toBeUndefined();
    expect(git.received["/git/merge"]).toMatchObject({ source: "celsoft-com/platform", commit: V2, base: "a".repeat(40), target: "acme/platform-deployed" });
    expect(record.source).toEqual({ ref: "v2", commit: V2 });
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

  test("the scheduled check notes each upstream's newer version, the instance's own included", async () => {
    apps.sourceRecords.set(PAGES.name, structuredClone(PAGES));
    releases = { "celsoft-com/pages": { tag: "v3", commit: "3".repeat(40) }, "celsoft-com/platform": { tag: "v9", commit: "9".repeat(40) } };
    await checkUpdates(ctx());
    expect(apps.sourceRecords.get("pages-deployed")!.available).toEqual({ ref: "v3", commit: "3".repeat(40) });
    expect(record.available).toEqual({ ref: "v9", commit: "9".repeat(40) });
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
