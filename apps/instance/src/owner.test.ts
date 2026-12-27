import { createHash, randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { freshDatabase } from "../../../packages/platform/test/database.ts";
// The type of vitest's inject("postgres"), which freshDatabase reads.
import type {} from "../../../packages/platform/test/postgres.ts";
import { defineApp } from "../../../packages/platform/src/runtime/index.ts";
import { appRoute, type AppContext } from "./app-routes.ts";
import type { Facts } from "./app-setup.ts";
import type { App } from "./apps.ts";
import { MemoryApps } from "./memory-apps.ts";
import { notices } from "./notices.ts";
import { handle } from "./routes.ts";
import type { InstanceRecord, Viewer } from "./setup.ts";

// An app's two real databases, prod's and a preview's, with the framework's own sign-in on each, so a
// password the instance hashes is one the app takes. Neon's SQL over HTTP runs on them.
const databases = { "b-prod": await freshDatabase(), "b-pr-4": await freshDatabase() };
type BranchId = keyof typeof databases;
const PROD: BranchId = "b-prod";
const PREVIEW: BranchId = "b-pr-4";

const KEY = `pia_${"k".repeat(43)}`;
const APP_ADMIN: Viewer = { email: "bob@example.com", role: "app" };
const PLATFORM: Viewer = { email: "pat@example.com", role: "platform" };
const OLD_PASSWORD = "the-password-they-lost-1";
// Characters that can only appear in an answer if it leaked.
const NEW_PASSWORD = "Zq9wX3rV6uK1oP4aS7dJ";

// The branch the preview's database is on: the one empty previews share, or its own copy of prod's.
let previews = "previews";
// The databases asked, by name.
let asked: string[] = [];

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.host === "console.neon.tech") {
    const path = url.pathname.replace("/api/v2/projects/p1", "");
    if (path === "/branches") return Response.json({ branches: [{ id: "b-pr-4", name: previews, default: false }, { id: "b-prod", name: "main", default: true }] });
    if (path.endsWith("/databases")) return Response.json({ databases: ["neondb", ...(path.includes("b-pr-4") && previews === "previews" ? ["pr_4"] : [])].map((name) => ({ name, owner_name: "neondb_owner" })) });
    if (path === "/connection_uri") return Response.json({ uri: `postgresql://neondb_owner:pw@${url.searchParams.get("branch_id")}.us-east-2.aws.neon.tech/${url.searchParams.get("database_name")}` });
  }
  if (url.pathname === "/sql") {
    const uri = new URL(new Headers(init?.headers).get("neon-connection-string")!);
    const branch = uri.hostname.split(".")[0] as BranchId;
    asked.push(uri.pathname);
    const { query, params } = JSON.parse(String(init?.body)) as { query: string; params: string[] };
    try {
      const result = await databases[branch].pool.query({ text: query, values: params, rowMode: "array", types: { getTypeParser: () => (value: string) => value } });
      return Response.json({ fields: result.fields.map((f: { name: string }) => ({ name: f.name })), rows: result.rows });
    } catch (error) {
      return Response.json({ message: (error as Error).message }, { status: 400 });
    }
  }
  return Response.json({ message: `no fake for ${url}` }, { status: 404 });
}) as typeof fetch;

const site = defineApp(undefined, {});
async function send(branch: BranchId, path: string, init: { body?: unknown } = {}) {
  const env = { DB: { connectionString: databases[branch].url }, BETTER_AUTH_SECRET: `secret-for-${branch}`, AUTH_SIGNUP: "open", APP_URL: "https://site.test", APP_NAME: "pages", ACCESS: "on", EMAIL_MODE: "capture" };
  const headers = { "content-type": "application/json", origin: "https://site.test" };
  const response = await site.fetch(new Request(`https://site.test${path}`, { method: init.body ? "POST" : "GET", headers, ...(init.body ? { body: JSON.stringify(init.body) } : {}) }), env as never, { waitUntil: () => {} } as never);
  return { status: response.status };
}
const signIn = (branch: BranchId, email: string, password: string) => send(branch, "/api/auth/sign-in/email", { body: { email, password } });
async function signUp(branch: BranchId, email: string) {
  expect((await send(branch, "/api/auth/sign-up/email", { body: { name: "Someone", email, password: OLD_PASSWORD } })).status).toBe(200);
}
const rows = async (branch: BranchId, sql: string, values: unknown[] = []) => (await databases[branch].pool.query(sql, values)).rows;
const owners = async (branch: BranchId) => (await rows(branch, `select email from "user" where role = 'owner'`)).map((r) => r.email);
const sessions = async (branch: BranchId, email: string) => (await rows(branch, `select s.id from session s join "user" u on u.id = s.user_id where u.email = $1`, [email])).length;

