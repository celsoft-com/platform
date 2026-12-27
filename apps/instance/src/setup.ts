// Initial setup: reserving the instance with a token and an email, and claiming it when that
// email signs in through Cloudflare Access. docs/design.md section 16 is the design.

import { accessEmail } from "./access.ts";
import { APP_PERMISSIONS, Cloudflare, MissingPermission, SetupError, type Zone } from "./cloudflare.ts";
import type { Agent, AgentRequest } from "./agents.ts";
import type { Sender } from "./apps.ts";
import type { Change } from "./record.ts";

// No record means Unclaimed.
export interface InstanceRecord {
  state: "reserved" | "claimed";
  email: string;
  account: string;
  script: string;
  authDomain: string;
  aud: string;
  // The address the instance answers at, for the scheduled checks.
  host?: string;
  admins?: string[];
  setup?: Progress;
  // The instance's own repo, made by Deploy to Cloudflare, and the platform's source last merged into it.
  repo?: { owner: string; name: string; branch: string };
  source?: { ref: string; commit: string };
  available?: { ref: string; commit: string };
  agents?: Agent[];
  agentRequests?: AgentRequest[];
  sender?: Sender;
  // The version of the instance every app was last brought to, by its commit, or its build machine's version.
  convergedOn?: string;
  // What the scheduled checks could not do, by what they were doing.
  trouble?: Record<string, Trouble>;
  // The domains apps may have addresses under, as the super admin lists them; none means any of the account's.
  appDomains?: string[];
}

export interface Trouble {
  // The sentence that says it.
  error: string;
  since: string;
  // How many times in a row.
  missed: number;
}

// Where the platform's releases come from.
export const PLATFORM_SOURCE = { owner: "celsoft-com", name: "platform" } as const;

// Complete setup's steps, each kept once the instance has confirmed it.
export interface Progress {
  githubState?: string;
  // ownerId aims the install link at the app's owner; instances made before it was kept have none.
  github?: { slug: string; owner: string; ownerId?: number };
  neon?: boolean;
  resend?: boolean;
}

// Never a whole record written back: each change is applied to the record as stored, in one step.
export interface Store {
  get(): Promise<InstanceRecord | undefined>;
  change(change: Change): Promise<InstanceRecord | undefined>;
}

// What the Worker knows about itself: the version serving this request, when it was deployed, and the address it was reached at.
export interface Self {
  version: string;
  deployedAt?: string;
  host: string;
}

export const ADMIN_PATH = "/admin";
export const TOKEN_SECRET = "CLOUDFLARE_API_TOKEN";

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const policyName = (script: string) => `${script} super admin`;

// Each step it finishes is added to `done`, in words for the person setting up, so a failure shows how far it got.
export async function reserve(store: Store, self: Self, input: { token: string; email: string; appAdmins?: string[] }, done: string[] = [], fetcher: typeof fetch = fetch): Promise<InstanceRecord> {
  const token = input.token.trim();
  const email = input.email.trim().toLowerCase();
  if (!token) throw new SetupError("Paste the token you created.");
  if (!EMAIL.test(email)) throw new SetupError("Enter a valid email address.");
  const cf = new Cloudflare(token, fetcher);
  const { account, script } = await findSelf(cf, self.version);
  done.push(`Token accepted: it reaches the account running this instance, the Worker ${script}.`);
  await checkToken(cf, account, script, done, false);

  const org = (await cf.organization(account)) ?? (await cf.createOrganization(account));
  done.push(`Cloudflare Access is on for the account, team ${org.auth_domain}.`);
  const idp = (await cf.identityProviders(account)).find((p) => p.type === "onetimepin") ?? (await cf.createOneTimePin(account));
  done.push("Sign-in with an emailed code is on.");
  // A reset keeps complete setup's progress and the platform admins, who keep signing in.
  const before = await store.get();
  const admins = [...new Set([...(before?.admins ?? []), ...(input.appAdmins ?? [])])];
  const name = policyName(script);
  const policy = await cf.savePolicy(account, (await cf.policies(account)).find((p) => p.name === name)?.id, name, [email, ...admins]);
  done.push(admins.length ? `Only ${email} and the platform and app admins may sign in.` : `Only ${email} may sign in.`);
  const domain = `${self.host}${ADMIN_PATH}`;
  const app = await cf.saveApp(account, (await cf.apps(account)).find((a) => a.domain === domain)?.id, { name: script, domain, idp: idp.id, policy: policy.id });
  if (!(await cf.apps(account)).some((a) => a.domain === domain)) throw new SetupError(`Cloudflare accepted the Access application for ${domain} but does not list it; submit again.`);
  done.push(`Cloudflare Access protects ${domain}.`);

  // Saved before the token: saving the token deploys a new version of this Worker, which restarts its storage.
  await store.change({ kind: "set", fields: { state: "reserved", email, account, script, authDomain: org.auth_domain, aud: app.aud } });
  const record = await store.get();
  if (record?.email !== email) throw new SetupError("The reservation could not be saved in this instance's storage; submit again.");
  done.push(`Reserved for ${email}.`);

  await cf.setSecret(account, script, TOKEN_SECRET, token);
  if (!(await cf.secrets(account, script)).some((s) => s.name === TOKEN_SECRET)) throw new SetupError("Cloudflare accepted the token as this instance's secret but does not list it; submit again.");
  done.push("Token saved as this instance's secret.");
  return record;
}

