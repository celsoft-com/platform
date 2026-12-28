// Initial setup: reserving the instance with a token and an email, and claiming it when that
// email signs in through Cloudflare Access. docs/design.md section 16 is the design.

import { accessEmail } from "./access.ts";
import { APP_PERMISSIONS, Cloudflare, MissingPermission, momentary, SetupError, type Zone } from "./cloudflare.ts";
import type { Agent, AgentRequest } from "./agents.ts";
import type { Sender } from "./apps.ts";
import type { Lacking } from "./github.ts";
import type { Change } from "./record.ts";
import type { Say } from "./runs.ts";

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
  // Where a connector's sign-in may send its code; connector.ts's DEFAULT_CALLBACKS when unset.
  callbacks?: string[];
  sender?: Sender;
  // The version of the instance every app was last brought to, by its commit, or its build machine's version.
  convergedOn?: string;
  // What the scheduled checks could not do, by what they were doing.
  trouble?: Record<string, Trouble>;
  // The domains apps may have addresses under, as the super admin lists them; none means any of the account's.
  appDomains?: string[];
  // Set while the instance's GitHub App is on all of its owner's repos: where the owner changes that.
  widened?: string;
  // Set while an older GitHub App still has the Workflows permission and no repo needs it any more: where
  // the owner takes it away.
  spareWorkflows?: string;
  // Set while the instance's GitHub App misses a permission it needs.
  lacking?: Lacking;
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
  // The instance still runs with the token that reserved it, which can do more than running takes.
  setupToken?: true;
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

// Who the instance is to be reserved for, and the Worker it is.
export interface Reservation {
  email: string;
  account: string;
  script: string;
  appAdmins: string[];
  resetting: boolean;
}

// Reserves the instance for an email with the token that will become its own, which the caller saves after.
export async function reserve(store: Store, host: string, cf: Cloudflare, { email, account, script, appAdmins, resetting }: Reservation, say: Say): Promise<void> {
  await checkToken(cf, account, script, say, { access: false });

  await say.doing("Switching Cloudflare Access on for the account");
  const org = (await cf.organization(account)) ?? (await cf.createOrganization(account));
  await say.done(`Cloudflare Access is on for the account, team ${org.auth_domain}.`);
  await say.doing("Setting up sign-in with an emailed code");
  const idp = (await cf.identityProviders(account)).find((p) => p.type === "onetimepin") ?? (await cf.createOneTimePin(account));
  await say.done("Sign-in with an emailed code is on.");
  await say.doing(`Letting ${email} sign in`);
  // A reset keeps complete setup's progress and the platform admins, who keep signing in.
  const before = await store.get();
  const admins = [...new Set([...(before?.admins ?? []), ...appAdmins])];
  const name = policyName(script);
  const policy = await cf.savePolicy(account, (await cf.policies(account)).find((p) => p.name === name)?.id, name, [email, ...admins]);
  await say.done(admins.length ? `Only ${email} and the platform and app admins may sign in.` : `Only ${email} may sign in.`);
  const domain = `${host}${ADMIN_PATH}`;
  await say.doing(`Protecting ${domain} with Cloudflare Access`);
  const app = await cf.saveApp(account, (await cf.apps(account)).find((a) => a.domain === domain)?.id, { name: script, domain, idp: idp.id, policy: policy.id });
  if (!(await cf.apps(account)).some((a) => a.domain === domain)) throw new SetupError(`Cloudflare accepted the Access application for ${domain} but does not list it; submit again.`);
  await say.done(`Cloudflare Access protects ${domain}.`);

  await say.doing(`Reserving the instance for ${email}`);
  // Someone reserved before may have signed in meanwhile, and only a reset replaces them.
  if (!resetting && (await store.get())?.state === "claimed") throw new SetupError("This instance was claimed meanwhile; sign in, or reset it at /reset.");
  // Saved before the token: saving the token deploys a new version of this Worker, which restarts its storage.
  await store.change({ kind: "set", fields: { state: "reserved", email, account, script, authDomain: org.auth_domain, aud: app.aud }, progress: { setupToken: true } });
  const record = await store.get();
  if (record?.email !== email) throw new SetupError("The reservation could not be saved in this instance's storage; submit again.");
  await say.done(`Reserved for ${email}.`);
}

