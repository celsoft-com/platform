// Retiring an old site: once an app of the instance took its address over, the super admin deletes the
// Worker outside the instance and what only it used, listing first what would go. docs/design.md
// section 16, Retiring an old site, is the design.

import type { App, AppStore } from "./apps.ts";
import { SetupError, type Cloudflare } from "./cloudflare.ts";
import { deleteOrEmpty, emptyBy, expiring, finish } from "./emptying.ts";
import type { Neon } from "./neon.ts";
import type { Resend } from "./resend.ts";
import type { Say } from "./runs.ts";

export interface RetireEnv {
  cf: Cloudflare;
  neon?: Neon;
  resend?: Resend;
  account: string;
  // The instance's own Worker and address, never retired.
  script: string;
  host: string;
  apps: AppStore;
  now: () => Date;
}

interface Step {
  would: string;
  run: () => Promise<string>;
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The takeover that names the Worker: kept after a move, or still pending when the move's deploy
// served the address but stopped before it finished.
function took(app: App, worker: string): { worker: string; address: string; retired?: string } | undefined {
  return app.tookOver?.find((t) => t.worker === worker) ?? (app.takeOver === worker ? { worker, address: app.address } : undefined);
}

export interface Retirable {
  worker: string;
  taker: App;
  from: { worker: string; address: string; retired?: string };
}

// The app that took an address over from the Worker, without which nothing is retired; asks no one but the instance.
export async function retirable(env: Pick<RetireEnv, "apps" | "script">, named: unknown): Promise<Retirable> {
  const worker = text(named);
  if (!worker) throw new SetupError("Name the Worker to retire.");
  const apps = await env.apps.list();
  const own = apps.find((a) => worker === a.name || worker.startsWith(`${a.name}--`));
  if (worker === env.script || own) throw new SetupError(`${worker} is ${own ? `a Worker of the app ${own.name}` : "this instance's own Worker"}, never retired here.`);
  const taker = apps.find((a) => took(a, worker));
  if (!taker) throw new SetupError(`No app of this instance took an address over from ${worker}, so the instance will not retire it.`);
  return { worker, taker, from: took(taker, worker)! };
}

// Lists what retiring the Worker deletes and keeps, and unless `dryRun`, deletes it. Safe to run again.
export async function retire(env: RetireEnv, { worker, taker, from }: Retirable, dryRun: boolean, say: Say) {
  const { cf, account } = env;
  const apps = await env.apps.list();
  const retired = () =>
    env.apps.patch(taker.name, {
      tookOver: [...(taker.tookOver ?? []).filter((t) => t.worker !== worker), { worker, address: from.address, retired: env.now().toISOString() }],
      ...(taker.takeOver === worker ? { takeOver: undefined } : {}),
    });

  await say.doing(`Reading what ${worker} uses, and what of it anything else does`);
  const scripts = await cf.scriptList(account);
  if (!scripts.some((s) => s.id === worker)) {
    const emptying = (await env.apps.emptying()).filter((e) => e.worker === worker);
    if (!emptying.length) await say.done(`The account has no Worker named ${worker}; nothing is left to retire.`);
    const plan = emptying.map((e) => `delete the file bucket ${e.bucket} once it is empty`);
    for (const entry of emptying) {
      if (dryRun) {
        await say.done(`Would delete the file bucket ${entry.bucket} once it is empty; its files expire by ${emptyBy(entry)}.`);
        continue;
      }
      const result = await finish(cf, account, env.apps, entry);
      if (result === "deleted") await say.done(`Deleted the file bucket ${entry.bucket}, empty now.`);
      else if (result === "gone") await say.done(`The file bucket ${entry.bucket} is gone already.`);
      else await say.done(`The file bucket ${entry.bucket} still holds files, which expire by ${emptyBy(entry)}; the instance deletes it once it is empty, and Apps lists it until then.`);
    }
    // One cut off after the Worker went, before that was kept.
    if (!dryRun && !from.retired) await retired();
    return { worker, app: taker.name, address: from.address, dryRun, delete: plan, keep: [] };
  }
  const serving = await cf.domainsOf(account, worker);
  if (serving.length) throw new SetupError(`${worker} still serves ${serving.map((d) => d.hostname).join(", ")}; the instance retires only a Worker that serves no address.`);
  if (!(await cf.domains(account, from.address)).some((d) => d.hostname === from.address && d.service === taker.name)) {
    throw new SetupError(`${taker.name} does not serve ${from.address} yet; deploy it, then retire ${worker}.`);
  }
  await say.done(`${taker.name} took ${from.address} over from ${worker}, which serves no address now.`);

  // What every other Worker in the account binds, the instance's and its apps' among them.
  const others = new Map<string, string>();
  for (const s of scripts) {
    if (s.id === worker) continue;
    for (const b of (await cf.scriptBindings(account, s.id)).bindings) {
      if (b.type === "hyperdrive" && b.id) others.set(`hyperdrive:${b.id}`, s.id);
      if (b.type === "r2_bucket" && b.bucket_name) others.set(`bucket:${b.bucket_name}`, s.id);
    }
  }
  const projects = new Map(apps.flatMap((a) => (a.resources.neonProject ? [[a.resources.neonProject, a.name] as const] : [])));
  const steps: Step[] = [];
  const kept: string[] = [];
  const keep = async (line: string) => {
    kept.push(line);
    await say.done(`Keeps ${line}.`);
  };

  const workersDev = new RegExp(`^${escape(worker)}\\.[a-z0-9-]+\\.workers\\.dev$`);
  const addressOrPreview = (address: string) => new RegExp(`^(pr-\\d+\\.)?${escape(address)}$`);
  const sitesHost = (host: string) => addressOrPreview(from.address).test(host);
  const servedBy = (host: string) => apps.find((a) => addressOrPreview(a.address).test(host));
  for (const a of await cf.apps(account)) {
    const hosts = [a.domain, ...(a.self_hosted_domains ?? [])].map((d) => d.split("/")[0]!.toLowerCase());
    if (!hosts.some((h) => workersDev.test(h) || sitesHost(h))) continue;
    if (hosts.includes(env.host)) {
      await keep(`the Access app ${a.domain}, which guards this instance`);
      continue;
    }
    // It may still guard what the app serves there now; only whoever made it knows.
    const host = hosts.find(servedBy);
    if (host) {
      await keep(`the Access app ${a.name ?? a.domain} (${a.domain}), which guards ${host}, an address the app ${servedBy(host)!.name} serves now`);
      continue;
    }
    steps.push({ would: `delete the Access app ${a.name ?? a.domain} (${a.domain})`, run: async () => (await cf.deleteApp(account, a.id), `Deleted the Access app ${a.domain}.`) });
  }

  // The old framework named a site's sending keys after its address alone; the instance's say which domain they send from.
  if (env.resend) {
    const resend = env.resend;
    for (const k of await resend.keys()) {
      const host = /^platform (\S+)$/.exec(k.name)?.[1];
      if (host && sitesHost(host)) steps.push({ would: `delete the Resend sending key "${k.name}"`, run: async () => (await resend.deleteKey(k.id), `Deleted the Resend sending key "${k.name}".`) });
    }
  } else await keep(`any Resend sending key of ${worker}: this instance has no Resend key`);

  const bindings = (await cf.scriptBindings(account, worker)).bindings;
  const hyperdrives = await cf.hyperdriveList(account);
  const otherHosts = hyperdrives.filter((h) => others.has(`hyperdrive:${h.id}`)).map((h) => h.origin.host.split(".")[0]!.replace(/-pooler$/, ""));
  const later: Step[] = [];
  const seen = new Set<string>();
  for (const b of bindings.filter((b) => b.type === "hyperdrive" && b.id)) {
    const hyperdrive = hyperdrives.find((h) => h.id === b.id);
    if (!hyperdrive) continue;
    const user = others.get(`hyperdrive:${hyperdrive.id}`);
    if (user) await keep(`the Hyperdrive connection ${hyperdrive.name}, which the Worker ${user} uses`);
    else if (await env.apps.owns(`hyperdrive:${hyperdrive.name}`)) await keep(`the Hyperdrive connection ${hyperdrive.name}, which this instance made for an app`);
    else later.push({ would: `delete the Hyperdrive connection ${hyperdrive.name}`, run: async () => (await cf.deleteHyperdrive(account, hyperdrive.id), `Deleted the Hyperdrive connection ${hyperdrive.name}.`) });

    if (!env.neon) {
      await keep(`the database at ${hyperdrive.origin.host}: this instance has no Neon key`);
      continue;
    }
    const neon = env.neon;
    const found = await neon.byHost(hyperdrive.origin.host);
    if (!found) {
      await keep(`the database at ${hyperdrive.origin.host}: the instance's Neon key reaches no project holding it; delete it in Neon yourself`);
      continue;
    }
    const { project } = found;
    if (seen.has(project.id)) continue;
    seen.add(project.id);
    const app = projects.get(project.id);
    if (app) {
      await keep(`the Neon project ${project.name} (${project.id}), which holds the app ${app}'s data`);
      continue;
    }
    const endpoints = await neon.endpoints(project.id);
    if (endpoints.some((e) => otherHosts.includes(e.id))) {
      await keep(`the Neon project ${project.name} (${project.id}), which another Worker's Hyperdrive connection reaches`);
      continue;
    }
    // Deleting a project takes everything in it, so it goes only when the old Worker's one database is all it serves.
    const branches = new Set(endpoints.map((e) => e.branch_id));
    const databases = await neon.databases(project.id, found.branch);
    if (branches.size > 1 || databases.length > 1) {
      const more = [...(databases.length > 1 ? [`${databases.length} databases (${databases.map((d) => d.name).join(", ")})`] : []), ...(branches.size > 1 ? [`${branches.size} branches with a compute`] : [])];
      await keep(`the Neon project ${project.name} (${project.id}), which holds ${more.join(" and ")}, more than ${worker} used; delete what is left of ${worker} in Neon yourself`);
      continue;
    }
    const only = databases[0] ? `its only database, ${databases[0].name}, ` : "";
    steps.push({ would: `delete the whole Neon project ${project.name} (${project.id}): ${only}every branch and every backup in it`, run: async () => (await neon.deleteProject(project.id), `Deleted the Neon project ${project.name} (${project.id}).`) });
  }

  for (const b of bindings.filter((b) => b.type === "r2_bucket" && b.bucket_name)) {
    const bucket = b.bucket_name!;
    const user = others.get(`bucket:${bucket}`);
    if (user) await keep(`the file bucket ${bucket}, which the Worker ${user} uses`);
    else if (await env.apps.owns(`bucket:${bucket}`)) await keep(`the file bucket ${bucket}, which this instance made for an app`);
    else
      steps.push({
        would: `delete the file bucket ${bucket} and the files in it`,
        run: async () => {
          const entry = { bucket, since: env.now().toISOString(), worker };
          if (await deleteOrEmpty(cf, account, env.apps, entry)) return `Deleted the file bucket ${bucket}.`;
          return expiring(entry);
        },
      });
  }

  // The Worker goes last, so a retire cut short finds what is left through its bindings when run again.
  steps.push(...later, { would: `delete the Worker ${worker}, and with it its workers.dev address`, run: async () => (await cf.deleteScript(account, worker), `Deleted the Worker ${worker}.`) });

  const plan = steps.map((s) => s.would);
  if (dryRun) {
    for (const would of plan) await say.done(`Would ${would}.`);
    await say.done(`Nothing was deleted; post again with "dryRun": false to retire ${worker}.`);
    return { worker, app: taker.name, address: from.address, dryRun, delete: plan, keep: kept };
  }
  for (const step of steps) {
    await say.doing(step.would.replace(/^delete/, "Deleting"));
    await say.done(await step.run());
  }
  await retired();
  await say.done(`Retired ${worker}.`);
  return { worker, app: taker.name, address: from.address, dryRun, delete: plan, keep: kept };
}
