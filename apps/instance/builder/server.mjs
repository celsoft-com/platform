// The build machine's server. The instance drives it one step at a time over HTTP: the source,
// the build, the Worker bundle and the static files' upload. Everything here runs beside the app's
// own code, so the instance trusts nothing it says: it only ever holds what belongs to this one app.
// The same server is also a run's migrate machine, a fresh one that never builds: it gets only the
// app's migrations and the framework from npm, never the app's install, so the database's address
// it is given sits beside no code of the app's.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream";
import { pathToFileURL } from "node:url";

const WORK = process.env.BUILDER_WORK ?? "/work";
const REPO = join(WORK, "repo");
const OUT = join(WORK, "out");
const MIGRATE = join(WORK, "migrate");
const TAIL = 200;

// Which build machine this is, by its own files, so the instance never uses one from another of its
// versions (apps/instance/release.ts hashes the same files the same way).
const VERSION = createHash("sha256").update(await readFile(join(import.meta.dirname, "Dockerfile"))).update(await readFile(join(import.meta.dirname, "server.mjs"))).digest("hex");

let app; // what /build found, for the steps after it
// What this machine is for, set by its first step: "build" or "migrate", never both.
let role;
const log = [];

function note(line) {
  for (const part of String(line).split("\n")) {
    if (!part) continue;
    log.push(part);
    if (log.length > 5000) log.splice(0, log.length - 5000);
  }
}

class Failed extends Error {}
// This machine cannot go on, so the instance starts the run over on a new one.
class Stopped extends Failed {}

// Cloudflare sends SIGTERM to a machine it is replacing, as a deploy of the instance does, killing
// whatever the build runs; from then on every step answers that the machine is shutting down.
let stopping = false;
process.on("SIGTERM", () => {
  stopping = true;
  note("the machine is shutting down (SIGTERM)");
});

function sh(command, cwd, env = {}) {
  return capture(command, cwd, env).then(({ code, signal }) => {
    if (signal === "SIGTERM") throw new Stopped(`\`${command}\` was stopped by SIGTERM`);
    if (signal) throw new Failed(`\`${command}\` was killed by ${signal}${signal === "SIGKILL" ? ", as when the machine runs out of memory" : ""}`);
    if (code !== 0) throw new Failed(`\`${command}\` failed with code ${code}`);
  });
}

// Runs a command, logging it as written (a token is passed in env and named, never written out),
// and keeps its output for the caller.
function capture(command, cwd, env = {}) {
  note(`$ ${command}`);
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-lc", command], { cwd, env: { ...process.env, ...env } });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      note(chunk);
    });
    child.stderr.on("data", note);
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal, stdout: stdout.trim() }));
  });
}

async function text(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const json = (input) => (input ? JSON.parse(input) : {});

// The source arrives as GitHub's tarball, whose one top folder is dropped.
function receive(request) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xz", "--strip-components=1", "-C", REPO]);
    // A request cut off part way ends tar too, whose exit says so, rather than holding up every step after it.
    pipeline(request, child.stdin, () => undefined);
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Failed("the source archive could not be unpacked"))));
  });
}

const has = (dir, file) => existsSync(join(dir, file));

// The repo's package manager, from its lockfile, and the install that keeps to that lockfile.
function manager(root) {
  if (has(root, "pnpm-lock.yaml")) return { name: "pnpm", install: "pnpm install --frozen-lockfile" };
  if (has(root, "yarn.lock")) return { name: "yarn", install: "yarn install --immutable" };
  if (has(root, "bun.lock") || has(root, "bun.lockb")) return { name: "bun", install: "npx -y bun install --frozen-lockfile" };
  if (has(root, "package-lock.json")) return { name: "npm", install: "npm ci" };
  return { name: "npm", install: "npm install" };
}

// The framework the app installed, whatever its version; it knows how this app is built.
async function framework(appDir) {
  for (let dir = appDir; ; dir = dirname(dir)) {
    const pkg = join(dir, "node_modules", "@celsoft", "platform", "package.json");
    if (existsSync(pkg)) {
      const root = dirname(pkg);
      const load = (file) => import(pathToFileURL(join(root, "dist", file)).href);
      return { root, pkg, version: JSON.parse(await readFile(pkg, "utf8")).version, load };
    }
    if (dirname(dir) === dir) throw new Failed("the app does not install @celsoft/platform, so it cannot be built here; add it to the app's package.json dependencies");
  }
}

