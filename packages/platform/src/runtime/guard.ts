import { readJsonBody } from "./shared.js";
import { AUTH_PATH } from "./auth.js";

export const PUBLIC_API = "/api/public/";

const UNSAFE = ["POST", "PUT", "PATCH", "DELETE"];

// OAuth endpoints AI clients post to directly; they prove themselves with a code or token, or
// (register) ask for nothing a cookie grants, so a forged browser request gains nothing.
const OAUTH_CLIENT_PATHS = ["/oauth2/token", "/oauth2/revoke", "/oauth2/introspect", "/oauth2/register"].map((p) => `${AUTH_PATH}${p}`);

// Whether a request comes from the app's own pages. A browser sends an Origin with every unsafe
// request and every WebSocket, and Sec-Fetch-Site where it withholds one; a page on another
// host of the same site, which can send the app's Lax cookies along, gives itself away by both.
// A client sending neither is no browser, and with no cookie carries nothing to forge.
export function fromOwnPage(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null) return origin === url.origin;
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none";
  return !request.headers.has("cookie");
}

// A change made by another site's page through the visitor's browser, whatever its content
// type: a typeless body needs no preflight and still reads as JSON.
export function isForged(request: Request, url: URL): boolean {
  if (!UNSAFE.includes(request.method)) return false;
  if (OAUTH_CLIENT_PATHS.includes(url.pathname)) return false;
  // A page cannot make a browser send Authorization to another origin without asking it first.
  if (request.headers.has("authorization")) return false;
  return !fromOwnPage(request, url);
}

// Every /api route needs a signed-in user unless its path says otherwise.
export function needsSession(pathname: string): boolean {
  if (!pathname.startsWith("/api/")) return false;
  // Live rooms ask the app's canJoin instead, which may welcome visitors who are not signed in.
  return !(pathname.startsWith(`${AUTH_PATH}/`) || pathname.startsWith(PUBLIC_API) || pathname.startsWith("/api/live/"));
}

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

// Guessing passwords is limited per account from each address, so posts from elsewhere never lock
// its owner out; asking for confirmation mail again, per address mailed; signing up and resetting,
// per client. Every client also has one ceiling across all of them, so it cannot try a password
// against every account.
const LIMITED: Record<string, "email and ip" | "email" | "ip"> = {
  [`${AUTH_PATH}/sign-in/email`]: "email and ip",
  [`${AUTH_PATH}/request-password-reset`]: "email and ip",
  [`${AUTH_PATH}/send-verification-email`]: "email",
  [`${AUTH_PATH}/reset-password`]: "ip",
  [`${AUTH_PATH}/sign-up/email`]: "ip",
};

export async function rateLimited(request: Request, pathname: string, limiter: RateLimiter | undefined, clientLimiter?: RateLimiter): Promise<boolean> {
  const by = LIMITED[pathname];
  if (!limiter || !by || request.method !== "POST") return false;
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (clientLimiter && !(await clientLimiter.limit({ key: `auth ${ip}` })).success) return true;
  let subject = ip;
  if (by !== "ip") {
    const body = await readJsonBody<{ email?: unknown }>(request, { clone: true });
    if (typeof body?.email === "string") subject = by === "email" ? body.email.trim().toLowerCase() : `${body.email.trim().toLowerCase()} ${ip}`;
  }
  return !(await limiter.limit({ key: `${pathname}:${subject}` })).success;
}
