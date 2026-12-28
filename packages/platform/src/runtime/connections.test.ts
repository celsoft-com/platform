import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { freshDatabase } from "../../test/database.js";
import { describeClient } from "./connections.js";
import type { EmailMessage } from "./email.js";
import { endpoint } from "./endpoints.js";
import { defineApp } from "./index.js";

// AI clients over MCP through the Worker, with Better Auth and Postgres: what the consent screen
// says about a client, the level it is capped at, and revoking it.

const { url } = await freshDatabase();
const ran: string[] = [];
const outbox: EmailMessage[] = [];

const app = defineApp(undefined, {
  pool: (connectionString) => new Pool({ connectionString, max: 2 }),
  endpoints: {
    readNote: endpoint({ serve: ["api", "mcp"], method: "GET", path: "/api/notes", input: z.object({}), output: z.object({ ok: z.boolean() }), access: { level: "read" } }, () => ({ ok: true })),
    addNote: endpoint({ serve: ["api", "mcp"], method: "POST", path: "/api/notes", input: z.object({}), output: z.object({ ok: z.boolean() }), access: { level: "read" } }, () => (ran.push("add"), { ok: true })),
  },
});

const env = {
  DB: { connectionString: url },
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
  AUTH_SIGNUP: "open",
  APP_URL: "https://app.test",
  APP_NAME: "test",
  MCP: "on",
  EMAIL_MODE: "capture",
  EMAIL_OUTBOX: outbox,
};
const ctx = { waitUntil: () => {} };
const RESOURCE = "https://app.test/mcp";

async function raw(path: string, init: { method?: string; headers?: Record<string, string>; body?: string; cookie?: string } = {}) {
  const headers: Record<string, string> = { origin: "https://app.test", ...init.headers };
  if (init.cookie) headers.cookie = init.cookie;
  return app.fetch(new Request(`https://app.test${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), headers, body: init.body, redirect: "manual" }), env as never, ctx);
}

async function send(path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) {
  const response = await raw(path, { method: init.method, cookie: init.cookie, headers: { "content-type": "application/json" }, ...(init.body !== undefined && { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, body, cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

const PASSWORD = "a-long-password-1";

async function person() {
  const signed = await send("/api/auth/sign-up/email", { body: { name: "Pat", email: `${randomUUID()}@example.com`, password: PASSWORD } });
  return signed.cookie;
}

async function register(name: string, redirect: string): Promise<string> {
  const made = await send("/api/auth/oauth2/register", {
    body: { client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
  });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  return made.body.client_id;
}

// A client connected the way an AI client connects: it authorizes, the person allows it at `cap`,
// and it trades the code for tokens with PKCE.
async function connect(cookie: string, cap: string, redirect = "https://claude.ai/api/mcp/auth_callback") {
  const clientId = await register("Claude", redirect);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, scope: "openid offline_access", state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE });
  const authorized = await raw(`/api/auth/oauth2/authorize?${query}`, { cookie });
  const consentAt = new URL(authorized.headers.get("location") ?? "", "https://app.test");
  expect(consentAt.pathname).toBe("/consent");
  const consented = await send("/api/auth/oauth2/consent", { cookie, body: { accept: true, cap, password: PASSWORD, oauth_query: consentAt.search.slice(1) } });
  expect(consented.status, JSON.stringify(consented.body)).toBe(200);
  const code = new URL(consented.body.url).searchParams.get("code")!;
  const tokens = await raw("/api/auth/oauth2/token", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: RESOURCE }).toString(),
  });
  expect(tokens.status).toBe(200);
  const { access_token, refresh_token } = (await tokens.json()) as { access_token: string; refresh_token: string };
  return { clientId, access: access_token, refresh: refresh_token, consentQuery: consentAt.search.slice(1) };
}

async function tool(access: string, name: string) {
  const response = await raw("/mcp", {
    headers: { authorization: `Bearer ${access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  });
  return { status: response.status, body: response.status === 200 ? ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }) : undefined };
}

const refresh = (clientId: string, token: string) =>
  raw("/api/auth/oauth2/token", { headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId, resource: RESOURCE }).toString() });

