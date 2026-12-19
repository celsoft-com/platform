import { describe, expect, it } from "vitest";
import { isCrossSiteForm, limitBody } from "./guard.js";

const form = (path: string, origin?: string) => {
  const request = new Request(`https://app.test${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(origin && { origin }) }, body: "a=1" });
  return isCrossSiteForm(request, new URL(request.url));
};

describe("cross-site forms", () => {
  it("refuses a form from another site or with no origin", () => {
    expect(form("/api/notes", "https://evil.example")).toBe(true);
    expect(form("/api/notes")).toBe(true);
    expect(form("/api/notes", "https://app.test")).toBe(false);
  });

  it("lets a script with an API token post a form, such as an upload, with no origin", () => {
    const request = new Request("https://app.test/api/upload", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x", authorization: "Bearer t" }, body: "" });
    expect(isCrossSiteForm(request, new URL(request.url))).toBe(false);
  });

  it("lets AI clients post to the OAuth token endpoints, which never use cookies", () => {
    expect(form("/api/auth/oauth2/token")).toBe(false);
    expect(form("/api/auth/oauth2/revoke")).toBe(false);
    expect(form("/api/auth/oauth2/authorize")).toBe(true);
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
