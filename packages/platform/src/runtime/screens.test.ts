import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { renderApartScreen, renderConnectedAppsScreen, renderInvitesScreen, renderScreen, renderTokensScreen, SCREEN_PATHS, startsApart, type ResetFacts } from "./screens.js";

// Each screen rendered as the browser gets it, its own script run in a DOM, with the network
// recorded instead of reached.
async function open(path: (typeof SCREEN_PATHS)[number], query = "", answer?: (url: string) => { status?: number; body: unknown } | undefined, reset: ResetFacts = {}) {
  const html = await renderScreen(path, "Notes", undefined, null, reset).text();
  const window = new Window({ url: `https://app.test${path}${query}`, settings: { enableJavaScriptEvaluation: true } });
  const posts: { url: string; body: unknown }[] = [];
  const errors: unknown[] = [];
  window.addEventListener("error", (event) => errors.push((event as unknown as { error: unknown }).error));
  window.fetch = (async (url: string, init?: { body?: string }) => {
    posts.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    const own = answer?.(String(url));
    if (own) return new window.Response(JSON.stringify(own.body), { status: own.status ?? 200, headers: { "content-type": "application/json" } });
    return new window.Response(JSON.stringify({ url: "https://client.example/cb?code=c", redirect: true, client_name: "Claude" }), { headers: { "content-type": "application/json" } });
  }) as never;
  window.document.write(html);
  await window.happyDOM.waitUntilComplete();
  return { window, document: window.document, posts, errors };
}

