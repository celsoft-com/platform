import { beforeEach, describe, expect, test } from "vitest";
import { LOOKS, look, factsOf, MAIL_LOOKS } from "./app-setup.ts";
import type { App, Placed, Sender } from "./apps.ts";
import { Cloudflare } from "./cloudflare.ts";
import { deploy, runStep, type DeployEnv, type Progress, type Run } from "./deploy.ts";
import { COMMIT, FakeBuilder, World } from "./fake-world.ts";
import type { GitHubApp } from "./github.ts";
import { MemoryApps } from "./memory-apps.ts";
import { Neon } from "./neon.ts";
import { Resend } from "./resend.ts";

let world: World;
let builder: FakeBuilder;
let kept: MemoryApps;
let sender: Sender | undefined;
let letIn: Set<string>;
let app: Placed;
let gh: GitHubApp;

const env = (over: Partial<DeployEnv> = {}): DeployEnv => ({
  account: "acct",
  host: "platform.acme.workers.dev",
  cf: new Cloudflare("wide", (input, init) => world.fetch(input, init), true),
  neon: new Neon("neon", (input, init) => world.fetch(input, init)),
  resend: new Resend("resend", (input, init) => world.fetch(input, init)),
  builder: () => builder,
  machine: async () => "new",
  appSecrets: {},
  owned: { has: (r) => kept.owns(r), set: (r, own) => kept.own(r, own) },
  emptying: kept,
  apps: () => kept.list(),
  sender: { get: async () => sender, set: async (s) => void (sender = s) },
  access: { missing: async (emails) => emails.filter((e) => !letIn.has(e)), sync: async () => void (await kept.list()).flatMap((a) => a.admins).forEach((e) => letIn.add(e)) },
  fetcher: (input, init) => world.fetch(input, init),
  now: () => new Date("2026-12-27T12:00:00Z"),
  sleep: async () => {},
  ...over,
});

const newRun = (over: Partial<Run> = {}): Run => ({ id: "r1", app: "pages", kind: "deploy", target: { kind: "prod" }, ref: "main", by: "ann@example.com", state: "running", done: [], warnings: [], queuedAt: "", ...over });

async function save(patch: Partial<App>) {
  app = { ...app, ...patch };
  await kept.put(app);
}

// A run to its end, a step at a time, keeping what it made as the app's own runs do.
async function drive(run: Run, over: Partial<DeployEnv> = {}): Promise<Run> {
  const progress: Progress = { step: 0, tries: 1, carry: {}, patch: {} };
  try {
    for (;;) {
      const more = await runStep(env(over), app, run, async () => {}, progress);
      if (!more) break;
      if (more === true) progress.step++;
    }
    run.state = "done";
  } catch (error) {
    Object.assign(run, { state: "failed", error: (error as Error).message });
  }
  await save(progress.patch);
  return run;
}

const check = (over: Partial<Run> = {}) => drive(newRun({ id: "r2", kind: "check", ...over }));
const writes = () => world.calls.filter((c) => c.method !== "GET" && c.url.host !== "api.github.com");

beforeEach(async () => {
  world = new World();
  builder = new FakeBuilder();
  builder.uploads = true;
  kept = new MemoryApps();
  sender = undefined;
  letIn = new Set();
  app = {
    name: "pages",
    source: "pages",
    repo: { owner: "celsoft-com", ownerId: 1, name: "pages", id: 7, private: false, defaultBranch: "main" },
    dir: "",
    address: "pages.acme.dev",
    zone: { id: "z1", name: "acme.dev" },
    admins: ["bob@example.com"],
    build: {},
    resources: {},
    previews: [],
    addedBy: "ann@example.com",
    addedAt: "",
  };
  await kept.put(app);
  letIn.add("bob@example.com");
  expect(await drive(newRun())).toMatchObject({ state: "done" });
  world.calls = [];
});

const RULE = { deleteObjectsTransition: { condition: { type: "Age", maxAge: 86_400 } } };

