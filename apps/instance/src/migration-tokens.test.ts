import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { freshDatabase } from "../../../packages/platform/test/database.ts";
// The type of vitest's inject("postgres"), which freshDatabase reads.
import type {} from "../../../packages/platform/test/postgres.ts";
import { endpoint } from "../../../packages/platform/src/runtime/endpoints.ts";
import { defineApp } from "../../../packages/platform/src/runtime/index.ts";
import type { App } from "./apps.ts";
import { Cloudflare } from "./cloudflare.ts";
import { MemoryApps } from "./memory-apps.ts";
import { unseal, vend, type MigrationEnv } from "./migration-tokens.ts";
import { Neon } from "./neon.ts";
import { handle } from "./routes.ts";
import type { InstanceRecord, Viewer } from "./setup.ts";

// Two real app databases: the old site, a Worker outside the instance found through its Hyperdrive
// connection, and the new site, an app of the instance. Neon's SQL over HTTP runs on them.

const oldSite = await freshDatabase();
const newSite = await freshDatabase();
const OLD_HOST = "ep-old-site-1.us-east-2.aws.neon.tech";
const NEW_HOST = "ep-new-site-2.us-east-2.aws.neon.tech";
type Pool = typeof oldSite.pool;
const pools: Record<string, Pool> = { [OLD_HOST]: oldSite.pool, [NEW_HOST]: newSite.pool };
const urls: Record<string, string> = { [OLD_HOST]: oldSite.url, [NEW_HOST]: newSite.url };

const KEY = `pia_${"k".repeat(43)}`;
const AGENT: Viewer = { email: "ann@example.com", role: "super", agent: "claude" };
const PLATFORM_AGENT: Viewer = { email: "pat@example.com", role: "platform", agent: "claude" };
const PASSWORD = "the-owners-own-password-1";
const OWNER = `owner-${randomUUID()}@example.com`;

// Whether the instance's Neon key reaches the old site's project.
let oldReachable: boolean;
let sqlHosts: string[];

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const ok = (result: unknown) => Response.json({ success: true, result });
  if (url.host === "api.cloudflare.com") {
    if (url.pathname.endsWith("/workers/scripts")) return ok([{ id: "pages-old" }, { id: "pages-new" }]);
    if (url.pathname.endsWith("/workers/scripts/pages-old/settings")) return ok({ bindings: [{ type: "hyperdrive", name: "DB", id: "hd-old" }] });
    if (url.pathname.endsWith("/hyperdrive/configs")) return ok([{ id: "hd-old", name: "pages-old", origin: { host: OLD_HOST, database: "neondb", user: "neondb_owner" } }]);
  }
  if (url.host === "console.neon.tech") {
    const path = url.pathname.replace("/api/v2", "");
    if (path === "/projects") return Response.json({ projects: [{ id: "p-new", name: "pages-new" }, ...(oldReachable ? [{ id: "p-old", name: "pages-sean" }] : [])] });
    if (path === "/projects/p-new/endpoints") return Response.json({ endpoints: [{ id: "ep-new-site-2", host: NEW_HOST, branch_id: "b-new" }] });
    if (path === "/projects/p-old/endpoints") return Response.json({ endpoints: [{ id: "ep-old-site-1", host: OLD_HOST, branch_id: "b-old" }] });
    if (path === "/projects/p-new/branches") return Response.json({ branches: [{ id: "b-new", name: "main", default: true }] });
    if (path === "/projects/p-new/branches/b-new/databases") return Response.json({ databases: [{ name: "neondb", owner_name: "neondb_owner" }] });
    const project = /^\/projects\/(p-new|p-old)\/connection_uri$/.exec(path)?.[1];
    if (project) return Response.json({ uri: `postgresql://${url.searchParams.get("role_name")}:pw@${project === "p-new" ? NEW_HOST : OLD_HOST}/${url.searchParams.get("database_name")}?sslmode=require` });
  }
  if (url.pathname === "/sql") {
    sqlHosts.push(url.host);
    const pool = pools[new URL(new Headers(init?.headers).get("neon-connection-string")!).hostname]!;
    const { query, params } = JSON.parse(String(init?.body)) as { query: string; params: (string | null)[] };
    try {
      const result = await pool.query({ text: query, values: params, rowMode: "array", types: { getTypeParser: () => (value: string) => value } });
      return Response.json({ fields: result.fields.map((f: { name: string }) => ({ name: f.name })), rows: result.rows });
    } catch (error) {
      return Response.json({ message: (error as Error).message }, { status: 400 });
    }
  }
  return Response.json({ message: `no fake for ${url}` }, { status: 500 });
}) as typeof fetch;

