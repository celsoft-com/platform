import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import { appStep, newRun } from "./app-routes.ts";
import type { App } from "./apps.ts";
import { Cloudflare } from "./cloudflare.ts";
import type { Progress, Run } from "./deploy.ts";
import { MemoryApps } from "./memory-apps.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { Neon } from "./neon.ts";
import { notices } from "./notices.ts";
import { Resend } from "./resend.ts";
import { retirable, retire as run, type RetireEnv } from "./retire.ts";
import { handle } from "./routes.ts";
import { advance, Pulse, Reporter, type RunRecord } from "./runs.ts";
import type { InstanceRecord } from "./setup.ts";

// The account after pages took pages.acme.dev over from the old site's Worker, pages-old: the old
// Worker still holds its own connection, bucket and database, and one of each an app or another
// Worker uses too.

const OLD_HOST = "ep-old-1-pooler.us-east-2.aws.neon.tech";
const APP_HOST = "ep-app-2.us-east-2.aws.neon.tech";
const KEY = `pia_${"k".repeat(43)}`;

interface World {
  scripts: Record<string, { type: string; name: string; id?: string; bucket_name?: string }[]>;
  domains: { id: string; hostname: string; service: string; zone_id: string }[];
  access: { id: string; name: string; domain: string; aud: string }[];
  keys: { id: string; name: string }[];
  buckets: string[];
  // Buckets still holding files, which R2 refuses to delete, and each bucket's lifecycle rules.
  holding: string[];
  lifecycles: Record<string, unknown[]>;
  hyperdrives: { id: string; name: string; origin: { host: string; user: string; database: string } }[];
  projects: string[];
  // Each project's databases on its branch b, and the branches its computes serve.
  databases: Record<string, string[]>;
  branches: Record<string, string[]>;
  deleted: string[];
  // A path whose deletion fails.
  failing?: string;
}