// Each thing an app's setup holds: how it goes missing, what the run says once it is back, and the call
// that puts it back, refused in turn.
const EACH: { what: string; lose: () => void; says: string; back: () => unknown; call: string; deploys?: true }[] = [
  { what: "the uploads bucket", lose: () => void world.buckets.delete("pages--uploads"), says: "Put back the file bucket pages--uploads, which was missing; its files expire after a day.", back: () => expect([world.buckets.has("pages--uploads"), world.lifecycles.get("pages--uploads")]).toEqual([true, [expect.objectContaining(RULE)]]), call: "POST /r2/buckets" },
  { what: "the files bucket", lose: () => void world.buckets.delete("pages--files"), says: "Put back the file bucket pages--files, which was missing. It is empty: files it held went with it.", back: () => expect(world.buckets.has("pages--files")).toBe(true), call: "POST /r2/buckets" },
  { what: "the expiry rule", lose: () => void world.lifecycles.set("pages--uploads", []), says: "Put back the rule that expires the files in pages--uploads after a day, which was missing.", back: () => expect(world.lifecycles.get("pages--uploads")).toEqual([expect.objectContaining(RULE)]), call: "PUT /lifecycle" },
  { what: "a binding", lose: () => void (world.scripts.get("pages")!.bindings = world.scripts.get("pages")!.bindings!.filter((b) => b.name !== "UPLOADS")), says: "pages needs a new deploy: the Worker pages has no binding UPLOADS. This goes on with it.", back: () => expect(world.scripts.get("pages")!.bindings).toContainEqual({ type: "r2_bucket", name: "UPLOADS", bucket_name: "pages--uploads" }), call: "PUT /workers/scripts/pages", deploys: true },
  { what: "the first owner's address", lose: () => void (world.scripts.get("pages")!.bindings = world.scripts.get("pages")!.bindings!.filter((b) => b.name !== "AUTH_OWNER")), says: "pages needs a new deploy: the Worker pages has no binding AUTH_OWNER. This goes on with it.", back: () => expect(world.scripts.get("pages")!.bindings).toContainEqual({ type: "plain_text", name: "AUTH_OWNER", text: "ann@example.com" }), call: "PUT /workers/scripts/pages", deploys: true },
  { what: "a generated secret", lose: () => void (world.scripts.get("pages")!.secrets = ["EMAIL_API_KEY"]), says: "pages needs a new deploy: the Worker pages has no secret BETTER_AUTH_SECRET. This goes on with it.", back: () => expect(world.scripts.get("pages")!.secrets).toContain("BETTER_AUTH_SECRET"), call: "PUT /workers/scripts/pages", deploys: true },
  { what: "the Worker", lose: () => void world.scripts.delete("pages"), says: "pages needs a new deploy: the Worker pages is missing. This goes on with it.", back: () => expect(world.scripts.has("pages")).toBe(true), call: "PUT /workers/scripts/pages", deploys: true },
  { what: "the Hyperdrive connection", lose: () => void (world.hyperdrives = []), says: "Made the Hyperdrive connection pages.", back: () => expect(world.hyperdrives.map((h) => h.name)).toEqual(["pages"]), call: "POST /hyperdrive/configs", deploys: true },
  { what: "the connection's database", lose: () => void (world.hyperdrives[0]!.origin.host = "old.neon.tech"), says: "Pointed the Hyperdrive connection pages at the app's database again.", back: () => expect(world.hyperdrives[0]!.origin.host).toBe("ep-1.us-east-2.aws.neon.tech"), call: "PUT /hyperdrive/configs/h-pages" },
  { what: "the address", lose: () => void (world.domains = []), says: "Put back the address pages.acme.dev and its DNS record, which were missing.", back: () => expect(world.domains).toEqual([expect.objectContaining({ hostname: "pages.acme.dev", service: "pages" })]), call: "PUT /workers/domains" },
  { what: "workers.dev being off", lose: () => void (world.scripts.get("pages")!.workersDev = true), says: "Took pages off its workers.dev address; only pages.acme.dev serves it.", back: () => expect(world.scripts.get("pages")!.workersDev).toBe(false), call: "POST /workers/scripts/pages/subdomain" },
  { what: "its versions' preview addresses being off", lose: () => void (world.scripts.get("pages")!.previewsDev = true), says: "Took pages off its versions' workers.dev addresses; only pages.acme.dev serves it.", back: () => expect(world.scripts.get("pages")!.previewsDev).toBe(false), call: "POST /workers/scripts/pages/subdomain" },
  { what: "a DNS record", lose: () => void (world.records = world.records.filter((r) => r.type !== "MX")), says: "Put back the DNS record send.pages.acme.dev (MX), which was missing.", back: () => expect(world.records.map((r) => r.name).sort()).toEqual(["resend._domainkey.pages.acme.dev", "send.pages.acme.dev"]), call: "POST /dns_records" },
  { what: "the sending domain", lose: () => void (world.mailDomains = []), says: "Made the sending domain pages.acme.dev and its DNS records again in Resend, which no longer held it.", back: () => expect([world.mailDomains.map((d) => d.name), world.keys]).toEqual([["pages.acme.dev"], [{ id: app.setups!.prod!.mail!.key, name: "platform pages.acme.dev from pages.acme.dev" }]]), call: "POST /domains" },
  { what: "the sending key", lose: () => void (world.keys = []), says: "Made pages a new key for sending email from pages.acme.dev (platform pages.acme.dev from pages.acme.dev), since its own was missing.", back: () => expect(world.keys.map((k) => k.id)).toEqual([app.setups!.prod!.mail!.key]), call: "POST /api-keys" },
  { what: "the key on the Worker", lose: () => void (world.scripts.get("pages")!.secrets = ["BETTER_AUTH_SECRET"]), says: "Made pages a new key for sending email from pages.acme.dev (platform pages.acme.dev from pages.acme.dev), since its own was missing.", back: () => expect(world.scripts.get("pages")!.secrets).toContain("EMAIL_API_KEY"), call: "PUT /workers/scripts/pages/secrets" },
  { what: "an admin in Access", lose: () => void letIn.clear(), says: "Cloudflare Access lets in bob@example.com again.", back: () => expect([...letIn]).toEqual(["bob@example.com"]), call: "" },
];