// The token must hold every permission the instance uses, from claiming to deploying apps; every
// one is checked, so one edit of the token can fix all that is missing. Claiming skips Access: an
// account that never used it refuses every Access call until claiming switches it on.
export async function checkToken(cf: Cloudflare, account: string, script: string, done: string[], access = true): Promise<void> {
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
  await check("Workers", () => cf.servingVersions(account, script));
  if (access) await check("Cloudflare Access", async () => {
    await cf.identityProviders(account);
    await cf.apps(account);
  });
  await check("Hyperdrive", () => cf.hyperdrives(account));
  await check("R2 storage", () => cf.buckets(account));
  await check("Containers", () => cf.containerApplications(account));
  let zones: Zone[] = [];
  if (await check("", async () => (zones = await cf.zones(account)))) {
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
}

// The token must reach the account running this very Worker: the script whose serving deployment is this version.
async function findSelf(cf: Cloudflare, version: string): Promise<{ account: string; script: string }> {
  for (const { id: account } of await cf.accounts()) {
    for (const { id: script } of await cf.scripts(account)) {
      if ((await cf.servingVersions(account, script)).includes(version)) return { account, script };
    }
  }
  throw new SetupError("This token does not reach the Cloudflare account running this instance; create it in that account.");
}

export interface Viewer {
  email: string;
  role: "super" | "platform" | "app";
  // Set when an agent acts for the admin named by email.
  agent?: string;
  // Set when that agent is an MCP client, whose key works only at /mcp.
  connector?: true;
}

// Who is signed in, when the request carries Cloudflare Access's signature for this instance: the
// super admin, claiming a reserved instance on their first sign-in, a platform admin, or an app's admin.
export async function viewer(store: Store, header: string | null, fetcher: typeof fetch = fetch, now = Date.now(), appAdmins: () => Promise<string[]> = async () => []): Promise<Viewer | undefined> {
  const record = await store.get();
  if (!record) return undefined;
  const email = await accessEmail(header, record, fetcher, now);
  if (!email) return undefined;
  if (email === record.email) {
    if (record.state === "reserved") await store.change({ kind: "set", fields: { state: "claimed" } });
    return { email, role: "super" };
  }
  const role = await roleOf(email, record, appAdmins);
  return role && { email, role };
}

export async function roleOf(email: string, record: InstanceRecord, appAdmins: () => Promise<string[]>): Promise<Viewer["role"] | undefined> {
  if (email === record.email) return "super";
  if (record.state !== "claimed") return undefined;
  if (record.admins?.includes(email)) return "platform";
  if ((await appAdmins()).includes(email)) return "app";
  return undefined;
}