let apps: MemoryApps;
const env = (now = Date.now()): MigrationEnv => ({ cf: new Cloudflare("cf", fetcher, true), neon: new Neon("neon", fetcher), account: "acct", apps, fetcher, now: () => now });

// The pages app, run on either database, with a step only a manage token may take.
const site = defineApp(undefined, {
  endpoints: {
    setPrivacy: endpoint({ method: "POST", path: "/api/set_privacy", input: z.object({}), output: z.object({ done: z.boolean() }), access: { level: "manage" } }, () => ({ done: true })),
  },
});
const siteEnv = (host: string) => ({
  DB: { connectionString: urls[host] },
  BETTER_AUTH_SECRET: `secret-for-${host}`,
  AUTH_SIGNUP: "open",
  APP_URL: "https://site.test",
  APP_NAME: "pages",
  ACCESS: "on",
  AUTH_API_TOKENS: "on",
  EMAIL_MODE: "capture",
});
async function send(host: string, path: string, init: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", origin: "https://site.test", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) };
  const response = await site.fetch(new Request(`https://site.test${path}`, { method: init.body === undefined ? "GET" : "POST", headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) }), siteEnv(host) as never, { waitUntil: () => {} } as never);
  return { status: response.status, body: (await response.json().catch(() => undefined)) as any };
}

const newApp = { name: "pages-new", source: "pages-deployed", dir: "", address: "new.acme.dev", zone: { id: "z", name: "acme.dev" }, admins: [], build: {}, resources: { neonProject: "p-new" }, previews: [], addedBy: "ann@example.com", addedAt: "2026-12-10T00:00:00Z" } satisfies App;

beforeAll(async () => {
  // The old site's first sign-up is its owner; a later one is not.
  expect((await send(OLD_HOST, "/api/auth/sign-up/email", { body: { name: "Sean", email: OWNER, password: PASSWORD } })).status).toBe(200);
  expect((await send(OLD_HOST, "/api/auth/sign-up/email", { body: { name: "Guest", email: `guest-${randomUUID()}@example.com`, password: PASSWORD } })).status).toBe(200);
});

beforeEach(() => {
  apps = new MemoryApps();
  apps.apps.set(newApp.name, structuredClone(newApp));
  oldReachable = true;
  sqlHosts = [];
});

function instanceContext() {
  const record: InstanceRecord = {
      state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a",
      agents: [{ id: "a1", name: "claude", hash: createHash("sha256").update(KEY).digest("hex"), by: "ann@example.com", at: "2026-12-10T00:00:00Z", used: new Date().toISOString() }],
    };
  return { store: { get: async () => record, change: async () => record }, apps, self: { version: "v", host: "platform.acme.dev" }, secrets: { CLOUDFLARE_API_TOKEN: "cf", NEON_API_KEY: "neon" }, fetcher };
}

const refusal = (promise: Promise<unknown>) => promise.then(() => "(no refusal)", (error: Error) => error.message);

