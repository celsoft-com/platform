// How an app should be set up, in one place: what a deploy makes, what every deploy ends by reading
// back from Cloudflare, Neon and Resend, what an update of the instance brings every app to, and what
// the scheduled check compares. docs/design.md section 16, Converging, is the design.

import { z } from "zod";
import { branchOf, emptyPreview, firstOwner, names, ownMail, PREVIEWS_BRANCH, type App, type Target } from "./apps.ts";
import { CloudflareFailure, EXPIRY_RULE, MissingPermission, momentary, SetupError } from "./cloudflare.ts";
import type { DeployEnv, Wrangler } from "./deploy.ts";
import type { MailerProps } from "./mailer.ts";
import { bucketsOf, changePassword, checkAddress, connects, ensureBucket, ensureHyperdrive, ensureMailDomain, ensureMailRecords, dropKeys, expiry, fromAddress, hostnameOf, keysOf, list, mailOwner, missingMailRecords, notOurs, type Bucket } from "./resources.ts";
import type { Say, Wait } from "./runs.ts";

// What an app's last deploy learned from its config and its build, kept on the app, from which its
// setup is worked out. One kept by an earlier version of the instance that lacks anything here does not
// parse, so an app deployed before the instance asked for it is known to need a new deploy: to expect
// something new of apps, add it here, never as optional.
const factsShape = z.object({
  // The deploy it is from, and what that deployed.
  run: z.string(),
  at: z.string(),
  ref: z.string(),
  commit: z.string(),
  auth: z.boolean(),
  database: z.boolean(),
  files: z.boolean(),
  uploads: z.boolean(),
  vars: z.record(z.string(), z.string()),
  objects: z.array(z.object({ name: z.string(), class_name: z.string() })),
  limits: z.array(z.object({ name: z.string(), limit: z.number(), period: z.number() })),
  // The app's own secrets, by name.
  secrets: z.array(z.string()),
  // A deploy that kept no `key` sent through the Mailer, so for once leaving it out says enough.
  mail: z.object({ from: z.string(), to: z.array(z.string()), sends: z.boolean(), key: z.string().nullable().default(null) }).nullable(),
});
export type Facts = z.output<typeof factsShape>;

export const targetKey = (target: Target) => (target.kind === "prod" ? "prod" : `pr-${target.pr}`);
export const factsOf = (app: App, target: Target): Facts | undefined => factsShape.safeParse(app.setups?.[targetKey(target)]).data;

// The ids of the Resend keys its Workers still send email with, on a framework from before the Mailer.
export const sendingKeys = (app: Pick<App, "setups">) => Object.values(app.setups ?? {}).flatMap((facts) => facts.mail?.key ?? []);

// Every Worker the app has: its prod, once deployed, and each open pull request's preview.
// None of one being removed: nothing is made or put back for it.
export const targetsOf = (app: App): Target[] => (app.removing ? [] : [{ kind: "prod" }, ...app.previews.map((pr) => ({ kind: "preview" as const, pr }))]);

export const nameOf = (app: string, target: Target) => (target.kind === "prod" ? app : `${app}'s preview ${target.pr}`);

const NAME = /^[A-Z][A-Z0-9_]*$/;

// The rate limits a framework asks for, each in a namespace of its own named from the Worker's.
const RATE_LIMITS = new Map([
  ["AUTH_LIMIT", ""],
  ["AUTH_CLIENT_LIMIT", ":auth-client"],
  ["API_LIMIT", ":api"],
]);

// Secrets the instance makes for a Worker itself, never one of the app's.
const GENERATED = ["BETTER_AUTH_SECRET", "EMAIL_API_KEY"];
export const appsOwn = (secrets: string[]) => secrets.filter((s) => !GENERATED.includes(s));

// What the build said of the Worker's own settings, kept to what cannot reach beyond the app.
export function builtFacts(w: Wrangler): Pick<Facts, "vars" | "objects" | "limits"> {
  return {
    vars: Object.fromEntries(Object.entries(w.vars ?? {}).filter((v): v is [string, string] => NAME.test(v[0]) && typeof v[1] === "string")),
    objects: (w.durable_objects?.bindings ?? []).filter((b) => !b.script_name && NAME.test(b.name)).map((b) => ({ name: b.name, class_name: b.class_name })),
    limits: (w.ratelimits ?? []).filter((r) => RATE_LIMITS.has(r.name)).map((r) => ({ name: r.name, limit: Number(r.simple?.limit), period: Number(r.simple?.period) })),
  };
}

