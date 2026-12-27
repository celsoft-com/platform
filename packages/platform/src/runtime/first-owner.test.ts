import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../../test/database.js";
import { defineApp } from "./index.js";
import { INVITE_ONLY } from "./invites.js";

// Who becomes a new app's owner: see docs/design.md, Auth, First owner. Each scenario has a database
// of its own, so its first sign-up is the app's first account.

const app = defineApp(undefined, { pool: (connectionString) => new Pool({ connectionString, max: 2 }) });
const ctx = { waitUntil: () => {} };
const OWNER = "boss@example.com";
const address = () => `${randomUUID()}@example.com`;

function client(url: string, base: Record<string, unknown>) {
  async function send(path: string, init: { body?: unknown; env?: Record<string, unknown> } = {}) {
    const headers = { "content-type": "application/json", origin: "https://app.test" };
    const env = { DB: { connectionString: url }, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret", APP_URL: "https://app.test", APP_NAME: "test", ...base, ...init.env };
    const response = await app.fetch(new Request(`https://app.test${path}`, { method: init.body !== undefined ? "POST" : "GET", headers, redirect: "manual", ...(init.body !== undefined && { body: JSON.stringify(init.body) }) }), env as never, ctx);
    const text = await response.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: response.status, body, location: response.headers.get("location") };
  }
  const signUp = (email: string, env?: Record<string, unknown>) => send("/api/auth/sign-up/email", { body: { name: "Pat", email, password: "a-long-password-1" }, env });
  return { send, signUp };
}

const roleOf = async (pool: Pool, email: string) => (await pool.query(`select role from "user" where email = $1`, [email.toLowerCase()])).rows[0]?.role;

// An app that confirms addresses emails through Resend; these catch the links it sends.
function resend() {
  const sent: { to: string; text: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "sent" });
  });
  return (to: string) => new URL(sent.filter((m) => m.to === to).at(-1)!.text.match(/https:\S+/)![0]);
}
afterEach(() => vi.restoreAllMocks());

const named = await freshDatabase();
const confirmed = await freshDatabase();
const unnamed = await freshDatabase();
const orphaned = await freshDatabase();
const ownerless = await freshDatabase();

describe("First owner", () => {
  it("O1: with an owner address named, any other address is refused until the owner exists, even with sign-up open; the owner signs up in any case", async () => {
    const { signUp } = client(named.url, { EMAIL_MODE: "capture", AUTH_OWNER: OWNER });
    expect(await signUp(address())).toMatchObject({ status: 403, body: { message: INVITE_ONLY } });
    expect((await signUp(address(), { AUTH_SIGNUP: "open" })).status).toBe(403);
    const made = await signUp(OWNER.toUpperCase());
    expect(made.status).toBe(200);
    expect(made.body.user.role).toBe("owner");
    expect((await signUp(address(), { AUTH_SIGNUP: "open" })).status).toBe(200);
  });

  it("O2: where addresses are confirmed, the owner is made on confirming, not on signing up, and a refused address, answered as if it worked, makes no account", async () => {
    const link = resend();
    const { send, signUp } = client(confirmed.url, { EMAIL_MODE: "send", EMAIL_API_KEY: "re_test", EMAIL_FROM: "noreply@app.test", AUTH_OWNER: OWNER });
    const stranger = address();
    expect((await signUp(stranger, { AUTH_SIGNUP: "open" })).status).toBe(200);
    expect(await roleOf(confirmed.pool, stranger)).toBeUndefined();
    expect((await signUp(OWNER)).status).toBe(200);
    expect(await roleOf(confirmed.pool, OWNER)).toBe("user");
    expect((await signUp(stranger, { AUTH_SIGNUP: "open" })).status).toBe(200);
    expect(await roleOf(confirmed.pool, stranger)).toBeUndefined();
    const url = link(OWNER);
    const done = await send(`${url.pathname}${url.search}`);
    expect(await roleOf(confirmed.pool, OWNER)).toBe("owner");
    const token = new URL(done.location!, url).searchParams.get("token");
    expect((await send("/api/auth/reset-password", { body: { newPassword: "the-owners-password", token } })).status).toBe(200);
    expect((await send("/api/auth/sign-in/email", { body: { email: OWNER, password: "the-owners-password" } })).body.user.role).toBe("owner");
  });

  it("O3: with no owner address named, the first account becomes owner only if it is still the only one when its address is confirmed", async () => {
    const link = resend();
    const { send, signUp } = client(unnamed.url, { EMAIL_MODE: "send", EMAIL_API_KEY: "re_test", EMAIL_FROM: "noreply@app.test", AUTH_SIGNUP: "open" });
    const [first, second] = [address(), address()];
    expect((await signUp(first)).status).toBe(200);
    expect((await signUp(second)).status).toBe(200);
    const url = link(first);
    await send(`${url.pathname}${url.search}`);
    expect(await roleOf(unnamed.pool, first)).toBe("user");
  });

  it("O4: once an owner is gone, a new account never becomes owner", async () => {
    const { signUp } = client(orphaned.url, { EMAIL_MODE: "capture", AUTH_SIGNUP: "open" });
    const first = address();
    expect((await signUp(first)).body.user.role).toBe("owner");
    expect((await signUp(address())).status).toBe(200);
    await orphaned.pool.query(`delete from "user" where email = $1`, [first]);
    const late = address();
    expect((await signUp(late)).body.user.role).toBe("user");
  });

  it("O5: an app that had accounts but no owner before an owner address was named keeps its own sign-up rules", async () => {
    const { signUp } = client(ownerless.url, { EMAIL_MODE: "capture", AUTH_SIGNUP: "open" });
    const first = address();
    expect((await signUp(first)).status).toBe(200);
    await ownerless.pool.query(`update "user" set role = 'user' where email = $1`, [first]);
    const guest = address();
    expect((await signUp(guest, { AUTH_OWNER: OWNER })).status).toBe(200);
    expect(await roleOf(ownerless.pool, guest)).toBe("user");
    expect((await signUp(address(), { AUTH_OWNER: OWNER, AUTH_SIGNUP: "invite" })).status).toBe(403);
    expect((await signUp(OWNER, { AUTH_OWNER: OWNER, AUTH_SIGNUP: "invite" })).body.user.role).toBe("user");
  });
});