async function files(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/")).sort();
}

function take(wanted) {
  if (role && role !== wanted) throw new Failed(`this machine is a ${role} machine, and a ${wanted} machine is always another`);
  role = wanted;
}

async function build(input) {
  take("build");
  // Started in place of the machine that was sent the source.
  if (!(await readdir(REPO)).length) throw new Stopped("this machine holds no source");
  const appDir = join(REPO, input.dir || ".");
  // The instance's reading of platform.jsonc, with the name and address it gave the app.
  await writeFile(join(appDir, "platform.jsonc"), input.config);
  const pm = manager(REPO);
  const scripts = JSON.parse(await readFile(join(appDir, "package.json"), "utf8").catch(() => "{}")).scripts ?? {};
  const install = input.install ?? pm.install;
  const buildCommand = input.build ?? (scripts.build ? `${pm.name} run build` : "");
  note(`package manager: ${pm.name}`);
  if (install) await sh(install, REPO);

  const fw = await framework(appDir);
  note(`@celsoft/platform ${fw.version}`);
  const { parseConfig } = await fw.load("config.js");
  const config = parseConfig(input.config, "platform.jsonc");
  const { generate } = await fw.load("generate.js");
  const declared = await generate(appDir);
  if (buildCommand) await sh(buildCommand, appDir);

  let upToDate = true;
  if (config.database) {
    const { DrizzleMigrator } = await fw.load("adapters/drizzle.js");
    upToDate = await new DrizzleMigrator(appDir, config).upToDate();
  }
  const { wranglerConfig } = await fw.load("wrangler-config.js");
  const wrangler = wranglerConfig({
    config,
    worker: config.name,
    hostname: config.hostname,
    accountId: "",
    hyperdriveId: config.database ? "hyperdrive" : undefined,
    vars: {},
    bucket: config.files ? "bucket" : undefined,
    pages: declared.pages,
  });
  app = { appDir, fw, config, wrangler };
  const points = declared.staticPoints ?? {};
  return { framework: fw.version, drizzle: installed(fw.pkg, "drizzle-orm"), manager: pm.name, upToDate, pages: declared.pages, uploads: declared.uploads === true, staticPoints: Object.keys(points), points, wrangler };
}

// A package's version as the framework resolves it, for the migrate machine to install the same.
function installed(from, name) {
  let dir;
  try {
    dir = dirname(createRequire(from).resolve(name));
  } catch {
    return undefined;
  }
  // Up from its entry file, since a package need not export its package.json.
  for (; dir !== dirname(dir); dir = dirname(dir)) {
    const file = join(dir, "package.json");
    const pkg = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    if (pkg.name === name) return pkg.version;
  }
  return undefined;
}

// Only a published version from the registry is installed, never a path, URL or tag.
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

// The app's migrations from its source: the drizzle/ folder alone is kept, the rest deleted unread.
async function migrations(request, dir) {
  take("migrate");
  if (isAbsolute(dir) || dir.split("/").includes("..")) throw new Failed("not a folder of the repo");
  await rm(MIGRATE, { recursive: true, force: true });
  await rm(REPO, { recursive: true, force: true });
  await mkdir(REPO, { recursive: true });
  await mkdir(join(MIGRATE, "app"), { recursive: true });
  await receive(request);
  const from = join(REPO, dir, "drizzle");
  if (existsSync(from)) await cp(from, join(MIGRATE, "app", "drizzle"), { recursive: true });
  await rm(REPO, { recursive: true, force: true });
  note(`migrations received: ${(await files(join(MIGRATE, "app", "drizzle"))).length} files`);
  return {};
}

