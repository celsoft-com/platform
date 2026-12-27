// The admin API for Sources, the repos the instance's GitHub App manages: adopting one (cloning its
// upstream into the App's owner, or taking a repo already there as it is), updating it from its
// upstream, and removing it; plus the scheduled check for upstreams' newer versions.
// docs/design.md section 16, Sources, is the design.

import { attempt, deployEnv, github, manages, random, text, type AppContext } from "./app-routes.ts";
import type { Source, Upstream } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import { claimed } from "./complete.ts";
import { machineStep, readyMachine } from "./deploy.ts";
import { appInstallUrl, authorizeUrl, callbackUrl, checkApp, createRepo, GitHubRepo, installedOn, installUrl, parseRepo, userToken, type GitHubApp, type Repo } from "./github.ts";
import { active, Reporter, type RunRecord } from "./runs.ts";
import { ADMIN_PATH, PLATFORM_SOURCE, type InstanceRecord, type Viewer } from "./setup.ts";
import { full, gitInput, newest, queueUpdate, updateView, type UpdateView } from "./updates.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

// An upstream outside the App's owner is cloned once per instance, into <upstream>-deployed there,
// as the instance itself is into platform-deployed.
export const cloneName = (upstream: string) => `${upstream.toLowerCase()}-deployed`;

interface Held {
  by: string;
  upstream: Upstream;
}

// A Source as Sources shows it; the instance's own comes from the instance's record.
export interface SourceRow {
  name: string;
  repo: string;
  upstream?: { repo: string; ref: string; commit: string };
  available?: { ref: string; commit: string };
  cloning?: boolean;
  installed: boolean;
  apps: string[];
  instance?: boolean;
  // Its newest update, whatever came of it.
  last?: UpdateView;
}

async function last(ctx: AppContext, name: string): Promise<Pick<SourceRow, "last">> {
  const update = (await ctx.apps.updates(name)).at(-1);
  return update ? { last: await updateView(ctx, update) } : {};
}

export async function sourceRows(ctx: AppContext, record: InstanceRecord): Promise<SourceRow[]> {
  const gh = github(ctx);
  const apps = await ctx.apps.list();
  const own: SourceRow[] = record.repo
    ? [
        {
          name: record.repo.name,
          repo: `${record.repo.owner}/${record.repo.name}`,
          ...(record.source ? { upstream: { repo: `${PLATFORM_SOURCE.owner}/${PLATFORM_SOURCE.name}`, ...record.source } } : {}),
          ...(record.available ? { available: record.available } : {}),
          installed: true,
          apps: [],
          instance: true,
          ...(await last(ctx, record.repo.name)),
        },
      ]
    : [];
  const stored = await Promise.all(
    (await ctx.apps.sources()).map(async (s) => ({
      name: s.name,
      repo: `${s.repo.owner}/${s.repo.name}`,
      ...(s.upstream ? { upstream: { repo: `${s.upstream.owner}/${s.upstream.name}`, ref: s.upstream.ref, commit: s.upstream.commit } } : {}),
      ...(s.available ? { available: s.available } : {}),
      ...(s.cloning ? { cloning: true } : {}),
      installed: await new GitHubRepo(s.repo.owner, s.repo.name, gh, ctx.fetcher).installed().catch(() => false),
      apps: apps.filter((a) => a.source === s.name).map((a) => a.name),
      ...(await last(ctx, s.name)),
    })),
  );
  return [...own, ...stored.sort((a, b) => a.name.localeCompare(b.name))];
}

