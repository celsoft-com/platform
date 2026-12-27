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

// One statement, so a failure changes nothing. No row when no account has the email.
const RESET = `with target as (select id from "user" where email = $1),
  demoted as (update "user" set role = 'user', updated_at = now() where 'owner' = any(string_to_array(replace(role, ' ', ''), ',')) and id <> (select id from target)),
  promoted as (update "user" set role = 'owner', email_verified = true, banned = false, ban_reason = null, ban_expires = null, updated_at = now() where id = (select id from target) returning id),
  changed as (update account set password = $2, updated_at = now() where user_id = (select id from target) and provider_id = 'credential' returning id),
  added as (insert into account (account_id, provider_id, user_id, password) select id::text, 'credential', id, $2 from target where not exists (select 1 from changed)),
  ended as (delete from session where user_id = (select id from target))
  select id from promoted`;

// Answers with the account's email.
export async function resetOwner(env: { neon: Neon; fetcher: typeof fetch }, app: App, target: Target, email: unknown, password: unknown): Promise<string> {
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
  const found = await query(env.fetcher, uri, RESET, [address, await hashPassword(password)]);
  if (!found.length) throw new SetupError(`No account of ${name} uses ${address}, so nothing changed. Sign up with it there first, invited by the owner or an admin if sign-up is by invitation, then reset the owner here.`);
  return address;
}
