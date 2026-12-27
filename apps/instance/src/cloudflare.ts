// The Cloudflare API calls initial setup makes, each naming the token permission it needs so a
// refusal can say which one is missing.

export const PERMISSIONS = {
  scripts: "Workers Scripts Edit",
  settings: "Account Settings Read",
  apps: "Access: Apps and Policies Edit",
} as const;

// What only reserving uses; the token the instance runs with after does without it.
export const SETUP_PERMISSIONS = {
  organizations: "Access: Organizations, Identity Providers, and Groups Edit",
} as const;

// What deploying apps adds; both tokens hold it.
export const APP_PERMISSIONS = {
  hyperdrive: "Hyperdrive Edit",
  r2: "Workers R2 Storage Edit",
  zones: "Zone Read",
  dns: "DNS Edit",
  routes: "Workers Routes Edit",
  containers: "Workers Containers Read",
} as const;

type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS] | (typeof SETUP_PERMISSIONS)[keyof typeof SETUP_PERMISSIONS] | (typeof APP_PERMISSIONS)[keyof typeof APP_PERMISSIONS];

export class SetupError extends Error {}

export class MissingPermission extends SetupError {
  constructor(
    readonly permission: Permission,
    said: string,
  ) {
    super(`The token is missing the ${permission} permission${said ? ` (Cloudflare said: ${said})` : ""}.`);
  }
}

// Any other refusal, kept with what Cloudflare said so the form can show it.
export class CloudflareFailure extends SetupError {
  constructor(
    method: string,
    path: string,
    readonly status: number,
    detail: string,
  ) {
    super(`Cloudflare refused ${method} ${path.split("?")[0]} (${status}${detail ? `: ${detail}` : ""}).`);
  }
}

// Whether a failure may be gone a moment later, as when what answers is busy or restarting: anything a
// provider refused for a reason stays until something is done about it.
export function momentary(error: unknown): boolean {
  if (!(error instanceof SetupError)) return true;
  const { status } = error as { status?: number };
  return status === 429 || (status !== undefined && status >= 500);
}

export const REVOKED = "This instance's Cloudflare token no longer works: it was revoked, expired or deleted. The super admin creates a new one at /admin.";

// The instance's own token stopped working, as opposed to a pasted one being wrong.
export class TokenRevoked extends SetupError {
  constructor() {
    super(REVOKED);
  }
}

// Access is off for the account, which Cloudflare answers with a 403 like a missing permission.
export class AccessNotEnabled extends SetupError {}

// Raised when Access is off and Cloudflare will not switch it on through the API.
export class ZeroTrustOnboarding extends SetupError {
  constructor() {
    super("Access is not switched on for this Cloudflare account. In the Cloudflare dashboard, open Zero Trust, click Enable Access and choose the Free plan, then submit again.");
  }
}

interface Envelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

export interface Account {
  id: string;
}

export interface Organization {
  auth_domain: string;
}

export interface IdentityProvider {
  id: string;
  type: string;
}

export interface Policy {
  id: string;
  name: string;
  include?: { email?: { email: string } }[];
}

export interface Zone {
  id: string;
  name: string;
}

export interface AccessApp {
  id: string;
  name?: string;
  domain: string;
  self_hosted_domains?: string[];
  aud: string;
  allowed_idps?: string[];
  same_site_cookie_attribute?: string;
  http_only_cookie_attribute?: boolean;
}

// The Access session cookie: no page elsewhere makes a signed-in admin's browser send it with a
// POST, and no script reads it. Lax, not Strict, so an approve link opened from another app signs in
// without a loop; the admin API's own same-origin JSON check is what stops forged requests.
export const ACCESS_COOKIE = { same_site_cookie_attribute: "lax", http_only_cookie_attribute: true } as const;

// The one rule the instance puts on a bucket, that its files expire.
export const EXPIRY_RULE = "previews expire";

export class Cloudflare {
  // `stored` marks the instance's own token, kept as its secret, so a refusal says it stopped working rather than blaming what was pasted.
  constructor(
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly stored = false,
  ) {}

