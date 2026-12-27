import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../../test/database.js";
import { defineApp } from "./index.js";
import { INVITE_ONLY, NOTICES_A_DAY } from "./invites.js";

// Invite-only sign-up through the Worker, with Better Auth and Postgres: see docs/design.md, Auth,
// Signup. The file's database starts empty, so its first sign-up is the app's first account.

const { pool, url } = await freshDatabase();
const uid = () => randomUUID();
const app = defineApp(undefined, { pool: (connectionString) => new Pool({ connectionString, max: 2 }) });
const env = (extra: Record<string, unknown> = {}) => ({
  DB: { connectionString: url },
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
  APP_URL: "https://app.test",
  APP_NAME: "test",
  ACCESS: "on",
  AUTH_ORGANIZATIONS: "on",
  EMAIL_MODE: "capture",
  ...extra,
});
const ctx = { waitUntil: () => {} };

async function send(path: string, init: { method?: string; body?: unknown; cookie?: string; env?: Record<string, unknown> } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", origin: "https://app.test" };
  if (init.cookie) headers.cookie = init.cookie;
  const method = init.method ?? (init.body !== undefined ? "POST" : "GET");
  const response = await app.fetch(new Request(`https://app.test${path}`, { method, headers, ...(init.body !== undefined && { body: JSON.stringify(init.body) }) }), env(init.env) as never, ctx);
  const text = await response.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, body, cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

const signUp = (email: string, extra?: Record<string, unknown>, fields: Record<string, unknown> = {}) => send("/api/auth/sign-up/email", { body: { name: "Pat", email, password: "a-long-password-1", ...fields }, env: extra });
// Invites an address as the owner, and the invitation's token, read from the link it was emailed.
async function invite(email: string, extra: Record<string, unknown> = {}): Promise<{ id: string; token: string; text: string }> {
  const outbox: { text: string }[] = [];
  const made = await send("/api/platform/invites", { cookie: owner, body: { email }, env: { EMAIL_OUTBOX: outbox, ...extra } });
  const text = outbox.at(-1)?.text ?? sentByResend.at(-1)?.text ?? "";
  return { id: made.body.id, token: new URL(text.match(/https:\S+/)![0]).searchParams.get("invite")!, text };
}
// With email on, the app sends through Resend; these are what it sent.
const sentByResend: { to: string; subject: string; text: string }[] = [];
const sending = { EMAIL_MODE: "send", EMAIL_API_KEY: "k", EMAIL_FROM: "app@example.com" };
const address = () => `${uid()}@example.com`;
let owner = "";

describe("Invite-only sign-up", () => {
  it("I1: the first account signs up without an invitation and is the owner; after it, an uninvited address is refused the same way whether or not it has an account", async () => {
    const first = address();
    const made = await signUp(first);
    expect(made.status).toBe(200);
    expect(made.body.user.role).toBe("owner");
    owner = made.cookie;
    expect((await pool.query(`select role from "user" where email = $1`, [first])).rows[0].role).toBe("owner");
    expect((await send("/api/auth/get-session", { cookie: owner })).body.user.role).toBe("owner");
    const stranger = await signUp(address());
    expect(stranger).toMatchObject({ status: 403, body: { message: INVITE_ONLY } });
    expect((await signUp(first)).body).toEqual(stranger.body);
  });

  it("I2: the owner invites an address, which signs up once through the link's token, using the invitation up; inviting again renews it with a new token", async () => {
    const invited = address();
    const first = await invite(invited.toUpperCase());
    expect(first.text).toContain(`/signup?email=${encodeURIComponent(invited)}&invite=`);
    const again = await invite(invited);
    expect(again.id).toBe(first.id);
    expect(again.token).not.toBe(first.token);
    expect((await send("/api/platform/invites", { cookie: owner })).body.map((i: { email: string }) => i.email)).toContain(invited);
    expect((await signUp(invited)).status).toBe(403);
    expect((await signUp(invited, {}, { invite: first.token })).status).toBe(403);
    const made = await signUp(invited, {}, { invite: again.token });
    expect(made.status).toBe(200);
    expect(made.body.user.emailVerified).toBe(true);
    expect((await pool.query(`select 1 from signup_invite where email = $1`, [invited])).rows).toHaveLength(0);
    expect((await pool.query(`select token_hash from signup_invite`)).rows.every((r) => r.token_hash !== again.token)).toBe(true);
  });

  it("I3: an expired or revoked invitation lets no one sign up", async () => {
    const [late, revoked] = [address(), address()];
    const { token } = await invite(late);
    await pool.query(`update signup_invite set expires_at = now() - interval '1 second' where email = $1`, [late]);
    expect((await signUp(late, {}, { invite: token })).status).toBe(403);
    const made = await invite(revoked);
    expect((await send(`/api/platform/invites/${made.id}`, { cookie: owner, method: "DELETE" })).status).toBe(200);
    expect((await signUp(revoked, {}, { invite: made.token })).status).toBe(403);
    expect((await send(`/api/platform/invites/${made.id}`, { cookie: owner, method: "DELETE" })).status).toBe(404);
  });

  it("I4: only the owner and admins invite, list and revoke; signed out is a 401", async () => {
    const plain = address();
    const member = (await signUp(plain, {}, { invite: (await invite(plain)).token })).cookie;
    expect((await send("/api/platform/invites", { cookie: member, body: { email: address() } })).status).toBe(403);
    expect((await send("/api/platform/invites", { cookie: member })).status).toBe(403);
    expect((await send("/api/platform/invites", { body: { email: address() } })).status).toBe(401);
    await pool.query(`update "user" set role = 'admin' where email = $1`, [plain]);
    expect((await send("/api/platform/invites", { cookie: member, body: { email: address() } })).status).toBe(201);
  });

  it("I5: an address that already has an account, or is not an address, cannot be invited", async () => {
    const taken = (await pool.query(`select email from "user" limit 1`)).rows[0].email;
    expect((await send("/api/platform/invites", { cookie: owner, body: { email: taken } })).status).toBe(409);
    expect((await send("/api/platform/invites", { cookie: owner, body: { email: "nope" } })).status).toBe(400);
  });

  it("I6: an open organization invitation, or a share to an address, lets that address sign up", async () => {
    const [joiner, shared] = [address(), address()];
    const org = await send("/api/platform/organizations", { cookie: owner, body: { name: "Crew" } });
    expect((await send(`/api/platform/organizations/${org.body.id}/invitations`, { cookie: owner, body: { email: joiner } })).status).toBeLessThan(300);
    expect((await signUp(joiner)).status).toBe(200);
    const point = `doc-${uid()}`;
    await pool.query(`insert into access_point (id) values ($1)`, [point]);
    await pool.query(`insert into access_grant (point_id, email, level) values ($1, $2, 1)`, [point, shared]);
    expect((await signUp(shared)).status).toBe(200);
  });

  it("I7: with sign-up open, anyone signs up", async () => {
    expect((await signUp(address(), { AUTH_SIGNUP: "open" })).status).toBe(200);
  });

  describe("with email on, so addresses are confirmed", () => {
    beforeEach(() => {
      sentByResend.length = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        expect(String(input)).toBe("https://api.resend.com/emails");
        sentByResend.push(JSON.parse(String(init!.body)));
        return new Response("{}");
      });
    });
    afterEach(() => vi.restoreAllMocks());
    const link = (to: string) => new URL(sentByResend.filter((m) => m.to === to).at(-1)!.text.match(/https:\S+/)![0]);
    const signIn = (email: string, password: string) => send("/api/auth/sign-in/email", { body: { email, password }, env: sending });

    it("I9: a refused sign-up answers like one that worked, and the address is told the app is invite-only", async () => {
      const [stranger, invited, shared] = [address(), address(), address()];
      await invite(invited, sending);
      await pool.query(`insert into access_point (id) values ($1) on conflict do nothing`, ["doc-i9"]);
      await pool.query(`insert into access_grant (point_id, email, level) values ($1, $2, 1)`, ["doc-i9", shared]);
      const answers = await Promise.all([signUp(stranger, sending), signUp(invited, sending), signUp(shared, sending)]);
      for (const a of answers) expect(a.status).toBe(200);
      const shape = (a: { body: { token: unknown; user: Record<string, unknown> } }) => [a.body.token, Object.keys(a.body.user).sort(), a.body.user.role, a.body.user.emailVerified];
      expect(shape(answers[0]!)).toEqual(shape(answers[2]!));
      expect(shape(answers[1]!)).toEqual(shape(answers[2]!));
      expect((await pool.query(`select email from "user" where email = any($1)`, [[stranger, invited, shared]])).rows.map((r) => r.email)).toEqual([shared]);
      expect(sentByResend.find((m) => m.to === stranger)?.subject).toBe("test is invite-only");
      expect(sentByResend.find((m) => m.to === shared)?.subject).toBe("Confirm your email");
    });

    it("I10: a password set before an address is confirmed stops working once it is, and the person confirming chooses their own", async () => {
      const bob = address();
      await pool.query(`insert into access_point (id) values ($1) on conflict do nothing`, ["doc-i10"]);
      await pool.query(`insert into access_grant (point_id, email, level) values ($1, $2, 1)`, ["doc-i10", bob]);
      expect((await send("/api/auth/sign-up/email", { body: { name: "Mallory", email: bob, password: "attackers-password" }, env: sending })).status).toBe(200);
      const confirmation = link(bob);
      const confirmed = await app.fetch(new Request(confirmation, { headers: { origin: "https://app.test" } }), env(sending) as never, ctx);
      expect(confirmed.status).toBe(302);
      expect(confirmed.headers.getSetCookie().join()).not.toContain("session_token=");
      const reset = new URL(confirmed.headers.get("location")!, "https://app.test");
      expect(reset.pathname).toBe("/reset");
      expect(reset.searchParams.get("confirmed")).toBe("1");
      expect((await signIn(bob, "attackers-password")).status).toBe(401);
      expect((await send("/api/auth/reset-password", { body: { newPassword: "bobs-own-password", token: reset.searchParams.get("token") }, env: sending })).status).toBe(200);
      expect((await signIn(bob, "attackers-password")).status).toBe(401);
      expect((await signIn(bob, "bobs-own-password")).status).toBe(200);
    });

    it("I11: an invitation's own link proves the address, so its sign-up keeps its password and needs no confirmation", async () => {
      const invited = address();
      const { token } = await invite(invited, sending);
      sentByResend.length = 0;
      const made = await signUp(invited, sending, { invite: token });
      expect(made.body.user.emailVerified).toBe(true);
      expect(sentByResend).toEqual([]);
      expect((await signIn(invited, "a-long-password-1")).status).toBe(200);
    });

    describe("what an uninvited sign-up mails", () => {
      const notices = () => sentByResend.filter((m) => m.subject === "test is invite-only");
      const shape = (a: { status: number; body: { token: unknown; user: Record<string, unknown> } }) => [a.status, a.body.token, Object.keys(a.body.user).sort()];
      beforeEach(() => pool.query("delete from verification"));

      it("I12: an address is told once, however often it is tried and however it is spelled", async () => {
        const stranger = address();
        const first = await signUp(stranger, sending);
        const again = await Promise.all([signUp(stranger, sending), signUp(stranger.toUpperCase(), sending)]);
        for (const a of again) expect(shape(a)).toEqual(shape(first));
        expect(notices().map((m) => m.to)).toEqual([stranger]);
        await pool.query("update verification set expires_at = now() - interval '1 second', created_at = now() - interval '31 days'");
        await signUp(stranger, sending);
        expect(notices()).toHaveLength(2);
      });

      it("I13: past the day's ceiling no stranger is mailed, the answer is the same, and a password reset is still sent", async () => {
        const answers = await Promise.all(Array.from({ length: NOTICES_A_DAY + 5 }, () => signUp(address(), sending)));
        for (const a of answers) expect(shape(a)).toEqual(shape(answers[0]!));
        expect(answers[0]!.status).toBe(200);
        expect(notices()).toHaveLength(NOTICES_A_DAY);
        const member = (await pool.query(`select email from "user" where role = 'owner'`)).rows[0].email;
        expect((await send("/api/auth/request-password-reset", { body: { email: member }, env: sending })).status).toBe(200);
        expect(sentByResend.filter((m) => m.to === member).map((m) => m.subject)).toEqual(["Reset your password"]);
      });

      it("I14: a notice that fails to send answers the same", async () => {
        const sent = await signUp(address(), sending);
        vi.mocked(globalThis.fetch).mockImplementation(async () => new Response("quota", { status: 429 }));
        vi.spyOn(console, "error").mockImplementation(() => {});
        expect(shape(await signUp(address(), sending))).toEqual(shape(sent));
      });
    });
  });

  it("I12: on a preview, capturing email, a sign-up gets no session before its address is confirmed, and the log holds no link", async () => {
    const shared = address();
    await pool.query(`insert into access_point (id) values ($1) on conflict do nothing`, ["doc-i12"]);
    await pool.query(`insert into access_grant (point_id, email, level) values ($1, $2, 1)`, ["doc-i12", shared]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const made = await signUp(shared, { DEPLOY_TARGET: "preview", BETTER_AUTH_SECRET: "preview-secret-preview-secret-1234" });
    const captured = () => log.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.includes(shared));
    const lines = await vi.waitFor(() => (expect(captured()).not.toEqual([]), captured())).finally(() => log.mockRestore());
    expect(made.status).toBe(200);
    expect(made.body.token).toBeNull();
    expect(made.cookie).not.toContain("session_token");
    expect(lines).toEqual([`[email captured] to=${shared} subject="Confirm your email"`]);
  });

  it("I8: the invitations screen is served, and sign-up fills in the invited address", async () => {
    const screen = await send("/invites");
    expect(screen.status).toBe(200);
    expect(screen.body).toContain("Invitations");
    expect((await send("/signup")).body).toContain(`params.get("email")`);
  });
});
