import { beforeEach, describe, expect, test, vi } from "vitest";
import { readConfig, type Placed, type Sender } from "./apps.ts";
import { Cloudflare, SetupError } from "./cloudflare.ts";
import { deploy, cleanup, namespaceId, pendingMigrations, remove, runStep, STEP_TRIES, type Builder, type DeployEnv, type Progress, type Run, type Wrangler } from "./deploy.ts";
import { finishAll } from "./emptying.ts";
import { MemoryApps } from "./memory-apps.ts";
import { Neon } from "./neon.ts";
import { Resend } from "./resend.ts";

const PAGES = JSON.stringify({
  name: "pages",
  hostname: "pages-dev.celsoft.com",
  worker: "src/worker.ts",
  frontend: { dir: "dist" },
  compatibilityDate: "2026-10-01",
  database: true,
  email: true,
  auth: { signup: "invite", apiTokens: true },
  files: true,
  mcp: true,
  access: true,
});

const COMMIT = "a".repeat(40);
const PR_COMMIT = "b".repeat(40);
const DB_URI = "postgresql://neondb_owner:pw@ep-1.us-east-2.aws.neon.tech/neondb?sslmode=require";
const BRANCH_URI = "postgresql://neondb_owner:pw@ep-2.us-east-2.aws.neon.tech/neondb?sslmode=require";

// What the app's own framework would hand back: some of it hostile, as any app's could be.
const WRANGLER: Wrangler = {
  compatibility_date: "2026-10-01",
  compatibility_flags: ["nodejs_compat"],
  vars: { APP_NAME: "pages", AUTH_SIGNUP: "invite", MCP: "on", "bad name": "x" },
  assets: { not_found_handling: "404-page", run_worker_first: ["/api/*"] },
  durable_objects: { bindings: [{ name: "LIVE", class_name: "LiveRoom" }, { name: "STEAL", class_name: "InstanceState", script_name: "platform" }] },
  migrations: [{ tag: "live-rooms-v1", new_sqlite_classes: ["LiveRoom"] }],
  ratelimits: [
    { name: "AUTH_LIMIT", simple: { limit: 10, period: 60 } },
    { name: "API_LIMIT", simple: { limit: 1200, period: 60 } },
  ],
};

type Call = { method: string; url: URL; body: unknown };

class World {
  calls: Call[] = [];
  scripts = new Map<string, { migration_tag?: string; secrets: string[] }>();
  domains: { id: string; hostname: string; service: string; zone_id: string }[] = [];
  nextDomain = 100;
  // Whether attaching a hostname another Worker holds is refused, and Workers no hostname attaches to.
  refuseHeld = false;
  refuseAttach: string[] = [];
  records: { id: string; type: string; name: string; content: string; comment?: string }[] = [];
  hyperdrives: { id: string; name: string; origin: { host: string; user: string; database: string } }[] = [];
  buckets = new Set<string>();
  // Buckets still holding files, which R2 refuses to delete, and each bucket's lifecycle rules.
  holding = new Set<string>();
  lifecycles = new Map<string, unknown[]>();
  projects = new Map<string, { branches: { id: string; name: string; default: boolean }[] }>();
  mailDomains: { id: string; name: string; status: string; records: unknown[] }[] = [];
  keys: { id: string; name: string }[] = [];
  // How many sending domains Resend's plan holds.
  domainLimit = Infinity;
  upload?: { metadata: Record<string, any>; modules: string[] };
  // Tokens the instance's GitHub App minted, with what each may do.
  tokens: { token: string; permissions: Record<string, string> }[] = [];
  files: Record<string, string> = { "platform.jsonc": PAGES };
  containerApps: { id: string; name: string; durable_objects: { namespace_id: string } }[] = [{ id: "c1", name: "platform-builder", durable_objects: { namespace_id: "ns-builder" } }];

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    let body: unknown = init?.body;
    if (typeof body === "string") body = JSON.parse(body);
    if (body instanceof FormData) {
      const metadata = JSON.parse(await (body.get("metadata") as Blob).text());
      const modules = [...body.keys()].filter((k) => k !== "metadata");
      body = { metadata, modules };
    }
    this.calls.push({ method, url, body });
    const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
    const path = url.pathname;
    const host = url.host;

    if (host === "api.cloudflare.com") {
      let m: RegExpExecArray | null;
      if (path === "/client/v4/accounts/acct/workers/durable_objects/namespaces") return ok([{ id: "ns-builder", class: "Builder", script: "platform" }]);
      if (path === "/client/v4/accounts/acct/containers/applications") return ok(this.containerApps);
      if (path === "/client/v4/accounts/acct/workers/scripts" && method === "GET") return ok([...this.scripts].map(([id, s]) => ({ id, migration_tag: s.migration_tag })));
      if ((m = /\/workers\/scripts\/([^/]+)\/secrets$/.exec(path))) return ok(this.scripts.get(decodeURIComponent(m[1]!))?.secrets.map((name) => ({ name })) ?? []);
      if ((m = /\/workers\/scripts\/([^/]+)\/assets-upload-session$/.exec(path))) return ok({ jwt: "session-jwt", buckets: [["h1"]] });
      if ((m = /\/workers\/scripts\/([^/]+)\/subdomain$/.exec(path))) return ok({});
      if ((m = /\/workers\/scripts\/([^/?]+)$/.exec(path))) {
        const name = decodeURIComponent(m[1]!);
        if (method === "DELETE") {
          this.scripts.delete(name);
          this.domains = this.domains.filter((d) => d.service !== name);
          return ok({});
        }
        const upload = body as { metadata: Record<string, any>; modules: string[] };
        this.upload = upload;
        const secrets = upload.metadata.bindings.filter((b: any) => b.type === "secret_text").map((b: any) => b.name);
        const before = this.scripts.get(name);
        this.scripts.set(name, { migration_tag: upload.metadata.migrations?.new_tag ?? before?.migration_tag, secrets: [...new Set([...(before?.secrets ?? []), ...secrets])] });
        return ok({ id: name });
      }
      if (path.endsWith("/workers/domains") && method === "GET") return ok(this.domains.filter((d) => d.hostname === url.searchParams.get("hostname")));
      // Cloudflare answers deleting a custom domain with 204 and no body.
      if ((m = /\/workers\/domains\/([^/]+)$/.exec(path)) && method === "DELETE") return (this.domains = this.domains.filter((d) => d.id !== m![1])), new Response(null, { status: 204 });
      if (path.endsWith("/workers/domains") && method === "PUT") {
        const b = body as { hostname: string; service: string; zone_id: string };
        const held = this.domains.some((d) => d.hostname === b.hostname && d.service !== b.service);
        if (this.refuseAttach.includes(b.service) || (held && this.refuseHeld)) return Response.json({ success: false, errors: [{ code: 100117, message: "hostname already in use" }], result: null }, { status: 409 });
        this.domains.push({ id: `d${this.nextDomain++}`, ...b });
        return ok({});
      }
      if (path.endsWith("/hyperdrive/configs") && method === "GET") return ok(this.hyperdrives);
      if (path.endsWith("/hyperdrive/configs") && method === "POST") {
        const b = body as { name: string; origin: { host: string; user: string; database: string } };
        const h = { id: `h-${b.name}`, name: b.name, origin: b.origin };
        this.hyperdrives.push(h);
        return ok(h);
      }
      if ((m = /\/hyperdrive\/configs\/([^/]+)$/.exec(path)) && method === "DELETE") {
        this.hyperdrives = this.hyperdrives.filter((h) => h.id !== m![1]);
        return ok({});
      }
      if ((m = /\/r2\/buckets\/([^/]+)$/.exec(path))) {
        if (method === "GET") return this.buckets.has(m[1]!) ? ok({}) : Response.json({ success: false, errors: [{ code: 10006, message: "not found" }] }, { status: 404 });
        if (method === "DELETE" && this.holding.has(m[1]!)) return Response.json({ success: false, errors: [{ code: 10008, message: "The bucket you tried to delete is not empty" }] }, { status: 409 });
        if (method === "DELETE") return this.buckets.delete(m[1]!), ok({});
      }
      if ((m = /\/r2\/buckets\/([^/]+)\/lifecycle$/.exec(path))) return this.lifecycles.set(m[1]!, (body as { rules: unknown[] }).rules), ok({});
      if (path.endsWith("/r2/buckets") && method === "POST") return this.buckets.add((body as { name: string }).name), ok({});
      if (path === "/client/v4/zones" && method === "GET") return ok([{ id: "z1", name: "acme.dev" }]);
      if (path === "/client/v4/zones/z1/dns_records" && method === "GET") {
        const name = url.searchParams.get("name");
        const comment = url.searchParams.get("comment");
        return ok(this.records.filter((r) => (name ? r.name === name : true) && (comment ? r.comment === comment : true)));
      }
      if (path === "/client/v4/zones/z1/dns_records" && method === "POST") {
        const r = { id: `r${this.records.length}`, ...(body as { type: string; name: string; content: string; comment: string }) };
        this.records.push(r);
        return ok(r);
      }
      if ((m = /\/dns_records\/([^/]+)$/.exec(path)) && method === "DELETE") return (this.records = this.records.filter((r) => r.id !== m![1])), ok({});
    }