let world: World;
let apps: MemoryApps;

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const ok = (result: unknown) => Response.json({ success: true, result });
  if (method === "DELETE") world.deleted.push(`${url.host} ${url.pathname.replace(/^\/(client\/v4|api\/v2)/, "")}`);
  if (url.host === "api.cloudflare.com") {
    const path = url.pathname.replace("/client/v4/accounts/acct", "");
    if (path === "/workers/scripts") return ok(Object.keys(world.scripts).map((id) => ({ id })));
    const settings = /^\/workers\/scripts\/([^/]+)\/settings$/.exec(path)?.[1];
    if (settings) return ok({ bindings: world.scripts[settings] });
    const script = /^\/workers\/scripts\/([^/]+)$/.exec(path)?.[1];
    if (script && method === "DELETE") return delete world.scripts[script], ok(null);
    if (path === "/workers/domains") {
      const host = url.searchParams.get("hostname");
      const service = url.searchParams.get("service");
      return ok(world.domains.filter((d) => (!host || d.hostname === host) && (!service || d.service === service)));
    }
    if (path === "/access/apps") return ok(world.access);
    const access = /^\/access\/apps\/(.+)$/.exec(path)?.[1];
    if (access && method === "DELETE") return (world.access = world.access.filter((a) => a.id !== access)), ok(null);
    if (path === "/hyperdrive/configs") return ok(world.hyperdrives);
    const hyperdrive = /^\/hyperdrive\/configs\/(.+)$/.exec(path)?.[1];
    if (hyperdrive && method === "DELETE") return (world.hyperdrives = world.hyperdrives.filter((h) => h.id !== hyperdrive)), ok(null);
    const lifecycle = /^\/r2\/buckets\/([^/]+)\/lifecycle$/.exec(path)?.[1];
    if (lifecycle && method === "PUT") return (world.lifecycles[lifecycle] = (JSON.parse(String(init!.body)) as { rules: unknown[] }).rules), ok(null);
    const bucket = /^\/r2\/buckets\/([^/]+)$/.exec(path)?.[1];
    if (bucket && method === "GET") return world.buckets.includes(bucket) ? ok({}) : Response.json({ success: false, errors: [{ code: 10006, message: "not found" }] }, { status: 404 });
    if (bucket && method === "DELETE" && world.holding.includes(bucket)) return Response.json({ success: false, errors: [{ code: 10008, message: "The bucket you tried to delete is not empty" }] }, { status: 409 });
    if (bucket && method === "DELETE") return (world.buckets = world.buckets.filter((b) => b !== bucket)), ok(null);
  }
  if (url.host === "console.neon.tech") {
    const path = url.pathname.replace("/api/v2", "");
    if (path === "/projects") return Response.json({ projects: world.projects.map((id) => ({ id, name: id === "p-old" ? "pages-old" : "pages" })) });
    const endpoints = /^\/projects\/(p-old|p-app)\/endpoints$/.exec(path)?.[1];
    if (endpoints) return Response.json({ endpoints: world.branches[endpoints]!.map((branch_id, i) => ({ id: i ? `ep-${branch_id}` : endpoints === "p-old" ? "ep-old-1" : "ep-app-2", host: "", branch_id })) });
    const databases = /^\/projects\/(p-old|p-app)\/branches\/b\/databases$/.exec(path)?.[1];
    if (databases) return Response.json({ databases: world.databases[databases]!.map((name) => ({ name, owner_name: "neondb_owner" })) });
    const project = /^\/projects\/([^/]+)$/.exec(path)?.[1];
    if (project && method === "DELETE" && world.failing?.endsWith(project)) return Response.json({ message: "Neon is down" }, { status: 503 });
    if (project && method === "DELETE") return (world.projects = world.projects.filter((p) => p !== project)), Response.json({});
  }
  if (url.host === "api.resend.com") {
    if (url.pathname === "/api-keys") return Response.json({ data: world.keys });
    const key = /^\/api-keys\/(.+)$/.exec(url.pathname)?.[1];
    if (key && method === "DELETE") return (world.keys = world.keys.filter((k) => k.id !== key)), Response.json({});
  }
  return Response.json({ message: `no fake for ${method} ${url}` }, { status: 500 });
}) as typeof fetch;

const APP: App = {
  name: "pages",
  source: "pages",
  dir: "",
  address: "pages.acme.dev",
  zone: { id: "z1", name: "acme.dev" },
  admins: [],
  build: {},
  resources: { neonProject: "p-app" },
  previews: [],
  addedBy: "ann@example.com",
  addedAt: "2026-12-01T00:00:00.000Z",
};

const env = (): RetireEnv => ({ cf: new Cloudflare("cf", fetcher, true), neon: new Neon("neon", fetcher), resend: new Resend("re", fetcher), account: "acct", script: "platform", host: "platform.acme.dev", apps, now: () => new Date("2026-12-10T12:00:00Z") });
const retire = async (e: RetireEnv, body: { worker: string; dryRun?: boolean }, done: string[]) => run(e, await retirable(e, body.worker), body.dryRun !== false, new Reporter({ done, warnings: [] as string[] } as RunRecord, async () => {}));
const refusal = (promise: Promise<unknown>) => promise.then(() => "(no refusal)", (error: Error) => error.message);

