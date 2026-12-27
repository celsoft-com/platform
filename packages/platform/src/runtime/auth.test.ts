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

async function post(path: string, body: unknown) {
  const response = await app.fetch(new Request(`https://app.test/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "https://app.test" }, body: JSON.stringify(body) }), env as never, { waitUntil: () => {} });
  return { status: response.status, body: (await response.json()) as any };
}

const OLD = "a-long-password-1";
const NEW = "a-long-password-2";

async function person() {
  const email = `${randomUUID()}@example.com`;
  const { body } = await post("/sign-up/email", { name: "Pat", email, password: OLD });
  return { email, id: body.user.id as string };
}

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

  it("leaves the person's API tokens working, as the reset screen says", async () => {
    const { email, id } = await person();
    await pool.query("insert into apikey (reference_id, key, metadata) values ($1, $2, $3)", [id, createHash("sha256").update(`pat_${id}`).digest("base64url"), JSON.stringify({ cap: "read" })]);
    expect((await post("/reset-password", { token: await resetToken(email), newPassword: NEW })).status).toBe(200);
    const get = async (path: string, headers = {}) => (await app.fetch(new Request(`https://app.test${path}`, { headers }), env as never, { waitUntil: () => {} })).text();
    expect(JSON.parse(await get("/api/platform/caller", { authorization: `Bearer pat_${id}` }))).toMatchObject({ user: { email } });
    expect(await get("/reset?token=t")).toContain("Your API tokens keep working");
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
