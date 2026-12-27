import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../test/database.js";
import type { EmailMessage } from "./email.js";
import { defineApp } from "./index.js";

// What the platform checks in front of Better Auth: rate limits, the admin routes, and where a
// reset link leads. The file's database starts empty, so its first sign-up is the app's owner.

const { pool, url } = await freshDatabase();
const app = defineApp(undefined, { pool: (connectionString) => new Pool({ connectionString, max: 2 }) });
const outbox: EmailMessage[] = [];

// Stands in for a Workers rate limiting binding: `limit` posts a minute per key.
function limiter(limit: number) {
  const counts = new Map<string, number>();
  return {
    limit: async ({ key }: { key: string }) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { success: counts.get(key)! <= limit };
    },
  };
}

const env = (extra: Record<string, unknown> = {}) => ({
  DB: { connectionString: url },
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
  APP_URL: "https://app.test",
  APP_NAME: "test",
  AUTH_SIGNUP: "open",
  EMAIL_MODE: "capture",
  EMAIL_OUTBOX: outbox,
  ...extra,
});

async function send(path: string, body: unknown, options: { cookie?: string; ip?: string; env?: Record<string, unknown> } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", origin: "https://app.test", "cf-connecting-ip": options.ip ?? "192.0.2.1" };
  if (options.cookie) headers.cookie = options.cookie;
  const response = await app.fetch(new Request(`https://app.test${path}`, { method: "POST", headers, body: JSON.stringify(body) }), env(options.env) as never, { waitUntil: () => {} });
  return { status: response.status, cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

const address = () => `${randomUUID()}@example.com`;
const PASSWORD = "a-long-password-1";

async function signUp(email = address()) {
  const made = await send("/api/auth/sign-up/email", { name: "Pat", email, password: PASSWORD });
  expect(made.status).toBe(200);
  const [row] = (await pool.query(`select id from "user" where email = $1`, [email])).rows;
  return { id: row.id as string, email, cookie: made.cookie };
}

const owner = await signUp();
const admin = await signUp();
await pool.query(`update "user" set role = 'admin' where id = $1`, [admin.id]);
const someone = await signUp();
const roleOf = async (id: string) => (await pool.query(`select role from "user" where id = $1`, [id])).rows[0].role;

describe("auth rate limits", () => {
  it("ten failed sign-ins from one address leave a sign-in from another to the right password", async () => {
    const limits = { AUTH_LIMIT: limiter(10), AUTH_CLIENT_LIMIT: limiter(100) };
    for (let i = 0; i < 10; i++) expect((await send("/api/auth/sign-in/email", { email: owner.email, password: "wrong-password" }, { ip: "198.51.100.1", env: limits })).status).toBe(401);
    expect((await send("/api/auth/sign-in/email", { email: owner.email, password: "wrong-password" }, { ip: "198.51.100.1", env: limits })).status).toBe(429);
    expect((await send("/api/auth/sign-in/email", { email: owner.email, password: PASSWORD }, { ip: "198.51.100.2", env: limits })).status).toBe(200);
  });

  it("password guesses from one IPv6 network count as one client's, whichever address sends each", async () => {
    const limits = { AUTH_LIMIT: limiter(10), AUTH_CLIENT_LIMIT: limiter(100) };
    const guess = async (ip: string) => (await send("/api/auth/sign-in/email", { email: owner.email, password: "wrong-password" }, { ip, env: limits })).status;
    const answers: number[] = [];
    for (let i = 1; i <= 150; i++) answers.push(await guess(`2001:db8:1:2::${i.toString(16)}`));
    expect(answers).toEqual([...Array(10).fill(401), ...Array(140).fill(429)]);
    expect(await guess("2001:db8:1:2:a:b:c:d")).toBe(429);
    expect(await guess("2001:db8:1:3::1")).toBe(401);
  }, 30_000);

  it("one IPv6 network has one ceiling across every account it tries", async () => {
    const limits = { AUTH_LIMIT: limiter(10), AUTH_CLIENT_LIMIT: limiter(3) };
    const guess = async (ip: string) => (await send("/api/auth/sign-in/email", { email: address(), password: "x-password" }, { ip, env: limits })).status;
    for (let i = 1; i <= 3; i++) expect(await guess(`2001:db8::${i}`)).toBe(401);
    expect(await guess("2001:db8:0:0:9::1")).toBe(429);
    expect(await guess("2001:db8:0:1::1")).toBe(401);
  });

  it("one address has a ceiling across every account it tries", async () => {
    const limits = { AUTH_LIMIT: limiter(10), AUTH_CLIENT_LIMIT: limiter(3) };
    for (let i = 0; i < 3; i++) expect((await send("/api/auth/sign-in/email", { email: address(), password: "x-password" }, { ip: "198.51.100.3", env: limits })).status).toBe(401);
    expect((await send("/api/auth/sign-in/email", { email: address(), password: "x-password" }, { ip: "198.51.100.3", env: limits })).status).toBe(429);
  });

  it("the eleventh request for confirmation mail to one address in a minute is refused, from any client", async () => {
    const limits = { AUTH_LIMIT: limiter(10) };
    const { email } = someone;
    for (let i = 0; i < 10; i++) expect((await send("/api/auth/send-verification-email", { email }, { ip: `203.0.113.${i}`, env: limits })).status).not.toBe(429);
    expect((await send("/api/auth/send-verification-email", { email }, { ip: "203.0.113.99", env: limits })).status).toBe(429);
  }, 30_000);

  it("mail to one address is capped whatever sends it", async () => {
    // An app of its own, since an app keeps the email it first had, as a Worker keeps its bindings.
    const capped = defineApp(undefined, { pool: (connectionString) => new Pool({ connectionString, max: 2 }) });
    const limits = env({ AUTH_LIMIT: limiter(2) });
    const before = outbox.length;
    for (let i = 0; i < 4; i++) {
      const request = new Request("https://app.test/api/auth/request-password-reset", { method: "POST", headers: { "content-type": "application/json", origin: "https://app.test", "cf-connecting-ip": `203.0.114.${i}` }, body: JSON.stringify({ email: someone.email }) });
      expect((await capped.fetch(request, limits as never, { waitUntil: () => {} })).status).toBe(200);
    }
    expect(outbox.slice(before).filter((m) => m.to === someone.email)).toHaveLength(2);
  });
});

describe("Better Auth's admin routes", () => {
  it("are closed to an admin and an owner alike", async () => {
    for (const { cookie } of [admin, owner]) {
      expect((await send("/api/auth/admin/set-role", { userId: someone.id, role: "admin" }, { cookie })).status).toBe(404);
      expect((await send("/api/auth/admin/set-user-password", { userId: owner.id, newPassword: "taken-over-1" }, { cookie })).status).toBe(404);
      expect((await send("/api/auth/admin/impersonate-user", { userId: owner.id }, { cookie })).status).toBe(404);
    }
    expect(await roleOf(someone.id)).toBe("user");
    expect((await send("/api/auth/sign-in/email", { email: owner.email, password: PASSWORD })).status).toBe(200);
  });
});

describe("password reset", () => {
  it("the link always leads to the reset screen, whatever redirectTo asked for", async () => {
    const before = outbox.length;
    await send("/api/auth/request-password-reset", { email: someone.email, redirectTo: "https://evil.example/steal" });
    await send("/api/auth/request-password-reset", { email: someone.email, redirectTo: "/old/%2Fevil.example" });
    const links = outbox.slice(before).map((m) => new URL(/https:\/\/\S+/.exec(m.text)![0]).searchParams.get("callbackURL"));
    expect(links).toEqual([`/reset?email=${encodeURIComponent(someone.email)}`, `/reset?email=${encodeURIComponent(someone.email)}`]);
  });
});

describe("plain HTML forms", () => {
  const form = async (path: string, fields: Record<string, string>, cookie: string) => {
    const headers = { origin: "https://app.test", cookie, "sec-fetch-mode": "navigate", "sec-fetch-site": "same-origin" };
    return app.fetch(new Request(`https://app.test${path}`, { method: "POST", headers, body: new URLSearchParams(fields) }), env() as never, { waitUntil: () => {} });
  };

  it("sign someone in and up, even over a session", async () => {
    expect((await form("/api/auth/sign-in/email", { email: owner.email, password: PASSWORD }, someone.cookie)).status).toBe(200);
    expect((await form("/api/auth/sign-up/email", { name: "Sam", email: address(), password: PASSWORD }, someone.cookie)).status).toBe(200);
  });

  it("reach no other auth or platform route", async () => {
    const { cookie } = await signUp();
    for (const path of ["/api/auth/sign-out", "/api/auth/revoke-sessions", "/api/platform/invites"]) expect((await form(path, {}, cookie)).status, path).toBe(403);
    const session = await app.fetch(new Request("https://app.test/api/auth/get-session", { headers: { cookie } }), env() as never, { waitUntil: () => {} });
    expect(await session.json()).toMatchObject({ user: { name: "Pat" } });
  });
});