// Whether the target's last upload was never served, as when its deploy failed after it, or the app is on
// its way to another address: what a deploy does last is still to be done.
function unfinished(app: App, target: Target, facts: Facts): boolean {
  if (target.kind === "preview") return !app.previews.includes(target.pr);
  return !app.deployed || facts.at > app.deployed.at || Boolean(app.moved?.length);
}

type Binding =
  | { type: "plain_text"; name: string; text: string }
  | { type: "version_metadata"; name: string }
  // Its connection's id is known only once that is made.
  | { type: "hyperdrive"; name: string }
  | { type: "r2_bucket"; name: string; bucket_name: string }
  // To the instance's own Worker, whose name an upload adds.
  | { type: "service"; name: string; entrypoint: "Mailer"; props: MailerProps }
  | { type: "durable_object_namespace"; name: string; class_name: string }
  | { type: "ratelimit"; name: string; namespace_id: string; simple: { limit: number; period: number } };

// The description itself.
export interface Setup {
  worker: string;
  hostname: string;
  // The Hyperdrive connection, the database branch it reaches when that is not prod's own, and the
  // database there when that is not the branch's first.
  database?: { hyperdrive: string; branch: string | undefined; name: string | undefined };
  buckets: Bucket[];
  bindings: Binding[];
  // By name: the platform's own, then the app's.
  secrets: string[];
  // The domain its Worker sends email from, unless it only captures.
  sending?: string;
  // Who signs in to the instance for it.
  admins: string[];
}

export async function describe(app: App, target: Target, facts: Facts): Promise<Setup> {
  const n = names(app.name, target);
  const hostname = hostnameOf(app, target);
  const prod = target.kind === "prod";
  const empty = emptyPreview(app, target);
  const buckets = bucketsOf(app.name, target, facts);
  const mail = facts.mail;
  const owner = firstOwner(app);
  const from = mail && fromAddress(app, mail.from);
  const vars: Record<string, string> = {
    ...facts.vars,
    APP_URL: `https://${hostname}`,
    TRACE: prod ? "sample" : "on",
    DEPLOY_TARGET: prod ? "production" : "preview",
    DEPLOY_AT: facts.at,
    DEPLOY_COMMIT: facts.commit,
    DEPLOY_BRANCH: facts.ref,
    ...(facts.auth && owner ? { AUTH_OWNER: owner } : {}),
    ...(mail ? { EMAIL_MODE: prod ? "send" : "capture", EMAIL_FROM: from!, ...(!prod && mail.sends ? { EMAIL_SEND_TO: mail.to.join(",") } : {}) } : {}),
    ...(facts.files && n.filesPrefix ? { FILES_PREFIX: n.filesPrefix } : {}),
  };
  return {
    worker: n.worker,
    hostname,
    ...(facts.database ? { database: { hyperdrive: n.hyperdrive, branch: empty ? PREVIEWS_BRANCH : n.branch, name: empty ? n.database : undefined } } : {}),
    buckets,
    bindings: [
      ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text" as const, name, text })),
      { type: "version_metadata", name: "CF_VERSION_METADATA" },
      ...(facts.database ? [{ type: "hyperdrive" as const, name: "DB" }] : []),
      ...buckets.map((b) => ({ type: "r2_bucket" as const, name: b.binding, bucket_name: b.name })),
      ...(mail?.sends && !mail.key ? [{ type: "service" as const, name: "EMAIL", entrypoint: "Mailer" as const, props: { from: from!, ...(prod ? {} : { sendTo: mail.to }) } }] : []),
      ...facts.objects.map((o) => ({ type: "durable_object_namespace" as const, ...o })),
      ...(await Promise.all(facts.limits.map(async ({ name, ...simple }) => ({ type: "ratelimit" as const, name, namespace_id: await namespaceId(`${n.worker}${RATE_LIMITS.get(name)}`), simple })))),
    ],
    secrets: [...(facts.auth ? ["BETTER_AUTH_SECRET"] : []), ...(mail?.key ? ["EMAIL_API_KEY"] : []), ...(empty ? [] : facts.secrets)],
    ...(mail?.sends ? { sending: mail.from } : {}),
    admins: prod ? app.admins : [],
  };
}

// Rate limit namespaces are account-wide integers, so each Worker gets its own from its name.
export async function namespaceId(name: string): Promise<string> {
  const digest = new DataView(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name)));
  return String(1000 + (digest.getUint32(0) % 2_000_000_000));
}