describe("migration tokens", () => {
  test("a site with no owner needs the site it migrates from, and the old site must be one the Neon key reaches", async () => {
    expect(await refusal(vend(env(), AGENT, KEY, { worker: "pages-new" }, []))).toContain("pages-new has no owner account yet");
    oldReachable = false;
    expect(await refusal(vend(env(), AGENT, KEY, { worker: "pages-new", ownerFrom: "pages-old" }, []))).toBe(
      `The instance's Neon key reaches no project holding pages-old's database (${OLD_HOST}); it was made with another Neon key, so the instance cannot reach it.`,
    );
    expect((await newSite.pool.query(`select count(*)::int as n from "user"`)).rows[0].n).toBe(0);
  });

  test("the old owner comes over, and a vended manage token completes a step only manage may take", async () => {
    const done: string[] = [];
    const vended = await vend(env(), AGENT, KEY, { worker: "pages-new", ownerFrom: "pages-old" }, done);
    expect(done).toEqual([`Brought ${OWNER}, the owner of pages-old, over to pages-new as its owner, with their password.`, expect.stringContaining(`Made a manage token for pages-new, acting as ${OWNER}`)]);
    expect(sqlHosts.every((h) => h === "api.us-east-2.aws.neon.tech")).toBe(true);

    const token = await unseal(KEY, vended.id, vended.sealed);
    // What the agent's caller sees carries the token only sealed.
    expect(JSON.stringify(vended)).not.toContain(token.slice(4));
    expect((await send(NEW_HOST, "/api/platform/caller", { token })).body).toMatchObject({ user: { email: OWNER }, cap: "manage" });
    expect(await send(NEW_HOST, "/api/set_privacy", { token, body: {} })).toEqual({ status: 200, body: { done: true } });

    // Only the agent's own key opens it.
    expect((await send(NEW_HOST, "/api/platform/caller", { token: await unseal(`pia_${"x".repeat(43)}`, vended.id, vended.sealed) })).status).toBe(401);
    // The owner signs in to the new site as they always have, with the same id.
    expect((await send(NEW_HOST, "/api/auth/sign-in/email", { body: { email: OWNER, password: PASSWORD } })).status).toBe(200);
    const ids = async (pool: Pool) => (await pool.query(`select id from "user" where email = $1`, [OWNER])).rows[0].id;
    expect(await ids(newSite.pool)).toBe(await ids(oldSite.pool));

    // A second token acts as the owner already there, bringing no one over.
    const again: string[] = [];
    await vend(env(), AGENT, KEY, { worker: "pages-new", ownerFrom: "pages-old" }, again);
    expect(again).toHaveLength(1);
  });

  test("a site migrated into whose owner is not the old site's gets no token", async () => {
    const stranger = `stranger-${randomUUID()}@example.com`;
    await newSite.pool.query(`insert into "user" (name, email, email_verified, role, created_at) values ('Mallory', $1, false, 'owner', now() - interval '1 day')`, [stranger]);
    try {
      expect(await refusal(vend(env(), AGENT, KEY, { worker: "pages-new", ownerFrom: "pages-old" }, []))).toBe(
        `pages-new already has an owner, ${stranger}, who is not pages-old's owner, ${OWNER}; the instance makes no token for a migration into it. Check who made that account before going on.`,
      );
      expect((await newSite.pool.query(`select count(*)::int as n from apikey where metadata::jsonb ->> 'migration' = 'true' and reference_id = (select id from "user" where email = $1)`, [stranger])).rows[0].n).toBe(0);
    } finally {
      await newSite.pool.query(`delete from "user" where email = $1`, [stranger]);
    }
  });

  test("a vended token stops working once it expires", async () => {
    const vended = await vend(env(Date.now() - 2 * 60_000), AGENT, KEY, { worker: "pages-new", minutes: 1 }, []);
    const token = await unseal(KEY, vended.id, vended.sealed);
    expect(await send(NEW_HOST, "/api/set_privacy", { token, body: {} })).toEqual({ status: 401, body: { error: "that API token is not valid; it may have expired or been revoked" } });
    // Its row is still there, so only its expiry refused it.
    expect((await newSite.pool.query(`select expires_at < now() as past from apikey where id = $1`, [vended.id])).rows).toEqual([{ past: true }]);
  });

  test("a Worker outside the instance gets a read token unless manage is asked for, from the super admin only", async () => {
    const vended = await vend(env(), AGENT, KEY, { worker: "pages-old" }, []);
    expect(vended.cap).toBe("read");
    const token = await unseal(KEY, vended.id, vended.sealed);
    expect((await send(OLD_HOST, "/api/platform/caller", { token })).body).toMatchObject({ user: { email: OWNER }, cap: "read" });
    expect((await send(OLD_HOST, "/api/set_privacy", { token, body: {} })).status).toBe(403);
    const managing = await vend(env(), AGENT, KEY, { worker: "pages-old", cap: "manage" }, []);
    const manageToken = await unseal(KEY, managing.id, managing.sealed);
    expect((await send(OLD_HOST, "/api/platform/caller", { token: manageToken })).body).toMatchObject({ user: { email: OWNER }, cap: "manage" });
    expect(await refusal(vend(env(), PLATFORM_AGENT, KEY, { worker: "pages-old", cap: "manage" }, []))).toContain("only the super admin reaches a Worker outside it");
    expect(await refusal(vend(env(), PLATFORM_AGENT, KEY, { worker: "pages-old", cap: "read" }, []))).toContain("only the super admin reaches a Worker outside it");
    expect(await refusal(vend(env(), { email: "ann@example.com", role: "super" }, undefined, { worker: "pages-new" }, []))).toBe("Only an agent asks for a migration token, and only its own key opens it.");
    expect(await refusal(vend(env(), AGENT, KEY, { worker: "pages-new", minutes: 61 }, []))).toBe("A migration token lasts 1 to 60 minutes.");
  });

  test("through the agent API: vended sealed, used, and revoked", async () => {
    const ctx = instanceContext();
    const call = async (route: string, json: unknown) => (await handle(new Request(`https://platform.acme.dev/agent/api/${route}`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify(json) }), ctx)).json() as Promise<any>;
    const vended = await call("migration-tokens", { worker: "pages-new", ownerFrom: "pages-old" });
    expect(vended.error).toBeUndefined();
    const token = await unseal(KEY, vended.id, vended.sealed);
    expect((await send(NEW_HOST, "/api/set_privacy", { token, body: {} })).status).toBe(200);
    expect((await call("migration-tokens/revoke", { worker: "pages-new", id: vended.id })).done).toEqual([`Revoked migration token ${vended.id} on pages-new.`]);
    expect((await send(NEW_HOST, "/api/set_privacy", { token, body: {} })).status).toBe(401);
  });

  test("with-tokens runs a migration step with the tokens it opens, hides the instance's key from it, and revokes them after", async () => {
    // The instance's agent API and the new site, on one local server.
    const ctx = instanceContext();
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = new Request(`https://platform.acme.dev${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
      const response = req.url!.startsWith("/agent/api/")
        ? await handle(request, ctx)
        : await site.fetch(new Request(`https://site.test${req.url}`, { method: req.method, headers: { ...(req.headers as Record<string, string>), origin: "https://site.test" }, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }), siteEnv(NEW_HOST) as never, { waitUntil: () => {} } as never);
      res.writeHead(response.status, { "content-type": "application/json" });
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const step = `const r = await fetch("${address}/api/set_privacy", { method: "POST", headers: { authorization: "Bearer " + process.env.TARGET_TOKEN, "content-type": "application/json" }, body: "{}" });
      console.log("step", r.status, process.env.OLD_TOKEN ? "old token set" : "no old token", process.env.PLATFORM_INSTANCE_KEY ?? "no instance key");
      process.exit(r.status === 200 ? 0 : 3);`;
    const live = async () => Promise.all([newSite.pool, oldSite.pool].map(async (pool) => (await pool.query(`select count(*)::int as n from apikey where metadata::jsonb ->> 'migration' = 'true'`)).rows[0].n));
    const before = await live();
    const script = fileURLToPath(new URL("../../../plugins/celsoft-platform/skills/celsoft-platform-instance/scripts/instance.mjs", import.meta.url));
    const run = await new Promise<{ code: number; out: string }>((done) =>
      execFile(process.execPath, [script, "with-tokens", "--minutes", "5", "TARGET_TOKEN=pages-new@pages-old", "OLD_TOKEN=pages-old:read", "--", process.execPath, "--input-type=module", "-e", step], { env: { ...process.env, PLATFORM_INSTANCE_URL: address, PLATFORM_INSTANCE_KEY: KEY } }, (error, stdout, stderr) =>
        done({ code: error ? (error.code as number) : 0, out: stdout + stderr }),
      ),
    );
    server.close();
    expect(run.out).toContain("step 200 old token set no instance key");
    expect(run.code, run.out).toBe(0);
    expect(run.out).not.toMatch(/pat_/);
    const said = ["Making a token for pages-new, as TARGET_TOKEN, bringing its owner over from pages-old", "Making a token for pages-old, as OLD_TOKEN", "step 200", "Revoking the token on pages-new", "Revoking the token on pages-old"].map((line) => run.out.indexOf(line));
    expect(said).toEqual([...said].sort((a, b) => a - b));
    expect(said).not.toContain(-1);
    expect(run.out.match(/Revoked migration token/g)).toHaveLength(2);
    expect(await live()).toEqual(before);
  });
});
