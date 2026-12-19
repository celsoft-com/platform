import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { z } from "zod";
import { EndpointError, refusal } from "./endpoint-error.js";
import { heldUploads, runEndpoint, type Endpoint } from "./endpoints.js";
import { servesMcp } from "./mcp.js";
import { mcpInput } from "./upload.js";

// Loaded only when /mcp is called, so the MCP SDK never costs a Worker's startup otherwise.

// A stateless MCP server: each request lists or calls the app's MCP endpoints as tools, with the
// same checks the API applies, and a failure reported as a tool error, as MCP asks.
// `instructions`, when given, is what every client is told about the server when it connects.
export async function serveMcp<App>(request: Request, app: App, name: string, endpoints: Record<string, Endpoint<z.ZodType, z.ZodType, App>>, instructions?: string): Promise<Response> {
  const server = new McpServer({ name, version: "1.0.0" }, instructions ? { instructions } : undefined);
  const held = heldUploads(app as object) !== undefined;
  for (const [tool, e] of Object.entries(endpoints)) {
    if (!servesMcp(e)) continue;
    // The SDK's types expect its own Zod shape; the app's Zod 4 object schema is what it validates against.
    const register = server.registerTool.bind(server) as (name: string, config: object, handler: (args: unknown) => Promise<object>) => void;
    register(tool, { description: e.description ?? tool, inputSchema: mcpInput(e.input, held) }, async (args) => {
      try {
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
  return transport.handleRequest(request);
}

async function toolError(tool: string, error: unknown): Promise<string> {
  const refused = await refusal(error);
  if (refused) return refused.message;
  console.error(`MCP tool ${tool} failed`, error);
  return "the tool failed; see the app's logs";
}