// One thing that is not as described: `what` says it as a clause that ends no sentence, such as "the
// file bucket blog--uploads is missing".
export type Problem = { what: string } & (
  | // Put right here and now; answers what it did.
  { by: "now"; fix: () => Promise<string> }
  // Only a new deploy puts it right.
  | { by: "deploy" }
  // On its way, such as Resend's own check of new DNS records; `ask` hurries it along.
  | { by: "waiting"; ask?: () => Promise<unknown>; todo: string }
  // The instance never does it by itself, as when data would be replaced; `todo` is what the person does.
  | { by: "person"; todo: string }
);

const quiet: Say = { doing: async () => {}, done: async () => {}, warn: async () => {} };

// Reads the real setup back and compares it with the description, changing nothing.
export async function look(env: DeployEnv, app: App, target: Target, facts: Facts): Promise<Problem[]> {
  const setup = await describe(app, target, facts);
  const { cf, account } = env;
  const { worker, hostname } = setup;
  const problems: Problem[] = [];
  if (unfinished(app, target, facts)) problems.push({ what: `${nameOf(app.name, target)} has a deploy that did not finish`, by: "deploy" });

  const database = setup.database ? await lookDatabase(env, app, target, setup.database, problems) : undefined;
  for (const bucket of setup.buckets) await lookBucket(env, bucket, problems);

  const found = await cf.scriptBindings(account, worker).catch((error: unknown) => {
    if (error instanceof CloudflareFailure && error.status === 404) return undefined;
    throw error;
  });
  if (!found) problems.push({ what: `the Worker ${worker} is missing`, by: "deploy" });
  else {
    const held = new Map(found.bindings.map((b) => [b.name, b]));
    for (const binding of setup.bindings) {
      const real = held.get(binding.name);
      if (!real || real.type !== binding.type) problems.push({ what: `the Worker ${worker} has no binding ${binding.name}`, by: "deploy" });
      else if (binding.type === "r2_bucket" ? real.bucket_name !== binding.bucket_name : binding.type === "plain_text" ? real.text !== binding.text : binding.type === "hyperdrive" && database !== undefined && real.id !== database) {
        problems.push({ what: `the Worker ${worker}'s binding ${binding.name} is not what this deploy gave it`, by: "deploy" });
      }
    }
    for (const name of setup.secrets) {
      if (held.has(name)) continue;
      const what = `the Worker ${worker} has no secret ${name}`;
      if (facts.secrets.includes(name) && !env.appSecrets[name]) problems.push({ what, by: "person", todo: `Set ${name} under the app's Secrets, then deploy the app.` });
      else problems.push({ what, by: "deploy" });
    }
    if (emptyPreview(app, target)) {
      const kept = appsOwn(found.bindings.filter((b) => b.type === "secret_text").map((b) => b.name));
      if (kept.length) problems.push({ what: `the Worker ${worker} holds the app's secrets ${list(kept)}, which its previews do not get`, by: "deploy" });
    }
    await lookAddress(env, app, target, worker, hostname, problems);
    // A preview emails from the domain prod does, which may have changed, and gone, since its own deploy.
    const from = app.sending ?? ownMail(app);
    if (target.kind === "preview" && setup.sending && setup.sending !== from) problems.push({ what: `the Worker ${worker} sends email from ${setup.sending}, and ${app.name} from ${from} now`, by: "deploy" });
    else if (setup.sending) await lookSending(env, app, setup.sending, problems);
    const key = facts.mail?.key;
    if (key && env.resend && !(await env.resend.keys()).some((k) => k.id === key)) problems.push({ what: `Resend no longer has the key the Worker ${worker} sends email with`, by: "deploy" });
    // The key of a Worker that lost its way to the Mailer goes once a deploy gave it that back.
    if (!setup.sending || held.get("EMAIL")?.type === "service") await lookKeys(env, setup, facts, held.has("EMAIL_API_KEY"), problems);
  }

  if (setup.admins.length && env.access) {
    const access = env.access;
    const out = await access.missing(setup.admins);
    if (out.length) problems.push({ what: `Cloudflare Access does not let in ${list(out)}, who ${out.length === 1 ? "administers" : "administer"} ${app.name}`, by: "now", fix: async () => (await access.sync(), `Cloudflare Access lets in ${list(out)} again.`) });
  }
  return problems;
}

