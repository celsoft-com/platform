import { keyRuns } from "./setup-routes.ts";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { appDomains, appRoute, githubEvent, nominate, type AppContext } from "./app-routes.ts";
import type { App, Source } from "./apps.ts";
import { PERMISSIONS, type GitHubApp } from "./github.ts";
import { MemoryApps } from "./memory-apps.ts";
import { applyChange } from "./record.ts";
import type { InstanceRecord, Store, Viewer } from "./setup.ts";
import { testApp } from "./test-keys.ts";

const RECORD: InstanceRecord = { state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a", admins: ["pat@example.com"] };
const CONFIG = JSON.stringify({ name: "pages", worker: "src/worker.ts", compatibilityDate: "2026-10-01", secrets: ["STRIPE_KEY"] });
const SIGN_IN = JSON.stringify({ ...JSON.parse(CONFIG), database: true, email: true, auth: true });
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
// Resend's sending domains, and the platform.jsonc the Source holds.
let mailDomains: { id: string; name: string; status: string }[];
let configText: string;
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
  if (url.host === "api.resend.com" && url.pathname === "/domains") return Response.json({ data: mailDomains });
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
    if (url.pathname === "/users/acme/installation") return ownerInstalled ? Response.json({ id: 5, repository_selection: "selected", account: { login: "acme", type: "Organization" }, permissions: PERMISSIONS }) : Response.json({ message: "Not Found" }, { status: 404 });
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
    if (url.pathname.endsWith("/contents/platform.jsonc")) return new Response(configText);
    if (url.pathname.endsWith("/releases/latest") || url.pathname.endsWith("/installation")) return new Response(null, { status: 404 });
    if (url.pathname.endsWith("/commits/main")) return new Response(SOURCE_COMMIT);
  }
  throw new Error(`unexpected ${url}`);
}) as typeof fetch;

let record: InstanceRecord;
const store: Store = { get: async () => record, change: async (c) => (record = applyChange(record, c)!) };

const ctx = (): AppContext => ({
  store,
  apps,
  self: { version: "v", host: "platform.acme.workers.dev" },
  secrets: { CLOUDFLARE_API_TOKEN: "cf", RESEND_API_KEY: "re", GITHUB_APP: JSON.stringify(gh) },
  fetcher,
});

const call = async (who: Viewer, route: string, body?: unknown) => {
  const request = new Request("https://platform.acme.workers.dev/admin/api/apps", body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  const response = await appRoute(request, route, who, ctx());
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as Record<string, any>, text };
};

// The Source apps deploy: a clone of celsoft-com/pages in the instance's owner.
const SOURCE: Source = {
  name: "pages-deployed",
  repo: { owner: "acme", ownerId: 2, name: "pages-deployed", id: 7, private: true, defaultBranch: "main" },
  upstream: { owner: "celsoft-com", name: "pages", ref: "v1", commit: SOURCE_COMMIT },
  addedBy: "ann@example.com",
  addedAt: "",
};

const app = (name: string, over: Partial<App> = {}): App => ({
  name,
  source: "pages-deployed",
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
  mailDomains = [];
  configText = CONFIG;
  repos = new Map([["celsoft-com/pages", { id: 7, private: false }]]);
  made = [];
  unseen = new Set();
  appOn = new Set();
  githubSkipsApp = false;
  ownerInstalled = true;
  repos.set("acme/pages-deployed", { id: 7, private: true });
  appOn.add("acme/pages-deployed");
  apps.sourceRecords.set(SOURCE.name, structuredClone(SOURCE));
});