    if (host === "console.neon.tech") {
      let m: RegExpExecArray | null;
      if (path === "/api/v2/projects" && method === "POST") {
        this.projects.set("proj-1", { branches: [{ id: "br-main", name: "main", default: true }] });
        return Response.json({ project: { id: "proj-1", region_id: "aws-us-east-2", pg_version: 18 } });
      }
      if ((m = /^\/api\/v2\/projects\/([^/]+)$/.exec(path))) {
        if (method === "DELETE") return this.projects.delete(m[1]!), Response.json({});
        return this.projects.has(m[1]!) ? Response.json({ project: { id: m[1], region_id: "aws-us-east-2", pg_version: 18 } }) : Response.json({ message: "not found" }, { status: 404 });
      }
      if ((m = /^\/api\/v2\/projects\/([^/]+)\/branches$/.exec(path))) {
        const project = this.projects.get(m[1]!)!;
        if (method === "GET") return Response.json({ branches: project.branches });
        const b = (body as { branch: { name: string } }).branch;
        const branch = { id: `br-${b.name}`, name: b.name, default: false };
        project.branches.push(branch);
        return Response.json({ branch });
      }
      if ((m = /^\/api\/v2\/projects\/([^/]+)\/branches\/([^/]+)$/.exec(path)) && method === "DELETE") {
        const project = this.projects.get(m[1]!)!;
        project.branches = project.branches.filter((b) => b.id !== m![2]);
        return Response.json({});
      }
      if (path.endsWith("/databases")) return Response.json({ databases: [{ name: "neondb", owner_name: "neondb_owner" }] });
      if (path.endsWith("/connection_uri")) return Response.json({ uri: url.searchParams.get("branch_id") === "br-main" ? DB_URI : BRANCH_URI });
    }

