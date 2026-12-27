import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createCall } from "./client.js";
import { EndpointError } from "./endpoint-error.js";
import { defineApp, endpoint } from "./index.js";
import { serveMcp } from "./mcp-server.js";
import { mcpInput, openFiles, upload } from "./upload.js";

const ctx = { waitUntil: () => {} };
const filesFromMcp = async (schema: z.ZodType, args: Record<string, unknown>) => (await openFiles(schema, args)).input as Record<string, unknown>;
const input = z.object({ path: z.string(), count: z.number(), file: upload({ maxBytes: 10, types: ["image/*"] }), extra: upload().optional() });

const app = defineApp(undefined, {
  endpoints: {
    put: endpoint({ method: "POST", path: "/api/public/put", input, output: z.object({ path: z.string(), count: z.number(), name: z.string(), type: z.string(), text: z.string(), extra: z.boolean() }), access: "anon" }, async ({ path, count, file, extra }) => ({
      path,
      count,
      name: file.name,
      type: file.type,
      text: await file.text(),
      extra: extra !== undefined,
    })),
  },
});

// A browser on the app's own page, through the runtime's real API handling.
const env = {};
const call = createCall<typeof app>({ put: ["POST", "/api/public/put"] }, { url: "https://app.test", link: () => null, headers: { origin: "https://app.test" }, fetch: (request) => app.fetch(request, env as never, ctx) });
const image = (text: string, type = "image/png") => new File([text], "a.png", { type });

describe("Uploads", () => {
  it("U1: a File passed to call goes as multipart, and the handler gets a File with the other fields typed", async () => {
    expect(await call("put", { path: "/x", count: 2, file: image("hello") })).toEqual({ path: "/x", count: 2, name: "a.png", type: "image/png", text: "hello", extra: false });
  });

  it("U2: a file over maxBytes or of another type is a 400 before the handler runs", async () => {
    const big = await call("put", { path: "/x", count: 1, file: image("01234567890") }).catch((e: unknown) => e);
    expect((big as EndpointError).status).toBe(400);
    expect((big as EndpointError).message).toMatch(/up to 10 bytes/);
    const text = await call("put", { path: "/x", count: 1, file: image("hi", "text/plain") }).catch((e: unknown) => e);
    expect((text as EndpointError).message).toMatch(/not one of image\/\*/);
  });

  it("U3: a body larger than the endpoint's files allow is a 413 before it is read", async () => {
    const response = await app.fetch(new Request("https://app.test/api/public/put", { method: "POST", headers: { origin: "https://app.test", "content-length": String(100 * 1024 * 1024) }, body: "x" }), env as never, ctx);
    expect(response.status).toBe(413);
  });

  it("U4: maxBytes is 1 byte to 100 MB, 10 MB by default", () => {
    expect(() => upload({ maxBytes: 0 })).toThrow(/maxBytes/);
    expect(() => upload({ maxBytes: 100 * 1024 * 1024 + 1 })).toThrow(/100 MB/);
    expect(upload().safeParse(new File([new Uint8Array(10 * 1024 * 1024 + 1)], "f")).success).toBe(false);
  });

  it("U5: over MCP a file is { name, type, base64 }, checked the same and capped at 5 MB", async () => {
    const sent = (mcpInput(input) as z.ZodObject).parse({ path: "/x", count: 1, file: { name: "a.png", type: "image/png", base64: btoa("hello") } });
    const args = await filesFromMcp(input, sent as Record<string, unknown>);
    expect(args.file).toBeInstanceOf(File);
    expect((args.file as File).name).toBe("a.png");
    await expect(filesFromMcp(input, { file: { name: "a", type: "image/png", base64: btoa("01234567890") } })).rejects.toThrow(/up to 10 bytes/);
    await expect(filesFromMcp(input, { file: { name: "a", type: "text/plain", base64: btoa("x") } })).rejects.toThrow(/not one of/);
    expect((mcpInput(z.object({ f: upload({ maxBytes: 50 * 1024 * 1024 }) })) as z.ZodObject).safeParse({ f: { name: "a", base64: "A".repeat(8 * 1024 * 1024) } }).success).toBe(false);
  });
});

const image10 = () => upload({ maxBytes: 10, types: ["image/*"] });
const fallback = new File(["fallback"], "fallback.png", { type: "image/png" });

