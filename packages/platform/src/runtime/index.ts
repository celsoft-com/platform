import { readJsonBody, type Db } from "./shared.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { createAccess, hashToken, LEVELS, LINK_HEADER, linkTarget, MAX_LINKS, requireCap, type Access, type Level, type StaticPoint } from "./access.js";
import { LINK_EXCHANGE_PATH } from "./link-header.js";
import { AUTH_PATH, createAuth, passwordRefusal, pinResetRedirect, RESET_SCREEN, tokensBehindReset, type Auth } from "./auth.js";
import { cappedEmail, createEmail, deployed, type Email, type EmailBindings, type Mail } from "./email.js";
import { quietOnTermination } from "./pool.js";
import { createRedirects, findRedirect, type Redirects } from "./redirects.js";
import { apiHandler, createUploadEndpoint, formRefusals, getMatcher, heldUploads, holdUploads, OPENAPI_PATH, requireDeclaredAccess, withInvalidates, type Endpoint } from "./endpoints.js";
import type { AppContext, Session, User } from "./types.js";
import { createRoutes, features, servedFiles, type Routes } from "./routes.js";
import { createFiles, type Files, type FilesBindings, type FilesBucket } from "./files.js";
import { CREATE_UPLOAD, createHeldUploads, receiveUpload, UPLOADS_PATH, uploadsBucket, type HeldUploadsPlace } from "./held-uploads.js";
import { isForged, limitBody, MAX_PLATFORM_BODY, needsSession, rateLimited, sentByHtml, type RateLimiter } from "./guard.js";
import { cookiePrefix, dropDisguisedCookies, LINK_COOKIE, LINK_COOKIE_DAYS, migrateCookies, parseCookies, withMigratedCookies } from "./cookies.js";
import { callerAddress, guardTokenRoutes, methodLevel, READ_METHODS, tokenCaller, tooMany } from "./api-tokens.js";
import type { z } from "zod";
import { anyMessage, CLIENT_PATH, clientScript, createLive, joinRoom, LIVE_PATH, liveRoom, type Live, type LiveNamespace, type MessageCheck } from "./live.js";
import type { LivePeer } from "./live-client.js";
import { MCP_PATH, mcpCaller, mcpChallenge, WELL_KNOWN } from "./mcp.js";
import { CONNECTED_APPS_API, CONNECTED_APPS_PATH, consentClient, createConnections, mcpGrant, saveCap, serveConnections } from "./connections.js";
import { createOrganizations, PLATFORM_API, serveOrganizations, type Organizations } from "./organizations.js";
import { notFoundPage, pageServer, type Page, type PageCache } from "./pages.js";
import { refusal } from "./endpoint-error.js";
import { createInvites, INVITE_FIELD, INVITE_ONLY, INVITES_API, INVITES_PATH, serveInvites, signupWay, type Invites } from "./invites.js";
import { isScreen, renderApartScreen, renderConnectedAppsScreen, renderInvitesScreen, renderScreen, renderTokensScreen, startsApart, TOKENS_PATH } from "./screens.js";
import { createCache, pageVersion, type Cache } from "./cache.js";
import { conditional } from "./conditional.js";
import { Trace, withTiming } from "./trace.js";

export { LEVELS, LINK_HEADER, MAX_DEPTH, organizationPoint, teamPoint, type Access, type Grant, type Grantee, type Level, type Link, type PointInfo, type PointOptions, type ShareEmail, type StaticPoint } from "./access.js";
export type { Invitation, Member, Organization, Organizations, Team } from "./organizations.js";
export type { Auth } from "./auth.js";
export { EndpointError } from "./endpoint-error.js";
export { endpoint, OPENAPI_PATH, openApiDocument, type Door, type Endpoint, type EndpointDefinition, type Invalidates, type Method } from "./endpoints.js";
export { page, route, type Page, type PageHandler, type PageResult, type PageRoute, type PathParams } from "./pages.js";
export type { Email, EmailMessage } from "./email.js";
export type { FileEntry, Files, Folder, PutOptions, StoredFile, StoredObject } from "./files.js";
export { jsonPath, query } from "./jsonpath.js";
export { size, sizeBeside } from "./size.js";
export { upload, type UploadOptions } from "./upload.js";
export type { QueryOptions, QueryResult } from "./jsonpath.js";
export type { Live } from "./live.js";
export type { Cache } from "./cache.js";
export type { Redirect, Redirects, RedirectStatus } from "./redirects.js";
export type { Routes, Served } from "./routes.js";
export type { Invite, Invites } from "./invites.js";
export type { LiveConnection, LiveHandlers, LivePeer } from "./live-client.js";