  private async call<T>(permission: Permission, method: string, path: string, body?: unknown): Promise<T> {
    // Called unbound: Workers' fetch throws "Illegal invocation" when called as another object's method.
    const fetcher = this.fetcher;
    const form = body instanceof FormData;
    const response = await fetcher(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body === undefined || form ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    // Some calls, deleting a Worker's custom domain among them, answer 204 with no body at all.
    if (response.ok && !text.trim()) return undefined as T;
    const envelope = (() => {
      try {
        return JSON.parse(text) as Envelope<T>;
      } catch {
        return undefined;
      }
    })();
    const said = envelope?.errors?.map((e) => `${e.code} ${e.message}`).join("; ") ?? "";
    if (response.status === 401) {
      if (!this.stored) throw new SetupError("Cloudflare did not accept this token; check it was copied whole and has not expired.");
      // Some of Cloudflare's APIs, Containers among them, answer 401 for a permission the token lacks, so
      // the token has stopped working only when a plain read of its accounts fails too.
      if (path.startsWith("/accounts?") || !(await this.accounts().then(() => true, () => false))) throw new TokenRevoked();
      throw new MissingPermission(permission, said);
    }
    if (envelope?.errors?.some((e) => e.message.includes("access.api.error.not_enabled"))) throw new AccessNotEnabled(said);
    if (response.status === 403) throw new MissingPermission(permission, said);
    if (!response.ok || !envelope?.success) throw new CloudflareFailure(method, path, response.status, said);
    return envelope.result;
  }

  accounts() {
    return this.call<Account[]>(PERMISSIONS.settings, "GET", "/accounts?per_page=50");
  }

  scripts(account: string) {
    return this.call<{ id: string }[]>(PERMISSIONS.scripts, "GET", `/accounts/${account}/workers/scripts`);
  }

  // The first deployment is the one serving traffic now.
  async servingVersions(account: string, script: string): Promise<string[]> {
    const { deployments } = await this.call<{ deployments: { versions: { version_id: string }[] }[] }>(PERMISSIONS.scripts, "GET", `/accounts/${account}/workers/scripts/${encodeURIComponent(script)}/deployments`);
    return deployments[0]?.versions.map((v) => v.version_id) ?? [];
  }

  secrets(account: string, script: string) {
    return this.call<{ name: string }[]>(PERMISSIONS.scripts, "GET", `/accounts/${account}/workers/scripts/${encodeURIComponent(script)}/secrets`);
  }

  setSecret(account: string, script: string, name: string, text: string) {
    return this.call<unknown>(PERMISSIONS.scripts, "PUT", `/accounts/${account}/workers/scripts/${encodeURIComponent(script)}/secrets`, { name, text, type: "secret_text" });
  }

  async organization(account: string): Promise<Organization | undefined> {
    try {
      const org = await this.call<Organization | null>(SETUP_PERMISSIONS.organizations, "GET", `/accounts/${account}/access/organizations`);
      return org?.auth_domain ? org : undefined;
    } catch (error) {
      if (error instanceof CloudflareFailure || error instanceof AccessNotEnabled) return undefined;
      throw error;
    }
  }

  async createOrganization(account: string): Promise<Organization> {
    try {
      return await this.call<Organization>(SETUP_PERMISSIONS.organizations, "POST", `/accounts/${account}/access/organizations`, {});
    } catch (error) {
      if (error instanceof CloudflareFailure || error instanceof AccessNotEnabled) throw new ZeroTrustOnboarding();
      throw error;
    }
  }

  identityProviders(account: string) {
    return this.call<IdentityProvider[]>(SETUP_PERMISSIONS.organizations, "GET", `/accounts/${account}/access/identity_providers`);
  }

  createOneTimePin(account: string) {
    return this.call<IdentityProvider>(SETUP_PERMISSIONS.organizations, "POST", `/accounts/${account}/access/identity_providers`, { name: "One-time PIN", type: "onetimepin", config: {} });
  }

  policies(account: string) {
    return this.call<Policy[]>(PERMISSIONS.apps, "GET", `/accounts/${account}/access/policies?per_page=1000`);
  }

  policy(account: string, id: string) {
    return this.call<Policy>(PERMISSIONS.apps, "GET", `/accounts/${account}/access/policies/${id}`);
  }

  savePolicy(account: string, id: string | undefined, name: string, emails: string[]) {
    const body = { name, decision: "allow", include: emails.map((email) => ({ email: { email } })) };
    return id
      ? this.call<Policy>(PERMISSIONS.apps, "PUT", `/accounts/${account}/access/policies/${id}`, body)
      : this.call<Policy>(PERMISSIONS.apps, "POST", `/accounts/${account}/access/policies`, body);
  }

  apps(account: string) {
    return this.call<AccessApp[]>(PERMISSIONS.apps, "GET", `/accounts/${account}/access/apps?per_page=1000`);
  }

  saveApp(account: string, id: string | undefined, app: { name: string; domain: string; idp: string; policy: string }) {
    const body = {
      name: app.name,
      type: "self_hosted",
      domain: app.domain,
      allowed_idps: [app.idp],
      auto_redirect_to_identity: true,
      session_duration: "24h",
      ...ACCESS_COOKIE,
      policies: [{ id: app.policy, precedence: 1 }],
    };
    return id
      ? this.call<AccessApp>(PERMISSIONS.apps, "PUT", `/accounts/${account}/access/apps/${id}`, body)
      : this.call<AccessApp>(PERMISSIONS.apps, "POST", `/accounts/${account}/access/apps`, body);
  }

  deleteApp(account: string, id: string) {
    return this.call<unknown>(PERMISSIONS.apps, "DELETE", `/accounts/${account}/access/apps/${id}`);
  }

  hyperdrives(account: string) {
    return this.call<unknown[]>(APP_PERMISSIONS.hyperdrive, "GET", `/accounts/${account}/hyperdrive/configs`);
  }

  buckets(account: string) {
    return this.call<unknown>(APP_PERMISSIONS.r2, "GET", `/accounts/${account}/r2/buckets`);
  }

  zones(account: string) {
    return this.call<Zone[]>(APP_PERMISSIONS.zones, "GET", `/zones?account.id=${account}&per_page=50`);
  }

  dnsRecords(zone: string) {
    return this.call<unknown[]>(APP_PERMISSIONS.dns, "GET", `/zones/${zone}/dns_records?per_page=1`);
  }

  routes(zone: string) {
    return this.call<unknown[]>(APP_PERMISSIONS.routes, "GET", `/zones/${zone}/workers/routes`);
  }

  // What deploying apps does, each reached by the instance's token.

  scriptList(account: string) {
    return this.call<{ id: string; migration_tag?: string }[]>(PERMISSIONS.scripts, "GET", `/accounts/${account}/workers/scripts`);
  }

  async script(account: string, name: string): Promise<{ id: string; migration_tag?: string } | undefined> {
    return (await this.scriptList(account)).find((s) => s.id === name);
  }

  scriptBindings(account: string, name: string) {
    return this.call<{ bindings: { type: string; name: string; id?: string; bucket_name?: string; text?: string }[] }>(PERMISSIONS.scripts, "GET", `/accounts/${account}/workers/scripts/${encodeURIComponent(name)}/settings`);
  }

  uploadScript(account: string, name: string, form: FormData) {
    return this.call<{ id: string }>(PERMISSIONS.scripts, "PUT", `/accounts/${account}/workers/scripts/${encodeURIComponent(name)}`, form);
  }

  deleteScript(account: string, name: string) {
    return this.call<unknown>(PERMISSIONS.scripts, "DELETE", `/accounts/${account}/workers/scripts/${encodeURIComponent(name)}?force=true`);
  }

  deleteSecret(account: string, script: string, name: string) {
    return this.call<unknown>(PERMISSIONS.scripts, "DELETE", `/accounts/${account}/workers/scripts/${encodeURIComponent(script)}/secrets/${encodeURIComponent(name)}`);
  }

  // Preview URLs, each version's own workers.dev address, are set apart from the Worker's own.
  setWorkersDev(account: string, script: string, enabled: boolean) {
    return this.call<unknown>(PERMISSIONS.scripts, "POST", `/accounts/${account}/workers/scripts/${encodeURIComponent(script)}/subdomain`, { enabled, previews_enabled: enabled });
  }

  workersDev(account: string, script: string) {
    return this.call<{ enabled?: boolean; previews_enabled?: boolean }>(PERMISSIONS.scripts, "GET", `/accounts/${account}/workers/scripts/${encodeURIComponent(script)}/subdomain`);
  }

  assetsSession(account: string, script: string, manifest: Record<string, { hash: string; size: number }>) {
    return this.call<{ jwt: string; buckets?: string[][] }>(PERMISSIONS.scripts, "POST", `/accounts/${account}/workers/scripts/${encodeURIComponent(script)}/assets-upload-session`, { manifest });
  }

  domains(account: string, hostname: string) {
    return this.call<{ id: string; hostname: string; service: string; zone_id: string }[]>(APP_PERMISSIONS.routes, "GET", `/accounts/${account}/workers/domains?hostname=${encodeURIComponent(hostname)}`);
  }

  domainsOf(account: string, service: string) {
    return this.call<{ id: string; hostname: string; service: string; zone_id: string }[]>(APP_PERMISSIONS.routes, "GET", `/accounts/${account}/workers/domains?service=${encodeURIComponent(service)}`);
  }

  attachDomain(account: string, hostname: string, service: string, zone: string) {
    return this.call<unknown>(APP_PERMISSIONS.routes, "PUT", `/accounts/${account}/workers/domains`, { environment: "production", hostname, service, zone_id: zone });
  }

  detachDomain(account: string, id: string) {
    return this.call<unknown>(APP_PERMISSIONS.routes, "DELETE", `/accounts/${account}/workers/domains/${id}`);
  }

  hyperdriveList(account: string) {
    return this.call<Hyperdrive[]>(APP_PERMISSIONS.hyperdrive, "GET", `/accounts/${account}/hyperdrive/configs`);
  }

  saveHyperdrive(account: string, id: string | undefined, name: string, uri: string) {
    const url = new URL(uri);
    const body = {
      name,
      origin: { scheme: "postgres", host: url.hostname, port: Number(url.port || 5432), database: decodeURIComponent(url.pathname.slice(1)), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) },
      // The platform caches pages itself; a cached query could serve a row another request just changed.
      caching: { disabled: true },
    };
    return id
      ? this.call<Hyperdrive>(APP_PERMISSIONS.hyperdrive, "PUT", `/accounts/${account}/hyperdrive/configs/${id}`, body)
      : this.call<Hyperdrive>(APP_PERMISSIONS.hyperdrive, "POST", `/accounts/${account}/hyperdrive/configs`, body);
  }