beforeEach(async () => {
  world = {
    scripts: {
      platform: [],
      pages: [
        { type: "hyperdrive", name: "DB", id: "hd-app" },
        { type: "r2_bucket", name: "FILES", bucket_name: "pages--files" },
      ],
      blog: [{ type: "r2_bucket", name: "MEDIA", bucket_name: "shared-media" }],
      "pages-old": [
        { type: "hyperdrive", name: "DB", id: "hd-old" },
        { type: "hyperdrive", name: "APP_DB", id: "hd-app" },
        { type: "r2_bucket", name: "FILES", bucket_name: "pages-old-files" },
        { type: "r2_bucket", name: "MEDIA", bucket_name: "shared-media" },
        { type: "secret_text", name: "EMAIL_API_KEY" },
      ],
    },
    domains: [{ id: "d1", hostname: "pages.acme.dev", service: "pages", zone_id: "z1" }],
    access: [
      { id: "a1", name: "pages-old dev", domain: "pages-old.acct.workers.dev", aud: "x" },
      { id: "a2", name: "pages admin", domain: "pages.acme.dev/admin", aud: "x" },
      { id: "a3", name: "platform", domain: "platform.acme.dev/admin", aud: "x" },
      { id: "a4", name: "blog", domain: "blog.acme.dev", aud: "x" },
    ],
    keys: [
      { id: "k1", name: "platform pages.acme.dev" },
      { id: "k2", name: "platform pr-3.pages.acme.dev" },
      { id: "k3", name: "platform pages.acme.dev from pages.acme.dev" },
      { id: "k4", name: "platform blog.acme.dev" },
    ],
    buckets: ["pages-old-files", "shared-media", "pages--files"],
    holding: [],
    lifecycles: {},
    hyperdrives: [
      { id: "hd-old", name: "pages-old", origin: { host: OLD_HOST, user: "neondb_owner", database: "neondb" } },
      { id: "hd-app", name: "pages", origin: { host: APP_HOST, user: "neondb_owner", database: "neondb" } },
    ],
    projects: ["p-old", "p-app"],
    databases: { "p-old": ["neondb"], "p-app": ["neondb"] },
    branches: { "p-old": ["b"], "p-app": ["b"] },
    deleted: [],
  };
  apps = new MemoryApps();
  // As the live apps stand: the move's deploy served the address and stopped before clearing takeOver.
  await apps.put({ ...APP, takeOver: "pages-old" });
});

const WOULD = [
  "delete the Access app pages-old dev (pages-old.acct.workers.dev)",
  'delete the Resend sending key "platform pages.acme.dev"',
  'delete the Resend sending key "platform pr-3.pages.acme.dev"',
  "delete the whole Neon project pages-old (p-old): its only database, neondb, every branch and every backup in it",
  "delete the file bucket pages-old-files and the files in it",
  "delete the Hyperdrive connection pages-old",
  "delete the Worker pages-old, and with it its workers.dev address",
];

const KEEPS = [
  "the Access app pages admin (pages.acme.dev/admin), which guards pages.acme.dev, an address the app pages serves now",
  "the Hyperdrive connection pages, which the Worker pages uses",
  "the Neon project pages (p-app), which holds the app pages's data",
  "the file bucket shared-media, which the Worker blog uses",
];