const chained: Record<string, { field: z.ZodType; absent?: string; description?: string }> = {
  "upload()": { field: image10() },
  ".describe()": { field: image10().describe("the photo"), description: "the photo" },
  ".optional().describe()": { field: image10().optional().describe("the photo"), absent: "none", description: "the photo" },
  ".describe().optional()": { field: image10().describe("the photo").optional(), absent: "none", description: "the photo" },
  ".meta()": { field: image10().meta({ description: "the photo" }), description: "the photo" },
  ".refine()": { field: image10().refine((f) => f.name !== "bad.png", "bad name") },
  "async .refine()": { field: image10().refine(async (f) => f.name !== "bad.png", "bad name") },
  ".mime()": { field: image10().mime(["image/png"]) },
  ".default()": { field: image10().default(fallback), absent: "fallback.png" },
  ".prefault()": { field: image10().prefault(fallback), absent: "fallback.png" },
  ".nullable()": { field: image10().nullable() },
  ".nullish()": { field: image10().nullish(), absent: "none" },
  ".exactOptional()": { field: image10().exactOptional(), absent: "none" },
  ".optional().nonoptional()": { field: image10().optional().nonoptional() },
  ".catch()": { field: image10().catch(fallback), absent: "fallback.png" },
  ".readonly()": { field: image10().readonly() },
  ".brand()": { field: image10().brand("photo") },
  ".transform()": { field: image10().transform((f) => f) },
  ".pipe()": { field: image10().pipe(z.file()) },
};

describe.each(Object.entries(chained))("Upload field chained with %s", (_, { field, absent, description }) => {
  const put = endpoint({ serve: ["api", "mcp"], method: "POST", path: "/api/public/put", input: z.object({ file: field }), output: z.string(), access: "anon" }, ({ file }) => (file instanceof File ? file.name : "none"));
  const own = defineApp(undefined, { endpoints: { put } });
  const post = (body: BodyInit, headers: Record<string, string> = {}) => own.fetch(new Request("https://app.test/api/public/put", { method: "POST", headers: { origin: "https://app.test", ...headers }, body }), env as never, ctx);
  const mcp = async (method: string, params: object = {}) => {
    const request = new Request("https://app.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return ((await (await serveMcp(request, {} as never, "test", { put } as never)).json()) as { result: any }).result;
  };
  const callTool = (args: object) => mcp("tools/call", { name: "put", arguments: args });

  it("U6: over MCP it shows and takes { name, type, base64 }", async () => {
    const { inputSchema } = (await mcp("tools/list")).tools[0];
    const shown = inputSchema.properties.file;
    expect(Object.keys((shown.anyOf?.[0] ?? shown).properties)).toEqual(["name", "type", "base64"]);
    expect(shown.description).toBe(description ? `${description} (a file, as base64, up to 10 bytes)` : "a file, as base64, up to 10 bytes");
    expect(inputSchema.required ?? []).toEqual(absent ? [] : ["file"]);
    expect(await callTool({ file: { name: "a.png", type: "image/png", base64: btoa("hello") } })).toEqual({ content: [{ type: "text", text: '"a.png"' }] });
    if (absent) expect((await callTool({})).content[0].text).toBe(JSON.stringify(absent));
  });

  it("U7: over the API it takes a File, and a body over its limit is a 413 before it is read", async () => {
    const body = new FormData();
    body.set("file", image("hello"));
    const response = await post(body);
    expect([response.status, await response.json()]).toEqual([200, "a.png"]);
    expect((await post("x", { "content-length": String(2 * 1024 * 1024) })).status).toBe(413);
    expect((await own.fetch(new Request("https://app.test/api/platform/openapi.json"), env as never, ctx)).status).toBe(200);
  });
});

describe("Upload field checks over MCP", () => {
  const png = (name: string) => ({ name, type: "image/png", base64: btoa("x") });

  it("U8: a chained field's own checks run, and null is taken only when nullable", async () => {
    await expect(filesFromMcp(z.object({ file: chained[".refine()"]!.field }), { file: png("bad.png") })).rejects.toThrow("file: bad name");
    const nullable = z.object({ file: chained[".nullable()"]!.field });
    expect(await filesFromMcp(nullable, mcpInput(nullable).parse({ file: null }) as Record<string, unknown>)).toEqual({ file: null });
    expect(mcpInput(z.object({ file: image10() })).safeParse({ file: null }).success).toBe(false);
  });

  it("U9: the input's own refinements see the File, and its other fields are parsed once", async () => {
    const refined = z.object({ name: z.string().transform((n) => `${n}!`), file: image10() }).refine(({ name, file }) => name === `${file.name}!`, "the name is not the file's");
    const send = async (name: string) => filesFromMcp(refined, (await mcpInput(refined).parseAsync({ name, file: png("a.png") })) as Record<string, unknown>);
    expect(await send("a.png")).toMatchObject({ name: "a.png!", file: expect.any(File) });
    await expect(send("b.png")).rejects.toThrow("the name is not the file's");
  });
});
