import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineApp, endpoint, EndpointError, OPENAPI_PATH, openApiDocument, upload } from "./index.js";
import { apiRoutes } from "./endpoints.js";

const ctx = { waitUntil: () => {} };
const Note = z.object({ id: z.number(), folder: z.string(), body: z.string(), urgent: z.boolean() });

const app = defineApp(() => new Response("handler"), {
  endpoints: {
    getNote: endpoint(
      { method: "GET", path: "/api/public/notes/:id", input: z.object({ id: z.number(), urgent: z.boolean().default(false) }), output: Note, access: "anon" },
      ({ id, urgent }) => {
        if (id === 404) throw new EndpointError(404, "note not found");
        return { id, folder: "inbox", body: "hello", urgent };
      },
    ),
    addNote: endpoint(
      { method: "POST", path: "/api/public/folders/:folder/notes", input: z.object({ folder: z.string(), body: z.string().min(1) }), output: Note, access: "anon" },
      ({ folder, body }) => ({ id: 1, folder, body, urgent: false }),
    ),
    broken: endpoint({ method: "GET", path: "/api/public/broken", input: z.object({}), output: Note, access: "anon" }, () => ({ id: "nope" }) as never),
    signedIn: endpoint({ method: "GET", path: "/api/public/me", input: z.object({}), output: z.object({}), access: "anon" }, async (_, a) => {
      await a.requireUser();
      return {};
    }),
    search: endpoint(
      {
        method: "GET",
        path: "/api/public/search",
        input: z.object({ names: z.array(z.string()), filter: z.object({ status: z.string(), limit: z.number() }) }),
        output: z.object({ names: z.array(z.string()), status: z.string(), limit: z.number() }),
        access: "anon",
      },
      ({ names, filter }) => ({ names, ...filter }),
    ),
    toolOnly: endpoint({ serve: ["mcp"], input: z.object({}), output: z.object({}), access: "anon" }, () => ({})),
  },
});

const call = async (path: string, init?: RequestInit) => {
  const response = await app.fetch(new Request(`https://app.test${path}`, init), {}, ctx);
  return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? await response.json() : await response.text() };
};

