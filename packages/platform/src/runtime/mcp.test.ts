import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EndpointError } from "./endpoint-error.js";
import { endpoint } from "./endpoints.js";
import { serveMcp } from "./mcp-server.js";
import { upload } from "./upload.js";

const endpoints = {
  addNote: endpoint(
    { serve: ["api", "mcp"], method: "POST", path: "/api/notes", description: "Add a note", input: z.object({ body: z.string().min(1) }), output: z.object({ id: z.number(), body: z.string() }) },
    ({ body }) => {
      if (body === "nope") throw new EndpointError(403, "not your note");
      return { id: 1, body };
    },
  ),
  apiOnly: endpoint({ method: "GET", path: "/api/x", input: z.object({}), output: z.object({}) }, () => ({})),
  broken: endpoint({ serve: ["mcp"], input: z.object({}), output: z.object({ id: z.number() }) }, () => ({ id: "x" }) as never),
};

let id = 0;
async function rpc(method: string, params: object = {}) {
  const request = new Request("https://app.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const response = await serveMcp(request, {} as never, "demo", endpoints as never);
  return (await response.json()) as { result?: Record<string, unknown>; error?: unknown };
}

describe("MCP", () => {
  it("tells a connecting client the app's instructions when it has some", async () => {
    const initialize = (instructions?: string) =>
      serveMcp(
        new Request("https://app.test/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
        }),
        {} as never,
        "demo",
        endpoints as never,
        instructions,
      ).then((r) => r.json() as Promise<{ result: { instructions?: string } }>);
    expect((await initialize("Read get_instructions first.")).result.instructions).toBe("Read get_instructions first.");
    expect((await initialize()).result.instructions).toBeUndefined();
  });

  it("lists only endpoints served over MCP, with their input schemas", async () => {
    const { result } = await rpc("tools/list");
    const tools = result!.tools as { name: string; description: string; inputSchema: { properties: object } }[];
    expect(tools.map((t) => t.name).sort()).toEqual(["addNote", "broken"]);
    expect(tools.find((t) => t.name === "addNote")).toMatchObject({ description: "Add a note", inputSchema: { properties: { body: { type: "string" } } } });
  });

  it("calls an endpoint with the tool's arguments and returns its output", async () => {
    const { result } = await rpc("tools/call", { name: "addNote", arguments: { body: "hi" } });
    expect(result).toMatchObject({ content: [{ type: "text", text: JSON.stringify({ id: 1, body: "hi" }) }] });
    expect(result!.isError).toBeFalsy();
  });

  it("reports bad input, a thrown EndpointError and a bad output as tool errors", async () => {
    expect((await rpc("tools/call", { name: "addNote", arguments: { body: "" } })).result).toMatchObject({ isError: true });
    expect((await rpc("tools/call", { name: "addNote", arguments: { body: "nope" } })).result).toMatchObject({ isError: true, content: [{ text: "not your note" }] });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await rpc("tools/call", { name: "broken", arguments: {} })).result).toMatchObject({ isError: true });
    log.mockRestore();
  });

  describe("the size of a call", () => {
    const MB = 1024 * 1024;
    const input = z.object({ body: z.string() });
    const output = z.object({ length: z.number() });
    const small = endpoint({ serve: ["mcp"], input, output }, ({ body }) => ({ length: body.length }));
    const large = endpoint({ serve: ["mcp"], input, output, maxBody: 2 * MB }, ({ body }) => ({ length: body.length }));
    const attach = endpoint({ serve: ["mcp"], input: z.object({ file: upload({ maxBytes: 2 * MB }) }), output }, ({ file }) => ({ length: file.size }));
    const message = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const send = (body: string, tools: object) =>
      serveMcp(new Request("https://app.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body }), {} as never, "demo", tools as never);
    const result = async (body: object, tools: object) => (await (await send(JSON.stringify(body), tools)).json()) as { id: number; result: { isError?: boolean; content: { text: string }[] } };

    it("is up to each tool's own maxBody, 1 MB by default", async () => {
      const tools = { small, large };
      expect((await result(message(1, "large", { body: "x".repeat(1.5 * MB) }), tools)).result.content[0]!.text).toBe(JSON.stringify({ length: 1.5 * MB }));
      expect((await result(message(1, "small", { body: "x".repeat(1.5 * MB) }), tools)).result).toEqual({ isError: true, content: [{ type: "text", text: "the request is 1.5 MB; this tool takes up to 1 MB" }] });
      expect((await result(message(1, "large", { body: "x".repeat(2 * MB) }), tools)).result).toMatchObject({ isError: true, content: [{ text: "the request is 2 MB and 11 bytes; this tool takes up to 2 MB" }] });
    });

    it("counts what the tool is sent, as the API does, not the protocol around it", async () => {
      const body = "x".repeat(MB - JSON.stringify({ body: "" }).length);
      expect((await result(message(1, "small", { body }), { small })).result.isError).toBeFalsy();
    });

    it("is held for each call of a batch", async () => {
      const answers = (await result([message(1, "small", { body: "x".repeat(1.2 * MB) }), message(2, "large", { body: "hi" })], { small, large })) as unknown as Awaited<ReturnType<typeof result>>[];
      expect(answers.map((a) => [a.id, a.result.isError ?? false]).sort()).toEqual([[1, true], [2, false]]);
    });

    it("makes room for a tool's files as base64", async () => {
      const file = { name: "a.bin", type: "", base64: btoa("x".repeat(2 * MB)) };
      expect((await result(message(1, "attach", { file }), { attach })).result.content[0]!.text).toBe(JSON.stringify({ length: 2 * MB }));
    });

    it("is a 413 unread when no tool takes that much, and a body that is not JSON is still a parse error", async () => {
      expect((await send(JSON.stringify(message(1, "small", { body: "x".repeat(1.5 * MB) })), { small })).status).toBe(413);
      const broken = await send("{", { small });
      expect([broken.status, ((await broken.json()) as { error: { code: number } }).error.code]).toEqual([400, -32700]);
    });
  });
});
