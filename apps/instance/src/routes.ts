// The Worker's routes: a JSON API for the pages (/api/ for claiming, /admin/api/ behind Cloudflare
// Access), the GitHub App's webhook, and the built pages for every other path.

import { appDomains, appRoute, githubEvent, nominate, random, retireRoute, senders, type AppContext } from "./app-routes.ts";
import { appAdmins } from "./apps.ts";
import { APP_PERMISSIONS, Cloudflare, PERMISSIONS, SETUP_PERMISSIONS, SetupError, TokenRevoked } from "./cloudflare.ts";
import * as complete from "./complete.ts";
import { webhookSigned, type GitHubApp } from "./github.ts";
import { machineProblem } from "./machine.ts";
import { callbacks, challenge, decide, describe, discovery, MCP_PATH, OAuthError, register, REGISTER_PATH, saveCallbacks, token, TOKEN_PATH } from "./connector.ts";
import { INSTANCE_RUNS, startInstanceRun } from "./instance-runs.ts";
import { AGENT_PATH, agentViewer, approve, clearWaiting, listed, pending, refuse, requestAccess, revoke, waitingCount, type From } from "./agents.ts";
import { revoke as revokeMigrationToken, vend, type MigrationEnv } from "./migration-tokens.ts";
import { Neon } from "./neon.ts";
import { notices } from "./notices.ts";
import { RELEASE_ASSET } from "./release.ts";
import { runsRoute } from "./run-list.ts";
import { Resend } from "./resend.ts";
import { instanceView, sourceRoute, sourceRows } from "./source-routes.ts";
import { githubCreated, githubInstalled, keyRuns, neon, replaceToken, resend, submitReservation } from "./setup-routes.ts";
import { roleOf, viewer, type InstanceRecord, type Viewer } from "./setup.ts";
import { skillRoute } from "./skill.ts";
import { SETUP_TOKEN_URL, TOKEN_URL } from "./token-links.ts";

export interface Context extends AppContext {
  // The built pages; absent in tests.
  assets?: { fetch: (request: Request) => Promise<Response> };
}

// What a step reports: what it confirmed, and the sentence that stopped it.
export interface StepResult {
  done: string[];
  error?: string;
}

// How old the last look for newer versions may be for a page that opens to go by it.
const RECENT_MS = 60_000;

const RUNNING_PERMISSIONS = [...Object.values(PERMISSIONS), ...Object.values(APP_PERMISSIONS)];
const ALL_PERMISSIONS = [...RUNNING_PERMISSIONS, ...Object.values(SETUP_PERMISSIONS)];

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