describe("adding an app", () => {
  const add = { source: "pages-deployed", name: "pages", address: "pages.acme.dev", admins: "bob@example.com" };

  test("from a Source deploys its repo, with no GitHub step", async () => {
    const { body } = await call(PLATFORM, "add", add);
    // Its page opens on the first deploy, whose steps begin with what was checked here.
    expect((await call(PLATFORM, "pages")).body.runs).toEqual([expect.objectContaining({ id: body.run, state: "queued", done: body.done.slice(0, -1) })]);
    expect(body.error).toBeUndefined();
    expect(body.authorize).toBeUndefined();
    expect(made).toEqual([]);
    expect(apps.apps.get("pages")).toMatchObject({ source: "pages-deployed", address: "pages.acme.dev", admins: ["bob@example.com"], owner: "pat@example.com", addedBy: "pat@example.com" });
    expect(policy).toEqual(["ann@example.com", "pat@example.com", "bob@example.com"]);
    expect(apps.queued).toEqual([expect.objectContaining({ app: "pages", kind: "deploy", ref: "main" })]);
    expect(body.done).toContain("Queued its first deploy of acme/pages-deployed.");
  });

  test("takes the first owner's address, the adding admin's when left out, and refuses one that is not an address", async () => {
    expect((await call(PLATFORM, "add", { ...add, owner: "nope" })).body.error).toBe("The first owner's address, nope, is not an email address.");
    configText = SIGN_IN;
    const { body } = await call(PLATFORM, "add", { ...add, owner: " Kim@Example.com " });
    expect(body.done).toContain("Only kim@example.com may make pages's first account, which becomes its owner.");
    expect(apps.apps.get("pages")?.owner).toBe("kim@example.com");
  });

  test("refuses a folder that climbs out of the repo", async () => {
    for (const dir of ["..", "../other", "apps/../../x", "apps/./web", "apps//web", "apps\\..\\x"]) {
      expect((await call(PLATFORM, "add", { ...add, dir })).body.error).toBe("Name the app's folder as a path inside its repo, such as apps/web, without . or .. parts.");
      expect((await call(PLATFORM, "inspect", { source: "pages-deployed", dir })).body.error).toBe("Name the app's folder as a path inside its repo, such as apps/web, without . or .. parts.");
    }
    expect(apps.apps.get("pages")).toBeUndefined();
  });

  test("refuses with no such Source, or one not cloned yet", async () => {
    expect((await call(PLATFORM, "add", { ...add, source: "" })).body.error).toContain("Pick the Source");
    expect((await call(PLATFORM, "add", { ...add, source: "shop-deployed" })).body.error).toContain("There is no Source named shop-deployed");
    apps.sourceRecords.set("pages-deployed", { ...SOURCE, cloning: { ref: "v1", commit: SOURCE_COMMIT, author: "ann@example.com" } });
    expect((await call(PLATFORM, "add", add)).body.error).toContain("acme/pages-deployed is not cloned yet");
    expect((await call(PLATFORM, "inspect", { source: "pages-deployed" })).body.error).toContain("not cloned yet");
    expect(apps.apps.size).toBe(0);
  });

  test("adds an app sending from a domain Resend holds and has verified, and offers only those", async () => {
    configText = JSON.stringify({ ...JSON.parse(CONFIG), database: true, email: true });
    mailDomains = [{ id: "a", name: "sean.acme.dev", status: "verified" }, { id: "b", name: "wip.acme.dev", status: "not_started" }];
    expect((await call(PLATFORM, "inspect", { source: "pages-deployed" })).body.email).toEqual({ domains: ["sean.acme.dev"] });
    expect((await call(PLATFORM, "add", { ...add, sendFrom: "wip.acme.dev" })).body.error).toContain("Resend has not verified wip.acme.dev");
    expect((await call(PLATFORM, "add", { ...add, sendFrom: "other.acme.dev" })).body.error).toContain("Resend does not hold other.acme.dev");
    expect(apps.apps.size).toBe(0);
    const { body } = await call(PLATFORM, "add", { ...add, address: "new-sean.acme.dev", sendFrom: "sean.acme.dev" });
    expect(body.error).toBeUndefined();
    expect(body.done).toContain("pages sends email from sean.acme.dev, which Resend holds and has verified.");
    expect(apps.apps.get("pages")).toMatchObject({ address: "new-sean.acme.dev", mailDomain: "sean.acme.dev" });
  });

  test("shows what the app needs, named for its upstream", async () => {
    const { body } = await call(PLATFORM, "inspect", { source: "pages-deployed" });
    expect(body).toMatchObject({ name: "pages", zones: ["acme.dev"], needs: ["A Worker", "Secret STRIPE_KEY"], repo: { owner: "acme", name: "pages-deployed" } });
    expect(body.warnings).toEqual([expect.stringContaining("sets name")]);
  });

  test("refuses an address outside the account's domains, one another app overlaps, and a Worker, Hyperdrive or bucket name already taken", async () => {
    expect((await call(PLATFORM, "add", { ...add, address: "pages.elsewhere.com" })).body.error).toContain("not in any of this account's domains");
    await apps.put(app("blog", { address: "acme.dev" }));
    expect((await call(PLATFORM, "add", add)).body.error).toContain("overlaps blog");
    apps.apps.delete("blog");
    scripts.push("pages");
    expect((await call(PLATFORM, "add", add)).body.error).toContain("already has a Worker named pages");
    scripts.pop();
    hyperdrives.push("pages");
    buckets.push("pages--previews");
    expect((await call(PLATFORM, "add", add)).body.error).toContain("already has a Hyperdrive connection named pages and a file bucket named pages--previews that this instance did not make");
    await apps.own("hyperdrive:pages", true);
    await apps.own("bucket:pages--previews", true);
    expect((await call(PLATFORM, "add", add)).body.error).toBeUndefined();
  });

  test("an app admin cannot add apps", async () => {
    expect((await call(BOB, "add", add)).status).toBe(403);
  });
});