// Installs the app's framework version from npm, running no package's install scripts, and
// applies the migrations with it.
async function migrate({ framework, drizzle, config: text, uri, forgetKeys, points = {} }) {
  take("migrate");
  // Started in place of the machine that was sent the migrations.
  if (!existsSync(join(MIGRATE, "app"))) throw new Stopped("this machine holds no migrations");
  if (!SEMVER.test(framework ?? "") || (drizzle !== undefined && !SEMVER.test(drizzle))) throw new Failed("a framework version must be a published version");
  const fwDir = join(MIGRATE, "framework");
  await mkdir(fwDir, { recursive: true });
  await writeFile(join(fwDir, "package.json"), JSON.stringify({ private: true }));
  const packages = [`@celsoft/platform@${framework}`, ...(drizzle ? [`drizzle-orm@${drizzle}`] : [])];
  await sh(`npm install --ignore-scripts --omit=optional --no-audit --no-fund --no-save ${packages.join(" ")}`, fwDir);
  const root = join(fwDir, "node_modules", "@celsoft", "platform");
  const load = (file) => import(pathToFileURL(join(root, "dist", file)).href);
  const { parseConfig } = await load("config.js");
  const config = parseConfig(text, "platform.jsonc");
  if (!config.database) return {};
  const { DrizzleMigrator } = await load("adapters/drizzle.js");
  const migrator = new DrizzleMigrator(join(MIGRATE, "app"), config);
  await migrator.migrate(uri);
  note("migrations applied");
  if (config.auth) {
    await migrator.prepareAccess(uri, points);
    note("access triggers and static control points written");
  }
  await migrator.prepareTables(uri);
  note("page cache, redirect and upload tables written");
  if (config.auth && forgetKeys) {
    await migrator.forgetSigningKeys(uri);
    note("signing keys this Worker cannot decrypt forgotten");
  }
  return {};
}

const TYPES = { ".js": "application/javascript+module", ".mjs": "application/javascript+module", ".cjs": "application/javascript", ".wasm": "application/wasm", ".txt": "text/plain", ".bin": "application/octet-stream", ".html": "text/plain", ".sql": "text/plain" };

// The Worker as Wrangler bundles it, written out instead of uploaded.
async function bundle() {
  const { appDir, fw, wrangler, config } = need();
  const generated = join(appDir, ".platform");
  await mkdir(generated, { recursive: true });
  const wc = await fw.load("wrangler-config.js");
  const staticFiles = wrangler.assets ? await files(join(generated, wrangler.assets.directory)) : [];
  await writeFile(join(generated, wc.ENTRY_FILE), wc.entryModule(config.worker, staticFiles));
  await writeFile(join(generated, wc.NO_KYSELY_FILE), wc.NO_KYSELY_MODULE);
  const configFile = join(generated, "wrangler.json");
  // A dry run bundles only; the account and the address are the instance's to set.
  const { account_id: _account, routes: _routes, ...local } = wrangler;
  await writeFile(configFile, JSON.stringify(local, null, 2));
  const wranglerBin = join(dirname(createRequire(fw.pkg).resolve("wrangler/package.json")), "bin", "wrangler.js");
  await rm(OUT, { recursive: true, force: true });
  await sh(`node ${JSON.stringify(wranglerBin)} deploy --dry-run --outdir ${OUT} --config ${JSON.stringify(configFile)}`, appDir);

  const modules = [];
  for (const name of await files(OUT)) {
    const type = TYPES[extname(name)];
    if (!type || name.endsWith(".map") || name === "README.md") continue;
    modules.push({ name, type, content: (await readFile(join(OUT, name))).toString("base64") });
  }
  const js = modules.filter((m) => m.type === "application/javascript+module").map((m) => m.name);
  const main = js.find((n) => n === "entry.js") ?? js.find((n) => n === "index.js") ?? js[0];
  if (!main) throw new Failed("Wrangler wrote no Worker module");

  const assets = { manifest: {}, headers: undefined, redirects: undefined };
  if (wrangler.assets) {
    const dir = join(generated, wrangler.assets.directory);
    app.assetsDir = dir;
    app.hashes = {};
    for (const name of await files(dir)) {
      if (name === "_headers") assets.headers = await readFile(join(dir, name), "utf8");
      else if (name === "_redirects") assets.redirects = await readFile(join(dir, name), "utf8");
      else if (name !== ".assetsignore" && name !== "_worker.js") {
        const content = await readFile(join(dir, name));
        const hash = createHash("sha256").update(content).digest("hex").slice(0, 32);
        assets.manifest[`/${name}`] = { hash, size: content.length };
        app.hashes[hash] = name;
      }
    }
  }
  return { main, modules, assets };
}