describe("retiring an old site", () => {
  test("a dry run, the default, lists what it would delete and what it keeps, and deletes nothing", async () => {
    const done: string[] = [];
    const result = await retire(env(), { worker: "pages-old" }, done);
    expect(result).toEqual({ worker: "pages-old", app: "pages", address: "pages.acme.dev", dryRun: true, delete: WOULD, keep: KEEPS });
    expect(done[0]).toBe("pages took pages.acme.dev over from pages-old, which serves no address now.");
    expect(done).toContain("Would delete the Worker pages-old, and with it its workers.dev address.");
    expect(world.deleted).toEqual([]);
  });

  test("retiring deletes the old Worker and what only it used, keeps what an app or another Worker uses, and records it", async () => {
    const done: string[] = [];
    await retire(env(), { worker: "pages-old", dryRun: false }, done);
    expect(world.deleted).toEqual([
      "api.cloudflare.com /accounts/acct/access/apps/a1",
      "api.resend.com /api-keys/k1",
      "api.resend.com /api-keys/k2",
      "console.neon.tech /projects/p-old",
      "api.cloudflare.com /accounts/acct/r2/buckets/pages-old-files",
      "api.cloudflare.com /accounts/acct/hyperdrive/configs/hd-old",
      "api.cloudflare.com /accounts/acct/workers/scripts/pages-old",
    ]);
    expect(world.projects).toEqual(["p-app"]);
    expect(world.buckets).toEqual(["shared-media", "pages--files"]);
    expect(world.hyperdrives.map((h) => h.id)).toEqual(["hd-app"]);
    expect(world.keys.map((k) => k.name)).toEqual(["platform pages.acme.dev from pages.acme.dev", "platform blog.acme.dev"]);
    expect(world.access.map((a) => a.id)).toEqual(["a2", "a3", "a4"]);
    expect(done.at(-1)).toBe("Retired pages-old.");
    const app = await apps.get("pages");
    expect(app?.takeOver).toBeUndefined();
    expect(app?.tookOver).toEqual([{ worker: "pages-old", address: "pages.acme.dev", retired: "2026-12-10T12:00:00.000Z" }]);
    // Run again, nothing is left, and the kept record still recognizes the Worker.
    const again: string[] = [];
    await retire(env(), { worker: "pages-old", dryRun: false }, again);
    expect(again).toEqual(["The account has no Worker named pages-old; nothing is left to retire."]);
  });

  test("a bucket still holding files has them expire, and a retire run again deletes it once it is empty", async () => {
    world.holding.push("pages-old-files");
    const done: string[] = [];
    await retire(env(), { worker: "pages-old", dryRun: false }, done);
    expect(done).toContain("The file bucket pages-old-files still holds files; they now expire within a day, and the instance deletes the empty bucket itself by 2026-12-12. Apps lists it until then.");
    expect(world.lifecycles["pages-old-files"]).toEqual([expect.objectContaining({ deleteObjectsTransition: { condition: { type: "Age", maxAge: 86400 } } })]);
    expect(await apps.emptying()).toEqual([{ bucket: "pages-old-files", since: "2026-12-10T12:00:00.000Z", worker: "pages-old" }]);
    expect(world.scripts["pages-old"]).toBeUndefined();

    const dry: string[] = [];
    expect((await retire(env(), { worker: "pages-old" }, dry)).delete).toEqual(["delete the file bucket pages-old-files once it is empty"]);
    expect(dry).toEqual(["Would delete the file bucket pages-old-files once it is empty; its files expire by 2026-12-12."]);

    const waiting: string[] = [];
    await retire(env(), { worker: "pages-old", dryRun: false }, waiting);
    expect(waiting).toEqual(["The file bucket pages-old-files still holds files, which expire by 2026-12-12; the instance deletes it once it is empty, and Apps lists it until then."]);
    expect(world.buckets).toContain("pages-old-files");

    world.holding = [];
    const emptied: string[] = [];
    await retire(env(), { worker: "pages-old", dryRun: false }, emptied);
    expect(emptied).toEqual(["Deleted the file bucket pages-old-files, empty now."]);
    expect(world.buckets).not.toContain("pages-old-files");
    expect(await apps.emptying()).toEqual([]);

    const again: string[] = [];
    await retire(env(), { worker: "pages-old", dryRun: false }, again);
    expect(again).toEqual(["The account has no Worker named pages-old; nothing is left to retire."]);
  });

  test("a retire run again after someone deleted the bucket by hand says so", async () => {
    world.holding.push("pages-old-files");
    await retire(env(), { worker: "pages-old", dryRun: false }, []);
    world.buckets = world.buckets.filter((b) => b !== "pages-old-files");
    const done: string[] = [];
    await retire(env(), { worker: "pages-old", dryRun: false }, done);
    expect(done).toEqual(["The file bucket pages-old-files is gone already."]);
    expect(await apps.emptying()).toEqual([]);
  });

  test("a takeover kept after the move is recognized too", async () => {
    await apps.put({ ...APP, tookOver: [{ worker: "pages-old", address: "pages.acme.dev" }] });
    expect((await retire(env(), { worker: "pages-old" }, [])).delete).toEqual(WOULD);
  });

  test("refuses a Worker no app took an address over from, and an app's own Worker", async () => {
    expect(await refusal(retire(env(), { worker: "blog" }, []))).toBe("No app of this instance took an address over from blog, so the instance will not retire it.");
    expect(await refusal(retire(env(), { worker: "pages" }, []))).toBe("pages is a Worker of the app pages, never retired here.");
    expect(await refusal(retire(env(), { worker: "platform" }, []))).toBe("platform is this instance's own Worker, never retired here.");
    expect(world.deleted).toEqual([]);
  });

  test("refuses while the old Worker still serves an address, or before the app serves the one it took", async () => {
    world.domains.push({ id: "d2", hostname: "old.acme.dev", service: "pages-old", zone_id: "z1" });
    expect(await refusal(retire(env(), { worker: "pages-old", dryRun: false }, []))).toBe("pages-old still serves old.acme.dev; the instance retires only a Worker that serves no address.");
    world.domains = [];
    expect(await refusal(retire(env(), { worker: "pages-old", dryRun: false }, []))).toBe("pages does not serve pages.acme.dev yet; deploy it, then retire pages-old.");
    expect(world.deleted).toEqual([]);
  });

  test("never deletes a connection or bucket the instance made for an app, even one no Worker binds now", async () => {
    world.scripts.pages = [];
    apps.owned.add("hyperdrive:pages");
    world.scripts["pages-old"]!.push({ type: "r2_bucket", name: "OLD", bucket_name: "pages--files" });
    apps.owned.add("bucket:pages--files");
    const result = await retire(env(), { worker: "pages-old" }, []);
    expect(result.keep).toEqual(expect.arrayContaining(["the Hyperdrive connection pages, which this instance made for an app", "the file bucket pages--files, which this instance made for an app"]));
    expect(result.delete.some((d) => d.includes("pages--files") || d.includes("connection pages,"))).toBe(false);
  });

  test("deletes an Access app on the old address once no app serves it there", async () => {
    await apps.put({ ...APP, address: "pages.acme.app", tookOver: [{ worker: "pages-old", address: "pages.acme.dev" }] });
    world.domains = [{ id: "d1", hostname: "pages.acme.dev", service: "pages", zone_id: "z1" }];
    const result = await retire(env(), { worker: "pages-old" }, []);
    expect(result.delete).toContain("delete the Access app pages admin (pages.acme.dev/admin)");
  });

  test("keeps a Neon project holding another database, or another branch in use, and says why", async () => {
    world.databases["p-old"] = ["neondb", "analytics"];
    const two = await retire(env(), { worker: "pages-old", dryRun: false }, []);
    expect(two.keep).toContain("the Neon project pages-old (p-old), which holds 2 databases (neondb, analytics), more than pages-old used; delete what is left of pages-old in Neon yourself");
    expect(world.projects).toContain("p-old");

    world.scripts["pages-old"] = [{ type: "hyperdrive", name: "DB", id: "hd-old" }];
    world.hyperdrives.push({ id: "hd-old", name: "pages-old", origin: { host: OLD_HOST, user: "neondb_owner", database: "neondb" } });
    world.databases["p-old"] = ["neondb"];
    world.branches["p-old"] = ["b", "preview-3"];
    const branched = await retire(env(), { worker: "pages-old" }, []);
    expect(branched.keep).toContain("the Neon project pages-old (p-old), which holds 2 branches with a compute, more than pages-old used; delete what is left of pages-old in Neon yourself");
    expect(branched.delete.some((d) => d.includes("Neon"))).toBe(false);
    expect(world.deleted).not.toContain("console.neon.tech /projects/p-old");
  });

  test("through the agent API, dry run by default", async () => {
    const record: InstanceRecord = {
      state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a",
      agents: [{ id: "a1", name: "claude", hash: createHash("sha256").update(KEY).digest("hex"), by: "ann@example.com", at: "2026-12-10T00:00:00Z", used: new Date().toISOString() }],
    };
    const ctx = { store: { get: async () => record, change: async () => record }, apps, self: { version: "v", host: "platform.acme.dev" }, secrets: { CLOUDFLARE_API_TOKEN: "cf", NEON_API_KEY: "neon", RESEND_API_KEY: "re" }, fetcher };
    const call = async (input: object) => (await handle(new Request("https://platform.acme.dev/agent/api/retire", { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify(input) }), ctx)).json() as Promise<{ done: string[]; dryRun: boolean; delete: string[]; run?: string; error?: string }>;
    const body = await call({ worker: "pages-old" });
    expect(body.error).toBeUndefined();
    expect(body.dryRun).toBe(true);
    expect(body.delete).toEqual(WOULD);
    expect(world.deleted).toEqual([]);

    // Confirmed, it is a run on the app that took the address; asked for again, it is that one.
    const queued = await call({ worker: "pages-old", dryRun: false });
    expect(queued).toMatchObject({ dryRun: false, app: "pages", run: expect.any(String), done: ["Queued retiring pages-old, which pages's page shows."] });
    expect(await apps.runs("pages")).toEqual([expect.objectContaining({ id: queued.run, kind: "retire", worker: "pages-old", state: "queued", by: "ann@example.com" })]);
    expect(await call({ worker: "pages-old", dryRun: false })).toMatchObject({ run: queued.run, done: ["pages-old is being retired already, by ann@example.com."] });
    expect(world.deleted).toEqual([]);
  });

  test("its run says each deletion as it does it, one that fails names what it was on, and trying again goes on with what is left", async () => {
    const asked = { ...newRun("pages", "retire", { kind: "prod" }, "", "ann@example.com"), worker: "pages-old" };
    const step = async (r: Run, during: (r: Run) => void = () => {}) => {
      const storage = new MemoryStorage();
      await storage.put("runs", [r]);
      await advance<Run, Progress>(storage, { pulse: new Pulse(), now: () => Date.now(), start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }), step: (run, progress, save) => appStep(ctx, record, "platform.acme.dev", run, async (x) => (during(x), save(x)), progress) });
      return (await storage.get<Run[]>("runs"))![0]!;
    };
    const record = { state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a" } as InstanceRecord;
    const ctx = { store: { get: async () => record, change: async () => record }, apps, self: { version: "v", host: "platform.acme.dev" }, secrets: { CLOUDFLARE_API_TOKEN: "cf", NEON_API_KEY: "neon", RESEND_API_KEY: "re" }, fetcher };

    world.failing = "/projects/p-old";
    const doing: string[] = [];
    const failed = await step(asked, (r) => r.doing && doing.at(-1) !== r.doing.what && doing.push(r.doing.what));
    expect(doing[0]).toBe("Reading what pages-old uses, and what of it anything else does");
    expect(doing.at(-1)).toBe("Deleting the whole Neon project pages-old (p-old): its only database, neondb, every branch and every backup in it");
    expect(failed).toMatchObject({ state: "failed", stopped: doing.at(-1), error: expect.stringContaining("Neon is down") });
    expect(failed.done.at(-1)).toBe('Deleted the Resend sending key "platform pr-3.pages.acme.dev".');

    apps.history.set("pages", [failed]);
    const [notice] = await notices(ctx, record, { email: "ann@example.com", role: "super" });
    expect(notice).toMatchObject({ title: "pages-old was not retired", run: { state: "failed" }, button: { label: "Try again", route: "retire", body: { worker: "pages-old", dryRun: false } } });
    expect((await notices(ctx, record, { email: "pat@example.com", role: "platform" }))[0]).not.toHaveProperty("button");

    world.failing = undefined;
    const again = await step({ ...asked, id: "again" });
    expect(again.state).toBe("done");
    expect(again.done.at(-1)).toBe("Retired pages-old.");
    apps.history.set("pages", [failed, again]);
    expect(await notices(ctx, record, { email: "ann@example.com", role: "super" })).toEqual([]);
  });
});
