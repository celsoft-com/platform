import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { appRoute, githubEvent, nominate, type AppContext } from "./app-routes.ts";
import type { App } from "./apps.ts";
import type { GitHubApp } from "./github.ts";
import { MemoryApps } from "./memory-apps.ts";
import type { InstanceRecord, Store, Viewer } from "./setup.ts";
import { testApp } from "./test-keys.ts";

const RECORD: InstanceRecord = { state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a", admins: ["pat@example.com"] };
const CONFIG = JSON.stringify({ name: "pages", worker: "src/worker.ts", compatibilityDate: "2026-10-01", secrets: ["STRIPE_KEY"] });
// A secret whose characters can only appear in a reply if it leaked.
const SECRET = "Zq9wX3rV6uK1oP4aS7dJ";

const SUPER: Viewer = { email: "ann@example.com", role: "super" };
const PLATFORM: Viewer = { email: "pat@example.com", role: "platform" };
const BOB: Viewer = { email: "bob@example.com", role: "app" };

let apps: MemoryApps;
let policy: string[];
let scripts: string[];
// Hyperdrive connections and R2 buckets in the account, by name.
let hyperdrives: string[];
let buckets: string[];
// Workers custom domains in the account, as hostname and the Worker it serves.
let domains: { hostname: string; service: string }[];
let gh: GitHubApp;
// Repos on GitHub by owner/name, and who the user token belongs to.
let repos: Map<string, { id: number; private: boolean }>;
let made: { path: string; body: Record<string, unknown> }[];
// Private repos in acme the instance's app is not on: it reads them as missing, but GitHub refuses their names.
let unseen: Set<string>;
// Repos the instance's app is on; GitHub puts it on a repo the app makes, unless told not to.
let appOn: Set<string>;
let githubSkipsApp: boolean;
// Whether the instance's app is installed on its owner, acme, at all.
let ownerInstalled: boolean;
let readTokens: Record<string, string>[];
const SOURCE_COMMIT = "e".repeat(40);

beforeAll(async () => {
  gh = await testApp("acme");
});

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const ok = (result: unknown) => Response.json({ success: true, result });
  if (url.host === "api.cloudflare.com") {
    if (url.pathname.endsWith("/workers/scripts")) return ok(scripts.map((id) => ({ id })));
    if (url.pathname.endsWith("/hyperdrive/configs")) return ok(hyperdrives.map((name, i) => ({ id: `h${i}`, name, origin: {} })));
    const bucket = /\/r2\/buckets\/([^/]+)$/.exec(url.pathname)?.[1];
    if (bucket) return buckets.includes(bucket) ? ok({ name: bucket }) : Response.json({ success: false, errors: [{ code: 10006, message: "The specified bucket does not exist." }] }, { status: 404 });
    if (url.pathname.endsWith("/workers/domains")) return ok(domains.filter((d) => d.hostname === url.searchParams.get("hostname")).map((d, i) => ({ id: `d${i}`, zone_id: "z1", ...d })));
    if (url.pathname.startsWith("/client/v4/zones")) return ok([{ id: "z1", name: "acme.dev" }]);
    if (url.pathname.endsWith("/access/policies") || url.pathname.includes("/access/policies?")) return ok([{ id: "p1", name: "platform super admin" }]);
    if (url.pathname.endsWith("/access/policies/p1")) {
      if (init?.method === "PUT") policy = (JSON.parse(String(init.body)) as { include: { email: { email: string } }[] }).include.map((i) => i.email.email);
      return ok({ id: "p1", name: "platform super admin", include: policy.map((email) => ({ email: { email } })) });
    }
  }
  if (url.host === "github.com" && url.pathname === "/login/oauth/access_token") {
    const b = JSON.parse(String(init?.body)) as { code: string; client_secret: string };
    return Response.json(b.code === "good" && b.client_secret === "client-secret" ? { access_token: "gho_user" } : { error: "bad_verification_code", error_description: "The code passed is incorrect or expired." });
  }
  if (url.host === "api.github.com") {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    let m: RegExpExecArray | null;
    if (url.pathname === "/user") return Response.json({ login: "ann" });
    if (url.pathname === "/orgs/acme/repos" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { name: string; private: boolean };
      if (unseen.has(`acme/${body.name}`)) return Response.json({ message: "Repository creation failed.", errors: [{ resource: "Repository", code: "custom", field: "name", message: "name already exists on this account" }] }, { status: 422 });
      made.push({ path: url.pathname, body, ...(auth === "token gho_user" ? {} : { wrongAuth: auth }) });
      repos.set(`acme/${body.name}`, { id: 99, private: body.private });
      if (!githubSkipsApp) appOn.add(`acme/${body.name}`);
      return Response.json({ id: 99, name: body.name, private: body.private, default_branch: "main", owner: { login: "acme", id: 2 } });
    }
    if (url.pathname === "/users/acme/installation") return ownerInstalled ? Response.json({ id: 5, repository_selection: "selected" }) : Response.json({ message: "Not Found" }, { status: 404 });
    // A token from the instance's own installation, for reading public sources it is not on.
    if (url.pathname === "/app/installations/5/access_tokens" && init?.method === "POST") {
      readTokens.push((JSON.parse(String(init.body)) as { permissions: Record<string, string> }).permissions);
      return Response.json({ token: "ghs_owner_read" });
    }
    if (url.pathname.startsWith("/repos/celsoft-com/") && !url.pathname.endsWith("/installation") && auth !== "token ghs_owner_read") throw new Error(`read ${url.pathname} without the owner's token`);
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname)) && appOn.has(m[1]!)) return Response.json({ id: 5 });
    if ((m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname))) {
      const found = repos.get(`${m[1]}/${m[2]}`);
      return found ? Response.json({ id: found.id, name: m[2], private: found.private, default_branch: "main", owner: { login: m[1], id: m[1] === "acme" ? 2 : 1 } }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (url.pathname.endsWith("/contents/platform.jsonc")) return new Response(CONFIG);
    if (url.pathname.endsWith("/releases/latest") || url.pathname.endsWith("/installation")) return new Response(null, { status: 404 });
    if (url.pathname.endsWith("/commits/main")) return new Response(SOURCE_COMMIT);
  }
  throw new Error(`unexpected ${url}`);
}) as typeof fetch;

