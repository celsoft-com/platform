// Complete setup: the six steps the super admin takes on the admin page so the instance can
// deploy apps. Each step checks its own work and adds what it confirmed to `done`.

import { appAdmins, type AppStore } from "./apps.ts";
import { APP_PERMISSIONS, Cloudflare, MissingPermission, SetupError, type Zone } from "./cloudflare.ts";
import { parse } from "jsonc-parser";
import { appInstallUrl, convert, installationRepos, manifest, manifestAction, Source, type GitHubApp } from "./github.ts";
import { EMAIL, policyName, TOKEN_SECRET, type InstanceRecord, type Progress, type Self, type Store } from "./setup.ts";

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
  if (!token) throw new SetupError("This instance has no Cloudflare token. If you just saved one, wait a few seconds for the new version to deploy, then reload; otherwise create one on the Wider token step.");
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

async function progress(ctx: Context, record: InstanceRecord, change: Partial<Progress>, admins = record.admins): Promise<void> {
  const next = { ...record, admins, setup: { ...record.setup, ...change } };
  await ctx.store.put(next);
  if (JSON.stringify(await ctx.store.get()) !== JSON.stringify(next)) throw new SetupError("This step could not be saved in this instance's storage; try again.");
}

async function saveSecret(cf: Cloudflare, record: InstanceRecord, name: string, value: string, done: string[], what: string): Promise<void> {
  await cf.setSecret(record.account, record.script, name, value);
  if (!(await cf.secrets(record.account, record.script)).some((s) => s.name === name)) throw new SetupError(`Cloudflare accepted ${what} as a secret but does not list it; try again.`);
  done.push(`Saved ${what} as this instance's secret ${name}.`);
}

export async function widerToken(ctx: Context, input: string, done: string[]): Promise<void> {
  const record = await claimed(ctx);
  const token = input.trim();
  if (!token) throw new SetupError("Paste the token you created.");
  const cf = new Cloudflare(token, ctx.fetcher);
  if (!(await cf.accounts()).some((a) => a.id === record.account)) throw new SetupError("This token does not reach the Cloudflare account running this instance; create it in that account.");
  done.push("Reaches the account running this instance.");

  // Every permission is checked, so one edit of the token can fix all that is missing.
  const missing = new Set<string>();
  const check = async (label: string, run: () => Promise<unknown>): Promise<boolean> => {
    try {
      await run();
      if (label) done.push(`${label}: reachable.`);
      return true;
    } catch (error) {
      if (!(error instanceof MissingPermission)) throw error;
      missing.add(error.permission);
      return false;
    }
  };
  await check("Workers", () => cf.servingVersions(record.account, record.script));
  await check("Cloudflare Access", async () => {
    await cf.identityProviders(record.account);
    await cf.apps(record.account);
  });
  await check("Hyperdrive", () => cf.hyperdrives(record.account));
  await check("R2 storage", () => cf.buckets(record.account));
  let zones: Zone[] = [];
  if (await check("", async () => (zones = await cf.zones(record.account)))) {
    if (!zones.length) throw new SetupError("The token reaches none of this account's domains; edit it in Cloudflare so its zone permissions cover all zones, then paste it again.");
    let reached = true;
    for (const zone of zones) {
      reached = (await check("", () => cf.dnsRecords(zone.id))) && reached;
      reached = (await check("", () => cf.routes(zone.id))) && reached;
    }
    if (reached) done.push(`DNS and Worker routes: reachable on all ${zones.length} domains (${zones.map((z) => z.name).join(", ")}).`);
  }
  if (missing.size) {
    const unchecked = missing.has(APP_PERMISSIONS.zones) ? ` Without ${APP_PERMISSIONS.zones}, ${APP_PERMISSIONS.dns} and ${APP_PERMISSIONS.routes} could not be checked; make sure it has those too.` : "";
    throw new SetupError(
      `The token is missing ${[...missing].join(", ")}.${unchecked} In Cloudflare, open Manage Account, then Account API Tokens, edit this token, add ${missing.size === 1 ? "that permission" : "those permissions"} (zone ones on all zones), save, and paste the same token here again; editing keeps its value.`,
    );
  }
  await saveSecret(cf, record, TOKEN_SECRET, token, done, "the wider token");
  await progress(ctx, record, { token: true });
}

// The form that sends the manifest to GitHub, and the state GitHub must hand back with its code.
export async function githubStart(ctx: Context, owner: string): Promise<{ action: string; manifest: string }> {
  const record = await claimed(ctx);
  const name = owner.trim();
  if (!/^[A-Za-z0-9-]*$/.test(name)) throw new SetupError("Enter a GitHub org name, or leave it empty for your own account.");
  const state = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await progress(ctx, record, { githubState: state });
  return { action: manifestAction(name, state), manifest: manifest(ctx.self.host, record.script) };
}

// Once the app is made, the admin goes straight on to install it on the instance's repo.
export async function githubCreated(ctx: Context, code: string, state: string, done: string[]): Promise<{ install: string }> {
  const record = await claimed(ctx);
  if (!state || state !== record.setup?.githubState) throw new SetupError("This link did not come from this instance's latest GitHub step; start the GitHub App step again.");
  const { ownerId, ...app } = await convert(code, ctx.fetcher);
  done.push(`GitHub App ${app.slug} created under ${app.owner}.`);
  await saveSecret(stored(ctx), record, SECRETS.github, JSON.stringify(app), done, "the GitHub App's credentials");
  await progress(ctx, record, { githubState: undefined, github: { slug: app.slug, owner: app.owner, ownerId } });
  return { install: appInstallUrl(app, ownerId) };
}

const INSTANCE_WORKER = "apps/instance/src/worker.ts";

