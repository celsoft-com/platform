import { describe, expect, it } from "vitest";
import { isForged } from "./guard.js";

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