let record: InstanceRecord;
const store: Store = { get: async () => record, put: async (r) => void (record = r) };

const ctx = (): AppContext => ({
  store,
  apps,
  self: { version: "v", host: "platform.acme.workers.dev" },
  secrets: { CLOUDFLARE_API_TOKEN: "cf", GITHUB_APP: JSON.stringify(gh) },
  fetcher,
});

const call = async (who: Viewer, route: string, body?: unknown) => {
  const request = new Request("https://platform.acme.workers.dev/admin/api/apps", body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  const response = await appRoute(request, route, who, ctx());
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as Record<string, any>, text };
};

const app = (name: string, over: Partial<App> = {}): App => ({
  name,
  repo: { owner: "celsoft-com", ownerId: 1, name: "pages", id: 7, private: false, defaultBranch: "main" },
  dir: "",
  address: `${name}.acme.dev`,
  zone: { id: "z1", name: "acme.dev" },
  admins: [],
  build: {},
  resources: {},
  previews: [],
  addedBy: "ann@example.com",
  addedAt: "",
  ...over,
});

beforeEach(() => {
  apps = new MemoryApps();
  record = structuredClone(RECORD);
  policy = ["ann@example.com", "pat@example.com"];
  scripts = ["platform"];
  hyperdrives = [];
  buckets = [];
  domains = [];
  readTokens = [];
  repos = new Map([["celsoft-com/pages", { id: 7, private: false }]]);
  made = [];
  unseen = new Set();
  appOn = new Set();
  githubSkipsApp = false;
  ownerInstalled = true;
});

