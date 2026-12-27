// The instance as an MCP connector: claude.ai, or any MCP client, adds https://<instance>/mcp and signs
// in through an OAuth server of the instance's own, whose sign-in page is /admin/connect behind
// Cloudflare Access. The signed-in admin approves, and the client's token is an agent key (agents.ts),
// acting as that admin, in their role, while they still are one. Anyone may register a client under
// any name, so a sign-in sends its code back only to a callback on the list the super admin keeps.
// docs/design.md section 16, item 22.

import { base64url, bytes, connect, namesake, renew } from "./agents.ts";
import type { AppStore } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import { ADMIN_PATH, type InstanceRecord, type Store, type Viewer } from "./setup.ts";

export const MCP_PATH = "/mcp";
export const CONNECT_PATH = `${ADMIN_PATH}/connect`;
export const REGISTER_PATH = "/oauth/register";
export const TOKEN_PATH = "/oauth/token";
const PROTECTED_RESOURCE = "/.well-known/oauth-protected-resource";
const AUTHORIZATION_SERVER = "/.well-known/oauth-authorization-server";
const CODE_LIFE = 10 * 60 * 1000;
const MAX_REDIRECTS = 5;
const MAX_CALLBACKS = 20;
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

// claude.ai's and claude.com's connector callbacks, and programs on the person's own machine.
export const DEFAULT_CALLBACKS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback", "http://localhost", "http://127.0.0.1", "http://[::1]"];
export const callbacks = (record: InstanceRecord) => record.callbacks ?? DEFAULT_CALLBACKS;

export const resource = (host: string) => `https://${host}${MCP_PATH}`;

// An OAuth error, answered as RFC 6749 says, for the client rather than a person.
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// RFC 9728 and RFC 8414: how a client finds out where to sign in.
export function discovery(pathname: string, host: string): Record<string, unknown> | undefined {
  const origin = `https://${host}`;
  if (pathname === PROTECTED_RESOURCE || pathname === `${PROTECTED_RESOURCE}${MCP_PATH}`) {
    return { resource: resource(host), authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: `Platform Instance at ${host}` };
  }
  if (pathname === AUTHORIZATION_SERVER || pathname === `${AUTHORIZATION_SERVER}${MCP_PATH}`) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}${CONNECT_PATH}`,
      token_endpoint: `${origin}${TOKEN_PATH}`,
      registration_endpoint: `${origin}${REGISTER_PATH}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    };
  }
  return undefined;
}

// What an MCP client gets without a working token: where to find out how to sign in.
export function challenge(host: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32001, message: "Sign in to the instance first." }, id: null },
    { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="https://${host}${PROTECTED_RESOURCE}${MCP_PATH}"` } },
  );
}

interface Client {
  name: string;
  redirects: string[];
}

// The web's own callback, a program on this machine, or an app's private-use scheme (RFC 8252).
function allowedRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") return LOOPBACK.includes(url.hostname);
    return /^[a-z][a-z0-9+-]*\.[a-z0-9+.-]+:$/.test(url.protocol);
  } catch {
    return false;
  }
}

// A callback is on the list when its scheme and host match an entry's, its port too unless on loopback
// (RFC 8252 lets a native app pick any), and its path too unless the entry has none.
export function listedCallback(uri: string, list: string[]): boolean {
  const url = new URL(uri);
  return list.some((entry) => {
    const allowed = new URL(entry);
    const anyPort = LOOPBACK.includes(allowed.hostname) && !allowed.port;
    const anyPath = allowed.pathname === "/" || allowed.pathname === "";
    return allowed.protocol === url.protocol && allowed.hostname === url.hostname && (anyPort || allowed.port === url.port) && (anyPath || allowed.pathname === url.pathname);
  });
}

// The super admin's list of callbacks, replaced whole from Settings, Connectors.
export async function saveCallbacks(store: Store, entries: string[], done: string[]): Promise<void> {
  const list = [...new Set(entries.map((e) => e.trim()).filter(Boolean))];
  if (list.length > MAX_CALLBACKS) throw new SetupError(`List at most ${MAX_CALLBACKS} callbacks.`);
  const bad = list.find((e) => e.length > 500 || !allowedRedirect(e));
  if (bad) throw new SetupError(`${bad} is not a callback: give an https address, http on localhost, 127.0.0.1 or [::1], or an app's own scheme, with no #.`);
  await store.change({ kind: "set", fields: { callbacks: list } });
  done.push(list.length ? `Connectors may now send their sign-ins back only to ${list.join(", ")}.` : "No connector can sign in until a callback is listed.");
}

// RFC 7591, open to anyone, as MCP clients expect. The client id is the registration itself, so the
// instance keeps nothing until someone signs in; that is no weaker than storing it, since anyone may
// register any name and callback, and a sign-in goes back only to a callback the super admin listed.
export function register(input: Record<string, unknown>): Record<string, unknown> {
  const redirects = Array.isArray(input.redirect_uris) ? input.redirect_uris.filter((u): u is string => typeof u === "string") : [];
  if (!redirects.length || redirects.length > MAX_REDIRECTS || redirects.some((u) => u.length > 500 || !allowedRedirect(u))) {
    throw new OAuthError("invalid_redirect_uri", "Give 1 to 5 redirect_uris, each https, http on localhost, or an app's own scheme.");
  }
  const name = (typeof input.client_name === "string" ? input.client_name : "").slice(0, 100) || "MCP client";
  const client: Client = { name, redirects };
  return {
    client_id: base64url(new TextEncoder().encode(JSON.stringify(client))),
    client_name: name,
    redirect_uris: redirects,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

function client(id: string): Client | undefined {
  try {
    const decoded = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(id.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))) as Partial<Client>;
    if (typeof decoded.name !== "string" || !Array.isArray(decoded.redirects) || !decoded.redirects.every((u) => typeof u === "string" && allowedRedirect(u))) return undefined;
    return { name: decoded.name, redirects: decoded.redirects };
  } catch {
    return undefined;
  }
}

