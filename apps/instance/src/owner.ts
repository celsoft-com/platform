// Owner recovery: makes an account an app already has its only owner, with a new password, in the app's
// own database. docs/design.md section 13, Owner recovery, is the design.

import { scryptAsync } from "@noble/hashes/scrypt.js";
import { nameOf, targetKey, targetsOf } from "./app-setup.ts";
import { emptyPreview, names, PREVIEWS_BRANCH, type App, type Target } from "./apps.ts";
import { SetupError } from "./cloudflare.ts";
import { query, type Neon } from "./neon.ts";
import { EMAIL } from "./setup.ts";

// The lengths the app's own sign-in takes, Better Auth's defaults.
const PASSWORD = { min: 8, max: 128 };

// Where the app has accounts, so an owner to reset: its prod and each preview deployed with sign-in.
export const ownerTargets = (app: App): Target[] => targetsOf(app).filter((t) => app.setups?.[targetKey(t)]?.auth);

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// As Better Auth hashes one (@better-auth/utils/password), whose own code needs Node's crypto, which this Worker lacks.
async function hashPassword(password: string): Promise<string> {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return `${salt}:${hex(await scryptAsync(password.normalize("NFKC"), salt, { N: 16384, r: 16, p: 1, dkLen: 64 }))}`;
}

// What acts as an account besides its sessions: its AI clients' consents and tokens, and its API tokens.
// An app on an older framework lacks some of these tables.
const ACCESS: Record<string, string> = { oauth_consent: "user_id", mcp_cap: "user_id", oauth_access_token: "user_id", oauth_refresh_token: "user_id", apikey: "reference_id" };
const HAS = `select name from unnest(string_to_array($1, ',')) name where to_regclass(name) is not null`;

// One statement, so a failure changes nothing. No row when no account has the email.
const reset = (tables: string[]) => `with target as (select id from "user" where email = $1),
  demoted as (update "user" set role = 'user', updated_at = now() where 'owner' = any(string_to_array(replace(role, ' ', ''), ',')) and id <> (select id from target) returning email),
  promoted as (update "user" set role = 'owner', email_verified = true, banned = false, ban_reason = null, ban_expires = null, updated_at = now() where id = (select id from target) returning id),
  changed as (update account set password = $2, updated_at = now() where user_id = (select id from target) and provider_id = 'credential' returning id),
  added as (insert into account (account_id, provider_id, user_id, password) select id::text, 'credential', id, $2 from target where not exists (select 1 from changed)),
  ${tables.map((table) => `ended_${table} as (delete from ${table} where ${ACCESS[table]} = (select id from target)),`).join("\n  ")}
  ended as (delete from session where user_id = (select id from target))
  select id, (select string_agg(email, ', ') from demoted) as former from promoted`;

// Answers with what it did, and what it ended and did not.
export async function resetOwner(env: { neon: Neon; fetcher: typeof fetch }, app: App, target: Target, email: unknown, password: unknown): Promise<string[]> {
  const address = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!EMAIL.test(address)) throw new SetupError("Give the email of an account the app already has.");
  if (typeof password !== "string" || password.length < PASSWORD.min || password.length > PASSWORD.max) throw new SetupError(`The password must be ${PASSWORD.min} to ${PASSWORD.max} characters.`);
  const name = nameOf(app.name, target);
  if (target.kind === "preview" && !app.previews.includes(target.pr)) throw new SetupError(`${app.name} has no preview ${target.pr}.`);
  if (app.setups?.[targetKey(target)]?.auth === false) throw new SetupError(`${name} has no sign-in, so it has no owner.`);
  const project = app.resources.neonProject;
  if (!project) throw new SetupError(`${app.name} has no database yet; deploy it first.`);
  const empty = emptyPreview(app, target);
  const { branch: copy, database } = names(app.name, target);
  const wanted = empty ? PREVIEWS_BRANCH : copy;
  const branch = (await env.neon.branches(project)).find((b) => (wanted ? b.name === wanted : b.default));
  const own = empty && branch ? (await env.neon.databases(project, branch.id)).find((d) => d.name === database) : undefined;
  if (!branch || (empty && !own)) throw new SetupError(`${name} has no database; deploy it again.`);
  const uri = await env.neon.connectionUri(project, branch.id, own && { database: own.name, role: own.owner_name });
  const tables = (await query(env.fetcher, uri, HAS, [Object.keys(ACCESS).join(",")])).map((r) => r.name!);
  const [found] = await query(env.fetcher, uri, reset(tables), [address, await hashPassword(password)]);
  if (!found) throw new SetupError(`No account of ${name} uses ${address}, so nothing changed. Sign up with it there first, invited by the owner or an admin if sign-up is by invitation, then reset the owner here.`);
  // Frameworks from before levels take a client's signed access token until it expires, whatever is deleted here.
  const lingers = tables.includes("mcp_cap") ? "" : " This app's framework is older than 0.65.0, so an AI client connected before can go on for up to an hour more.";
  return [
    `${address} is the owner of ${name}, with the new password.`,
    `Every session, API token and AI client of ${address} has ended, though a browser can stay signed in for up to a minute more. They sign in again, make new API tokens and connect their AI clients again.${lingers}`,
    ...(found.former ? [`${found.former}, the owner until now, is an ordinary user, and keeps their sessions, API tokens and AI clients with only an ordinary user's access.`] : []),
  ];
}
