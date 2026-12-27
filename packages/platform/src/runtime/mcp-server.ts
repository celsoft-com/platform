import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { z } from "zod";
import { EndpointError, refusal } from "./endpoint-error.js";
import { callLimit, heldUploads, runEndpoint, type Endpoint } from "./endpoints.js";
import { limitBody, MAX_BODY, MAX_PLATFORM_BODY } from "./guard.js";
import { servesMcp } from "./mcp.js";
import { size, sizeBeside } from "./size.js";
import { mcpInput } from "./upload.js";

// Loaded only when /mcp is called, so the MCP SDK never costs a Worker's startup otherwise.

// A stateless MCP server: each request lists or calls the app's MCP endpoints as tools, with the
// same checks the API applies, and a failure reported as a tool error, as MCP asks.
// `instructions`, when given, is what every client is told about the server when it connects.
export async function serveMcp<App>(request: Request, app: App, name: string, endpoints: Record<string, Endpoint<z.ZodType, z.ZodType, App>>, instructions?: string): Promise<Response> {
  const limits = new Map(Object.entries(endpoints).flatMap(([tool, e]) => (servesMcp(e) ? [[tool, callLimit(e, "mcp")] as const] : [])));
  const read = await readCalls(request, limits);
  if (read instanceof Response) return read;
  const { parsedBody, tooBig } = read;
  const server = new McpServer({ name, version: "1.0.0" }, instructions ? { instructions } : undefined);
  const held = heldUploads(app as object) !== undefined;
  for (const [tool, e] of Object.entries(endpoints)) {
    if (!servesMcp(e)) continue;
    // The SDK's types expect its own Zod shape; the app's Zod 4 object schema is what it validates against.
    const register = server.registerTool.bind(server) as (name: string, config: object, handler: (args: unknown, extra: { requestId: unknown }) => Promise<object>) => void;
    register(tool, { description: e.description ?? tool, inputSchema: mcpInput(e.input, held) }, async (args, { requestId }) => {
      try {
        const refused = tooBig.get(requestId);
        if (refused) throw new EndpointError(413, refused);
        // As a read API token only reads, a client capped at read runs only tools that are GETs.
        if ((app as { cap?: string }).cap === "read" && e.method !== "GET") throw new EndpointError(403, "this connection is capped at read; this tool changes things");
        const output = e.output.parse(await runEndpoint(e, args, app));
        return { content: [{ type: "text" as const, text: JSON.stringify(output) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text" as const, text: await toolError(tool, error) }] };
      }
    });
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request, { parsedBody });
}

interface Calls {
  parsedBody?: unknown;
  // Why each call over its tool's limit is refused, by its request id.
  tooBig: Map<unknown, string>;
}

// Reads a request's calls, holding the body to the largest limit of any tool before it is read, with
// room for the protocol's own fields, and what each call sends its tool to that tool's limit.
async function readCalls(request: Request, limits: Map<string, number>): Promise<Calls | Response> {
  const tooBig = new Map<unknown, string>();
  if (request.method !== "POST") return { tooBig };
  const limited = await limitBody(request, Math.max(MAX_BODY, ...limits.values()) + MAX_PLATFORM_BODY);
  if (limited instanceof Response) return limited;
  const bytes = await limited.arrayBuffer();
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    // No message, which the transport answers as it does any other body that is not one.
    return { parsedBody: null, tooBig };
  }
  for (const message of [parsedBody].flat() as ({ id?: unknown; params?: { name?: string; arguments?: unknown } } | null)[]) {
    const limit = limits.get(message?.params?.name ?? "");
    // Only a body over the limit can hold a call that is, so only then is each call measured.
    if (limit === undefined || bytes.byteLength <= limit) continue;
    const sent = new TextEncoder().encode(JSON.stringify(message?.params?.arguments ?? {})).byteLength;
    if (sent > limit) tooBig.set(message?.id, `the request is ${sizeBeside(sent, limit)}; this tool takes up to ${size(limit)}`);
  }
  return { parsedBody, tooBig };
}

async function toolError(tool: string, error: unknown): Promise<string> {
  const refused = await refusal(error);
  if (refused) return refused.message;
  console.error(`MCP tool ${tool} failed`, error);
  return "the tool failed; see the app's logs";
}