describe("updating and moving", () => {
  test("an agent never names an app's admins, adding it or after, and is sent to the app's page", async () => {
    const AGENT: Viewer = { ...PLATFORM, agent: "claude" };
    await apps.put(app("pages", { admins: ["bob@example.com"] }));
    const changed = await call(AGENT, "pages/settings", { admins: ["eve@example.com"] });
    expect(changed.status).toBe(403);
    expect(changed.body.page).toBe("https://platform.acme.workers.dev/admin/apps/pages");
    expect(changed.body.error).toContain(changed.body.page);
    expect(apps.apps.get("pages")!.admins).toEqual(["bob@example.com"]);
    expect(policy).not.toContain("eve@example.com");

    expect((await call(AGENT, "pages/settings", { admins: ["bob@example.com"], build: { build: "true" } })).body.error).toBeUndefined();
    expect(apps.apps.get("pages")!.build).toEqual({ build: "true" });

    const added = await call(AGENT, "add", { source: "pages-deployed", name: "notes", address: "notes.acme.dev", admins: ["eve@example.com"] });
    expect(added.status).toBe(403);
    expect(added.body.page).toBe("https://platform.acme.workers.dev/admin/apps/notes");
    expect(apps.apps.has("notes")).toBe(false);
    expect(policy).not.toContain("eve@example.com");

    const owned = await call(AGENT, "add", { source: "pages-deployed", name: "notes", address: "notes.acme.dev", owner: "eve@example.com" });
    expect(owned.status).toBe(403);
    expect(owned.body.page).toBe("https://platform.acme.workers.dev/admin/apps/new");
    expect(apps.apps.has("notes")).toBe(false);
    expect((await call(AGENT, "add", { source: "pages-deployed", name: "notes", address: "notes.acme.dev" })).body.error).toBeUndefined();
    expect(apps.apps.get("notes")!.owner).toBe(PLATFORM.email);
  });

  test("a platform admin changes the first owner, which deploys the app; an app admin and an agent cannot", async () => {
    configText = SIGN_IN;
    await apps.put(app("pages", { admins: ["bob@example.com"] }));
    expect((await call(PLATFORM, "pages")).body.owner).toBe("ann@example.com");
    expect((await call(BOB, "pages/settings", { owner: "bob@example.com" })).body.error).toContain("Only platform admins");
    const agent = await call({ ...PLATFORM, agent: "claude" }, "pages/settings", { owner: PLATFORM.email });
    expect(agent.status).toBe(403);
    expect(agent.body.page).toBe("https://platform.acme.workers.dev/admin/apps/pages");
    expect((await call(PLATFORM, "pages/settings", { owner: "" })).body.error).toBe("Give the first owner's email address.");
    expect((await call(PLATFORM, "pages/settings", { owner: "Ann@Example.com" })).body.error).toBeUndefined();
    expect(apps.queued).toEqual([]);
    expect((await call(PLATFORM, "pages/settings", { owner: "Kim@Example.com" })).body.error).toBeUndefined();
    expect(apps.queued).toEqual([expect.objectContaining({ kind: "deploy", target: { kind: "prod" } })]);
    expect((await call(PLATFORM, "pages")).body.owner).toBe("kim@example.com");
    configText = CONFIG;
    expect((await call(PLATFORM, "pages")).body.owner).toBeUndefined();
  });

  test("a test command, saved before or sent now, is ignored rather than refused", async () => {
    const saved = { build: "make", test: "npm test" };
    await apps.put(app("pages", { build: saved }));
    expect((await call(PLATFORM, "pages")).body.build).toEqual({ build: "make" });
    expect((await call(PLATFORM, "pages/settings", { build: { build: "make all", test: "npm test" } })).body.error).toBeUndefined();
    expect(apps.apps.get("pages")!.build).toEqual({ build: "make all" });
  });

  test("only a platform admin turns on previews copying prod, and turns it off again", async () => {
    await apps.put(app("pages", { admins: ["bob@example.com"] }));
    expect((await call(BOB, "pages/settings", { previewsCopyProd: true })).body.error).toContain("Only platform admins");
    const agent = await call({ ...PLATFORM, agent: "claude" }, "pages/settings", { previewsCopyProd: true });
    expect(agent.status).toBe(403);
    expect(agent.body.page).toBe("https://platform.acme.workers.dev/admin/apps/pages");
    expect(apps.apps.get("pages")).not.toHaveProperty("previewsCopyProd");
    const on = await call(PLATFORM, "pages/settings", { previewsCopyProd: true });
    expect(on.body.done.join("\n")).toContain("anyone who can push a branch");
    expect(apps.apps.get("pages")?.previewsCopyProd).toBe(true);
    expect((await call(PLATFORM, "pages/settings", { previewsCopyProd: false })).body.error).toBeUndefined();
    expect(apps.apps.get("pages")).not.toHaveProperty("previewsCopyProd");
    expect(apps.queued).toEqual([]);
  });

  test("a platform admin moves an app to a new address; its next deploy retires the old one; an app admin cannot", async () => {
    await apps.put(app("pages", { admins: ["bob@example.com"] }));
    expect((await call(BOB, "pages/settings", { address: "new.acme.dev" })).body.error).toContain("Only platform admins");
    expect((await call(PLATFORM, "pages/settings", { address: "new.acme.dev" })).body.error).toBeUndefined();
    expect(apps.apps.get("pages")).toMatchObject({ address: "new.acme.dev", moved: [{ address: "pages.acme.dev", zone: { id: "z1" } }] });
    expect(apps.queued).toEqual([expect.objectContaining({ kind: "deploy", target: { kind: "prod" } })]);
  });

  test("moving to an address a Worker outside the instance serves asks the super admin first, then records the takeover; adding there is refused", async () => {
    domains.push({ hostname: "sean.acme.dev", service: "pages-sean" });
    expect((await call(PLATFORM, "add", { source: "pages-deployed", name: "sean", address: "sean.acme.dev" })).body.error).toContain("served now by the Worker pages-sean");
    await apps.put(app("pages"));
    const asked = await call(SUPER, "pages/settings", { address: "sean.acme.dev" });
    expect(asked.body).toMatchObject({ takeOver: "pages-sean", error: expect.stringContaining("takes the address over") });
    expect(apps.apps.get("pages")).toMatchObject({ address: "pages.acme.dev" });
    expect(apps.queued).toEqual([]);
    expect((await call(SUPER, "pages/settings", { address: "sean.acme.dev", takeOver: "pages-sean" })).body.error).toBeUndefined();
    expect(apps.apps.get("pages")).toMatchObject({ address: "sean.acme.dev", takeOver: "pages-sean" });
  });

  test("a platform admin never takes an address over, nor any platform admin's agent", async () => {
    domains.push({ hostname: "sean.acme.dev", service: "pages-sean" });
    await apps.put(app("pages"));
    const refused = await call(PLATFORM, "pages/settings", { address: "sean.acme.dev", takeOver: "pages-sean" });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain("Only the super admin");
    expect((await call({ ...PLATFORM, agent: "claude" }, "pages/settings", { address: "sean.acme.dev", takeOver: "pages-sean" })).status).toBe(403);
    const asked = await call(PLATFORM, "pages/settings", { address: "sean.acme.dev" });
    expect(asked.body.error).toContain("only the super admin can take it over");
    expect(asked.body.takeOver).toBeUndefined();
    expect(apps.apps.get("pages")).toMatchObject({ address: "pages.acme.dev" });
    expect(apps.queued).toEqual([]);
  });

  test("the super admin's agent is answered a link to confirm the takeover on the app's page, and nothing changes", async () => {
    domains.push({ hostname: "sean.acme.dev", service: "pages-sean" });
    await apps.put(app("pages"));
    const link = "https://platform.acme.workers.dev/admin/apps/pages?address=sean.acme.dev";
    for (const body of [{ address: "sean.acme.dev", build: { build: "true" } }, { address: "sean.acme.dev", takeOver: "pages-sean" }]) {
      const asked = await call({ ...SUPER, agent: "claude" }, "pages/settings", body);
      expect(asked.status).toBe(400);
      expect(asked.body).toMatchObject({ takeOver: "pages-sean", confirm: link, error: expect.stringContaining(`Nothing changed: the super admin, signed in, saves the address at ${link} and confirms taking it over there.`) });
    }
    expect(apps.apps.get("pages")).toMatchObject({ address: "pages.acme.dev", build: {} });
    expect(apps.apps.get("pages")!.takeOver).toBeUndefined();
    expect(apps.queued).toEqual([]);
  });

  test("Deploy is refused while the app's Source is not cloned yet", async () => {
    await apps.put(app("pages"));
    apps.sourceRecords.set("pages-deployed", { ...SOURCE, cloning: { ref: "v1", commit: "1".repeat(40), author: "ann@example.com" } });
    expect((await call(PLATFORM, "pages/deploy", {})).body.error).toContain("clones it again on Sources");
    expect(apps.queued).toEqual([]);
  });

  test("an app shows its Source, its upstream and the update waiting there", async () => {
    await apps.put(app("pages"));
    apps.sourceRecords.set("pages-deployed", { ...SOURCE, available: { ref: "v2", commit: "2".repeat(40) } });
    const { body } = await call(PLATFORM, "pages");
    expect(body.app).toMatchObject({ source: "pages-deployed", repo: "acme/pages-deployed", upstream: { repo: "celsoft-com/pages", ref: "v1" }, available: { ref: "v2" } });
    expect((await call(PLATFORM, "")).body.apps[0]).toMatchObject({ available: { ref: "v2" } });
    expect((await call(PLATFORM, "pages/update", {})).status).toBe(404);
  });

  test("never offers to take an address from the instance itself or another app, nor one another app is leaving", async () => {
    await apps.put(app("pages"));
    await apps.put(app("blog", { address: "blog.acme.dev", moved: [{ address: "old.acme.dev", zone: { id: "z1", name: "acme.dev" } }] }));
    domains.push({ hostname: "admin.acme.dev", service: "platform" }, { hostname: "x.acme.dev", service: "blog--pr-3" });
    expect((await call(SUPER, "pages/settings", { address: "admin.acme.dev", takeOver: "platform" })).body.error).toContain("this instance itself");
    expect((await call(SUPER, "pages/settings", { address: "x.acme.dev", takeOver: "blog--pr-3" })).body.error).toContain("the app blog");
    expect((await call(PLATFORM, "pages/settings", { address: "old.acme.dev" })).body.error).toContain("which blog is moving away from");
    expect(apps.apps.get("pages")).toMatchObject({ address: "pages.acme.dev" });
  });
});