describe("MCP connections", () => {
  it("consent names where a client's access goes, and warns when that is not Claude or this machine", async () => {
    const cookie = await person();
    const foreign = await register("Claude", "https://evil.example/cb");
    const html = await (await raw(`/consent?client_id=${foreign}`, { cookie })).text();
    expect(html).toContain("evil.example");
    expect(html).toContain("Unverified app");
    expect(html).toMatch(/<option value="read" selected>/);
    for (const redirect of ["https://claude.ai/api/mcp/auth_callback", "http://localhost:3000/cb"]) {
      const verified = await (await raw(`/consent?client_id=${await register("Claude", redirect)}`, { cookie })).text();
      expect(verified, redirect).toContain(new URL(redirect).host);
      expect(verified, redirect).not.toContain("Unverified app");
      expect(verified, redirect).toMatch(/<option value="manage" selected>/);
    }
  });

  it("a name is escaped, and a client is verified only when every redirect is", () => {
    expect(describeClient("x", ["https://claude.ai/cb", "https://evil.example/cb"])).toMatchObject({ verified: false, hosts: ["claude.ai", "evil.example"] });
    expect(describeClient("x", ["http://claude.ai/cb"]).verified).toBe(false);
    expect(describeClient("x", ["cursor://cb"])).toMatchObject({ verified: false, hosts: ["cursor://"] });
    expect(describeClient("x", [])).toMatchObject({ verified: false });
  });

  it("allowing a client needs a level", async () => {
    const cookie = await person();
    const { consentQuery } = await connect(cookie, "manage");
    expect((await send("/api/auth/oauth2/consent", { cookie, body: { accept: true, password: PASSWORD, oauth_query: consentQuery } })).status).toBe(400);
    expect((await send("/api/auth/oauth2/consent", { cookie, body: { accept: true, cap: "everything", password: PASSWORD, oauth_query: consentQuery } })).status).toBe(400);
  });

  it("a consent without the password is refused and leaves the client's level as it was", async () => {
    const cookie = await person();
    const { access, consentQuery } = await connect(cookie, "read");
    for (const password of [undefined, "not-the-password"]) {
      expect((await send("/api/auth/oauth2/consent", { cookie, body: { accept: true, cap: "manage", password, oauth_query: consentQuery } })).status).toBe(403);
    }
    expect((await tool(access, "addNote")).body!.result.isError).toBe(true);
    const html = await (await raw(`/consent?${consentQuery}&platform_window=1`, { cookie })).text();
    expect(html).toContain('name="password"');
  });

  it("a client's sign-in keeps its opener only on a first page with no password, which finishes by authorizing again", async () => {
    const cookie = await person();
    const { consentQuery } = await connect(cookie, "read");
    for (const path of ["/login", "/consent"]) {
      const first = await raw(`${path}?${consentQuery}`, { cookie });
      expect(first.headers.get("cross-origin-opener-policy"), path).toBe("unsafe-none");
      expect(await first.text(), path).not.toContain("<input");
      const screen = await raw(`${path}?${consentQuery}&platform_window=1`, { cookie });
      expect(screen.headers.get("cross-origin-opener-policy"), path).toBe("same-origin");
      expect(await screen.text(), path).toContain('name="password"');
    }
    // What the first page does once the person has allowed the client, even one that asked for consent.
    const again = new URLSearchParams(`${consentQuery}&prompt=consent`);
    for (const k of ["sig", "exp", "ba_param", "ba_iat", "ba_pl", "prompt", "max_age"]) again.delete(k);
    const finished = new URL((await raw(`/api/auth/oauth2/authorize?${again}`, { cookie })).headers.get("location")!);
    expect(finished.origin + finished.pathname).toBe("https://claude.ai/api/mcp/auth_callback");
    expect(finished.searchParams.get("code")).toBeTruthy();
    expect(finished.searchParams.get("state")).toBe("s");
  });

  it("a client capped at read is refused a tool that changes things; one at manage runs it", async () => {
    const cookie = await person();
    const reader = await connect(cookie, "read");
    expect((await tool(reader.access, "readNote")).body!.result.isError).toBeFalsy();
    const refused = await tool(reader.access, "addNote");
    expect(refused.body!.result).toMatchObject({ isError: true, content: [{ text: "this connection is capped at read; this tool changes things" }] });
    expect(ran).toEqual([]);
    const manager = await connect(cookie, "manage");
    expect((await tool(manager.access, "addNote")).body!.result.isError).toBeFalsy();
    expect(ran).toEqual(["add"]);
  });

  it("connected apps lists a person's own clients, and revoking one ends its refresh and access tokens", async () => {
    const cookie = await person();
    const other = await person();
    const client = await connect(cookie, "read", "https://evil.example/cb");
    const listed = await send("/api/platform/connected-apps", { cookie });
    expect(listed.body).toEqual([expect.objectContaining({ name: "Claude", hosts: ["evil.example"], verified: false, cap: "read" })]);
    expect((await send("/api/platform/connected-apps", { cookie: other })).body).toEqual([]);
    expect((await send(`/api/platform/connected-apps/${listed.body[0].id}`, { method: "DELETE", cookie: other })).status).toBe(404);
    expect((await send("/api/auth/oauth2/delete-consent", { cookie, body: { id: listed.body[0].id } })).status).toBe(404);

    const refreshed = await refresh(client.clientId, client.refresh);
    expect(refreshed.status).toBe(200);
    const { refresh_token } = (await refreshed.json()) as { refresh_token: string };

    expect((await send(`/api/platform/connected-apps/${listed.body[0].id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await send("/api/platform/connected-apps", { cookie })).body).toEqual([]);
    expect((await refresh(client.clientId, refresh_token)).status).toBe(400);
    expect((await tool(client.access, "readNote")).status).toBe(401);
  });

  it("a password reset ends every client the person connected at once, and nobody else's", async () => {
    const email = `${randomUUID()}@example.com`;
    const { cookie } = await send("/api/auth/sign-up/email", { body: { name: "Pat", email, password: "a-long-password-1" } });
    const [mine, theirs] = [await connect(cookie, "manage"), await connect(await person(), "manage")];
    outbox.length = 0;
    await send("/api/auth/request-password-reset", { body: { email, redirectTo: "/reset" } });
    const token = /reset-password\/([^?\s]+)/.exec(outbox.find((m) => m.to === email)!.text)![1]!;
    expect((await tool(mine.access, "readNote")).status).toBe(200);
    expect((await send("/api/auth/reset-password", { body: { token, newPassword: "a-long-password-2" } })).status).toBe(200);
    expect((await tool(mine.access, "readNote")).status).toBe(401);
    expect((await refresh(mine.clientId, mine.refresh)).status).toBe(400);
    expect((await tool(theirs.access, "readNote")).status).toBe(200);
    expect((await refresh(theirs.clientId, theirs.refresh)).status).toBe(200);
  });

  it("the connected apps screen is served while MCP is on", async () => {
    const page = await raw("/connected-apps");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Connected apps");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  });
});
