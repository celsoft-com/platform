// The admin API for Sources, the repos the instance's GitHub App manages: adopting one (cloning its
// upstream into the App's owner, or taking a repo already there as it is), updating it from its
// upstream, and removing it.
// docs/design.md section 16, Sources, is the design.

import { attempt, github, manages, random, text, type AppContext } from "./app-routes.ts";
import type { Source, Upstream } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import { claimed } from "./complete.ts";
import { appInstallUrl, authorizeUrl, callbackUrl, checkApp, createRepo, GitHubRepo, installedOn, installUrl, parseRepo, userToken, type GitHubApp, type Repo } from "./github.ts";
import { line } from "./run-list.ts";
import { active } from "./runs.ts";
import { ADMIN_PATH, PLATFORM_SOURCE, type InstanceRecord, type Viewer } from "./setup.ts";
import { around, full, newestRelease, queueClone, queueUpdate, updateView, type UpdateView, type Version } from "./updates.ts";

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
  unreleased?: true;
  cloning?: boolean;
  installed: boolean;
  apps: string[];
  instance?: boolean;
  // Its newest update, whatever came of it.
  last?: UpdateView;
}

// What the instance's update starts after, and what is queued behind it, each a line that opens its run.
async function queue(ctx: AppContext, record: InstanceRecord) {
  const { first, after } = await around(ctx, record);
  return { first: first.map(line), after: after.map(line) };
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
      ...(s.unreleased ? { unreleased: true as const } : {}),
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

  if (route === "" && !post) return json({ sources: await sourceRows(ctx, record), look: (await ctx.apps.instanceRuns("look")).at(-1), queue: await queue(ctx, record), canAdopt: adopts, owner: github(ctx)?.owner ?? "", now: new Date().toISOString() });
  // Read often while an update is under way, so it asks GitHub nothing.
  if (!post && (route === record.repo?.name || (await ctx.apps.source(route)))) {
    const updates = await ctx.apps.updates(route);
    return json({ runs: await Promise.all(updates.reverse().map((u) => updateView(ctx, u))), ...(route === record.repo?.name ? { queue: await queue(ctx, record) } : {}), now: new Date().toISOString() });
  }
  if (!post) return route.endsWith("/changes") ? attempt(async () => changes(ctx, record, route.slice(0, -"/changes".length))) : json({ error: "Not found." }, 404);

  const superOnly = (what: string) => json({ error: `Only the super admin ${what}.` }, 403);
  if (route === "inspect") return adopts ? attempt(async () => inspect(ctx, record, text(body.repo))) : superOnly("adopts Sources");
  if (route === "adopt") return adopts ? attempt((done) => adopt(ctx, record, who, text(body.repo), done)) : superOnly("adopts Sources");
  if (route === "authorized") return adopts ? attempt((done) => authorized(ctx, who, text(body.code), text(body.state), done)) : superOnly("adopts Sources");

  const [name = "", action = ""] = route.split("/");
  if (record.repo && name === record.repo.name) {
    if (!["update", "stop", "ahead"].includes(action)) return json({ error: "This instance's own Source is never removed." }, 400);
    if (!adopts) return superOnly("updates this instance");
    if (who.agent) {
      const page = `https://${ctx.self.host}${ADMIN_PATH}/sources`;
      return json({ done: [], error: `An agent never updates the instance's own code; the super admin does that signed in, on ${page}.`, page }, 403);
    }
    if (action === "ahead") return attempt((done) => goAhead(ctx, name, text(body.run), who.email, done));
    return attempt((done) => (action === "stop" ? stopSourceUpdate(ctx, name, text(body.run), who.email, done) : instanceUpdate(ctx, record, who, text(body.commit), body.sources, done)));
  }
  const source = await ctx.apps.source(name);
  if (!source) return json({ error: "No such Source." }, 404);
  switch (action) {
    case "update":
      return attempt((done) => update(ctx, who, source, text(body.commit), done));
    case "stop":
      return attempt((done) => stopSourceUpdate(ctx, source.name, text(body.run), who.email, done));
    case "clone":
      return adopts ? attempt((done) => clone(ctx, who, source, done)) : superOnly("clones a Source again");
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
  const held: Held = { by: who.email, upstream: { owner: repo.owner, name: repo.name, ...((await newestRelease(upstream)) ?? { ref: repo.defaultBranch, commit: await upstream.commit(repo.defaultBranch) }) } };
  await ctx.apps.hold(state, held);
  done.push(`GitHub asks you to let the instance make ${gh.owner}/${name} as you, once.`);
  return { name, authorize: authorizeUrl(gh, ctx.self.host, state) };
}

// GitHub's answer: the Source's repo is made as the super admin, and the clone of its upstream into it is queued.
async function authorized(ctx: AppContext, who: Viewer, code: string, state: string, done: string[]) {
  const held = (await ctx.apps.take(state)) as Held | undefined;
  if (!held || held.by !== who.email) throw new SetupError("This answer from GitHub is not for an Adopt you started, or it is over an hour old; adopt the Source again.");
  const gh = gitHubApp(ctx);
  const name = cloneName(held.upstream.name);
  if (await ctx.apps.source(name)) throw new SetupError(`${name} is already a Source.`);
  const token = await userToken(gh, code, ctx.fetcher);
  const repo = await createRepo(gh, token, name, `${name}, cloned from ${held.upstream.owner}/${held.upstream.name}; managed by the Platform Instance at ${ctx.self.host}.`, ctx.fetcher);
  done.push(`Made ${repo.owner}/${repo.name}, private.`);
  const source: Source = { name, repo, upstream: held.upstream, cloning: { ref: held.upstream.ref, commit: held.upstream.commit, author: who.email }, addedBy: who.email, addedAt: new Date().toISOString() };
  await ctx.apps.putSource(source);
  return { name, ...(await clone(ctx, who, source, done)) };
}

// Queues the clone of the upstream into the Source's new repo; one that fails stays to be made again.
async function clone(ctx: AppContext, who: Viewer, source: Source, done: string[]) {
  const { update, already } = await queueClone(ctx, source, who.email);
  done.push(already ? `${source.name} is being cloned already, by ${update.by}.` : `Queued the clone of ${full(source.upstream!)} into ${full(source.repo)}.`);
  return { run: update.id };
}

// What the release waiting on a Source brings, commit by commit, for whoever decides on it. The instance's
// own comes with those of the Sources waiting too, which its update brings in.
async function changes(ctx: AppContext, record: InstanceRecord, name: string) {
  const gh = github(ctx);
  const sources = await ctx.apps.sources();
  const brought = async (source: string, upstream: { owner: string; name: string }, from: Version, to: Version) => ({ source, upstream: full(upstream), from, to, ...(await new GitHubRepo(upstream.owner, upstream.name, gh, ctx.fetcher).since(from.commit, to.commit)) });
  const waiting = (list: Source[]) => list.flatMap((s) => (s.upstream && s.available && !s.cloning ? [brought(s.name, s.upstream, { ref: s.upstream.ref, commit: s.upstream.commit }, s.available)] : []));
  if (name !== record.repo?.name) {
    const source = sources.find((s) => s.name === name);
    if (!source) throw new SetupError("No such Source.");
    return { changes: await Promise.all(waiting([source])) };
  }
  if (!record.available) return { changes: [] };
  if (!record.source) throw new SetupError("This instance does not know yet which version it was made from; look again for newer versions, which finds that out.");
  return { first: (await around(ctx, record)).first.map(line), changes: await Promise.all([brought(name, PLATFORM_SOURCE, record.source, record.available), ...waiting(sources)]) };
}

// The release an update merges: the one waiting, named by its commit by whoever was shown what it brings.
// Without a name it is a try again, of what the last one was to merge, or has merged already.
async function shown(ctx: AppContext, name: string, taken: Version | undefined, available: Version | undefined, commit: string): Promise<Version> {
  if (commit) {
    const found = [available, taken].find((v) => v?.commit === commit);
    if (found) return { ref: found.ref, commit };
    throw new SetupError(`${commit.slice(0, 7)} is not the release waiting on ${name}${available ? `, which is ${available.ref} (${available.commit.slice(0, 7)}); look at what that changes first` : "; none is waiting"}.`);
  }
  const last = (await ctx.apps.updates(name)).at(-1);
  if (last?.state === "failed" && last.to) return last.to;
  if (taken && (!available || (last?.state === "failed" && (last.commit ?? last.again)))) return { ref: taken.ref, commit: taken.commit };
  throw new SetupError(available ? `${available.ref} is waiting on ${name}. Reload Sources and press Update there to see what it changes first; an agent looks at that, then updates to it by its commit, ${available.commit}.` : `No release is waiting on ${name}.`);
}

// Queues an update of the Source; the run says how it goes, to each app's deploy.
async function update(ctx: AppContext, who: Viewer, source: Source, commit: string, done: string[]) {
  if (source.cloning) throw new SetupError(`${full(source.repo)} is not cloned yet; clone it again first.`);
  if (!source.upstream) throw new SetupError(`${source.name} was adopted as it is, so it has no upstream to update from.`);
  return queued(await queueUpdate(ctx, source.name, who.email, await shown(ctx, source.name, source.upstream, source.available, commit)), done);
}

// Queues an update of the instance to the platform's waiting release, which Workers Builds deploys, and with
// it the Sources' whose changes were shown beside its own.
async function instanceUpdate(ctx: AppContext, record: InstanceRecord, who: Viewer, commit: string, sources: unknown, done: string[]) {
  if (!record.repo) throw new SetupError("Install the instance's GitHub App on its repo first.");
  const to = await shown(ctx, record.repo.name, record.source, record.available, commit);
  const last = (await ctx.apps.updates(record.repo.name)).at(-1);
  // A try again brings what the last one was to.
  const bring: Record<string, Version> = !commit && last?.state === "failed" ? { ...last.bring } : {};
  for (const [name, at] of Object.entries((sources ?? {}) as Record<string, unknown>)) {
    const source = await ctx.apps.source(name);
    if (!source) throw new SetupError(`No such Source: ${name}.`);
    bring[name] = await shown(ctx, name, source.upstream, source.available, text(at) || "none");
  }
  return queued(await queueUpdate(ctx, record.repo.name, who.email, to, { instance: true, bring }), done);
}

function queued({ update, already }: Awaited<ReturnType<typeof queueUpdate>>, done: string[]) {
  done.push(already ? `${update.source} is being updated already, by ${update.by}.` : `Queued an update of ${update.source}.`);
  return { run: update.id };
}

// Stops an update of a Source, or of the instance; what it merged stays merged.
async function stopSourceUpdate(ctx: AppContext, source: string, run: string, by: string, done: string[]) {
  const answer = await ctx.apps.stopUpdate(source, run, by);
  if (answer === "none") throw new SetupError(`${source} has no such update.`);
  if (answer === "ended") throw new SetupError("This update has ended already.");
  if (answer === "changing") throw new SetupError("A clone goes on to its end; it changes nothing that is live.");
  done.push(answer === "stopped" ? "Stopped: it was still queued, so it never ran." : "Stopping it once the step under way ends, with the deploys it started that have not begun to change their app.");
  return { run };
}

// Has the instance's update start though other runs go on, which its restart then cuts off.
async function goAhead(ctx: AppContext, source: string, run: string, by: string, done: string[]) {
  if (!(await ctx.apps.goAhead(source, run, by))) throw new SetupError("This update has ended already.");
  done.push("It waits for nothing more; what is running goes on by itself once the new version runs.");
  return { run };
}

async function removeSource(ctx: AppContext, source: Source, done: string[]) {
  const apps = (await ctx.apps.list()).filter((a) => a.source === source.name).map((a) => a.name);
  if (apps.length) throw new SetupError(`${apps.join(", ")} ${apps.length === 1 ? "deploys" : "deploy"} ${source.name}; remove ${apps.length === 1 ? "that app" : "those apps"} first.`);
  const last = (await ctx.apps.updates(source.name)).at(-1);
  if (active(last)) throw new SetupError(`${source.name} is being ${last!.clone ? "cloned" : "updated"}; remove it once that ends.`);
  await ctx.apps.forgetUpdates(source.name);
  await ctx.apps.deleteSource(source.name);
  done.push(`The instance no longer manages ${source.repo.owner}/${source.repo.name}; the repo stays on GitHub.`);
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
