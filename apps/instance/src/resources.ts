// What an app is made of, each made or put back by one function that is safe to run again: its
// address, database connection, buckets, sending domain and DNS records. A deploy makes them with these,
// and app-setup.ts puts back with the same ones whatever is missing.

import { names, ownMail, previewAddress, type App, type Features, type Sender, type Target } from "./apps.ts";
import { CloudflareFailure, momentary, SetupError, type Hyperdrive } from "./cloudflare.ts";
import type { DeployEnv } from "./deploy.ts";
import { keep } from "./emptying.ts";
import { NeonFailure } from "./neon.ts";
import { DomainLimit, Resend, type MailDomain } from "./resend.ts";
import type { Say } from "./runs.ts";

export const PREVIEW_FILES_DAYS = 14;
// An app deletes what it holds within about an hour; this is for what it never came back for.
export const UPLOADS_DAYS = 1;

export const dnsComment = (app: string) => `managed by @celsoft/platform for ${app}`;
// Sending keys an instance from before the Mailer gave each Worker, named after its hostname.
const keyFor = (name: string, hostname: string) => name === `platform ${hostname}` || name.startsWith(`platform ${hostname} from `);
export const ownedDomain = (name: string) => `maildomain:${name}`;

export const list = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

export const hostnameOf = (app: App, target: Target) => (target.kind === "prod" ? app.address : previewAddress(target.pr, app.address));

// An address is the app's only when it is free, already this Worker's, or held by the Worker an
// admin chose to take it over from: a record or any other Worker there is someone else's site.
export async function checkAddress(env: DeployEnv, zone: { id: string }, hostname: string, worker: string, takeOver: string | undefined): Promise<void> {
  const owner = (await env.cf.domains(env.account, hostname)).find((d) => d.hostname === hostname)?.service;
  if (owner === worker || (owner && owner === takeOver)) return;
  if (owner) throw new SetupError(`${hostname} already serves the Worker ${owner}; remove it from that Worker first, or give the app another address.`);
  const records = (await env.cf.records(zone.id, hostname)).filter((r) => ["A", "AAAA", "CNAME"].includes(r.type));
  if (records.length) throw new SetupError(`${hostname} already has a DNS record (${records.map((r) => `${r.type} ${r.content}`).join(", ")}) the instance did not make; delete it first, or give the app another address.`);
}

// Another of the account's resources by an app's name is never reused or deleted, only named.
export const notOurs = (what: string, name: string) =>
  `The account already has a ${what} named ${name} that this instance did not make, so it will not use or change it. Remove that ${what} if nothing needs it, or add the app under another name.`;

export const connects = (origin: { host: string; user: string; database: string }, uri: string) => {
  const url = new URL(uri);
  return origin.host === url.hostname && origin.user === decodeURIComponent(url.username) && origin.database === decodeURIComponent(url.pathname.slice(1));
};

export async function ensureHyperdrive(env: DeployEnv, name: string, uri: string, say: Say): Promise<string> {
  const existing = (await env.cf.hyperdriveList(env.account)).find((h) => h.name === name);
  if (existing && !(await env.owned.has(`hyperdrive:${name}`))) throw new SetupError(notOurs("Hyperdrive connection", name));
  await env.owned.set(`hyperdrive:${name}`, true);
  if (existing && connects(existing.origin, uri)) return existing.id;
  const saved = await env.cf.saveHyperdrive(env.account, existing?.id, name, uri);
  await say.done(`${existing ? "Updated" : "Made"} the Hyperdrive connection ${name}.`);
  return saved.id;
}

// Neon refuses a change, 423, while the project is still at the one before, such as a branch just made.
export async function onceFree<T>(env: DeployEnv, change: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await change();
    } catch (error) {
      if (!(error instanceof NeonFailure && error.status === 423) || tries >= 15) throw error;
      await env.sleep(2_000);
    }
  }
}

const HYPERDRIVE_TRIES = 15;

