import { describe, expect, it } from "vitest";
import { isForged, limitBody, rateLimited, sentByHtml } from "./guard.js";

const forged = (path: string, headers: Record<string, string>, method = "POST") => {
  const request = new Request(`https://app.test${path}`, { method, headers, ...(method !== "GET" && { body: "{}" }) });
  return isForged(request, new URL(request.url));
};

describe("forged requests", () => {
  it("refuses a change from another site's page whatever its content type, typeless included", () => {
    for (const type of [{}, { "content-type": "application/json" }, { "content-type": "text/plain" }, { "content-type": "multipart/form-data; boundary=x" }]) {
      expect(forged("/api/notes", { cookie: "s=1", origin: "https://sibling.app.test", ...type }), JSON.stringify(type)).toBe(true);
      expect(forged("/api/notes", { cookie: "s=1", origin: "https://app.test", ...type }), JSON.stringify(type)).toBe(false);
    }
    expect(forged("/api/notes", { origin: "null" })).toBe(true);
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(forged("/api/notes", { cookie: "s=1", origin: "https://evil.example" }, method)).toBe(true);
    expect(forged("/api/notes", { cookie: "s=1", origin: "https://evil.example" }, "GET")).toBe(false);
  });

  it("goes by Sec-Fetch-Site when a browser sends no Origin", () => {
    expect(forged("/api/notes", { cookie: "s=1", "sec-fetch-site": "same-site" })).toBe(true);
    expect(forged("/api/notes", { cookie: "s=1", "sec-fetch-site": "cross-site" })).toBe(true);
    expect(forged("/api/notes", { cookie: "s=1", "sec-fetch-site": "same-origin" })).toBe(false);
    expect(forged("/api/notes", { cookie: "s=1", "sec-fetch-site": "none" })).toBe(false);
  });

  it("refuses a request with cookies and neither header, and lets a client with no cookies through", () => {
    expect(forged("/api/notes", { cookie: "s=1" })).toBe(true);
    expect(forged("/api/notes", {})).toBe(false);
  });

  it("lets a script with an API token through, with any origin or none", () => {
    expect(forged("/api/upload", { authorization: "Bearer t", "content-type": "multipart/form-data; boundary=x" })).toBe(false);
    expect(forged("/api/upload", { authorization: "Bearer t", origin: "https://evil.example" })).toBe(false);
  });

  it("lets AI clients post to the OAuth client endpoints, which never use cookies", () => {
    for (const path of ["token", "revoke", "introspect", "register"]) expect(forged(`/api/auth/oauth2/${path}`, { origin: "https://evil.example" }), path).toBe(false);
    expect(forged("/api/auth/oauth2/consent", { cookie: "s=1", origin: "https://evil.example" })).toBe(true);
  });
});

describe("posts HTML sends with no script", () => {
  const byHtml = (headers: Record<string, string>, method = "POST") => sentByHtml(new Request("https://app.test/api/notes", { method, headers }));

  it("are a form's navigation or a link's ping, with cookies", () => {
    expect(byHtml({ cookie: "s=1", "sec-fetch-mode": "navigate" })).toBe(true);
    expect(byHtml({ cookie: "s=1", "upgrade-insecure-requests": "1" })).toBe(true);
    expect(byHtml({ cookie: "s=1", "sec-fetch-mode": "no-cors", "content-type": "text/ping" })).toBe(true);
  });

  it("are not a script's request, a read, or anything without cookies", () => {
    for (const mode of ["cors", "same-origin", "no-cors"]) expect(byHtml({ cookie: "s=1", "sec-fetch-mode": mode, "content-type": "application/x-www-form-urlencoded" }), mode).toBe(false);
    expect(byHtml({ cookie: "s=1" })).toBe(false);
    expect(byHtml({ cookie: "s=1", "sec-fetch-mode": "navigate" }, "GET")).toBe(false);
    expect(byHtml({ "sec-fetch-mode": "navigate" })).toBe(false);
  });
});

// A body sent in pieces with no content-length, as a chunked upload is.
const streamed = (bytes: number) =>
  new Request("https://app.test/api/x", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        for (let sent = 0; sent < bytes; sent += 1000) controller.enqueue(new Uint8Array(Math.min(1000, bytes - sent)).fill(120));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);

describe("body limits", () => {
  it("refuse a body whose length is over the limit, before reading it", async () => {
    const response = await limitBody(new Request("https://app.test/api/x", { method: "POST", headers: { "content-length": "2001" }, body: "x" }), 2000);
    expect((response as Response).status).toBe(413);
  });

  it("read a body sent without a length only up to the limit", async () => {
    expect(((await limitBody(streamed(2001), 2000)) as Response).status).toBe(413);
    const kept = (await limitBody(streamed(2000), 2000)) as Request;
    expect(kept).toBeInstanceOf(Request);
    expect(await kept.text()).toBe("x".repeat(2000));
  });

  it("pass a request with no body, or one within its length, as it is", async () => {
    const get = new Request("https://app.test/api/x");
    expect(await limitBody(get, 10)).toBe(get);
    const small = new Request("https://app.test/api/x", { method: "POST", headers: { "content-length": "2" }, body: "{}" });
    expect(await limitBody(small, 10)).toBe(small);
  });
});

describe("routes that take the signed-in person's password again", () => {
  const limiter = (limit: number) => {
    const counts = new Map<string, number>();
    return {
      limit: async ({ key }: { key: string }) => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return { success: counts.get(key)! <= limit };
      },
    };
  };

  it.each(["/api/auth/api-key/create", "/api/auth/oauth2/consent", "/api/auth/change-password", "/api/auth/verify-password"])("%s takes ten tries a minute from one client, whatever the body says", async (path) => {
    const auth = limiter(10);
    const refused = (ip: string, email: string) =>
      rateLimited(new Request(`https://app.test${path}`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ email }) }), path, auth, limiter(100));
    for (let i = 0; i < 10; i++) expect(await refused("198.51.100.1", `${i}@example.com`)).toBe(false);
    expect(await refused("198.51.100.1", "another@example.com")).toBe(true);
    expect(await refused("198.51.100.2", "0@example.com")).toBe(false);
  });
});