// Answers the id of the connection the Worker should have, when there is one to have.
async function lookDatabase(env: DeployEnv, app: App, target: Target, { hyperdrive, branch, name }: NonNullable<Setup["database"]>, problems: Problem[]): Promise<string | undefined> {
  if (!env.neon) {
    problems.push({ what: `${app.name}'s database cannot be reached, since this instance has no Neon key`, by: "person", todo: "The super admin adds one in Settings, Database." });
    return undefined;
  }
  const id = app.resources.neonProject;
  if (!id || !(await env.neon.project(id))) {
    problems.push({ what: `${app.name}'s Neon project${id ? ` ${id}` : ""}, which holds its database, is gone`, by: "person", todo: GONE });
    return undefined;
  }
  const branches = await env.neon.branches(id);
  const copy = emptyPreview(app, target) ? branches.find((b) => b.name === names(app.name, target).branch) : undefined;
  if (copy) problems.push({ what: `the preview still has ${copy.name}, its copy of the prod database`, by: "deploy" });
  const real = branches.find((b) => (branch ? b.name === branch : b.default));
  if (!real) {
    problems.push(branch ? { what: `the preview's database branch ${branch} is missing`, by: "deploy" } : { what: `${app.name}'s Neon project has no default branch`, by: "person", todo: "Set one in the Neon console; the instance never replaces a database." });
    return undefined;
  }
  const at = name ? (await env.neon.databases(id, real.id)).find((d) => d.name === name) : undefined;
  if (name && !at) {
    problems.push({ what: `the preview's database ${name} is missing`, by: "deploy" });
    return undefined;
  }
  const uri = await env.neon.connectionUri(id, real.id, at && { database: at.name, role: at.owner_name });
  const connection = (await env.cf.hyperdriveList(env.account)).find((h) => h.name === hyperdrive);
  if (!connection) problems.push({ what: `the Hyperdrive connection ${hyperdrive} is missing`, by: "deploy" });
  else if (!(await env.owned.has(`hyperdrive:${hyperdrive}`))) problems.push({ what: `the Hyperdrive connection ${hyperdrive} is not the instance's`, by: "person", todo: notOurs("Hyperdrive connection", hyperdrive) });
  else if (!connects(connection.origin, uri)) problems.push({ what: `the Hyperdrive connection ${hyperdrive} does not reach the app's database`, by: "now", fix: async () => (await ensureHyperdrive(env, hyperdrive, uri, quiet), `Pointed the Hyperdrive connection ${hyperdrive} at the app's database again.`) });
  else if (app.unshared?.includes(branchOf(app, target))) {
    const fix = async () => {
      await changePassword(env, { project: id, branch: real.id, at: at && { database: at.name, role: at.owner_name } });
      app.unshared = app.unshared!.filter((b) => b !== branchOf(app, target));
      return `Changed the database's password again and gave the Hyperdrive connection ${hyperdrive} the new one.`;
    };
    problems.push({ what: `the Hyperdrive connection ${hyperdrive} may not have the database's password, which a deploy changed and was stopped before giving it`, by: "now", fix });
  }
  return connection?.id;
}

export const GONE = "The instance never starts an empty database in its place: restore the project in the Neon console (https://console.neon.tech), or remove the app and add it again to start with an empty one.";

async function lookBucket(env: DeployEnv, bucket: Bucket, problems: Problem[]): Promise<void> {
  const { name, days } = bucket;
  const made = () => ensureBucket(env, bucket, quiet);
  if (!(await env.cf.bucketExists(env.account, name))) {
    problems.push({ what: `the file bucket ${name} is missing`, by: "now", fix: async () => (await made(), `Put back the file bucket ${name}, which was missing${days ? `; its files expire after ${expiry(days)}` : ". It is empty: files it held went with it"}.`) });
    return;
  }
  if (!(await env.owned.has(`bucket:${name}`))) return void problems.push({ what: `the file bucket ${name} is not the instance's`, by: "person", todo: notOurs("file bucket", name) });
  const rules = await env.cf.bucketRules(env.account, name);
  const expires = rules.filter((r) => r.enabled && !r.conditions?.prefix && r.deleteObjectsTransition?.condition?.type === "Age").map((r) => r.deleteObjectsTransition!.condition!.maxAge);
  if (days && !expires.includes(days * 86_400)) {
    problems.push({ what: `the file bucket ${name} has lost the rule that expires its files after ${expiry(days)}`, by: "now", fix: async () => (await made(), `Put back the rule that expires the files in ${name} after ${expiry(days)}, which was missing.`) });
  }
  // The instance's own rule, as left by a removal that was then undone: it would delete the app's files.
  if (!days && rules.some((r) => r.id === EXPIRY_RULE && r.enabled)) {
    problems.push({ what: `the file bucket ${name} is still set to expire the app's files`, by: "now", fix: async () => (await env.cf.keepBucketFiles(env.account, name), await env.emptying.setEmptying(name, undefined), `Stopped the files in ${name} from expiring.`) });
  }
}

