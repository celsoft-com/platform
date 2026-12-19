// The instance's MCP server at /mcp, for a client signed in as a connector (connector.ts): the agent
// API as tools, each calling the same route an agent's key does, so answers and refusals are the same.
// Loaded only when /mcp is called, as the framework's own MCP server is.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { ADMIN_PATH, type Viewer } from "./setup.ts";

// Calls an agent API route as the connector's admin.
export type Call = (method: "GET" | "POST", route: string, body?: Record<string, unknown>) => Promise<Response>;

type Role = Viewer["role"];
type Args = Record<string, unknown>;

interface Tool {
  description: string;
  input: z.ZodObject;
  // Who is shown the tool; the route itself is what refuses.
  roles: Role[];
  route: (args: Args) => [method: "GET" | "POST", route: string, body?: Args];
  // The instance's page for what only a person does there.
  page?: (args: Args) => string;
  // A refusal before anything is called, for a destructive tool whose confirmation is wrong.
  refuse?: (args: Args) => string | undefined;
}

const ALL: Role[] = ["super", "platform", "app"];
const MANAGERS: Role[] = ["super", "platform"];
const SUPER: Role[] = ["super"];

const name = z.string().describe("The app's name");
const source = z.string().describe("A Source's name, such as pages-deployed, from the sources tool");
const build = z.object({ install: z.string().optional(), build: z.string().optional(), test: z.string().optional() }).describe("Build commands replacing the repo's own scripts; leave one out to use the repo's");
const seg = (value: unknown) => encodeURIComponent(String(value));
const without = (args: Args, ...keys: string[]) => Object.fromEntries(Object.entries(args).filter(([k, v]) => !keys.includes(k) && v !== undefined));

export const TOOLS: Record<string, Tool> = {
  state: {
    description: "Who you act as and in which role, the build machine's problem if it has one, and for the super admin the instance's setup: which keys are set, never their values.",
    input: z.object({}),
    roles: ALL,
    route: () => ["GET", "state"],
    page: () => ADMIN_PATH,
  },
  apps: {
    description: "The apps you see, each with its address, Source and last run.",
    input: z.object({}),
    roles: ALL,
    route: () => ["GET", "apps"],
    page: () => ADMIN_PATH,
  },
  app: {
    description: "One app: its address, Source, email, admins, build commands, its secrets (only whether each is set; the person pastes each on the app's page) and its runs, newest first, each with the steps done, warnings, the error that stopped it and the build's last lines.",
    input: z.object({ name }),
    roles: ALL,
    route: (a) => ["GET", `apps/${seg(a.name)}`],
    page: (a) => `${ADMIN_PATH}/apps/${a.name}`,
  },
  app_inspect: {
    description: "What an app on a Source needs, read from its platform.jsonc: needs, warnings, the account's zones for its address, a suggested name, and for an app that sends email the domains it may send from.",
    input: z.object({ source, dir: z.string().default("").describe("The app's folder in the repo; empty when it is at the root") }),
    roles: MANAGERS,
    route: (a) => ["POST", "apps/inspect", a],
  },
  app_add: {
    description: "Add an app from a Source and queue its first deploy. name never changes; address is a hostname in one of the account's zones; sendFrom is default, own, or a domain app_inspect lists. Its admins are named by a platform admin on its page, never by a tool; its first owner, the only address that may make its first account, is the person you act for.",
    input: z.object({
      source,
      dir: z.string().default(""),
      name: z.string().describe("3 to 50 characters of a-z, 0-9 and single hyphens; it names the app's Worker and never changes"),
      address: z.string().describe("A hostname such as notes.example.com, in one of the account's zones"),
      sendFrom: z.string().optional().describe("For an app that sends email: default, own, or a domain from app_inspect's email.domains"),
      build: build.optional(),
    }),
    roles: MANAGERS,
    route: (a) => ["POST", "apps/add", a],
    page: (a) => `${ADMIN_PATH}/apps/${a.name}`,
  },
  app_settings: {
    description: "Change an app's address, sendFrom or build commands. An address another Worker serves is refused with takeOver, that Worker's name; ask the person, then call again with takeOver to take the address over on the next deploy. A new address or sending domain queues a deploy. Its admins are changed by a platform admin on its page, never by a tool.",
    input: z.object({ name, address: z.string().optional(), takeOver: z.string().optional().describe("The Worker named by a refusal's takeOver, once the person agreed"), sendFrom: z.string().optional(), build: build.optional() }),
    roles: ALL,
    route: (a) => ["POST", `apps/${seg(a.name)}/settings`, without(a, "name")],
    page: (a) => `${ADMIN_PATH}/apps/${a.name}`,
  },
  app_deploy: {
    description: "Deploy an app again from its Source's default branch; follow the run with the app tool.",
    input: z.object({ name }),
    roles: ALL,
    route: (a) => ["POST", `apps/${seg(a.name)}/deploy`],
    page: (a) => `${ADMIN_PATH}/apps/${a.name}`,
  },
  app_remove: {
    description: "Permanent: removes an app, deleting its Workers, previews, connections, keys and DNS records, and its sending domain once no app sends from it. Its database and files stay unless data is true, which deletes them for good. Ask the person first; confirm must be the app's name.",
    input: z.object({ name, confirm: z.string().describe("The app's name, typed again"), data: z.boolean().default(false).describe("true also deletes its Neon database and files, for good; false keeps them") }),
    roles: MANAGERS,
    route: (a) => ["POST", `apps/${seg(a.name)}/remove`, { confirm: a.confirm, data: a.data }],
  },
  sources: {
    description: "The Sources, repos the instance's GitHub App manages, the instance's own first: each with its Upstream, an update waiting, and the apps using it.",
    input: z.object({}),
    roles: MANAGERS,
    route: () => ["GET", "sources"],
    page: () => `${ADMIN_PATH}/sources`,
  },
  source_inspect: {
    description: "What adopting a repo (owner/name or its link) makes: the repo it goes into, and whether its upstream is cloned.",
    input: z.object({ repo: z.string() }),
    roles: SUPER,
    route: (a) => ["POST", "sources/inspect", a],
  },
  source_adopt: {
    description: "Adopt a repo as a Source. An upstream outside the GitHub App's owner answers authorize, a GitHub link the person opens and approves; GitHub returns them to the Sources page, which makes the repo and clones into it.",
    input: z.object({ repo: z.string() }),
    roles: SUPER,
    route: (a) => ["POST", "sources/adopt", a],
    page: () => `${ADMIN_PATH}/sources`,
  },
  source_update: {
    description: "Merge a Source's Upstream's newer version into it; its push deploys every app on it. The instance's own Source is updated only by the super admin, signed in on the Sources page, never by a tool.",
    input: z.object({ name: source }),
    roles: MANAGERS,
    route: (a) => ["POST", `sources/${seg(a.name)}/update`],
  },
  source_clone: {
    description: "Clone a Source's Upstream into it again after a failed clone.",
    input: z.object({ name: source }),
    roles: SUPER,
    route: (a) => ["POST", `sources/${seg(a.name)}/clone`],
  },
  source_remove: {
    description: "Permanent: the instance stops managing a Source, which no app may use; its repo stays on GitHub. Ask the person first; confirm must be the Source's name.",
    input: z.object({ name: source, confirm: z.string().describe("The Source's name, typed again") }),
    roles: SUPER,
    route: (a) => ["POST", `sources/${seg(a.name)}/remove`],
    refuse: (a) => (a.confirm !== a.name ? `Type ${String(a.name)} as confirm to remove it.` : undefined),
  },
  retire: {
    description: "Retire a Worker outside the instance that an app took its address from. By default a dry run: lists what it would delete and keep, and why. dryRun false is permanent: it deletes the old Worker, its Hyperdrive connections, R2 buckets and Neon project; ask the person first.",
    input: z.object({ worker: z.string(), dryRun: z.boolean().default(true).describe("false deletes, for good") }),
    roles: SUPER,
    route: (a) => ["POST", "retire", a],
  },
};