export async function sourceRoute(request: Request, route: string, who: Viewer, ctx: AppContext): Promise<Response> {
  const record = await claimed(ctx);
  const post = request.method === "POST";
  const body = post ? (((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>) : {};
  if (!manages(who)) return json({ error: "Only the super admin and platform admins see Sources." }, 403);
  const adopts = who.role === "super";

  if (route === "" && !post) return json({ sources: await sourceRows(ctx, record), canAdopt: adopts, owner: github(ctx)?.owner ?? "", now: new Date().toISOString() });
  // Read often while an update is under way, so it asks GitHub nothing.
  if (!post && (route === record.repo?.name || (await ctx.apps.source(route)))) {
    const updates = await ctx.apps.updates(route);
    return json({ runs: await Promise.all(updates.reverse().map((u) => updateView(ctx, u))), now: new Date().toISOString() });
  }
  if (!post) return json({ error: "Not found." }, 404);

  const superOnly = (what: string) => json({ error: `Only the super admin ${what}.` }, 403);
  if (route === "inspect") return adopts ? attempt(async () => inspect(ctx, record, text(body.repo))) : superOnly("adopts Sources");
  if (route === "adopt") return adopts ? attempt((done) => adopt(ctx, record, who, text(body.repo), done)) : superOnly("adopts Sources");
  if (route === "authorized") return adopts ? attempt((done) => authorized(ctx, record, who, text(body.code), text(body.state), done)) : superOnly("adopts Sources");

  const [name = "", action = ""] = route.split("/");
  if (record.repo && name === record.repo.name) {
    if (action !== "update") return json({ error: "This instance's own Source is never removed." }, 400);
    if (!adopts) return superOnly("updates this instance");
    if (who.agent) {
      const page = `https://${ctx.self.host}${ADMIN_PATH}/sources`;
      return json({ done: [], error: `An agent never updates the instance's own code; the super admin does that signed in, on ${page}.`, page }, 403);
    }
    return attempt((done) => instanceUpdate(ctx, record, who, done));
  }
  const source = await ctx.apps.source(name);
  if (!source) return json({ error: "No such Source." }, 404);
  switch (action) {
    case "update":
      return attempt((done) => update(ctx, who, source, done));
    case "clone":
      return adopts ? attempt((done) => cloneInto(ctx, record, who, source, done)) : superOnly("clones a Source again");
    case "remove":
      return adopts ? attempt((done) => removeSource(ctx, source, done)) : superOnly("removes Sources");
  }
  return json({ error: "Not found." }, 404);
}

function gitHubApp(ctx: AppContext): GitHubApp {
  const gh = github(ctx);
  if (!gh) throw new SetupError("This instance has no GitHub App yet; create it first.");
  return gh;
}

// What adopting a repo makes: a clone of an upstream outside the App's owner, or the repo itself when it is there.
async function inspect(ctx: AppContext, record: InstanceRecord, input: string) {
  const parsed = parseRepo(input);
  if (!parsed) throw new SetupError("Enter a GitHub repo, like celsoft-com/pages or its link.");
  const gh = gitHubApp(ctx);
  const upstream = new GitHubRepo(parsed.owner, parsed.name, gh, ctx.fetcher);
  const repo = await upstream.repo();
  const clone = repo.owner.toLowerCase() !== gh.owner.toLowerCase();
  const name = clone ? cloneName(repo.name) : repo.name.toLowerCase();
  const installed = clone ? false : await upstream.installed();
  await refuseTaken(ctx, record, repo, name, clone);
  return {
    repo: { owner: repo.owner, name: repo.name, private: repo.private, defaultBranch: repo.defaultBranch },
    release: await upstream.latestRelease(),
    clone,
    into: `${gh.owner}/${clone ? name : repo.name}`,
    installed,
    ...(!clone && !installed ? { installUrl: installUrl(gh, repo) } : {}),
  };
}

// A Source by the same name, the instance's own repo, and a second Source of the same upstream are refused.
async function refuseTaken(ctx: AppContext, record: InstanceRecord, repo: Repo, name: string, clone: boolean) {
  const full = `${repo.owner}/${repo.name}`;
  if (record.repo && record.repo.name.toLowerCase() === name) throw new SetupError(`${record.repo.owner}/${record.repo.name} is this instance's own Source.`);
  const sources = await ctx.apps.sources();
  if (sources.some((s) => s.name === name)) throw new SetupError(`${name} is already a Source.`);
  const same = clone && sources.find((s) => s.upstream && `${s.upstream.owner}/${s.upstream.name}`.toLowerCase() === full.toLowerCase());
  if (same) throw new SetupError(`${full} is already the upstream of the Source ${same.name}; add apps from that one.`);
}

// Adopting checks everything, then, for an upstream outside the App's owner, sends the super admin to
// GitHub to let the instance make the Source's repo as them; GitHub's answer finishes it.
async function adopt(ctx: AppContext, record: InstanceRecord, who: Viewer, input: string, done: string[]) {
  const parsed = parseRepo(input);
  if (!parsed) throw new SetupError("Enter a GitHub repo, like celsoft-com/pages or its link.");
  const gh = gitHubApp(ctx);
  const upstream = new GitHubRepo(parsed.owner, parsed.name, gh, ctx.fetcher);
  const repo = await upstream.repo();
  const clone = repo.owner.toLowerCase() !== gh.owner.toLowerCase();
  const name = clone ? cloneName(repo.name) : repo.name.toLowerCase();
  await refuseTaken(ctx, record, repo, name, clone);

  if (!clone) {
    if (!(await upstream.installed())) throw new SetupError(`The instance's GitHub App is not on ${repo.owner}/${repo.name}; install it there first.`);
    await ctx.apps.putSource({ name, repo, addedBy: who.email, addedAt: new Date().toISOString() });
    done.push(`Adopted ${repo.owner}/${repo.name} as it is; add apps from it.`);
    return { name };
  }
  // GitHub puts a repo the app makes as the admin only on an installation the app already has there.
  if (!(await installedOn(gh, gh.owner, ctx.fetcher))) throw new SetupError(`The instance's GitHub App is not installed on ${gh.owner}, so it could not reach a repo made there; install it from Settings, GitHub.`);
  if (await new GitHubRepo(gh.owner, name, gh, ctx.fetcher).repo().then(() => true, () => false)) {
    throw new SetupError(`${gh.owner}/${name} already exists on GitHub, and no Source names it; adopt that repo itself, or remove it from GitHub.`);
  }
  const state = random(16);
  const held: Held = { by: who.email, upstream: { owner: repo.owner, name: repo.name, ...(await newest(upstream)) } };
  await ctx.apps.hold(state, held);
  done.push(`GitHub asks you to let the instance make ${gh.owner}/${name} as you, once.`);
  return { name, authorize: authorizeUrl(gh, ctx.self.host, state) };
}

// GitHub's answer: the Source's repo is made as the super admin, the App put on it, and the upstream cloned into it.
async function authorized(ctx: AppContext, record: InstanceRecord, who: Viewer, code: string, state: string, done: string[]) {
  const held = (await ctx.apps.take(state)) as Held | undefined;
  if (!held || held.by !== who.email) throw new SetupError("This answer from GitHub is not for an Adopt you started, or it is over an hour old; adopt the Source again.");
  const gh = gitHubApp(ctx);
  const name = cloneName(held.upstream.name);
  if (await ctx.apps.source(name)) throw new SetupError(`${name} is already a Source.`);
  const token = await userToken(gh, code, ctx.fetcher);
  const repo = await createRepo(gh, token, name, `${name}, cloned from ${held.upstream.owner}/${held.upstream.name}; managed by the Platform Instance at ${ctx.self.host}.`, ctx.fetcher);
  done.push(`Made ${repo.owner}/${repo.name}, private, with the instance's GitHub App on it.`);
  const source: Source = { name, repo, upstream: held.upstream, cloning: { ref: held.upstream.ref, commit: held.upstream.commit, author: who.email }, addedBy: who.email, addedAt: new Date().toISOString() };
  await ctx.apps.putSource(source);
  await cloneInto(ctx, record, who, source, done);
  return { name };
}

// Clones the upstream into the Source's new repo; a clone that fails stays to be made again.
async function cloneInto(ctx: AppContext, record: InstanceRecord, who: Viewer, source: Source, done: string[]) {
  if (!source.cloning || !source.upstream) throw new SetupError(`${source.name} is cloned already.`);
  const { ref, commit } = source.cloning;
  const env = deployEnv(ctx, record, ctx.self.host, {});
  const machine = env.builder(`git-${source.repo.name}-${Date.now().toString(36)}`);
  try {
    const say = new Reporter({ done: [], warnings: [] } as unknown as RunRecord, async () => {});
    if (await readyMachine(env, machine, say, {}, "clone it again")) throw new SetupError("The instance was just updated, and Cloudflare is still bringing its new build machine; clone it again in a few minutes.");
    await machineStep(machine, {}, "Cloning", "/git/clone", await gitInput(ctx, { from: source.upstream, into: source.repo, found: { ref, commit }, by: who.email }));
  } finally {
    await machine.destroy().catch(() => undefined);
  }
  await ctx.apps.patchSource(source.name, { cloning: undefined, upstream: { ...source.upstream, ref, commit } });
  done.push(`Cloned ${source.upstream.owner}/${source.upstream.name} at ${ref} into ${source.repo.owner}/${source.repo.name}; add apps from it.`);
}

// Queues an update of the Source; the run says how it goes, to each app's deploy.
async function update(ctx: AppContext, who: Viewer, source: Source, done: string[]) {
  if (source.cloning) throw new SetupError(`${full(source.repo)} is not cloned yet; clone it again first.`);
  if (!source.upstream) throw new SetupError(`${source.name} was adopted as it is, so it has no upstream to update from.`);
  return queued(await queueUpdate(ctx, source.name, who.email, (source.available ?? source.upstream).ref, false), done);
}

// Queues an update of the instance to the platform's newest version, which Workers Builds deploys.
async function instanceUpdate(ctx: AppContext, record: InstanceRecord, who: Viewer, done: string[]) {
  if (!record.repo) throw new SetupError("Install the instance's GitHub App on its repo first.");
  return queued(await queueUpdate(ctx, record.repo.name, who.email, (record.available ?? record.source)?.ref ?? "", true), done);
}

function queued({ update, already }: Awaited<ReturnType<typeof queueUpdate>>, done: string[]) {
  done.push(already ? `${update.source} is being updated already, by ${update.by}.` : `Queued an update of ${update.source}.`);
  return { run: update.id };
}

async function removeSource(ctx: AppContext, source: Source, done: string[]) {
  const apps = (await ctx.apps.list()).filter((a) => a.source === source.name).map((a) => a.name);
  if (apps.length) throw new SetupError(`${apps.join(", ")} ${apps.length === 1 ? "deploys" : "deploy"} ${source.name}; remove ${apps.length === 1 ? "that app" : "those apps"} first.`);
  if (active((await ctx.apps.updates(source.name)).at(-1))) throw new SetupError(`${source.name} is being updated; remove it once that ends.`);
  await ctx.apps.forgetUpdates(source.name);
  await ctx.apps.deleteSource(source.name);
  done.push(`The instance no longer manages ${source.repo.owner}/${source.repo.name}; the repo stays on GitHub.`);
}

// The scheduled check: each upstream's newest version, the instance's own included, shown as waiting until someone updates.
export async function checkUpdates(ctx: AppContext): Promise<void> {
  const gh = github(ctx);
  const failed: string[] = [];
  const missed = (what: string, error: unknown) => failed.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  for (const source of await ctx.apps.sources()) {
    if (!source.upstream || source.cloning) continue;
    try {
      const found = await newest(new GitHubRepo(source.upstream.owner, source.upstream.name, gh, ctx.fetcher));
      if (found.commit !== source.upstream.commit && found.commit !== source.available?.commit) await ctx.apps.patchSource(source.name, { available: found });
    } catch (error) {
      missed(full(source.upstream), error);
    }
  }
  try {
    const record = await ctx.store.get();
    const found = record?.repo && (await newest(new GitHubRepo(PLATFORM_SOURCE.owner, PLATFORM_SOURCE.name, gh, ctx.fetcher)));
    if (found && found.commit !== record.source?.commit && found.commit !== record.available?.commit) await ctx.store.change({ kind: "set", fields: { available: found } });
  } catch (error) {
    missed(full(PLATFORM_SOURCE), error);
  }
  if (failed.length) throw new SetupError(failed.join(" "));
}

// Settings, GitHub: the App, where it is installed, and the Sources it manages; only the super admin sees it.
export async function instanceView(ctx: AppContext, record: InstanceRecord) {
  const gh = github(ctx);
  let check: Awaited<ReturnType<typeof checkApp>> | { error: string } | undefined;
  if (gh) check = await checkApp(gh, ctx.fetcher).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
  return {
    repo: record.repo ? `${record.repo.owner}/${record.repo.name}` : "",
    suggested: gh ? `${gh.owner}/${record.script}` : "",
    install: appInstallUrl({ slug: record.setup!.github!.slug }, record.setup!.github!.ownerId),
    github: { check, callback: callbackUrl(ctx.self.host) },
  };
}