describe("adding an app", () => {
  const add = { repo: "https://github.com/celsoft-com/pages", name: "pages", address: "pages.acme.dev", admins: "bob@example.com" };

  test("from a repo outside the instance's owner: GitHub lets the admin make its clone, then its first run clones and deploys", async () => {
    const started = await call(PLATFORM, "add", add);
    expect(started.body.error).toBeUndefined();
    const authorize = new URL(started.body.authorize);
    expect(authorize.origin + authorize.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(authorize.searchParams.get("redirect_uri")).toBe("https://platform.acme.workers.dev/admin/github/authorized");
    expect(apps.apps.size).toBe(0);

    const { body } = await call(PLATFORM, "authorized", { code: "good", state: authorize.searchParams.get("state") });
    expect(body.error).toBeUndefined();
    expect(made).toEqual([{ path: "/orgs/acme/repos", body: expect.objectContaining({ name: "pages-deployed", private: true }) }]);
    expect(apps.apps.get("pages")).toMatchObject({ repo: { owner: "acme", name: "pages-deployed", id: 99 }, address: "pages.acme.dev", admins: ["bob@example.com"], addedBy: "pat@example.com" });
    expect(policy).toEqual(["ann@example.com", "pat@example.com", "bob@example.com"]);
    expect(apps.queued).toEqual([expect.objectContaining({ app: "pages", kind: "deploy", merge: { source: { owner: "celsoft-com", name: "pages" }, ref: "main", commit: SOURCE_COMMIT, clone: true, author: "pat@example.com" } })]);
  });

  test("a second app from the same source deploys the one clone, with no second repo and no GitHub sign-in", async () => {
    const state = new URL((await call(PLATFORM, "add", add)).body.authorize).searchParams.get("state");
    await call(PLATFORM, "authorized", { code: "good", state });

    // While the clone is still being made, the second app waits for its push.
    const second = await call(PLATFORM, "add", { ...add, name: "family", address: "family.acme.dev", admins: "" });
    expect(second.body.error).toBeUndefined();
    expect(second.body.authorize).toBeUndefined();
    expect(made).toHaveLength(1);
    expect(apps.apps.get("family")).toMatchObject({ repo: { owner: "acme", name: "pages-deployed", id: 99 } });
    expect(apps.queued.map((r) => r.app)).toEqual(["pages"]);

    // Once it is made, a third app deploys it at once.
    const first = apps.apps.get("pages")!;
    apps.apps.set("pages", { ...first, cloning: undefined, source: { owner: "celsoft-com", name: "pages", ref: "main", commit: SOURCE_COMMIT } });
    const third = await call(PLATFORM, "add", { ...add, name: "third", address: "third.acme.dev", admins: "" });
    expect(third.body.done).toContain("Deploys acme/pages-deployed, the clone of celsoft-com/pages that pages also deploys.");
    expect(apps.apps.get("third")).toMatchObject({ repo: { name: "pages-deployed" }, source: { owner: "celsoft-com", name: "pages" } });
    expect(apps.queued.map((r) => r.app)).toEqual(["pages", "third"]);
    expect(made).toHaveLength(1);
  });

  test("refuses before making any repo while the instance's app is installed nowhere in its owner", async () => {
    ownerInstalled = false;
    // A private source the app is on, so reading it needs no installation on acme.
    repos.set("celsoft-com/pages", { id: 7, private: true });
    appOn.add("celsoft-com/pages");
    const { body } = await call(PLATFORM, "add", add);
    expect(body.error).toContain("not installed on acme");
    expect(body.authorize).toBeUndefined();
    expect(made).toEqual([]);
  });

  test("refuses, with its name, a private repo of the same name the instance's app cannot see, and makes nothing", async () => {
    unseen.add("acme/pages-deployed");
    const started = await call(PLATFORM, "add", add);
    expect(started.body.error).toBeUndefined();
    const state = new URL(started.body.authorize).searchParams.get("state");
    const { body } = await call(PLATFORM, "authorized", { code: "good", state });
    expect(body.error).toContain("acme/pages-deployed already exists on GitHub");
    expect(made).toEqual([]);
    expect(apps.apps.size).toBe(0);
    expect(apps.queued).toEqual([]);
  });

  test("GitHub's answer works once, only for the admin who started it", async () => {
    const state = new URL((await call(PLATFORM, "add", add)).body.authorize).searchParams.get("state");
    expect((await call(SUPER, "authorized", { code: "good", state })).body.error).toContain("not for an Add app you started");
    expect((await call(PLATFORM, "authorized", { code: "good", state })).body.error).toContain("not for an Add app you started");
    expect(made).toEqual([]);
  });

  test("shows what the app needs and that it will be cloned into the instance's owner", async () => {
    const { body } = await call(PLATFORM, "inspect", { repo: "celsoft-com/pages" });
    expect(body).toMatchObject({ name: "pages", clone: true, owner: "acme", zones: ["acme.dev"], needs: ["A Worker", "Secret STRIPE_KEY"] });
    expect(body.warnings).toEqual([expect.stringContaining("sets name")]);
    // A public source the instance is not on is read as its own installation, never anonymously.
    expect(readTokens).toContainEqual({ metadata: "read" });
  });

  test("refuses an address outside the account's domains, one another app overlaps, a Worker, Hyperdrive or bucket name already taken, and a repo name already taken", async () => {
    expect((await call(PLATFORM, "add", { ...add, address: "pages.elsewhere.com" })).body.error).toContain("not in any of this account's domains");
    await apps.put(app("blog", { address: "acme.dev" }));
    expect((await call(PLATFORM, "add", add)).body.error).toContain("overlaps blog");
    apps = new MemoryApps();
    scripts.push("pages");
    expect((await call(PLATFORM, "add", add)).body.error).toContain("already has a Worker named pages");
    scripts.pop();
    hyperdrives.push("pages");
    buckets.push("pages--previews");
    expect((await call(PLATFORM, "add", add)).body.error).toContain("already has a Hyperdrive connection named pages and a file bucket named pages--previews that this instance did not make");
    await apps.own("hyperdrive:pages", true);
    await apps.own("bucket:pages--previews", true);
    expect((await call(PLATFORM, "add", add)).body.error ?? "").not.toContain("did not make");
    repos.set("acme/pages-deployed", { id: 50, private: true });
    expect((await call(PLATFORM, "add", add)).body.error).toContain("acme/pages-deployed already exists");
  });

  test("an app admin cannot add apps", async () => {
    expect((await call(BOB, "add", add)).status).toBe(403);
  });
});

describe("updating and moving", () => {
  test("Update queues merging the source's newer version into the app's repo, then a deploy", async () => {
    await apps.put(app("pages", { admins: ["bob@example.com"], source: { owner: "celsoft-com", name: "pages", ref: "v1", commit: "1".repeat(40) }, available: { ref: "v2", commit: "2".repeat(40) } }));
    expect((await call(BOB, "pages/update", {})).body.error).toBeUndefined();
    expect(apps.queued).toEqual([expect.objectContaining({ kind: "deploy", merge: { source: { owner: "celsoft-com", name: "pages" }, ref: "v2", commit: "2".repeat(40), clone: false, author: "bob@example.com" } })]);
  });

  test("a platform admin moves an app to a new address; its next deploy retires the old one; an app admin cannot", async () => {
    await apps.put(app("pages", { admins: ["bob@example.com"] }));
    expect((await call(BOB, "pages/settings", { address: "new.acme.dev" })).body.error).toContain("Only platform admins");
    expect((await call(PLATFORM, "pages/settings", { address: "new.acme.dev" })).body.error).toBeUndefined();
    expect(apps.apps.get("pages")).toMatchObject({ address: "new.acme.dev", moved: [{ address: "pages.acme.dev", zone: { id: "z1" } }] });
    expect(apps.queued).toEqual([expect.objectContaining({ kind: "deploy", target: { kind: "prod" } })]);
  });

  test("moving to an address a Worker outside the instance serves asks first, then records the takeover; adding there is refused", async () => {
    domains.push({ hostname: "sean.acme.dev", service: "pages-sean" });
    expect((await call(PLATFORM, "add", { repo: "celsoft-com/pages", name: "sean", address: "sean.acme.dev" })).body.error).toContain("served now by the Worker pages-sean");
    await apps.put(app("pages"));
    const asked = await call(PLATFORM, "pages/settings", { address: "sean.acme.dev" });
    expect(asked.body).toMatchObject({ takeOver: "pages-sean", error: expect.stringContaining("takes the address over") });
    expect(apps.apps.get("pages")).toMatchObject({ address: "pages.acme.dev" });
    expect(apps.queued).toEqual([]);
    expect((await call(PLATFORM, "pages/settings", { address: "sean.acme.dev", takeOver: "pages-sean" })).body.error).toBeUndefined();
    expect(apps.apps.get("pages")).toMatchObject({ address: "sean.acme.dev", takeOver: "pages-sean" });
  });

  test("Deploy makes a clone that failed again, before deploying", async () => {
    await apps.put(app("pages", { cloning: { source: { owner: "celsoft-com", name: "pages" }, ref: "v1", commit: "1".repeat(40), author: "ann@example.com" } }));
    expect((await call(PLATFORM, "pages/deploy", {})).body.error).toBeUndefined();
    expect(apps.queued).toEqual([expect.objectContaining({ merge: expect.objectContaining({ clone: true, ref: "v1", commit: "1".repeat(40) }) })]);
  });

  test("never offers to take an address from the instance itself or another app, nor one another app is leaving", async () => {
    await apps.put(app("pages"));
    await apps.put(app("blog", { address: "blog.acme.dev", moved: [{ address: "old.acme.dev", zone: { id: "z1", name: "acme.dev" } }] }));
    domains.push({ hostname: "admin.acme.dev", service: "platform" }, { hostname: "x.acme.dev", service: "blog--pr-3" });
    expect((await call(PLATFORM, "pages/settings", { address: "admin.acme.dev", takeOver: "platform" })).body.error).toContain("this instance itself");
    expect((await call(PLATFORM, "pages/settings", { address: "x.acme.dev", takeOver: "blog--pr-3" })).body.error).toContain("the app blog");
    expect((await call(PLATFORM, "pages/settings", { address: "old.acme.dev" })).body.error).toContain("which blog is moving away from");
    expect(apps.apps.get("pages")).toMatchObject({ address: "pages.acme.dev" });
  });
});

describe("the default sender", () => {
  test("one sending from its own address becomes the default sender at once", async () => {
    await apps.put(app("pages", { sending: "pages.acme.dev" }));
    await apps.put(app("blog", { sending: "blog.acme.dev", ownDomain: true }));
    record.sender = { app: "pages", domain: "pages.acme.dev" };
    const done: string[] = [];
    await nominate(ctx(), SUPER, "blog", done);
    expect(record.sender).toEqual({ app: "blog", domain: "blog.acme.dev" });
    expect(apps.queued).toEqual([]);
    expect(done).toEqual(["blog is the default sender; other apps send from blog.acme.dev, each from its next deploy."]);
  });

  test("one sending from the default's domain deploys to make its own, and apps keep the old one meanwhile", async () => {
    await apps.put(app("pages", { sending: "pages.acme.dev" }));
    await apps.put(app("blog", { sending: "pages.acme.dev" }));
    record.sender = { app: "pages", domain: "pages.acme.dev" };
    await nominate(ctx(), SUPER, "blog", []);
    expect(record.sender).toEqual({ app: "blog", domain: "pages.acme.dev" });
    expect(apps.queued).toEqual([expect.objectContaining({ app: "blog", kind: "deploy", target: { kind: "prod" } })]);
  });

  test("an app that has not deployed with email cannot be chosen", async () => {
    await apps.put(app("blog"));
    await expect(nominate(ctx(), SUPER, "blog", [])).rejects.toThrow("blog has not deployed with email");
  });

  test("removing the default sender is refused while another app sends email", async () => {
    await apps.put(app("pages", { sending: "pages.acme.dev" }));
    await apps.put(app("blog", { sending: "pages.acme.dev" }));
    record.sender = { app: "pages", domain: "pages.acme.dev" };
    expect((await call(PLATFORM, "pages/remove", { confirm: "pages" })).body.error).toContain("pages is the default sender, and blog sends email too");
    expect(apps.apps.has("pages")).toBe(true);
  });

  test("a platform admin sets an app to send from its own address, which queues a deploy; an app admin cannot", async () => {
    await apps.put(app("blog", { admins: ["bob@example.com"], deployed: { ref: "main", commit: "c", at: "" } }));
    expect((await call(BOB, "blog/settings", { ownDomain: true })).body.error).toContain("Only platform admins");
    expect((await call(PLATFORM, "blog/settings", { ownDomain: true })).body.done).toContain("Queued a deploy that sends blog's email from its own address.");
    expect(apps.apps.get("blog")).toMatchObject({ ownDomain: true });
    expect((await call(PLATFORM, "blog")).body.email).toEqual({ own: true, sender: false });
  });
});

describe("scope", () => {
  test("an app admin sees and deploys only their own apps, and cannot remove them or change their admins", async () => {
    await apps.put(app("pages", { admins: ["bob@example.com"] }));
    await apps.put(app("blog"));
    expect((await call(BOB, "")).body.apps.map((a: { name: string }) => a.name)).toEqual(["pages"]);
    expect((await call(BOB, "blog")).status).toBe(404);
    expect((await call(BOB, "pages/deploy", {})).body.error).toBeUndefined();
    expect((await call(BOB, "pages/remove", { confirm: "pages" })).body.error).toContain("Only platform admins");
    expect((await call(BOB, "pages/settings", { admins: "bob@example.com,eve@example.com" })).body.error).toContain("Only platform admins");
  });

  test("the super and platform admins see every app", async () => {
    await apps.put(app("pages"));
    await apps.put(app("blog"));
    expect((await call(SUPER, "")).body.apps).toHaveLength(2);
    expect((await call(PLATFORM, "")).body.apps).toHaveLength(2);
  });
});

describe("app secrets", () => {
  test("are write-only: the page says only whether each is set", async () => {
    await apps.put(app("pages", { admins: ["bob@example.com"] }));
    expect((await call(BOB, "pages/secret", { key: "STRIPE_KEY", value: SECRET })).body.error).toBeUndefined();
    const page = await call(BOB, "pages");
    expect(page.body.secrets).toEqual([{ name: "STRIPE_KEY", set: true }]);
    for (let i = 0; i + 6 <= SECRET.length; i++) expect(page.text).not.toContain(SECRET.slice(i, i + 6));
    expect(await apps.secrets("pages")).toEqual({ STRIPE_KEY: SECRET });
  });
});

describe("GitHub events", () => {
  const push = { ref: "refs/heads/main", after: "c".repeat(40), repository: { id: 7 }, pusher: { name: "bob" } };

  test("a push to the default branch deploys, and a push to another branch does not", async () => {
    await apps.put(app("pages"));
    await githubEvent(ctx(), "push", push);
    await githubEvent(ctx(), "push", { ...push, ref: "refs/heads/feature" });
    expect(apps.queued).toEqual([expect.objectContaining({ app: "pages", commit: "c".repeat(40), by: "push by bob" })]);
  });

  test("the push an Update or a first clone makes is not deployed twice", async () => {
    await apps.put(app("pages"));
    apps.history.set("pages", [{ id: "r0", app: "pages", kind: "deploy", target: { kind: "prod" }, ref: "main", by: "x", state: "running", done: [], warnings: [], queuedAt: "", merge: { source: { owner: "celsoft-com", name: "pages" }, ref: "v2", commit: "2".repeat(40), clone: false, author: "x" } }]);
    await githubEvent(ctx(), "push", push);
    expect(apps.queued).toEqual([]);
  });

  test("a pull request from the same repo gets a preview; one from a fork does not; closing it cleans up", async () => {
    await apps.put(app("pages", { previews: [3] }));
    const pr = (n: number, action: string, headRepo: number) => ({ action, number: n, repository: { id: 7 }, pull_request: { head: { ref: "feature", sha: "d".repeat(40), repo: { id: headRepo } } } });
    await githubEvent(ctx(), "pull_request", pr(3, "synchronize", 7));
    await githubEvent(ctx(), "pull_request", pr(5, "opened", 99));
    await githubEvent(ctx(), "pull_request", pr(3, "closed", 7));
    expect(apps.queued.map((r) => [r.kind, r.target])).toEqual([
      ["deploy", { kind: "preview", pr: 3 }],
      ["cleanup", { kind: "preview", pr: 3 }],
    ]);
  });
});