// Gives the database's owner a new password, and Hyperdrive that password, for every connection the
// instance made that logs in as that owner: an app's empty previews are databases on one branch. Answers
// how many seconds it all took, in part of which a connection held the old one. Neon has no login that
// could migrate in the owner's place: nobody holds the ADMIN option on the owner's role, which granting it takes.
export async function changePassword(env: DeployEnv, { project, branch, at }: { project: string; branch: string; at?: { database: string; role: string } | undefined }): Promise<number> {
  const neon = env.neon!;
  const uri = new URL(await neon.connectionUri(project, branch, at));
  const role = decodeURIComponent(uri.username);
  const connections: Hyperdrive[] = [];
  for (const h of await env.cf.hyperdriveList(env.account)) if (h.origin.host === uri.hostname && h.origin.user === role && (await env.owned.has(`hyperdrive:${h.name}`))) connections.push(h);
  const from = env.now().getTime();
  uri.password = encodeURIComponent(await onceFree(env, () => neon.resetPassword(project, branch, role, env.sleep)));
  const refused: string[] = [];
  for (const { id, name, origin } of connections) {
    uri.pathname = `/${encodeURIComponent(origin.database)}`;
    for (let tries = 1; ; tries++) {
      try {
        await env.cf.saveHyperdrive(env.account, id, name, uri.href);
        break;
      } catch (error) {
        if (tries === HYPERDRIVE_TRIES) {
          refused.push(`${name} (${(error as Error).message})`);
          break;
        }
        await env.sleep(2_000);
      }
    }
  }
  if (refused.length) throw new SetupError(`The database's password was changed, but Hyperdrive could not be given the new one for ${list(refused)}, so what connects through it cannot reach its database; deploy again.`);
  return Math.ceil((env.now().getTime() - from) / 1000);
}

export interface Bucket {
  // The binding the app's Worker reaches it by.
  binding: "FILES" | "UPLOADS";
  name: string;
  // Its files expire after this many days.
  days?: number;
}

// The buckets an app's Worker gets, by whether it keeps files and whether it takes them.
export function bucketsOf(app: string, target: Target, has: { files: boolean; uploads: boolean }): Bucket[] {
  const n = names(app, target);
  return [
    ...(has.files ? [{ binding: "FILES" as const, name: n.bucket, ...(target.kind === "preview" ? { days: PREVIEW_FILES_DAYS } : {}) }] : []),
    ...(has.uploads ? [{ binding: "UPLOADS" as const, name: n.uploads, days: UPLOADS_DAYS }] : []),
  ];
}

export const expiry = (days: number) => (days === 1 ? "a day" : `${days} days`);

export async function ensureBucket(env: DeployEnv, { name, days }: Pick<Bucket, "name" | "days">, say: Say): Promise<void> {
  const exists = await env.cf.bucketExists(env.account, name);
  if (exists && !(await env.owned.has(`bucket:${name}`))) throw new SetupError(notOurs("file bucket", name));
  await env.owned.set(`bucket:${name}`, true);
  if (!exists) await env.cf.createBucket(env.account, name);
  // Set on every deploy, so a bucket made by one that was cut off before this gets it too.
  if (days) await env.cf.expireBucket(env.account, name, days);
  if (exists && (await keep(env.emptying, name))) {
    if (!days) await env.cf.keepBucketFiles(env.account, name);
    await say.done(`Kept the file bucket ${name}, which removing the app had set to empty, and the files still in it.`);
  }
  if (!exists) await say.done(`Made the file bucket ${name}${days ? `, whose files expire after ${expiry(days)}` : ""}.`);
}

// How a Worker sends email, through the instance's Mailer: the domain it sends from, and whether it sends
// at all or only captures.
export interface Mail {
  from: string;
  // The addresses a preview emails; it captures the rest.
  to: string[];
  sends: boolean;
  // The Resend key of its own, by its id there, it still sends with, as a framework before the Mailer does.
  key?: string | null;
}