export interface PlatformBindings extends EmailBindings, FilesBindings {
  DB?: { connectionString: string };
  APP_URL?: string;
  APP_NAME?: string;
  // The deploy serving this Worker: "production", "preview", "dev" or "test", when it was made,
  // and the commit and branch it was made from.
  DEPLOY_TARGET?: string;
  // testApp's stand-in for Cloudflare's caches.default, so a test sees cached pages as a deploy serves them.
  EDGE_CACHE?: EdgeCache;
  DEPLOY_AT?: string;
  DEPLOY_COMMIT?: string;
  DEPLOY_BRANCH?: string;
  BETTER_AUTH_SECRET?: string;
  AUTH_ORGANIZATIONS?: string;
  AUTH_API_TOKENS?: string;
  // "open" lets anyone sign up; otherwise sign-up needs an invitation once the app has an account.
  AUTH_SIGNUP?: string;
  // The address the app's first owner signs up with, which the instance names; until the app has an
  // owner, no other address may sign up.
  AUTH_OWNER?: string;
  AUTH_LIMIT?: RateLimiter;
  // The ceiling on one client across every limited auth route.
  AUTH_CLIENT_LIMIT?: RateLimiter;
  API_LIMIT?: RateLimiter;
  LIVE?: LiveNamespace;
  LIVE_ROOMS?: string;
  MCP?: string;
  ACCESS?: string;
  // The deployed version, which keys cached pages so every deploy starts with none.
  CF_VERSION_METADATA?: { id: string };
  // "spa" when unknown paths get the frontend's index.html, "files" when they are 404s; absent without a frontend.
  FRONTEND?: string;
  // "on" on previews and in local dev: every response says where its time went, in Server-Timing;
  // "sample" in prod: one request in SAMPLE_EVERY logs it instead.
  TRACE?: string;
}

