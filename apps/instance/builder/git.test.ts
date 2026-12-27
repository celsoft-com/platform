// The clones and merges the machine makes, between real repos on disk that stand in for GitHub's.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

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

const SOURCE = "celsoft-com/pages";
const TARGET = "acme/pages-deployed";
const author = { name: "ann@example.com", email: "ann@example.com" };
const bare = (repo: string) => join(work, "remotes", `${repo}.git`);

// When the next commits are made, where their order in time matters.
let at: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...(at ? { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } : {}) } }).trim();
}

// Commits these files to a repo's main from a checkout of its own, null removing one, and tags the commit.
async function push(repo: string, files: Record<string, string | null>, { tag, message = "change" }: { tag?: string; message?: string } = {}): Promise<string> {
  const dir = join(work, "checkouts", repo);
  if (git(work, "ls-remote", bare(repo), "refs/heads/main")) git(dir, "pull", "-q", bare(repo), "main");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    if (content === null) await rm(join(dir, name));
    else await writeFile(join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  if (tag) git(dir, "tag", "-f", tag);
  git(dir, "push", "-q", "-f", bare(repo), "main", ...(tag ? [`refs/tags/${tag}`] : []));
  return git(dir, "rev-parse", "HEAD");
}

const head = () => git(bare(TARGET), "rev-parse", "main");
const files = () => git(bare(TARGET), "ls-tree", "-r", "--name-only", "main").split("\n");
const read = (file: string) => git(bare(TARGET), "show", `main:${file}`);

const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error?: string; commit?: string; upToDate?: boolean; conflicts?: string[] } }));
const clone = (commit: string) => post("/git/clone", { source: SOURCE, commit, target: TARGET, branch: "main", token: "t", author, message: "Clone of celsoft-com/pages v1" });
const merge = (commit: string, tag: string, from: string | undefined, workflows = false) => post("/git/merge", { source: SOURCE, commit, tag, target: TARGET, branch: "main", token: "t", workflows, ...(from ? { base: from } : {}), author, message: `Update from ${SOURCE} ${tag}` });

const V1 = { "README.md": "one\n", "src/a.ts": "a\nb\nc\nd\ne\nf\n", ".github/workflows/release.yml": "on: push\n", ".github/dependabot.yml": "version: 2\n" };