const instructions = (host: string) => `A celsoft Platform Instance at ${host}: it deploys this org's apps from their GitHub repos to Cloudflare Workers. Read https://${host}/skill.md before acting; it says what each step does and what only the person does.
Secrets never pass through you: the Cloudflare token, Neon and Resend keys and an app's secrets are pasted by the person into the instance's own page, which each tool's answer links as page; never ask for one in chat.
Every change answers done, what it confirmed, and on failure error, the sentence that stopped it; relay both as written.
Ask the person before anything that cannot be undone or reaches the public: taking an address over, retiring a Worker, removing an app or Source.
Who signs in, the instance's admins and each app's, and updating the instance's own code are the person's alone, on the instance's pages; send them the page.
Moving a site's content in needs migration tokens, which only Claude Code, or an agent with a shell, can use.`;

const result = (answer: unknown, isError: boolean) => ({ ...(isError ? { isError } : {}), content: [{ type: "text" as const, text: JSON.stringify(answer) }] });

// A stateless server: each request lists or calls the tools the connector's role is shown.
export async function serveMcp(request: Request, who: Viewer, host: string, call: Call): Promise<Response> {
  const server = new McpServer({ name: "platform-instance", version: "1.0.0" }, { instructions: instructions(host) });
  // The SDK's types expect its own Zod shape; the Zod 4 object schema is what it validates against.
  const register = server.registerTool.bind(server) as (name: string, config: object, handler: (args: Args) => Promise<object>) => void;
  for (const [tool, t] of Object.entries(TOOLS)) {
    if (!t.roles.includes(who.role)) continue;
    register(tool, { description: t.description, inputSchema: t.input }, async (args) => {
      const refused = t.refuse?.(args);
      if (refused) return result({ done: [], error: refused }, true);
      const [method, route, body] = t.route(args);
      const response = await call(method, route, body);
      const answer = (await response.json().catch(() => ({ error: `The instance answered ${response.status}.` }))) as Record<string, unknown>;
      const page = t.page?.(args);
      return result({ ...answer, ...(page ? { page: `https://${host}${page}` } : {}) }, !response.ok || typeof answer.error === "string");
    });
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