async function lookAddress(env: DeployEnv, app: App, target: Target, worker: string, hostname: string, problems: Problem[]): Promise<void> {
  const { cf, account } = env;
  const served = (await cf.domains(account, hostname)).find((d) => d.hostname === hostname)?.service;
  if (served && served !== worker) {
    const what = `${hostname} serves the Worker ${served}, not ${worker}`;
    // Only a deploy takes an address over, once the super admin has confirmed it.
    if (target.kind === "prod" && app.takeOver === served) problems.push({ what, by: "deploy" });
    else problems.push({ what, by: "person", todo: `Remove it from ${served} in Cloudflare, or give the app another address.` });
  }
  if (!served) {
    problems.push({
      what: `${hostname} does not reach the Worker ${worker}: its address and DNS record are missing`,
      by: "now",
      fix: async () => {
        await checkAddress(env, app.zone, hostname, worker, undefined);
        await cf.attachDomain(account, hostname, worker, app.zone.id);
        return `Put back the address ${hostname} and its DNS record, which were missing.`;
      },
    });
  }
  const dev = await cf.workersDev(account, worker);
  if (dev.enabled || dev.previews_enabled) {
    const [what, off] = dev.enabled ? ["a workers.dev address", "its workers.dev address"] : ["its versions' workers.dev addresses", "its versions' workers.dev addresses"];
    problems.push({ what: `the Worker ${worker} is served at ${what} too`, by: "now", fix: async () => (await cf.setWorkersDev(account, worker, false), `Took ${worker} off ${off}; only ${hostname} serves it.`) });
  }
}

async function lookSending(env: DeployEnv, app: App, name: string, problems: Problem[]): Promise<void> {
  if (!env.resend) return void problems.push({ what: `${app.name} cannot send email, since this instance has no Resend key`, by: "person", todo: "The super admin adds one in Settings, Email." });
  const resend = env.resend;
  const domain = await resend.findDomain(name);
  const owner = await mailOwner(env, app, name);
  if (!domain) {
    const what = `Resend no longer holds the sending domain ${name}`;
    if (!owner) return void problems.push({ what, by: "person", todo: "Add it back in Resend, Domains (https://resend.com/domains), or choose another domain in the app's settings." });
    const sender = (await env.sender.get()) ?? { app: owner.name, domain: name };
    return void problems.push({ what, by: "now", fix: async () => (await ensureMailDomain(env, owner, sender, quiet), `Made the sending domain ${name} and its DNS records again in Resend, which no longer held it.`) });
  }
  const missing = owner ? await missingMailRecords(env, owner, domain) : [];
  if (missing.length) {
    const records = list(missing.map(({ record }) => `${record.name} (${record.type})`));
    const [are, were] = missing.length === 1 ? ["the DNS record", "was"] : ["the DNS records", "were"];
    problems.push({ what: `${are} ${records}, which email from ${name} needs, ${missing.length === 1 ? "is" : "are"} missing`, by: "now", fix: async () => (await ensureMailRecords(env, owner!, domain), `Put back ${are} ${records}, which ${were} missing.`) });
  } else if (domain.status !== "verified") {
    const what = `Resend has not verified the sending domain ${name} yet, so no email sends from it`;
    if (owner) problems.push({ what, by: "waiting", ask: () => resend.verify(domain.id), todo: "It usually does within the hour, and this goes away by itself once it has; https://resend.com/domains shows which record it is waiting for." });
    else problems.push({ what, by: "person", todo: "Finish its verification in Resend, Domains (https://resend.com/domains)." });
  }
}

// A key of the Worker's own, as instances before the Mailer gave, sends as any app: none that sends through the Mailer keeps one.
async function lookKeys(env: DeployEnv, { worker, hostname, secrets }: Setup, facts: Facts, held: boolean, problems: Problem[]): Promise<void> {
  const secret = held && !secrets.includes("EMAIL_API_KEY");
  if (!facts.mail && !secret) return;
  if (!secret && !(env.resend && (await keysOf(env.resend, [hostname])).length)) return;
  problems.push({
    what: `the Worker ${worker} still has a Resend key of its own, which could send as any app`,
    by: "now",
    fix: async () => {
      if (env.resend) await dropKeys(env.resend, [hostname]);
      if (secret) await env.cf.deleteSecret(env.account, worker, "EMAIL_API_KEY");
      return `Deleted ${worker}'s own Resend key${facts.mail ? "; it sends email through the instance now" : ""}.`;
    },
  });
}