describe("the domains apps may use", () => {
  const add = { source: "pages-deployed", name: "pages", address: "pages.acme.dev" };

  test("a new address off the super admin's list is refused, for adding and moving alike", async () => {
    const done: string[] = [];
    await appDomains(ctx(), [" Apps.acme.dev ", "*.tools.acme.dev"], done);
    expect(record.appDomains).toEqual(["apps.acme.dev", "tools.acme.dev"]);
    expect(done).toEqual(["New app addresses must be under apps.acme.dev, tools.acme.dev."]);
    expect((await call(PLATFORM, "inspect", { source: "pages-deployed" })).body.zones).toEqual(["apps.acme.dev", "tools.acme.dev"]);
    expect((await call(SUPER, "add", add)).body.error).toContain("pages.acme.dev is not under a domain apps may use: apps.acme.dev, tools.acme.dev");
    expect(apps.apps.size).toBe(0);
    expect((await call(PLATFORM, "add", { ...add, address: "pages.apps.acme.dev" })).body.error).toBeUndefined();
    expect((await call(PLATFORM, "pages/settings", { address: "login.acme.dev" })).body.error).toContain("not under a domain apps may use");
    expect((await call(PLATFORM, "pages/settings", { address: "tools.acme.dev" })).body.error).toBeUndefined();
    expect(apps.apps.get("pages")).toMatchObject({ address: "tools.acme.dev" });
  });

  test("lists only the account's domains, and an empty list lets apps use any of them", async () => {
    await expect(appDomains(ctx(), ["apps.acme.dev", "elsewhere.com", "not a domain"], [])).rejects.toThrow("Not in any of this account's domains: elsewhere.com, not a domain.");
    expect(record.appDomains).toBeUndefined();
    await appDomains(ctx(), ["apps.acme.dev"], []);
    const done: string[] = [];
    await appDomains(ctx(), [], done);
    expect(record.appDomains).toBeUndefined();
    expect(done).toEqual(["Apps may use any of the account's domains."]);
    expect((await call(PLATFORM, "add", add)).body.error).toBeUndefined();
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
    // Settings, Email shows that deploy, until it is made good.
    expect((await keyRuns(ctx(), record)).sender).toMatchObject({ app: "blog", nominates: true });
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
    expect((await call(BOB, "blog/settings", { sendFrom: "own" })).body.error).toContain("Only platform admins");
    expect((await call(PLATFORM, "blog/settings", { sendFrom: "own" })).body.done).toContain("Queued a deploy that sends blog's email from its own address.");
    expect(apps.apps.get("blog")).toMatchObject({ ownDomain: true });
    expect((await call(PLATFORM, "blog")).body.email).toEqual({ own: true, sender: false, domains: [] });
  });

  test("a platform admin sets an app to send from a domain Resend holds and has verified, in the account's domains", async () => {
    mailDomains = [
      { id: "a", name: "sean.acme.dev", status: "verified" },
      { id: "b", name: "wip.acme.dev", status: "pending" },
      { id: "c", name: "mail.elsewhere.com", status: "verified" },
    ];
    await apps.put(app("blog", { address: "new-sean.acme.dev", ownDomain: true, deployed: { ref: "main", commit: "c", at: "" } }));
    expect((await call(PLATFORM, "blog")).body.email).toMatchObject({ domains: ["sean.acme.dev"] });
    expect((await call(PLATFORM, "blog/settings", { sendFrom: "gone.acme.dev" })).body.error).toContain("Resend does not hold gone.acme.dev");
    expect((await call(PLATFORM, "blog/settings", { sendFrom: "wip.acme.dev" })).body.error).toContain("Resend has not verified wip.acme.dev");
    expect((await call(PLATFORM, "blog/settings", { sendFrom: "mail.elsewhere.com" })).body.error).toContain("not in any of this account's domains");
    expect(apps.queued).toEqual([]);
    expect((await call(PLATFORM, "blog/settings", { sendFrom: "sean.acme.dev" })).body.done).toContain("Queued a deploy that sends blog's email from sean.acme.dev.");
    expect(apps.apps.get("blog")).toMatchObject({ mailDomain: "sean.acme.dev" });
    expect(apps.apps.get("blog")?.ownDomain).toBeUndefined();
    expect((await call(PLATFORM, "blog")).body.email).toMatchObject({ held: "sean.acme.dev", own: false });
  });

  test("an app sending from a domain Resend holds shares that domain as the default sender", async () => {
    await apps.put(app("pages", { sending: "pages.acme.dev" }));
    await apps.put(app("blog", { address: "new-sean.acme.dev", mailDomain: "sean.acme.dev", sending: "sean.acme.dev" }));
    record.sender = { app: "pages", domain: "pages.acme.dev" };
    const done: string[] = [];
    await nominate(ctx(), SUPER, "blog", done);
    expect(record.sender).toEqual({ app: "blog", domain: "sean.acme.dev" });
    expect(apps.queued).toEqual([]);
    expect(done).toEqual(["blog is the default sender; other apps send from sean.acme.dev, each from its next deploy."]);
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

  test("a push to a Source deploys every app on it, and one already deploying that commit is not queued twice", async () => {
    await apps.put(app("pages"));
    await apps.put(app("blog", { address: "blog.acme.dev" }));
    apps.history.set("blog", [{ id: "r0", app: "blog", kind: "deploy", target: { kind: "prod" }, ref: "main", commit: push.after, by: "x", state: "running", done: [], warnings: [], queuedAt: "" }]);
    await githubEvent(ctx(), "push", push);
    await githubEvent(ctx(), "push", { ...push, repository: { id: 8 } });
    expect(apps.queued.map((r) => r.app)).toEqual(["pages"]);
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
