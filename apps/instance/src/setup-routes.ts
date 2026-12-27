// What the super admin, or whoever claims or resets the instance, starts by handing it a secret: what the
// page or GitHub gave is checked here, while they wait, and saving it is a run (keys.ts).

import { ownMail } from "./apps.ts";
import type { AppContext } from "./app-routes.ts";
import { Cloudflare, SetupError } from "./cloudflare.ts";
import { claimed } from "./complete.ts";
import { appInstallUrl, convert } from "./github.ts";
import { startInstanceRun, type InstanceRun, type InstanceRunKind } from "./instance-runs.ts";
import type { Held } from "./keys.ts";
import type { Run } from "./deploy.ts";
import { EMAIL, findSelf, type InstanceRecord, type Viewer } from "./setup.ts";

const DOES: Partial<Record<InstanceRunKind, string>> = {
  token: "Another token is",
  neon: "Another Neon key is",
  resend: "Another Resend key is",
  app: "A GitHub App's credentials are",
  claim: "Another token and email are",
};

async function start(ctx: AppContext, kind: InstanceRunKind, by: string, done: string[], held: Held): Promise<{ run: string }> {
  const { run, already } = await startInstanceRun(ctx, kind, by, { done: [...done], held });
  if (already) throw new SetupError(`${DOES[kind]} still being saved${run.doing ? `: ${run.doing.what}` : ""}. Try again in a moment.`);
  return { run: run.id };
}

async function keyCheck(ctx: AppContext, url: string, key: string, refused: (status: number, body: Record<string, unknown> | undefined) => string | undefined): Promise<void> {
  // Called unbound, as Workers' fetch requires.
  const response = await (0, ctx.fetcher)(url, { headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": "celsoft-platform-instance" } });
  if (response.ok) return;
  const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  throw new SetupError(refused(response.status, body) ?? `Refused (${response.status}${body?.message ? `: ${String(body.message)}` : ""}).`);
}

// Replaces the instance's token, from Settings or once the old one stopped working.
export async function replaceToken(ctx: AppContext, who: Viewer, input: string, done: string[]) {
  const record = await claimed(ctx);
  const token = input.trim();
  if (!token) throw new SetupError("Paste the token you created.");
  if (record.setup?.setupToken && token === ctx.secrets.CLOUDFLARE_API_TOKEN) throw new SetupError("This is the setup token, which the instance runs with now. Create the running token with Create token, and paste that one.");
  if (!(await new Cloudflare(token, ctx.fetcher).accounts()).some((a) => a.id === record.account)) throw new SetupError("This token does not reach the Cloudflare account running this instance; create it in that account.");
  done.push("Reaches the account running this instance.");
  return start(ctx, "token", who.email, done, { value: token });
}

export async function neon(ctx: AppContext, who: Viewer, input: string, done: string[]) {
  await claimed(ctx);
  const key = input.trim();
  if (!key) throw new SetupError("Paste the Neon API key.");
  await keyCheck(ctx, "https://console.neon.tech/api/v2/projects?limit=1", key, (status, body) =>
    status === 401 ? "Neon did not accept this key; check it was copied whole." : `Neon refused the key (${status}${body?.message ? `: ${String(body.message)}` : ""}).`,
  );
  done.push("Neon accepted the key and lists the organization's projects.");
  return start(ctx, "neon", who.email, done, { value: key });
}

export async function resend(ctx: AppContext, who: Viewer, input: string, done: string[]) {
  await claimed(ctx);
  const key = input.trim();
  if (!key) throw new SetupError("Paste the Resend API key.");
  await keyCheck(ctx, "https://api.resend.com/domains", key, (status, body) =>
    body?.name === "restricted_api_key" ? "This key can only send email; create one with Full access." : status === 401 || status === 400 ? "Resend did not accept this key; check it was copied whole." : undefined,
  );
  done.push("Resend accepted the key with full access.");
  return start(ctx, "resend", who.email, done, { value: key });
}

// GitHub's return from making the App. Its credentials are saved while the admin goes straight on to install it.
export async function githubCreated(ctx: AppContext, who: Viewer, code: string, state: string, done: string[]) {
  const record = await claimed(ctx);
  if (!state || state !== record.setup?.githubState) throw new SetupError("This link did not come from this instance's latest GitHub step; start the GitHub App step again.");
  const { ownerId, ...app } = await convert(code, ctx.fetcher);
  done.push(`GitHub App ${app.slug} created under ${app.owner}.`);
  await ctx.store.change({ kind: "set", fields: {}, progress: { githubState: undefined } });
  const run = await start(ctx, "app", who.email, done, { value: JSON.stringify(app), github: { slug: app.slug, owner: app.owner, ownerId } });
  return { ...run, install: appInstallUrl(app, ownerId) };
}

export async function githubInstalled(ctx: AppContext, who: Viewer, installationId: string) {
  await claimed(ctx);
  const installation = Number(installationId);
  if (!Number.isInteger(installation) || installation <= 0) throw new SetupError("GitHub did not say where the app was installed; install it from this page again.");
  const { run } = await startInstanceRun(ctx, "install", who.email, { installation });
  return { run: run.id };
}

// Reserves the instance, before it is claimed or to reset who its super admin is. Anyone can ask, so only
// a token for the account running it gets as far as a run, and that run is only for whoever holds its id.
export async function submitReservation(ctx: AppContext, input: { token: string; email: string; resetting: boolean }, done: string[]) {
  const token = input.token.trim();
  const email = input.email.trim().toLowerCase();
  if (!token) throw new SetupError("Paste the token you created.");
  if (!EMAIL.test(email)) throw new SetupError("Enter a valid email address.");
  const { account, script } = await findSelf(new Cloudflare(token, ctx.fetcher), ctx.self.version);
  done.push(`Token accepted: it reaches the account running this instance, the Worker ${script}.`);
  const appAdmins = [...new Set((await ctx.apps.list()).flatMap((a) => a.admins))];
  return start(ctx, "claim", email, done, { value: token, claim: { email, account, script, appAdmins, resetting: input.resetting } });
}

// How saving each key last went, and making another app the default sender, for the pages that start them.
export async function keyRuns(ctx: AppContext, record: InstanceRecord): Promise<Record<string, InstanceRun | Run>> {
  const found: Record<string, InstanceRun | Run> = {};
  for (const kind of ["token", "neon", "resend", "app", "install"] as const) {
    const last = (await ctx.apps.instanceRuns(kind)).at(-1);
    if (last) found[kind] = last;
  }
  // The one that made this person the super admin saves the token too, which may still be going on.
  const claim = (await ctx.apps.instanceRuns("claim")).at(-1);
  if (claim?.by === record.email && (!found.token || claim.queuedAt > found.token.queuedAt)) found.token = claim;
  const app = record.sender && (await ctx.apps.get(record.sender.app));
  const sender = app && (await ctx.apps.runs(app.name)).findLast((r) => r.nominates);
  // One that failed was made good since when the app's own domain is the one shared after all.
  if (sender && !(sender.state === "failed" && record.sender!.domain === ownMail(app))) found.sender = sender;
  return found;
}