// Prod sends from the default sender's domain under the app's own name, or from its own (its address, or
// a domain Resend holds it chose) when it is the default sender or set to send from its own; a preview emails only the addresses
// platform.jsonc lists, from prod's domain, and captures the rest.
export async function prepareEmail(env: DeployEnv, app: App, f: Features, target: Target, say: Say): Promise<Mail> {
  if (!env.resend) throw new SetupError("The app sends email, and this instance has no Resend key; the super admin adds one in Settings, Email.");
  if (target.kind === "prod") {
    const sender = (await env.sender.get()) ?? (await firstSender(env, app));
    const next = sender.app === app.name ? { app: app.name, domain: ownMail(app) } : sender;
    const own = next.domain === ownMail(app) || app.ownDomain === true || app.mailDomain !== undefined;
    if (!own) await sharedDomain(env, app, next, say);
    else if (app.mailDomain) await heldDomain(env.resend, app.mailDomain, say);
    else await ensureMailDomain(env, app, sender, say);
    if (JSON.stringify(next) !== JSON.stringify(await env.sender.get())) await env.sender.set(next);
    return { from: own ? ownMail(app) : next.domain, to: [], sends: true };
  }
  const mail = { from: app.sending ?? ownMail(app), to: f.previews.sendEmailTo };
  if (!mail.to.length) return { ...mail, sends: false };
  const domain = await env.resend.findDomain(mail.from);
  if (!domain) await say.warn(`Previews email nobody until prod has deployed and made its sending domain ${mail.from}.`);
  return { ...mail, sends: Boolean(domain) };
}

// An app sending from another app's domain sends under its own name.
export const fromAddress = (app: App, domain: string) => (domain === ownMail(app) ? `noreply@${domain}` : `${app.name} <noreply@${domain}>`);

// The first app to deploy with email becomes the default sender; an app that already sends from a
// sending domain at its address deployed with email first, so it takes the part over this one.
async function firstSender(env: DeployEnv, app: App): Promise<Sender> {
  const held = new Set((await env.resend!.domains()).map((d) => d.name));
  const earlier = (await env.apps())
    .filter((a) => a.name !== app.name && a.deployed && held.has(a.sending ?? ownMail(a)))
    .sort((a, b) => a.addedAt.localeCompare(b.addedAt))[0];
  return earlier ? { app: earlier.name, domain: earlier.sending ?? ownMail(earlier) } : { app: app.name, domain: ownMail(app) };
}

// A sending domain Resend already holds, used as it is: the instance neither makes its records nor deletes it.
async function heldDomain(resend: Resend, name: string, say: Say): Promise<void> {
  const domain = await resend.findDomain(name);
  if (domain?.status !== "verified") throw new SetupError(`The app is set to send from ${name}, and Resend ${domain ? "has not verified it" : "no longer holds it"}; ${domain ? "finish its verification in Resend, Domains (https://resend.com/domains)" : "add it back in Resend"}, or choose another sending domain in the app's settings, then deploy again; nothing was changed.`);
  await say.done(`Email sends from noreply@${name}, a sending domain Resend already holds.`);
}

export const keysOf = async (resend: Resend, hostnames: string[]) => (await resend.keys()).filter((k) => hostnames.some((h) => keyFor(k.name, h)));

// The key of its own a Worker holds, from an instance before the Mailer, while Resend still has it, and the
// domain the Worker sends from with it. `known` is its id, where the Worker's last deploy kept it; else it is
// found by the hostnames the Worker has and had, one of which it is named after.
export async function ownKey(env: DeployEnv, worker: string, hostnames: string[], known: string | null | undefined): Promise<{ id: string; domain: string | undefined } | undefined> {
  const { bindings } = await env.cf.scriptBindings(env.account, worker).catch((error: unknown) => {
    if (error instanceof CloudflareFailure && error.status === 404) return { bindings: [] };
    throw error;
  });
  if (!bindings.some((b) => b.type === "secret_text" && b.name === "EMAIL_API_KEY")) return undefined;
  const keys = await env.resend!.keys();
  const key = keys.find((k) => k.id === known) ?? keys.find((k) => hostnames.some((h) => keyFor(k.name, h)));
  return key && { id: key.id, domain: /@([^>]+)>?$/.exec(bindings.find((b) => b.name === "EMAIL_FROM")?.text ?? "")?.[1] };
}

// Deletes the keys of Workers by their hostnames, and those of these ids, but for the ones still used, answering how many.
export async function dropKeys(resend: Resend, hostnames: string[], ids: string[] = [], used: string[] = []): Promise<number> {
  const needless = (await resend.keys()).filter((k) => !used.includes(k.id) && (ids.includes(k.id) || hostnames.some((h) => keyFor(k.name, h))));
  for (const k of needless) await resend.deleteKey(k.id);
  return needless.length;
}