const MIME = { ".html": "text/html", ".css": "text/css", ".js": "application/javascript", ".mjs": "application/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".txt": "text/plain", ".xml": "application/xml", ".woff": "font/woff", ".woff2": "font/woff2", ".wasm": "application/wasm", ".pdf": "application/pdf", ".map": "application/json" };

// Uploads the files Cloudflare asked for with the upload session's token, which reaches only this
// app's upload, and hands back the token that finishes it.
async function upload({ account, jwt, buckets }) {
  const { assetsDir, hashes } = need();
  let completion = jwt;
  for (const bucket of buckets) {
    const form = new FormData();
    for (const hash of bucket) {
      const name = hashes[hash];
      if (!name) throw new Failed(`Cloudflare asked for a file this build does not have (${hash})`);
      const content = (await readFile(join(assetsDir, name))).toString("base64");
      form.append(hash, new File([content], hash, { type: MIME[extname(name).toLowerCase()] ?? "application/octet-stream" }));
    }
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/assets/upload?base64=true`, { method: "POST", headers: { authorization: `Bearer ${jwt}` }, body: form });
    const result = await response.json().catch(() => undefined);
    if (!response.ok || !result?.success) throw new Failed(`Cloudflare refused the static files (${response.status}${result?.errors?.length ? `: ${result.errors.map((e) => e.message).join("; ")}` : ""})`);
    if (result.result?.jwt) completion = result.result.jwt;
  }
  note(`uploaded ${buckets.flat().length} static files`);
  return { jwt: completion };
}

// Git: cloning a source into an app's new repo, and merging a newer release of it. Only the
// instance's git machine does this, never a build machine, since it holds a token that writes the repo.
// What it pushes is one commit of its own, never the source's history: GitHub would run the workflows
// the source wrote, and refuses a push of any commit that touches one to an app without that permission.
const GIT = join(WORK, "git");
const remote = (repo) => `${process.env.GIT_REMOTE ?? "https://github.com/"}${repo}.git`;
const header = (token) => `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

const HEX = /^[0-9a-f]{40}$/;
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+/-]*$/;
const WORKFLOWS = ".github/workflows";

// Runs git with its arguments as given, never through a shell, so nothing in a repo name, branch,
// tag or message can run a command. A token reaches git only through its environment.
function git(args, { auth, author, input, quiet } = {}) {
  note(`$ git ${args.join(" ")}`);
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    ...(auth ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: header(auth) } : {}),
    ...(author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email } : {}),
  };
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: GIT, env });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!quiet) note(chunk);
    });
    child.stderr.on("data", note);
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout: quiet ? stdout : stdout.trim() }));
    child.stdin.end(input ?? "");
  });
}

async function gitOk(args, options) {
  const result = await git(args, options);
  if (result.code !== 0) throw new Failed(`\`git ${args.join(" ")}\` failed with code ${result.code}`);
  return result.stdout;
}

function checkGitInput(input) {
  if (!REPO_NAME.test(input.source ?? "") || !REPO_NAME.test(input.target ?? "")) throw new Failed("a repo must be owner/name");
  if (!HEX.test(input.commit ?? "") || (input.base !== undefined && !HEX.test(input.base))) throw new Failed("a commit must be a full SHA");
  if (input.branch !== undefined && (!/^[A-Za-z0-9._/-]+$/.test(input.branch) || input.branch.startsWith("-"))) throw new Failed("not a branch name");
  if (input.tag !== undefined && !TAG.test(input.tag)) throw new Failed("not a tag name");
}

async function freshGit() {
  await rm(GIT, { recursive: true, force: true });
  await mkdir(GIT, { recursive: true });
  await gitOk(["init", "-q", "-b", "main"]);
}