// How far a run got putting things right, kept between its looks.
export interface Settling {
  tried: string[];
  looks: number;
  waited: number;
}

// What was just made can take a moment to show, and Cloudflare's API can fail for one.
const LOOK: Wait = { wait: 5_000 };
export const LOOKS = 6;
// Resend checks new DNS records within minutes, mostly; half an hour is given.
const MAIL_LOOK: Wait = { wait: 15_000 };
export const MAIL_LOOKS = 120;

export const OLDER = "it was deployed before this version of the instance, which has since learned to give apps more";

const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1);
export const sentence = (p: Problem) => `${capital(p.what)}.${"todo" in p ? ` ${p.todo}` : ""}`;

// What only a look finds, for the scheduled check: each thing not as described, in a sentence, changing
// nothing. None for an app that never deployed, whose own run says why.
export async function compare(env: DeployEnv, app: App, target: Target): Promise<string[]> {
  const facts = factsOf(app, target);
  if (facts) return (await look(env, app, target, facts)).map(sentence);
  return target.kind === "prod" && !app.deployed ? [] : [`${nameOf(app.name, target)} needs a new deploy: ${OLDER}.`];
}

export class NotInPlace extends SetupError {}

// One look at the whole setup, putting right what can be and saying each thing it did. Answers true once
// everything is as described, to look again after a while, or what only a new deploy puts right; what is
// left after that fails, saying what, why and what to do. Never deletes or replaces what holds data.
export async function settle(env: DeployEnv, app: App, target: Target, facts: Facts, say: Say, at: Settling): Promise<true | Wait | { deploy: string[] }> {
  // Said again before what stops the run, which then reads as what the check found.
  const checking = () => say.doing("Checking that everything the app needs is in place");
  await checking();
  let problems: Problem[];
  try {
    problems = await look(env, app, target, facts);
  } catch (error) {
    if (!momentary(error) || ++at.looks >= LOOKS) throw error;
    return LOOK;
  }
  if (!problems.length) return true;

  const failed: string[] = [];
  let fixed = false;
  for (const p of problems) {
    if (at.tried.includes(p.what)) continue;
    if (p.by === "waiting") {
      try {
        await p.ask?.();
        at.tried.push(p.what);
      } catch (error) {
        // Asked again at the next look, which the wait has anyway.
        if (!momentary(error)) throw error;
      }
    }
    if (p.by !== "now") continue;
    await say.doing(`Putting right: ${p.what}`);
    try {
      const did = await p.fix();
      at.tried.push(p.what);
      fixed = true;
      await say.done(did);
    } catch (error) {
      if (momentary(error) && ++at.looks < LOOKS) return LOOK;
      if (!(error instanceof SetupError)) throw error;
      failed.push(`${capital(p.what)}, and could not be put back. ${error.message}${error instanceof MissingPermission ? " Add it to the instance's token in Cloudflare, Manage Account, Account API Tokens; editing a token keeps its value." : ""}`);
    }
  }
  // Everything that can be done is, before what can't be stops the run.
  if (fixed && !failed.length) return { wait: 1_000 };
  await checking();

  const stuck = problems.filter((p) => p.by === "person");
  if (failed.length || stuck.length) throw new NotInPlace([...failed, ...problems.filter((p) => p.by !== "now").map(sentence)].join(" "));
  const deploy = problems.filter((p) => p.by === "deploy");
  if (deploy.length) return { deploy: deploy.map((p) => p.what) };
  const lagging = problems.filter((p) => p.by === "now");
  if (lagging.length) {
    if (++at.looks < LOOKS) return LOOK;
    throw new NotInPlace(`${lagging.map((p) => `${capital(p.what)} still, though putting it back was accepted.`).join(" ")} Put it right tries again.`);
  }
  await say.doing(`Waiting: ${problems[0]!.what}`);
  if (++at.waited < MAIL_LOOKS) return MAIL_LOOK;
  throw new NotInPlace(`The app is live, but ${problems.map((p) => (p.by === "waiting" ? `${p.what}. ${p.todo}` : sentence(p))).join(" ")}`);
}