describe("endpoints over the API", () => {
  it("builds one input from the path and query, converting strings to the schema's types", async () => {
    expect(await call("/api/public/notes/42?urgent=true")).toEqual({ status: 200, body: { id: 42, folder: "inbox", body: "hello", urgent: true } });
  });

  it("reads arrays and objects from the query in bracket notation", async () => {
    expect(await call("/api/public/search?names[]=a&names[]=b&filter[status]=open&filter[limit]=5")).toEqual({ status: 200, body: { names: ["a", "b"], status: "open", limit: 5 } });
  });

  it("merges path parameters with the JSON body", async () => {
    const response = await call("/api/public/folders/work/notes", { method: "POST", headers: { "content-type": "application/json", origin: "https://app.test" }, body: JSON.stringify({ body: "hi" }) });
    expect(response).toEqual({ status: 200, body: { id: 1, folder: "work", body: "hi", urgent: false } });
  });

  it("refuses bad input with 400 and an error naming the field", async () => {
    const response = await call("/api/public/notes/abc");
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/^id: /);
  });

  it("refuses a body over 1 MB on an endpoint without files, whether or not it says its length", async () => {
    const big = JSON.stringify({ body: "x".repeat(1024 * 1024) });
    const told = await app.fetch(new Request("https://x/api/public/folders/inbox/notes", { method: "POST", headers: { "content-type": "application/json" }, body: big }), {}, ctx);
    expect(told.status).toBe(413);
    const stream = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode(big)), c.close()) });
    const untold = await app.fetch(new Request("https://x/api/public/folders/inbox/notes", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit), {}, ctx);
    expect(untold.status).toBe(413);
    const handled = await app.fetch(new Request("https://x/api/public/elsewhere", { method: "POST", headers: { "content-type": "application/json" }, body: big }), {}, ctx);
    expect(await handled.text()).toBe("handler");
  });

  it("takes a body up to the endpoint's own maxBody, and refuses one over it", async () => {
    const own = defineApp(undefined, {
      endpoints: {
        publish: endpoint({ method: "POST", path: "/api/public/publish", input: z.object({ html: z.string() }), output: z.object({ length: z.number() }), access: "anon", maxBody: 2 * 1024 * 1024 }, ({ html }) => ({ length: html.length })),
        rename: endpoint({ method: "POST", path: "/api/public/rename", input: z.object({ html: z.string() }), output: z.object({}), access: "anon", maxBody: 100 }, () => ({})),
      },
    });
    const post = async (path: string, length: number) => {
      const response = await own.fetch(new Request(`https://x/api/public/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html: "x".repeat(length) }) }), {}, ctx);
      return { status: response.status, body: await response.json() };
    };
    expect(await post("publish", 1.5 * 1024 * 1024)).toEqual({ status: 200, body: { length: 1.5 * 1024 * 1024 } });
    expect(await post("publish", 2 * 1024 * 1024)).toEqual({ status: 413, body: { error: "the request is over 2 MB; this endpoint takes up to 2 MB" } });
    expect((await post("rename", 80)).status).toBe(200);
    expect((await post("rename", 100)).status).toBe(413);
  });

  it("refuses a maxBody that is no size a request can have", () => {
    for (const maxBody of [0, 1.5, 100 * 1024 * 1024 + 1]) {
      expect(() => endpoint({ method: "POST", path: "/api/x", input: z.object({}), output: z.object({}), maxBody }, () => ({}))).toThrow(/the endpoint at \/api\/x's maxBody is a whole number of bytes from 1 to 104857600/);
    }
  });

  describe("a plain HTML form", () => {
    const done: string[] = [];
    const taken = endpoint({ method: "POST", path: "/api/public/pages/:id/like", input: z.object({ id: z.string() }), output: z.object({}), access: "anon", forms: true }, ({ id }) => (done.push(`like ${id}`), {}));
    const forms = defineApp((request) => (done.push(new URL(request.url).pathname), new Response("handler")), {
      forms: ["/api/public/contact/:topic"],
      endpoints: {
        delete_page: endpoint({ method: "POST", path: "/api/public/delete_page", input: z.object({ path: z.string(), file: upload().optional() }), output: z.object({}), access: "anon" }, ({ path }) => (done.push(`delete ${path}`), {})),
        like: taken,
      },
    });
    const post = async (path: string, headers: Record<string, string>, body: BodyInit = new URLSearchParams({ path: "/a" })) => {
      done.length = 0;
      const response = await forms.fetch(new Request(`https://app.test${path}`, { method: "POST", headers: { origin: "https://app.test", ...headers }, body }), {}, ctx);
      return { status: response.status, text: await response.text(), done: [...done] };
    };
    const multipart = () => {
      const body = new FormData();
      body.set("path", "/a");
      body.set("file", new File(["x"], "a.txt", { type: "text/plain" }));
      return body;
    };
    const form = { cookie: "s=1", "sec-fetch-mode": "navigate" };

    it("is refused with cookies, changing nothing, in words that name the option", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      for (const body of [new URLSearchParams({ path: "/a" }), multipart()]) {
        const refused = await post("/api/public/delete_page", form, body);
        expect(refused).toMatchObject({ status: 403, done: [] });
        expect(refused.text).toContain("add forms: true to endpoint delete_page");
      }
      const route = await post("/api/public/other", form);
      expect(route).toMatchObject({ status: 403, done: [] });
      expect(route.text).toContain("list the path in defineApp's forms");
      expect((await post("/api/public/delete_page", { cookie: "s=1", "content-type": "text/ping" }, "PING")).status).toBe(403);
      expect(warn).toHaveBeenCalledTimes(4);
      warn.mockRestore();
    });

    it("passes where the endpoint or the app says it takes forms, or with no cookies", async () => {
      expect(await post("/api/public/pages/7/like", form)).toMatchObject({ status: 200, done: ["like 7"] });
      expect(await post("/api/public/contact/sales", form)).toMatchObject({ status: 200, done: ["/api/public/contact/sales"] });
      expect(await post("/api/public/delete_page", { "sec-fetch-mode": "navigate" })).toMatchObject({ status: 200, done: ["delete /a"] });
    });

    it("is told from a script's post of the same body, an upload included", async () => {
      for (const body of [new URLSearchParams({ path: "/a" }), multipart()]) expect(await post("/api/public/delete_page", { cookie: "s=1", "sec-fetch-mode": "cors" }, body)).toMatchObject({ status: 200, done: ["delete /a"] });
    });

    it("option is refused where no form could post", () => {
      const io = { input: z.object({}), output: z.object({}), forms: true };
      expect(() => endpoint({ ...io, method: "GET", path: "/api/x" }, () => ({}))).toThrow(/the endpoint at \/api\/x says forms: true, which is for a POST served over the API/);
      expect(() => endpoint({ ...io, method: "POST", path: "/api/x", serve: ["mcp"] }, () => ({}))).toThrow(/forms: true/);
      for (const path of ["/contact", "/api/*"]) expect(() => defineApp(undefined, { forms: [path] }), path).toThrow(/the app's forms lists paths under \/api\//);
    });
  });

  it("turns EndpointError into its status and message", async () => {
    expect(await call("/api/public/notes/404")).toMatchObject({ status: 404, body: { error: "note not found" } });
  });

  it("keeps the status of a thrown Response, as requireUser throws", async () => {
    expect(await call("/api/public/me")).toMatchObject({ status: 401, body: { error: "sign in first" } });
  });

  it("answers 500 when the output does not match its schema, and logs it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call("/api/public/broken")).status).toBe(500);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("leaves every other request to the handler, including MCP-only endpoints", async () => {
    expect(await call("/api/public/other")).toEqual({ status: 200, body: "handler" });
  });
});

