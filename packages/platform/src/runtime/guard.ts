import { readJsonBody } from "./shared.js";
import { AUTH_PATH } from "./auth.js";

export const PUBLIC_API = "/api/public/";

const FORM_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"];
const UNSAFE = ["POST", "PUT", "PATCH", "DELETE"];

// OAuth endpoints AI clients post forms to directly; they prove themselves with a code or token,
// never a cookie, so a forged browser form gains nothing.
const OAUTH_FORM_PATHS = ["/oauth2/token", "/oauth2/revoke", "/oauth2/introspect"].map((p) => `${AUTH_PATH}${p}`);

// A browser sends any site's form to any other without asking, cookies included; it always
// sends an Origin with it, so a missing or foreign one is refused.
export function isCrossSiteForm(request: Request, url: URL): boolean {
  if (!UNSAFE.includes(request.method)) return false;
  if (OAUTH_FORM_PATHS.includes(url.pathname)) return false;
  // A form cannot set Authorization, so a script uploading with an API token is never a forged one.
  if (request.headers.has("authorization")) return false;
  const type = request.headers.get("content-type")?.split(";", 1)[0]!.trim().toLowerCase() ?? "";
  if (!FORM_TYPES.includes(type)) return false;
  return request.headers.get("origin") !== url.origin;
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

// Guessing passwords is limited per account, signing up per address.
const LIMITED: Record<string, "email" | "ip"> = {
  [`${AUTH_PATH}/sign-in/email`]: "email",
  [`${AUTH_PATH}/request-password-reset`]: "email",
  [`${AUTH_PATH}/reset-password`]: "ip",
  [`${AUTH_PATH}/sign-up/email`]: "ip",
};

export async function rateLimited(request: Request, pathname: string, limiter: RateLimiter | undefined): Promise<boolean> {
  const by = LIMITED[pathname];
  if (!limiter || !by || request.method !== "POST") return false;
  let subject = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (by === "email") {
    const body = await readJsonBody<{ email?: unknown }>(request, { clone: true });
    if (typeof body?.email === "string") subject = body.email.trim().toLowerCase();
  }
  return !(await limiter.limit({ key: `${pathname}:${subject}` })).success;
}

// The largest body an endpoint without uploads takes, and one of the platform's own routes.
export const MAX_BODY = 1024 * 1024;
export const MAX_PLATFORM_BODY = 64 * 1024;

// The request with a body of at most `bytes`, or a 413. A body sent without a length is read up to
// the limit, so leaving the length out gets no more through.
export async function limitBody(request: Request, bytes: number): Promise<Request | Response> {
  if (!request.body) return request;
  const tooBig = () => Response.json({ error: `the request body is over ${bytes} bytes, the most this route takes` }, { status: 413 });
  const length = request.headers.get("content-length");
  if (length !== null) return Number(length) > bytes ? tooBig() : request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > bytes) {
      await reader.cancel();
      return tooBig();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  const headers = new Headers(request.headers);
  headers.set("content-length", String(size));
  return new Request(request.url, { method: request.method, headers, body, signal: request.signal });
}
