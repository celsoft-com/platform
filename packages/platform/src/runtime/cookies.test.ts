import { describe, expect, it } from "vitest";
import { dropDisguisedCookies, LEGACY_UNTIL, migrateCookies, withMigratedCookies } from "./cookies.js";

const APP = "https://app.test";
const before = LEGACY_UNTIL - 1000;
const migrate = (cookie: string, now = before, origin = APP) => {
  const { request, setCookies } = migrateCookies(new Request(`${APP}/api/x`, { headers: { cookie } }), origin, now);
  return { cookie: request.headers.get("cookie"), setCookies };
};

describe("disguised cookie names", () => {
  const kept = (cookie: string) => dropDisguisedCookies(new Request(`${APP}/api/x`, { headers: { cookie } })).headers.get("cookie");

  it("drops a name holding a space or anything but ASCII, wherever it stands", () => {
    for (const name of ["\u00a0__Host-x", "__Host-x\u00a0", "\u0085__Host-x", "\u00c2\u00a0__Host-x", "a __Host-x"]) {
      expect(kept(`${name}=planted`), name).toBeNull();
      expect(kept(`${name}=planted; __Host-x=mine; a=1`), name).toBe("__Host-x=mine; a=1");
    }
  });

  it("hands on a request with none untouched, whatever its cookies' values and separators hold", () => {
    const request = new Request(APP, { headers: { cookie: "a=1;b = x y ; sidebar:state=\u00e9; flag" } });
    expect(dropDisguisedCookies(request)).toBe(request);
  });

  it("keeps the method and body of a request it drops one from", async () => {
    const request = dropDisguisedCookies(new Request(APP, { method: "POST", body: "sent", headers: { cookie: "\u00a0__Host-x=1" } }));
    expect([request.method, await request.text()]).toEqual(["POST", "sent"]);
  });
});

describe("legacy cookie names", () => {
  it("renames a session and its link cookies to __Host-, for this request and the browser's next", () => {
    const { cookie, setCookies } = migrate("theme=dark; __Secure-better-auth.session_token=tok.sig; __Secure-better-auth.session_data=cache; platform_link_abc=link");
    expect(cookie).toBe("theme=dark; __Host-better-auth.session_token=tok.sig; __Host-platform_link_abc=link");
    expect(setCookies).toEqual([
      "__Secure-better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
      `__Host-better-auth.session_token=tok.sig; Path=/; Max-Age=${7 * 86400}; HttpOnly; Secure; SameSite=Lax`,
      "__Secure-better-auth.session_data=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
      "platform_link_abc=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
      `__Host-platform_link_abc=link; Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Lax`,
    ]);
  });

  it("keeps a session that was not to be remembered a browser-session cookie", () => {
    const { setCookies } = migrate("__Secure-better-auth.session_token=tok.sig; __Secure-better-auth.dont_remember=true");
    expect(setCookies).toContain("__Host-better-auth.session_token=tok.sig; Path=/; HttpOnly; Secure; SameSite=Lax");
    expect(setCookies).toContain("__Host-better-auth.dont_remember=true; Path=/; HttpOnly; Secure; SameSite=Lax");
  });

  it("never lets an old name stand beside or for a __Host- one, or count twice", () => {
    expect(migrate("__Host-better-auth.session_token=mine; __Secure-better-auth.session_token=planted").cookie).toBe("__Host-better-auth.session_token=mine");
    expect(migrate("__Secure-better-auth.session_token=mine; __Secure-better-auth.session_token=planted").cookie).toBeNull();
  });

  it("ignores old names once the migration has ended", () => {
    const { cookie, setCookies } = migrate("theme=dark; __Secure-better-auth.session_token=planted; platform_link_abc=link", LEGACY_UNTIL);
    expect(cookie).toBe("theme=dark");
    expect(setCookies.every((c) => c.includes("Max-Age=0"))).toBe(true);
  });

  it("leaves cookies alone over http, where names carry no prefix", () => {
    expect(migrate("better-auth.session_token=t; platform_link_abc=l", before, "http://localhost:5173")).toEqual({ cookie: "better-auth.session_token=t; platform_link_abc=l", setCookies: [] });
  });

  it("adds the renamed cookies to the answer unless it sets the same one itself", () => {
    const answer = new Response("ok", { headers: [["set-cookie", "__Host-better-auth.session_token=; Max-Age=0"]] });
    const lines = ["__Host-better-auth.session_token=tok; Path=/", "__Host-platform_link_abc=l; Path=/"];
    expect(withMigratedCookies(answer, lines).headers.getSetCookie()).toEqual(["__Host-better-auth.session_token=; Max-Age=0", "__Host-platform_link_abc=l; Path=/"]);
  });
});