describe("the API's OpenAPI document", () => {
  type Doc = { openapi: string; info: { title: string }; paths: Record<string, Record<string, { operationId: string; "x-platform-access": unknown; requestBody?: unknown; parameters?: { name: string }[] }>> };

  it("serves every API endpoint with its method, path, schemas and access, and no MCP-only one", async () => {
    const { status, body } = await call(OPENAPI_PATH);
    const doc = body as Doc;
    expect(status).toBe(200);
    expect(doc.openapi).toMatch(/^3\.1/);
    expect(doc.paths["/api/public/notes/{id}"]!.get).toMatchObject({ operationId: "getNote", "x-platform-access": { anyone: true } });
    expect(doc.paths["/api/public/notes/{id}"]!.get!.parameters!.map((p) => p.name)).toContain("id");
    expect(doc.paths["/api/public/folders/{folder}/notes"]!.post!.requestBody).toBeDefined();
    expect(JSON.stringify(doc)).not.toContain("toolOnly");
  });

  it("says which level and point each endpoint needs, and documents file inputs", async () => {
    const doc = (await openApiDocument(
      {
        read: endpoint({ method: "GET", path: "/api/notes/:id", input: z.object({ id: z.string() }), output: z.object({}), access: { point: "id", level: "read" } }, () => ({})),
        mine: endpoint({ method: "GET", path: "/api/mine", input: z.object({}), output: z.object({}), access: { level: "write" } }, () => ({})),
        moved: endpoint({ method: "POST", path: "/api/move", input: z.object({ to: z.string() }), output: z.object({}), access: { point: ({ to }) => `folder:${to}`, level: "create" } }, () => ({})),
        attach: endpoint({ method: "POST", path: "/api/attach", input: z.object({ id: z.string(), file: upload() }), output: z.object({}), access: { point: "id", level: "write" } }, () => ({})),
      },
      { title: "notes", url: "https://notes.example" },
    )) as unknown as Doc & { servers: { url: string }[] };
    expect(doc.info.title).toBe("notes");
    expect(doc.servers).toEqual([{ url: "https://notes.example" }]);
    expect(doc.paths["/api/notes/{id}"]!.get!["x-platform-access"]).toEqual({ level: "read", point: "id" });
    expect(doc.paths["/api/mine"]!.get!["x-platform-access"]).toEqual({ level: "write" });
    expect(doc.paths["/api/move"]!.post!["x-platform-access"]).toEqual({ level: "create", point: "computed" });
    expect(doc.paths["/api/attach"]!.post!.requestBody).toBeDefined();
  });
});

describe("endpoint routes", () => {
  const input = z.object({ id: z.number() });
  const output = z.object({});

  it("lists API endpoints with oRPC-style paths and skips MCP-only ones", () => {
    expect(apiRoutes(app.endpoints)).toMatchObject({ getNote: { method: "GET", path: "/api/public/notes/{id}" } });
    expect(apiRoutes(app.endpoints)).not.toHaveProperty("toolOnly");
  });

  it("refuses an API endpoint without a method and path, outside /api, or with an unknown path parameter", () => {
    expect(() => apiRoutes({ a: endpoint({ input, output }, () => ({})) })).toThrow(/method and a path/);
    expect(() => apiRoutes({ a: endpoint({ method: "GET", path: "/notes/:id", input, output }, () => ({})) })).toThrow(/start with \/api\//);
    expect(() => apiRoutes({ a: endpoint({ method: "GET", path: "/api/notes/:nope", input, output }, () => ({})) })).toThrow(/:nope/);
  });
});