    if (host === "api.resend.com") {
      if (path === "/domains" && method === "GET") return Response.json({ data: this.mailDomains });
      if (path === "/domains" && method === "POST") {
        if (this.mailDomains.length >= this.domainLimit) return Response.json({ name: "validation_error", message: "You have reached the domain limit of your plan" }, { status: 403 });
        const name = (body as { name: string }).name;
        const sub = name.replace(/\.acme\.dev$/, "");
        const d = { id: `md-${name}`, name, status: "not_started", records: [{ record: "DKIM", name: `resend._domainkey.${sub}`, type: "TXT", value: "p=key" }, { record: "SPF", name: `send.${sub}`, type: "MX", value: "feedback-smtp.amazonses.com", priority: 10 }] };
        this.mailDomains.push(d);
        return Response.json(d);
      }
      if (/^\/domains\/[^/]+$/.test(path) && method === "GET") return Response.json(this.mailDomains.find((d) => path.endsWith(d.id)));
      if (/^\/domains\/[^/]+\/verify$/.test(path)) {
        for (const d of this.mailDomains) d.status = "verified";
        return Response.json({});
      }
      if (/^\/domains\/[^/]+$/.test(path) && method === "DELETE") return (this.mailDomains = this.mailDomains.filter((d) => !path.endsWith(d.id))), Response.json({});
      if (path === "/api-keys" && method === "GET") return Response.json({ data: this.keys });
      if (path === "/api-keys" && method === "POST") {
        this.keys.push({ id: `k${this.keys.length}`, name: (body as { name: string }).name });
        return Response.json({ id: "k", token: "re_send_only" });
      }
      if (/^\/api-keys\//.test(path)) return (this.keys = this.keys.filter((k) => !path.endsWith(k.id))), Response.json({});
    }

    if (host === "api.github.com") {
      if (path === "/repos/acme/pages/installation") return Response.json({ id: 5 });
      if (path === "/app/installations/5/access_tokens") {
        const permissions = (body as { permissions: Record<string, string> }).permissions;
        const token = `ghs_${permissions.contents}_${this.tokens.length}`;
        this.tokens.push({ token, permissions });
        return Response.json({ token });
      }
      if (path.includes("/statuses/")) return new Response(null, { status: 201 });
      if (path.endsWith("/installation")) return new Response(null, { status: 404 });
      if (path.includes("/commits/")) return new Response(path.endsWith("/main") ? COMMIT : PR_COMMIT);
      if (path.includes("/contents/")) {
        const file = this.files[decodeURIComponent(path.split("/contents/")[1]!)];
        return file === undefined ? new Response(null, { status: 404 }) : new Response(file);
      }
      if (path.includes("/tarball/")) return new Response("tarball-bytes");
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
}

// The build machine, answering as the real one does, and recording what it was handed.
class FakeBuilder implements Builder {
  received: Record<string, unknown> = {};
  asked: string[] = [];
  destroyed = false;
  failAt?: string;
  // A step whose answer never comes, as when the alarm asking for it is cut off.
  hangAt?: string;
  // Steps the machine is shut down during, as by a deploy of the instance, each once.
  shutDownAt: string[] = [];
  // Whether Cloudflare, not the machine, answers when it is shut down.
  gone = false;
  upToDate = true;
  wrangler: Wrangler = WRANGLER;
  // Whether the app takes files, as frameworks since create_upload say.
  uploads: boolean | undefined = false;
  // The versions it answers it is, in turn, the last one from then on.
  versions = ["new"];
  modules = [{ name: "entry.js", type: "application/javascript+module", content: btoa("export default {}") }];

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const body = path === "/source" ? await request.text() : await request.text().then((t) => (t ? JSON.parse(t) : {}));
    this.received[path] = body;
    this.asked.push(path);
    if (path === this.hangAt) return new Promise<Response>(() => {});
    const shutDown = this.shutDownAt.indexOf(path);
    if (shutDown >= 0) {
      this.shutDownAt.splice(shutDown, 1);
      if (this.gone) throw new Error("Container suddenly disconnected");
      return Response.json({ error: "the machine is shutting down: `npm ci` was stopped by SIGTERM", stopped: true, log: ["$ npm ci", "npm error signal SIGTERM"] }, { status: 503 });
    }
    if (path === this.failAt) return Response.json({ error: "`npm run build` failed with code 1", log: ["> vite build", "error: nope"] }, { status: 400 });
    if (path === "/") return Response.json({ ok: true, version: this.versions.length > 1 ? this.versions.shift() : this.versions[0] });
    if (path === "/build") return Response.json({ framework: "0.58.1", manager: "npm", upToDate: this.upToDate, pages: ["/"], uploads: this.uploads, wrangler: this.wrangler });
    if (path === "/bundle") return Response.json({ main: "entry.js", modules: this.modules, assets: { manifest: { "/index.html": { hash: "h1", size: 10 } } } });
    if (path === "/upload") return Response.json({ jwt: "completion-jwt" });
    return Response.json({});
  }

  async destroy() {
    this.destroyed = true;
  }
}

let world: World;
let builder: FakeBuilder;

const APP: Placed = {
  name: "pages",
  source: "pages",
  repo: { owner: "celsoft-com", ownerId: 1, name: "pages", id: 7, private: false, defaultBranch: "main" },
  dir: "",
  address: "pages.acme.dev",
  zone: { id: "z1", name: "acme.dev" },
  admins: [],
  build: {},
  resources: {},
  previews: [],
  addedBy: "ann@example.com",
  addedAt: "2026-11-22T00:00:00.000Z",
};

const env = (over: Partial<DeployEnv> = {}): DeployEnv => ({
  account: "acct",
  host: "platform.acme.workers.dev",
  cf: new Cloudflare("wide", world.fetch, true),
  neon: new Neon("neon", world.fetch),
  resend: new Resend("resend", world.fetch),
  builder: () => builder,
  machine: async () => "new",
  appSecrets: {},
  owned: { has: async (r) => owned.has(r), set: async (r, own) => void (own ? owned.add(r) : owned.delete(r)) },
  emptying,
  apps: async () => stored,
  sender: { get: async () => sender, set: async (s) => void (sender = s) },
  fetcher: world.fetch,
  now: () => new Date("2026-11-22T12:00:00Z"),
  sleep: async () => {},
  ...over,
});

const run = (over: Partial<Run> = {}): Run => ({ id: "r1", app: "pages", kind: "deploy", target: { kind: "prod" }, ref: "main", by: "ann@example.com", state: "running", done: [], warnings: [], queuedAt: "", ...over });

const binding = (type: string) => world.upload!.metadata.bindings.filter((b: { type: string }) => b.type === type);

// What the instance made, as its storage keeps it across runs.
let owned: Set<string>;
// The buckets the instance deletes once empty.
let emptying: MemoryApps;
// The other apps, and the default sender, as the instance keeps them.
let stored: Placed[];
let sender: Sender | undefined;

beforeEach(() => {
  world = new World();
  builder = new FakeBuilder();
  owned = new Set();
  emptying = new MemoryApps();
  emptying.owned = owned;
  stored = [];
  sender = undefined;
});

describe("deploying to prod", () => {
  test("provisions only in the app's namespace and uploads the Worker with only its bindings", async () => {
    const r = run();
    const { patch } = await deploy(env(), APP, r, async () => {});

    expect(patch.resources).toEqual({ neonProject: "proj-1", region: "aws-us-east-2" });
    expect(patch.deployed).toEqual({ ref: "main", commit: COMMIT, at: "2026-11-22T12:00:00.000Z" });
    expect(world.hyperdrives.map((h) => h.name)).toEqual(["pages"]);
    expect([...world.buckets]).toEqual(["pages--files"]);
    // The database was made just now, so there is nothing yet to back up.
    expect(world.projects.get("proj-1")!.branches.map((b) => b.name)).toEqual(["main"]);
    expect(world.domains).toEqual([expect.objectContaining({ hostname: "pages.acme.dev", service: "pages", zone_id: "z1" })]);
    expect(world.records.every((rec) => rec.comment === "managed by @celsoft/platform for pages")).toBe(true);
    expect(world.records.map((rec) => rec.name)).toEqual(["resend._domainkey.pages.acme.dev", "send.pages.acme.dev"]);

    const m = world.upload!.metadata;
    expect(m.main_module).toBe("entry.js");
    expect(m.keep_bindings).toEqual(["secret_text"]);
    expect(m.placement).toEqual({ region: "aws:us-east-2" });
    expect(m.migrations).toEqual({ new_tag: "live-rooms-v1", steps: [{ new_sqlite_classes: ["LiveRoom"] }] });
    expect(m.assets).toEqual({ jwt: "completion-jwt", config: { not_found_handling: "404-page", run_worker_first: ["/api/*"] } });
    expect(binding("hyperdrive")).toEqual([{ type: "hyperdrive", name: "DB", id: "h-pages" }]);
    expect(binding("r2_bucket")).toEqual([{ type: "r2_bucket", name: "FILES", bucket_name: "pages--files" }]);
    // A Durable Object binding into another Worker, such as the instance's own state, is never taken.
    expect(binding("durable_object_namespace")).toEqual([{ type: "durable_object_namespace", name: "LIVE", class_name: "LiveRoom" }]);
    expect(binding("ratelimit").map((b: { namespace_id: string }) => b.namespace_id)).toEqual([await namespaceId("pages"), await namespaceId("pages:api")]);
    expect(binding("secret_text").map((b: { name: string }) => b.name).sort()).toEqual(["BETTER_AUTH_SECRET", "EMAIL_API_KEY"]);
    const vars = Object.fromEntries(binding("plain_text").map((b: { name: string; text: string }) => [b.name, b.text]));
    expect(vars).toMatchObject({ APP_NAME: "pages", APP_URL: "https://pages.acme.dev", EMAIL_MODE: "send", EMAIL_FROM: "noreply@pages.acme.dev", DEPLOY_COMMIT: COMMIT, DEPLOY_TARGET: "production" });
    expect(vars["bad name"]).toBeUndefined();

    expect(r.done.join("\n")).toContain("https://pages.acme.dev serves the app.");
    expect(r.url).toBe("https://pages.acme.dev");
    expect(builder.destroyed).toBe(true);
  });

  test("the build machine gets the source, the instance's reading of platform.jsonc and the app's own database, nothing else", async () => {
    await deploy(env(), APP, run(), async () => {});
    expect(builder.received["/source"]).toBe("tarball-bytes");
    const sent = builder.received["/build"] as { config: string };
    expect(JSON.parse(sent.config)).toMatchObject({ name: "pages", hostname: "pages.acme.dev" });
    expect(builder.received["/migrate"]).toEqual({ uri: DB_URI, forgetKeys: true });
    expect(builder.received["/upload"]).toEqual({ account: "acct", jwt: "session-jwt", buckets: [["h1"]] });
    const everything = JSON.stringify(builder.received);
    for (const secret of ["wide", "neon", "resend", "re_send_only"]) expect(everything).not.toContain(`"${secret}"`);
  });

  test("a second deploy keeps the secrets and the Durable Object migration it already has", async () => {
    await deploy(env(), APP, run(), async () => {});
    const app = { ...APP, resources: { neonProject: "proj-1", region: "aws-us-east-2" } };
    const r = run({ id: "r2" });
    await deploy(env(), app, r, async () => {});
    expect(binding("secret_text")).toEqual([]);
    expect(world.upload!.metadata.migrations).toBeUndefined();
    expect(builder.received["/migrate"]).toEqual({ uri: DB_URI, forgetKeys: false });
    expect(world.domains).toHaveLength(1);
  });

  test("keeps the newest three backups", async () => {
    world.projects.set("proj-1", { branches: [{ id: "br-main", name: "main", default: true }, ...["a", "b", "c"].map((x) => ({ id: `br-${x}`, name: `backup-2026010${x === "a" ? 1 : x === "b" ? 2 : 3}T000000`, default: false }))] });
    await deploy(env(), { ...APP, resources: { neonProject: "proj-1" } }, run(), async () => {});
    expect(world.projects.get("proj-1")!.branches.map((b) => b.name)).toEqual(["main", "backup-20260102T000000", "backup-20260103T000000", "backup-20261122T120000"]);
  });

  test("hands the app the secrets its admins set", async () => {
    world.files["platform.jsonc"] = JSON.stringify({ ...JSON.parse(PAGES), secrets: ["STRIPE_KEY"] });
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("The app needs STRIPE_KEY; set it under the app's Secrets");
    await deploy(env({ appSecrets: { STRIPE_KEY: "sk_live" } }), APP, run(), async () => {});
    expect(binding("secret_text")).toContainEqual({ type: "secret_text", name: "STRIPE_KEY", text: "sk_live" });
  });
});

describe("refusals", () => {
  test("an address another Worker serves", async () => {
    world.domains.push({ id: "d0", hostname: "pages.acme.dev", service: "blog", zone_id: "z1" });
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("pages.acme.dev already serves the Worker blog");
    expect(world.upload).toBeUndefined();
  });

  test("an address another Worker serves, unless the app takes it over: then the prod deploy moves it right before attaching", async () => {
    world.domains.push({ id: "d0", hostname: "pages.acme.dev", service: "blog", zone_id: "z1" });
    const { patch } = await deploy(env(), { ...APP, takeOver: "blog" }, run(), async () => {});
    expect(world.domains).toEqual([expect.objectContaining({ hostname: "pages.acme.dev", service: "pages" })]);
    expect("takeOver" in patch && patch.takeOver === undefined).toBe(true);
    expect(patch.tookOver).toEqual([{ worker: "blog", address: "pages.acme.dev" }]);
    const moves = world.calls.filter((c) => c.url.pathname.includes("/workers/domains") && c.method !== "GET").map((c) => c.method);
    expect(moves).toEqual(["PUT", "DELETE"]);
  });

  test("a takeover Cloudflare will not attach while the old Worker holds it detaches the old one first", async () => {
    world.refuseHeld = true;
    world.domains.push({ id: "d0", hostname: "pages.acme.dev", service: "blog", zone_id: "z1" });
    await deploy(env(), { ...APP, takeOver: "blog" }, run(), async () => {});
    expect(world.domains).toEqual([expect.objectContaining({ hostname: "pages.acme.dev", service: "pages" })]);
  });

  test("a takeover that cannot attach the app's Worker leaves the old one serving the address", async () => {
    world.refuseHeld = true;
    world.refuseAttach = ["pages"];
    world.domains.push({ id: "d0", hostname: "pages.acme.dev", service: "blog", zone_id: "z1" });
    await expect(deploy(env(), { ...APP, takeOver: "blog" }, run(), async () => {})).rejects.toThrow("the Worker blog serves it again");
    expect(world.domains).toEqual([expect.objectContaining({ hostname: "pages.acme.dev", service: "blog" })]);
  });

  test("migration steps keep only this Worker's own classes, so none can take another Worker's Durable Objects", async () => {
    builder.wrangler = { ...WRANGLER, migrations: [{ tag: "v1", new_sqlite_classes: ["LiveRoom"], transferred_classes: [{ from: "InstanceState", from_script: "platform", to: "LiveRoom" }] } as never] };
    await deploy(env(), APP, run(), async () => {});
    expect(world.upload!.metadata.migrations).toEqual({ new_tag: "v1", steps: [{ new_sqlite_classes: ["LiveRoom"] }] });
  });

  test("a module named like the upload's metadata, or outside the bundle", async () => {
    builder.modules = [...builder.modules, { name: "metadata", type: "application/json", content: btoa("{}") }];
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow('module named "metadata"');
    builder.modules = [builder.modules[0]!, { name: "../x.js", type: "application/javascript+module", content: "" }];
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow('module named "../x.js"');
  });

  test("what a failed run made, such as the app's Neon project, is kept for the next run", async () => {
    builder.failAt = "/source";
    const patch = {};
    await expect(deploy(env(), APP, run(), async () => {}, patch)).rejects.toThrow("The build stopped");
    expect(patch).toMatchObject({ resources: { neonProject: "proj-1" } });
  });

  test("a moved app moved back to an address it had does not retire the address it serves", async () => {
    world.scripts.set("pages", { secrets: ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"] });
    await deploy(env(), { ...APP, moved: [{ address: "pages.acme.dev", zone: { id: "z1", name: "acme.dev" } }] }, run(), async () => {});
    expect(world.domains.map((d) => d.hostname)).toEqual(["pages.acme.dev"]);
  });

  test("an address with a DNS record the instance did not make", async () => {
    world.records.push({ id: "x", type: "CNAME", name: "pages.acme.dev", content: "elsewhere.example.com" });
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("already has a DNS record (CNAME elsewhere.example.com)");
  });

  test("a database with no Neon key", async () => {
    const { neon: _neon, ...noNeon } = env();
    await expect(deploy(noNeon, APP, run(), async () => {})).rejects.toThrow("no Neon key");
  });

  test("a machine that never answers stops the run after 6 minutes, however long each ask hangs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const silent = Object.assign(new FakeBuilder(), { fetch: () => new Promise<Response>(() => {}) });
      builder = silent;
      let minutes = 0;
      const r = run();
      const clock = () => new Date(Date.UTC(2026, 10, 22, 12, minutes++));
      const deployed = deploy(env({ now: clock }), APP, r, async () => {}).catch((error: Error) => error);
      for (let i = 0; i < 20 && !(await Promise.race([deployed.then(() => true), Promise.resolve(false)])); i++) await vi.advanceTimersByTimeAsync(45_000);
      expect(String(await deployed)).toContain("The machine did not start in 6 minutes (504: no answer in 45 seconds)");
      expect(r.doing?.what).toBe("Starting the build machine");
      expect(silent.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("with no container application for the instance's build machine, a run stops before starting one, saying why and what to do", async () => {
    world.containerApps = [];
    await expect(deploy(env({ script: "platform" }), APP, run(), async () => {})).rejects.toThrow("no container application for its Builder (Worker platform, namespace ns-builder)");
    expect(builder.received["/start"]).toBeUndefined();
    expect(builder.destroyed).toBe(true);

    world.containerApps = [{ id: "c1", name: "platform-builder", durable_objects: { namespace_id: "ns-builder" } }];
    await deploy(env({ script: "platform" }), APP, run(), async () => {});
    expect(builder.received["/start"]).toBeDefined();
  });

  test("a machine Cloudflare has no container application for fails at once, with what to do", async () => {
    builder.fetch = async () => new Response("There is no container application assigned to this Durable Object namespace", { status: 503 });
    const r = run();
    await expect(deploy(env(), APP, r, async () => {})).rejects.toThrow("This instance has no build machine: Cloudflare said \"There is no container application assigned");
  });

  test("a failed build shows the build's last lines and destroys the machine", async () => {
    builder.failAt = "/build";
    const r = run();
    await expect(deploy(env(), APP, r, async () => {})).rejects.toThrow("The build stopped: `npm run build` failed with code 1.");
    expect(r.log).toEqual(["> vite build", "error: nope"]);
    expect(builder.destroyed).toBe(true);
    expect(world.upload).toBeUndefined();
  });

  test("schema changes with no migration", async () => {
    builder.upToDate = false;
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("db generate");
  });
});

// A run's steps, one to an alarm: each starts from a copy of what the last kept, as from storage.
async function alarms(app: Placed, r: Run, from: Progress = { step: 0, tries: 1, carry: {}, patch: {} }) {
  let progress = structuredClone(from);
  const steps: number[] = [];
  for (;;) {
    steps.push(progress.step);
    const more = await runStep(env(), app, r, async () => {}, progress);
    if (!more) return { progress, steps };
    progress = { ...structuredClone(progress), step: progress.step + 1, tries: 1 };
  }
}

// Starts a step that never finishes, as one cut off at the alarm's 15 minutes, and hands back what
// storage held of its progress when it stopped answering.
async function cutOff(app: Placed, r: Run, from: Progress): Promise<Progress> {
  const progress = structuredClone(from);
  let kept = structuredClone(from);
  void runStep(env(), app, r, async () => void (kept = structuredClone(progress)), progress);
  await new Promise((done) => setTimeout(done, 10));
  return kept;
}

describe("steps across alarms", () => {
  test("a deploy runs as steps, each from what the last kept, ending as a deploy at once does", async () => {
    const r = run();
    const { progress, steps } = await alarms(APP, r);
    expect(steps).toEqual([0, 1, 2, 3, 4, 5]);
    expect(progress.patch).toMatchObject({ resources: { neonProject: "proj-1" }, deployed: { commit: COMMIT } });
    expect(binding("secret_text").map((b: { name: string }) => b.name).sort()).toEqual(["BETTER_AUTH_SECRET", "EMAIL_API_KEY"]);
    expect(binding("hyperdrive")).toEqual([{ type: "hyperdrive", name: "DB", id: "h-pages" }]);
    expect(builder.received["/migrate"]).toEqual({ uri: DB_URI, forgetKeys: true });
    expect(world.domains).toEqual([expect.objectContaining({ hostname: "pages.acme.dev", service: "pages" })]);
    expect(builder.destroyed).toBe(true);
    // The run shows no secret the steps carried between them.
    expect(JSON.stringify(r)).not.toContain(DB_URI);
  });

  test("a build cut off is tried again: the machine is asked for the build again, and nothing before it is done again", async () => {
    const r = run();
    let progress: Progress = { step: 0, tries: 1, carry: {}, patch: {} };
    for (const step of [0, 1]) {
      progress.step = step;
      await runStep(env(), APP, r, async () => {}, progress);
    }
    builder.hangAt = "/build";
    progress = await cutOff(APP, r, { ...structuredClone(progress), step: 2, tries: 1 });

    builder.hangAt = undefined;
    const { steps } = await alarms(APP, r, { ...progress, tries: 2 });
    expect(steps).toEqual([2, 3, 4, 5]);
    expect(builder.asked.filter((p) => p === "/source")).toHaveLength(1);
    expect(builder.asked.filter((p) => p === "/build")).toHaveLength(2);
    expect(world.calls.filter((c) => c.url.pathname === "/api/v2/projects" && c.method === "POST")).toHaveLength(1);
    expect(r.done).toContain("The build was cut off; trying it again.");
    expect(r.url).toBe("https://pages.acme.dev");
  });

  test("a first step cut off after making the app's Neon project finds it again rather than making another", async () => {
    const r = run();
    const hang = world.fetch;
    world.fetch = async (input, init) => (new URL(String(input)).pathname.endsWith("/hyperdrive/configs") && init?.method === "POST" ? new Promise<Response>(() => {}) : hang(input, init));
    const kept = await cutOff(APP, r, { step: 0, tries: 1, carry: {}, patch: {} });
    expect(kept.patch.resources).toEqual({ neonProject: "proj-1", region: "aws-us-east-2" });

    world.fetch = hang;
    await alarms(APP, r, { ...kept, tries: 2 });
    expect(world.calls.filter((c) => c.url.pathname === "/api/v2/projects" && c.method === "POST")).toHaveLength(1);
    expect(r.url).toBe("https://pages.acme.dev");
  });

  test(`a step cut off ${STEP_TRIES} times stops the run, saying so, and destroys the machine`, async () => {
    const r = run({ commit: COMMIT });
    await expect(runStep(env(), APP, r, async () => {}, { step: 2, tries: STEP_TRIES + 1, carry: {}, patch: {} })).rejects.toThrow(`The build was cut off ${STEP_TRIES} times, each at the 15 minutes a step may run; deploy again.`);
    expect(builder.asked).toEqual([]);
    expect(builder.destroyed).toBe(true);
  });

  test("a build whose machine is shut down, as a deploy of the instance does, starts over on a new machine and finishes", async () => {
    builder.shutDownAt = ["/build"];
    const r = run();
    const { steps } = await alarms(APP, r);
    expect(steps).toEqual([0, 1, 2, 1, 2, 3, 4, 5]);
    expect(builder.asked.filter((p) => p === "/source")).toHaveLength(2);
    expect(r.done).toContain("The build: the build machine was shut down (the machine is shutting down: `npm ci` was stopped by SIGTERM), as when Cloudflare replaces it with a new version; starting a new one and building again.");
    expect(r.log).toBeUndefined();
    expect(r.url).toBe("https://pages.acme.dev");
    expect(world.calls.filter((c) => c.url.pathname === "/api/v2/projects" && c.method === "POST")).toHaveLength(1);
  });

  test("a machine gone after the build, its steps answered by Cloudflare, is started again and built again", async () => {
    builder.gone = true;
    builder.shutDownAt = ["/migrate"];
    const r = run();
    const { steps } = await alarms(APP, r);
    expect(steps).toEqual([0, 1, 2, 3, 1, 2, 3, 4, 5]);
    expect(builder.asked.filter((p) => p === "/build")).toHaveLength(2);
    expect(r.url).toBe("https://pages.acme.dev");
  });

  test(`a machine shut down ${STEP_TRIES + 1} times stops the run, saying so`, async () => {
    builder.shutDownAt = Array(STEP_TRIES + 1).fill("/build");
    const r = run();
    await expect(alarms(APP, r)).rejects.toThrow(`The build had to start over on a new machine ${STEP_TRIES} times, the last because the machine is shutting down`);
    expect(builder.asked.filter((p) => p === "/source")).toHaveLength(STEP_TRIES + 1);
  });

  test("two apps deploying at once, their machines both shut down mid-build, each build on a machine of their own and finish", async () => {
    const machines = new Map<string, FakeBuilder>();
    const machine = (id: string) => machines.get(id) ?? machines.set(id, Object.assign(new FakeBuilder(), { shutDownAt: ["/build"] })).get(id)!;
    const BLOG: Placed = { ...APP, name: "blog", address: "blog.acme.dev" };
    const one = run({ id: "r1" });
    const two = run({ id: "r2", app: "blog" });
    await Promise.all([deploy(env({ builder: machine }), APP, one, async () => {}), deploy(env({ builder: machine }), BLOG, two, async () => {})]);
    expect([one.url, two.url]).toEqual(["https://pages.acme.dev", "https://blog.acme.dev"]);
    expect([...machines.keys()]).toEqual(["r1", "r2"]);
    for (const m of machines.values()) expect(m.asked.filter((p) => p === "/build")).toHaveLength(2);
  });

  test("a machine from the version of the instance before is never used: the run waits, saying so, and goes on with the right one", async () => {
    builder.versions = ["old", "old", "new"];
    const said: string[] = [];
    let clock = Date.parse("2026-11-22T12:00:00Z");
    const later = env({ now: () => new Date(clock), sleep: async (ms) => void (clock += ms) });
    const r = run();
    await deploy(later, APP, r, async (saved) => void said.push(saved.doing?.what ?? ""));
    expect(said).toContain("Waiting for Cloudflare to bring this version's build machine");
    expect(builder.asked.filter((p) => p === "/start")).toHaveLength(3);
    expect(builder.asked.filter((p) => p === "/source")).toHaveLength(1);
    expect(r.url).toBe("https://pages.acme.dev");

    builder.versions = [];
    await expect(deploy(later, APP, run({ id: "r2" }), async () => {})).rejects.toThrow("Cloudflare has not brought this version of the instance its build machine in 30 minutes");
  });

  test("Cloudflare's API failing for a moment, or the instance restarting, while a run waits for its machine does not fail it", async () => {
    const failing = world.fetch;
    world.fetch = async (input, init) => (String(input).includes("/durable_objects/namespaces") ? Response.json({ success: false, errors: [{ message: "busy" }] }, { status: 503 }) : failing(input, init));
    const r = run();
    await deploy(env({ script: "platform" }), APP, r, async () => {});
    expect(r.url).toBe("https://pages.acme.dev");

    const reset = Object.assign(new Error("reset"), { durableObjectReset: true });
    await expect(runStep(env({ machine: async () => Promise.reject(reset) }), APP, run({ commit: COMMIT }), async () => {}, { step: 1, tries: 1, carry: {}, patch: {} })).rejects.toBe(reset);
    expect(world.calls.filter((c) => c.url.pathname.includes("/statuses/") && JSON.stringify(c).includes("failure"))).toEqual([]);
  });

  test("a run whose instance is updated midway starts over on the new version's machine", async () => {
    builder.versions = ["new", "old", "new"];
    const r = run();
    const { steps } = await alarms(APP, r);
    expect(steps).toEqual([0, 1, 2, 1, 2, 3, 4, 5]);
    expect(builder.asked.filter((p) => p === "/build")).toHaveLength(1);
    expect(r.done).toContain("The build: the instance was updated while this ran, and its build machine is from the version before; starting a new one and building again.");
  });

  test("a build that does not say whether the app takes files is never read as no", async () => {
    builder.uploads = undefined;
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("The build had to start over on a new machine 3 times");
    expect(world.upload).toBeUndefined();
  });

  test("a step before the machine fails without touching one", async () => {
    world.domains.push({ id: "d0", hostname: "pages.acme.dev", service: "blog", zone_id: "z1" });
    await expect(runStep(env(), APP, run(), async () => {}, { step: 0, tries: 1, carry: {}, patch: {} })).rejects.toThrow("already serves the Worker blog");
    expect(builder.destroyed).toBe(false);
  });
});

describe("previews", () => {
  test("a pull request gets its own Worker, address and copy of the prod database, and captures email", async () => {
    world.projects.set("proj-1", { branches: [{ id: "br-main", name: "main", default: true }] });
    const r = run({ target: { kind: "preview", pr: 4 }, ref: "feature", commit: PR_COMMIT });
    const { patch } = await deploy(env(), { ...APP, resources: { neonProject: "proj-1" } }, r, async () => {});
    expect(patch).toEqual({ previews: [4] });
    expect(world.domains).toEqual([expect.objectContaining({ hostname: "pr-4.pages.acme.dev", service: "pages--pr-4" })]);
    expect(builder.received["/migrate"]).toEqual({ uri: BRANCH_URI, forgetKeys: true });
    expect([...world.buckets]).toEqual(["pages--previews"]);
    const vars = Object.fromEntries(binding("plain_text").map((b: { name: string; text: string }) => [b.name, b.text]));
    expect(vars).toMatchObject({ EMAIL_MODE: "capture", FILES_PREFIX: "pr-4/", DEPLOY_TARGET: "preview" });
    expect(world.mailDomains).toEqual([]);

    const done = await cleanup(env(), { ...APP, resources: { neonProject: "proj-1" }, previews: [4] }, run({ kind: "cleanup", target: { kind: "preview", pr: 4 } }), async () => {});
    expect(done.patch).toEqual({ previews: [] });
    expect(world.scripts.has("pages--pr-4")).toBe(false);
    expect(world.hyperdrives).toEqual([]);
    expect(world.projects.get("proj-1")!.branches.map((b) => b.name)).toEqual(["main"]);
  });
});

describe("removing", () => {
  test("deletes what the instance made, keeping data unless asked", async () => {
    await deploy(env(), APP, run(), async () => {});
    const app = { ...APP, resources: { neonProject: "proj-1" } };
    const done: string[] = [];
    await remove(env(), app, false, done);
    expect(world.scripts.size).toBe(0);
    expect(world.hyperdrives).toEqual([]);
    expect(world.records).toEqual([]);
    expect(world.mailDomains).toEqual([]);
    expect(world.projects.has("proj-1")).toBe(true);
    expect(world.buckets.has("pages--files")).toBe(true);
    await remove(env(), app, true, []);
    expect(world.projects.has("proj-1")).toBe(false);
    expect(world.buckets.has("pages--files")).toBe(false);
  });

  test("a bucket still holding files has them expire, and the instance deletes it once it is empty", async () => {
    await deploy(env(), APP, run(), async () => {});
    world.holding.add("pages--files");
    const done: string[] = [];
    await remove(env(), { ...APP, resources: { neonProject: "proj-1" } }, true, done);
    expect(done).toContain("The file bucket pages--files still holds files; they now expire within a day, and the instance deletes the empty bucket itself by 2026-11-24.");
    expect(world.lifecycles.get("pages--files")).toEqual([expect.objectContaining({ deleteObjectsTransition: { condition: { type: "Age", maxAge: 86400 } } })]);
    expect(await emptying.emptying()).toEqual([{ bucket: "pages--files", since: "2026-11-22T12:00:00.000Z", app: "pages" }]);

    const cf = new Cloudflare("wide", world.fetch, true);
    await finishAll(cf, "acct", emptying);
    expect(world.buckets.has("pages--files")).toBe(true);
    world.holding.delete("pages--files");
    await finishAll(cf, "acct", emptying);
    expect(world.buckets.has("pages--files")).toBe(false);
    expect(await emptying.emptying()).toEqual([]);

    // Someone's own bucket by the freed name is theirs.
    world.buckets.add("pages--files");
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("file bucket named pages--files that this instance did not make");
  });

  test("adding the app back keeps a bucket it was emptying, and the files still in it", async () => {
    await deploy(env(), APP, run(), async () => {});
    world.holding.add("pages--files");
    await remove(env(), { ...APP, resources: { neonProject: "proj-1" } }, true, []);
    const r = run();
    await deploy(env(), APP, r, async () => {});
    expect(r.done).toContain("Kept the file bucket pages--files, which removing the app had set to empty, and the files still in it.");
    expect(world.lifecycles.get("pages--files")).toEqual([]);
    expect(await emptying.emptying()).toEqual([]);
  });

  test("never deletes a Hyperdrive connection or bucket of the same name that the instance did not make", async () => {
    world.hyperdrives.push({ id: "theirs", name: "pages", origin: { host: "db.elsewhere", user: "them", database: "d" } });
    world.buckets.add("pages--files");
    await remove(env(), { ...APP, resources: {} }, true, []);
    expect(world.hyperdrives.map((h) => h.id)).toEqual(["theirs"]);
    expect(world.buckets.has("pages--files")).toBe(true);
  });
});

describe("held uploads", () => {
  const buckets = () => binding("r2_bucket").map((b: { name: string; bucket_name: string }) => [b.name, b.bucket_name]);
  const app = { ...APP, resources: { neonProject: "proj-1" } };

  test("an app that takes files gets a bucket of its own to hold uploads in, whose files expire after a day", async () => {
    builder.uploads = true;
    const r = run();
    await deploy(env(), APP, r, async () => {});
    expect(buckets()).toEqual([["FILES", "pages--files"], ["UPLOADS", "pages--uploads"]]);
    expect(world.lifecycles.get("pages--uploads")).toEqual([expect.objectContaining({ enabled: true, deleteObjectsTransition: { condition: { type: "Age", maxAge: 86400 } } })]);
    expect(world.lifecycles.has("pages--files")).toBe(false);
    expect(r.done).toContain("Made the file bucket pages--uploads, whose files expire after a day.");
  });

  test("one that takes none gets no such bucket", async () => {
    await deploy(env(), APP, run(), async () => {});
    expect(buckets()).toEqual([["FILES", "pages--files"]]);
    expect([...world.buckets]).toEqual(["pages--files"]);
  });

  test("a bucket whose expiry was never set, as when a deploy was cut off, gets it on the next", async () => {
    builder.uploads = true;
    world.buckets.add("pages--uploads");
    owned.add("bucket:pages--uploads");
    await deploy(env(), APP, run(), async () => {});
    expect(world.lifecycles.get("pages--uploads")).toHaveLength(1);
  });

  test("previews hold theirs apart from prod's", async () => {
    builder.uploads = true;
    world.projects.set("proj-1", { branches: [{ id: "br-main", name: "main", default: true }] });
    await deploy(env(), app, run({ target: { kind: "preview", pr: 4 }, ref: "feature", commit: PR_COMMIT }), async () => {});
    expect(buckets()).toEqual([["FILES", "pages--previews"], ["UPLOADS", "pages--pr-uploads"]]);
    expect("a".repeat(50).concat("--pr-uploads").length).toBeLessThanOrEqual(63);
  });

  test("removing the app removes it even when its data is kept, one still holding files once it is empty", async () => {
    builder.uploads = true;
    await deploy(env(), APP, run(), async () => {});
    await remove(env(), app, false, []);
    expect([...world.buckets]).toEqual(["pages--files"]);

    await deploy(env(), app, run(), async () => {});
    world.holding.add("pages--uploads");
    await remove(env(), app, false, []);
    expect((await emptying.emptying()).map((e) => e.bucket)).toEqual(["pages--uploads"]);
    await deploy(env(), app, run(), async () => {});
    expect(await emptying.emptying()).toEqual([]);
    expect(world.lifecycles.get("pages--uploads")).toHaveLength(1);
  });

  test("a deploy refuses another bucket by that name", async () => {
    builder.uploads = true;
    world.buckets.add("pages--uploads");
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("file bucket named pages--uploads that this instance did not make");
  });
});

describe("resources the instance did not make", () => {
  test("a deploy refuses another Hyperdrive connection by the app's name, and leaves it as it was", async () => {
    const theirs = { id: "theirs", name: "pages", origin: { host: "db.elsewhere", user: "them", database: "d" } };
    world.hyperdrives.push(structuredClone(theirs));
    const r = run();
    await expect(deploy(env(), APP, r, async () => {})).rejects.toThrow("Hyperdrive connection named pages that this instance did not make");
    expect(world.hyperdrives).toEqual([theirs]);
  });

  test("a deploy refuses another bucket by the app's name, and finds its own again after a remove that kept data", async () => {
    world.buckets.add("pages--files");
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("file bucket named pages--files that this instance did not make");

    world = new World();
    await deploy(env(), APP, run(), async () => {});
    await remove(env(), { ...APP, resources: { neonProject: "proj-1" } }, false, []);
    await deploy(env(), { ...APP, resources: { neonProject: "proj-1" } }, run(), async () => {});
    expect(world.buckets.has("pages--files")).toBe(true);
  });
});

describe("platform.jsonc", () => {
  test("name and hostname are ignored with a warning, and replaced for the build", () => {
    const config = readConfig(PAGES, "docs", "docs.acme.dev");
    expect(config.warnings).toHaveLength(2);
    expect(JSON.parse(config.text)).toMatchObject({ name: "docs", hostname: "docs.acme.dev", database: true });
  });

  test("variables are refused", () => {
    expect(() => readConfig(PAGES.replace("pages-dev.celsoft.com", "${HOSTNAME}"), "p", "p.acme.dev")).toThrow(SetupError);
  });

  test("a file with neither name nor hostname gets both", () => {
    const config = readConfig(`{ // the app\n "worker": "src/worker.ts", "compatibilityDate": "2026-10-01" }`, "p", "p.acme.dev");
    expect(config.warnings).toEqual([]);
    expect(config.text).toContain('"name": "p"');
    expect(config.text).toContain("// the app");
  });
});

test("Durable Object migrations pick up after the Worker's last tag", () => {
  const all = [{ tag: "a" }, { tag: "b" }, { tag: "c" }];
  expect(pendingMigrations(all, undefined)).toEqual(all);
  expect(pendingMigrations(all, "b")).toEqual([{ tag: "c" }]);
  expect(pendingMigrations(all, "c")).toEqual([]);
});

describe("moving an app", () => {
  test("a moved app's next deploy retires its old address: domain, sending domain it made, records and key", async () => {
    world.domains.push({ id: "old", hostname: "old.acme.dev", service: "pages", zone_id: "z1" });
    world.records.push({ id: "rold", type: "TXT", name: "resend._domainkey.old.acme.dev", content: "p=old", comment: "managed by @celsoft/platform for pages" });
    world.mailDomains.push({ id: "mdold", name: "old.acme.dev", status: "verified", records: [{ record: "DKIM", name: "resend._domainkey.old", type: "TXT", value: "p=old" }] });
    owned.add("maildomain:old.acme.dev");
    sender = { app: "pages", domain: "old.acme.dev" };
    world.keys.push({ id: "kold", name: "platform old.acme.dev" });
    world.scripts.set("pages", { secrets: ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"] });
    const { patch } = await deploy(env(), { ...APP, sending: "old.acme.dev", moved: [{ address: "old.acme.dev", zone: { id: "z1", name: "acme.dev" } }] }, run(), async () => {});
    expect(world.domains.map((d) => d.hostname)).toEqual(["pages.acme.dev"]);
    expect(world.records.map((r) => r.name)).not.toContain("resend._domainkey.old.acme.dev");
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev"]);
    expect(world.keys.map((k) => k.name)).toEqual(["platform pages.acme.dev from pages.acme.dev"]);
    expect(sender).toEqual({ app: "pages", domain: "pages.acme.dev" });
    expect(patch.sending).toBe("pages.acme.dev");
    // The new sending domain needs its own key, though the Worker had one.
    expect(binding("secret_text").map((b: { name: string }) => b.name)).toEqual(["EMAIL_API_KEY"]);
    expect("moved" in patch && patch.moved === undefined).toBe(true);
  });
});

describe("sending email", () => {
  const BLOG: Placed = { ...APP, name: "blog", address: "blog.acme.dev" };
  const vars = () => Object.fromEntries(binding("plain_text").map((b: { name: string; text: string }) => [b.name, b.text]));
  // The default sender, deployed and sending from its own address.
  const pagesSends = async () => {
    await deploy(env(), APP, run(), async () => {});
    stored = [{ ...APP, deployed: { ref: "main", commit: COMMIT, at: "" }, sending: "pages.acme.dev" }];
    world.upload = undefined;
  };
  const untouched = () => {
    expect(world.projects.size).toBe(0);
    expect(world.hyperdrives).toEqual([]);
    expect(world.buckets.size).toBe(0);
    expect(world.upload).toBeUndefined();
  };

  test("the first app to deploy with email becomes the default sender, its address the sending domain", async () => {
    const { patch } = await deploy(env(), APP, run(), async () => {});
    expect(sender).toEqual({ app: "pages", domain: "pages.acme.dev" });
    expect(patch.sending).toBe("pages.acme.dev");
    expect(owned.has("maildomain:pages.acme.dev")).toBe(true);
  });

  test("a second app sends from the default app's domain under its own name, adding no sending domain", async () => {
    await pagesSends();
    const r = run({ app: "blog" });
    const { patch } = await deploy(env(), BLOG, r, async () => {});
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev"]);
    expect(world.records.map((rec) => rec.name).filter((n) => n.includes("blog"))).toEqual([]);
    expect(vars()).toMatchObject({ EMAIL_MODE: "send", EMAIL_FROM: "blog <noreply@pages.acme.dev>" });
    expect(world.keys.map((k) => k.name)).toContain("platform blog.acme.dev from pages.acme.dev");
    expect(patch.sending).toBe("pages.acme.dev");
    expect(sender).toEqual({ app: "pages", domain: "pages.acme.dev" });
    expect(r.done.join("\n")).toContain("Email sends from noreply@pages.acme.dev as blog, through pages's sending domain.");
  });

  test("a second app's previews send to their list from the same domain", async () => {
    await pagesSends();
    world.files["platform.jsonc"] = JSON.stringify({ ...JSON.parse(PAGES), previews: { sendEmailTo: ["*@acme.dev"] } });
    await deploy(env(), { ...BLOG, sending: "pages.acme.dev" }, run({ app: "blog", target: { kind: "preview", pr: 2 }, ref: "feature", commit: PR_COMMIT }), async () => {});
    expect(vars()).toMatchObject({ EMAIL_MODE: "capture", EMAIL_FROM: "blog <noreply@pages.acme.dev>", EMAIL_SEND_TO: "*@acme.dev" });
    expect(world.keys.map((k) => k.name)).toContain("platform pr-2.blog.acme.dev from pages.acme.dev");
  });

  test("an app already sending from a domain at its address becomes the default sender over a newer one", async () => {
    world.mailDomains.push({ id: "mdp", name: "pages.acme.dev", status: "verified", records: [] });
    world.domainLimit = 1;
    stored = [{ ...APP, deployed: { ref: "main", commit: COMMIT, at: "" } }];
    await deploy(env(), BLOG, run({ app: "blog" }), async () => {});
    expect(sender).toEqual({ app: "pages", domain: "pages.acme.dev" });
    expect(vars().EMAIL_FROM).toBe("blog <noreply@pages.acme.dev>");
    // It was in Resend before the instance, so it is never the instance's to delete.
    expect(owned.has("maildomain:pages.acme.dev")).toBe(false);
  });

  test("an app set to send from its own address, at Resend's limit, is refused before anything changes", async () => {
    await pagesSends();
    world.domainLimit = 1;
    world.projects.clear();
    world.hyperdrives = [];
    world.buckets.clear();
    await expect(deploy(env(), { ...BLOG, ownDomain: true }, run({ app: "blog" }), async () => {})).rejects.toThrow(
      "blog is set to send from its own address, and Resend's plan has no room for blog.acme.dev (the account holds pages.acme.dev). Upgrade Resend, or send from pages.acme.dev by turning off its own sending domain in the app's settings, then deploy again; nothing was changed.",
    );
    untouched();
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev"]);
  });

  test("an app set to send from its own address, with room, gets its own domain", async () => {
    await pagesSends();
    const { patch } = await deploy(env(), { ...BLOG, ownDomain: true }, run({ app: "blog" }), async () => {});
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev", "blog.acme.dev"]);
    expect(vars().EMAIL_FROM).toBe("noreply@blog.acme.dev");
    expect(patch.sending).toBe("blog.acme.dev");
    expect(sender).toEqual({ app: "pages", domain: "pages.acme.dev" });
  });

  test("the first app at Resend's limit is refused before anything changes, naming the domains the account holds", async () => {
    world.mailDomains.push({ id: "a", name: "sean.celsoft.com", status: "verified", records: [] }, { id: "b", name: "pages.odellfambly.us", status: "verified", records: [] });
    world.domainLimit = 2;
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow(
      "pages sends email from its address, and Resend's plan has no room for pages.acme.dev: the account holds sean.celsoft.com and pages.odellfambly.us. Delete one no app sends from in Resend, Domains (https://resend.com/domains), or upgrade Resend, then deploy again; nothing was changed.",
    );
    untouched();
    expect(sender).toBeUndefined();
    expect(world.mailDomains.map((d) => d.name)).toEqual(["sean.celsoft.com", "pages.odellfambly.us"]);
  });

  test("removing the default sender is refused while other apps send email, until another is chosen", async () => {
    await pagesSends();
    stored.push({ ...BLOG, sending: "pages.acme.dev" });
    const pages = { ...stored[0]!, resources: { neonProject: "proj-1" } };
    await expect(remove(env(), pages, false, [])).rejects.toThrow("pages is the default sender, and blog sends email too; choose another app to send from in Settings, Email, then remove pages.");
    expect(world.scripts.has("pages")).toBe(true);
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev"]);

    // blog is chosen, and keeps sending from pages.acme.dev until its next deploy.
    sender = { app: "blog", domain: "pages.acme.dev" };
    await remove(env(), pages, false, []);
    expect(world.scripts.has("pages")).toBe(false);
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev"]);
    expect(world.records.map((r) => r.name)).toEqual(["resend._domainkey.pages.acme.dev", "send.pages.acme.dev"]);

    // blog's deploy makes its own domain; pages.acme.dev goes once nothing sends from it.
    stored = [{ ...BLOG, sending: "pages.acme.dev" }];
    const { patch } = await deploy(env(), { ...BLOG, sending: "pages.acme.dev" }, run({ app: "blog" }), async () => {});
    expect(sender).toEqual({ app: "blog", domain: "blog.acme.dev" });
    expect(patch.sending).toBe("blog.acme.dev");
    expect(vars().EMAIL_FROM).toBe("noreply@blog.acme.dev");
    expect(world.mailDomains.map((d) => d.name)).toEqual(["blog.acme.dev"]);
    expect(world.records.map((r) => r.name)).toEqual(["resend._domainkey.blog.acme.dev", "send.blog.acme.dev"]);
  });

  test("removing the only app that sends email lets the next app become the default sender", async () => {
    await pagesSends();
    await remove(env(), stored[0]!, false, []);
    expect(sender).toBeUndefined();
    expect(world.mailDomains).toEqual([]);
  });

  test("moving the default app moves the sending domain; the old one stays while another app sends from it", async () => {
    await pagesSends();
    stored.push({ ...BLOG, sending: "pages.acme.dev" });
    world.scripts.set("pages", { secrets: ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"] });
    const moved = { ...APP, address: "mail.acme.dev", sending: "pages.acme.dev", moved: [{ address: "pages.acme.dev", zone: APP.zone }] };
    await deploy(env(), moved, run(), async () => {});
    expect(sender).toEqual({ app: "pages", domain: "mail.acme.dev" });
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev", "mail.acme.dev"]);
    expect(world.records.map((r) => r.name)).toContain("resend._domainkey.pages.acme.dev");

    // blog switches on its next deploy, and the old domain goes with it.
    stored = [{ ...moved, sending: "mail.acme.dev", moved: undefined }, { ...BLOG, sending: "pages.acme.dev" }];
    const { patch } = await deploy(env(), stored[1]!, run({ app: "blog" }), async () => {});
    expect(patch.sending).toBe("mail.acme.dev");
    expect(vars().EMAIL_FROM).toBe("blog <noreply@mail.acme.dev>");
    expect(world.mailDomains.map((d) => d.name)).toEqual(["mail.acme.dev"]);
    expect(world.records.map((r) => r.name)).not.toContain("resend._domainkey.pages.acme.dev");
  });

  test("an app set to send from a domain Resend already holds sends from it at Resend's limit, and keeps it when it moves there", async () => {
    world.mailDomains.push({ id: "mds", name: "sean.acme.dev", status: "verified", records: [] });
    world.domainLimit = 1;
    const SEAN: Placed = { ...APP, name: "sean", address: "new-sean.acme.dev", mailDomain: "sean.acme.dev" };
    const r = run({ app: "sean" });
    const { patch } = await deploy(env(), SEAN, r, async () => {});
    expect(world.mailDomains.map((d) => d.name)).toEqual(["sean.acme.dev"]);
    expect(world.records.map((rec) => rec.name).filter((n) => n.includes("sean"))).toEqual([]);
    expect(vars()).toMatchObject({ EMAIL_MODE: "send", EMAIL_FROM: "noreply@sean.acme.dev" });
    expect(world.keys.map((k) => k.name)).toEqual(["platform new-sean.acme.dev from sean.acme.dev"]);
    expect(patch.sending).toBe("sean.acme.dev");
    // It counts as the app's own domain: the first to send, it is the default sender, sharing sean.acme.dev.
    expect(sender).toEqual({ app: "sean", domain: "sean.acme.dev" });
    expect(owned.has("maildomain:sean.acme.dev")).toBe(false);
    expect(r.done.join("\n")).toContain("Email sends from noreply@sean.acme.dev, a sending domain Resend already holds.");

    // Moving to that address changes nothing about email, and never deletes the domain.
    world.scripts.set("sean", { secrets: ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"] });
    world.upload = undefined;
    const moved = { ...SEAN, address: "sean.acme.dev", sending: "sean.acme.dev", moved: [{ address: "new-sean.acme.dev", zone: APP.zone }] };
    const after = await deploy(env(), moved, run({ app: "sean" }), async () => {});
    expect("sending" in after.patch).toBe(false);
    expect(vars().EMAIL_FROM).toBe("noreply@sean.acme.dev");
    expect(world.mailDomains.map((d) => d.name)).toEqual(["sean.acme.dev"]);
    expect(sender).toEqual({ app: "sean", domain: "sean.acme.dev" });
    await remove(env(), { ...moved, moved: undefined }, false, []);
    expect(world.mailDomains.map((d) => d.name)).toEqual(["sean.acme.dev"]);
  });

  test("an app set to send from a domain Resend no longer holds, or has not verified, is refused before anything changes", async () => {
    const SEAN: Placed = { ...APP, name: "sean", address: "new-sean.acme.dev", mailDomain: "sean.acme.dev" };
    await expect(deploy(env(), SEAN, run({ app: "sean" }), async () => {})).rejects.toThrow("The app is set to send from sean.acme.dev, and Resend no longer holds it");
    world.mailDomains.push({ id: "mds", name: "sean.acme.dev", status: "pending", records: [] });
    await expect(deploy(env(), SEAN, run({ app: "sean" }), async () => {})).rejects.toThrow("The app is set to send from sean.acme.dev, and Resend has not verified it");
    untouched();
    expect(sender).toBeUndefined();
    expect(world.mailDomains.map((d) => d.name)).toEqual(["sean.acme.dev"]);
  });

  test("removing or moving an app never deletes a sending domain the instance did not make", async () => {
    world.mailDomains.push({ id: "mds", name: "pages.acme.dev", status: "verified", records: [] });
    world.records.push({ id: "rs", type: "TXT", name: "resend._domainkey.pages.acme.dev", content: "p=key", comment: "managed by @celsoft/platform for pages" });
    await remove(env(), { ...APP, sending: "pages.acme.dev" }, false, []);
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev"]);
    expect(world.records.map((r) => r.name)).toEqual(["resend._domainkey.pages.acme.dev"]);

    world.scripts.set("pages", { secrets: ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"] });
    await deploy(env(), { ...APP, address: "mail.acme.dev", sending: "pages.acme.dev", moved: [{ address: "pages.acme.dev", zone: APP.zone }] }, run(), async () => {});
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev", "mail.acme.dev"]);
    expect(world.records.map((r) => r.name)).toContain("resend._domainkey.pages.acme.dev");
  });
});
