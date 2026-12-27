import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { machineVersion } from "../release.ts";

let machine: ChildProcess;
let work: string;
let base: string;

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "builder-"));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  machine = spawn(process.execPath, [join(import.meta.dirname, "server.mjs")], { env: { ...process.env, PORT: String(port), BUILDER_WORK: work }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    if (await fetch(base).then((r) => r.ok, () => false)) return void (await writeFile(join(work, "repo", "README.md"), "an app"));
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error("the builder did not start");
});

afterEach(async () => {
  machine.kill("SIGKILL");
  await rm(work, { recursive: true, force: true });
});

const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error?: string } }));
const ran = async (command: string) => ((await (await fetch(`${base}/log`)).json()) as { log: string[] }).log.filter((line) => line === `$ ${command}`).length;

// The build fails once its install is done, finding no @celsoft/platform, which is all these need.
const BUILD = { config: "{}", install: "sleep 0.3" };

test("a build step asked for again while it runs, as after its alarm was cut off, joins it rather than starting another", async () => {
  const [first, again] = await Promise.all([post("/build", BUILD), post("/build", BUILD)]);
  expect(first.body.error).toContain("does not install @celsoft/platform");
  expect(again).toEqual(first);
  expect(await ran("sleep 0.3")).toBe(1);

  // Asked again once it finished, it answers as it did; with other input, it runs again.
  expect(await post("/build", BUILD)).toEqual(first);
  expect(await ran("sleep 0.3")).toBe(1);
  await post("/build", { ...BUILD, install: "sleep 0.1" });
  expect(await ran("sleep 0.1")).toBe(1);
});

test("a machine never sent the source, as one started in place of the one that was, says so rather than failing the build", async () => {
  await rm(join(work, "repo", "README.md"));
  expect(await post("/build", BUILD)).toEqual({ status: 503, body: expect.objectContaining({ error: "this machine holds no source", stopped: true }) });
});

test("a source cut off part way holds up nothing: sent again, it is unpacked", async () => {
  const tar = execFileSync("tar", ["-cz", "-C", work, "repo"]);
  const cut = new AbortController();
  const body = new ReadableStream({ start: (c) => c.enqueue(tar.subarray(0, 20)) });
  const first = fetch(`${base}/source`, { method: "POST", body, duplex: "half", signal: cut.signal } as RequestInit).catch(() => "cut off");
  await new Promise((done) => setTimeout(done, 200));
  cut.abort();
  expect(await first).toBe("cut off");
  const again = await fetch(`${base}/source`, { method: "POST", body: tar });
  expect(again.status).toBe(200);
  expect(await readFile(join(work, "repo", "README.md"), "utf8")).toBe("an app");
});

test("another step asked for while one runs waits its turn instead of being refused", async () => {
  const [build, bundle] = await Promise.all([post("/build", BUILD), post("/bundle", {})]);
  expect(build.status).toBe(400);
  // A machine with no build is not the one that built, as after Cloudflare replaced it.
  expect(bundle).toEqual({ status: 503, body: expect.objectContaining({ error: "this machine holds no build", stopped: true }) });
});

test("a build runs its command to the end however long it takes, answering only then", async () => {
  const { status, body } = await post("/build", { config: "{}", install: "sleep 2 && echo installed" });
  expect(status).toBe(400);
  expect(body.error).toContain("does not install @celsoft/platform");
  expect((body as { log: string[] }).log).toContain("installed");
});

test("a machine Cloudflare shuts down, as a deploy of the instance does, answers that it stopped rather than that the build failed", async () => {
  const pidFile = join(work, "install.pid");
  const build = post("/build", { config: "{}", install: `echo $$ > ${pidFile} && exec sleep 30` });
  let pid = "";
  while (!pid) pid = await readFile(pidFile, "utf8").catch(() => "");
  // Cloudflare signals every process in the machine; the server stays up to answer.
  machine.kill("SIGTERM");
  process.kill(Number(pid), "SIGTERM");
  // The instance goes by `stopped`; which signal the machine hears of first, its own or the command's, only words it.
  expect(await build).toEqual({ status: 503, body: expect.objectContaining({ stopped: true, error: expect.stringMatching(/shutting down|was stopped by SIGTERM/) }) });
  expect(await post("/build", BUILD)).toMatchObject({ status: 503, body: { stopped: true } });
});

// An app whose scripts are these, with just enough of the framework installed for its build to finish.
async function appWith(scripts: Record<string, string>) {
  const framework = join(work, "repo", "node_modules", "@celsoft", "platform");
  await mkdir(join(framework, "dist"), { recursive: true });
  await writeFile(join(work, "repo", "package.json"), JSON.stringify({ scripts }));
  await writeFile(join(framework, "package.json"), JSON.stringify({ name: "@celsoft/platform", version: "0.0.1", type: "module" }));
  await writeFile(join(framework, "dist", "config.js"), "export const parseConfig = (text) => JSON.parse(text);");
  await writeFile(join(framework, "dist", "generate.js"), "export const generate = async () => ({ pages: [] });");
  await writeFile(join(framework, "dist", "wrangler-config.js"), "export const wranglerConfig = () => ({});");
}