// Kept out of PlatformBindings, since no app code gets it.
interface UploadsBinding {
  UPLOADS?: FilesBucket;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export type { AnyApp, AppContext, Session, User } from "./types.js";

// The `app` every handler gets, for code outside the handlers that takes it as a parameter:
// `App<typeof schema>` types `app.db` with the app's tables, and `App<typeof schema, Secrets>` adds its secrets.
export type App<Schema extends Record<string, unknown> = Record<string, never>, Secrets extends object = object> = AppContext<Secrets & PlatformBindings, Schema>;

export type Handler<Env, Schema extends Record<string, unknown>> = (request: Request, app: AppContext<Env, Schema>) => Response | Promise<Response>;

// Who may join and send to a live room, and what the app does with messages browsers send.
// Joining and sending are refused unless the app says yes. With a `message` schema, every message
// is checked against it, both from browsers and through app.live.publish.
export interface LiveOptions<Env, Schema extends Record<string, unknown>, Message extends z.ZodType = z.ZodType> {
  message?: Message;
  canJoin?(room: string, user: User | null, app: AppContext<Env, Schema>): boolean | Promise<boolean>;
  canSend?(room: string, user: User | null, app: AppContext<Env, Schema>): boolean | Promise<boolean>;
  onMessage?(room: string, message: z.output<Message>, from: LivePeer | null, app: AppContext<Env, Schema>): void | Promise<void>;
}

function messageCheck(schema: z.ZodType | undefined): MessageCheck {
  if (!schema) return anyMessage;
  return (message) => {
    const result = schema.safeParse(message);
    return result.success ? { ok: true, value: result.data } : { ok: false, error: result.error.issues.map((i) => `${i.path.join(".") || "message"}: ${i.message}`).join("; ") };
  };
}

export interface AppOptions<Env, Schema extends Record<string, unknown>> {
  schema?: Schema;
  // Typed functions served over the API, MCP or both; see `endpoint`.
  endpoints?: Record<string, Endpoint<any, any, AppContext<Env, Schema>>>;
  // The cached pages every endpoint but a GET empties after it succeeds, unless it sets its own.
  invalidates?: "all" | readonly string[];
  // The hand-written paths under /api/ a plain HTML form may post to with the visitor's cookies, each
  // `:name` one segment, such as "/api/contact"; an endpoint says `forms: true` itself.
  forms?: readonly string[];
  // Paths the Worker renders on each request; see `page`.
  pages?: Page[];
  screens?: { stylesheet?: string };
  live?: LiveOptions<Env, Schema>;
  // Control points declared in code, written by every deploy after migrations; see StaticPoint.
  access?: { points?: Record<string, StaticPoint> };
  // What an AI client is told about the app when it connects to /mcp, before it calls any tool.
  mcp?: { instructions?: string };
  pool?: (connectionString: string) => Pool;
}

// What one Worker instance works out once: Better Auth, and which path answers to what.
interface Once {
  // Better Auth, built once per Worker instance: building it runs its plugins' setup queries.
  auth?: Map<string, Auth>;
  // What answers which path, for app.routes: the pages and GET endpoints, and the frontend's files,
  // which the deploy's entry module sets.
  page: (pathname: string) => boolean;
  endpoint: (pathname: string) => boolean;
  files: ReadonlySet<string>;
}


// The database the request being served uses. Better Auth is built once per Worker instance, so
// it reaches the database through requestDb, which hands each call to that request's own
// connection; a Worker cannot share a connection between requests.
interface DbSlot {
  db?: () => Db;
}
const dbSlot = new AsyncLocalStorage<DbSlot>();
const requestDb = new Proxy({} as Db, {
  get(_target, key) {
    const db = dbSlot.getStore()?.db?.();
    if (!db) throw new Error("the auth database was used outside a request");
    const value = Reflect.get(db, key);
    return typeof value === "function" ? value.bind(db) : value;
  },
});

const defaultPool = (connectionString: string) => quietOnTermination(new Pool({ connectionString, max: 5 }));

const json = (body: unknown, status = 200) => Response.json(body, { status });

// Answers who is calling; see platformRoute.
export const CALLER_PATH = "/api/platform/caller";

const notFound: Handler<unknown, Record<string, unknown>> = () => json({ error: "not found" }, 404);

// `Secrets` names the app's secrets, such as `defineApp<{ SESSION_SECRET: string }>`; the
// platform's own bindings are added to it. Pass the app's tables as `schema` for a typed `app.db`.
// Endpoints are answered first; the handler, when given, takes every other /api/ request, and any
// other path gets the one 404 page. A handler or
// endpoint may throw a Response, as `requireUser` does, and it is sent as the answer.
export function defineApp<
  Secrets extends object = object,
  Schema extends Record<string, unknown> = Record<string, never>,
  E extends Record<string, Endpoint<any, any, AppContext<Secrets & PlatformBindings, Schema>>> = Record<string, never>,
  Message extends z.ZodType = z.ZodType,
>(
  handler: Handler<Secrets & PlatformBindings, Schema> | undefined,
  options: AppOptions<Secrets & PlatformBindings, Schema> & { endpoints?: E; live?: LiveOptions<Secrets & PlatformBindings, Schema, Message> } = {},
) {
  type Env = Secrets & PlatformBindings;
  const onMessage = options.live?.onMessage;
  const check = messageCheck(options.live?.message);
  const handle = handler ?? (notFound as Handler<Env, Schema>);
  const endpoints = withInvalidates(options.endpoints ?? {}, options.invalidates);
  const createUpload = createUploadEndpoint(endpoints);
  const provided = createUpload ? { ...endpoints, [CREATE_UPLOAD]: createUpload } : endpoints;
  const api = apiHandler(endpoints);
  const apiWithUploads = createUpload ? apiHandler(provided) : api;
  const pages = pageServer(options.pages ?? []);
  const once: Once = { page: (pathname) => Boolean(pages?.routes(pathname)), endpoint: getMatcher(endpoints), files: new Set() };
  const formRefusal = formRefusals(endpoints, options.forms);
  requireDeclaredAccess(endpoints);
  const undeclared = pages?.undeclared ?? [];

  // One request, answered; `trace` collects where its time goes.
  async function serve(request: Request, env: Env, ctx: ExecutionContext, trace: Trace | undefined): Promise<Response> {
    const url = new URL(request.url);
    // With access on, every endpoint and page says what it checks, so a forgotten check never ships open.
    if (env.ACCESS === "on" && undeclared.length > 0) {
      console.error(`${undeclared.join(", ")} declare no access; add access: { point, level }, { level } or "anon"`);
      return json({ error: "this app is misconfigured; see its logs" }, 500);
    }
    const resources = requestResources(request, env, ctx, options, once, trace);
    const app = asCaller(resources);
    try {
      // The upload URL's secret is all it takes, so it comes before every check of who is calling,
      // and spends only its sender's address's allowance.
      if (createUpload && resources.uploads && url.pathname === UPLOADS_PATH && request.method === "PUT") {
        if (env.API_LIMIT && !(await env.API_LIMIT.limit({ key: callerAddress(request) })).success) return tooMany();
        return await receiveUpload(request, url, resources.uploads);
      }
      if (isForged(request, url)) return json({ error: "changes from another site's pages are refused" }, 403);
      const noForm = url.pathname.startsWith("/api/") && sentByHtml(request) ? formRefusal(url.pathname) : undefined;
      if (noForm) {
        // Logged too, since the visitor who sees the refusal is not who can fix it.
        console.warn(noForm);
        return json({ error: noForm }, 403);
      }
      // One caller cannot spend everyone's capacity: a token, a person, or else an address.
      const limited = env.API_LIMIT && (url.pathname.startsWith("/api/") || url.pathname === MCP_PATH || pages?.owns(url.pathname)) ? env.API_LIMIT : undefined;
      // A request with an API token runs as the token's owner, capped at the token's level.
      const onPage = Boolean(pages?.owns(url.pathname)) && (request.method === "GET" || request.method === "HEAD");
      const tokens = env.AUTH_API_TOKENS === "on" && Boolean(env.BETTER_AUTH_SECRET);
      const holder = await tokenCaller(request, () => resources.db as unknown as NodePgDatabase<Record<string, unknown>>, limited, { tokens, onPage });
      if (holder instanceof Response) return holder;
      let current = app;
      if (holder) current = asCaller(resources, async () => holder.session, holder.cap);
      else if (limited) {
        const caller = (await current.session().catch(() => null))?.user.id ?? callerAddress(request);
        if (!(await limited.limit({ key: caller })).success) return tooMany();
      }
      const live = await liveRoute(request, url, env, current, options);
      if (live) return live;
      if (env.MCP === "on" && env.BETTER_AUTH_SECRET) {
        const answered = await mcpRoute(url, resources, app, resources.uploads ? provided : endpoints);
        if (answered) return answered;
      }
      if (env.BETTER_AUTH_SECRET) {
        const platform = await platformRoute(request, url, env, current, options, createUpload !== undefined);
        if (platform) return platform;
      }
      const moved = env.DB ? (at: URL) => findRedirect(resources.db as unknown as NodePgDatabase<Record<string, unknown>>, at) : undefined;
      const page = await pages?.handle(request, url, current, Boolean(env.BETTER_AUTH_SECRET), pageCache(env, ctx, current), moved);
      if (page) return page;
      const answered = await (resources.uploads ? apiWithUploads : api)?.handle(request, current);
      if (answered) return answered;
      // Hand-written routes live under /api/; any other path no file, page or platform route
      // answers gets the one 404 page, so a broken link is a 404 and app.routes agrees.
      if (!url.pathname.startsWith("/api/")) {
        // A path that moved: the app's redirects are read only here, once nothing else answered.
        if (moved && (request.method === "GET" || request.method === "HEAD")) {
          const answer = await moved(url);
          if (answer) return answer;
        }
        return notFoundPage(url, Boolean(env.BETTER_AUTH_SECRET) && !(await current.session().catch(() => null)));
      }
      // A hand-written route checks no level of its own, so a token's cap is held to its method.
      requireCap(current.cap, methodLevel(request.method));
      return await handle(request, current);
    } catch (thrown) {
      // A thrown Response, such as requireUser's sign-in redirect, is the answer as it stands.
      if (thrown instanceof Response) return thrown;
      // A refusal from app.access or app.organizations in a hand-written route answers like an endpoint's.
      const refused = await refusal(thrown);
      if (refused) return json({ error: refused.message }, refused.status);
      throw thrown;
    } finally {
      resources.close();
    }
  }

  return {
    // Read by the package to generate the browser client's routes; the app's own types come from here.
    endpoints: (options.endpoints ?? {}) as E,
    // Read by the deploy, which gives the Worker a bucket to hold uploads in.
    uploads: createUpload !== undefined,
    // Read by the deploy, which routes these paths to the Worker before static files.
    pages: pages?.claims ?? [],
    // Read by the deploy, which writes them after migrations; requests never do.
    staticPoints: options.access?.points ?? {},
    // The frontend folder's files, relative to it, set by the deploy's entry module and by testApp.
    set staticFiles(files: readonly string[]) {
      once.files = new Set(servedFiles(files));
    },

    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      // Prod times one request in SAMPLE_EVERY into its logs, never into the response.
      const sampled = env.TRACE === "sample" && Math.random() * SAMPLE_EVERY < 1;
      const trace = env.TRACE === "on" || sampled ? new Trace() : undefined;
      return dbSlot.run({}, async () => {
        const migrated = migrateCookies(dropDisguisedCookies(request), env.APP_URL ?? new URL(request.url).origin);
        request = migrated.request;
        const response = withMigratedCookies(await conditional(request, await serve(request, env, ctx, trace)), migrated.setCookies);
        if (!sampled) return withTiming(response, trace);
        console.log(JSON.stringify({ timing: trace!.header(), method: request.method, path: new URL(request.url).pathname, status: response.status }));
        return response;
      });
    },

    // The Durable Object class behind live rooms, exported by the deploy's generated entry module.
    // A browser's message reaches the app's onMessage with the same `app` a request gets.
    LiveRoom: liveRoom((rawEnv) => {
      if (!onMessage) return undefined;
      const env = rawEnv as Env;
      return async (room, message, from) => {
        const pending: Promise<unknown>[] = [];
        const resources = requestResources(new Request(env.APP_URL ?? "https://app.invalid/"), env, { waitUntil: (p) => void pending.push(p) }, options, once);
        const app = asCaller(resources);
        try {
          await dbSlot.run({}, async () => {
            await onMessage(room, message as z.output<Message>, from, app);
            await Promise.allSettled(pending);
          });
        } finally {
          resources.close();
        }
      };
    }, check),
  };
}

