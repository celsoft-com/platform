import { readJsonBody } from "./shared.js";
import { AUTH_PATH } from "./auth.js";
import { size, sizeBeside } from "./size.js";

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

// The auth routes a plain sign-in or sign-up form may post to, the ones Better Auth reads a form on.
export const SIGN_IN_FORMS = [`${AUTH_PATH}/sign-in/email`, `${AUTH_PATH}/sign-up/email`];

// A POST that HTML alone makes a browser send with the visitor's cookies: a form's, which is a
// navigation, or a link's ping. Content an app shows can hold either where it can hold no script,
// and both come from the app's own origin, so isForged lets them by. No fetch is a navigation.
export function sentByHtml(request: Request): boolean {
  if (request.method !== "POST" || !request.headers.has("cookie")) return false;
  if (request.headers.get("content-type")?.startsWith("text/ping")) return true;
  const mode = request.headers.get("sec-fetch-mode");
  // Safari before 16.4 sends no Sec-Fetch-Mode; like every browser, it marks a navigation with this.
  return mode === null ? request.headers.get("upgrade-insecure-requests") === "1" : mode === "navigate";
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

// The client a limit counts: its IPv4 address, or its IPv6 network, since one IPv6 customer holds at
// least a whole /64 and could send every request from a new address of it.
export function clientAddress(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  while (groups.length + end.length < 8) groups.push("0");
  return `${[...groups, ...end].slice(0, 4).join(":")}::/64`;
}

// Guessing passwords is limited per account from each address, so posts from elsewhere never lock
// its owner out; asking for confirmation mail again, per address mailed; signing up, resetting, and
// the routes that take the signed-in person's password again, per client. Every client also has one
// ceiling across all of them, so it cannot try a password against every account.
const LIMITED: Record<string, "email and ip" | "email" | "ip"> = {
  [`${AUTH_PATH}/sign-in/email`]: "email and ip",
  [`${AUTH_PATH}/request-password-reset`]: "email and ip",
  [`${AUTH_PATH}/send-verification-email`]: "email",
  [`${AUTH_PATH}/api-key/create`]: "ip",
  [`${AUTH_PATH}/oauth2/consent`]: "ip",
  [`${AUTH_PATH}/change-password`]: "ip",
  // Better Auth marks this one for the server's use, yet still answers it to anyone signed in.
  [`${AUTH_PATH}/verify-password`]: "ip",
  [`${AUTH_PATH}/reset-password`]: "ip",
  [`${AUTH_PATH}/sign-up/email`]: "ip",
};

export async function rateLimited(request: Request, pathname: string, limiter: RateLimiter | undefined, clientLimiter?: RateLimiter): Promise<boolean> {
  const by = LIMITED[pathname];
  if (!limiter || !by || request.method !== "POST") return false;
  const ip = clientAddress(request);
  if (clientLimiter && !(await clientLimiter.limit({ key: `auth ${ip}` })).success) return true;
  let subject = ip;
  if (by !== "ip") {
    const body = await readJsonBody<{ email?: unknown }>(request, { clone: true });
    if (typeof body?.email === "string") subject = by === "email" ? body.email.trim().toLowerCase() : `${body.email.trim().toLowerCase()} ${ip}`;
  }
  return !(await limiter.limit({ key: `${pathname}:${subject}` })).success;
}

// The largest body an endpoint takes beside its files unless it names its own, and one of the platform's own routes.
export const MAX_BODY = 1024 * 1024;
export const MAX_PLATFORM_BODY = 64 * 1024;

// The request with a body of at most `bytes`, or a 413. A body sent without a length is read up to
// the limit, so leaving the length out gets no more through.
export async function limitBody(request: Request, bytes: number): Promise<Request | Response> {
  if (!request.body) return request;
  const tooBig = (what: string) => Response.json({ error: `the request is ${what}; this endpoint takes up to ${size(bytes)}` }, { status: 413 });
  const length = request.headers.get("content-length");
  if (length !== null) return Number(length) > bytes ? tooBig(sizeBeside(Number(length), bytes)) : request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    if (read > bytes) {
      await reader.cancel();
      return tooBig(`over ${size(bytes)}`);
    }
    chunks.push(value);
  }
  // Each piece is let go as it is read again, so a large upload is never held twice.
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
  return new Request(request.url, { method: request.method, headers: request.headers, body, signal: request.signal, duplex: "half" } as RequestInit);
}