describe("an app's setup", () => {
  test("with nothing missing, a check changes nothing", async () => {
    const run = await check();
    expect(run).toMatchObject({ state: "done", kind: "check", done: ["Everything the app needs is in place; nothing had to change."] });
    expect(writes()).toEqual([]);
    expect(app.checks!.prod).toEqual({ at: "2026-12-27T12:00:00.000Z", problems: [] });
  });

  for (const { what, lose, says, back, deploys } of EACH) {
    test(`${what}, once missing, is put back, and said so`, async () => {
      lose();
      const problems = await look(env(), app, { kind: "prod" }, factsOf(app, { kind: "prod" })!);
      expect(problems.length, "reading it back finds it").toBeGreaterThan(0);
      const run = await check();
      expect(run.error).toBeUndefined();
      expect(run.done).toContain(says);
      expect(run.kind).toBe(deploys ? "deploy" : "check");
      back();
      world.calls = [];
      expect((await check()).done).toEqual(["Everything the app needs is in place; nothing had to change."]);
      expect(writes()).toEqual([]);
    });
  }

  for (const { what, lose, call } of EACH.filter((e) => e.call)) {
    test(`${what}, when it can't be put back, fails the run with the provider's own words`, async () => {
      lose();
      world.refuse.set(call, { status: 400, message: "you have reached your quota of these" });
      const run = await check();
      expect(run.state).toBe("failed");
      expect(run.error).toContain("you have reached your quota of these");
      // Whatever was half done is finished once the provider allows it.
      world.refuse.clear();
      expect((await check()).state).toBe("done");
    });
  }

  test("several things missing are all put back in one run, and what one can't be does not hold up the rest", async () => {
    world.buckets.clear();
    world.domains = [];
    world.refuse.set("PUT /workers/domains", { status: 403, message: "Authentication error" });
    const run = await check();
    expect([...world.buckets].sort()).toEqual(["pages--files", "pages--uploads"]);
    expect(run.error).toContain("Pages.acme.dev does not reach the Worker pages: its address and DNS record are missing, and could not be put back. The token is missing the Workers Routes Edit permission (Cloudflare said: 10000 Authentication error). Add it to the instance's token in Cloudflare");
  });

  test("a provider failing for a moment, or slow to show what was made, does not fail the run", async () => {
    world.buckets.delete("pages--uploads");
    const real = world.fetch;
    let asked = 0;
    world.fetch = async (input, init) => (String(input).endsWith("/r2/buckets/pages--uploads") && (init?.method ?? "GET") === "GET" && ++asked < 4 && asked !== 1 ? Response.json({ success: false, errors: [{ message: "busy" }] }, { status: 503 }) : real(input, init));
    expect((await check()).state).toBe("done");
    expect(world.buckets.has("pages--uploads")).toBe(true);
  });

  test("a database that is gone is reported and never replaced, by a check or by a deploy", async () => {
    world.projects.clear();
    for (const kind of ["check", "deploy"] as const) {
      const run = await check({ kind });
      expect(run.state).toBe("failed");
      expect(run.error).toContain("Neon project proj-1, which holds its database, is gone");
      expect(run.error).toContain("restore the project in the Neon console");
    }
    expect(world.projects.size).toBe(0);
  });

  test("a bucket, connection or address by its name that is not the instance's is reported and left alone", async () => {
    kept.owned.delete("bucket:pages--uploads");
    kept.owned.delete("hyperdrive:pages");
    world.domains = [{ id: "x", hostname: "pages.acme.dev", service: "other", zone_id: "z1" }];
    const run = await check();
    expect(run.error).toContain("file bucket named pages--uploads that this instance did not make");
    expect(run.error).toContain("Hyperdrive connection named pages that this instance did not make");
    expect(run.error).toContain("Pages.acme.dev serves the Worker other, not pages.");
    expect(writes()).toEqual([]);
  });

  test("an app deployed before the instance kept what a deploy learned, or learned to ask for more, is deployed again at the commit it runs", async () => {
    const { uploads: _uploads, ...older } = app.setups!.prod!;
    for (const setups of [undefined, { prod: older as never }]) {
      await save({ setups });
      world.buckets.delete("pages--uploads");
      const run = await check({ commit: COMMIT });
      expect(run).toMatchObject({ state: "done", kind: "deploy", commit: COMMIT });
      expect(run.done[0]).toContain("pages needs a new deploy: it was deployed before this version of the instance");
      expect(world.buckets.has("pages--uploads")).toBe(true);
    }
  });

  test("another app's sending domain is put back by whichever app is looked at first", async () => {
    const pages = app;
    app = { ...app, name: "blog", address: "blog.acme.dev", resources: {}, setups: undefined, checks: undefined } as unknown as Placed;
    expect((await drive(newRun({ app: "blog" }))).state).toBe("done");
    world.mailDomains = [];
    world.records = [];
    const run = await check({ app: "blog" });
    expect(run).toMatchObject({ state: "done", kind: "check" });
    expect(world.mailDomains.map((d) => d.name)).toEqual(["pages.acme.dev"]);
    expect(world.records).toHaveLength(2);
    app = pages;
    expect((await check()).done.at(-1)).toBe("Everything the app needs is in place now.");
  });

  const preview = { kind: "preview", pr: 4 } as const;
  const previewed = async () => expect((await drive(newRun({ target: preview, ref: "feature", commit: "b".repeat(40) }))).state).toBe("done");

  test("a preview cleaned up while its check waited its turn is not made again", async () => {
    await previewed();
    await drive(newRun({ kind: "cleanup", target: preview }));
    world.calls = [];
    expect(await check({ target: preview })).toMatchObject({ state: "done", kind: "check", done: ["pages's preview 4 was removed, so there is nothing to check."] });
    expect(writes()).toEqual([]);
  });

  test("a preview that emails from a domain prod has left is deployed again, and that domain never made again", async () => {
    world.files["platform.jsonc"] = world.files["platform.jsonc"]!.replace(/\}\s*$/, ', "previews": { "sendEmailTo": ["ann@example.com"] } }');
    await previewed();
    expect(app.setups!["pr-4"]!.mail).toMatchObject({ key: expect.any(String) });
    world.mailDomains = [{ id: "md-new", name: "mail.acme.dev", status: "verified", records: [] }];
    await save({ sending: "mail.acme.dev" });
    const run = await check({ target: preview });
    expect(run).toMatchObject({ state: "done", kind: "deploy" });
    expect(world.mailDomains.map((d) => d.name)).toEqual(["mail.acme.dev"]);
    expect(app.setups!["pr-4"]!.mail!.from).toBe("mail.acme.dev");
  });

  test("a check that goes on as a deploy deploys what the app holds then, not when it was queued", async () => {
    const newer = "d".repeat(40);
    await save({ setups: { prod: { ...app.setups!.prod!, commit: newer, at: "2026-12-28T00:00:00.000Z" } } });
    expect(await check({ commit: COMMIT })).toMatchObject({ kind: "deploy", commit: newer });
  });

  test("an address the super admin chose to take over is taken by the check's deploy, not left to a person", async () => {
    world.domains = [{ id: "x", hostname: "pages.acme.dev", service: "old-site", zone_id: "z1" }];
    await save({ takeOver: "old-site" });
    expect(await check()).toMatchObject({ state: "done", kind: "deploy" });
    expect(world.domains.map((d) => d.service)).toEqual(["pages"]);
  });

  test("a sending key whose token was lost with a failed deploy is made again, and the one in use kept until then", async () => {
    const used = app.setups!.prod!.mail!.key;
    // As the version before left it: nothing says which key the Worker holds.
    await save({ setups: undefined });
    builder.failAt = "/build";
    expect((await drive(newRun({ id: "r3" }))).state).toBe("failed");
    expect(world.keys.map((k) => k.id)).toContain(used);
    builder.failAt = undefined;
    expect((await drive(newRun({ id: "r4" }))).state).toBe("done");
    const [key, ...others] = world.keys;
    expect(others).toEqual([]);
    expect(key!.id).toBe(app.setups!.prod!.mail!.key);
    expect(world.calls.filter((c) => c.url.pathname === "/api-keys" && c.method === "POST")).toHaveLength(2);
    // Known to be held, it is not made again.
    await drive(newRun({ id: "r5" }));
    expect(world.keys.map((k) => k.id)).toEqual([key!.id]);
  });

  test("a preview's setup is checked and put back as prod's is", async () => {
    const target = { kind: "preview", pr: 4 } as const;
    expect((await drive(newRun({ target, ref: "feature", commit: "b".repeat(40) }))).state).toBe("done");
    world.buckets.delete("pages--pr-uploads");
    world.domains = world.domains.filter((d) => d.service === "pages");
    const run = await check({ target });
    expect(run).toMatchObject({ state: "done", kind: "check" });
    expect(run.done).toHaveLength(3);
    expect(world.domains.map((d) => d.hostname).sort()).toEqual(["pages.acme.dev", "pr-4.pages.acme.dev"]);
  });

  test("a preview still holding prod's data and secrets once its app's previews start empty is deployed again without them", async () => {
    const target = { kind: "preview", pr: 4 } as const;
    const secrets = { appSecrets: { STRIPE_KEY: "sk_live" } };
    await save({ previewsCopyProd: true });
    expect((await drive(newRun({ target, ref: "feature", commit: "b".repeat(40) }), secrets)).state).toBe("done");
    expect(await drive(newRun({ kind: "check", target }), secrets)).toMatchObject({ state: "done", kind: "check" });
    delete app.previewsCopyProd;
    const run = await drive(newRun({ kind: "check", target }), secrets);
    expect(run).toMatchObject({ state: "done", kind: "deploy" });
    expect(run.done[0]).toContain("the preview still has pr-4, its copy of the prod database");
    expect(run.done[0]).toContain("holds the app's secrets STRIPE_KEY");
    expect(world.scripts.get("pages--pr-4")!.secrets).toEqual(["BETTER_AUTH_SECRET"]);
    expect(await drive(newRun({ kind: "check", target }), secrets)).toMatchObject({ state: "done", kind: "check" });
  });
});

