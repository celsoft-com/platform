import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { renderInvitesScreen, renderScreen, renderTokensScreen, SCREEN_PATHS } from "./screens.js";

// Each screen rendered as the browser gets it, its own script run in a DOM, with the network
// recorded instead of reached.
async function open(path: (typeof SCREEN_PATHS)[number], query = "", answer?: (url: string) => { status?: number; body: unknown } | undefined, on: { mcp?: boolean; apiTokens?: boolean } = {}) {
  const html = await renderScreen(path, "Notes", undefined, null, on).text();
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

  it("refuse framing, run only their own script, and send their address to no one", async () => {
    const screens = [...SCREEN_PATHS.map((path) => renderScreen(path, "Notes", "https://cdn.example/app.css")), renderTokensScreen("Notes", undefined), renderInvitesScreen("Notes", undefined)];
    for (const response of screens) {
      const policy = response.headers.get("content-security-policy")!;
      const nonce = /<script nonce="([^"]+)">/.exec(await response.text())?.[1];
      expect(nonce).toBeTruthy();
      expect(policy).toContain(`script-src 'nonce-${nonce}'`);
      expect(policy).toContain("frame-ancestors 'none'");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
    expect(screens[0]!.headers.get("content-security-policy")).toContain("style-src 'self' 'unsafe-inline' https://cdn.example;");
    expect(screens.at(-1)!.headers.get("content-security-policy")).toContain("style-src 'self' 'unsafe-inline';");
    const twice = [renderScreen("/login", "Notes", undefined), renderScreen("/login", "Notes", undefined)].map((r) => r.headers.get("content-security-policy"));
    expect(twice[0]).not.toBe(twice[1]);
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

  it("reset says what a new password ends and leaves, as far as the app has it on", async () => {
    const said = async (query: string, on = {}) => {
      const { window, document } = await open("/reset", query, undefined, on);
      const intro = document.querySelector(".platform-intro") as unknown as { hidden: boolean; textContent: string };
      const text = intro.hidden ? null : intro.textContent;
      await window.happyDOM.close();
      return text;
    };
    const all = { mcp: true, apiTokens: true };
    expect(await said("?token=t")).toBe("A new password signs you out everywhere within a minute.");
    expect(await said("?token=t", all)).toBe("A new password signs you out everywhere within a minute and disconnects every AI client you connected. Your API tokens keep working; once signed in, revoke any you don't trust at API tokens.");
    expect(await said("?token=t&confirmed=1", all)).toBeNull();
    expect(await said("", all)).toBeNull();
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