// What one request holds whoever is asking: its database pool, email, files, auth, live rooms and
// cache, and the app's origin and name, each made once on first use and shared by every caller
// view of the request, so acting as a token's owner or an MCP client opens no second pool.
interface RequestResources<Env extends PlatformBindings, Schema extends Record<string, unknown>> {
  request: Request;
  env: Env;
  options: AppOptions<Env, Schema>;
  trace: Trace | undefined;
  origin: string;
  appName: string;
  readonly db: NodePgDatabase<Schema>;
  readonly email: Email;
  readonly files: Files;
  readonly auth: Auth;
  readonly live: Live;
  readonly cache: Cache;
  readonly redirects: Redirects;
  readonly routes: Routes;
  // Where uploads are held, once the app has accounts and its deploy has made it the bucket.
  readonly uploads: HeldUploadsPlace | undefined;
  waitUntil(promise: Promise<unknown>): void;
  // Ends the pool after the answer.
  close(): void;
}

const firstOwner = (env: PlatformBindings) => env.AUTH_OWNER?.trim().toLowerCase() || undefined;

function requestResources<Env extends PlatformBindings, Schema extends Record<string, unknown>>(
  request: Request,
  bindings: Env,
  ctx: ExecutionContext,
  options: AppOptions<Env, Schema>,
  once: Once,
  trace?: Trace,
): RequestResources<Env, Schema> {
  // The bucket uploads are held in never reaches app code, which gets `env` as app.env.
  const held = uploadsBucket(bindings as UploadsBinding);
  const { UPLOADS: _held, ...rest } = bindings as Env & UploadsBinding;
  const env = rest as unknown as Env;
  const openPool = options.pool ?? defaultPool;
  const origin = env.APP_URL ?? new URL(request.url).origin;
  let pool: Pool | undefined;
  let db: NodePgDatabase<Schema> | undefined;
  let email: Email | undefined;
  let files: Files | undefined;
  let auth: Auth | undefined;
  let live: Live | undefined;
  let cache: Cache | undefined;
  let redirects: Redirects | undefined;
  let routes: Routes | undefined;

  const resources: RequestResources<Env, Schema> = {
    request,
    env,
    options,
    trace,
    origin,
    appName: env.APP_NAME ?? new URL(origin).hostname,
    get db() {
      if (!env.DB) throw new Error("this app has no database; add `database` to platform.jsonc");
      return (db ??= drizzle((pool ??= trace ? trace.wrap(openPool(env.DB.connectionString)) : openPool(env.DB.connectionString)), { schema: options.schema ?? ({} as Schema) }));
    },
    get email() {
      return (email ??= cappedEmail(createEmail(env), env.AUTH_LIMIT));
    },
    get files() {
      return (files ??= createFiles(env));
    },
    get auth() {
      if (!env.BETTER_AUTH_SECRET) throw new Error("this app has no auth; set `auth: true` in platform.jsonc");
      const slot = dbSlot.getStore();
      if (slot && !slot.db) slot.db = () => resources.db as unknown as Db;
      const requireVerification = env.EMAIL_MODE === "send" || deployed(env);
      const signup = env.AUTH_SIGNUP === "open" ? "open" : "invite";
      const owner = firstOwner(env);
      const key = `${env.BETTER_AUTH_SECRET}\n${origin}\n${requireVerification}\n${signup}\n${resources.appName}\n${owner ?? ""}`;
      const built = (once.auth ??= new Map());
      if (!auth) {
        auth = built.get(key);
        if (!auth) {
          auth = createAuth({ db: slot ? requestDb : (resources.db as unknown as Db), secret: env.BETTER_AUTH_SECRET, baseURL: origin, email: resources.email, requireVerification, signup, appName: resources.appName, owner });
          if (slot) built.set(key, auth);
        }
      }
      return auth;
    },
    get live() {
      return (live ??= createLive(env.LIVE, env.LIVE_ROOMS === "on", messageCheck(options.live?.message)));
    },
    get cache() {
      if (!env.DB) throw new Error("app.cache needs a database; add `database` to platform.jsonc");
      return (cache ??= createCache(() => resources.db as unknown as NodePgDatabase<Record<string, unknown>>));
    },
    get redirects() {
      if (!env.DB) throw new Error("app.redirects needs a database; add `database` to platform.jsonc");
      return (redirects ??= createRedirects(() => resources.db as unknown as NodePgDatabase<Record<string, unknown>>));
    },
    get routes() {
      return (routes ??= createRoutes({ features: features(env), frontend: env.FRONTEND, files: once.files, page: once.page, endpoint: once.endpoint }));
    },
    uploads: held && env.DB && env.BETTER_AUTH_SECRET ? { db: () => resources.db as unknown as Db, bucket: held, origin, secure: new URL(request.url).protocol === "https:" || env.DEPLOY_TARGET === "dev" || env.DEPLOY_TARGET === "test" } : undefined,
    waitUntil: (promise) => ctx.waitUntil(promise),
    close: () => void (pool && ctx.waitUntil(pool.end())),
  };
  return resources;
}