// GitHub's return from installing the app: the instance's repo is the one it was given that runs the instance.
export async function githubInstalled(ctx: Context, installationId: string, done: string[]): Promise<void> {
  const record = await claimed(ctx);
  if (!record.setup?.github) throw new SetupError("Create the GitHub App first.");
  const secret = ctx.secrets.GITHUB_APP;
  if (!secret) throw new SetupError("The GitHub App's credentials are still deploying; wait a few seconds, then reload this page.");
  const app = JSON.parse(secret) as GitHubApp;
  if (record.repo && (await new Source(record.repo.owner, record.repo.name, app, ctx.fetcher).installed())) {
    done.push(`The app is on this instance's repo, ${record.repo.owner}/${record.repo.name}.`);
    return;
  }
  const id = Number(installationId);
  if (!Number.isInteger(id) || id <= 0) throw new SetupError("GitHub did not say where the app was installed; install it from this page again.");
  const found = await installationRepos(app, id, ctx.fetcher);
  if (found.selection !== "selected") throw new SetupError(`The app was given all repositories. In its installation settings, ${found.settings}, choose Only select repositories, pick this instance's repo, and save.`);
  const instances = found.repos.filter((r) => r.wrangler && (parse(r.wrangler, [], { allowTrailingComma: true }) as { main?: string } | undefined)?.main === INSTANCE_WORKER);
  const named = instances.length > 1 ? instances.filter((r) => (parse(r.wrangler!, [], { allowTrailingComma: true }) as { name?: string }).name === record.script) : instances;
  const listed = found.repos.map((r) => `${r.owner}/${r.name}`).join(", ") || "none";
  if (named.length !== 1) throw new SetupError(`None of the repos the app was given (${listed}) is the one this instance runs from. In its installation settings, ${found.settings}, add the repo Deploy to Cloudflare made, and save.`);
  const repo = named[0]!;
  const next = { ...record, repo: { owner: repo.owner, name: repo.name, branch: repo.defaultBranch } };
  await ctx.store.put(next);
  if (JSON.stringify(await ctx.store.get()) !== JSON.stringify(next)) throw new SetupError("This step could not be saved in this instance's storage; try again.");
  done.push(`This instance's repo is ${repo.owner}/${repo.name}; updates merge into its ${repo.defaultBranch}.`);
}

async function keyCheck(ctx: Context, url: string, key: string, refused: (status: number, body: Record<string, unknown> | undefined) => string | undefined): Promise<void> {
  // Called unbound, as Workers' fetch requires.
  const response = await (0, ctx.fetcher)(url, { headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": "celsoft-platform-instance" } });
  if (response.ok) return;
  const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  throw new SetupError(refused(response.status, body) ?? `Refused (${response.status}${body?.message ? `: ${String(body.message)}` : ""}).`);
}

export async function neon(ctx: Context, input: string, done: string[]): Promise<void> {
  const record = await claimed(ctx);
  const key = input.trim();
  if (!key) throw new SetupError("Paste the Neon API key.");
  await keyCheck(ctx, "https://console.neon.tech/api/v2/projects?limit=1", key, (status, body) =>
    status === 401 ? "Neon did not accept this key; check it was copied whole." : `Neon refused the key (${status}${body?.message ? `: ${String(body.message)}` : ""}).`,
  );
  done.push("Neon accepted the key and lists the organization's projects.");
  await saveSecret(stored(ctx), record, SECRETS.neon, key, done, "the Neon key");
  await progress(ctx, record, { neon: true });
}

export async function resend(ctx: Context, input: string, done: string[]): Promise<void> {
  const record = await claimed(ctx);
  const key = input.trim();
  if (!key) throw new SetupError("Paste the Resend API key.");
  await keyCheck(ctx, "https://api.resend.com/domains", key, (status, body) =>
    body?.name === "restricted_api_key" ? "This key can only send email; create one with Full access." : status === 401 || status === 400 ? "Resend did not accept this key; check it was copied whole." : undefined,
  );
  done.push("Resend accepted the key with full access.");
  await saveSecret(stored(ctx), record, SECRETS.resend, key, done, "the Resend key");
  await progress(ctx, record, { resend: true });
}

export async function admins(ctx: Context, input: string, done: string[]): Promise<void> {
  const record = await claimed(ctx);
  const emails = [...new Set(input.split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))].filter((e) => e !== record.email);
  const bad = emails.filter((e) => !EMAIL.test(e));
  if (bad.length) throw new SetupError(`Not valid email addresses: ${bad.join(", ")}.`);
  await syncAccess(ctx, record, emails);
  done.push(emails.length ? `Cloudflare Access lets in ${emails.join(", ")} as platform admins.` : "No platform admins; only you can sign in.");
  await progress(ctx, record, {}, emails);
}

// Cloudflare Access lets in exactly the super admin, the platform admins and every app's admins.
export async function syncAccess(ctx: Context, record: InstanceRecord, platformAdmins = record.admins ?? []): Promise<void> {
  const cf = stored(ctx);
  const name = policyName(record.script);
  const policy = (await cf.policies(record.account)).find((p) => p.name === name);
  if (!policy) throw new SetupError("This instance's Access rule is missing; reset the super admin at /reset to make it again.");
  const everyone = [...new Set([record.email, ...platformAdmins, ...(await appAdmins(ctx.apps))])];
  await cf.savePolicy(record.account, policy.id, name, everyone);
  const allowed = new Set((await cf.policy(record.account, policy.id)).include?.map((r) => r.email?.email));
  const missing = everyone.filter((e) => !allowed.has(e));
  if (missing.length) throw new SetupError(`Cloudflare Access saved the rule but does not list ${missing.join(", ")}; try again.`);
}