// A commit's files as a tree, less some of them.
async function treeWithout(commit, paths) {
  await gitOk(["read-tree", commit]);
  if (paths.length) await gitOk(["--literal-pathspecs", "rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ...paths]);
  return gitOk(["write-tree"]);
}

const treeOf = (commit) => gitOk(["rev-parse", `${commit}^{tree}`]);
const holds = async (commit, held) => (await git(["merge-base", "--is-ancestor", held, commit])).code === 0;
const workflowsIn = async (commit) => (await gitOk(["ls-tree", "-r", "-z", commit, "--", WORKFLOWS], { quiet: true })).split("\0").filter(Boolean);

async function clone(input) {
  checkGitInput(input);
  await freshGit();
  await gitOk(["fetch", "-q", "--no-tags", "--depth=1", remote(input.source), input.commit], { auth: input.sourceToken });
  const tree = await treeWithout(input.commit, [WORKFLOWS]);
  // Cut off after its push and asked for again, it finds its own work there.
  if ((await git(["fetch", "-q", "--no-tags", remote(input.target), "refs/heads/main"], { auth: input.token })).code === 0 && (await treeOf("FETCH_HEAD")) === tree) {
    note("already cloned");
    return { commit: await gitOk(["rev-parse", "FETCH_HEAD"]) };
  }
  const commit = await gitOk(["commit-tree", tree, "-m", input.message], { author: input.author });
  await gitOk(["push", "-q", remote(input.target), `${commit}:refs/heads/main`], { auth: input.token });
  note(`cloned ${input.source} at ${input.commit.slice(0, 7)} into ${input.target}`);
  return { commit };
}

// The source's commit the repo was last brought to: the one the instance knows of, a later one the
// histories share, as after a merge by hand, or, for a copy of its files, as Deploy to Cloudflare makes,
// its last commit older than the repo's first.
async function mergedLast(input, head) {
  const shared = await git(["merge-base", head, input.commit]);
  if (input.base) {
    if ((await git(["cat-file", "-e", `${input.base}^{commit}`])).code !== 0) await gitOk(["fetch", "-q", "--no-tags", remote(input.source), input.base], { auth: input.sourceToken });
    return shared.code === 0 && (await holds(shared.stdout, input.base)) ? shared.stdout : input.base;
  }
  if (shared.code === 0) return shared.stdout;
  const root = (await gitOk(["rev-list", "--max-parents=0", head])).split("\n").at(-1);
  const started = await gitOk(["log", "-1", "--format=%cI", root]);
  const base = await gitOk(["rev-list", "-1", `--before=${started}`, input.commit]);
  if (!base) throw new Failed(`the repo shares no history with ${input.source}, and no source commit is older than its first commit, so there is nothing to merge from`);
  note(`the repo started from ${input.source} at ${base.slice(0, 7)}`);
  return base;
}

// Brings the repo's branch what the source changed since the version it was last brought to, up to a newer
// release, as one commit. The source's workflows never come along, and ones that came before go, where the
// token may touch them (`workflows`); the repo's own stay.
async function merge(input) {
  checkGitInput(input);
  await freshGit();
  const { author, message } = input;
  await gitOk(["fetch", "-q", "--no-tags", remote(input.target), `refs/heads/${input.branch}`], { auth: input.token });
  const head = await gitOk(["rev-parse", "FETCH_HEAD"]);
  const source = input.commit;
  if (input.tag) {
    const tag = `refs/tags/${input.tag}`;
    await gitOk(["fetch", "-q", "--no-tags", remote(input.source), `+${tag}:${tag}`], { auth: input.sourceToken });
    const at = await gitOk(["rev-parse", `${tag}^{commit}`]);
    if (at !== source) throw new Failed(`${input.source}'s release ${input.tag} is ${at.slice(0, 7)} now, not ${source.slice(0, 7)}, so nothing was merged`);
  } else await gitOk(["fetch", "-q", "--no-tags", remote(input.source), source], { auth: input.sourceToken });

  const upToDate = (why) => {
    note(why);
    return { commit: head, upToDate: true };
  };
  // Merged by a push that was cut off before it answered, or by hand, which a conflict asks for.
  const subjects = (await gitOk(["log", "--format=%s", head], { quiet: true })).split("\n");
  if (subjects.includes(message) || (await holds(head, source))) return upToDate("already up to date");
  const base = await mergedLast(input, head);
  if (await holds(base, source)) return upToDate("the repo has a later version already");

  const inherited = new Set(input.workflows ? await workflowsIn(base) : []);
  const stale = (await workflowsIn(head)).filter((entry) => inherited.has(entry)).map((entry) => entry.slice(entry.indexOf("\t") + 1));
  // Commits that only git's merge sees, so the three meet at the base whatever their histories are.
  const from = await gitOk(["commit-tree", await treeWithout(base, [WORKFLOWS]), "-m", "base"], { author });
  const ours = await gitOk(["commit-tree", await treeWithout(head, stale), "-p", from, "-m", "ours"], { author });
  const theirs = await gitOk(["commit-tree", await treeWithout(source, [WORKFLOWS]), "-p", from, "-m", "theirs"], { author });
  const merged = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs], { quiet: true });
  const [tree, ...conflicts] = merged.stdout.split("\0").filter(Boolean);
  if (merged.code === 1) return { conflicts };
  if (merged.code !== 0) throw new Failed(`\`git merge-tree\` failed with code ${merged.code}`);
  if (tree === (await treeOf(head))) return upToDate("the source changed nothing the repo has");
  const commit = await gitOk(["commit-tree", tree, "-p", head, "-m", message], { author });
  await gitOk(["push", "-q", remote(input.target), `${commit}:refs/heads/${input.branch}`], { auth: input.token });
  note(`merged ${input.source} at ${source.slice(0, 7)} into ${input.target}`);
  return { commit, merged: source };
}