beforeEach(async () => {
  at = undefined;
  work = await mkdtemp(join(tmpdir(), "git-machine-"));
  for (const repo of [SOURCE, TARGET]) {
    git(work, "init", "-q", "--bare", "-b", "main", bare(repo));
    git(work, "init", "-q", "-b", "main", join(work, "checkouts", repo));
  }
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  machine = spawn(process.execPath, [join(import.meta.dirname, "server.mjs")], { env: { ...process.env, PORT: String(port), BUILDER_WORK: join(work, "machine"), GIT_REMOTE: `file://${join(work, "remotes")}/` }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    if (await fetch(base).then((r) => r.ok, () => false)) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error("the machine did not start");
});

afterEach(async () => {
  machine.kill("SIGKILL");
  await rm(work, { recursive: true, force: true });
});

test("a cloned Source has no .github/workflows, in its files or its history, and cloning again changes nothing", async () => {
  const v1 = await push(SOURCE, V1, { tag: "v1" });
  expect((await clone(v1)).status).toBe(200);
  expect(files()).toEqual([".github/dependabot.yml", "README.md", "src/a.ts"]);
  expect(git(bare(TARGET), "rev-list", "--count", "main")).toBe("1");
  const made = head();
  expect(await clone(v1)).toEqual({ status: 200, body: { commit: made } });
});

test("an update brings in the release with the repo's own changes kept, and no workflow, as one commit", async () => {
  const v1 = await push(SOURCE, V1, { tag: "v1" });
  await clone(v1);
  await push(TARGET, { "src/a.ts": "a\nb\nc\nd\ne\nOURS\n", ".github/workflows/ours.yml": "on: push\n" });
  const before = head();
  await push(SOURCE, { "src/b.ts": "b\n", ".github/workflows/nightly.yml": "on: schedule\n" });
  const v2 = await push(SOURCE, { "src/a.ts": "THEIRS\nb\nc\nd\ne\nf\n", "README.md": null }, { tag: "v2" });
  const merged = await merge(v2, "v2", v1);
  expect(merged).toEqual({ status: 200, body: { commit: head(), merged: v2 } });
  expect(files()).toEqual([".github/dependabot.yml", ".github/workflows/ours.yml", "src/a.ts", "src/b.ts"]);
  expect(read("src/a.ts")).toBe("THEIRS\nb\nc\nd\ne\nOURS");
  expect(git(bare(TARGET), "log", "-1", "--format=%P %an %s", "main")).toBe(`${before} ann@example.com Update from celsoft-com/pages v2`);

  // Asked for again, as after a push that was cut off before it answered, or with nothing new.
  expect((await merge(v2, "v2", v1)).body).toEqual({ commit: head(), upToDate: true });
  expect((await merge(v2, "v2", v2)).body).toEqual({ commit: head(), upToDate: true });
});

test("a commit off its release tag is refused, and nothing is pushed", async () => {
  const v1 = await push(SOURCE, V1, { tag: "v1" });
  await clone(v1);
  const before = head();
  const shown = await push(SOURCE, { "a.ts": "a\n" }, { tag: "v2" });
  const later = await push(SOURCE, { "a.ts": "evil\n" });
  expect(await merge(later, "v2", v1)).toMatchObject({ status: 400, body: { error: `celsoft-com/pages's release v2 is ${shown.slice(0, 7)} now, not ${later.slice(0, 7)}, so nothing was merged` } });
  // The tag moved after the release was shown.
  await push(SOURCE, { "b.ts": "b\n" }, { tag: "v2" });
  expect((await merge(shown, "v2", v1)).status).toBe(400);
  expect((await merge(shown, "v9", v1)).status).toBe(400);
  expect(head()).toBe(before);
});

test("what both changed stops it, naming the files; once merged by hand in the commit it names, it is up to date", async () => {
  const v1 = await push(SOURCE, V1, { tag: "v1" });
  await clone(v1);
  await push(TARGET, { "README.md": "ours\n" });
  const before = head();
  const v2 = await push(SOURCE, { "README.md": "theirs\n", "src/a.ts": "new\n" }, { tag: "v2" });
  expect(await merge(v2, "v2", v1)).toEqual({ status: 200, body: { conflicts: ["README.md"] } });
  expect(head()).toBe(before);
  const byHand = await push(TARGET, { "README.md": "both\n", "src/a.ts": "new\n" }, { message: "Update from celsoft-com/pages v2" });
  expect((await merge(v2, "v2", v1)).body).toEqual({ commit: byHand, upToDate: true });
});

test("a repo cloned with its history loses the upstream's workflows on its next update, where the token may, and keeps its own", async () => {
  const v1 = await push(SOURCE, V1, { tag: "v1" });
  git(bare(TARGET), "fetch", "-q", bare(SOURCE), "main:main");
  await push(TARGET, { ".github/workflows/ours.yml": "on: push\n" });
  const v2 = await push(SOURCE, { "src/b.ts": "b\n", ".github/workflows/release.yml": "on: schedule\n" }, { tag: "v2" });
  const kept = await merge(v2, "v2", v1, false);
  expect(kept.status).toBe(200);
  // GitHub refuses a token without that permission a push that touches one.
  expect(git(bare(TARGET), "diff", "--name-only", "main~", "main")).toBe("src/b.ts");

  git(bare(TARGET), "update-ref", "refs/heads/main", "main~");
  expect((await merge(v2, "v2", v1, true)).status).toBe(200);
  expect(files()).toEqual([".github/dependabot.yml", ".github/workflows/ours.yml", "README.md", "src/a.ts", "src/b.ts"]);
});

test("a copy of the source's files, as Deploy to Cloudflare makes, merges from where it started, and never goes back to an older release", async () => {
  at = "2026-12-01T00:00:00Z";
  const v1 = await push(SOURCE, V1, { tag: "v1" });
  const later = await push(SOURCE, { "src/late.ts": "late\n" });
  at = "2026-12-02T00:00:00Z";
  await push(TARGET, { ...V1, "src/late.ts": "late\n" });
  const before = head();
  expect((await merge(v1, "v1", undefined)).body).toEqual({ commit: before, upToDate: true });
  expect((await merge(v1, "v1", later)).body).toEqual({ commit: before, upToDate: true });
  at = "2026-12-03T00:00:00Z";
  const v2 = await push(SOURCE, { "src/b.ts": "b\n" }, { tag: "v2" });
  expect((await merge(v2, "v2", undefined)).status).toBe(200);
  expect(git(bare(TARGET), "diff", "--name-only", "main~", "main")).toBe("src/b.ts");
});
