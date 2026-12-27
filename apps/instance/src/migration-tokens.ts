// Migration tokens: a short-lived API token the instance makes in a site's own database, for a
// migration script, with the Cloudflare and Neon access it already holds. The token is sealed to the
// agent that asked, so only a program holding that agent's key ever reads it. docs/design.md
// section 16, Migration tokens, is the design.

import { sees } from "./app-routes.ts";
import type { App, AppStore } from "./apps.ts";
import { SetupError, type Cloudflare } from "./cloudflare.ts";
import type { Neon } from "./neon.ts";
import type { Viewer } from "./setup.ts";

export interface MigrationEnv {
  cf: Cloudflare;
  neon: Neon;
  account: string;
  apps: AppStore;
  fetcher: typeof fetch;
  now: () => number;
}

export const MINUTES = { default: 30, max: 60 };
// The levels an app's API tokens are capped at, and the prefix it gives them (packages/platform runtime/auth.ts).
const CAPS = ["read", "create", "write", "delete", "manage"];
const TOKEN_PREFIX = "pat_";
const SEAL_LABEL = "platform migration token ";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const base64url = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const unbase64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

type Row = Record<string, string | null>;

// One statement over Neon's SQL over HTTP, the way Neon's serverless driver sends it, answered as text.
export async function query(fetcher: typeof fetch, uri: string, sql: string, params: (string | null)[] = []): Promise<Row[]> {
  const host = new URL(uri).hostname.replace(/^[^.]+\./, "api.");
  const response = await fetcher(`https://${host}/sql`, {
    method: "POST",
    headers: { "content-type": "application/json", "Neon-Connection-String": uri, "Neon-Raw-Text-Output": "true", "Neon-Array-Mode": "true" },
    body: JSON.stringify({ query: sql, params }),
  });
  const result = (await response.json().catch(() => undefined)) as { fields?: { name: string }[]; rows?: (string | null)[][]; message?: string } | undefined;
  if (!response.ok || !result?.fields || !result.rows) throw new SetupError(`The database refused a query (${response.status}${result?.message ? `: ${result.message}` : ""}).`);
  const fields = result.fields;
  return result.rows.map((row) => Object.fromEntries(row.map((value, i) => [fields[i]!.name, value])));
}

interface Site {
  worker: string;
  uri: string;
  app?: App;
}

// A site's prod database: an instance app's own Neon project, or, for a Worker outside the instance,
// the Neon project its Hyperdrive connection points at, when the instance's Neon key reaches it.
async function locate(env: MigrationEnv, worker: string, who: Viewer): Promise<Site> {
  if (!worker) throw new SetupError("Name the Worker, an app of this instance or another Worker in the account.");
  const app = await env.apps.get(worker);
  if (app) {
    if (!sees(who, app)) throw new SetupError("No such app.");
    const project = app.resources.neonProject;
    if (!project) throw new SetupError(`${worker} has no database yet; deploy it first.`);
    const prod = (await env.neon.branches(project)).find((b) => b.default);
    if (!prod) throw new SetupError(`${worker}'s Neon project has no default branch.`);
    return { worker, uri: await env.neon.connectionUri(project, prod.id), app };
  }
  if (who.role !== "super") throw new SetupError(`${worker} is not an app of this instance, and only the super admin reaches a Worker outside it.`);
  if (!(await env.cf.script(env.account, worker))) throw new SetupError(`The account has no Worker named ${worker}.`);
  const binding = (await env.cf.scriptBindings(env.account, worker)).bindings.find((b) => b.type === "hyperdrive");
  if (!binding?.id) throw new SetupError(`${worker} has no Hyperdrive connection, so the instance cannot find its database.`);
  const hyperdrive = (await env.cf.hyperdriveList(env.account)).find((h) => h.id === binding.id);
  if (!hyperdrive) throw new SetupError(`${worker}'s Hyperdrive connection ${binding.id} is gone.`);
  const { host, database, user } = hyperdrive.origin;
  const found = await env.neon.byHost(host);
  if (found) return { worker, uri: await env.neon.connectionUri(found.project.id, found.branch, { database, role: user }) };
  throw new SetupError(`The instance's Neon key reaches no project holding ${worker}'s database (${host}); it was made with another Neon key, so the instance cannot reach it.`);
}

interface Owner {
  id: string;
  name: string;
  email: string;
  email_verified: string;
  image: string | null;
}

async function ownerOf(env: MigrationEnv, site: Site): Promise<Owner | undefined> {
  const [row] = await query(env.fetcher, site.uri, `select id, name, email, email_verified, image from "user" where role = 'owner' and banned is not true order by created_at limit 1`);
  return row as unknown as Owner | undefined;
}

