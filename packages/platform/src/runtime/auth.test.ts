import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../test/database.js";
import type { EmailMessage } from "./email.js";
import { defineApp } from "./index.js";

// Password resets through the Worker, with Better Auth and Postgres; what one does to connected AI
// clients is in connections.test.ts.

const { pool, url } = await freshDatabase();
const app = defineApp(undefined, { pool: (connectionString) => new Pool({ connectionString, max: 2 }) });
const outbox: EmailMessage[] = [];
const env = { DB: { connectionString: url }, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret", AUTH_SIGNUP: "open", AUTH_API_TOKENS: "on", APP_URL: "https://app.test", APP_NAME: "test", EMAIL_MODE: "capture", EMAIL_OUTBOX: outbox };

async function post(path: string, body: unknown, cookie = "") {
  const response = await app.fetch(new Request(`https://app.test/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "https://app.test", cookie }, body: JSON.stringify(body) }), env as never, { waitUntil: () => {} });
  return { status: response.status, body: (await response.json()) as any, ...(path === "/sign-up/email" && { cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") }) };
}

const visit = (path: string, headers = {}) => app.fetch(new Request(`https://app.test${path}`, { headers }), env as never, { waitUntil: () => {} });
const get = async (path: string) => (await visit(path)).text();

const OLD = "a-long-password-1";
const NEW = "a-long-password-2";

async function person() {
  const email = `${randomUUID()}@example.com`;
  const { body, cookie } = await post("/sign-up/email", { name: "Pat", email, password: OLD });
  return { email, id: body.user.id as string, cookie };
}

async function giveToken(id: string, name: string, expires = "null"): Promise<string> {
  const token = `pat_${name}_${id}`;
  await pool.query(`insert into apikey (reference_id, key, metadata, expires_at) values ($1, $2, $3, ${expires})`, [id, createHash("sha256").update(token).digest("base64url"), JSON.stringify({ cap: "manage" })]);
  return token;
}

const works = async (token: string) => (await visit("/api/platform/caller", { authorization: `Bearer ${token}` })).status;
const box = async (token: string) => (await get(`/reset?token=${token}`)).includes('name="endApiTokens" type="checkbox" checked');

async function resetToken(email: string): Promise<string> {
  outbox.length = 0;
  expect((await post("/request-password-reset", { email, redirectTo: "/reset" })).status).toBe(200);
  return /reset-password\/([^?\s]+)/.exec(outbox.find((m) => m.to === email)!.text)![1]!;
}

const sessions = async (id: string) => (await pool.query("select count(*)::int as n from session where user_id = $1", [id])).rows[0].n as number;

describe("Password reset", () => {
  it("signs out every session of that person, and of nobody else", async () => {
    const [ann, bob] = [await person(), await person()];
    await post("/sign-in/email", { email: ann.email, password: OLD });
    expect(await sessions(ann.id)).toBe(2);
    expect((await post("/reset-password", { token: await resetToken(ann.email), newPassword: NEW })).status).toBe(200);
    expect(await sessions(ann.id)).toBe(0);
    expect(await sessions(bob.id)).toBe(1);
    expect((await post("/sign-in/email", { email: ann.email, password: OLD })).status).toBe(401);
    expect((await post("/sign-in/email", { email: ann.email, password: NEW })).status).toBe(200);
  });

  describe("and the person's API tokens", () => {
    it("offers to end the ones that work once the link is good, and only then", async () => {
      const { email, id } = await person();
      expect(await box(await resetToken(email))).toBe(false);
      await giveToken(id, "expired", "now() - interval '1 day'");
      expect(await box(await resetToken(email))).toBe(false);
      await giveToken(id, "a");
      const token = await resetToken(email);
      expect(await get(`/reset?token=${token}`)).toContain("Also end my API token<");
      await giveToken(id, "b");
      expect(await get(`/reset?token=${token}`)).toContain("Also end my 2 API tokens<");
      expect(await box("not-a-token")).toBe(false);
      expect(await box("")).toBe(false);
      await pool.query("update verification set expires_at = now() - interval '1 minute' where value = $1", [id]);
      expect(await box(token)).toBe(false);
    });

    it.each([
      ["asked to", { endApiTokens: true }],
      ["called without the choice", {}],
      ["sent a choice that is no plain false", { endApiTokens: "false" }],
    ])("ends them when %s, and says so", async (_, choice) => {
      const [ann, bob] = [await person(), await person()];
      const [a, b, bobs] = [await giveToken(ann.id, "a"), await giveToken(ann.id, "b"), await giveToken(bob.id, "a")];
      await giveToken(ann.id, "expired", "now() - interval '1 day'");
      const reset = await post("/reset-password", { token: await resetToken(ann.email), newPassword: NEW, ...choice });
      expect(reset).toEqual({ status: 200, body: { status: true, apiTokens: { ended: 2, kept: 0 } } });
      expect([await works(a), await works(b), await works(bobs)]).toEqual([401, 401, 200]);
    });

    it("keeps them when told to, and says so", async () => {
      const { email, id } = await person();
      const token = await giveToken(id, "a");
      const reset = await post("/reset-password", { token: await resetToken(email), newPassword: NEW, endApiTokens: false });
      expect(reset.body).toEqual({ status: true, apiTokens: { ended: 0, kept: 1 } });
      expect(await works(token)).toBe(200);
    });

    it("leaves them alone when the reset is refused", async () => {
      const { email, id } = await person();
      const token = await giveToken(id, "a");
      const link = await resetToken(email);
      expect((await post("/reset-password", { token: link, newPassword: "short" })).status).toBe(400);
      expect((await post("/reset-password", { token: "not-a-token", newPassword: NEW })).status).toBe(400);
      expect(await works(token)).toBe(200);
    });

    it("a signed-in change ends them only when asked, and says either way", async () => {
      const { id, cookie } = await person();
      const token = await giveToken(id, "a");
      const change = (currentPassword: string, newPassword: string, more = {}) => post("/change-password", { currentPassword, newPassword, ...more }, cookie);
      expect((await change(OLD, NEW)).body).toMatchObject({ user: { id }, apiTokens: { ended: 0, kept: 1 } });
      expect((await change("not-the-password", OLD, { endApiTokens: true })).status).toBe(400);
      expect(await works(token)).toBe(200);
      expect((await change(NEW, OLD, { endApiTokens: true })).body).toMatchObject({ user: { id }, apiTokens: { ended: 1, kept: 0 } });
      expect(await works(token)).toBe(401);
    });
  });

  it("keeps its token only as a hash, which itself resets nothing, and takes the token once", async () => {
    const { email } = await person();
    const token = await resetToken(email);
    const stored = (await pool.query("select identifier from verification")).rows.map((r) => r.identifier as string);
    expect(stored.length).toBeGreaterThan(0);
    for (const identifier of stored) {
      expect(identifier).not.toContain(token);
      expect(identifier).not.toContain("reset-password");
      expect((await post("/reset-password", { token: identifier, newPassword: NEW })).status).toBe(400);
    }
    expect((await post("/reset-password", { token, newPassword: NEW })).status).toBe(200);
    expect((await post("/reset-password", { token, newPassword: OLD })).status).toBe(400);
  });
});