const facts: Facts = { run: "r1", at: "2026-12-20T00:00:00Z", ref: "main", commit: "c".repeat(40), auth: true, database: true, files: false, uploads: false, vars: {}, objects: [], limits: [], secrets: [], mail: null };
const PAGES: App = {
  name: "pages", source: "pages-deployed", dir: "", address: "pages.acme.dev", zone: { id: "z", name: "acme.dev" }, admins: [APP_ADMIN.email], build: {},
  resources: { neonProject: "p1" }, previews: [4], setups: { prod: facts, "pr-4": facts }, addedBy: "ann@example.com", addedAt: "2026-12-10T00:00:00Z",
};
const RECORD: InstanceRecord = {
  state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a", admins: [PLATFORM.email],
  agents: [{ id: "a1", name: "claude", hash: createHash("sha256").update(KEY).digest("hex"), by: "ann@example.com", at: "2026-12-10T00:00:00Z", used: new Date().toISOString() }],
};

let apps: MemoryApps;
let ctx: AppContext;
const call = async (who: Viewer, body?: unknown, name = "pages") => {
  const request = new Request("https://platform.acme.dev/admin/api/apps", body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  const response = await appRoute(request, body === undefined ? name : `${name}/owner`, who, ctx);
  const text = await response.text();
  expect(text).not.toContain(NEW_PASSWORD);
  return { status: response.status, body: JSON.parse(text) as Record<string, any> };
};

let first: string;
let member: string;

beforeAll(async () => {
  first = `first-${randomUUID()}@example.com`;
  member = `member-${randomUUID()}@example.com`;
  for (const branch of [PROD, PREVIEW]) {
    await signUp(branch, first);
    await signUp(branch, member);
  }
});

beforeEach(async () => {
  previews = "previews";
  asked = [];
  apps = new MemoryApps();
  apps.apps.set("pages", structuredClone(PAGES));
  apps.sourceRecords.set("pages-deployed", { name: "pages-deployed", repo: { owner: "acme", ownerId: 2, name: "pages-deployed", id: 7, private: true, defaultBranch: "main" }, addedBy: "ann@example.com", addedAt: "" });
  ctx = { store: { get: async () => RECORD, change: async () => RECORD }, apps, self: { version: "v", host: "platform.acme.dev" }, secrets: { CLOUDFLARE_API_TOKEN: "cf", NEON_API_KEY: "neon" }, fetcher };
});

describe("owner recovery", () => {
  test("an app admin makes an existing account the owner on prod, signed out, with the new password, and the preview stays as it was", async () => {
    expect(await owners(PROD)).toEqual([first]);
    await signIn(PROD, member, OLD_PASSWORD);
    expect(await sessions(PROD, member)).toBeGreaterThan(0);

    const { status, body } = await call(APP_ADMIN, { email: ` ${member.toUpperCase()} `, password: NEW_PASSWORD });
    expect(status).toBe(200);
    expect(body.done).toEqual([`${member} is the owner of pages, with the new password, and is signed out everywhere.`]);

    expect(await owners(PROD)).toEqual([member]);
    expect(await sessions(PROD, member)).toBe(0);
    expect(await rows(PROD, `select email_verified from "user" where email = $1`, [member])).toEqual([{ email_verified: true }]);
    expect((await signIn(PROD, member, OLD_PASSWORD)).status).toBe(401);
    expect((await signIn(PROD, member, NEW_PASSWORD)).status).toBe(200);
    expect(await owners(PREVIEW)).toEqual([first]);
    expect((await signIn(PREVIEW, member, OLD_PASSWORD)).status).toBe(200);
  });

  test("on a preview, a banned account with no password gets both back, and prod stays as it was", async () => {
    const before = await owners(PROD);
    await rows(PREVIEW, `delete from account where user_id = (select id from "user" where email = $1)`, [member]);
    await rows(PREVIEW, `update "user" set banned = true, ban_reason = 'x' where email = $1`, [member]);
    const { body } = await call(PLATFORM, { email: member, password: NEW_PASSWORD, pr: 4 });
    expect(body.done).toEqual([`${member} is the owner of pages's preview 4, with the new password, and is signed out everywhere.`]);
    expect(await owners(PREVIEW)).toEqual([member]);
    expect((await signIn(PREVIEW, member, NEW_PASSWORD)).status).toBe(200);
    expect(await owners(PROD)).toEqual(before);
    // An empty preview's own database; one that copies prod has its own branch instead.
    expect(asked).toEqual(["/pr_4"]);
    previews = "pr-4";
    expect((await call(PLATFORM, { email: member, password: NEW_PASSWORD, pr: 4 })).body.error).toBe("pages's preview 4 has no database; deploy it again.");
    await apps.patch("pages", { previewsCopyProd: true });
    expect((await call(PLATFORM, { email: member, password: NEW_PASSWORD, pr: 4 })).body.error).toBeUndefined();
    expect(asked).toEqual(["/pr_4", "/neondb"]);
  });

  test("a missing account is refused, saying to sign up first, and nothing changes", async () => {
    const before = await owners(PROD);
    const { status, body } = await call(APP_ADMIN, { email: "nobody@example.com", password: NEW_PASSWORD });
    expect(status).toBe(400);
    expect(body.error).toMatch(/^No account of pages uses nobody@example\.com, so nothing changed\. Sign up with it there first/);
    expect(await owners(PROD)).toEqual(before);
    expect(await apps.runs("pages")).toEqual([]);
  });

  test("the app's history says who did it, and it is neither a deploy, a notice nor the password's keeper", async () => {
    await call(APP_ADMIN, { email: first, password: NEW_PASSWORD });
    const page = (await call(APP_ADMIN)).body;
    expect(page.ownerTargets).toEqual([{ kind: "prod" }, { kind: "preview", pr: 4 }]);
    expect(page.runs).toEqual([expect.objectContaining({ kind: "owner", state: "done", by: APP_ADMIN.email, target: { kind: "prod" }, done: [expect.stringContaining(`${first} is the owner of pages`)] })]);
    expect(JSON.stringify(await apps.runs("pages"))).not.toContain(NEW_PASSWORD);
    const list = await appRoute(new Request("https://platform.acme.dev/admin/api/apps"), "", APP_ADMIN, ctx);
    expect(((await list.json()) as { apps: { last?: unknown }[] }).apps[0]!.last).toBeUndefined();
    expect(await notices(ctx, RECORD, APP_ADMIN)).toEqual([]);
  });

  test("bad input and apps or previews with no accounts are refused before the database is asked", async () => {
    const refused = async (body: unknown) => (await call(APP_ADMIN, body)).body.error;
    expect(await refused({ email: "nope", password: NEW_PASSWORD })).toBe("Give the email of an account the app already has.");
    expect(await refused({ email: member, password: "short" })).toBe("The password must be 8 to 128 characters.");
    expect(await refused({ email: member, password: NEW_PASSWORD, pr: "4" })).toBe("A preview is named by its pull request's number.");
    expect(await refused({ email: member, password: NEW_PASSWORD, pr: 9 })).toBe("pages has no preview 9.");
    apps.apps.set("pages", { ...PAGES, setups: { prod: { ...facts, auth: false } } });
    expect(await refused({ email: member, password: NEW_PASSWORD })).toBe("pages has no sign-in, so it has no owner.");
    expect((await call(APP_ADMIN)).body.ownerTargets).toEqual([]);
  });

  test("an agent, or an admin of another app, never resets an owner", async () => {
    const before = await owners(PROD);
    const agent = await handle(
      new Request("https://platform.acme.dev/agent/api/apps/pages/owner", { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ email: first, password: NEW_PASSWORD }) }),
      ctx,
    );
    expect(agent.status).toBe(403);
    expect(await agent.json()).toMatchObject({ page: "https://platform.acme.dev/admin/apps/pages" });
    expect((await call({ email: "eve@example.com", role: "app" }, { email: first, password: NEW_PASSWORD })).status).toBe(404);
    expect(await owners(PROD)).toEqual(before);
  });
});