// The `app` one caller gets: the request's shared resources, plus who is asking. `session` is
// set when the caller is already known, as for an API token's owner or an MCP client; `cap` is
// the level an API token or an MCP client is capped at.
function asCaller<Env extends PlatformBindings, Schema extends Record<string, unknown>>(
  resources: RequestResources<Env, Schema>,
  knownSession?: () => Promise<Session | null>,
  cap?: Level,
): AppContext<Env, Schema> {
  const { request, env, trace, origin, appName } = resources;
  let access: Access | undefined;
  let organizations: Organizations | undefined;
  let invites: Invites | undefined;
  const levels = new Map<string, number>();
  let session: Promise<Session | null> | undefined;
  const db = () => resources.db as unknown as NodePgDatabase<Record<string, unknown>>;
  const mail: Mail = {
    get email() {
      return resources.email;
    },
    origin,
    appName,
    waitUntil: (promise) => resources.waitUntil(promise),
    limiter: env.AUTH_LIMIT,
  };

  const app: AppContext<Env, Schema> = {
    env,
    get db() {
      return resources.db;
    },
    get email() {
      return resources.email;
    },
    get files() {
      return resources.files;
    },
    get auth() {
      return resources.auth;
    },
    get live() {
      return resources.live;
    },
    get redirects() {
      return resources.redirects;
    },
    get cache() {
      return resources.cache;
    },
    get routes() {
      return resources.routes;
    },
    cap,
    get invites() {
      if (!env.BETTER_AUTH_SECRET) throw new Error("this app has no auth; set `auth: true` in platform.jsonc");
      return (invites ??= createInvites(db(), () => app.requireUser(), resources.email, origin, appName, cap));
    },
    get access() {
      if (env.ACCESS !== "on") throw new Error("this app has no access; set `access: true` in platform.jsonc");
      const links = [request.headers.get(LINK_HEADER), ...linkCookies(request, origin)].filter((t): t is string => t !== null);
      return (access ??= createAccess(db(), async () => ({ userId: (await app.session())?.user.id ?? null, link: links, cap }), {
        mail,
        // Once per Worker instance; a failure is retried by the next request.
        memo: levels,
      }));
    },
    get organizations() {
      if (!env.BETTER_AUTH_SECRET) throw new Error("this app has no auth; set `auth: true` in platform.jsonc");
      return (organizations ??= createOrganizations(db(), async () => ({ userId: (await app.session())?.user.id ?? null, link: null, cap }), mail, levels));
    },
    session() {
      const find = () => (knownSession ? knownSession() : env.BETTER_AUTH_SECRET ? resources.auth.api.getSession({ headers: request.headers }) : Promise.resolve(null));
      return (session ??= trace ? trace.time("session", "find the session", find) : find());
    },
    async requireUser() {
      const current = await app.session();
      if (!current) {
        // A hand-written HTML route sends the visitor to sign in and come back; the API answers 401.
        const url = new URL(request.url);
        if (env.BETTER_AUTH_SECRET && !url.pathname.startsWith("/api/") && url.pathname !== MCP_PATH && READ_METHODS.includes(request.method)) throw signInRedirect(url);
        throw json({ error: "sign in first" }, 401);
      }
      return current.user;
    },
    waitUntil: (promise) => resources.waitUntil(promise),
  };
  if (resources.uploads) holdUploads(app, createHeldUploads(resources.uploads, async () => (await app.session())?.user.id ?? null));
  return app;
}