// Runs a step, turning its failure into the sentence the page shows: a setup error as written, anything else as a bug to
// report, whose detail only an admin sees: a page `open` to anyone answers a reference the Worker logs it under.
async function attempt(step: (done: string[]) => Promise<unknown>, open = false): Promise<Response> {
  const done: string[] = [];
  try {
    const extra = await step(done);
    return json({ done, ...(extra && typeof extra === "object" ? extra : {}) });
  } catch (error) {
    if (error instanceof SetupError) return json({ done, error: error.message } satisfies StepResult, 400);
    const reference = random(4);
    console.error(`unexpected failure ${reference}:`, error);
    const detail = open ? ` (reference ${reference}). Try again; if it keeps happening, this instance's Worker logs in Cloudflare show what went wrong under that reference.` : `: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
    return json({ done, error: `Something went wrong that the instance did not expect${detail}` } satisfies StepResult, 400);
  }
}

async function body(request: Request): Promise<Record<string, unknown>> {
  return ((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

const build = (ctx: Context) => ({ version: ctx.self.version, deployedAt: ctx.self.deployedAt });

export async function handle(request: Request, ctx: Context): Promise<Response> {
  return secured(await route(request, ctx), new URL(request.url).pathname);
}

async function route(request: Request, ctx: Context): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const { store, self, fetcher } = ctx;
  const post = request.method === "POST";
  const record = await store.get();
  const stage = record?.state ?? "unclaimed";

  // Open to anyone: the reserved email is told only to whoever reserved, by their run below, and
  // the build only until the instance is claimed, when its admins see it signed in.
  if (pathname === "/api/state") {
    return json({ ...(stage !== "claimed" ? { build: build(ctx) } : {}), stage, tokenUrl: SETUP_TOKEN_URL, permissions: ALL_PERMISSIONS });
  }
  if ((pathname === "/api/reserve" || pathname === "/api/reset") && post) {
    // Reserving belongs before the claim and resetting after it.
    if ((pathname === "/api/reset") !== (stage === "claimed")) {
      const error = stage === "claimed" ? "This instance is already claimed; sign in, or reset it at /reset." : "This instance is not claimed yet; reserve it at /.";
      return json({ done: [], error } satisfies StepResult, 409);
    }
    const input = await body(request);
    return attempt(async (done) => submitReservation(ctx, { token: text(input.token), email: text(input.email), resetting: pathname === "/api/reset" }, done), true);
  }
  // How reserving goes, for whoever started it: these pages are public, and its steps name the account's domains.
  const reserving = /^\/api\/reserving\/([\w-]+)$/.exec(pathname)?.[1];
  if (reserving && !post) {
    const run = (await ctx.apps.instanceRuns("claim")).find((r) => r.id === reserving);
    return run ? json({ run, now: new Date().toISOString() }) : json({ error: "There is no such run." }, 404);
  }

  if (pathname === "/github/webhook" && post) {
    if (!ctx.secrets.GITHUB_APP) return new Response("No GitHub App", { status: 404 });
    const event = await request.text();
    const signed = await webhookSigned(JSON.parse(ctx.secrets.GITHUB_APP) as GitHubApp, event, request.headers.get("x-hub-signature-256"));
    if (!signed) return new Response(null, { status: 401 });
    if (record?.state === "claimed") await githubEvent(ctx, request.headers.get("x-github-event"), JSON.parse(event) as Record<string, unknown>);
    return new Response(null, { status: 202 });
  }

  // An agent asks for access; only it ever sees the key, which works once an admin approves.
  if (pathname === `${AGENT_PATH}request` && post) {
    try {
      return json(await requestAccess(store, self.host, text((await body(request)).name), from(request)));
    } catch (error) {
      if (error instanceof SetupError) return json({ error: error.message }, 400);
      throw error;
    }
  }

  // The instance as an MCP connector: OAuth discovery, registration and token, and /mcp itself.
  const connector = await connectorRoute(request, pathname, ctx);
  if (connector) return connector;

  const agent = pathname.startsWith(AGENT_PATH);
  if (!agent && pathname.startsWith("/admin/api/") && forged(request, self.host)) return json({ error: "The admin API takes changes only as JSON from this instance's own pages." }, 403);
  if (pathname.startsWith("/admin/api/") || agent) {
    const who = agent
      ? await agentViewer(store, request.headers.get("authorization"), (email, r) => roleOf(email, r, () => appAdmins(ctx.apps)))
      : await viewer(store, request.headers.get("cf-access-jwt-assertion"), fetcher, Date.now(), () => appAdmins(ctx.apps));
    if (!who) return json({ error: agent ? "This agent's key does not work: it was never approved, was revoked, or the admin who approved it no longer is one." : "Not signed in to this instance." }, 401);
    const route = pathname.slice(agent ? AGENT_PATH.length : "/admin/api/".length);
    // A connector's key is for its MCP tools; on the agent API it would reach what no tool does.
    if (who.connector) {
      return route.startsWith("migration-tokens")
        ? json({ error: "A connector never makes migration tokens; they are sealed to an agent's own key, which Claude Code gets with the instance skill's access command." }, 403)
        : json({ error: `This key is a connector's, and works only at https://${self.host}${MCP_PATH}.` }, 401);
    }
    await noteHost(ctx, record);
    const key = agent ? /^Bearer (pia_[\w-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1] : undefined;
    return api(request, route, who, ctx, key);
  }

  if (pathname.startsWith("/api/")) return json({ error: "Not found." }, 404);
  const skill = ctx.assets && request.method === "GET" ? await skillRoute(pathname, self.host, ctx.assets) : undefined;
  if (skill) return skill;
  // The Worker's own: which commit an instance runs is not for anyone to read.
  if (pathname === `/${RELEASE_ASSET}`) return new Response("Not found", { status: 404 });
  return ctx.assets ? ctx.assets.fetch(request) : new Response("Not found", { status: 404 });
}

// Where a request came from, for the admin approving it: the address Cloudflare saw, and its place.
function from(request: Request): From {
  const ip = request.headers.get("cf-connecting-ip") ?? undefined;
  const cf = (request as { cf?: { city?: string; region?: string; country?: string } }).cf;
  const place = [cf?.city, cf?.region, cf?.country].filter(Boolean).join(", ") || undefined;
  return { ...(ip ? { ip } : {}), ...(place ? { place } : {}) };
}

// A signed-in admin's browser sends the Access session with any request a page elsewhere makes, so
// a change counts only as JSON (no form sends it) from this instance's own origin.
function forged(request: Request, host: string): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const sameOrigin = request.headers.get("origin") === `https://${host}` || request.headers.get("sec-fetch-site") === "same-origin";
  const type = request.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase();
  return !sameOrigin || type !== "application/json";
}