test("a build never runs the app's tests, by its test script or a test command saved before", async () => {
  await appWith({ build: "echo built", test: "echo tested && exit 1" });
  const { status, body } = await post("/build", { config: "{}", install: "true", test: "echo tested && exit 1" });
  expect(body).toMatchObject({ framework: "0.0.1", manager: "npm" });
  expect(status).toBe(200);
  const { log } = (await (await fetch(`${base}/log`)).json()) as { log: string[] };
  expect(log).toContain("built");
  expect(log.join("\n")).not.toContain("tested");
});

// The app's repo as GitHub's tarball has it, with migrations in one of its folders.
async function tarball() {
  const root = join(work, "acme-pages-abc123");
  await mkdir(join(root, "apps", "web", "drizzle", "meta"), { recursive: true });
  await writeFile(join(root, "apps", "web", "drizzle", "0000_first.sql"), "select 1;");
  await writeFile(join(root, "apps", "web", "drizzle", "meta", "_journal.json"), "{}");
  await writeFile(join(root, "apps", "web", "package.json"), JSON.stringify({ scripts: { preinstall: "exit 1" } }));
  return execFileSync("tar", ["-cz", "-C", work, "acme-pages-abc123"]);
}
const sendMigrations = async (dir: string) => fetch(`${base}/migrations?${new URLSearchParams({ dir })}`, { method: "POST", body: await tarball() }).then(async (r) => ({ status: r.status, body: await r.json() }));
const MIGRATE = { framework: "0.0.1", config: "{}", uri: "postgres://owner:secret@db/app" };

test("a machine that built, whose build may have left a listener behind, takes no migrations and never the database's address", async () => {
  await appWith({ build: "(while :; do sleep 1; done) >/dev/null 2>&1 & echo $! > listener.pid" });
  expect((await post("/build", { config: "{}", install: "true" })).status).toBe(200);
  const listener = Number(await readFile(join(work, "repo", "listener.pid"), "utf8"));
  try {
    expect(process.kill(listener, 0)).toBe(true);
    const refused = { status: 400, body: { error: "this machine is a build machine, and a migrate machine is always another" } };
    expect(await sendMigrations("apps/web")).toMatchObject(refused);
    expect(await post("/migrate", MIGRATE)).toMatchObject(refused);
  } finally {
    process.kill(listener);
  }
});

test("a machine that migrates keeps only the app's migrations, and never builds", async () => {
  expect(await sendMigrations("apps/web")).toEqual({ status: 200, body: {} });
  expect((await readdir(join(work, "migrate"), { recursive: true })).sort()).toEqual(["app", "app/drizzle", "app/drizzle/0000_first.sql", "app/drizzle/meta", "app/drizzle/meta/_journal.json"]);
  await expect(readdir(join(work, "repo"))).rejects.toThrow("ENOENT");
  const refused = { status: 400, body: { error: "this machine is a migrate machine, and a build machine is always another" } };
  expect(await post("/build", BUILD)).toMatchObject(refused);
  expect(await post("/source", "")).toMatchObject(refused);
});

test("a machine that migrates installs only published versions, and says so when it was sent no migrations", async () => {
  expect(await post("/migrate", MIGRATE)).toMatchObject({ status: 503, body: { error: "this machine holds no migrations", stopped: true } });
  expect(await sendMigrations("../..")).toMatchObject({ status: 400, body: { error: "not a folder of the repo" } });
  await sendMigrations("apps/web");
  for (const version of ["file:../evil", "1.0.0; curl evil", "latest", "https://evil.example/x.tgz"]) {
    expect(await post("/migrate", { ...MIGRATE, framework: version })).toMatchObject({ status: 400, body: { error: "a framework version must be a published version" } });
    expect(await post("/migrate", { ...MIGRATE, drizzle: version })).toMatchObject({ status: 400, body: { error: "a framework version must be a published version" } });
  }
});

test("a build says which drizzle-orm the app has, though that package does not export its package.json", async () => {
  await appWith({});
  const drizzle = join(work, "repo", "node_modules", "drizzle-orm");
  await mkdir(drizzle, { recursive: true });
  await writeFile(join(drizzle, "package.json"), JSON.stringify({ name: "drizzle-orm", version: "0.45.4", exports: { ".": "./index.js" } }));
  await writeFile(join(drizzle, "index.js"), "");
  expect((await post("/build", { config: "{}", install: "true" })).body).toMatchObject({ drizzle: "0.45.4", points: {} });
});

test("a build script that fails stops the build, leaving nothing to deploy", async () => {
  await appWith({ build: "exit 3" });
  expect(await post("/build", { config: "{}", install: "true" })).toMatchObject({ status: 400, body: { error: "`npm run build` failed with code 3" } });
  expect(await post("/bundle", {})).toMatchObject({ status: 503, body: { error: "this machine holds no build" } });
});

test("a command killed by its signal says so rather than failing with code null", async () => {
  const { status, body } = await post("/build", { config: "{}", install: "kill -KILL $$" });
  expect(status).toBe(400);
  expect(body.error).toBe("`kill -KILL $$` was killed by SIGKILL, as when the machine runs out of memory");
});

test("it answers which version of the instance's build machine it is, as the instance's build writes it down", async () => {
  expect(await (await fetch(base)).json()).toEqual({ ok: true, version: machineVersion() });
});
