import { beforeEach, describe, expect, test, vi } from "vitest";
import { readConfig, type Placed, type Sender } from "./apps.ts";
import { Cloudflare, SetupError } from "./cloudflare.ts";
import { namespaceId } from "./app-setup.ts";
import { deploy, cleanup, machineStep, pendingMigrations, remove as removeApp, runStep, STEP_TRIES, type DeployEnv, type Progress, type Run } from "./deploy.ts";
import { finishAll } from "./emptying.ts";
import { BRANCH_URI, COMMIT, DB_URI, FakeBuilder, PAGES, PR_COMMIT, World, WRANGLER } from "./fake-world.ts";
import { MAILER_FRAMEWORK } from "./mailer.ts";
import { MemoryApps } from "./memory-apps.ts";
import { Neon } from "./neon.ts";
import { Resend } from "./resend.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { advance, Pulse, Reporter, runs, WATCH_MS } from "./runs.ts";

let world: World;
// Removes an app at once, `done` holding what it says.
const remove = (env: DeployEnv, app: Placed, data: boolean, done: string[]) => removeApp(env, app, data, new Reporter({ done, warnings: [] as string[] } as Run, async () => {}));
let builder: FakeBuilder;
let migrator: FakeBuilder;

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
  script: "platform",
  host: "platform.acme.workers.dev",
  cf: new Cloudflare("wide", world.fetch, true),
  neon: new Neon("neon", world.fetch),
  resend: new Resend("resend", world.fetch),
  builder: (id) => (id.endsWith("-migrate") ? migrator : builder),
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
  migrator = new FakeBuilder();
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
    expect(binding("ratelimit").map((b: { namespace_id: string }) => b.namespace_id)).toEqual([await namespaceId("pages"), await namespaceId("pages:auth-client"), await namespaceId("pages:api")]);
    // No app holds a Resend key: it sends through the instance's Mailer, which fixes its from-address.
    expect(binding("secret_text").map((b: { name: string }) => b.name)).toEqual(["BETTER_AUTH_SECRET"]);
    expect(binding("service")).toEqual([{ type: "service", name: "EMAIL", service: "platform", entrypoint: "Mailer", props: { from: "noreply@pages.acme.dev" } }]);
    expect(world.calls.filter((c) => c.url.pathname === "/api-keys" && c.method === "POST")).toEqual([]);
    const vars = Object.fromEntries(binding("plain_text").map((b: { name: string; text: string }) => [b.name, b.text]));
    expect(vars).toMatchObject({ APP_NAME: "pages", APP_URL: "https://pages.acme.dev", EMAIL_MODE: "send", EMAIL_FROM: "noreply@pages.acme.dev", DEPLOY_COMMIT: COMMIT, DEPLOY_TARGET: "production", AUTH_OWNER: "ann@example.com" });
    expect(vars["bad name"]).toBeUndefined();

    expect(r.done.join("\n")).toContain("https://pages.acme.dev serves the app.");
    expect(r.url).toBe("https://pages.acme.dev");
    expect(builder.destroyed).toBe(true);
  });

  test("turns off the Worker's workers.dev address and its versions' preview addresses", async () => {
    await deploy(env(), APP, run(), async () => {});
    const subdomain = world.calls.filter((c) => c.method === "POST" && c.url.pathname.endsWith("/workers/scripts/pages/subdomain"));
    expect(subdomain.map((c) => c.body)).toEqual([{ enabled: false, previews_enabled: false }]);
  });

  test("the build machine gets the source, the instance's reading of platform.jsonc and never the database's address, nothing else", async () => {
    await deploy(env(), APP, run(), async () => {});
    expect(builder.received["/source"]).toBe("tarball-bytes");
    const sent = builder.received["/build"] as { config: string };
    expect(JSON.parse(sent.config)).toMatchObject({ name: "pages", hostname: "pages.acme.dev" });
    expect(builder.asked).not.toContain("/migrate");
    expect(JSON.stringify(builder.received)).not.toContain("neondb_owner");
    expect(builder.received["/upload"]).toEqual({ account: "acct", jwt: "session-jwt", buckets: [["h1"]] });
    const everything = JSON.stringify(builder.received);
    for (const secret of ["wide", "neon", "resend", "re_send_only"]) expect(everything).not.toContain(`"${secret}"`);
  });

  test("a test command saved with the app, as before deploys stopped running tests, is left out of its build", async () => {
    const saved = { install: "npm ci", build: "npm run build", test: "exit 1" };
    await deploy(env(), { ...APP, build: saved }, run(), async () => {});
    expect(world.upload).toBeDefined();
    const { config: _, ...sent } = builder.received["/build"] as Record<string, unknown>;
    expect(sent).toEqual({ dir: APP.dir, install: "npm ci", build: "npm run build" });
  });

  test("a second deploy keeps the secrets and the Durable Object migration it already has", async () => {
    const { patch } = await deploy(env(), APP, run(), async () => {});
    const app = { ...APP, ...patch };
    const r = run({ id: "r2" });
    await deploy(env(), app, r, async () => {});
    expect(binding("secret_text")).toEqual([]);
    expect(world.upload!.metadata.migrations).toBeUndefined();
    expect(migrator.received["/migrate"]).toMatchObject({ forgetKeys: false });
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

describe("the database's address", () => {
  const address = () => (migrator.received["/migrate"] as { uri: string }).uri;
  const hyperdrive = () => world.hyperdrives[0]!.origin.password;

  test("goes only to a machine that never built, with the migrations, and stops working when they end", async () => {
    const r = run();
    world.changeLooks = 2;
    world.files["apps/web/platform.jsonc"] = PAGES;
    await deploy(env(), { ...APP, dir: "apps/web" }, r, async () => {});
    expect(migrator.asked.filter((p) => p !== "/start" && p !== "/")).toEqual(["/migrations", "/migrate"]);
    expect(migrator.received["/migrations"]).toBe("tarball-bytes");
    expect(migrator.received["/migrate"]).toEqual({ framework: MAILER_FRAMEWORK, drizzle: "0.45.4", points: { docs: {} }, config: expect.any(String), uri: DB_URI, forgetKeys: true });
    expect(migrator.destroyed).toBe(true);
    expect(world.logsIn(address())).toBe(false);
    expect(hyperdrive()).toBe(world.password("br-main"));
    expect(r.done.join("\n")).toMatch(/Changed the database's password, so the address the migrations used no longer works; .* up to \d+ seconds/);
  });

  test("stops working when the migrations fail too, and the run says why they did", async () => {
    migrator.failAt = "/migrate";
    const r = run();
    await expect(deploy(env(), APP, r, async () => {})).rejects.toThrow("Migrating stopped");
    expect(migrator.destroyed).toBe(true);
    expect(world.logsIn(address())).toBe(false);
    expect(hyperdrive()).toBe(world.password("br-main"));
    expect(world.upload).toBeUndefined();
  });

  test("stops working when the machine is shut down as it migrates, and the run goes on with another address", async () => {
    migrator.shutDownAt = ["/migrate"];
    const uris: string[] = [];
    const fetched = migrator.fetch.bind(migrator);
    migrator.fetch = async (request) => {
      const answer = await fetched(request);
      if (request.url.endsWith("/migrate")) uris.push(address());
      return answer;
    };
    const { steps } = await alarms(APP, run());
    expect(steps).toEqual([0, 1, 2, 3, 1, 2, 3, 4, 5, 6]);
    expect(new Set(uris).size).toBe(2);
    expect(uris.map((uri) => world.logsIn(uri))).toEqual([false, false]);
    expect(hyperdrive()).toBe(world.password("br-main"));
  });

  test("is known to be out before it is sent, so a run cut off there still ends it", async () => {
    const r = run();
    const { progress } = await alarms(APP, r, undefined, 3);
    migrator.hangAt = "/migrate";
    // The step cut off is gone with its Durable Object, so it hears nothing of the machine going.
    migrator.destroy = async () => void (migrator.destroyed = true);
    const kept = await cutOff(APP, r, { ...structuredClone(progress), step: 3, tries: 1 });
    expect(kept.carry.database!.lent).toBe(true);
    expect(world.logsIn(address())).toBe(true);
    await expect(runStep(env(), APP, r, async () => {}, { ...kept, tries: STEP_TRIES + 1 })).rejects.toThrow("was cut off");
    expect(world.logsIn(address())).toBe(false);
    expect(hyperdrive()).toBe(world.password("br-main"));
  });

  test("Hyperdrive refusing the new password for a moment is asked again; refusing for good stops the deploy, saying so", async () => {
    const real = world.fetch;
    let refusals = 2;
    world.fetch = async (input, init) => (init?.method === "PUT" && String(input).includes("/hyperdrive/") && refusals-- > 0 ? Response.json({ success: false, errors: [{ code: 2012, message: "could not connect" }] }, { status: 400 }) : real(input, init));
    await deploy(env(), APP, run(), async () => {});
    expect(hyperdrive()).toBe(world.password("br-main"));
    refusals = Infinity;
    await expect(deploy(env(), { ...APP, resources: { neonProject: "proj-1" } }, run({ id: "r2" }), async () => {})).rejects.toThrow("Hyperdrive could not be given the new one for pages");
  });

  test("Neon not answering for a moment while the password changes is asked again, so Hyperdrive still gets the new one", async () => {
    const real = world.fetch;
    let failures = 2;
    world.fetch = async (input, init) => (String(input).includes("/operations/") && failures-- > 0 ? new Response("bad gateway", { status: 502 }) : real(input, init));
    await deploy(env(), APP, run(), async () => {});
    expect(world.calls.filter((c) => c.url.pathname.endsWith("/reset_password"))).toHaveLength(1);
    expect(hyperdrive()).toBe(world.password("br-main"));
  });

  test("a run the instance before this version began starts over, since what it kept names no database branch", async () => {
    const r = run();
    const { steps, progress } = await alarms(APP, r, { step: 3, tries: 1, carry: { database: { uri: DB_URI, hyperdrive: "h", forgetKeys: false } } as never, patch: {} });
    expect(steps[1]).toBe(0);
    expect(progress.carry.database).toMatchObject({ project: "proj-1", branch: "br-main" });
  });
});

describe("refusals", () => {
  test("nothing deploys while the instance's GitHub App is on all repositories, and the run says where to narrow it", async () => {
    const settings = "https://github.com/organizations/acme/settings/installations/12";
    await expect(deploy(env({ widened: async () => settings }), APP, run(), async () => {})).rejects.toThrow(settings);
    expect(world.upload).toBeUndefined();
    expect(world.projects.size).toBe(0);
    await deploy(env({ widened: async () => undefined }), APP, run(), async () => {});
    expect(world.upload).toBeDefined();
  });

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
    const kept: Partial<Placed> = {};
    await expect(deploy(env(), APP, run(), async () => {}, kept)).rejects.toThrow('module named "metadata"');
    builder.modules = [builder.modules[0]!, { name: "../x.js", type: "application/javascript+module", content: "" }];
    await expect(deploy(env(), { ...APP, ...kept }, run(), async () => {})).rejects.toThrow('module named "../x.js"');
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
    const kept: Partial<Placed> = {};
    await expect(deploy(env(), APP, run(), async () => {}, kept)).rejects.toThrow("no container application for its Builder (Worker platform, namespace ns-builder)");
    expect(builder.received["/start"]).toBeUndefined();
    expect(builder.destroyed).toBe(true);

    world.containerApps = [{ id: "c1", name: "platform-builder", durable_objects: { namespace_id: "ns-builder" } }];
    await deploy(env(), { ...APP, ...kept }, run(), async () => {});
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

  test("what a build machine says is stopped at a length, and a log that is no list is dropped", async () => {
    const machine = { fetch: async () => Response.json({ error: "x".repeat(5000), log: { length: "SYSTEM" } }, { status: 400 }) } as unknown as Parameters<typeof machineStep>[0];
    const r = run();
    const error = await machineStep(machine, r, "The build", "/build").catch((e: Error) => e.message);
    expect(error).toBe(`The build stopped: ${"x".repeat(1000)}….`);
    expect(r.log).toBeUndefined();
  });

  test("schema changes with no migration", async () => {
    builder.upToDate = false;
    await expect(deploy(env(), APP, run(), async () => {})).rejects.toThrow("db generate");
  });
});

// A run's steps, one to an alarm: each starts from a copy of what the last kept, as from storage.
async function alarms(app: Placed, r: Run, from: Progress = { step: 0, tries: 1, carry: {}, patch: {} }, before = Infinity) {
  let progress = structuredClone(from);
  const steps: number[] = [];
  for (;;) {
    if (steps.at(-1) !== progress.step) steps.push(progress.step);
    const more = await runStep(env(), app, r, async () => {}, progress);
    if (!more) return { progress, steps };
    if (more !== true) continue;
    progress = { ...structuredClone(progress), step: progress.step + 1, tries: 1 };
    if (progress.step === before) return { progress, steps };
  }
}

// Starts a step that never finishes, as one cut off at the alarm's 15 minutes, and hands back what
// storage held of its progress when it stopped answering.
async function cutOff(app: Placed, r: Run, from: Progress, on = env()): Promise<Progress> {
  const progress = structuredClone(from);
  let kept = structuredClone(from);
  void runStep(on, app, r, async () => void (kept = structuredClone(progress)), progress);
  await new Promise((done) => setTimeout(done, 10));
  return kept;
}

describe("steps across alarms", () => {
  test("a deploy runs as steps, each from what the last kept, ending as a deploy at once does", async () => {
    const r = run();
    const { progress, steps } = await alarms(APP, r);
    expect(steps).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(progress.patch).toMatchObject({ resources: { neonProject: "proj-1" }, deployed: { commit: COMMIT } });
    expect(binding("secret_text").map((b: { name: string }) => b.name)).toEqual(["BETTER_AUTH_SECRET"]);
    expect(binding("hyperdrive")).toEqual([{ type: "hyperdrive", name: "DB", id: "h-pages" }]);
    expect(migrator.received["/migrate"]).toMatchObject({ uri: DB_URI, forgetKeys: true });
    expect(world.domains).toEqual([expect.objectContaining({ hostname: "pages.acme.dev", service: "pages" })]);
    expect(builder.destroyed).toBe(true);
    // The run shows no secret the steps carried between them.
    expect(JSON.stringify([r, progress])).not.toContain("neondb_owner");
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
    expect(steps).toEqual([2, 3, 4, 5, 6]);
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

  describe("cut off while Neon makes the app's project, before its answer is kept", () => {
    const now = () => new Date();
    const create = (c: { url: URL; method: string }) => c.url.pathname === "/api/v2/projects" && c.method === "POST";
    const cutOffMaking = async () => {
      const answer = world.fetch;
      world.fetch = async (input, init) => {
        const response = await answer(input, init);
        return new URL(String(input)).pathname === "/api/v2/projects" && init?.method === "POST" ? new Promise<Response>(() => {}) : response;
      };
      const kept = await cutOff(APP, run(), { step: 0, tries: 1, carry: {}, patch: {} }, env({ now }));
      world.fetch = answer;
      expect(world.projects.size).toBe(1);
      expect(kept.patch.resources).toEqual({ neonAsked: expect.any(String) });
      return kept;
    };

    test("the next try goes on with that project", async () => {
      const r = run();
      const { progress } = await alarms(APP, r, { ...(await cutOffMaking()), tries: 2 });
      expect(world.calls.filter(create)).toHaveLength(1);
      expect(progress.patch.resources).toEqual({ neonProject: "proj-1", region: "aws-us-east-2" });
      expect(r.url).toBe("https://pages.acme.dev");
    });

    test("the next run does too, once this one ended", async () => {
      const { patch } = await cutOffMaking();
      const after = await deploy(env({ now }), { ...APP, ...patch }, run({ id: "r2" }), async () => {});
      expect(world.calls.filter(create)).toHaveLength(1);
      expect(after.patch.resources).toEqual({ neonProject: "proj-1", region: "aws-us-east-2" });
    });

    test("a project by its name made at another time is still left alone", async () => {
      const { patch } = await cutOffMaking();
      world.projects.get("proj-1")!.created_at = "2026-01-01T00:00:00Z";
      await expect(deploy(env({ now }), { ...APP, ...patch }, run({ id: "r2" }), async () => {})).rejects.toThrow("Neon already has a project named pages (proj-1)");
      expect(world.calls.filter(create)).toHaveLength(1);
    });
  });

  test(`a step cut off ${STEP_TRIES} times stops the run, saying so, and destroys the machine`, async () => {
    const r = run({ commit: COMMIT });
    await expect(runStep(env(), APP, r, async () => {}, { step: 2, tries: STEP_TRIES + 1, carry: {}, patch: {} })).rejects.toThrow(`The build was cut off ${STEP_TRIES} times, by new versions of the instance or at the 15 minutes a step may run; deploy again.`);
    expect(builder.asked).toEqual([]);
    expect(builder.destroyed).toBe(true);
  });

  test("a build whose machine is shut down, as a deploy of the instance does, starts over on a new machine and finishes", async () => {
    builder.shutDownAt = ["/build"];
    const r = run();
    const { steps } = await alarms(APP, r);
    expect(steps).toEqual([0, 1, 2, 1, 2, 3, 4, 5, 6]);
    expect(builder.asked.filter((p) => p === "/source")).toHaveLength(2);
    expect(r.done).toContain("The build: the build machine was shut down (the machine is shutting down), as when Cloudflare replaces it with a new version; starting a new one and building again.");
    expect(r.log).toBeUndefined();
    expect(r.url).toBe("https://pages.acme.dev");
    expect(world.calls.filter((c) => c.url.pathname === "/api/v2/projects" && c.method === "POST")).toHaveLength(1);
  });

  test("a machine gone after the build, its steps answered by Cloudflare, is started again and built again", async () => {
    builder.gone = true;
    builder.shutDownAt = ["/bundle"];
    const r = run();
    const { steps } = await alarms(APP, r);
    expect(steps).toEqual([0, 1, 2, 3, 4, 1, 2, 3, 4, 5, 6]);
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
    expect([...machines.keys()]).toEqual(["r1", "r2", "r1-migrate", "r2-migrate"]);
    for (const id of ["r1", "r2"]) expect(machine(id).asked.filter((p) => p === "/build")).toHaveLength(2);
  });

  test("a machine from the version of the instance before is never used: the run waits, saying so, and goes on with the right one", async () => {
    builder.versions = ["old", "old", "new"];
    const said: string[] = [];
    let clock = Date.parse("2026-11-22T12:00:00Z");
    const later = env({ now: () => new Date(clock), sleep: async (ms) => void (clock += ms) });
    const r = run();
    const { patch } = await deploy(later, APP, r, async (saved) => void said.push(saved.doing?.what ?? ""));
    expect(said).toContain("Waiting for Cloudflare to bring this version's build machine");
    expect(builder.asked.filter((p) => p === "/start")).toHaveLength(3);
    expect(builder.asked.filter((p) => p === "/source")).toHaveLength(1);
    expect(r.url).toBe("https://pages.acme.dev");

    builder.versions = [];
    await expect(deploy(later, { ...APP, ...patch }, run({ id: "r2" }), async () => {})).rejects.toThrow("Cloudflare has not brought this version of the instance its build machine in 30 minutes");
  });

  test("Cloudflare's API failing for a moment, or the instance restarting, while a run waits for its machine does not fail it", async () => {
    const failing = world.fetch;
    world.fetch = async (input, init) => (String(input).includes("/durable_objects/namespaces") ? Response.json({ success: false, errors: [{ message: "busy" }] }, { status: 503 }) : failing(input, init));
    const r = run();
    await deploy(env(), APP, r, async () => {});
    expect(r.url).toBe("https://pages.acme.dev");

    const reset = Object.assign(new Error("reset"), { durableObjectReset: true });
    await expect(runStep(env({ machine: async () => Promise.reject(reset) }), APP, run({ commit: COMMIT }), async () => {}, { step: 1, tries: 1, carry: {}, patch: {} })).rejects.toBe(reset);
    expect(world.calls.filter((c) => c.url.pathname.includes("/statuses/") && JSON.stringify(c).includes("failure"))).toEqual([]);
  });

  test("a deploy whose build a new version of the instance cuts off goes on within seconds, on the same machine, and never waits long", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-27T16:01:49Z") });
    try {
      const storage = new MemoryStorage();
      await storage.put("runs", [run({ state: "queued" })]);
      const alarm = (pulse: Pulse) => advance<Run, Progress>(storage, { pulse, now: () => Date.now(), start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }), step: (r, progress, save) => runStep(env(), APP, r, save, progress) });
      const before = new Pulse();
      await alarm(before);
      await alarm(before);
      builder.hangAt = "/build";
      void alarm(before);
      await vi.advanceTimersByTimeAsync(78_000);
      expect(storage.alarm! - Date.now()).toBeLessThanOrEqual(WATCH_MS);

      // The new version: the step under way and its beats are gone, and so is what memory held.
      const cut = Date.now();
      vi.clearAllTimers();
      vi.setSystemTime(cut);
      builder.hangAt = undefined;
      const after = new Pulse();
      let latest = 0;
      while (storage.alarm !== null) {
        vi.setSystemTime(Math.max(Date.now(), storage.alarm));
        latest = Date.now();
        await alarm(after);
      }
      expect(latest - cut).toBeLessThanOrEqual(WATCH_MS);
      const [done] = await runs<Run>(storage);
      expect(done).toMatchObject({ state: "done", url: "https://pages.acme.dev" });
      expect(builder.asked.filter((p) => p === "/start")).toHaveLength(1);
      expect(builder.asked.filter((p) => p === "/source")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("what carries requests to the machine restarting mid-build asks the same machine again, rather than starting over", async () => {
    const storage = new MemoryStorage();
    await storage.put("runs", [run({ state: "queued" })]);
    const pulse = new Pulse();
    let resets = 2;
    const machine = {
      fetch: async (request: Request) => {
        if (new URL(request.url).pathname === "/build" && resets-- > 0) throw Object.assign(new Error("Durable Object reset because its code was updated."), { durableObjectReset: true });
        return builder.fetch(request);
      },
      destroy: () => builder.destroy(),
    };
    for (storage.alarm = 0; storage.alarm !== null; ) await advance<Run, Progress>(storage, { pulse, now: () => Date.now(), start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }), step: (r, progress, save) => runStep(env({ builder: (id) => (id.endsWith("-migrate") ? migrator : machine) }), APP, r, save, progress) });
    const [done] = await runs<Run>(storage);
    expect(done).toMatchObject({ state: "done", url: "https://pages.acme.dev" });
    expect(builder.asked.filter((p) => p === "/start")).toHaveLength(1);
    expect(builder.asked.filter((p) => p === "/source")).toHaveLength(1);
  });

  test("a run whose instance is updated midway starts over on the new version's machine", async () => {
    builder.versions = ["new", "old", "new"];
    const r = run();
    const { steps } = await alarms(APP, r);
    expect(steps).toEqual([0, 1, 2, 1, 2, 3, 4, 5, 6]);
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
  const preview = (pr = 4) => run({ target: { kind: "preview", pr }, ref: "feature", commit: PR_COMMIT });
  const PROJECT: Placed = { ...APP, resources: { neonProject: "proj-1" } };
  const COPYING: Placed = { ...PROJECT, previewsCopyProd: true };
  const SECRET = { appSecrets: { STRIPE_KEY: "sk_live" } };
  const branches = () => world.projects.get("proj-1")!.branches.map((b) => b.name);
  beforeEach(() => {
    world.projects.set("proj-1", { branches: [{ id: "br-main", name: "main", default: true }] });
    world.files["platform.jsonc"] = JSON.stringify({ ...JSON.parse(PAGES), secrets: ["STRIPE_KEY"] });
  });

  test("a pull request gets its own Worker, address and empty database, none of the app's secrets, and captures email", async () => {
    world.neonBusy = 2;
    const r = preview();
    const { patch } = await deploy(env(SECRET), PROJECT, r, async () => {});
    expect(patch).toMatchObject({ previews: [4], setups: { "pr-4": { commit: PR_COMMIT, mail: { from: "pages.acme.dev" } } } });
    expect(world.domains).toEqual([expect.objectContaining({ hostname: "pr-4.pages.acme.dev", service: "pages--pr-4" })]);
    expect(world.projects.get("proj-1")!.branches).toContainEqual({ id: "br-previews", name: "previews", default: false, init_source: "schema-only" });
    expect(branches()).toEqual(["main", "previews"]);
    expect(world.databases.get("br-previews")).toEqual(["pr_4"]);
    expect(migrator.received["/migrate"]).toMatchObject({ uri: expect.stringMatching(/@ep-3\..*\/pr_4\?/) });
    expect(world.scripts.get("pages--pr-4")!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
    expect(r.done).toContain("Previews of pages do not get its secrets, so this one runs without STRIPE_KEY.");
    expect([...world.buckets]).toEqual(["pages--previews"]);
    const vars = Object.fromEntries(binding("plain_text").map((b: { name: string; text: string }) => [b.name, b.text]));
    expect(binding("service")).toEqual([]);
    expect(vars).toMatchObject({ EMAIL_MODE: "capture", FILES_PREFIX: "pr-4/", DEPLOY_TARGET: "preview" });
    expect(world.mailDomains).toEqual([]);

    // Another shares the branch, in a database of its own.
    await deploy(env(SECRET), PROJECT, preview(5), async () => {});
    expect(branches()).toEqual(["main", "previews"]);
    expect(world.hyperdrives.map((h) => h.origin.database)).toEqual(["pr_4", "pr_5"]);
    // They log in as one owner, so the password changed for one is given to both; prod's stays as it was.
    expect(world.hyperdrives.map((h) => h.origin.password)).toEqual(Array(2).fill(world.password("br-previews")));
    const { uri } = migrator.received["/migrate"] as { uri: string };
    expect(new URL(uri).password).not.toBe(new URL(DB_URI).password);
    expect(world.logsIn(uri)).toBe(false);
    expect(world.logsIn(DB_URI)).toBe(true);

    const done = await cleanup(env(), { ...PROJECT, previews: [4, 5] }, run({ kind: "cleanup", target: { kind: "preview", pr: 4 } }), async () => {});
    expect(done.patch).toEqual({ previews: [5] });
    expect(world.scripts.has("pages--pr-4")).toBe(false);
    expect(world.hyperdrives.map((h) => h.name)).toEqual(["pages--pr-5"]);
    expect(world.databases.get("br-previews")).toEqual(["pr_5"]);
  });

  test("with previews copying prod, one gets a copy of the prod database and the app's secrets", async () => {
    await deploy(env(SECRET), COPYING, preview(), async () => {});
    // Its branch came with prod's password, which its machine never sees.
    const { uri, forgetKeys } = migrator.received["/migrate"] as { uri: string; forgetKeys: boolean };
    expect(forgetKeys).toBe(true);
    expect(new URL(uri).host).toBe(new URL(BRANCH_URI).host);
    expect(new URL(uri).password).not.toBe(new URL(DB_URI).password);
    expect(world.logsIn(uri)).toBe(false);
    expect(world.logsIn(DB_URI)).toBe(true);
    expect(binding("secret_text")).toContainEqual({ type: "secret_text", name: "STRIPE_KEY", text: "sk_live" });
    expect(branches()).toEqual(["main", "pr-4"]);
    await cleanup(env(), { ...COPYING, previews: [4] }, run({ kind: "cleanup", target: { kind: "preview", pr: 4 } }), async () => {});
    expect(world.hyperdrives).toEqual([]);
    expect(branches()).toEqual(["main"]);
  });

  test("turning the switch either way replaces the preview's database, and takes or gives the app's secrets, on its next deploy", async () => {
    await deploy(env(SECRET), COPYING, preview(), async () => {});
    const emptied = preview();
    await deploy(env(SECRET), PROJECT, emptied, async () => {});
    expect(branches()).toEqual(["main", "previews"]);
    expect(world.databases.get("br-previews")).toEqual(["pr_4"]);
    expect(world.hyperdrives.map((h) => h.origin.database)).toEqual(["pr_4"]);
    expect(world.scripts.get("pages--pr-4")!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
    expect(emptied.done).toEqual(expect.arrayContaining(["Removed the app's secrets STRIPE_KEY from the preview.", "Deleted the preview's copy of the prod database, pr-4."]));
    await deploy(env(SECRET), COPYING, preview(), async () => {});
    expect(branches()).toEqual(["main", "previews", "pr-4"]);
    expect(world.databases.get("br-previews")).toEqual([]);
    expect(world.scripts.get("pages--pr-4")!.secrets).toContain("STRIPE_KEY");
  });
});

test("every stretch of a deploy, and of cleaning a preview up, says what it is doing, in order", async () => {
  const said = async (work: (save: (r: Run) => Promise<void>) => Promise<unknown>) => {
    const doing: string[] = [];
    await work(async (r) => void (r.doing && doing.at(-1) !== r.doing.what && doing.push(r.doing.what)));
    return doing;
  };
  const from = ["Reading celsoft-com/pages from GitHub", "Checking that pages.acme.dev is free for this app", "Preparing its email", "Preparing the database"];
  const rest = ["Connecting the Worker pages to its database", "Preparing the file bucket pages--files", "Starting the build machine", "Building the app", "Starting a machine to migrate the database on", "Migrating the database", "Changing the database's password", "Bundling the Worker"];
  const first = await said((save) => deploy(env(), APP, run(), save));
  expect(first.slice(0, 13)).toEqual([...from, "Making the app's own Neon project", ...rest]);
  const app = { ...APP, resources: { neonProject: "proj-1" } };
  expect((await said((save) => deploy(env(), app, run(), save))).slice(0, 13)).toEqual([...from, "Backing up the prod database", ...rest]);
  const target = { kind: "preview" as const, pr: 4 };
  const preview = run({ target, ref: "feature", commit: PR_COMMIT });
  expect(await said((save) => deploy(env(), app, { ...preview }, save))).toEqual(expect.arrayContaining(["Making the branch previews keep their empty databases on", "Making the preview's empty database pr_4"]));
  expect(await said((save) => deploy(env(), { ...app, previewsCopyProd: true }, { ...preview }, save))).toEqual(expect.arrayContaining(["Copying the prod database to the preview's branch pr-4", "Deleting the preview's empty database pr_4"]));
  expect(await said((save) => cleanup(env(), { ...app, previews: [4] }, run({ kind: "cleanup", target }), save))).toEqual(["Deleting the Worker pages--pr-4", "Deleting the preview's copy of the prod database, pr-4", "Deleting its sending keys"]);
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
    expect(done).toContain("The file bucket pages--files still holds files; they now expire within a day, and the instance deletes the empty bucket itself by 2026-11-24. Apps lists it until then.");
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
    expect(world.keys).toEqual([]);
    expect(sender).toEqual({ app: "pages", domain: "pages.acme.dev" });
    expect(patch.sending).toBe("pages.acme.dev");
    expect(world.scripts.get("pages")!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
    expect(binding("service")).toEqual([{ type: "service", name: "EMAIL", service: "platform", entrypoint: "Mailer", props: { from: "noreply@pages.acme.dev" } }]);
    expect("moved" in patch && patch.moved === undefined).toBe(true);
  });
});

describe("sending email", () => {
  const BLOG: Placed = { ...APP, name: "blog", address: "blog.acme.dev" };
  const vars = () => Object.fromEntries(binding("plain_text").map((b: { name: string; text: string }) => [b.name, b.text]));
  // The default sender, deployed and sending from its own address.
  const pagesSends = async () => {
    const { patch } = await deploy(env(), APP, run(), async () => {});
    stored = [{ ...APP, resources: patch.resources!, deployed: { ref: "main", commit: COMMIT, at: "" }, sending: "pages.acme.dev" }];
    world.upload = undefined;
  };
  const untouched = () => {
    expect(world.projects.size).toBe(0);
    expect(world.hyperdrives).toEqual([]);
    expect(world.buckets.size).toBe(0);
    expect(world.upload).toBeUndefined();
  };

  test("a Worker an earlier instance gave a key loses its secret and its Resend key once it sends through the Mailer", async () => {
    world.scripts.set("pages", { secrets: ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"] });
    world.keys.push({ id: "kp", name: "platform pages.acme.dev from pages.acme.dev" }, { id: "kb", name: "platform blog.acme.dev from pages.acme.dev" });
    const r = run();
    await deploy(env(), APP, r, async () => {});
    expect(world.scripts.get("pages")!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
    // Another app's stays until that app deploys.
    expect(world.keys.map((k) => k.id)).toEqual(["kb"]);
    expect(r.done).toContain("Deleted pages's own Resend key; it sends email through the instance now.");
  });

  // As an instance before the Mailer left an app: its Worker sends from `from` with a key named after `hostname`.
  const keyed = (worker: string, hostname: string, from: string, id = `k-${worker}`) => {
    world.scripts.set(worker, { secrets: ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"], bindings: [{ type: "plain_text", name: "EMAIL_FROM", text: `pages <noreply@${from}>` }] });
    world.keys.push({ id, name: `platform ${hostname} from ${from}` });
    if (!world.mailDomains.some((d) => d.name === from)) world.mailDomains.push({ id: `md-${from}`, name: from, status: "verified", records: [] });
  };

  test("an app on a framework older than the Mailer goes on sending with the key it has", async () => {
    keyed("pages", "pages.acme.dev", "pages.acme.dev");
    builder.framework = "0.61.0";
    const r = run();
    const { patch } = await deploy(env(), APP, r, async () => {});
    expect(vars()).toMatchObject({ EMAIL_MODE: "send", EMAIL_FROM: "noreply@pages.acme.dev" });
    expect(binding("service")).toEqual([]);
    expect(world.scripts.get("pages")!.secrets).toEqual(["BETTER_AUTH_SECRET", "EMAIL_API_KEY"]);
    expect(world.keys.map((k) => k.id)).toEqual(["k-pages"]);
    expect(patch.setups!.prod!.mail).toEqual({ from: "pages.acme.dev", to: [], sends: true, key: "k-pages" });
    expect(r.done.join()).toContain("It still sends email with a Resend key of its own, as @celsoft/platform 0.61.0 does.");
  });

  test("an app on a framework older than the Mailer with no key, or one Resend no longer has, is stopped before anything of it changes", async () => {
    builder.framework = "0.61.0";
    const take = `Take @celsoft/platform ${MAILER_FRAMEWORK} or later in the app's repo (\`npm install @celsoft/platform@^${MAILER_FRAMEWORK}\`)`;
    const made: Partial<Placed> = {};
    await expect(deploy(env(), APP, run(), async () => {}, made)).rejects.toThrow(take);
    expect(world.scripts.size).toBe(0);
    keyed("pages", "pages.acme.dev", "pages.acme.dev");
    world.keys = [];
    await expect(deploy(env(), { ...APP, ...made }, run(), async () => {})).rejects.toThrow(take);
    expect(world.upload).toBeUndefined();
    expect(builder.asked).not.toContain("/migrate");
    expect(world.scripts.get("pages")!.secrets).toEqual(["BETTER_AUTH_SECRET", "EMAIL_API_KEY"]);
  });

  test("a move to another address keeps the key and domain an older framework sends with, and the Mailer's framework ends both", async () => {
    keyed("pages", "pages.acme.dev", "pages.acme.dev");
    owned.add("maildomain:pages.acme.dev");
    builder.framework = "0.61.0";
    const moved = { ...APP, address: "mail.acme.dev", sending: "pages.acme.dev", moved: [{ address: "pages.acme.dev", zone: APP.zone }] };
    const { patch } = await deploy(env(), moved, run(), async () => {});
    expect(vars()).toMatchObject({ APP_URL: "https://mail.acme.dev", EMAIL_FROM: "pages <noreply@pages.acme.dev>" });
    expect(world.keys.map((k) => k.id)).toEqual(["k-pages"]);
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev", "mail.acme.dev"]);

    // Its next deploys find the key too, though it is named after the address the app left.
    const after = { ...moved, ...patch, moved: undefined } as Placed;
    const again = await deploy(env(), after, run(), async () => {});
    expect(again.patch.setups!.prod!.mail).toMatchObject({ from: "pages.acme.dev", key: "k-pages" });

    builder.framework = MAILER_FRAMEWORK;
    await deploy(env(), { ...after, ...again.patch }, run(), async () => {});
    expect(vars().EMAIL_FROM).toBe("noreply@mail.acme.dev");
    expect(world.scripts.get("pages")!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
    expect(world.keys).toEqual([]);
    expect(world.mailDomains.map((d) => d.name)).toEqual(["mail.acme.dev"]);
  });

  test("a preview on a framework older than the Mailer goes on with the key it has, and a new one emails nobody and says so", async () => {
    world.files["platform.jsonc"] = JSON.stringify({ ...JSON.parse(PAGES), previews: { sendEmailTo: ["*@acme.dev"] } });
    await pagesSends();
    builder.framework = "0.61.0";
    const pages = { ...stored[0]!, previews: [2] };
    keyed("pages--pr-2", "pr-2.pages.acme.dev", "pages.acme.dev", "k2");
    const preview = (pr: number) => run({ target: { kind: "preview", pr }, ref: "feature", commit: PR_COMMIT });
    await deploy(env(), pages, preview(2), async () => {});
    expect(vars()).toMatchObject({ EMAIL_MODE: "capture", EMAIL_SEND_TO: "*@acme.dev" });
    expect(world.scripts.get("pages--pr-2")!.secrets).toContain("EMAIL_API_KEY");
    expect(world.keys.map((k) => k.id)).toEqual(["k2"]);

    const r = preview(3);
    await deploy(env(), pages, r, async () => {});
    expect(vars().EMAIL_MODE).toBe("capture");
    expect(vars()).not.toHaveProperty("EMAIL_SEND_TO");
    expect(r.warnings.join()).toContain("This preview emails nobody");
  });

  test("an app without email deploys on any framework", async () => {
    world.files["platform.jsonc"] = JSON.stringify({ ...JSON.parse(PAGES), email: false, auth: false, mcp: false, access: false });
    builder.framework = "0.50.0";
    await deploy(env(), APP, run(), async () => {});
    expect(binding("service")).toEqual([]);
  });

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
    expect(binding("service")).toEqual([{ type: "service", name: "EMAIL", service: "platform", entrypoint: "Mailer", props: { from: "blog <noreply@pages.acme.dev>" } }]);
    expect(patch.sending).toBe("pages.acme.dev");
    expect(sender).toEqual({ app: "pages", domain: "pages.acme.dev" });
    expect(r.done.join("\n")).toContain("Email sends from noreply@pages.acme.dev as blog, through pages's sending domain.");
  });

  test("a second app's previews send to their list from the same domain", async () => {
    await pagesSends();
    world.files["platform.jsonc"] = JSON.stringify({ ...JSON.parse(PAGES), previews: { sendEmailTo: ["*@acme.dev"] } });
    await deploy(env(), { ...BLOG, sending: "pages.acme.dev" }, run({ app: "blog", target: { kind: "preview", pr: 2 }, ref: "feature", commit: PR_COMMIT }), async () => {});
    expect(vars()).toMatchObject({ EMAIL_MODE: "capture", EMAIL_FROM: "blog <noreply@pages.acme.dev>", EMAIL_SEND_TO: "*@acme.dev" });
    expect(binding("service")).toEqual([{ type: "service", name: "EMAIL", service: "platform", entrypoint: "Mailer", props: { from: "blog <noreply@pages.acme.dev>", sendTo: ["*@acme.dev"] } }]);
  });

  test("a preview emails only the default branch's list, whatever its pull request lists", async () => {
    await pagesSends();
    const listing = (to: string) => ({ "platform.jsonc": JSON.stringify({ ...JSON.parse(PAGES), previews: { sendEmailTo: [to] } }) });
    world.files = listing("*@acme.dev");
    world.filesAt[PR_COMMIT] = listing("*@anything.example");
    const r = run({ app: "blog", target: { kind: "preview", pr: 2 }, ref: "feature", commit: PR_COMMIT });
    await deploy(env(), { ...BLOG, sending: "pages.acme.dev" }, r, async () => {});
    expect(vars().EMAIL_SEND_TO).toBe("*@acme.dev");
    // What the Mailer goes by, which nothing in the pull request reaches.
    expect(binding("service")[0].props).toEqual({ from: "blog <noreply@pages.acme.dev>", sendTo: ["*@acme.dev"] });
    expect(r.warnings).toContain("This pull request changes previews.sendEmailTo; previews email only main's list (*@acme.dev) until it merges.");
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
    const moved = { ...stored[0]!, address: "mail.acme.dev", sending: "pages.acme.dev", moved: [{ address: "pages.acme.dev", zone: APP.zone }] };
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
    expect(binding("service")).toEqual([{ type: "service", name: "EMAIL", service: "platform", entrypoint: "Mailer", props: { from: "noreply@sean.acme.dev" } }]);
    expect(patch.sending).toBe("sean.acme.dev");
    // It counts as the app's own domain: the first to send, it is the default sender, sharing sean.acme.dev.
    expect(sender).toEqual({ app: "sean", domain: "sean.acme.dev" });
    expect(owned.has("maildomain:sean.acme.dev")).toBe(false);
    expect(r.done.join("\n")).toContain("Email sends from noreply@sean.acme.dev, a sending domain Resend already holds.");

    // Moving to that address changes nothing about email, and never deletes the domain.
    world.scripts.set("sean", { secrets: ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"] });
    world.upload = undefined;
    const moved = { ...SEAN, resources: patch.resources!, address: "sean.acme.dev", sending: "sean.acme.dev", moved: [{ address: "new-sean.acme.dev", zone: APP.zone }] };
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
