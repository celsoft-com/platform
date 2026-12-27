// Cloudflare, Neon, Resend and GitHub as deploying an app meets them, and the build machine, kept in
// memory for tests: each answers a read with what was written, as the real ones do.

import type { Builder, Wrangler } from "./deploy.ts";

export const PAGES = JSON.stringify({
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

export const COMMIT = "a".repeat(40);
export const PR_COMMIT = "b".repeat(40);
export const DB_URI = "postgresql://neondb_owner:pw@ep-1.us-east-2.aws.neon.tech/neondb?sslmode=require";
export const BRANCH_URI = "postgresql://neondb_owner:pw@ep-2.us-east-2.aws.neon.tech/neondb?sslmode=require";

// What the app's own framework would hand back: some of it hostile, as any app's could be.
export const WRANGLER: Wrangler = {
  compatibility_date: "2026-10-01",
  compatibility_flags: ["nodejs_compat"],
  vars: { APP_NAME: "pages", AUTH_SIGNUP: "invite", MCP: "on", "bad name": "x" },
  assets: { not_found_handling: "404-page", run_worker_first: ["/api/*"] },
  durable_objects: { bindings: [{ name: "LIVE", class_name: "LiveRoom" }, { name: "STEAL", class_name: "InstanceState", script_name: "platform" }] },
  migrations: [{ tag: "live-rooms-v1", new_sqlite_classes: ["LiveRoom"] }],
  ratelimits: [
    { name: "AUTH_LIMIT", simple: { limit: 10, period: 60 } },
    { name: "AUTH_CLIENT_LIMIT", simple: { limit: 100, period: 60 } },
    { name: "constructor", simple: { limit: 1, period: 60 } },
    { name: "API_LIMIT", simple: { limit: 1200, period: 60 } },
  ],
};

type Binding = { type: string; name: string; id?: string; bucket_name?: string; text?: string };
type Call = { method: string; url: URL; body: unknown };

export class World {
  calls: Call[] = [];
  scripts = new Map<string, { migration_tag?: string; secrets: string[]; bindings?: Binding[]; workersDev?: boolean; previewsDev?: boolean }>();
  // Calls refused, by "<METHOD> <end of the path>", with what the provider says.
  refuse = new Map<string, { status: number; message: string }>();
  // Whether Resend verifies a domain it is asked to.
  verifies = true;
  domains: { id: string; hostname: string; service: string; zone_id: string }[] = [];
  nextDomain = 100;
  nextRecord = 0;
  nextMail = 0;
  // Whether attaching a hostname another Worker holds is refused, and Workers no hostname attaches to.
  refuseHeld = false;
  refuseAttach: string[] = [];
  records: { id: string; type: string; name: string; content: string; comment?: string }[] = [];
  hyperdrives: { id: string; name: string; origin: { host: string; user: string; database: string; password?: string } }[] = [];
  buckets = new Set<string>();
  // Buckets still holding files, which R2 refuses to delete, and each bucket's lifecycle rules.
  holding = new Set<string>();
  lifecycles = new Map<string, unknown[]>();
  projects = new Map<string, { name?: string; created_at?: string; branches: { id: string; name: string; default: boolean; init_source?: string }[] }>();
  // Each branch's databases besides its first, neondb.
  databases = new Map<string, string[]>();
  // How many more database changes Neon refuses while a new branch starts.
  neonBusy = 0;
  // The password of each branch's owner, by branch, a copy starting with prod's; "pw" until first changed.
  passwords = new Map<string, string>();
  mailDomains: { id: string; name: string; status: string; records: unknown[] }[] = [];
  keys: { id: string; name: string }[] = [];
  // How many sending domains Resend's plan holds.
  domainLimit = Infinity;
  upload?: { metadata: Record<string, any>; modules: string[] };
  // Tokens the instance's GitHub App minted, with what each may do.
  tokens: { token: string; permissions: Record<string, string> }[] = [];
  files: Record<string, string> = { "platform.jsonc": PAGES };
  // Files as one ref has them, where it differs from files.
  filesAt: Record<string, Record<string, string>> = {};
  containerApps: { id: string; name: string; durable_objects: { namespace_id: string } }[] = [{ id: "c1", name: "platform-builder", durable_objects: { namespace_id: "ns-builder" } }];

  private nextPassword = 1;
  private changing?: { branch: string; password: string; looks: number };
  // How many looks at a new password's change find it still under way, the old one logging in until then.
  changeLooks = 0;
  password = (branch: string) => this.passwords.get(branch) ?? "pw";

  // Whether an address logs in to the branch it names.
  logsIn(uri: string): boolean {
    const url = new URL(uri);
    const at = { "ep-1": "br-main", "ep-3": "br-previews" }[url.hostname.split(".")[0]!];
    const branches = [...this.projects.values()].flatMap((p) => p.branches).filter((b) => (at ? b.id === at : !["br-main", "br-previews"].includes(b.id)));
    return branches.some((b) => this.password(b.id) === decodeURIComponent(url.password));
  }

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
    for (const [call, { status, message }] of this.refuse) if (`${method} ${url.pathname}`.startsWith(`${call.split(" ")[0]} `) && url.pathname.endsWith(call.split(" ")[1]!)) return Response.json({ success: false, errors: [{ code: 10000, message }], message }, { status });
    const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
    const path = url.pathname;
    const host = url.host;

    if (host === "api.cloudflare.com") {
      let m: RegExpExecArray | null;
      if (path === "/client/v4/accounts/acct/workers/durable_objects/namespaces") return ok([{ id: "ns-builder", class: "Builder", script: "platform" }]);
      if (path === "/client/v4/accounts/acct/containers/applications") return ok(this.containerApps);
      if (path === "/client/v4/accounts/acct/workers/scripts" && method === "GET") return ok([...this.scripts].map(([id, s]) => ({ id, migration_tag: s.migration_tag })));
      if ((m = /\/workers\/scripts\/([^/]+)\/secrets\/([^/]+)$/.exec(path)) && method === "DELETE") {
        const script = this.scripts.get(decodeURIComponent(m[1]!))!;
        script.secrets = script.secrets.filter((s) => s !== decodeURIComponent(m![2]!));
        return ok({});
      }
      if ((m = /\/workers\/scripts\/([^/]+)\/secrets$/.exec(path))) {
        const script = this.scripts.get(decodeURIComponent(m[1]!));
        if (method === "PUT") return script!.secrets.push((body as { name: string }).name), ok({});
        return ok(script?.secrets.map((name) => ({ name })) ?? []);
      }
      if ((m = /\/workers\/scripts\/([^/]+)\/settings$/.exec(path))) {
        const script = this.scripts.get(decodeURIComponent(m[1]!));
        if (!script) return Response.json({ success: false, errors: [{ code: 10007, message: "This Worker does not exist on your account." }] }, { status: 404 });
        return ok({ bindings: [...(script.bindings ?? []), ...script.secrets.map((name) => ({ type: "secret_text", name }))] });
      }
      if ((m = /\/workers\/scripts\/([^/]+)\/assets-upload-session$/.exec(path))) return ok({ jwt: "session-jwt", buckets: [["h1"]] });
      if ((m = /\/workers\/scripts\/([^/]+)\/subdomain$/.exec(path))) {
        const script = this.scripts.get(decodeURIComponent(m[1]!))!;
        if (method === "POST") {
          const asked = body as { enabled: boolean; previews_enabled?: boolean };
          Object.assign(script, { workersDev: asked.enabled, previewsDev: asked.previews_enabled ?? script.previewsDev });
        }
        return ok({ enabled: script.workersDev ?? false, previews_enabled: script.previewsDev ?? false });
      }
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
        this.scripts.set(name, { migration_tag: upload.metadata.migrations?.new_tag ?? before?.migration_tag, secrets: [...new Set([...(before?.secrets ?? []), ...secrets])], bindings: upload.metadata.bindings.filter((b: any) => b.type !== "secret_text"), workersDev: before?.workersDev ?? true, previewsDev: before?.previewsDev ?? true });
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
      if ((m = /\/hyperdrive\/configs\/([^/]+)$/.exec(path)) && method === "PUT") {
        const h = this.hyperdrives.find((x) => x.id === m![1])!;
        h.origin = (body as { origin: typeof h.origin }).origin;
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
      if ((m = /\/r2\/buckets\/([^/]+)\/lifecycle$/.exec(path)) && method === "GET") return ok({ rules: this.lifecycles.get(m[1]!) ?? [] });
      if ((m = /\/r2\/buckets\/([^/]+)\/lifecycle$/.exec(path))) return this.lifecycles.set(m[1]!, (body as { rules: unknown[] }).rules), ok({});
      if (path.endsWith("/r2/buckets") && method === "POST") return this.buckets.add((body as { name: string }).name), ok({});
      if (path === "/client/v4/zones" && method === "GET") return ok([{ id: "z1", name: "acme.dev" }]);
      if (path === "/client/v4/zones/z1/dns_records" && method === "GET") {
        const name = url.searchParams.get("name");
        const comment = url.searchParams.get("comment");
        return ok(this.records.filter((r) => (name ? r.name === name : true) && (comment ? r.comment === comment : true)));
      }
      if (path === "/client/v4/zones/z1/dns_records" && method === "POST") {
        const r = { id: `r${this.nextRecord++}`, ...(body as { type: string; name: string; content: string; comment: string }) };
        this.records.push(r);
        return ok(r);
      }
      if ((m = /\/dns_records\/([^/]+)$/.exec(path)) && method === "DELETE") return (this.records = this.records.filter((r) => r.id !== m![1])), ok({});
    }

    if (host === "console.neon.tech") {
      let m: RegExpExecArray | null;
      if (path === "/api/v2/projects" && method === "POST") {
        const { name } = (JSON.parse(String(init!.body)) as { project: { name: string } }).project;
        const first = name === "blog" ? "proj-blog" : "proj-1";
        const id = this.projects.has(first) ? `${first}-again` : first;
        this.projects.set(id, { name, created_at: new Date().toISOString(), branches: [{ id: "br-main", name: "main", default: true }] });
        return Response.json({ project: { id, region_id: "aws-us-east-2", pg_version: 18 } });
      }
      if (path === "/api/v2/projects") return Response.json({ projects: [...this.projects].map(([id, p]) => ({ id, name: p.name ?? id, created_at: p.created_at ?? "2026-01-01T00:00:00Z" })) });
      if ((m = /^\/api\/v2\/projects\/([^/]+)$/.exec(path))) {
        if (method === "DELETE" && this.projects.has(m[1]!)) return this.projects.delete(m[1]!), Response.json({});
        return this.projects.has(m[1]!) ? Response.json({ project: { id: m[1], region_id: "aws-us-east-2", pg_version: 18 } }) : Response.json({ message: "not found" }, { status: 404 });
      }
      if ((m = /^\/api\/v2\/projects\/([^/]+)\/branches$/.exec(path))) {
        const project = this.projects.get(m[1]!)!;
        if (method === "GET") return Response.json({ branches: project.branches });
        const b = (body as { branch: { name: string; init_source?: string } }).branch;
        const branch = { id: `br-${b.name}`, name: b.name, default: false, ...(b.init_source ? { init_source: b.init_source } : {}) };
        this.passwords.set(branch.id, this.password("br-main"));
        project.branches.push(branch);
        return Response.json({ branch });
      }
      if ((m = /^\/api\/v2\/projects\/([^/]+)\/branches\/([^/]+)$/.exec(path)) && method === "DELETE") {
        const project = this.projects.get(m[1]!)!;
        project.branches = project.branches.filter((b) => b.id !== m![2]);
        return Response.json({});
      }
      if ((m = /\/branches\/([^/]+)\/databases(?:\/([^/]+))?$/.exec(path))) {
        const [, branch, name] = m;
        const extra = this.databases.get(branch!) ?? [];
        if (method === "GET") return Response.json({ databases: ["neondb", ...extra].map((d) => ({ name: d, owner_name: "neondb_owner" })) });
        if (this.neonBusy > 0) return this.neonBusy--, Response.json({ message: "project already has running operations" }, { status: 423 });
        this.databases.set(branch!, name ? extra.filter((d) => d !== name) : [...extra, (body as { database: { name: string } }).database.name]);
        return Response.json({});
      }
      if ((m = /\/branches\/([^/]+)\/roles\/neondb_owner\/reset_password$/.exec(path)) && method === "POST") {
        const password = `pw+${this.nextPassword++}/`;
        this.changing = { branch: m[1]!, password, looks: this.changeLooks };
        return Response.json({ role: { name: "neondb_owner", password }, operations: [{ id: "op-1", status: "running" }] });
      }
      if (path.endsWith("/operations/op-1")) {
        const { branch, password } = this.changing!;
        const finished = this.changing!.looks-- <= 0;
        if (finished) this.passwords.set(branch, password);
        return Response.json({ operation: { id: "op-1", status: finished ? "finished" : "running" } });
      }
      if (path.endsWith("/connection_uri")) {
        const branch = url.searchParams.get("branch_id")!;
        const uri = branch === "br-main" ? DB_URI : branch === "br-previews" ? `postgresql://neondb_owner:pw@ep-3.us-east-2.aws.neon.tech/${url.searchParams.get("database_name")}?sslmode=require` : BRANCH_URI;
        return Response.json({ uri: uri.replace(":pw@", `:${encodeURIComponent(this.password(branch))}@`) });
      }
    }

    if (host === "api.resend.com") {
      if (path === "/domains" && method === "GET") return Response.json({ data: this.mailDomains });
      if (path === "/domains" && method === "POST") {
        if (this.mailDomains.length >= this.domainLimit) return Response.json({ name: "validation_error", message: "You have reached the domain limit of your plan" }, { status: 403 });
        const name = (body as { name: string }).name;
        const sub = name.replace(/\.acme\.dev$/, "");
        const d = { id: `md-${name}${this.nextMail++ ? `-${this.nextMail}` : ""}`, name, status: "not_started", records: [{ record: "DKIM", name: `resend._domainkey.${sub}`, type: "TXT", value: "p=key" }, { record: "SPF", name: `send.${sub}`, type: "MX", value: "feedback-smtp.amazonses.com", priority: 10 }] };
        this.mailDomains.push(d);
        return Response.json(d);
      }
      if (/^\/domains\/[^/]+$/.test(path) && method === "GET") return Response.json(this.mailDomains.find((d) => path.endsWith(d.id)));
      if (/^\/domains\/[^/]+\/verify$/.test(path)) {
        if (this.verifies) for (const d of this.mailDomains) d.status = "verified";
        return Response.json({});
      }
      if (/^\/domains\/[^/]+$/.test(path) && method === "DELETE") return (this.mailDomains = this.mailDomains.filter((d) => !path.endsWith(d.id))), Response.json({});
      if (path === "/api-keys" && method === "GET") return Response.json({ data: this.keys });
      if (path === "/api-keys" && method === "POST") {
        const id = `k${this.nextMail++}`;
        this.keys.push({ id, name: (body as { name: string }).name });
        return Response.json({ id, token: "re_send_only" });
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
        const at = decodeURIComponent(path.split("/contents/")[1]!);
        const file = this.filesAt[url.searchParams.get("ref") ?? ""]?.[at] ?? this.files[at];
        return file === undefined ? new Response(null, { status: 404 }) : new Response(file);
      }
      if (path.includes("/tarball/")) return new Response("tarball-bytes");
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
}

// The build machine, answering as the real one does, and recording what it was handed.
export class FakeBuilder implements Builder {
  received: Record<string, unknown> = {};
  asked: string[] = [];
  destroyed = false;
  failAt?: string;
  // A step whose answer never comes, as when the alarm asking for it is cut off.
  hangAt?: string;
  // Ends the answer being waited for, as the machine going does.
  private cut?: () => void;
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
    const body = path === "/source" || path === "/migrations" ? await request.text() : await request.text().then((t) => (t ? JSON.parse(t) : {}));
    this.received[path] = body;
    this.asked.push(path);
    if (path === this.hangAt) return new Promise<Response>((_, cut) => (this.cut = () => cut(new Error("Container suddenly disconnected"))));
    const shutDown = this.shutDownAt.indexOf(path);
    if (shutDown >= 0) {
      this.shutDownAt.splice(shutDown, 1);
      if (this.gone) throw new Error("Container suddenly disconnected");
      return Response.json({ error: "the machine is shutting down: `npm ci` was stopped by SIGTERM", stopped: true, log: ["$ npm ci", "npm error signal SIGTERM"] }, { status: 503 });
    }
    if (path === this.failAt) return Response.json({ error: "`npm run build` failed with code 1", log: ["> vite build", "error: nope"] }, { status: 400 });
    if (path === "/") return Response.json({ ok: true, version: this.versions.length > 1 ? this.versions.shift() : this.versions[0] });
    if (path === "/build") return Response.json({ framework: "0.58.1", drizzle: "0.45.4", points: { docs: {} }, manager: "npm", upToDate: this.upToDate, pages: ["/"], uploads: this.uploads, wrangler: this.wrangler });
    if (path === "/bundle") return Response.json({ main: "entry.js", modules: this.modules, assets: { manifest: { "/index.html": { hash: "h1", size: 10 } } } });
    if (path === "/upload") return Response.json({ jwt: "completion-jwt" });
    return Response.json({});
  }

  async destroy() {
    this.destroyed = true;
    this.cut?.();
  }
}
