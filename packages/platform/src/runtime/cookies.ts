// The cookies the platform sets: over https each is named __Host-, which a browser takes only from
// the app's own host, for every path and no other domain. A page on another host of the same
// site can set a __Secure- or unprefixed cookie on the parent domain and have it sent here, such
// as its own session to sign a visitor in as someone else; it cannot set a __Host- one.

export const HOST_PREFIX = "__Host-";
export const AUTH_COOKIES = "better-auth";
export const LINK_COOKIE = "platform_link_";
export const LINK_COOKIE_DAYS = 30;
const SESSION_DAYS = 7;

// What every cookie of an app at this origin is named with.
export const cookiePrefix = (origin: string) => (origin.startsWith("https:") ? HOST_PREFIX : "");

// Before 0.61 the session was `__Secure-better-auth.*` and links `platform_link_*`. Until this date a
// browser's are renamed on its next request, so nobody is signed out; after it an old name is
// ignored like any stranger's cookie, so one planted under it never counts.
export const LEGACY_UNTIL = Date.parse("2027-01-20T00:00:00Z");
const LEGACY_AUTH = `__Secure-${AUTH_COOKIES}.`;
// The session's signed cache is rebuilt from the session, so it is dropped rather than renamed.
const DROPPED = `${LEGACY_AUTH}session_data`;

const parse = (header: string | null) =>
  (header ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const at = c.indexOf("=");
      return at < 0 ? { name: c, value: "" } : { name: c.slice(0, at), value: c.slice(at + 1) };
    });

const newName = (legacy: string) => HOST_PREFIX + (legacy.startsWith(LEGACY_AUTH) ? legacy.slice("__Secure-".length) : legacy);
const isLegacy = (name: string) => name.startsWith(LEGACY_AUTH) || name.startsWith(LINK_COOKIE);

// The request with its legacy cookies renamed or dropped, and the Set-Cookie lines that make the
// browser keep them under their new names. A name sent twice may be a planted copy beside the
// app's own, so neither is trusted; it is dropped, and signing in again sets a __Host- one.
export function migrateCookies(request: Request, origin: string, now = Date.now()): { request: Request; setCookies: string[] } {
  const cookies = parse(request.headers.get("cookie"));
  if (cookiePrefix(origin) !== HOST_PREFIX || !cookies.some((c) => isLegacy(c.name))) return { request, setCookies: [] };
  const present = new Set(cookies.map((c) => c.name));
  const count = (name: string) => cookies.filter((c) => c.name === name).length;
  const forget = !cookies.some((c) => c.name === `${LEGACY_AUTH}dont_remember`);
  const kept: string[] = [];
  const setCookies: string[] = [];
  for (const { name, value } of cookies) {
    if (!isLegacy(name)) {
      kept.push(`${name}=${value}`);
      continue;
    }
    setCookies.push(`${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    const renamed = newName(name);
    if (now >= LEGACY_UNTIL || name === DROPPED || count(name) > 1 || present.has(renamed)) continue;
    kept.push(`${renamed}=${value}`);
    const days = name.startsWith(LINK_COOKIE) ? LINK_COOKIE_DAYS : name === `${LEGACY_AUTH}session_token` && forget ? SESSION_DAYS : 0;
    setCookies.push(`${renamed}=${value}; Path=/;${days ? ` Max-Age=${days * 86400};` : ""} HttpOnly; Secure; SameSite=Lax`);
  }
  const headers = new Headers(request.headers);
  if (kept.length) headers.set("cookie", kept.join("; "));
  else headers.delete("cookie");
  return { request: new Request(request, { headers }), setCookies };
}

// Adds the migration's Set-Cookie lines to a response, leaving any cookie it sets itself, such
// as signing out, as it set it.
export function withMigratedCookies(response: Response, setCookies: string[]): Response {
  if (!setCookies.length || response.status === 101) return response;
  const own = new Set(response.headers.getSetCookie().map((c) => c.slice(0, c.indexOf("="))));
  const answer = new Response(response.body, response);
  for (const line of setCookies) if (!own.has(line.slice(0, line.indexOf("=")))) answer.headers.append("set-cookie", line);
  return answer;
}