// A machine asked for a step after the build that holds no build is not the one that built.
function need() {
  if (!app) throw new Stopped("this machine holds no build");
  return app;
}

const routes = {
  "/source": async (request) => {
    take("build");
    await rm(REPO, { recursive: true, force: true });
    await mkdir(REPO, { recursive: true });
    await receive(request);
    note("source unpacked");
    return {};
  },
  "/migrations": (request, url) => migrations(request, url.searchParams.get("dir") || "."),
  "/build": (input) => build(json(input)),
  "/migrate": (input) => migrate(json(input)),
  "/bundle": () => bundle(),
  "/upload": (input) => upload(json(input)),
  "/git/clone": (input) => clone(json(input)),
  "/git/merge": (input) => merge(json(input)),
};

// The instance runs each step of a build in a Durable Object alarm of its own, which Cloudflare
// cuts off after 15 minutes, then asks for the step again. So a build step asked for again, with
// the same input, gets the answer of the one already running or finished, and any other step
// waits its turn. A new source starts the build over.
const BUILD_STEPS = new Set(["/build", "/migrate", "/bundle", "/upload"]);
const UPLOADS = new Set(["/source", "/migrations"]);
let answers = new Map();
let queue = Promise.resolve();

function turn(work) {
  const stopped = (message) => [503, { error: message, stopped: true, log: log.slice(-TAIL) }];
  const answer = queue.then(work).then(
    (value) => (stopping ? stopped("the machine is shutting down") : [200, value]),
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      note(error instanceof Failed ? message : (error?.stack ?? message));
      if (stopping) return stopped(`the machine is shutting down: ${message}`);
      if (error instanceof Stopped) return stopped(message);
      return [400, { error: message, log: log.slice(-TAIL) }];
    },
  );
  queue = answer;
  return answer;
}

async function answer(path, request, url) {
  const route = routes[path];
  if (UPLOADS.has(path)) {
    answers = new Map();
    return turn(() => route(request, url));
  }
  const input = await text(request);
  if (!BUILD_STEPS.has(path)) return turn(() => route(input));
  const known = answers.get(path);
  if (known?.input === input) return known.answer;
  const fresh = turn(() => route(input));
  answers.set(path, { input, answer: fresh });
  return fresh;
}

createServer(async (request, response) => {
  const reply = (status, value) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  const url = new URL(request.url ?? "/", "http://builder");
  if (request.method === "GET" && url.pathname === "/") return reply(200, { ok: true, version: VERSION });
  if (request.method === "GET" && url.pathname === "/log") return reply(200, { log: log.slice(-TAIL) });
  if (request.method !== "POST" || !routes[url.pathname]) return reply(404, { error: "not found" });
  reply(...(await answer(url.pathname, request, url)));
}).listen(Number(process.env.PORT ?? 8080), () => note("builder listening"));

process.on("uncaughtException", (error) => note(error.stack ?? String(error)));
await stat(REPO).catch(() => mkdir(REPO, { recursive: true }));