// A session for a caller proved some other way than a cookie, such as an OAuth or API token.
async function sessionAs<Env, Schema extends Record<string, unknown>>(app: AppContext<Env, Schema>, userId: string, id: string): Promise<Session | null> {
  const user = await (await app.auth.$context).internalAdapter.findUserById(userId);
  if (!user || (user as { banned?: boolean | null }).banned) return null;
  return { user, session: { id, userId, token: "", expiresAt: new Date(Date.now() + 60_000), createdAt: new Date(), updatedAt: new Date() } } as unknown as Session;
}


const signInRedirect = (url: URL) => new Response(null, { status: 302, headers: { location: `/login?next=${encodeURIComponent(url.pathname + url.search)}`, "cache-control": "no-store" } });

const SAMPLE_EVERY = 100;

export interface EdgeCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

// Cloudflare's Cache API, shared by every visitor in a data center; keyed by the deploy and, with
// a database, by the versions app.cache bumps; absent outside Workers and without a deploy version.
function pageCache<Env extends PlatformBindings, Schema extends Record<string, unknown>>(env: Env, ctx: ExecutionContext, app: AppContext<Env, Schema>): PageCache | undefined {
  const edge = env.EDGE_CACHE ?? (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
  const deploy = env.CF_VERSION_METADATA?.id;
  if (!edge || !deploy) return undefined;
  return {
    version: async (path) => `${deploy}.${env.DB ? await pageVersion(app.db as unknown as NodePgDatabase<Record<string, unknown>>, path) : "0.0"}`,
    match: (key) => edge.match(key),
    put: (key, response) => ctx.waitUntil(edge.put(key, response)),
  };
}

// The link tokens kept as cookies, one per point.
function linkCookies(request: Request, origin: string): string[] {
  const name = `${cookiePrefix(origin)}${LINK_COOKIE}`;
  return parseCookies(request.headers.get("cookie"))
    .filter((c) => c.name.startsWith(name))
    .map((c) => c.value)
    .slice(0, MAX_LINKS);
}

// Keeps a valid link token as an HttpOnly cookie named after its point, so a newer link to the
// same point replaces it; it lasts until the link expires, at most LINK_COOKIE_DAYS. A token that
// opens nothing is a 404, the same as any missing point.
async function exchangeLink(request: Request, origin: string, db: NodePgDatabase<Record<string, unknown>>): Promise<Response> {
  if (request.method !== "POST") return json({ error: "not found" }, 404);
  const body = await readJsonBody<{ link?: unknown }>(request);
  const token = body?.link;
  const target = typeof token === "string" ? await linkTarget(db, token) : null;
  if (!target) return json({ error: "not found" }, 404);
  const days = LINK_COOKIE_DAYS * 86400;
  const seconds = Math.max(1, Math.min(days, target.expires ? Math.floor((target.expires.getTime() - Date.now()) / 1000) : days));
  const prefix = cookiePrefix(origin);
  const name = `${prefix}${LINK_COOKIE}${(await hashToken(target.point)).slice(0, 16)}`;
  const secure = prefix ? "; Secure" : "";
  return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": `${name}=${token}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${secure}` } });
}

// The OAuth server's routes, which exist only for MCP.
const MCP_AUTH_PATHS = ["/oauth2/", "/jwks", "/.well-known/"];

// MCP for AI clients: OAuth discovery under /.well-known/, and /mcp, where each call runs as the
// user its token was issued to.
async function mcpRoute<Env extends PlatformBindings, Schema extends Record<string, unknown>>(
  url: URL,
  resources: RequestResources<Env, Schema>,
  app: AppContext<Env, Schema>,
  endpoints: Record<string, Endpoint<any, any, AppContext<Env, Schema>>>,
): Promise<Response | undefined> {
  const { request, origin, options } = resources;
  if (url.pathname.startsWith(WELL_KNOWN)) return resources.auth.handler(request);
  if (url.pathname !== MCP_PATH) return undefined;
  const caller = await mcpCaller(request, resources.auth, `${origin}${MCP_PATH}`);
  if (!caller) return mcpChallenge(origin);
  // A revoked client's token stops here at once, though it has not expired.
  const grant = await mcpGrant(app.db as unknown as Db, caller.clientId, caller.userId);
  if (!grant) return mcpChallenge(origin);
  const asUser = asCaller(resources, () => sessionAs(app, caller.userId, "mcp"), grant.cap);
  if (!(await asUser.session())) return mcpChallenge(origin);
  const { serveMcp } = await import("./mcp-server.js");
  return await serveMcp(request, asUser, resources.appName, endpoints, options.mcp?.instructions);
}

// Live rooms answer for themselves: the browser client, and joining a room once the app agrees.
async function liveRoute<Env extends PlatformBindings, Schema extends Record<string, unknown>>(
  request: Request,
  url: URL,
  env: Env,
  app: AppContext<Env, Schema>,
  options: AppOptions<Env, Schema>,
): Promise<Response | undefined> {
  if (!url.pathname.startsWith(LIVE_PATH) || env.LIVE_ROOMS !== "on" || !env.LIVE) return undefined;
  if (url.pathname === CLIENT_PATH) return clientScript();
  return joinRoom(request, url, env.LIVE, async (room) => {
    const user = (await app.session())?.user ?? null;
    const canJoin = (await options.live?.canJoin?.(room, user, app)) ?? false;
    // Joining is a GET, so the method check that holds a read token elsewhere lets it in here.
    const canSend = canJoin && app.cap !== "read" && ((await options.live?.canSend?.(room, user, app)) ?? false);
    return { user: user && { id: user.id, name: user.name }, canJoin, canSend };
  });
}

// What the platform answers itself for an app with auth: screens, auth routes, and the sign-in
// check in front of every private /api route.
async function platformRoute<Env extends PlatformBindings, Schema extends Record<string, unknown>>(
  request: Request,
  url: URL,
  env: Env,
  app: AppContext<Env, Schema>,
  options: AppOptions<Env, Schema>,
  createsUploads: boolean,
): Promise<Response | undefined> {
  const path = url.pathname;
  if (path === "/consent" && env.MCP !== "on") return undefined;
  if (request.method === "GET" && startsApart(url)) return renderApartScreen(url, env.APP_NAME ?? url.hostname, options.screens?.stylesheet);
  if (request.method === "GET" && path === "/consent") {
    const clientId = url.searchParams.get("client_id");
    const client = clientId ? await consentClient(app.db as unknown as Db, clientId) : null;
    return renderScreen(path, env.APP_NAME ?? url.hostname, options.screens?.stylesheet, client);
  }
  if (request.method === "GET" && isScreen(path)) {
    const link = path === RESET_SCREEN && env.AUTH_API_TOKENS === "on" ? url.searchParams.get("token") : null;
    const apiTokens = link ? await tokensBehindReset(app.auth, app.db as unknown as Db, link) : 0;
    return renderScreen(path, env.APP_NAME ?? url.hostname, options.screens?.stylesheet, null, { mcp: env.MCP === "on", apiTokens });
  }
  if (request.method === "GET" && path === CONNECTED_APPS_PATH && env.MCP === "on") return renderConnectedAppsScreen(env.APP_NAME ?? url.hostname, options.screens?.stylesheet);
  if (request.method === "GET" && path === TOKENS_PATH && env.AUTH_API_TOKENS === "on") return renderTokensScreen(env.APP_NAME ?? url.hostname, options.screens?.stylesheet);
  if (request.method === "GET" && path === INVITES_PATH) return renderInvitesScreen(env.APP_NAME ?? url.hostname, options.screens?.stylesheet);
  // The platform's own routes take small JSON bodies only; creating uploads is an endpoint, with an endpoint's limit.
  if (path.startsWith(`${AUTH_PATH}/`) || (path.startsWith(PLATFORM_API) && path !== UPLOADS_PATH)) {
    const limited = await limitBody(request, MAX_PLATFORM_BODY);
    if (limited instanceof Response) return limited;
    request = limited;
  }
  if (await rateLimited(request, path, env.AUTH_LIMIT, env.AUTH_CLIENT_LIMIT)) return json({ error: "too many attempts; wait a minute" }, 429);
  if (path === LINK_EXCHANGE_PATH) {
    if (env.ACCESS !== "on") return json({ error: "not found" }, 404);
    return exchangeLink(request, env.APP_URL ?? url.origin, app.db as NodePgDatabase<Record<string, unknown>>);
  }
  if (env.MCP === "on" && (path === CONNECTED_APPS_API || path.startsWith(`${CONNECTED_APPS_API}/`))) {
    const me = await app.requireUser();
    requireCap(app.cap, methodLevel(request.method));
    return serveConnections(request, path, createConnections(app.db as unknown as Db, me.id));
  }
  if (path === INVITES_API || path.startsWith(`${INVITES_API}/`)) {
    await app.requireUser();
    return serveInvites(request, path, app.invites);
  }
  // Better Auth's sign-up hook refuses an uninvited address. Where addresses are confirmed, its
  // refusal answers like a sign-up that worked; where they are not, it is checked here first, before
  // Better Auth tells an address with an account apart, so every refused address gets the same 403.
  const owner = firstOwner(env);
  if (path === `${AUTH_PATH}/sign-up/email` && request.method === "POST" && (env.AUTH_SIGNUP !== "open" || owner) && env.EMAIL_MODE !== "send") {
    const body = await readJsonBody<{ email?: unknown; [INVITE_FIELD]?: unknown }>(request, { clone: true });
    if (typeof body?.email !== "string" || !(await signupWay(app.db as unknown as NodePgDatabase<Record<string, unknown>>, body.email, body[INVITE_FIELD], { open: env.AUTH_SIGNUP === "open", owner }))) return Response.json({ message: INVITE_ONLY, code: "INVITE_ONLY" }, { status: 403 });
  }
  // The API document is the API's own, served with the endpoints.
  if (path === OPENAPI_PATH) return undefined;
  // Who a request is, and the level its API token is capped at, so a script can tell a token
  // capped too low from a resource that is not there; both answer 404 on a point.
  if (path === CALLER_PATH && request.method === "GET") {
    const session = await app.session().catch(() => null);
    if (!session) return json({ error: "sign in, or send an API token" }, 401);
    const { id, email, name } = session.user;
    return json({ user: { id, email, name, role: (session.user as { role?: string }).role ?? null }, cap: app.cap ?? null });
  }
  // Creating uploads is an endpoint of the API's own, which checks more than being signed in.
  if (path === UPLOADS_PATH && request.method === "POST" && createsUploads && heldUploads(app)) {
    await app.requireUser();
    return undefined;
  }
  if (path.startsWith(PLATFORM_API)) {
    if (env.AUTH_ORGANIZATIONS !== "on") return json({ error: "not found" }, 404);
    await app.requireUser();
    return serveOrganizations(request, path, app.organizations);
  }
  // Better Auth's admin routes would let any script holding the session cookie set the owner's
  // password, make accounts or act as anyone, with no password asked; the server calls them as
  // app.auth.api instead.
  if (path.startsWith(`${AUTH_PATH}/admin/`)) return json({ error: "not found" }, 404);
  if (env.MCP !== "on" && MCP_AUTH_PATHS.some((p) => path.startsWith(`${AUTH_PATH}${p}`))) return json({ error: "not found" }, 404);
  const refused = await passwordRefusal(request, path, () => app.auth);
  if (refused) return refused;
  // Revoking is the platform's, which ends the client's tokens too; Better Auth's leaves them working.
  if (path === `${AUTH_PATH}/oauth2/delete-consent`) return json({ error: "not found" }, 404);
  // Allowing a client names the level its MCP calls are capped at, kept before the consent is.
  if (path === `${AUTH_PATH}/oauth2/consent` && request.method === "POST") {
    const body = await readJsonBody<{ accept?: unknown; cap?: unknown; oauth_query?: unknown }>(request, { clone: true });
    if (body?.accept === true) {
      if (!LEVELS.includes(body.cap as Level)) return json({ message: `pick a level: ${LEVELS.join(", ")}` }, 400);
      const clientId = typeof body.oauth_query === "string" ? new URLSearchParams(body.oauth_query).get("client_id") : null;
      if (!clientId) return json({ message: "missing oauth query" }, 400);
      const me = await app.requireUser();
      await saveCap(app.db as unknown as Db, clientId, me.id, body.cap as Level);
    }
  }
  const guarded = await guardTokenRoutes(request, path, env.AUTH_API_TOKENS === "on");
  if (guarded instanceof Response) return guarded;
  if (path === `${AUTH_PATH}/request-password-reset` && request.method === "POST") return app.auth.handler(await pinResetRedirect(request));
  if (path.startsWith(`${AUTH_PATH}/`)) return app.auth.handler(guarded ?? request);

  if (needsSession(path)) await app.requireUser();
  return undefined;
}
