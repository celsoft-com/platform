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

// Before 0.65 the session was `__Secure-better-auth.*` and links `platform_link_*`. Until this date a
// browser's are renamed on its next request, so nobody is signed out; after it an old name is
// ignored like any stranger's cookie, so one planted under it never counts.
export const LEGACY_UNTIL = Date.parse("2027-02-25T00:00:00Z");
const LEGACY_AUTH = `__Secure-${AUTH_COOKIES}.`;
// The session's signed cache is rebuilt from the session, so it is dropped rather than renamed.
const DROPPED = `${LEGACY_AUTH}session_data`;

// Only what a Cookie header may hold around a name is taken off it, never the wider set trim() takes,
// which would make `\u00a0__Host-x` read as `__Host-x`. A cookie without a name has none here.
const strip = (s: string) => s.replace(/^[ \t]+|[ \t]+$/g, "");

export const parseCookies = (header: string | null) =>
  (header ?? "")
    .split(";")
    .map(strip)
    .filter(Boolean)
    .map((raw) => {
      const at = raw.indexOf("=");
      return at < 0 ? { raw, name: "", value: raw } : { raw, name: strip(raw.slice(0, at)), value: raw.slice(at + 1) };
    });

const withCookies = (request: Request, cookies: string[]) => {
  const headers = new Headers(request.headers);
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  else headers.delete("cookie");
  return new Request(request, { headers });
};

// The request without any cookie whose name holds a space, a control or a non-ASCII character. A
// browser checks __Host- only at the very start of a name, so it lets any host of the site set
// `\u00a0__Host-x`, which a reader that trims names, as Better Auth's does, takes for the real one.
// Names such as `sidebar:state`, no RFC 6265 tokens either, stay: nothing trims them into another.
export function dropDisguisedCookies(request: Request): Request {
  const cookies = parseCookies(request.headers.get("cookie"));
  const plain = cookies.filter((c) => !/[^\x21-\x7e]/.test(c.name));
  return plain.length === cookies.length ? request : withCookies(request, plain.map((c) => c.raw));
}

const newName = (legacy: string) => HOST_PREFIX + (legacy.startsWith(LEGACY_AUTH) ? legacy.slice("__Secure-".length) : legacy);
const isLegacy = (name: string) => name.startsWith(LEGACY_AUTH) || name.startsWith(LINK_COOKIE);

// The request with its legacy cookies renamed or dropped, and the Set-Cookie lines that make the
// browser keep them under their new names. A name sent twice may be a planted copy beside the
// app's own, so neither is trusted; it is dropped, and signing in again sets a __Host- one.
export function migrateCookies(request: Request, origin: string, now = Date.now()): { request: Request; setCookies: string[] } {
  const cookies = parseCookies(request.headers.get("cookie"));
  if (cookiePrefix(origin) !== HOST_PREFIX || !cookies.some((c) => isLegacy(c.name))) return { request, setCookies: [] };
  const present = new Set(cookies.map((c) => c.name));
  const count = (name: string) => cookies.filter((c) => c.name === name).length;
  const forget = !cookies.some((c) => c.name === `${LEGACY_AUTH}dont_remember`);
  const kept: string[] = [];
  const setCookies: string[] = [];
  for (const { raw, name, value } of cookies) {
    if (!isLegacy(name)) {
      kept.push(raw);
      continue;
    }
    setCookies.push(`${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    const renamed = newName(name);
    if (now >= LEGACY_UNTIL || name === DROPPED || count(name) > 1 || present.has(renamed)) continue;
    kept.push(`${renamed}=${value}`);
    const days = name.startsWith(LINK_COOKIE) ? LINK_COOKIE_DAYS : name === `${LEGACY_AUTH}session_token` && forget ? SESSION_DAYS : 0;
    setCookies.push(`${renamed}=${value}; Path=/;${days ? ` Max-Age=${days * 86400};` : ""} HttpOnly; Secure; SameSite=Lax`);
  }
  return { request: withCookies(request, kept), setCookies };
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