// The old site's owner becomes the new site's, with the same id, email and password, so they sign in
// as they always have; one statement, so a failure leaves no half-made account.
async function bringOwner(env: MigrationEnv, from: Site, to: Site, done: string[]): Promise<Owner> {
  const owner = await ownerOf(env, from);
  if (!owner) throw new SetupError(`${from.worker} has no owner account to bring over.`);
  const [taken] = await query(env.fetcher, to.uri, `select role from "user" where email = $1`, [owner.email]);
  if (taken) throw new SetupError(`${to.worker} already has an account for ${owner.email} that is not its owner, so the instance will not make another.`);
  const logins = await query(env.fetcher, from.uri, `select account_id, provider_id, password from account where user_id = $1 and provider_id = 'credential'`, [owner.id]);
  await query(
    env.fetcher,
    to.uri,
    `with made as (insert into "user" (id, name, email, email_verified, image, role) values ($1, $2, $3, $4, $5, 'owner') returning id)
     insert into account (account_id, provider_id, user_id, password)
     select l.account_id, l.provider_id, made.id, l.password from made, json_to_recordset($6::json) as l(account_id text, provider_id text, password text)`,
    [owner.id, owner.name, owner.email, owner.email_verified, owner.image, JSON.stringify(logins)],
  );
  done.push(`Brought ${owner.email}, the owner of ${from.worker}, over to ${to.worker} as its owner${logins.length ? ", with their password" : ""}.`);
  return owner;
}

async function pad(agentKey: string, id: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(agentKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${SEAL_LABEL}${id}`)));
}

// The token's 32 random bytes XOR HMAC-SHA256(agent key, label and token id): a one-time pad only the
// key's holder can make, since each id is used once.
async function seal(agentKey: string, id: string, secret: Uint8Array): Promise<string> {
  const p = await pad(agentKey, id);
  return base64url(secret.map((b, i) => b ^ p[i]!));
}

export async function unseal(agentKey: string, id: string, sealed: string): Promise<string> {
  const p = await pad(agentKey, id);
  return `${TOKEN_PREFIX}${base64url(unbase64url(sealed).map((b, i) => b ^ p[i]!))}`;
}

async function hashed(token: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

export async function vend(env: MigrationEnv, who: Viewer, agentKey: string | undefined, body: Record<string, unknown>, done: string[]) {
  if (!who.agent || who.connector || !agentKey) throw new SetupError("Only an agent asks for a migration token, and only its own key opens it.");
  const worker = text(body.worker);
  const asked = body.cap === undefined ? undefined : text(body.cap);
  if (asked !== undefined && !CAPS.includes(asked)) throw new SetupError(`A token's cap is one of ${CAPS.join(", ")}.`);
  const minutes = body.minutes === undefined ? MINUTES.default : body.minutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > MINUTES.max) throw new SetupError(`A migration token lasts 1 to ${MINUTES.max} minutes.`);
  const site = await locate(env, worker, who);
  // A Worker outside the instance reads unless a higher cap is asked for by name.
  const cap = asked ?? (site.app ? "manage" : "read");

  let owner = await ownerOf(env, site);
  const from = text(body.ownerFrom);
  if (!owner) {
    if (!from) throw new SetupError(`${worker} has no owner account yet. Name the site it migrates from as ownerFrom, and its owner is brought over first.`);
    owner = await bringOwner(env, await locate(env, from, who), site, done);
  } else if (from) {
    // A token for a site migrated into must act as the old site's owner, never as whoever took the
    // new site first.
    const source = await locate(env, from, who);
    const theirs = await ownerOf(env, source);
    if (!theirs) throw new SetupError(`${from} has no owner account to compare with ${worker}'s.`);
    if (theirs.id !== owner.id) throw new SetupError(`${worker} already has an owner, ${owner.email}, who is not ${from}'s owner, ${theirs.email}; the instance makes no token for a migration into it. Check who made that account before going on.`);
  }

  const secret = crypto.getRandomValues(new Uint8Array(32));
  const token = `${TOKEN_PREFIX}${base64url(secret)}`;
  const id = crypto.randomUUID();
  const expires = new Date(env.now() + minutes * 60_000).toISOString();
  await query(
    env.fetcher,
    site.uri,
    `insert into apikey (id, name, start, prefix, reference_id, key, enabled, expires_at, metadata) values ($1, $2, $3, $4, $5, $6, true, $7, $8)`,
    [id, `migration, for ${who.agent}`, token.slice(0, 6), TOKEN_PREFIX, owner.id, await hashed(token), expires, JSON.stringify({ cap, migration: true })],
  );
  done.push(`Made a ${cap} token for ${worker}, acting as ${owner.email}, until ${expires}.`);
  return { id, worker, cap, expires, sealed: await seal(agentKey, id, secret) };
}

// Only tokens the instance made for a migration are revoked here; a person's own tokens are theirs.
export async function revoke(env: MigrationEnv, who: Viewer, body: Record<string, unknown>, done: string[]) {
  const id = text(body.id);
  if (!UUID.test(id)) throw new SetupError("Name the migration token by its id.");
  const site = await locate(env, text(body.worker), who);
  const gone = await query(env.fetcher, site.uri, `delete from apikey where id = $1 and metadata::jsonb ->> 'migration' = 'true' returning id`, [id]);
  done.push(gone.length ? `Revoked migration token ${id} on ${site.worker}.` : `${site.worker} holds no migration token ${id}; it was revoked already.`);
}