// A sign-in request as the client sent it, checked; a bad client or callback, or one off the list, is
// never sent back to.
function request(host: string, record: InstanceRecord, params: URLSearchParams) {
  const id = params.get("client_id") ?? "";
  const found = client(id);
  if (!found) throw new SetupError("This sign-in link is broken: the app asking has not registered with this instance. Start connecting again from the app.");
  const redirect = params.get("redirect_uri") ?? "";
  if (!found.redirects.includes(redirect)) throw new SetupError(`This sign-in link is broken: ${found.name} asks to send you to an address it did not register. Start connecting again from the app.`);
  if (!listedCallback(redirect, callbacks(record))) {
    throw new SetupError(
      `Not connected: this app, calling itself ${found.name}, would send your sign-in to ${redirect}, which is not on this instance's list of connector callbacks. Whoever runs that address would act as you, so this instance refuses. If you did not start this, close the page. If you trust that address, the super admin adds it in Settings, Connectors.`,
    );
  }
  if (params.get("response_type") !== "code") throw new SetupError(`${found.name} asked for a kind of sign-in this instance does not give; it needs response_type code.`);
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[\w-]{43,128}$/.test(challenge)) throw new SetupError(`${found.name} did not protect its sign-in with PKCE (S256), which this instance requires.`);
  const wanted = params.get("resource");
  if (wanted && wanted.replace(/\/$/, "") !== resource(host)) throw new SetupError(`${found.name} asked to sign in to ${wanted}, not this instance's ${resource(host)}.`);
  return { id, client: found, redirect, challenge, state: params.get("state") };
}

// What the sign-in page shows: who asks, the full address approving sends the person to, and when the
// viewer already has a connector of that name, which approving adds beside rather than replaces.
export async function describe(store: Store, host: string, params: URLSearchParams, who: Viewer) {
  const record = (await store.get())!;
  const { client, redirect } = request(host, record, params);
  return { client: client.name, redirect, as: who, existing: namesake(record, who.email, client.name) };
}

interface Held {
  client: string;
  redirect: string;
  challenge: string;
  by: string;
  at: number;
}

// Approving sends the person back to the client with a one-time code, good for ten minutes.
export async function decide(store: Store, apps: AppStore, host: string, params: URLSearchParams, who: Viewer, approved: boolean, now = Date.now()): Promise<{ redirect: string }> {
  const asked = request(host, (await store.get())!, params);
  const back = new URL(asked.redirect);
  if (asked.state) back.searchParams.set("state", asked.state);
  back.searchParams.set("iss", `https://${host}`);
  if (!approved) {
    back.searchParams.set("error", "access_denied");
    return { redirect: back.toString() };
  }
  const code = base64url(bytes(32));
  await apps.hold(`connect:${code}`, { client: asked.id, redirect: asked.redirect, challenge: asked.challenge, by: who.email, at: now } satisfies Held);
  back.searchParams.set("code", code);
  return { redirect: back.toString() };
}

async function s256(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

interface Tokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
}

const tokens = (given: { key: string; refresh: string; expiresIn: number }): Tokens => ({ access_token: given.key, token_type: "Bearer", expires_in: given.expiresIn, refresh_token: given.refresh });

// The client trades its code, with the PKCE verifier only it holds, for a key that lasts an hour and a
// refresh token, which it trades in turn for the next pair.
export async function token(store: Store, apps: AppStore, form: URLSearchParams, now = Date.now()): Promise<Tokens> {
  if (form.get("grant_type") === "refresh_token") {
    const given = await renew(store, form.get("client_id") ?? "", form.get("refresh_token") ?? "", now);
    if (!given) throw new OAuthError("invalid_grant", "The refresh token is unknown, used, revoked or lapsed; sign in again.");
    return tokens(given);
  }
  if (form.get("grant_type") !== "authorization_code") throw new OAuthError("unsupported_grant_type", "Only authorization_code and refresh_token are granted.");
  const code = form.get("code") ?? "";
  const held = code ? ((await apps.take(`connect:${code}`)) as Held | undefined) : undefined;
  if (!held || now - held.at > CODE_LIFE) throw new OAuthError("invalid_grant", "The code is unknown, used or expired; sign in again.");
  if (form.get("client_id") !== held.client || form.get("redirect_uri") !== held.redirect) throw new OAuthError("invalid_grant", "The code was given to another client or redirect_uri.");
  if ((await s256(form.get("code_verifier") ?? "")) !== held.challenge) throw new OAuthError("invalid_grant", "The code_verifier does not match the sign-in's code_challenge.");
  const asking = client(held.client)!;
  try {
    return tokens(await connect(store, held.by, held.client, asking.name, now));
  } catch (error) {
    if (error instanceof SetupError) throw new OAuthError("invalid_grant", error.message);
    throw error;
  }
}