async function sharedDomain(env: DeployEnv, app: App, sender: Sender, say: Say): Promise<void> {
  const found = await env.resend!.findDomain(sender.domain);
  // Whichever app is deployed first puts back a domain they all send from, so no order matters.
  const owner = found ? undefined : await mailOwner(env, app, sender.domain);
  if (owner) await ensureMailDomain(env, owner, sender, say);
  else if (!found) throw new SetupError(`${app.name} sends email from ${sender.domain}, the default sender ${sender.app}'s domain, and Resend no longer has it; deploy ${sender.app} to make it again, or choose another default sender in Settings, Email.`);
  await say.done(`Email sends from noreply@${sender.domain} as ${app.name}, through ${sender.app}'s sending domain.`);
}

// The app whose address a sending domain is at, so the instance makes it and its records; none when
// Resend held it already for an app to choose, or its app is gone.
export async function mailOwner(env: DeployEnv, app: App, domain: string): Promise<App | undefined> {
  return [app, ...(await env.apps())].find((a) => a.address === domain && !a.mailDomain);
}

// Resend's records sit on names below the app's address, so the zone's own mail records are never
// touched. A domain already in Resend is used as it is and never becomes the instance's to delete.
export async function ensureMailDomain(env: DeployEnv, app: App, sender: Sender, say: Say): Promise<void> {
  const resend = env.resend!;
  const hostname = app.address;
  let domain = await resend.findDomain(hostname);
  if (!domain) {
    try {
      domain = await resend.createDomain(hostname);
    } catch (error) {
      if (!(error instanceof DomainLimit)) throw error;
      const held = (await resend.domains()).map((d) => d.name);
      const holds = `the account holds ${held.length ? list(held) : "none the key can see"}`;
      if (sender.app !== app.name) throw new SetupError(`${app.name} is set to send from its own address, and Resend's plan has no room for ${hostname} (${holds}). Upgrade Resend, or send from ${sender.domain} by turning off its own sending domain in the app's settings, then deploy again; nothing was changed.`);
      throw new SetupError(`${app.name} sends email from its address, and Resend's plan has no room for ${hostname}: ${holds}. Delete one no app sends from in Resend, Domains (https://resend.com/domains), or upgrade Resend, then deploy again; nothing was changed.`);
    }
    await env.owned.set(ownedDomain(hostname), true);
  }
  await ensureMailRecords(env, app, domain);
  if (domain.status === "verified") await say.done(`Email sends from noreply@${hostname}.`);
  else {
    // Asked again, and waited for, at the end of the deploy.
    await resend.verify(domain.id).catch((error: unknown) => {
      if (!momentary(error)) throw error;
    });
    await say.done(`Email sends from noreply@${hostname}, once Resend has verified its DNS records, which it was asked to.`);
  }
}

// The DNS records Resend asks for, each with those of its type at its name, when none of them is it.
export async function missingMailRecords(env: DeployEnv, app: App, domain: MailDomain) {
  const missing = [];
  for (const r of domain.records ?? []) {
    const record = { type: r.type, name: `${r.name}.${app.zone.name}`, content: r.value, ...(r.priority !== undefined ? { priority: r.priority } : {}) };
    const existing = (await env.cf.records(app.zone.id, record.name)).filter((e) => e.type === record.type);
    if (!existing.some((e) => plain(e.content) === plain(record.content))) missing.push({ record, existing });
  }
  return missing;
}

export async function ensureMailRecords(env: DeployEnv, app: App, domain: MailDomain): Promise<void> {
  const comment = dnsComment(app.name);
  for (const { record, existing } of await missingMailRecords(env, app, domain)) {
    if (existing.some((e) => e.comment !== comment)) throw new SetupError(`${record.name} already has a ${record.type} record the instance did not make; remove it, or give the app another address.`);
    for (const old of existing) await env.cf.deleteRecord(app.zone.id, old.id);
    await env.cf.createRecord(app.zone.id, record, comment);
  }
}

// A record's content however it is written: a long TXT comes quoted, in parts, and a host may end in a dot.
const plain = (value: string) => value.replace(/"\s+"/g, "").replace(/^"|"$/g, "").replace(/\.$/, "");
