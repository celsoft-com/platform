// The instance as an MCP connector: claude.ai, or any MCP client, adds https://<instance>/mcp and signs
// in through an OAuth server of the instance's own, whose sign-in page is /admin/connect behind
// Cloudflare Access. The signed-in admin approves, and the client's token is an agent key (agents.ts),
// acting as that admin, in their role, while they still are one. docs/design.md section 16, item 22.

import { base64url, bytes, connect } from "./agents.ts";
import type { AppStore } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import { ADMIN_PATH, type Store, type Viewer } from "./setup.ts";

export const MCP_PATH = "/mcp";
export const CONNECT_PATH = `${ADMIN_PATH}/connect`;
export const REGISTER_PATH = "/oauth/register";
export const TOKEN_PATH = "/oauth/token";
const PROTECTED_RESOURCE = "/.well-known/oauth-protected-resource";
const AUTHORIZATION_SERVER = "/.well-known/oauth-authorization-server";
const CODE_LIFE = 10 * 60 * 1000;
const MAX_REDIRECTS = 5;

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
      grant_types_supported: ["authorization_code"],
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
    if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return /^[a-z][a-z0-9+-]*\.[a-z0-9+.-]+:$/.test(url.protocol);
  } catch {
    return false;
  }
}

// RFC 7591, open to anyone, as MCP clients expect. The client id is the registration itself, so the
// instance keeps nothing until someone signs in; that is no weaker than storing it, since anyone may
// register any callback, and the sign-in page names the client and where it sends the person back.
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
    grant_types: ["authorization_code"],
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

// A sign-in request as the client sent it, checked; a bad client or callback is never sent back to.
function request(host: string, params: URLSearchParams) {
  const id = params.get("client_id") ?? "";
  const found = client(id);
  if (!found) throw new SetupError("This sign-in link is broken: the app asking has not registered with this instance. Start connecting again from the app.");
  const redirect = params.get("redirect_uri") ?? "";
  if (!found.redirects.includes(redirect)) throw new SetupError(`This sign-in link is broken: ${found.name} asks to send you to an address it did not register. Start connecting again from the app.`);
  if (params.get("response_type") !== "code") throw new SetupError(`${found.name} asked for a kind of sign-in this instance does not give; it needs response_type code.`);
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[\w-]{43,128}$/.test(challenge)) throw new SetupError(`${found.name} did not protect its sign-in with PKCE (S256), which this instance requires.`);
  const wanted = params.get("resource");
  if (wanted && wanted.replace(/\/$/, "") !== resource(host)) throw new SetupError(`${found.name} asked to sign in to ${wanted}, not this instance's ${resource(host)}.`);
  return { id, client: found, redirect, challenge, state: params.get("state") };
}

// What the sign-in page shows: who asks, and where approving sends the person.
export function describe(host: string, params: URLSearchParams, who: Viewer) {
  const { client, redirect } = request(host, params);
  const back = new URL(redirect);
  return { client: client.name, returnsTo: back.protocol === "https:" || back.protocol === "http:" ? back.host : back.protocol.slice(0, -1), as: who };
}

interface Held {
  client: string;
  redirect: string;
  challenge: string;
  by: string;
  at: number;
}

// Approving sends the person back to the client with a one-time code, good for ten minutes.
export async function decide(apps: AppStore, host: string, params: URLSearchParams, who: Viewer, approved: boolean, now = Date.now()): Promise<{ redirect: string }> {
  const asked = request(host, params);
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

// The client trades its code, with the PKCE verifier only it holds, for its key.
export async function token(store: Store, apps: AppStore, form: URLSearchParams, now = Date.now()): Promise<{ access_token: string; token_type: "Bearer" }> {
  if (form.get("grant_type") !== "authorization_code") throw new OAuthError("unsupported_grant_type", "Only authorization_code is granted.");
  const code = form.get("code") ?? "";
  const held = code ? ((await apps.take(`connect:${code}`)) as Held | undefined) : undefined;
  if (!held || now - held.at > CODE_LIFE) throw new OAuthError("invalid_grant", "The code is unknown, used or expired; sign in again.");
  if (form.get("client_id") !== held.client || form.get("redirect_uri") !== held.redirect) throw new OAuthError("invalid_grant", "The code was given to another client or redirect_uri.");
  if ((await s256(form.get("code_verifier") ?? "")) !== held.challenge) throw new OAuthError("invalid_grant", "The code_verifier does not match the sign-in's code_challenge.");
  const asking = client(held.client)!;
  try {
    return { access_token: await connect(store, held.by, asking.name, now), token_type: "Bearer" };
  } catch (error) {
    if (error instanceof SetupError) throw new OAuthError("invalid_grant", error.message);
    throw error;
  }
}
