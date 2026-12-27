import { beforeEach, expect, test } from "vitest";
import { githubEvent, newRun, type AppContext } from "./app-routes.ts";
import type { App, Source } from "./apps.ts";
import type { Run } from "./deploy.ts";
import { ITSELF, type InstanceRun } from "./instance-runs.ts";
import { MemoryApps } from "./memory-apps.ts";
import { runsRoute, type AnyRun } from "./run-list.ts";
import type { InstanceRecord, Viewer } from "./setup.ts";
import { causeOf, queueUpdate, type Update } from "./updates.ts";

const SUPER: Viewer = { email: "ann@example.com", role: "super" };
const PLATFORM: Viewer = { email: "pat@example.com", role: "platform" };
const BOB: Viewer = { email: "bob@example.com", role: "app" };
const RECORD: InstanceRecord = { state: "claimed", email: "ann@example.com", account: "acct", script: "platform", authDomain: "t", aud: "a", repo: { owner: "acme", name: "platform-deployed", branch: "main" } };
const SOURCE: Source = { name: "pages", repo: { owner: "acme", ownerId: 2, name: "pages", id: 7, private: true, defaultBranch: "main" }, addedBy: "", addedAt: "" };
const AFTER = "c".repeat(40);

let apps: MemoryApps;
const ctx = () => ({ apps, self: { host: "platform.acme.workers.dev" }, secrets: {} }) as unknown as AppContext;
const app = (name: string, admins: string[] = []): App => ({ name, source: "pages", dir: "", address: `${name}.acme.dev`, zone: { id: "z1", name: "acme.dev" }, admins, build: {}, resources: {}, previews: [], addedBy: "", addedAt: "" });
const list = async (who = SUPER) => (await runsRoute(ctx(), RECORD, who, ""))!.runs as AnyRun[];
const one = async (id: string, who = SUPER) => (await runsRoute(ctx(), RECORD, who, id)) as { run: Update; updates?: Update[] } | undefined;
const push = { ref: "refs/heads/main", after: AFTER, repository: { id: 7 }, pusher: { name: "bob" }, sender: { type: "User" } };

beforeEach(async () => {
  apps = new MemoryApps();
  apps.sourceRecords.set("pages", SOURCE);
  await apps.put(app("blog", ["bob@example.com"]));
  await apps.put(app("docs"));
});

test("a run says what started it, linked: a push, a pull request, or the update whose merge was the push", async () => {
  await githubEvent(ctx(), "push", push);
  await githubEvent(ctx(), "pull_request", { action: "opened", number: 5, repository: { id: 7 }, pull_request: { head: { ref: "feature", sha: "d".repeat(40), repo: { id: 7 } } } });
  expect((await apps.runs("blog")).map((r) => r.cause)).toEqual([
    { what: "a push to pages by bob", url: `https://github.com/acme/pages/commit/${AFTER}` },
    { what: "pull request 5", url: "https://github.com/acme/pages/pull/5" },
  ]);

  apps.queued = [];
  const { update } = await queueUpdate(ctx(), "pages", "ann@example.com", { ref: "v2", commit: "2".repeat(40) });
  await githubEvent(ctx(), "push", push);
  expect((await apps.runs("blog"))[0]!.cause!.what).toBe("a push to pages by bob");
  apps.queued = [];
  await githubEvent(ctx(), "push", { ...push, sender: { type: "Bot" } });
  expect((await apps.runs("blog")).map((r) => r.cause)).toEqual([{ what: "the update of pages", run: update.id }]);
});

test("lists every run in one place, those under way first, and one opens with its steps and its parts", async () => {
  const update: Update = { id: "u1", kind: "update", source: "platform-deployed", instance: true, ref: "v2", by: "ann@example.com", state: "running", done: ["Merged it."], warnings: [], queuedAt: "2027-01-05T10:00:00Z", startedAt: "2027-01-05T10:00:00Z", sources: [{ source: "pages", update: "u2" }], deploys: [{ app: "blog", run: "d1" }] };
  const other: Update = { ...update, id: "u2", source: "pages", state: "done", cause: causeOf(update), finishedAt: "2027-01-05T10:01:00Z" };
  delete other.instance;
  delete other.sources;
  delete other.deploys;
  apps.updated.set("platform-deployed", [update]);
  apps.updated.set("pages", [other]);
  const run = (over: Partial<Run>): Run => ({ ...newRun("blog", "deploy", { kind: "prod" }, "main", "ann@example.com"), ...over });
  apps.history.set("blog", [run({ id: "d0", state: "failed", log: ["nope"], finishedAt: "2027-01-05T09:00:00Z" }), run({ id: "d1", done: ["Built."], cause: causeOf(update) })]);

  expect((await list()).map((r) => [r.id, r.state])).toEqual([["u1", "running"], ["d1", "queued"], ["u2", "done"], ["d0", "failed"]]);
  // A line holds no steps, and no log.
  expect((await list()).every((r) => !r.done.length && !r.log)).toBe(true);
  expect(await one("u1")).toMatchObject({ run: { done: ["Merged it."], deploys: [{ app: "blog", run: { id: "d1", done: ["Built."], cause: { what: "the update of this instance", run: "u1" } } }] }, updates: [{ id: "u2" }] });
  expect(await one("nothing")).toBeUndefined();
});

test("an app admin sees only their own apps' runs, and what started them without a link to it", async () => {
  await queueUpdate(ctx(), "pages", "ann@example.com", { ref: "v2", commit: "2".repeat(40) });
  const [update] = await apps.updates("pages");
  for (const name of ["blog", "docs"]) await apps.enqueue({ ...newRun(name, "deploy", { kind: "prod" }, "main", "ann@example.com"), id: name, cause: causeOf(update!) });
  expect((await list(BOB)).map((r) => [r.id, r.cause])).toEqual([["blog", { what: "the update of pages" }]]);
  expect(await one("docs", BOB)).toBeUndefined();
  expect(await one(update!.id, BOB)).toBeUndefined();
  expect((await list(PLATFORM)).map((r) => r.id).sort()).toEqual([update!.id, "blog", "docs"].sort());
});

test("of the scheduled checks that found nothing only the last is listed, and saving a key only for the super admin", async () => {
  const run = (id: string, over: Partial<InstanceRun> = {}): InstanceRun => ({ id, kind: "check", ref: "", by: ITSELF, state: "done", done: [], warnings: [], queuedAt: `2027-01-05T0${id.slice(1)}:00:00Z`, ...over });
  await apps.instance.check.put("runs", [run("c1"), run("c2", { warnings: ["blog: missing"] }), run("c3", { by: "ann@example.com" }), run("c4"), run("c5")]);
  await apps.instance.token.put("runs", [run("t0", { kind: "token", by: "ann@example.com" })]);
  await apps.instance.claim.put("runs", [run("x0", { kind: "claim", by: "someone@example.com" })]);
  expect((await list(PLATFORM)).map((r) => r.id)).toEqual(["c5", "c3", "c2"]);
  expect((await list()).map((r) => r.id)).toEqual(["c5", "c3", "c2", "t0"]);
});
