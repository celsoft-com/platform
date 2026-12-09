// The admin API for apps: adding one from its repo, its page, deploying it, its secrets and its
// removal, each scoped to who is asking; and the GitHub events and checks that deploy apps by themselves.

import { APP_NAME, CONFIG_FILE, HOSTNAME, names, needs, readConfig, zoneFor, type App, type Upstream } from "./apps.ts";
import { Cloudflare, SetupError } from "./cloudflare.ts";
import { claimed, stored, syncAccess, type Context } from "./complete.ts";
import { machineProblem } from "./machine.ts";
import { machineStep, remove, type Builder, type DeployEnv, type Merge, type Run } from "./deploy.ts";
import { appInstallUrl, authorizeUrl, callbackUrl, checkApp, createRepo, installedOn, installUrl, parseRepo, Source, userToken, type GitHubApp } from "./github.ts";
import { Neon } from "./neon.ts";
import { Resend } from "./resend.ts";
import { EMAIL, PLATFORM_SOURCE, type InstanceRecord, type Viewer } from "./setup.ts";

export interface AppContext extends Context {
  builder?: (run: string) => Builder;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

const github = (ctx: Context): GitHubApp | undefined => (ctx.secrets.GITHUB_APP ? (JSON.parse(ctx.secrets.GITHUB_APP) as GitHubApp) : undefined);

export function deployEnv(ctx: AppContext, record: InstanceRecord, host: string, appSecrets: Record<string, string>): DeployEnv {
  const { secrets, fetcher } = ctx;
  if (!secrets.CLOUDFLARE_API_TOKEN) throw new SetupError("This instance has no Cloudflare token; the super admin adds it in Settings.");
  return {
    account: record.account,
    script: record.script,
    host,
    cf: new Cloudflare(secrets.CLOUDFLARE_API_TOKEN, fetcher, true),
    ...(secrets.NEON_API_KEY ? { neon: new Neon(secrets.NEON_API_KEY, fetcher) } : {}),
    ...(secrets.RESEND_API_KEY ? { resend: new Resend(secrets.RESEND_API_KEY, fetcher) } : {}),
    ...(github(ctx) ? { github: github(ctx)! } : {}),
    builder: ctx.builder ?? (() => ({ fetch: async () => Response.json({ error: "no build machine" }, { status: 500 }), destroy: async () => {} })),
    appSecrets,
    owned: { has: (r) => ctx.apps.owns(r), set: (r, owned) => ctx.apps.own(r, owned) },
    apps: () => ctx.apps.list(),
    sender: {
      get: async () => (await ctx.store.get())?.sender,
      set: async (sender) => {
        const { sender: _old, ...rest } = (await ctx.store.get())!;
        await ctx.store.put(sender ? { ...rest, sender } : rest);
      },
    },
    fetcher,
    now: () => new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  };
}

const random = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

export function newRun(app: string, kind: Run["kind"], target: Run["target"], ref: string, by: string, commit?: string, merge?: Merge): Run {
  const id = `${Date.now().toString(36)}-${random(4)}`;
  return { id, app, kind, target, ref, ...(commit ? { commit } : {}), ...(merge ? { merge } : {}), by, state: "queued", done: [], warnings: [], queuedAt: new Date().toISOString() };
}

const sees = (who: Viewer, app: App) => who.role !== "app" || app.admins.includes(who.email);
const manages = (who: Viewer) => who.role !== "app";

async function attempt(step: (done: string[]) => Promise<unknown>): Promise<Response> {
  const done: string[] = [];
  try {
    const extra = await step(done);
    return json({ done, ...(extra && typeof extra === "object" ? extra : {}) });
  } catch (error) {
    if (error instanceof SetupError) return json({ done, error: error.message, ...(error instanceof TakeOver ? { takeOver: error.worker } : {}) }, 400);
    console.error(error);
    return json({ done, error: `Something went wrong that the instance did not expect: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}` }, 400);
  }
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function emails(value: unknown): string[] {
  const list = (Array.isArray(value) ? value.map(String) : text(value).split(/[\s,]+/)).map((e) => e.trim().toLowerCase()).filter(Boolean);
  const bad = list.filter((e) => !EMAIL.test(e));
  if (bad.length) throw new SetupError(`Not valid email addresses: ${bad.join(", ")}.`);
  return [...new Set(list)];
}

function build(value: unknown): App["build"] {
  const input = (value ?? {}) as Record<string, unknown>;
  const out: App["build"] = {};
  for (const key of ["install", "build", "test"] as const) if (typeof input[key] === "string") out[key] = (input[key] as string).trim();
  return out;
}

// A source's newest version: its latest release, or its default branch if it makes none.
export async function newest(source: Source): Promise<{ ref: string; commit: string }> {
  const ref = (await source.latestRelease()) ?? (await source.repo()).defaultBranch;
  return { ref, commit: await source.commit(ref) };
}

// An app's repo is its own clone of its source, in the instance's owner; a repo already there is used as it is.
const clones = (gh: GitHubApp | undefined, owner: string) => !gh || gh.owner.toLowerCase() !== owner.toLowerCase();

// A source is cloned once per instance, into <source>-deployed in the GitHub App's owner, as the
// instance itself is into platform-deployed; every app added from that source deploys that one clone.
export const cloneName = (source: string) => `${source.toLowerCase()}-deployed`;

// The clone an earlier app already made of this source, and the source it tracks.
async function existingClone(ctx: AppContext, gh: GitHubApp, source: { owner: string; name: string }): Promise<App | undefined> {
  const name = cloneName(source.name).toLowerCase();
  const same = (s?: { owner: string; name: string }) => s?.owner.toLowerCase() === source.owner.toLowerCase() && s?.name.toLowerCase() === source.name.toLowerCase();
  return (await ctx.apps.list()).find((a) => a.repo.owner.toLowerCase() === gh.owner.toLowerCase() && a.repo.name.toLowerCase() === name && (same(a.source) || same(a.cloning?.source)));
}

interface Held {
  by: string;
  app: Omit<App, "repo" | "addedAt">;
  source: Upstream;
}

export async function appRoute(request: Request, route: string, who: Viewer, ctx: AppContext): Promise<Response> {
  const record = await claimed(ctx);
  const body = request.method === "POST" ? (((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>) : {};
  const post = request.method === "POST";

  if (route === "" && !post) {
    const apps = (await ctx.apps.list()).filter((a) => sees(who, a));
    const rows = await Promise.all(apps.map(async (a) => ({ ...summary(a), last: (await ctx.apps.runs(a.name)).at(-1) })));
    return json({ apps: rows, canAdd: manages(who) });
  }

  if (route === "inspect" && post) {
    if (!manages(who)) return json({ error: "Only platform admins add apps." }, 403);
    return attempt(async () => inspect(ctx, record, text(body.repo), text(body.dir)));
  }

  if (route === "add" && post) {
    if (!manages(who)) return json({ error: "Only platform admins add apps." }, 403);
    return attempt((done) => add(ctx, record, who, body, done));
  }

  if (route === "authorized" && post) {
    if (!manages(who)) return json({ error: "Only platform admins add apps." }, 403);
    return attempt((done) => authorized(ctx, record, who, text(body.code), text(body.state), done));
  }

  const [name = "", action = ""] = route.split("/");
  const app = await ctx.apps.get(name);
  if (!app || !sees(who, app)) return json({ error: "No such app." }, 404);

  if (action === "" && !post) {
    const declared = await ctx.apps.secrets(app.name);
    const source = new Source(app.repo.owner, app.repo.name, github(ctx), ctx.fetcher);
    let secretNames: string[] = Object.keys(declared);
    let installed = false;
    try {
      installed = await source.installed();
      const textAt = await source.file(app.dir ? `${app.dir}/${CONFIG_FILE}` : CONFIG_FILE, app.deployed?.commit ?? app.repo.defaultBranch);
      if (textAt) secretNames = [...new Set([...readConfig(textAt, app.name, app.address).features.secrets, ...secretNames])];
    } catch {
      // The page still shows what it has.
    }
    const gh = github(ctx);
    return json({
      app: summary(app),
      email: { from: app.sending, own: app.ownDomain === true, sender: record.sender?.app === app.name },
      admins: app.admins,
      build: app.build,
      runs: (await ctx.apps.runs(app.name)).slice().reverse(),
      // Write-only: only whether each is set.
      secrets: secretNames.map((s) => ({ name: s, set: Boolean(declared[s]) })),
      installed,
      ...(gh && !installed ? { installUrl: installUrl(gh, app.repo) } : {}),
      canManage: manages(who),
    });
  }
  if (!post) return json({ error: "Not found." }, 404);

  switch (action) {
    case "deploy":
      return attempt(async (done) => {
        // A clone that failed is made again first.
        const merge: Merge | undefined = app.cloning ? { ...app.cloning, clone: true, author: who.email } : undefined;
        await ctx.apps.enqueue(newRun(app.name, "deploy", { kind: "prod" }, merge?.ref ?? app.repo.defaultBranch, who.email, undefined, merge), ctx.self.host);
        done.push(merge ? `Queued cloning ${merge.source.owner}/${merge.source.name} ${merge.ref} into ${app.repo.owner}/${app.repo.name} again, then a deploy.` : `Queued a deploy of ${app.repo.defaultBranch}.`);
      });
    case "update":
      return attempt(async (done) => {
        if (!app.source || !app.available) throw new SetupError(`${app.name} has no update waiting.`);
        const merge: Merge = { source: { owner: app.source.owner, name: app.source.name }, ref: app.available.ref, commit: app.available.commit, clone: false, author: who.email };
        await ctx.apps.enqueue(newRun(app.name, "deploy", { kind: "prod" }, app.available.ref, who.email, undefined, merge), ctx.self.host);
        done.push(`Queued merging ${app.source.owner}/${app.source.name} ${app.available.ref} into ${app.repo.owner}/${app.repo.name}, then a deploy.`);
      });
    case "settings":
      return attempt(async (done) => {
        const patch: Partial<App> = {};
        if (body.build !== undefined) patch.build = build(body.build);
        if (body.admins !== undefined) {
          if (!manages(who)) throw new SetupError("Only platform admins change who administers an app.");
          patch.admins = emails(body.admins);
        }
        const ownDomain = body.ownDomain === undefined ? app.ownDomain === true : body.ownDomain === true;
        if (ownDomain !== (app.ownDomain === true)) {
          if (!manages(who)) throw new SetupError("Only platform admins choose where an app sends email from.");
          patch.ownDomain = ownDomain || undefined;
        }
        const address = body.address === undefined ? app.address : text(body.address).toLowerCase();
        if (address !== app.address) {
          if (!manages(who)) throw new SetupError("Only platform admins change an app's address.");
          const zone = await checkNewAddress(ctx, record, address, app.name);
          const others = await servedBy(ctx, record, address, app.name);
          if (others.length > 1) throw new SetupError(`${address} is served now by the Workers ${others.join(", ")}, outside this instance; remove it from them first.`);
          const [other] = others;
          if (other && body.takeOver !== other) {
            throw new TakeOver(other, `${address} is served now by the Worker ${other}, outside this instance. Moving ${app.name} there takes the address over: ${other} stops serving it once ${app.name} is deployed, and nothing else of ${other} changes.`);
          }
          Object.assign(patch, { address, zone: { id: zone.id, name: zone.name }, moved: [...(app.moved ?? []).filter((m) => m.address !== address), { address: app.address, zone: app.zone }], ...(other ? { takeOver: other } : {}) });
        }
        await ctx.apps.patch(app.name, patch);
        if (patch.admins) {
          await syncAccess(ctx, record);
          done.push(patch.admins.length ? `${patch.admins.join(", ")} administer ${app.name}.` : `${app.name} has no app admins.`);
        }
        if (patch.address) {
          await ctx.apps.enqueue(newRun(app.name, "deploy", { kind: "prod" }, app.repo.defaultBranch, who.email), ctx.self.host);
          done.push(`Queued a deploy that moves ${app.name} from ${app.address} to ${address}.`);
        } else if ("ownDomain" in patch && app.deployed) {
          await ctx.apps.enqueue(newRun(app.name, "deploy", { kind: "prod" }, app.repo.defaultBranch, who.email), ctx.self.host);
          done.push(`Queued a deploy that sends ${app.name}'s email from ${ownDomain ? "its own address" : "the default sender's domain"}.`);
        }
        done.push("Saved.");
      });
    case "secret":
      return attempt(async (done) => {
        const key = text(body.key);
        if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new SetupError("A secret's name is UPPER_SNAKE_CASE.");
        const value = typeof body.value === "string" ? body.value : "";
        if (!value) throw new SetupError("Paste the secret's value.");
        await ctx.apps.setSecret(app.name, key, value);
        done.push(`Saved ${key}; the next deploy gives it to the app.`);
      });
    case "remove":
      return attempt(async (done) => {
        if (!manages(who)) throw new SetupError("Only platform admins remove apps.");
        if (text(body.confirm) !== app.name) throw new SetupError(`Type ${app.name} to confirm.`);
        await remove(deployEnv(ctx, record, ctx.self.host, {}), app, body.data === true, done);
        await ctx.apps.delete(app.name);
        await syncAccess(ctx, record);
        done.push(`Removed ${app.name}.`);
      });
  }
  return json({ error: "Not found." }, 404);
}

// Settings, Email: the app every other sends from. One already sending from its own address takes the
// part at once; another first deploys to make its sending domain, and apps keep the old one meanwhile.
export async function nominate(ctx: AppContext, who: Viewer, name: string, done: string[]): Promise<void> {
  const record = await claimed(ctx);
  const app = await ctx.apps.get(name);
  if (!app?.sending) throw new SetupError(`${name} has not deployed with email, so it cannot be the default sender yet.`);
  if (record.sender?.app === name) return void done.push(`${name} is already the default sender.`);
  const ready = app.sending === app.address;
  const sender = { app: name, domain: ready ? app.address : (record.sender?.domain ?? app.sending) };
  await ctx.store.put({ ...record, sender });
  if (ready) return void done.push(`${name} is the default sender; other apps send from ${app.address}, each from its next deploy.`);
  await ctx.apps.enqueue(newRun(name, "deploy", { kind: "prod" }, app.repo.defaultBranch, who.email), ctx.self.host);
  done.push(`${name} is the default sender. Queued a deploy that makes its sending domain ${app.address}; apps send from ${sender.domain} until then, and switch on their next deploy.`);
}

// The apps that could be the default sender: those that send email.
export const senders = async (ctx: AppContext) => (await ctx.apps.list()).filter((a) => a.sending).map((a) => ({ name: a.name, address: a.address }));

function summary(app: App) {
  return {
    name: app.name,
    address: app.address,
    repo: `${app.repo.owner}/${app.repo.name}`,
    dir: app.dir,
    ...(app.source ? { source: `${app.source.owner}/${app.source.name}`, sourceRef: app.source.ref } : {}),
    deployed: app.deployed,
    available: app.available,
    previews: app.previews,
  };
}

// An address an app may have: a hostname in one of the account's domains, overlapping no other app's.
// Asks the admin to confirm taking an address from a Worker outside the instance.
class TakeOver extends SetupError {
  constructor(
    readonly worker: string,
    message: string,
  ) {
    super(message);
  }
}

// Workers outside the instance serving the address now; a hostname serves one Worker at a time.
// The instance's own Worker and its apps' Workers are never offered to take an address from.
async function servedBy(ctx: AppContext, record: InstanceRecord, address: string, name: string): Promise<string[]> {
  const apps = await ctx.apps.list();
  const domains = (await stored(ctx).domains(record.account, address)).filter((d) => d.hostname === address && d.service !== name);
  for (const d of domains) {
    const app = apps.find((a) => d.service === a.name || d.service.startsWith(`${a.name}--`));
    if (d.service === record.script || app) throw new SetupError(`${address} is served by ${app ? `the app ${app.name}` : "this instance itself"}; choose another address.`);
  }
  return [...new Set(domains.map((d) => d.service))];
}

async function checkNewAddress(ctx: AppContext, record: InstanceRecord, address: string, name: string) {
  if (!HOSTNAME.test(address)) throw new SetupError("The address must be a hostname, like pages.example.com.");
  const overlaps = (other: string) => address === other || address.endsWith(`.${other}`) || other.endsWith(`.${address}`);
  for (const a of await ctx.apps.list()) {
    if (a.name === name) continue;
    if (overlaps(a.address)) throw new SetupError(`${address} overlaps ${a.name}'s address ${a.address}; each app gets an address of its own.`);
    const leaving = (a.moved ?? []).find((m) => overlaps(m.address));
    if (leaving) throw new SetupError(`${address} overlaps ${leaving.address}, which ${a.name} is moving away from; deploy ${a.name} first.`);
  }
  if (address === ctx.self.host) throw new SetupError("That is this instance's own address.");
  const zone = zoneFor(address, await stored(ctx).zones(record.account));
  if (!zone) throw new SetupError(`${address} is not in any of this account's domains; add its domain to Cloudflare first, or choose an address under one of them.`);
  return zone;
}

// What Add app shows once a repo is named: what the app needs, and the repo it will deploy from.
async function inspect(ctx: AppContext, record: InstanceRecord, input: string, dir: string) {
  const parsed = parseRepo(input);
  if (!parsed) throw new SetupError("Enter a GitHub repo, like celsoft-com/pages or its link.");
  const gh = github(ctx);
  if (!gh) throw new SetupError("This instance has no GitHub App yet; the super admin creates it first.");
  const source = new Source(parsed.owner, parsed.name, gh, ctx.fetcher);
  const repo = await source.repo();
  const installed = await source.installed();
  const path = dir ? `${dir}/${CONFIG_FILE}` : CONFIG_FILE;
  const text = await source.file(path, repo.defaultBranch);
  if (text === undefined) throw new SetupError(`${repo.owner}/${repo.name} has no ${path} on ${repo.defaultBranch}, so it is not a platform app${dir ? "" : "; if the app is in a folder, name the folder"}.`);
  const suggested = repo.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const config = readConfig(text, suggested, "app.invalid");
  const zones = (await stored(ctx).zones(record.account)).map((z) => z.name).sort();
  const clone = clones(gh, repo.owner);
  const shared = clone ? await existingClone(ctx, gh, repo) : undefined;
  return {
    repo: { owner: repo.owner, name: repo.name, private: repo.private, defaultBranch: repo.defaultBranch },
    clone,
    cloneTo: cloneName(repo.name),
    ...(shared ? { cloned: shared.name } : {}),
    owner: gh.owner,
    installed,
    ...(!clone && !installed ? { installUrl: installUrl(gh, repo) } : {}),
    needs: needs(config.features),
    warnings: config.warnings,
    zones,
    name: suggested,
    release: await source.latestRelease(),
  };
}

// Adding an app checks everything, then, for a source outside the instance's owner, sends the admin
// to GitHub to let the instance make the app's repo as them; GitHub's answer finishes it.
async function add(ctx: AppContext, record: InstanceRecord, who: Viewer, body: Record<string, unknown>, done: string[]) {
  const parsed = parseRepo(text(body.repo));
  if (!parsed) throw new SetupError("Enter a GitHub repo, like celsoft-com/pages or its link.");
  const gh = github(ctx);
  if (!gh) throw new SetupError("This instance has no GitHub App yet; the super admin creates it first.");
  const name = text(body.name);
  if (!APP_NAME.test(name)) throw new SetupError("The name must be 3 to 50 characters of a-z, 0-9 and single hyphens, starting with a letter.");
  const address = text(body.address).toLowerCase();
  const admins = emails(body.admins);
  const dir = text(body.dir).replace(/^\/+|\/+$/g, "");

  if (await ctx.apps.get(name)) throw new SetupError(`There is already an app named ${name}.`);
  const cf = stored(ctx);
  if (name === record.script || (await cf.script(record.account, name))) throw new SetupError(`This Cloudflare account already has a Worker named ${name}; choose another name.`);
  const n = names(name, { kind: "prod" });
  const taken = [
    ...((await cf.hyperdriveList(record.account)).some((h) => h.name === n.hyperdrive) && !(await ctx.apps.owns(`hyperdrive:${n.hyperdrive}`)) ? [`a Hyperdrive connection named ${n.hyperdrive}`] : []),
    ...(await Promise.all([n.bucket, names(name, { kind: "preview", pr: 0 }).bucket].map(async (b) => ((await cf.bucketExists(record.account, b)) && !(await ctx.apps.owns(`bucket:${b}`)) ? [`a file bucket named ${b}`] : [])))).flat(),
  ];
  if (taken.length) throw new SetupError(`This Cloudflare account already has ${taken.join(" and ")} that this instance did not make; choose another name.`);
  const zone = await checkNewAddress(ctx, record, address, name);
  const others = await servedBy(ctx, record, address, name);
  if (others.length) throw new SetupError(`${address} is served now by the Worker ${others.join(", ")}, outside this instance. Add the app at another address, then move it to ${address} from its Settings, which offers to take the address over.`);
  done.push(`${address} is in the account's domain ${zone.name}.`);

  const source = new Source(parsed.owner, parsed.name, gh, ctx.fetcher);
  const repo = await source.repo();
  const path = dir ? `${dir}/${CONFIG_FILE}` : CONFIG_FILE;
  const config = await source.file(path, repo.defaultBranch);
  if (config === undefined) throw new SetupError(`${repo.owner}/${repo.name} has no ${path}.`);
  readConfig(config, name, address);
  done.push(`Read ${path} from ${repo.owner}/${repo.name}.`);

  const app: Held["app"] = { name, dir, address, zone: { id: zone.id, name: zone.name }, admins, build: build(body.build), resources: {}, previews: [], addedBy: who.email };
  if (!clones(gh, repo.owner)) {
    if (!(await source.installed())) throw new SetupError(`The instance's GitHub App is not on ${repo.owner}/${repo.name}; install it there first.`);
    await finish(ctx, record, who, { ...app, repo, addedAt: new Date().toISOString() }, undefined, done);
    return { name };
  }

  const shared = await existingClone(ctx, gh, repo);
  if (shared) {
    done.push(`Deploys ${shared.repo.owner}/${shared.repo.name}, the clone of ${repo.owner}/${repo.name} that ${shared.name} also deploys.`);
    await finish(ctx, record, who, { ...app, repo: shared.repo, ...(shared.source ? { source: shared.source } : {}), ...(shared.available ? { available: shared.available } : {}), addedAt: new Date().toISOString() }, undefined, done, !shared.cloning);
    return { name };
  }
  // GitHub puts a repo the app makes as the admin only on an installation the app already has there.
  if (!(await installedOn(gh, gh.owner, ctx.fetcher))) throw new SetupError(`The instance's GitHub App is not installed on ${gh.owner}, so it could not reach a repo made there; the super admin installs it from Settings, GitHub.`);
  const into = cloneName(repo.name);
  if (await new Source(gh.owner, into, gh, ctx.fetcher).repo().then(() => true, () => false)) {
    throw new SetupError(`${gh.owner}/${into} already exists on GitHub, and no app here deploys it; add that repo itself, or remove it from GitHub.`);
  }
  const state = random(16);
  const held: Held = { by: who.email, app, source: { owner: repo.owner, name: repo.name, ...(await newest(source)) } };
  await ctx.apps.hold(state, held);
  done.push(`GitHub asks you to let the instance make ${gh.owner}/${into} as you, once.`);
  return { name, authorize: authorizeUrl(gh, ctx.self.host, state) };
}

// GitHub's answer: the app's repo is made as the admin, the instance's app put on it, and the
// first run clones the source into it, then deploys.
async function authorized(ctx: AppContext, record: InstanceRecord, who: Viewer, code: string, state: string, done: string[]) {
  const held = (await ctx.apps.take(state)) as Held | undefined;
  if (!held || held.by !== who.email) throw new SetupError("This answer from GitHub is not for an Add app you started, or it is over an hour old; add the app again.");
  const gh = github(ctx)!;
  if (await ctx.apps.get(held.app.name)) throw new SetupError(`There is already an app named ${held.app.name}.`);
  // Another app from the same source may have made the clone since this one was held.
  const shared = await existingClone(ctx, gh, held.source);
  if (shared) {
    done.push(`Deploys ${shared.repo.owner}/${shared.repo.name}, the clone of ${held.source.owner}/${held.source.name} that ${shared.name} also deploys.`);
    await finish(ctx, record, who, { ...held.app, repo: shared.repo, ...(shared.source ? { source: shared.source } : {}), addedAt: new Date().toISOString() }, undefined, done, !shared.cloning);
    return { name: held.app.name };
  }
  const token = await userToken(gh, code, ctx.fetcher);
  const repo = await createRepo(gh, token, cloneName(held.source.name), `${cloneName(held.source.name)}, cloned from ${held.source.owner}/${held.source.name}; deployed by the Platform Instance at ${ctx.self.host}.`, ctx.fetcher);
  done.push(`Made ${repo.owner}/${repo.name}, private, with the instance's GitHub App on it.`);
  const merge: Merge = { source: { owner: held.source.owner, name: held.source.name }, ref: held.source.ref, commit: held.source.commit, clone: true, author: who.email };
  await finish(ctx, record, who, { ...held.app, repo, addedAt: new Date().toISOString() }, merge, done);
  return { name: held.app.name };
}

async function finish(ctx: AppContext, record: InstanceRecord, who: Viewer, app: App, merge: Merge | undefined, done: string[], queue = true) {
  await ctx.apps.put(merge ? { ...app, cloning: { source: merge.source, ref: merge.ref, commit: merge.commit, author: merge.author } } : app);
  if (app.admins.length) {
    await syncAccess(ctx, record);
    done.push(`Cloudflare Access lets in ${app.admins.join(", ")} as ${app.name}'s admins.`);
  }
  if (!queue) {
    done.push(`Added ${app.name}; it deploys when the clone it shares is made.`);
    return;
  }
  await ctx.apps.enqueue(newRun(app.name, "deploy", { kind: "prod" }, merge?.ref ?? app.repo.defaultBranch, who.email, undefined, merge), ctx.self.host);
  done.push(`Added ${app.name}, and queued its first ${merge ? "clone and " : ""}deploy.`);
}

// GitHub's events for app repos: a push to the default branch deploys, unless a run already has
// that commit; a pull request from the same repo gets a preview.
export async function githubEvent(ctx: AppContext, event: string | null, payload: Record<string, any>): Promise<void> {
  const repoId = payload.repository?.id as number | undefined;
  if (!repoId) return;
  const apps = (await ctx.apps.list()).filter((a) => a.repo.id === repoId);
  for (const app of apps) {
    if (event === "push" && payload.ref === `refs/heads/${app.repo.defaultBranch}` && payload.after && !payload.deleted) {
      const runs = await ctx.apps.runs(app.name);
      if (runs.some((r) => r.state !== "failed" && (r.commit === payload.after || (r.merge && r.state !== "done")))) continue;
      await ctx.apps.enqueue(newRun(app.name, "deploy", { kind: "prod" }, app.repo.defaultBranch, `push by ${payload.pusher?.name ?? "someone"}`, payload.after), ctx.self.host);
    }
    if (event === "pull_request") {
      const pr = payload.number as number;
      const sameRepo = payload.pull_request?.head?.repo?.id === repoId;
      if (["opened", "synchronize", "reopened"].includes(payload.action) && sameRepo) {
        await ctx.apps.enqueue(newRun(app.name, "deploy", { kind: "preview", pr }, payload.pull_request.head.ref, `pull request ${pr}`, payload.pull_request.head.sha), ctx.self.host);
      }
      if (payload.action === "closed" && app.previews.includes(pr)) {
        await ctx.apps.enqueue(newRun(app.name, "cleanup", { kind: "preview", pr }, payload.pull_request?.head?.ref ?? "", `pull request ${pr} closed`), ctx.self.host);
      }
    }
  }
}

// The scheduled check: each source's newest version, shown as available until someone updates.
export async function checkUpdates(ctx: AppContext): Promise<void> {
  const gh = github(ctx);
  for (const app of await ctx.apps.list()) {
    if (!app.source) continue;
    try {
      const found = await newest(new Source(app.source.owner, app.source.name, gh, ctx.fetcher));
      if (found.commit !== app.source.commit && found.commit !== app.available?.commit) await ctx.apps.patch(app.name, { available: found });
    } catch (error) {
      console.error(`checking ${app.name} for updates`, error);
    }
  }
  try {
    const record = await ctx.store.get();
    if (!record?.repo) return;
    const found = await newest(new Source(PLATFORM_SOURCE.owner, PLATFORM_SOURCE.name, gh, ctx.fetcher));
    if (found.commit !== record.source?.commit && found.commit !== record.available?.commit) await ctx.store.put({ ...record, available: found });
  } catch (error) {
    console.error("checking the platform for updates", error);
  }
}

// The instance's own repo and its updates, which only the super admin sees.
export async function instanceView(ctx: AppContext, record: InstanceRecord) {
  const gh = github(ctx);
  let check: Awaited<ReturnType<typeof checkApp>> | { error: string } | undefined;
  if (gh) check = await checkApp(gh, ctx.fetcher).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
  return {
    repo: record.repo ? `${record.repo.owner}/${record.repo.name}` : "",
    suggested: gh ? `${gh.owner}/${record.script}` : "",
    install: appInstallUrl({ slug: record.setup!.github!.slug }, record.setup!.github!.ownerId),
    source: `${PLATFORM_SOURCE.owner}/${PLATFORM_SOURCE.name}`,
    merged: record.source,
    available: record.available,
    github: { check, callback: callbackUrl(ctx.self.host) },
  };
}

// Merges the platform's newest version into the instance's repo; Workers Builds deploys the push.
export async function instanceUpdate(ctx: AppContext, who: Viewer, done: string[]): Promise<void> {
  const record = (await ctx.store.get())!;
  if (!record.repo) throw new SetupError("Install the instance's GitHub App on its repo first.");
  if (!ctx.builder) throw new SetupError("This instance has no machine to merge on.");
  const missing = await machineProblem(stored(ctx), record.account, record.script);
  if (missing?.missing) throw new SetupError(missing.problem);
  const gh = github(ctx);
  const from = `${PLATFORM_SOURCE.owner}/${PLATFORM_SOURCE.name}`;
  const into = `${record.repo.owner}/${record.repo.name}`;
  const found = record.available ?? (await newest(new Source(PLATFORM_SOURCE.owner, PLATFORM_SOURCE.name, gh, ctx.fetcher)));
  const token = await new Source(record.repo.owner, record.repo.name, gh, ctx.fetcher).writeToken();
  const machine = ctx.builder(`git-instance-${Date.now().toString(36)}`);
  const log = { log: undefined } as unknown as Run;
  try {
    const input = { source: from, commit: found.commit, target: into, branch: record.repo.branch, token, ...(record.source ? { base: record.source.commit } : {}), author: { name: who.email, email: who.email }, message: `Update from ${from} ${found.ref}` };
    const result = await machineStep<{ commit: string; upToDate?: boolean; conflicts?: string[] }>(machine, log, "Merging the platform", "/git/merge", JSON.stringify(input));
    if (result.conflicts) throw new SetupError(`${from} ${found.ref} changes what ${into} changed too, in ${result.conflicts.join(", ")}; merge it there by hand.`);
    const latest = (await ctx.store.get())!;
    const { available: _done, ...rest } = latest;
    await ctx.store.put({ ...rest, source: found });
    done.push(result.upToDate ? `${into} already has ${from} ${found.ref}.` : `Merged ${from} ${found.ref} into ${into}; Cloudflare is deploying it, and this page shows the new version in a few minutes.`);
  } finally {
    await machine.destroy().catch(() => undefined);
  }
}