  deleteHyperdrive(account: string, id: string) {
    return this.call<unknown>(APP_PERMISSIONS.hyperdrive, "DELETE", `/accounts/${account}/hyperdrive/configs/${id}`);
  }

  async bucketExists(account: string, name: string): Promise<boolean> {
    try {
      await this.call<unknown>(APP_PERMISSIONS.r2, "GET", `/accounts/${account}/r2/buckets/${name}`);
      return true;
    } catch (error) {
      if (error instanceof CloudflareFailure && error.status === 404) return false;
      throw error;
    }
  }

  createBucket(account: string, name: string) {
    return this.call<unknown>(APP_PERMISSIONS.r2, "POST", `/accounts/${account}/r2/buckets`, { name });
  }

  async bucketRules(account: string, name: string) {
    return (await this.call<{ rules?: BucketRule[] }>(APP_PERMISSIONS.r2, "GET", `/accounts/${account}/r2/buckets/${name}/lifecycle`)).rules ?? [];
  }

  expireBucket(account: string, name: string, days: number) {
    const rule = { id: EXPIRY_RULE, enabled: true, conditions: { prefix: "" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: days * 86400 } } };
    return this.call<unknown>(APP_PERMISSIONS.r2, "PUT", `/accounts/${account}/r2/buckets/${name}/lifecycle`, { rules: [rule] });
  }

  keepBucketFiles(account: string, name: string) {
    return this.call<unknown>(APP_PERMISSIONS.r2, "PUT", `/accounts/${account}/r2/buckets/${name}/lifecycle`, { rules: [] });
  }

  deleteBucket(account: string, name: string) {
    return this.call<unknown>(APP_PERMISSIONS.r2, "DELETE", `/accounts/${account}/r2/buckets/${name}`);
  }

  durableObjectNamespaces(account: string) {
    return this.call<{ id: string; class: string; script: string }[]>(PERMISSIONS.scripts, "GET", `/accounts/${account}/workers/durable_objects/namespaces?per_page=1000`);
  }

  containerApplications(account: string) {
    return this.call<{ id: string; name: string; durable_objects?: { namespace_id?: string } }[]>(APP_PERMISSIONS.containers, "GET", `/accounts/${account}/containers/applications`);
  }

  records(zone: string, name: string) {
    return this.call<DnsRecord[]>(APP_PERMISSIONS.dns, "GET", `/zones/${zone}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
  }

  commented(zone: string, comment: string) {
    return this.call<DnsRecord[]>(APP_PERMISSIONS.dns, "GET", `/zones/${zone}/dns_records?comment=${encodeURIComponent(comment)}&per_page=100`);
  }

  createRecord(zone: string, record: { type: string; name: string; content: string; priority?: number }, comment: string) {
    return this.call<DnsRecord>(APP_PERMISSIONS.dns, "POST", `/zones/${zone}/dns_records`, { ...record, ttl: 1, proxied: false, comment });
  }

  deleteRecord(zone: string, id: string) {
    return this.call<unknown>(APP_PERMISSIONS.dns, "DELETE", `/zones/${zone}/dns_records/${id}`);
  }
}

export interface Hyperdrive {
  id: string;
  name: string;
  origin: { host: string; user: string; database: string };
}

export interface BucketRule {
  id: string;
  enabled: boolean;
  conditions?: { prefix?: string };
  deleteObjectsTransition?: { condition?: { type: string; maxAge?: number } };
}

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  comment?: string | null;
}
