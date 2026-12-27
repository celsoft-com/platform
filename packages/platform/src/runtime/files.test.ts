import { describe, expect, it } from "vitest";
import { createFiles, memoryBucket, QUERY_FILE_LIMIT } from "./files.js";

describe("createFiles", () => {
  it("stores JSON and lists folders like a file browser", async () => {
    const bucket = memoryBucket();
    const files = createFiles({ FILES: bucket });
    await files.putJson("users/42/settings.json", { theme: "dark" });
    await files.put("users/42/avatar.png", "png", "image/png");
    await files.put("readme.txt", "hi");

    expect(await files.getJson("users/42/settings.json")).toEqual({ theme: "dark" });
    expect(await files.list()).toMatchObject({ files: [{ path: "readme.txt" }], folders: ["users/"] });
    expect((await files.list("users/42")).files.map((f) => f.path)).toEqual(["users/42/avatar.png", "users/42/settings.json"]);
  });

  it("keeps a preview's files under its prefix without the app seeing it", async () => {
    const bucket = memoryBucket();
    const files = createFiles({ FILES: bucket, FILES_PREFIX: "pr-7/" });
    await files.put("a/b.txt", "x");

    expect((await bucket.list({ prefix: "", delimiter: "" })).objects.map((o) => o.key)).toEqual(["pr-7/a/b.txt"]);
    expect(await files.list("a")).toMatchObject({ files: [{ path: "a/b.txt" }] });
  });

  it("rejects paths that climb out of their folder", async () => {
    const files = createFiles({ FILES: memoryBucket(), FILES_PREFIX: "pr-7/" });
    await expect(files.put("../pr-8/x", "y")).rejects.toThrow(/\.\./);
  });

  it("serves a stored file as a response", async () => {
    const files = createFiles({ FILES: memoryBucket() });
    await files.put("a.txt", "hello", "text/plain");
    const response = await files.response("a.txt");
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(response.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''a.txt");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe("hello");
    expect((await files.response("missing")).status).toBe(404);
  });

  it("downloads a stored HTML, SVG or XML file instead of showing it, sandboxed and never sniffed", async () => {
    const files = createFiles({ FILES: memoryBucket() });
    for (const [name, type] of [["page.html", "text/html; charset=utf-8"], ["logo.svg", "image/svg+xml"], ["feed.xml", "application/xml"], ["it's (1).bin", undefined]] as const) {
      await files.put(`up/${name}`, "<script>alert(1)</script>", type);
      const response = await files.response(`up/${name}`);
      expect(response.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''${name === "it's (1).bin" ? "it%27s%20%281%29.bin" : name}`);
      expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
    await files.put("up/photo.png", "png", "IMAGE/PNG");
    expect((await files.response("up/photo.png")).headers.get("content-disposition")).toMatch(/^inline;/);
  });

  it("sends a script without the policy, which would stop a worker's fetches, and still as a download", async () => {
    const files = createFiles({ FILES: memoryBucket() });
    const headers = async (type: string) => {
      await files.put("up/worker.js", "fetch('/data.json')", type);
      return (await files.response("up/worker.js")).headers;
    };
    for (const type of ["text/javascript", "application/javascript", "Application/X-JavaScript", "text/javascript; charset=utf-8"]) {
      const sent = await headers(type);
      expect(sent.has("content-security-policy"), type).toBe(false);
      expect(sent.get("content-disposition"), type).toMatch(/^attachment;/);
      expect(sent.get("x-content-type-options"), type).toBe("nosniff");
      expect(sent.get("service-worker-allowed"), type).toBe("https://none.invalid/");
    }
    for (const type of ["text/html", "text/javascript, text/html", "text/javascript;, text/html", "text/javascript; charset=utf-8, text/html"]) {
      expect((await headers(type)).get("content-security-policy"), type).toBe("sandbox; default-src 'none'");
    }
  });

  it("keeps metadata with a file and returns it", async () => {
    const files = createFiles({ FILES: memoryBucket() });
    await files.put("assets/7f3a.png", new Uint8Array([1, 2, 3]).buffer, { contentType: "image/png", metadata: { name: "Logo.PNG" } });
    const stored = await files.get("assets/7f3a.png");
    expect(stored).toMatchObject({ size: 3, httpMetadata: { contentType: "image/png" }, metadata: { name: "Logo.PNG" } });
    await files.put("plain.txt", "x");
    expect((await files.get("plain.txt"))!.metadata).toEqual({});
  });

  it("lists a folder a page at a time, folders and files in key order", async () => {
    const files = createFiles({ FILES: memoryBucket(), FILES_PREFIX: "pr-7/" });
    for (const name of ["a", "b", "c", "d", "e"]) await files.put(`items/${name}.json`, "{}");
    await files.put("items/sub/x.json", "{}");
    const first = await files.list("items", { limit: 4 });
    expect(first.files.map((f) => f.path)).toEqual(["items/a.json", "items/b.json", "items/c.json", "items/d.json"]);
    expect(first.cursor).toBeTypeOf("string");
    const second = await files.list("items", { limit: 4, cursor: first.cursor });
    expect(second).toMatchObject({ files: [{ path: "items/e.json" }], folders: ["items/sub/"] });
    expect(second.cursor).toBeUndefined();
    await expect(files.list("items", { limit: 1001 })).rejects.toThrow(/1 to 1000/);
  });

  it("queries a JSON file with JSONPath, and answers null for a missing one", async () => {
    const files = createFiles({ FILES: memoryBucket(), FILES_PREFIX: "pr-7/" });
    await files.putJson("collections/books.json", [{ title: "Dune", stars: 5 }, { title: "Emma", stars: 4 }]);
    expect(await files.query("collections/books.json", "$[?@.stars == 4].title")).toEqual({ items: [{ path: "$[1]['title']", value: "Emma" }], total: 1 });
    expect(await files.query("collections/none.json", "$[*]")).toBeNull();
  });

  it("refuses a query on a file that is not JSON, or too large to read whole", async () => {
    const files = createFiles({ FILES: memoryBucket() });
    await files.put("notes.txt", "not json");
    await expect(files.query("notes.txt", "$[*]")).rejects.toMatchObject({ status: 422, message: "notes.txt is not JSON" });
    await files.put("big.json", new Uint8Array(QUERY_FILE_LIMIT + 1).buffer);
    await expect(files.query("big.json", "$[*]")).rejects.toMatchObject({ status: 413 });
  });
});