describe("screens", () => {
  it("run their scripts without an error, carrying the query onto links to other screens", async () => {
    for (const path of SCREEN_PATHS) {
      const { errors, window, document } = await open(path, "?next=%2Fadmin");
      expect(errors, path).toEqual([]);
      for (const a of document.querySelectorAll("a[data-carry]")) expect(a.getAttribute("href"), path).toContain("next=%2Fadmin");
      await window.happyDOM.close();
    }
  });

  it("refuse framing, cut off the window that opened them, run only their own script, and send their address to no one", async () => {
    const screens = [...SCREEN_PATHS.map((path) => renderScreen(path, "Notes", "https://cdn.example/app.css")), renderTokensScreen("Notes", undefined), renderConnectedAppsScreen("Notes", undefined), renderInvitesScreen("Notes", undefined)];
    for (const response of screens) {
      const policy = response.headers.get("content-security-policy")!;
      const nonce = /<script nonce="([^"]+)">/.exec(await response.text())?.[1];
      expect(nonce).toBeTruthy();
      expect(policy).toContain(`script-src 'nonce-${nonce}'`);
      expect(policy).toContain("frame-ancestors 'none'");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
    expect(screens[0]!.headers.get("content-security-policy")).toContain("style-src 'self' 'unsafe-inline' https://cdn.example;");
    expect(screens.at(-1)!.headers.get("content-security-policy")).toContain("style-src 'self' 'unsafe-inline';");
    const twice = [renderScreen("/login", "Notes", undefined), renderScreen("/login", "Notes", undefined)].map((r) => r.headers.get("content-security-policy"));
    expect(twice[0]).not.toBe(twice[1]);
  });

  it("a client's sign-in starts on a page with nothing secret, the only one that keeps its opener", async () => {
    const at = (path: string) => new URL(`https://app.test${path}`);
    for (const path of ["/login?sig=s", "/consent?sig=s"]) expect(startsApart(at(path)), path).toBe(true);
    for (const path of ["/login", "/login?next=%2F", "/consent?client_id=c", "/login?sig=s&platform_window=1", "/reset?sig=s&token=t", "/signup?sig=s"]) expect(startsApart(at(path)), path).toBe(false);

    const page = renderApartScreen(at('/login?client_id=c&state="%3E&sig=s'), "Notes", undefined);
    expect(page.headers.get("cross-origin-opener-policy")).toBe("unsafe-none");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const html = await page.text();
    expect(html).not.toContain("<input");
    const window = new Window({ url: "https://app.test/" });
    window.document.write(html);
    const [apart, here] = [...window.document.querySelectorAll("main a")].map((a) => ({ to: new URL(a.getAttribute("href")!, "https://app.test"), rel: a.getAttribute("rel") }));
    expect(apart!.rel).toBe("noopener");
    expect(apart!.to.searchParams.get("platform_window")).toMatch(/^[0-9a-f-]{36}$/);
    expect(here!.to.searchParams.get("platform_window")).toBe("1");
    for (const link of [apart!, here!]) {
      expect(startsApart(link.to)).toBe(false);
      expect(link.to.searchParams.get("state")).toBe('">');
    }
    await window.happyDOM.close();
  });

  it("asks before joining an organization a sign-in link invites to, and joins only on Join", async () => {
    const mine = [{ id: "inv1", organization: "Acme", team: null, invitedBy: "Ann" }];
    const answer = (url: string) => (url === "/api/platform/invitations" ? { body: mine } : url === "/api/auth/get-session" ? { body: { session: { id: "s" } } } : url.endsWith("/accept") ? { body: {} } : undefined);
    const accepted = (posts: { url: string }[]) => posts.some((p) => p.url.endsWith("/accept"));
    const { window, document, posts } = await open("/login", "?invitation=inv1&next=%2Fhome", answer);
    expect(document.querySelector(".platform-message")!.textContent).toContain("Ann invited you to join Acme.");
    expect(accepted(posts)).toBe(false);
    expect(document.querySelector(".platform-message a")!.getAttribute("href")).toBe("/home");
    (document.querySelector(".platform-message button") as unknown as { click(): void }).click();
    await window.happyDOM.waitUntilComplete();
    expect(posts.find((p) => p.url.endsWith("/accept"))?.url).toBe("/api/platform/invitations/inv1/accept");
    await window.happyDOM.close();

    const someoneElses = await open("/login", "?invitation=other&next=%2Fhome", answer);
    expect(accepted(someoneElses.posts)).toBe(false);
    expect(someoneElses.document.querySelector(".platform-message button")).toBeNull();
    await someoneElses.window.happyDOM.close();
  });

  it("reset says what a new password ends, as far as the app has it on", async () => {
    const said = async (query: string, facts: ResetFacts = {}) => {
      const { window, document } = await open("/reset", query, undefined, facts);
      const intro = document.querySelector(".platform-intro") as unknown as { hidden: boolean; textContent: string };
      const text = intro.hidden ? null : intro.textContent;
      await window.happyDOM.close();
      return text;
    };
    expect(await said("?token=t")).toBe("A new password signs you out everywhere within a minute.");
    expect(await said("?token=t", { mcp: true })).toBe("A new password signs you out everywhere within a minute and disconnects every AI client you connected.");
    expect(await said("?token=t&confirmed=1", { mcp: true })).toBeNull();
    expect(await said("", { mcp: true })).toBeNull();
  });

  it("reset ends the person's API tokens with the password unless they untick it, then says what became of them", async () => {
    const reset = async (apiTokens: number, became: unknown, untick = false) => {
      const { window, document, posts } = await open("/reset", "?token=t", () => ({ body: { status: true, apiTokens: became } }), { apiTokens });
      const box = document.querySelector('[name="endApiTokens"]') as unknown as { checked: boolean; closest(s: string): { textContent: string } } | null;
      const label = box?.closest("label").textContent;
      if (box && untick) box.checked = false;
      (document.querySelector('[name="password"]') as unknown as { value: string }).value = "a-long-password-2";
      document.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
      await window.happyDOM.waitUntilComplete();
      const sent = posts.find((p) => p.url === "/api/auth/reset-password")!.body as Record<string, unknown>;
      const said = document.querySelector(".platform-message")!.textContent;
      await window.happyDOM.close();
      return { label, sent, said };
    };
    const ended = await reset(3, { ended: 3, kept: 0 });
    expect(ended.label).toMatch(/^Also end my 3 API tokens.*stop working at once/);
    expect(ended.sent).toEqual({ newPassword: "a-long-password-2", token: "t", endApiTokens: true });
    expect(ended.said).toBe("Your password is changed. Your 3 API tokens ended. Sign in with it now.");
    const kept = await reset(1, { ended: 0, kept: 1 }, true);
    expect(kept.label).toMatch(/^Also end my API token\D/);
    expect(kept.sent.endApiTokens).toBe(false);
    expect(kept.said).toBe("Your password is changed. Your API token still works. Sign in with it now.");
    const none = await reset(0, { ended: 0, kept: 0 });
    expect(none.label).toBeUndefined();
    expect(none.sent).toEqual({ newPassword: "a-long-password-2", token: "t" });
    expect(none.said).toBe("Your password is changed. Sign in with it now.");
  });

  it("consent posts Allow with the password, and Deny, to the OAuth server, keeping the signed query", async () => {
    const query = "?client_id=abc&scope=openid&sig=s1&ba_param=client_id";
    const allow = await open("/consent", query);
    (allow.document.querySelector('[name="password"]') as unknown as { value: string }).value = "a-long-password-1";
    allow.document.querySelector("form")!.dispatchEvent(new allow.window.Event("submit", { cancelable: true }));
    await allow.window.happyDOM.waitUntilComplete();
    expect(allow.posts.find((p) => p.url.endsWith("/api/auth/oauth2/consent"))?.body).toMatchObject({ accept: true, cap: "read", password: "a-long-password-1" });
    const deny = await open("/consent", query);
    (deny.document.querySelector('[data-action="deny"]') as unknown as { click(): void }).click();
    await deny.window.happyDOM.waitUntilComplete();
    expect(deny.posts.find((p) => p.url.endsWith("/api/auth/oauth2/consent"))?.body).toMatchObject({ accept: false });
    expect(deny.document.querySelector('[data-action="deny"]')!.getAttribute("href")).toBe("#deny");
  });
});
