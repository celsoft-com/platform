// What setup and Settings share: the instance's secrets as this version has them, whether its token
// works, starting its GitHub App, and whom Cloudflare Access lets in.

import { appAdmins, type AppStore } from "./apps.ts";
import { ACCESS_COOKIE, Cloudflare, SetupError } from "./cloudflare.ts";
import { differencesOf, manifest, manifestAction, type GitHubApp } from "./github.ts";
import { EMAIL, policyName, type InstanceRecord, type Progress, type Self, type Store } from "./setup.ts";

export const SECRETS = { github: "GITHUB_APP", neon: "NEON_API_KEY", resend: "RESEND_API_KEY" } as const;

// The Worker's secrets as this request's version sees them.
export interface Secrets {
  CLOUDFLARE_API_TOKEN?: string;
  GITHUB_APP?: string;
  NEON_API_KEY?: string;
  RESEND_API_KEY?: string;
}

export interface Context {
  store: Store;
  apps: AppStore;
  self: Self;
  secrets: Secrets;
  fetcher: typeof fetch;
}

export async function claimed(ctx: Context): Promise<InstanceRecord> {
  const record = await ctx.store.get();
  if (record?.state !== "claimed") throw new SetupError("This instance is not claimed yet.");
  return record;
}

export function stored(ctx: Context): Cloudflare {
  const token = ctx.secrets.CLOUDFLARE_API_TOKEN;
  if (!token) throw new SetupError("This instance has no Cloudflare token. If one was just saved, the instance is still restarting with it; otherwise create one at /admin.");
  return new Cloudflare(token, ctx.fetcher, true);
}

// Whether the instance's own token still works for its account, checked on every visit to the home page.
export async function tokenWorks(ctx: Context): Promise<boolean> {
  const record = await claimed(ctx);
  try {
    return (await stored(ctx).accounts()).some((a) => a.id === record.account);
  } catch (error) {
    if (error instanceof SetupError) return false;
    throw error;
  }
}

// Asks GitHub whether the instance's App has more or less than it needs, and keeps the answer for the pages. Whether
// it is `done` with an older App's Workflows permission takes reading repos, so only the scheduled check asks.
export async function watchGitHubApp(ctx: Context, done?: () => Promise<boolean>): Promise<string | undefined> {
  if (!ctx.secrets.GITHUB_APP) return undefined;
  const { widened, workflows, lacking } = await differencesOf(JSON.parse(ctx.secrets.GITHUB_APP) as GitHubApp, ctx.fetcher);
  const known = workflows && done ? await done() : undefined;
  const record = await ctx.store.get();
  const spare = known === undefined ? workflows && record?.spareWorkflows : known ? workflows : undefined;
  if (record?.widened !== widened || record?.spareWorkflows !== spare || JSON.stringify(record?.lacking) !== JSON.stringify(lacking)) await ctx.store.change({ kind: "set", fields: { widened, spareWorkflows: spare, lacking } });
  return widened;
}

async function progress(ctx: Context, change: Partial<Progress>, fields: Partial<InstanceRecord> = {}): Promise<void> {
  const next = await ctx.store.change({ kind: "set", fields, progress: change });
  await saved(ctx, next, ["setup", ...(Object.keys(fields) as (keyof InstanceRecord)[])]);
}

// Storage restarts when the Worker is redeployed, so a step reads back what it saved.
export async function saved(ctx: Context, next: InstanceRecord | undefined, keys: (keyof InstanceRecord)[]): Promise<void> {
  const back = await ctx.store.get();
  if (keys.some((key) => JSON.stringify(back?.[key]) !== JSON.stringify(next?.[key]))) throw new SetupError("This step could not be saved in this instance's storage; try again.");
}

// The form that sends the manifest to GitHub, and the state GitHub must hand back with its code.
export async function githubStart(ctx: Context, owner: string): Promise<{ action: string; manifest: string }> {
  const record = await claimed(ctx);
  const name = owner.trim();
  if (!/^[A-Za-z0-9-]*$/.test(name)) throw new SetupError("Enter a GitHub org name, or leave it empty for your own account.");
  const state = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await progress(ctx, { githubState: state });
  return { action: manifestAction(name, state), manifest: manifest(ctx.self.host, record.script) };
}

export async function admins(ctx: Context, input: string, done: string[]): Promise<void> {
  const record = await claimed(ctx);
  const emails = [...new Set(input.split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))].filter((e) => e !== record.email);
  const bad = emails.filter((e) => !EMAIL.test(e));
  if (bad.length) throw new SetupError(`Not valid email addresses: ${bad.join(", ")}.`);
  await syncAccess(ctx, record, emails);
  await secureAccessApp(stored(ctx), record);
  done.push(emails.length ? `Cloudflare Access lets in ${emails.join(", ")} as platform admins.` : "No platform admins; only you can sign in.");
  await progress(ctx, {}, { admins: emails });
}

// Whom the instance's Access rule lets in; nobody when the rule is gone.
export async function admitted(ctx: Context, record: InstanceRecord): Promise<Set<string>> {
  const cf = stored(ctx);
  const policy = (await cf.policies(record.account)).find((p) => p.name === policyName(record.script));
  if (!policy) return new Set();
  return new Set((await cf.policy(record.account, policy.id)).include?.flatMap((r) => r.email?.email ?? []));
}

// Cloudflare Access lets in exactly the super admin, the platform admins and every app's admins, but for an app about to go.
export async function syncAccess(ctx: Context, record: InstanceRecord, platformAdmins = record.admins ?? [], without?: string): Promise<void> {
  const cf = stored(ctx);
  const name = policyName(record.script);
  const policy = (await cf.policies(record.account)).find((p) => p.name === name);
  if (!policy) throw new SetupError("This instance's Access rule is missing; reset the super admin at /reset to make it again.");
  const everyone = [...new Set([record.email, ...platformAdmins, ...(await appAdmins(ctx.apps, without))])];
  await cf.savePolicy(record.account, policy.id, name, everyone);
  const allowed = await admitted(ctx, record);
  const missing = everyone.filter((e) => !allowed.has(e));
  if (missing.length) throw new SetupError(`Cloudflare Access saved the rule but does not list ${missing.join(", ")}; try again.`);
}

// Corrects an Access app saved before its session cookie was set as ACCESS_COOKIE says; the
// saving the admins in Settings and the scheduled check after each deploy both call it.
export async function secureAccessApp(cf: Cloudflare, record: InstanceRecord): Promise<void> {
  const app = (await cf.apps(record.account)).find((a) => a.aud === record.aud);
  if (!app) throw new SetupError("This instance's Access application is missing; reset the super admin at /reset to make it again.");
  if (app.same_site_cookie_attribute === ACCESS_COOKIE.same_site_cookie_attribute && app.http_only_cookie_attribute === ACCESS_COOKIE.http_only_cookie_attribute) return;
  const policy = (await cf.policies(record.account)).find((p) => p.name === policyName(record.script))?.id;
  const idp = app.allowed_idps?.[0] ?? (await cf.identityProviders(record.account)).find((p) => p.type === "onetimepin")?.id;
  if (!policy || !idp) throw new SetupError("This instance's Access rule or sign-in method is missing; reset the super admin at /reset to make them again.");
  await cf.saveApp(record.account, app.id, { name: app.name ?? record.script, domain: app.domain, idp, policy });
}