// The token must hold every permission the running instance uses; every one is checked, so one edit
// of the token can fix all that is missing. Reserving skips Access, and uses what more it needs
// right after: an account that never used Access refuses every Access call until it is switched on.
// `used`: the zones apps have addresses in, which the token must reach.
export async function checkToken(cf: Cloudflare, account: string, script: string, say: Say, { access = true, used = [] }: { access?: boolean; used?: Zone[] } = {}): Promise<void> {
  const missing = new Set<string>();
  const check = async (label: string, run: () => Promise<unknown>): Promise<boolean> => {
    try {
      if (label) await say.doing(`Checking the token: ${label}`);
      await run();
      if (label) await say.done(`${label}: reachable.`);
      return true;
    } catch (error) {
      if (!(error instanceof MissingPermission)) throw error;
      missing.add(error.permission);
      return false;
    }
  };
  await check("Workers", () => cf.servingVersions(account, script));
  if (access) await check("Cloudflare Access", () => cf.apps(account));
  await check("Hyperdrive", () => cf.hyperdrives(account));
  await check("R2 storage", () => cf.buckets(account));
  await check("Containers", () => cf.containerApplications(account));
  let zones: Zone[] = [];
  await say.doing("Checking the token: the account's domains");
  if (await check("", async () => (zones = await cf.zones(account)))) {
    if (!zones.length) throw new SetupError("The token reaches none of this account's domains; edit it in Cloudflare so its zone permissions cover the zones apps use, then paste it again.");
    let reached = true;
    for (const [i, zone] of zones.entries()) {
      await say.doing(`Checking the token on ${zone.name}, domain ${i + 1} of ${zones.length}`);
      reached = (await check("", () => cf.dnsRecords(zone.id))) && reached;
      reached = (await check("", () => cf.routes(zone.id))) && reached;
    }
    if (reached) await say.done(`DNS and Worker routes: reachable on ${zones.map((z) => z.name).join(", ")}.`);
    const beyond: string[] = [];
    for (const zone of used.filter((u) => !zones.some((z) => z.id === u.id))) {
      await say.doing(`Checking the token on ${zone.name}, which apps use`);
      // The list above holds an account's first 50 zones, so one not in it is asked for itself.
      await cf.dnsRecords(zone.id).catch((error: unknown) => {
        if (momentary(error)) throw error;
        beyond.push(zone.name);
      });
    }
    if (beyond.length) throw new SetupError(`The token does not reach ${beyond.join(", ")}, where apps here have their addresses. In Cloudflare, open Manage Account, then Account API Tokens, edit this token so its zone permissions include ${beyond.length === 1 ? "that zone" : "those zones"}, save, and paste the same token here again; editing keeps its value.`);
  }
  if (missing.size) {
    const unchecked = missing.has(APP_PERMISSIONS.zones) ? ` Without ${APP_PERMISSIONS.zones}, ${APP_PERMISSIONS.dns} and ${APP_PERMISSIONS.routes} could not be checked; make sure it has those too.` : "";
    throw new SetupError(
      `The token is missing ${[...missing].join(", ")}.${unchecked} In Cloudflare, open Manage Account, then Account API Tokens, edit this token, add ${missing.size === 1 ? "that permission" : "those permissions"} (zone ones on every zone apps use), save, and paste the same token here again; editing keeps its value.`,
    );
  }
}

// The token must reach the account running this very Worker: the script whose serving deployment is this version.
export async function findSelf(cf: Cloudflare, version: string): Promise<{ account: string; script: string }> {
  for (const { id: account } of await cf.accounts()) {
    const scripts = (await cf.scripts(account)).map((s) => s.id);
    // Someone waits on this, and an account can hold many Workers.
    for (let i = 0; i < scripts.length; i += 6) {
      const few = scripts.slice(i, i + 6);
      const serving = await Promise.all(few.map((script) => cf.servingVersions(account, script)));
      const found = serving.findIndex((versions) => versions.includes(version));
      if (found >= 0) return { account, script: few[found]! };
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