describe("the end of a deploy", () => {
  // The app's repo has the instance's GitHub App on it, so each commit shows how its deploy went.
  beforeEach(async () => {
    const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer);
    gh = { id: 1, slug: "platform-acme", owner: "acme", pem: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`, webhook_secret: "", client_id: "", client_secret: "" };
    app = { ...app, repo: { ...app.repo, owner: "acme" } };
  });
  const first = async (over: Partial<DeployEnv> = {}) => {
    const run = newRun({ id: "r3" });
    return { run, failed: await deploy(env({ github: gh, ...over }), app, run, async () => {}).then(() => undefined, (e: Error) => e.message) };
  };
  const statuses = () => world.calls.filter((c) => c.url.pathname.includes("/statuses/")).map((c) => (c.body as { state: string }).state);

  test("says done only once everything was read back", async () => {
    const { run } = await first();
    expect(run.done.at(-1)).toBe("Everything the app needs is in place.");
    expect(statuses()).toEqual(["pending", "success"]);
  });

  test("a deploy the instance was updated under, prepared by the version before, starts over and keeps the app's email", async () => {
    for (const step of [2, 5]) {
      const run = newRun({ id: "r3", commit: COMMIT });
      const progress: Progress = { step, tries: 1, carry: { features: { email: {} } } as never, patch: {} };
      for (let more: unknown = true; more; ) if ((more = await runStep(env(), app, run, async () => {}, progress)) === true) progress.step++;
      expect(run.done[0]).toBe("The instance was updated while this ran, and prepares apps differently now; starting over.");
      expect(progress.patch.setups!.prod!.mail).toMatchObject({ from: "pages.acme.dev" });
      expect(world.mailDomains).toHaveLength(1);
    }
  });

  test("a bucket the build says the app needs that cannot be made fails it, naming it and why", async () => {
    world.buckets.delete("pages--uploads");
    world.refuse.set("POST /r2/buckets", { status: 400, message: "bucket limit reached" });
    expect((await first()).failed).toContain("bucket limit reached");
    expect(statuses()).toEqual(["pending", "failure"]);
  });

  test("each app of a Source has its own status on the commit, so a failure stays when another app succeeds after it", async () => {
    world.buckets.delete("pages--uploads");
    world.refuse.set("POST /r2/buckets", { status: 400, message: "bucket limit reached" });
    expect((await first()).failed).toContain("bucket limit reached");
    world.refuse.clear();
    const blog: Placed = { ...app, name: "blog", address: "blog.acme.dev", resources: {}, deployed: undefined, setups: undefined, checks: undefined };
    await deploy(env({ github: gh }), blog, newRun({ id: "r4", app: "blog" }), async () => {});

    const posted = world.calls.filter((c) => c.url.pathname.endsWith(`/statuses/${COMMIT}`)).map((c) => c.body as { context: string; state: string });
    expect(posted.map((s) => [s.context, s.state])).toEqual([["platform/pages", "pending"], ["platform/pages", "failure"], ["platform/blog", "pending"], ["platform/blog", "success"]]);
  });

  test("a binding Cloudflare took but does not show fails it after a few looks", async () => {
    const real = world.fetch;
    world.fetch = async (input, init) => {
      const answer = await real(input, init);
      const pages = world.scripts.get("pages")!;
      pages.bindings = pages.bindings!.filter((b) => b.name !== "UPLOADS");
      return answer;
    };
    const { failed } = await first();
    expect(failed).toBe("After the deploy, the Worker pages has no binding UPLOADS. Cloudflare took the upload without saying why; deploy again.");
    expect(world.calls.filter((c) => c.url.pathname.endsWith("/scripts/pages/settings"))).toHaveLength(LOOKS);
  });

  test("Resend failing for a moment when asked to verify does not fail it", async () => {
    world.mailDomains[0]!.status = "pending";
    world.refuse.set("POST /verify", { status: 503, message: "busy" });
    let looks = 0;
    expect((await first({ sleep: async () => void (++looks > 1 && world.refuse.clear()) })).failed).toBeUndefined();
  });

  test("waits for Resend to verify a new sending domain, and says so if it does not", async () => {
    world.verifies = false;
    world.mailDomains[0]!.status = "pending";
    const said = new Set<string>();
    const run = newRun({ id: "r3" });
    await expect(deploy(env(), app, run, async (r) => void said.add(r.doing?.what ?? ""))).rejects.toThrow("The app is live, but Resend has not verified the sending domain pages.acme.dev yet, so no email sends from it. It usually does within the hour");
    expect([...said]).toContain("Waiting: Resend has not verified the sending domain pages.acme.dev yet, so no email sends from it");
    expect(world.calls.filter((c) => c.url.pathname.endsWith("/scripts/pages/settings"))).toHaveLength(MAIL_LOOKS);

    let looks = 0;
    expect((await first({ sleep: async () => void (++looks > 2 && (world.mailDomains[0]!.status = "verified")) })).failed).toBeUndefined();
  });
});