// The pages run only their own scripts and talk only to this instance; the one form they submit
// elsewhere creates the GitHub App. No page elsewhere frames them to trick a click.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self' https://github.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join("; ");

const SECURITY_HEADERS = {
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // Never the path, which can hold an agent's approval link; stricter would null the Origin of the form GitHub's App is made with.
  "referrer-policy": "strict-origin",
  "strict-transport-security": "max-age=31536000",
};

// No window that opened a page keeps a hold on it, except the connector sign-in page: it takes and
// shows no secret, and a client that opened it in a popup may wait for window.opener on its callback.
function secured(response: Response, pathname: string): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  headers.set("cross-origin-opener-policy", pathname === "/admin/connect" ? "unsafe-none" : "same-origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Scheduled checks have no request to learn the instance's address from.
async function noteHost(ctx: Context, record: InstanceRecord | undefined): Promise<void> {
  if (record?.state === "claimed" && record.host !== ctx.self.host) await ctx.store.change({ kind: "set", fields: { host: ctx.self.host } });
}

// The admin API, as a signed-in admin, an agent's key or a connector's tool calls it; only an agent's
// own key opens a migration token.
async function api(request: Request, route: string, who: Viewer, ctx: Context, agentKey?: string): Promise<Response> {
  const post = request.method === "POST";
  if (route === "apps" || route.startsWith("apps/")) return appRoute(request, route.slice("apps/".length), who, ctx);
  if (route === "sources" || route.startsWith("sources/")) return sourceRoute(request, route.slice("sources/".length), who, ctx);
  if ((route === "migration-tokens" || route === "migration-tokens/revoke") && post) {
    const input = await body(request);
    return attempt(async (done) => {
      const env = migrationEnv(ctx, await complete.claimed(ctx));
      return route === "migration-tokens" ? vend(env, who, agentKey, input, done) : revokeMigrationToken(env, who, input, done);
    });
  }
  if (route === "retire" && post) {
    const input = await body(request);
    return attempt(async (done) => retireRoute(ctx, who, input, done));
  }
  return admin(request, route, who, ctx);
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-expose-headers": "www-authenticate", "access-control-allow-methods": "GET, POST, OPTIONS" };

function cors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// MCP clients, some running in a browser, sign in by OAuth and call /mcp with the key they were given.
async function connectorRoute(request: Request, pathname: string, ctx: Context): Promise<Response | undefined> {
  const { host } = ctx.self;
  const open = pathname === MCP_PATH || pathname === REGISTER_PATH || pathname === TOKEN_PATH || pathname.startsWith("/.well-known/oauth-");
  if (!open) return undefined;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const found = discovery(pathname, host);
  if (found) return cors(json(found));
  if (pathname === REGISTER_PATH && request.method === "POST") {
    try {
      return cors(json(register(await body(request)), 201));
    } catch (error) {
      if (error instanceof OAuthError) return cors(json({ error: error.code, error_description: error.message }, 400));
      throw error;
    }
  }
  if (pathname === TOKEN_PATH && request.method === "POST") {
    const type = request.headers.get("content-type") ?? "";
    const form = type.includes("application/json") ? new URLSearchParams(Object.entries(await body(request)).map(([k, v]) => [k, String(v)])) : new URLSearchParams(await request.text());
    try {
      return cors(json(await token(ctx.store, ctx.apps, form)));
    } catch (error) {
      if (error instanceof OAuthError) return cors(json({ error: error.code, error_description: error.message }, 400));
      throw error;
    }
  }
  if (pathname === MCP_PATH) {
    const who = await agentViewer(ctx.store, request.headers.get("authorization"), (email, r) => roleOf(email, r, () => appAdmins(ctx.apps)));
    if (!who) return cors(challenge(host));
    await noteHost(ctx, await ctx.store.get());
    const { serveMcp } = await import("./mcp.ts");
    const call = (method: "GET" | "POST", route: string, input?: Record<string, unknown>) =>
      api(new Request(`https://${host}${AGENT_PATH}${route}`, { method, ...(input ? { body: JSON.stringify(input), headers: { "content-type": "application/json" } } : {}) }), route, who, ctx);
    return cors(await serveMcp(request, who, host, call));
  }
  return cors(json({ error: "Not found." }, 404));
}

async function admin(request: Request, route: string, who: Viewer, ctx: Context): Promise<Response> {
  let record = (await ctx.store.get()) as InstanceRecord;

  if (route === "state") {
    const manages = who.role !== "app";
    const [builder] = await Promise.all([
      manages ? machine(ctx, record) : {},
      // GitHub not answering stops no page; Settings, GitHub says why it does not.
      manages && complete.watchGitHubApp(ctx).catch((error: unknown) => console.error("looking at the GitHub App", error)),
    ]);
    record = (await ctx.store.get()) as InstanceRecord;
    const base = { build: build(ctx), viewer: who, notices: await notices(ctx, record, who), ...(manages ? { agents: listed(record, who), waiting: waitingCount(record), ...builder } : {}) };
    if (who.role !== "super") return json(base);
    const setup = record.setup ?? {};
    const github = setup.github ? { slug: setup.github.slug, owner: setup.github.owner } : undefined;
    return json({
      ...base,
      setup: { tokenWorks: await complete.tokenWorks(ctx), setupToken: setup.setupToken === true, github },
      // Secrets are write-only: no part of one ever leaves the Worker, only whether it is set.
      settings: {
        cloudflare: { token: "" },
        github: { app: github?.slug ?? "", owner: github?.owner ?? "" },
        database: { neonKey: "" },
        email: { resendKey: "", sender: record.sender?.app ?? "" },
        admins: { emails: record.admins ?? [] },
        addresses: { domains: record.appDomains ?? [] },
        agents: {},
        connectors: { callbacks: callbacks(record) },
      },
      senders: await senders(ctx),
      sending: record.sender?.domain,
      configured: { token: !!ctx.secrets.CLOUDFLARE_API_TOKEN, neonKey: !!ctx.secrets.NEON_API_KEY, resendKey: !!ctx.secrets.RESEND_API_KEY },
      runs: await keyRuns(ctx, record),
      now: new Date().toISOString(),
      tokenUrl: TOKEN_URL,
      permissions: RUNNING_PERMISSIONS,
      ...(record.state === "claimed" && setup.github ? { instance: await instanceView(ctx, record), sources: await sourceRows(ctx, record) } : {}),
    });
  }

  // Every page reads it again and again, so it asks no one but the instance's own storage, and GitHub while its
  // App misses a permission: GitHub sends no word of one added to the App, only of one accepted.
  if (route === "notices" && request.method === "GET") {
    if (record.lacking && who.role !== "app") {
      await complete.watchGitHubApp(ctx).catch((error: unknown) => console.error("looking at the GitHub App", error));
      record = (await ctx.store.get()) as InstanceRecord;
    }
    return json({ notices: await notices(ctx, record, who), now: new Date().toISOString() });
  }
  if ((route === "runs" || route.startsWith("runs/")) && request.method === "GET") {
    const found = await runsRoute(ctx, record, who, route.slice("runs/".length));
    return found ? json(found) : json({ error: "There is no such run, or it is one you do not see." }, 404);
  }
  const kind = INSTANCE_RUNS.find((k) => k === route);
  if (kind) {
    if (who.role === "app") return json({ error: "Only the super admin and platform admins see the instance's own checks." }, 403);
    if (request.method === "GET") return json({ runs: (await ctx.apps.instanceRuns(kind)).reverse(), now: new Date().toISOString() });
    // A page that opens shares a look just made; someone asking again gets a new one.
    const recent = (await body(request)).recent === true;
    return attempt(async (done) => {
      const { run, already } = await startInstanceRun(ctx, kind, who.email, { within: recent ? RECENT_MS : 0 });
      const what = { look: "look for newer versions", check: "check of the instance and its apps" }[kind];
      done.push(!already ? `Started a ${what}.` : run.finishedAt ? `The last ${what} is under a minute old.` : `A ${what} is under way already, by ${run.by}.`);
      return { run: run.id };
    });
  }

  if (route.startsWith("agents/")) return agentsRoute(request, route.slice("agents/".length), who, ctx);
  if (route === "connect") return connectRoute(request, who, ctx);

  if (who.role !== "super") return json({ error: "Only the super admin can change this instance's setup." }, 403);
  if (route === "keys" && request.method === "GET") return json({ runs: await keyRuns(ctx, record), now: new Date().toISOString() });
  if (who.agent) return json({ error: "An agent never changes the instance's credentials or admins; the super admin does that signed in." }, 403);

  if (request.method !== "POST") return json({ error: "Not found." }, 404);
  const input = await body(request);

  switch (route) {
    case "token":
      return attempt((done) => replaceToken(ctx, who, text(input.token), done));
    case "github/start":
      try {
        return json(await complete.githubStart(ctx, text(input.owner)));
      } catch (error) {
        if (error instanceof SetupError) return json({ done: [], error: error.message } satisfies StepResult, 400);
        throw error;
      }
    case "github/created":
      return attempt((done) => githubCreated(ctx, who, text(input.code), text(input.state), done));
    case "github/installed":
      return attempt(() => githubInstalled(ctx, who, text(input.installation_id)));
    case "settings": {
      const changes = (input.changes ?? {}) as Record<string, unknown>;
      switch (input.category) {
        case "cloudflare":
          return attempt((done) => replaceToken(ctx, who, text(changes.token), done));
        case "database":
          return attempt((done) => neon(ctx, who, text(changes.neonKey), done));
        case "email":
          if (changes.sender !== undefined) return attempt((done) => nominate(ctx, who, text(changes.sender), done));
          return attempt((done) => resend(ctx, who, text(changes.resendKey), done));
        case "admins":
          return attempt((done) => complete.admins(ctx, (Array.isArray(changes.emails) ? changes.emails : []).map(String).join("\n"), done));
        case "addresses":
          return attempt((done) => appDomains(ctx, changes.domains, done));
        case "connectors":
          return attempt((done) => saveCallbacks(ctx.store, (Array.isArray(changes.callbacks) ? changes.callbacks : []).map(String), done));
      }
      return json({ done: [], error: "That setting cannot be changed here." } satisfies StepResult, 400);
    }
  }
  return json({ error: "Not found." }, 404);
}

function migrationEnv(ctx: Context, record: InstanceRecord): MigrationEnv {
  if (!ctx.secrets.CLOUDFLARE_API_TOKEN) throw new SetupError("This instance has no Cloudflare token; the super admin adds it in Settings.");
  if (!ctx.secrets.NEON_API_KEY) throw new SetupError("This instance has no Neon key; the super admin adds one in Settings, Database.");
  return { cf: new Cloudflare(ctx.secrets.CLOUDFLARE_API_TOKEN, ctx.fetcher, true), neon: new Neon(ctx.secrets.NEON_API_KEY, ctx.fetcher), account: record.account, apps: ctx.apps, fetcher: ctx.fetcher, now: Date.now };
}

// Checked on every visit, so the first page after a deploy names a missing build machine before any app is added.
async function machine(ctx: Context, record: InstanceRecord): Promise<{ machine?: string }> {
  if (record.state !== "claimed" || !ctx.secrets.CLOUDFLARE_API_TOKEN) return {};
  try {
    const found = await machineProblem(new Cloudflare(ctx.secrets.CLOUDFLARE_API_TOKEN, ctx.fetcher, true), record.account, record.script);
    return found ? { machine: found.problem } : {};
  } catch (error) {
    // A token that stopped working has its own page.
    if (error instanceof TokenRevoked) return {};
    if (error instanceof SetupError) return { machine: `The instance could not check its build machine: ${error.message}` };
    throw error;
  }
}

// Approving, refusing and revoking agents: people signed in only, never an agent, and never an app admin.
async function agentsRoute(request: Request, route: string, who: Viewer, ctx: Context): Promise<Response> {
  if (who.agent || who.role === "app") return json({ error: "Only the super admin and platform admins, signed in, manage agents." }, 403);
  if (request.method === "GET") {
    const found = await pending(ctx.store, route);
    return found ? json(found) : json({ error: "This request is gone: it was approved or refused already, or is over 15 minutes old. Ask the agent for a new link." }, 404);
  }
  if (request.method !== "POST") return json({ error: "Not found." }, 404);
  const input = await body(request);
  const id = text(input.id);
  switch (route) {
    case "approve":
      return attempt((done) => approve(ctx.store, who, id, text(input.code), done));
    case "refuse":
      return attempt((done) => refuse(ctx.store, id, done));
    case "revoke":
      return attempt((done) => revoke(ctx.store, who, id, done));
    case "clear":
      return attempt((done) => clearWaiting(ctx.store, done));
  }
  return json({ error: "Not found." }, 404);
}

// The connector sign-in page, /admin/connect: any admin, signed in, approves an MCP client to act as them.
async function connectRoute(request: Request, who: Viewer, ctx: Context): Promise<Response> {
  if (who.agent) return json({ error: "Only a person, signed in, connects an app to this instance." }, 403);
  try {
    if (request.method === "GET") return json(await describe(ctx.store, ctx.self.host, new URL(request.url).searchParams, who));
    if (request.method !== "POST") return json({ error: "Not found." }, 404);
    const input = await body(request);
    return json(await decide(ctx.store, ctx.apps, ctx.self.host, new URLSearchParams(text(input.query)), who, input.approve === true));
  } catch (error) {
    if (error instanceof SetupError) return json({ error: error.message }, 400);
    throw error;
  }
}
