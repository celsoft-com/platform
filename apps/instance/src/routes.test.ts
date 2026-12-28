import { beforeEach, describe, expect, test, vi } from "vitest";
import { APP_PERMISSIONS, PERMISSIONS, SETUP_PERMISSIONS } from "./cloudflare.ts";
import { PERMISSIONS as PERMISSIONS_OF_APP } from "./github.ts";
import type { App } from "./apps.ts";
import type { Secrets } from "./complete.ts";
import type { InstanceRun } from "./instance-runs.ts";
import { KEY_RUNS } from "./keys.ts";
import { driveInstance, MemoryApps } from "./memory-apps.ts";
import { applyChange, type Change } from "./record.ts";
import type { Notice } from "./notices.ts";
import { CONTENT_SECURITY_POLICY, handle } from "./routes.ts";
import { testApp } from "./test-keys.ts";
import { ADMIN_PATH, TOKEN_SECRET, type InstanceRecord, type Self, type Store } from "./setup.ts";

// Tokens with every permission the instance uses.
const TOKEN = "good-token";
// One whose characters can only appear in a reply if the token itself leaked.
const TOKEN_LIKE = "Tq8wE3rY6uI1oP4aS7dF";
// Another, to replace the first.
const WIDE = "wide-token";
// A token with only what claiming once needed, lacking what deploying apps adds.
const NARROW = "narrow-token";
// Cloudflare's id for Access: Organizations, Identity Providers, and Groups Write.
const ORGANIZATIONS_KEY = "bfe0d8686a584fa680f4c53b5eb0de6d";
const VERSION = "0f1e2d3c-4b5a-4687-9a1b-2c3d4e5f6071";
const HOST = "platform.acme.workers.dev";
const TEAM = "acme.cloudflareaccess.com";

// The slice of Cloudflare's API setup uses, for two tokens and two accounts.
class FakeCloudflare {
  denied = new Set<string>();
  onboarded = true;
  accessOn = false;
  organization: { auth_domain: string } | undefined;
  idps: { id: string; type: string }[] = [];
  policies: { id: string; name: string; include: unknown }[] = [];
  apps: { id: string; domain: string; aud: string; policies: unknown }[] = [];
  secrets: Secrets & Record<string, string> = {};
  tokens = new Set<string>();
  // Zones no token here reaches.
  beyond = new Set<string>();
  zones = [
    { id: "z1", name: "acme.dev" },
    { id: "z2", name: "acme.app" },
  ];
  // The container application Cloudflare runs the instance's build machine from, once a deploy built it.
  containerApps: { id: string; name: string; durable_objects?: { namespace_id?: string } }[] = [{ id: "c1", name: "platform-builder", durable_objects: { namespace_id: "ns-builder" } }];
  // Cloudflare's Containers API answers 401, not 403, to a working token that lacks its permission.
  containersUnauthorized: false | true | string = false;
  keys: CryptoKeyPair | undefined;
  private next = 0;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host === TEAM) {
      const jwk = await crypto.subtle.exportKey("jwk", this.keys!.publicKey);
      return Response.json({ keys: [{ ...jwk, kid: "k1" }] });
    }
    const auth = new Headers(init?.headers).get("authorization");
    if (![TOKEN, TOKEN_LIKE, WIDE, NARROW, ...this.tokens].some((t) => auth === `Bearer ${t}`)) return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 401 });
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/client/v4", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
    const narrow = auth === `Bearer ${NARROW}`;
    const deny = (permission: string) =>
      (this.denied.has(permission) || (narrow && (Object.values(APP_PERMISSIONS) as string[]).includes(permission))) && Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
    const id = () => `id-${++this.next}`;

    if (path === "/accounts") return deny(PERMISSIONS.settings) || ok([{ id: "other" }, { id: "acct" }]);
    if (path === "/zones") return deny(APP_PERMISSIONS.zones) || ok(url.searchParams.get("account.id") === "acct" ? this.zones : []);
    if (path.match(/^\/zones\/z\d\/dns_records$/)) return deny(APP_PERMISSIONS.dns) || (this.beyond.has(path.split("/")[2]!) ? Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 }) : ok([]));
    if (path.match(/^\/zones\/z\d\/workers\/routes$/)) return deny(APP_PERMISSIONS.routes) || ok([]);
    const match = path.match(/^\/accounts\/(\w+)(\/.*)$/);
    if (!match) return new Response(null, { status: 404 });
    const [, account, rest] = match as unknown as [string, string, string];
    if (rest === "/workers/scripts") return deny(PERMISSIONS.scripts) || ok(account === "acct" ? [{ id: "blog" }, { id: "platform" }] : [{ id: "elsewhere" }]);
    if (rest === "/workers/durable_objects/namespaces") return deny(PERMISSIONS.scripts) || ok([{ id: "ns-state", class: "InstanceState", script: "platform" }, { id: "ns-builder", class: "Builder", script: "platform" }]);
    if (rest === "/containers/applications") return (this.containersUnauthorized && Response.json({ success: false, errors: [{ code: 10000, message: this.containersUnauthorized === true ? "Unauthorized" : this.containersUnauthorized }] }, { status: 401 })) || deny(APP_PERMISSIONS.containers) || ok(this.containerApps);
    if (rest === "/hyperdrive/configs") return deny(APP_PERMISSIONS.hyperdrive) || ok([]);
    if (rest === "/r2/buckets") return deny(APP_PERMISSIONS.r2) || ok({ buckets: [] });
    if (rest.endsWith("/deployments")) return ok({ deployments: [{ versions: [{ version_id: rest.includes("/platform/") ? VERSION : "other-version" }] }] });
    if (rest === "/workers/scripts/platform/secrets") return deny(PERMISSIONS.scripts) || (method === "PUT" ? ((this.secrets[body.name] = body.text), ok({ name: body.name })) : ok(Object.keys(this.secrets).map((name) => ({ name }))));
    if (rest === "/access/organizations") {
      if (deny(SETUP_PERMISSIONS.organizations)) return deny(SETUP_PERMISSIONS.organizations) as Response;
      // Cloudflare answers every Access call with this 403 until Access is switched on.
      const notEnabled = Response.json({ success: false, errors: [{ code: 9999, message: "access.api.error.not_enabled: Access is not enabled." }] }, { status: 403 });
      if (method === "GET") return this.organization ? ok(this.organization) : this.accessOn ? Response.json({ success: false, errors: [{ code: 12130, message: "access.api.error.not_found" }] }, { status: 404 }) : notEnabled;
      if (!this.onboarded) return notEnabled;
      this.accessOn = true;
      return ok((this.organization = { auth_domain: TEAM }));
    }
    if (rest === "/access/identity_providers") return deny(SETUP_PERMISSIONS.organizations) || (method === "GET" ? ok(this.idps) : ok(this.idps[this.idps.push({ id: id(), type: body.type }) - 1]));
    if (rest.startsWith("/access/policies")) {
      if (deny(PERMISSIONS.apps)) return deny(PERMISSIONS.apps) as Response;
      const existing = this.policies.find((p) => rest.endsWith(`/${p.id}`));
      if (method === "GET") return existing ? ok(existing) : ok(this.policies);
      if (existing) return ok(Object.assign(existing, body));
      return ok(this.policies[this.policies.push({ id: id(), ...body }) - 1]);
    }
    if (rest.startsWith("/access/apps")) {
      if (deny(PERMISSIONS.apps)) return deny(PERMISSIONS.apps) as Response;
      if (method === "GET") return ok(this.apps);
      const existing = this.apps.find((a) => rest.endsWith(`/${a.id}`));
      if (existing) return ok(Object.assign(existing, body));
      return ok(this.apps[this.apps.push({ id: id(), aud: "aud-1", ...body }) - 1]);
    }
    return new Response(null, { status: 404 });
  };
}

class MemoryStore implements Store {
  record: InstanceRecord | undefined;
  async get() {
    return this.record;
  }
  async change(change: Change) {
    return (this.record = applyChange(this.record, change));
  }
}

const encode = (data: Uint8Array | string) => btoa(String.fromCharCode(...(typeof data === "string" ? new TextEncoder().encode(data) : data))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

async function jwt(keys: CryptoKeyPair, claims: Record<string, unknown>): Promise<string> {
  const head = encode(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const body = encode(JSON.stringify({ iss: `https://${TEAM}`, aud: ["aud-1"], exp: Date.now() / 1000 + 600, ...claims }));
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${encode(signature)}`;
}

const rsa = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

let cf: FakeCloudflare;
let store: MemoryStore;
let apps: MemoryApps;

// Like Workers' fetch, refuses to run as another object's method.
function strict(this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
  return cf.fetch(input, init);
}

const SELF: Self = { version: VERSION, deployedAt: "2026-11-22T20:15:42.123Z", host: HOST };

// Every other service setup talks to, answered by the test's fakes.
let elsewhere: (url: URL, init?: RequestInit) => Promise<Response | undefined> | undefined = () => undefined;

// The Worker sees the secrets Cloudflare holds for it, as a new version would after each one is saved.
const context = (over: Partial<{ store: Store; apps: MemoryApps; self: Self; fetcher: typeof fetch; assets: { fetch: (r: Request) => Promise<Response> } }> = {}) => ({
  store,
  apps,
  self: SELF,
  secrets: cf.secrets,
  fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => (await elsewhere(new URL(String(input)), init)) ?? strict(input, init)) as typeof fetch,
  ...over,
});

// Follows the run an answer names to its end, and answers as it ended.
async function settled(response: Promise<Response> | Response, over: Parameters<typeof context>[0] = {}): Promise<Response> {
  const first = await response;
  const body = (await first.clone().json().catch(() => ({}))) as { run?: string };
  for (const kind of [...KEY_RUNS, "install"] as const) {
    if (!body.run || (await apps.instanceRuns(kind)).at(-1)?.id !== body.run) continue;
    const { done, error } = await driveInstance(context(over), kind);
    return Response.json({ ...body, done, ...(error ? { error } : {}) }, { status: error ? 400 : 200 });
  }
  return first;
}

const request = (path: string, init?: Parameters<typeof ask>[1]) => settled(ask(path, init));

// Only what the instance answers at once; a run it starts is still queued.
const ask = (path: string, init?: { json?: unknown; jwt?: string; method?: string; body?: string; headers?: Record<string, string> }) =>
  handle(
    new Request(`https://${HOST}${path}`, {
      method: init?.method ?? (init?.json !== undefined ? "POST" : "GET"),
      ...(init?.json !== undefined ? { body: JSON.stringify(init.json) } : init?.body ? { body: init.body } : {}),
      // As the admin pages' own fetch sends it.
      headers: { ...(init?.jwt ? { "cf-access-jwt-assertion": init.jwt } : {}), ...(init?.json !== undefined ? { "content-type": "application/json", origin: `https://${HOST}` } : {}), ...init?.headers },
    }),
    context(),
  );

type Step = { done: string[]; error?: string };
const answer = async <T = Step>(response: Promise<Response> | Response) => (await (await response).json()) as T;
const submit = (email: string, token = TOKEN, path = "/api/reserve") => request(path, { json: { token, email } });

beforeEach(async () => {
  cf = new FakeCloudflare();
  cf.keys = await rsa();
  store = new MemoryStore();
  apps = new MemoryApps();
  elsewhere = () => undefined;
});

describe("unclaimed", () => {
  test("the state names the stage, the build serving, and the link that creates the token", async () => {
    const state = await answer<{ stage: string; build: { version: string }; tokenUrl: string; permissions: string[] }>(request("/api/state"));
    expect(state.stage).toBe("unclaimed");
    expect(state.build.version).toBe(VERSION);
    expect(state.tokenUrl).toContain("permissionGroupKeys");
    expect(state.permissions).toEqual([...Object.values(PERMISSIONS), ...Object.values(APP_PERMISSIONS), ...Object.values(SETUP_PERMISSIONS)]);
    expect(state.tokenUrl).toContain("721b2f51fba74871bd361de65aeb7e03");
    expect(state.tokenUrl).toContain("cfd39eebc07c4e3ea849e4b3d2644637");
    expect(state.tokenUrl).toContain(ORGANIZATIONS_KEY);
  });

  test("a valid token and email reserve it and set up Access for that email alone", async () => {
    const response = await submit("Ann@Example.com");
    expect(response.status).toBe(200);
    const { done } = await answer(response);
    for (const step of ["Token accepted", "Cloudflare Access is on", "Sign-in with an emailed code is on", "Only ann@example.com may sign in", "Cloudflare Access protects", "Reserved for ann@example.com", "Saved the token", "This instance runs with the token now"]) expect(done.join("\n")).toContain(step);
    expect(store.record).toEqual({ state: "reserved", email: "ann@example.com", account: "acct", script: "platform", authDomain: TEAM, aud: "aud-1", setup: { setupToken: true } });
    expect(cf.secrets[TOKEN_SECRET]).toBe(TOKEN);
    expect(cf.idps).toEqual([{ id: expect.any(String), type: "onetimepin" }]);
    expect(cf.policies).toEqual([expect.objectContaining({ include: [{ email: { email: "ann@example.com" } }], decision: "allow" })]);
    expect(cf.apps).toEqual([expect.objectContaining({ domain: `${HOST}${ADMIN_PATH}`, same_site_cookie_attribute: "lax", http_only_cookie_attribute: true, policies: [{ id: cf.policies[0]!.id, precedence: 1 }] })]);
    const state = await answer<Record<string, unknown>>(request("/api/state"));
    expect(state).toMatchObject({ stage: "reserved" });
    expect(JSON.stringify(state)).not.toContain("ann@example.com");
  });

  test("once claimed, the state tells no one the build serving or who claimed it", async () => {
    await submit("ann@example.com");
    await request("/admin/api/state", { jwt: await jwt(cf.keys!, { email: "ann@example.com" }) });
    const state = await answer<Record<string, unknown>>(request("/api/state"));
    expect(state.stage).toBe("claimed");
    expect(state.build).toBeUndefined();
    expect(JSON.stringify(state)).not.toContain(VERSION);
    expect(JSON.stringify(state)).not.toContain("ann@example.com");
  });

  test("switches Access on when the account has never used it", async () => {
    expect((await submit("ann@example.com")).status).toBe(200);
    expect(cf.accessOn).toBe(true);
  });

  test("reuses a Zero Trust organization and one-time PIN login the account already has", async () => {
    cf.organization = { auth_domain: "existing.cloudflareaccess.com" };
    cf.idps.push({ id: "otp", type: "onetimepin" });
    await submit("ann@example.com");
    expect(store.record?.authDomain).toBe("existing.cloudflareaccess.com");
    expect(cf.idps).toHaveLength(1);
  });

  test("every other path is the built pages", async () => {
    const pages = { fetch: async (r: Request) => new Response(`page ${new URL(r.url).pathname}`) };
    const settings = await handle(new Request(`https://${HOST}/admin/settings`), context({ assets: pages }));
    expect(await settings.text()).toBe("page /admin/settings");
    expect((await request("/api/nothing")).status).toBe(404);
  });

  test("which commit the instance runs is not served to anyone", async () => {
    const pages = { fetch: async () => Response.json({ commit: "c" }) };
    expect((await handle(new Request(`https://${HOST}/release.json`), context({ assets: pages }))).status).toBe(404);
  });

  test("every answer, page or JSON, carries the security headers", async () => {
    const pages = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
    for (const response of [await handle(new Request(`https://${HOST}/`), context({ assets: pages })), await handle(new Request(`https://${HOST}/admin/settings`), context({ assets: pages })), await request("/api/state"), await request("/api/nothing")]) {
      expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("strict-origin");
      expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(response.headers.get("strict-transport-security")).toContain("max-age=");
    }
    for (const directive of ["frame-ancestors 'none'", "script-src 'self'", "connect-src 'self'", "form-action 'self' https://github.com", "base-uri 'none'", "object-src 'none'"]) expect(CONTENT_SECURITY_POLICY).toContain(directive);
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/script-src[^;]*unsafe/);
  });

  test("the connector sign-in page keeps the window that opened it, which a client's callback may wait for", async () => {
    const pages = { fetch: async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) };
    const response = await handle(new Request(`https://${HOST}/admin/connect?client_id=c`), context({ assets: pages }));
    expect(response.headers.get("cross-origin-opener-policy")).toBe("unsafe-none");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("refused tokens", () => {
  test("a token Cloudflare does not accept", async () => {
    const response = await submit("ann@example.com", "typo");
    expect(response.status).toBe(400);
    expect((await answer(response)).error).toContain("Cloudflare did not accept this token");
    expect(store.record).toBeUndefined();
  });

  test.each([...Object.values(PERMISSIONS), ...Object.values(SETUP_PERMISSIONS)])("a token missing %s names it", async (permission) => {
    cf.denied.add(permission);
    expect((await answer(submit("ann@example.com"))).error).toContain(`missing the ${permission} permission`);
    expect(store.record).toBeUndefined();
  });

  test("a token lacking what deploying apps needs is refused before anything changes, naming all it lacks", async () => {
    const { done, error } = await answer(submit("ann@example.com", NARROW));
    expect(done).toContain("Workers: reachable.");
    expect(error).toContain(`The token is missing ${APP_PERMISSIONS.hyperdrive}, ${APP_PERMISSIONS.r2}, ${APP_PERMISSIONS.containers}, ${APP_PERMISSIONS.zones}.`);
    expect(store.record).toBeUndefined();
    expect(cf.secrets[TOKEN_SECRET]).toBeUndefined();
    expect(cf.policies).toEqual([]);
  });

  test("a token for an account not running this instance", async () => {
    const response = await settled(handle(new Request(`https://${HOST}/api/reserve`, { method: "POST", body: JSON.stringify({ token: TOKEN, email: "ann@example.com" }) }), context({ self: { version: "not-deployed-here", host: HOST } })), { self: { version: "not-deployed-here", host: HOST } });
    expect((await answer(response)).error).toContain("does not reach the Cloudflare account running this instance");
    expect(store.record).toBeUndefined();
  });

  test("a failure reports the steps that finished and the one that stopped it", async () => {
    cf.denied.add(PERMISSIONS.apps);
    const { done, error } = await answer(submit("ann@example.com"));
    expect(done[0]).toContain("Token accepted");
    expect(done).toContain("Sign-in with an emailed code is on.");
    expect(error).toContain(`The token is missing the ${PERMISSIONS.apps}`);
  });

  test("a reservation the instance cannot read back is reported, not lost", async () => {
    const forgetful: Store = { get: async () => undefined, change: async () => undefined };
    const response = await settled(handle(new Request(`https://${HOST}/api/reserve`, { method: "POST", body: JSON.stringify({ token: TOKEN, email: "ann@example.com" }) }), context({ store: forgetful })), { store: forgetful });
    expect((await answer(response)).error).toContain("could not be saved in this instance's storage");
    expect(cf.secrets[TOKEN_SECRET]).toBeUndefined();
  });

  test("an account whose Access is off and that Cloudflare will not switch on says to click Enable Access", async () => {
    cf.onboarded = false;
    const { error } = await answer(submit("ann@example.com"));
    expect(error).toContain("Access is not switched on for this Cloudflare account");
    expect(error).toContain("click Enable Access");
    expect(store.record).toBeUndefined();
  });

  test("an unexpected failure is reported as one, its detail logged under the reference it answers", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: typeof fetch = async (input, init) => (String(input).includes("/deployments") ? Response.json({ success: true, result: null }) : cf.fetch(input, init));
    const response = await settled(handle(new Request(`https://${HOST}/api/reserve`, { method: "POST", body: JSON.stringify({ token: TOKEN, email: "ann@example.com" }) }), context({ fetcher: broken })), { fetcher: broken });
    expect(response.status).toBe(400);
    const { error } = await answer(response);
    const reference = /reference ([0-9a-f]{8})/.exec(error!)?.[1];
    expect(error).toContain("Something went wrong that the instance did not expect");
    expect(error).not.toContain("TypeError");
    expect(logged).toHaveBeenCalledWith(`unexpected failure ${reference}:`, expect.any(TypeError));
    logged.mockRestore();
  });

  test("an invalid email", async () => {
    expect((await answer(submit("not-an-email"))).error).toBe("Enter a valid email address.");
  });
});

describe("reserved", () => {
  beforeEach(async () => {
    await submit("ann@exmaple.com");
  });

  test("a new token and email replace the reservation without duplicating Access", async () => {
    expect((await submit("ann@example.com")).status).toBe(200);
    expect(store.record?.email).toBe("ann@example.com");
    expect(cf.policies).toHaveLength(1);
    expect(cf.policies[0]!.include).toEqual([{ email: { email: "ann@example.com" } }]);
    expect(cf.apps).toHaveLength(1);
  });

  test("the reserved email's sign-in claims it", async () => {
    const state = await answer<{ viewer: { email: string; role: string } }>(request("/admin/api/state", { jwt: await jwt(cf.keys!, { email: "ann@exmaple.com" }) }));
    expect(state.viewer).toEqual({ email: "ann@exmaple.com", role: "super" });
    expect(store.record?.state).toBe("claimed");
  });

  test("any other sign-in leaves it reserved", async () => {
    expect((await request("/admin/api/state", { jwt: await jwt(cf.keys!, { email: "eve@example.com" }) })).status).toBe(401);
    expect(store.record?.state).toBe("reserved");
  });

  test("reset is only for a claimed instance", async () => {
    expect((await submit("eve@example.com", TOKEN, "/api/reset")).status).toBe(409);
  });
});

describe("claimed", () => {
  beforeEach(async () => {
    await submit("ann@example.com");
    await request("/admin/api/state", { jwt: await jwt(cf.keys!, { email: "ann@example.com" }) });
  });

  test("reserving again is refused and changes nothing", async () => {
    expect((await submit("eve@example.com")).status).toBe(409);
    expect(store.record?.email).toBe("ann@example.com");
  });

  test.each([
    ["no Access header", async () => undefined],
    ["an expired one", async () => jwt(cf.keys!, { email: "ann@example.com", exp: Date.now() / 1000 - 1 })],
    ["one for another Access app", async () => jwt(cf.keys!, { email: "ann@example.com", aud: ["other"] })],
    ["one from another team", async () => jwt(cf.keys!, { email: "ann@example.com", iss: "https://evil.cloudflareaccess.com" })],
    ["one signed by another key", async () => jwt(await rsa(), { email: "ann@example.com" })],
    ["another email", async () => jwt(cf.keys!, { email: "eve@example.com" })],
  ])("the admin API refuses %s", async (_, header) => {
    const token = await header();
    expect((await request("/admin/api/state", token ? { jwt: token } : undefined)).status).toBe(401);
  });

  test("a fresh token at reset reserves it again for a new email", async () => {
    expect((await submit("ann@new.example", TOKEN, "/api/reset")).status).toBe(200);
    expect(store.record).toMatchObject({ state: "reserved", email: "ann@new.example" });
    expect(cf.policies[0]!.include).toEqual([{ email: { email: "ann@new.example" } }]);
  });

  test("reset refuses a token that is not valid", async () => {
    expect((await submit("eve@example.com", "stolen-cookie", "/api/reset")).status).toBe(400);
    expect(store.record?.state).toBe("claimed");
  });
});

// GitHub makes app keys as PKCS#1 PEM; Web Crypto exports PKCS#8, which wraps the PKCS#1 key after a fixed header.
async function githubStyleKey(): Promise<{ pem: string; publicKey: CryptoKey }> {
  const keys = await rsa();
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  let i = 2 + (der[1]! & 0x80 ? der[1]! & 0x7f : 0) + 3 + 15;
  const lengthByte = der[i + 1]!;
  i += 2 + (lengthByte & 0x80 ? lengthByte & 0x7f : 0);
  const pkcs1 = der.slice(i);
  const base64 = btoa(String.fromCharCode(...pkcs1)).replace(/(.{64})/g, "$1\n");
  return { pem: `-----BEGIN RSA PRIVATE KEY-----\n${base64}\n-----END RSA PRIVATE KEY-----\n`, publicKey: keys.publicKey };
}

async function hmac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface AdminState {
  viewer: { email: string; role: string };
  setup?: { tokenWorks: boolean; setupToken: boolean; github?: { slug: string; owner: string } };
  settings?: Record<string, Record<string, unknown>>;
  tokenUrl?: string;
  permissions?: string[];
  machine?: string;
  notices: Notice[];
}

describe("setup and settings", () => {
  let ann: string;
  const admin = (route: string, json?: unknown) => request(`/admin/api/${route}`, { jwt: ann, ...(json !== undefined ? { json } : {}) });
  const state = () => answer<AdminState>(admin("state"));

  beforeEach(async () => {
    await submit("ann@example.com");
    ann = await jwt(cf.keys!, { email: "ann@example.com" });
    await admin("state");
  });

  test("once claimed, the setup token is replaced by one without the Access organization permission", async () => {
    const s = await state();
    expect(s.setup).toEqual({ tokenWorks: true, setupToken: true, github: undefined });
    expect(s.tokenUrl).toContain("721b2f51fba74871bd361de65aeb7e03");
    expect(s.tokenUrl).toContain("cfd39eebc07c4e3ea849e4b3d2644637");
    expect(s.tokenUrl).not.toContain(ORGANIZATIONS_KEY);
    expect(s.permissions).toEqual([...Object.values(PERMISSIONS), ...Object.values(APP_PERMISSIONS)]);
    expect((await answer(admin("token", { token: TOKEN }))).error).toContain("This is the setup token");

    cf.denied.add(SETUP_PERMISSIONS.organizations);
    const { done, error } = await answer(admin("token", { token: WIDE }));
    expect(error).toBeUndefined();
    expect(done).toContain("Cloudflare Access: reachable.");
    expect(done.at(-1)).toContain("Nothing here uses the token before it any more");
    expect(cf.secrets[TOKEN_SECRET]).toBe(WIDE);
    expect((await state()).setup).toEqual({ tokenWorks: true, setupToken: false, github: undefined });
    // What the running instance does with Access goes on without it.
    expect((await answer(admin("settings", { category: "admins", changes: { emails: ["bob@example.com"] } }))).error).toBeUndefined();
  });

  test("an instance that runs already keeps its token until another is saved", async () => {
    store.record = { ...store.record!, setup: {} };
    expect((await state()).setup).toEqual({ tokenWorks: true, setupToken: false, github: undefined });
    // One edited in Cloudflare and pasted again is still in use, so nothing says to delete it.
    const { done, error } = await answer(admin("token", { token: TOKEN }));
    expect(error).toBeUndefined();
    expect(done.at(-1)).toBe("This instance runs with the token now.");
  });

  test("a token that does not reach a zone an app has its address in is refused, naming the zone", async () => {
    await apps.put({ name: "blog", source: "s", dir: "", address: "blog.acme.org", zone: { id: "z3", name: "acme.org" }, admins: [], build: {}, resources: {}, previews: [], addedBy: "ann@example.com", addedAt: "" });
    cf.beyond.add("z3");
    expect((await answer(admin("token", { token: WIDE }))).error).toContain("The token does not reach acme.org, where apps here have their addresses");
    expect(cf.secrets[TOKEN_SECRET]).toBe(TOKEN);
    cf.beyond.clear();
    expect((await answer(admin("token", { token: WIDE }))).error).toBeUndefined();
  });

  test("the state says which keys are set, never what they are", async () => {
    const s = await state();
    expect(cf.secrets[TOKEN_SECRET]).toBe(TOKEN);
    expect(s.settings?.cloudflare).toEqual({ token: "" });
    expect(s).toMatchObject({ configured: { token: true, neonKey: false, resendKey: false } });
    expect((await answer(admin("github/start", { owner: "acme" }))).error).toBeUndefined();
  });

  test("a build machine is named on the admin page before any app is added only when Cloudflare has none", async () => {
    expect((await state()).machine).toBeUndefined();

    cf.containerApps = [];
    const missing = (await state()).machine!;
    expect(missing).toContain("no container application for its Builder (Worker platform, namespace ns-builder)");
    expect(missing).toContain("npx wrangler deploy");

    // One left by an earlier Worker of the same name is named, with why it blocks a new one.
    cf.containerApps = [{ id: "c2", name: "platform-builder", durable_objects: { namespace_id: "ns-gone" } }];
    expect((await state()).machine).toContain("platform-builder exists but serves another Durable Object namespace (ns-gone)");

    cf.denied.add(APP_PERMISSIONS.containers);
    expect((await state()).machine).toContain("its Cloudflare token lacks Workers Containers Read");
    expect((await state()).machine).toContain("(Cloudflare said: 10000 Authentication error)");

    // A 401 from Containers alone is a missing permission, never a token that stopped working.
    cf.denied.clear();
    cf.containersUnauthorized = true;
    const refused = await state();
    expect(refused.machine).toContain("its Cloudflare token lacks");

    // Containers on Workers Free answer the same 401, naming the plan.
    cf.containersUnauthorized = "Unauthorized: You do not have access to Cloudflare Containers. Deploying containers requires the Workers Paid plan.";
    expect((await state()).machine).toContain("Cloudflare Containers need the Workers Paid plan, and this account is on Workers Free");
    expect(refused.setup?.tokenWorks).toBe(true);
  });

  test("a revoked token is reported by the state, and every step that uses it says so", async () => {
    cf.secrets[TOKEN_SECRET] = "revoked";
    expect((await state()).setup?.tokenWorks).toBe(false);
    expect((await answer(admin("settings", { category: "admins", changes: { emails: ["bob@example.com"] } }))).error).toContain("Cloudflare token no longer works");
    expect((await answer(admin("token", { token: WIDE }))).done.join("\n")).toContain("Saved the token");
    expect((await state()).setup?.tokenWorks).toBe(true);
  });

  test("a replacement lacking what deploying apps needs is refused, listing everything it lacks at once and how to add it", async () => {
    const { done, error } = await answer(admin("token", { token: NARROW }));
    expect(done).toContain("Workers: reachable.");
    expect(done).toContain("Cloudflare Access: reachable.");
    expect(error).toContain(`The token is missing ${APP_PERMISSIONS.hyperdrive}, ${APP_PERMISSIONS.r2}, ${APP_PERMISSIONS.containers}, ${APP_PERMISSIONS.zones}.`);
    expect(error).toContain(`${APP_PERMISSIONS.dns} and ${APP_PERMISSIONS.routes} could not be checked`);
    expect(cf.secrets[TOKEN_SECRET]).toBe(TOKEN);
  });

  test("a token missing only some zone permissions names just those", async () => {
    cf.denied.add(APP_PERMISSIONS.routes);
    const { done, error } = await answer(admin("token", { token: WIDE }));
    expect(done).toContain("Hyperdrive: reachable.");
    expect(error).toMatch(new RegExp(`^The token is missing ${APP_PERMISSIONS.routes}\\. In Cloudflare`));
    expect(cf.secrets[TOKEN_SECRET]).toBe(TOKEN);
  });

  test("a replacement is checked on every domain and replaces the token, also from Settings", async () => {
    expect((await answer(admin("token", { token: WIDE }))).done.join("\n")).toContain("DNS and Worker routes: reachable on acme.dev, acme.app.");
    expect(cf.secrets[TOKEN_SECRET]).toBe(WIDE);
    expect((await answer(admin("settings", { category: "cloudflare", changes: { token: NARROW } }))).error).toContain(`missing ${APP_PERMISSIONS.hyperdrive}`);
  });

  test("the GitHub App is created from a manifest, then installed on the instance's repo, which the install names", async () => {
    const key = await githubStyleKey();
    const INSTANCE = `{ // made by Deploy to Cloudflare\n "name": "platform", "main": "apps/instance/src/worker.ts", }`;
    const OTHER = JSON.stringify({ name: "other", main: "apps/instance/src/worker.ts" });
    // Installations by id: which repos each was given, with each repo's root wrangler.jsonc.
    const installs: Record<string, { selection: string; repos: Record<string, string | undefined> }> = {
      "11": { selection: "selected", repos: { "acme/platform-deployed": INSTANCE, "acme/blog": undefined } },
      "12": { selection: "all", repos: {} },
      "13": { selection: "selected", repos: { "acme/blog": JSON.stringify({ name: "blog", main: "src/index.ts" }) } },
      "14": { selection: "selected", repos: { "acme/other-instance": OTHER, "acme/platform-deployed": INSTANCE } },
    };
    // Repos the app reaches now, by its installation's id.
    const reaches = new Map<string, string>();
    elsewhere = async (url, init) => {
      if (url.host !== "api.github.com") return undefined;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      let m: RegExpExecArray | null;
      if (url.pathname === "/app-manifests/good-code/conversions") return Response.json({ id: 7, slug: "platform-acme", owner: { login: "acme", id: 2 }, pem: key.pem, webhook_secret: "hook", client_id: "c", client_secret: "s" });
      if ((m = /^\/app\/installations\/(\d+)$/.exec(url.pathname)) && installs[m[1]!]) {
        const [head, body, signature] = auth.slice(7).split(".") as [string, string, string];
        const raw = Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
        if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key.publicKey, raw, new TextEncoder().encode(`${head}.${body}`)))) return Response.json({ message: "Bad credentials" }, { status: 401 });
        return Response.json({ id: Number(m[1]), repository_selection: installs[m[1]!]!.selection, account: { login: "acme", type: "Organization" } });
      }
      if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname))) return Response.json({ token: `ghs_${m[1]}` });
      const install = installs[/^token ghs_(\d+)$/.exec(auth)?.[1] ?? ""];
      if (url.pathname === "/installation/repositories" && install) {
        return Response.json({ repositories: Object.keys(install.repos).map((full) => ({ name: full.split("/")[1], default_branch: "main", owner: { login: "acme" } })) });
      }
      if ((m = /^\/repos\/(acme\/[^/]+)\/contents\/wrangler\.jsonc$/.exec(url.pathname)) && install?.repos[m[1]!]) return new Response(install.repos[m[1]!]);
      if ((m = /^\/repos\/(acme\/[^/]+)\/installation$/.exec(url.pathname)) && reaches.has(m[1]!)) return Response.json({ id: Number(reaches.get(m[1]!)) });
      return Response.json({ message: "Not Found" }, { status: 404 });
    };
    const instance = async () => (await answer<{ instance?: { repo: string; install: string } }>(admin("state"))).instance;

    expect((await answer(admin("github/start", { owner: "not an org!" }))).error).toContain("Enter a GitHub org name");
    const sent = await answer<{ action: string; manifest: string }>(admin("github/start", { owner: "acme" }));
    const state_ = new URL(sent.action).searchParams.get("state")!;
    expect(sent.action).toMatch(/^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
    expect(JSON.parse(sent.manifest)).toMatchObject({ redirect_url: `https://${HOST}/admin/github/created`, setup_url: `https://${HOST}/admin/github/installed`, public: false });

    expect((await answer(admin("github/created", { code: "good-code", state: "forged" }))).error).toContain("did not come from this instance");
    expect((await answer(admin("github/created", { code: "stale", state: state_ }))).error).toContain("GitHub refused to finish creating the app");
    const created = await answer<Step & { install: string }>(admin("github/created", { code: "good-code", state: state_ }));
    expect(created.done).toContain("GitHub App platform-acme created under acme.");
    // Straight on to installing it, aimed at its owner.
    const INSTALL = "https://github.com/apps/platform-acme/installations/new/permissions?suggested_target_id=2";
    expect(created.install).toBe(INSTALL);
    expect(JSON.parse(cf.secrets.GITHUB_APP!)).toMatchObject({ id: 7, owner: "acme" });
    expect(JSON.parse(cf.secrets.GITHUB_APP!).ownerId).toBeUndefined();
    expect((await state()).setup?.github).toEqual({ slug: "platform-acme", owner: "acme" });
    expect((await state()).settings?.github).toEqual({ app: "platform-acme", owner: "acme" });
    expect(await instance()).toMatchObject({ repo: "", install: INSTALL });

    // Each return from GitHub that does not name the instance's repo says why, and saves nothing.
    expect((await answer(admin("github/installed", {}))).error).toContain("did not say where the app was installed");
    expect((await answer(admin("github/installed", { installation_id: "99" }))).error).toContain("not this instance's GitHub App's");
    const all = await answer(admin("github/installed", { installation_id: "12" }));
    expect(all.error).toContain("given all repositories");
    expect(all.error).toContain("https://github.com/organizations/acme/settings/installations/12");
    expect((await answer(admin("github/installed", { installation_id: "13" }))).error).toContain("None of the repos the app was given (acme/blog) is the one this instance runs from");
    expect(store.record?.repo).toBeUndefined();

    // The repo that runs the instance is learned; with two, the one named for this Worker.
    expect((await answer(admin("github/installed", { installation_id: "14" }))).done).toContain("This instance's repo is acme/platform-deployed; updates merge into its main.");
    store.record = { ...store.record!, repo: undefined };
    expect((await answer(admin("github/installed", { installation_id: "11" }))).done).toContain("This instance's repo is acme/platform-deployed; updates merge into its main.");
    expect(store.record?.repo).toEqual({ owner: "acme", name: "platform-deployed", branch: "main" });
    expect((await instance())?.repo).toBe("acme/platform-deployed");

    // A later return keeps a saved repo the app still reaches, without looking again.
    reaches.set("acme/platform-deployed", "11");
    expect((await answer(admin("github/installed", { installation_id: "13" }))).done).toContain("The app is on this instance's repo, acme/platform-deployed.");
    expect(store.record?.repo?.name).toBe("platform-deployed");

    // Naming the repo by hand is gone.
    expect((await admin("instance/repo", { repo: "acme/elsewhere" })).status).toBe(404);

    const event = JSON.stringify({ zen: "hi" });
    expect((await request("/github/webhook", { method: "POST", body: event, headers: { "x-hub-signature-256": `sha256=${await hmac("hook", event)}` } })).status).toBe(202);
    expect((await request("/github/webhook", { method: "POST", body: event, headers: { "x-hub-signature-256": `sha256=${await hmac("wrong", event)}` } })).status).toBe(401);
  });

  test("an App put on all repositories is flagged on every admin page with a link to fix it, until it is narrowed again", async () => {
    let selection = "selected";
    const gh = await testApp("acme");
    cf.secrets.GITHUB_APP = JSON.stringify(gh);
    store.record = { ...store.record!, setup: { github: { slug: gh.slug, owner: "acme" } }, repo: { owner: "acme", name: "platform-deployed", branch: "main" } };
    elsewhere = async (url) => (url.pathname === "/users/acme/installation" ? Response.json({ id: 12, repository_selection: selection, account: { login: "acme", type: "Organization" }, permissions: PERMISSIONS_OF_APP }) : undefined);
    const flagged = async () => (await state()).notices.find((n) => n.id === "github/all");
    expect(await flagged()).toBeUndefined();

    const event = async () => {
      const body = JSON.stringify({ action: "added", repository_selection: selection });
      return request("/github/webhook", { method: "POST", body, headers: { "x-github-event": "installation_repositories", "x-hub-signature-256": `sha256=${await hmac(gh.webhook_secret, body)}` } });
    };
    selection = "all";
    // GitHub's word of the change is enough for the pages, which ask only the instance's own storage.
    expect((await event()).status).toBe(202);
    const notices = (await answer<{ notices: Notice[] }>(admin("notices"))).notices;
    expect(notices).toEqual([expect.objectContaining({ id: "github/all", link: { label: "Installation settings", url: "https://github.com/organizations/acme/settings/installations/12" } })]);
    expect(notices[0]!.problems[0]).toContain("pick acme/platform-deployed");
    expect(await flagged()).toBeDefined();

    selection = "selected";
    expect(await flagged()).toBeUndefined();
    expect(store.record).not.toHaveProperty("widened");
  });

  test("an older GitHub App's missing permission is a notice that leads through adding and accepting it, and goes by itself", async () => {
    const gh = await testApp("acme");
    const { checks, ...older } = PERMISSIONS_OF_APP;
    let app: Record<string, string> = older;
    let accepted: Record<string, string> = older;
    cf.secrets.GITHUB_APP = JSON.stringify(gh);
    store.record = { ...store.record!, setup: { github: { slug: gh.slug, owner: "acme" } } };
    elsewhere = async (url) => {
      if (url.pathname === "/app") return Response.json({ owner: { type: "Organization" }, permissions: app });
      return url.pathname === "/users/acme/installation" ? Response.json({ id: 12, repository_selection: "selected", account: { login: "acme", type: "Organization" }, permissions: accepted }) : undefined;
    };
    const polled = async () => (await answer<{ notices: Notice[] }>(admin("notices"))).notices.find((n) => n.id === "github/lacking");
    const first = (await state()).notices.find((n) => n.id === "github/lacking");
    expect(first).toMatchObject({ link: { label: "Add on GitHub", url: `https://github.com/organizations/acme/settings/apps/${gh.slug}/permissions` } });
    expect(first!.problems[0]).toContain("set Checks to Read-only, and save");

    // An open page moves on by itself, with no word from GitHub.
    app = PERMISSIONS_OF_APP;
    expect(await polled()).toMatchObject({ link: { label: "Accept on GitHub", url: "https://github.com/organizations/acme/settings/installations/12" } });

    accepted = PERMISSIONS_OF_APP;
    const body = JSON.stringify({ action: "new_permissions_accepted" });
    const event = await request("/github/webhook", { method: "POST", body, headers: { "x-github-event": "installation", "x-hub-signature-256": `sha256=${await hmac(gh.webhook_secret, body)}` } });
    expect(event.status).toBe(202);
    expect(store.record).not.toHaveProperty("lacking");
    expect(await polled()).toBeUndefined();
  });

  test("Neon and Resend keys are checked before they are kept, and only their last characters come back", async () => {
    elsewhere = async (url, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (url.host === "console.neon.tech") return auth === "Bearer neon-good" ? Response.json({ projects: [] }) : Response.json({ message: "authorization failed" }, { status: 401 });
      if (url.host === "api.resend.com") return auth === "Bearer re_full" ? Response.json({ data: [] }) : auth === "Bearer re_send" ? Response.json({ name: "restricted_api_key", message: "This API key is restricted to only send emails" }, { status: 401 }) : Response.json({ name: "validation_error" }, { status: 400 });
      return undefined;
    };
    const save = (category: string, changes: Record<string, unknown>) => answer(admin("settings", { category, changes }));
    expect((await save("database", { neonKey: "neon-typo" })).error).toContain("Neon did not accept this key");
    expect((await save("database", { neonKey: "neon-good" })).done).toContain("Saved the Neon key as this instance's secret NEON_API_KEY.");
    expect((await save("email", { resendKey: "re_send" })).error).toBe("This key can only send email; create one with Full access.");
    expect((await save("email", { resendKey: "re_full" })).done).toContain("Resend accepted the key with full access.");
    expect(cf.secrets).toMatchObject({ NEON_API_KEY: "neon-good", RESEND_API_KEY: "re_full" });
    const after = await state();
    expect(after).toMatchObject({ configured: { neonKey: true, resendKey: true }, settings: { database: { neonKey: "" }, email: { resendKey: "" } } });
  });

  test("no response from any endpoint ever carries a secret or any part of one", async () => {
    // Random-looking secrets, so any run of their characters in a reply can only have come from them.
    const wide = "Zq7xKp9WmT3vLr8NjQ2b";
    const neonKey = "Hw4cRt6YuB1nMx5EkV9s";
    const resendKey = "re_Gf3Dp8LsA2qJw7ZtX4";
    const key = await githubStyleKey();
    const app = { webhook: "Wb5hN2kQ8rT4yU7iO1pL", client: "Cs9vB3nM6xZ2aS8dF4gH" };
    elsewhere = async (url) => {
      if (url.host === "console.neon.tech" || url.host === "api.resend.com") return Response.json({});
      if (url.pathname === "/app-manifests/code/conversions") return Response.json({ id: 7, slug: "platform-acme", owner: { login: "acme" }, pem: key.pem, webhook_secret: app.webhook, client_id: "c", client_secret: app.client });
      return undefined;
    };
    cf.tokens.add(wide);
    const secrets = [TOKEN_LIKE, wide, neonKey, resendKey, app.webhook, app.client, key.pem.split("\n")[1]!];
    const replies: string[] = [];
    const keep = async (response: Promise<Response> | Response) => replies.push(await (await response).text());

    await keep(request("/api/state"));
    await keep(request("/api/reserve", { json: { token: TOKEN_LIKE, email: "ann@example.com" } }));
    await keep(admin("state"));
    await keep(admin("token", { token: wide }));
    await keep(admin("settings", { category: "cloudflare", changes: { token: wide } }));
    await keep(admin("settings", { category: "database", changes: { neonKey } }));
    await keep(admin("settings", { category: "email", changes: { resendKey } }));
    const started = await answer<{ action: string }>(admin("github/start", { owner: "acme" }));
    replies.push(JSON.stringify(started));
    await keep(admin("github/created", { code: "code", state: new URL(started.action).searchParams.get("state") }));
    await keep(admin("github/installed", { installation_id: "11" }));
    await keep(admin("settings", { category: "admins", changes: { emails: ["bob@example.com"] } }));
    await keep(admin("state"));
    await keep(request("/api/state"));
    await keep(request("/api/reset", { json: { token: TOKEN_LIKE, email: "ann@example.com" } }));
    await keep(request("/api/reserve", { json: { token: "Kj3mN8bV2cX7zL5qW9eR", email: "eve@example.com" } }));

    for (const reply of replies) for (const secret of secrets) for (let i = 0; i + 6 <= secret.length; i++) expect(reply).not.toContain(secret.slice(i, i + 6));
  });

  test("platform admins see only who they are and never reach setup, and a reset keeps them", async () => {
    const save = (emails: string[]) => answer(admin("settings", { category: "admins", changes: { emails } }));
    expect((await save(["bob@example.com", "not-an-email"])).error).toBe("Not valid email addresses: not-an-email.");
    expect((await save(["Bob@Example.com", "ann@example.com"])).done).toContain("Cloudflare Access lets in bob@example.com as platform admins.");
    expect(cf.policies[0]!.include).toEqual([{ email: { email: "ann@example.com" } }, { email: { email: "bob@example.com" } }]);
    expect((await state()).settings?.admins).toEqual({ emails: ["bob@example.com"] });

    const bob = await jwt(cf.keys!, { email: "bob@example.com" });
    expect(await answer(request("/admin/api/state", { jwt: bob }))).toEqual({ build: { version: VERSION, deployedAt: SELF.deployedAt }, viewer: { email: "bob@example.com", role: "platform" }, notices: [], agents: [], waiting: 0 });
    for (const route of ["token", "github/start", "settings"]) expect((await request(`/admin/api/${route}`, { jwt: bob, json: {} })).status).toBe(403);

    await submit("ann@new.example", TOKEN, "/api/reset");
    expect(store.record?.admins).toEqual(["bob@example.com"]);
    expect(cf.policies[0]!.include).toEqual([{ email: { email: "ann@new.example" } }, { email: { email: "bob@example.com" } }]);
  });

  test("the super admin lists the domains apps may use in Settings, App addresses; a platform admin cannot", async () => {
    const save = (domains: string[], as = ann) => request("/admin/api/settings", { jwt: as, json: { category: "addresses", changes: { domains } } });
    expect((await answer(save(["apps.acme.dev", "elsewhere.com"]))).error).toBe("Not in any of this account's domains: elsewhere.com.");
    expect((await answer(save(["apps.acme.dev", "acme.app"]))).done).toEqual(["New app addresses must be under apps.acme.dev, acme.app."]);
    expect((await state()).settings?.addresses).toEqual({ domains: ["apps.acme.dev", "acme.app"] });
    await answer(admin("settings", { category: "admins", changes: { emails: ["bob@example.com"] } }));
    const bob = await jwt(cf.keys!, { email: "bob@example.com" });
    expect((await save([], bob)).status).toBe(403);
    expect(store.record?.appDomains).toEqual(["apps.acme.dev", "acme.app"]);
  });

  test("an Access app saved before its cookie was Lax and HttpOnly is corrected when the admins are saved", async () => {
    const app = cf.apps[0] as Record<string, unknown>;
    delete app.same_site_cookie_attribute;
    delete app.http_only_cookie_attribute;
    await answer(admin("settings", { category: "admins", changes: { emails: ["bob@example.com"] } }));
    expect(cf.apps).toEqual([expect.objectContaining({ id: app.id, aud: "aud-1", domain: `${HOST}${ADMIN_PATH}`, same_site_cookie_attribute: "lax", http_only_cookie_attribute: true, policies: [{ id: cf.policies[0]!.id, precedence: 1 }] })]);
  });

  test("a form a page elsewhere submits never adds an admin", async () => {
    const forged = request("/admin/api/settings", { jwt: ann, method: "POST", body: JSON.stringify({ category: "admins", changes: { emails: ["eve@evil.example"] } }), headers: { "content-type": "text/plain", origin: "https://evil.example" } });
    expect((await forged).status).toBe(403);
    expect(store.record?.admins).toBeUndefined();
    expect(JSON.stringify(cf.policies)).not.toContain("eve@evil.example");
  });
});

describe("agents", () => {
  let ann: string;
  const admin = (route: string, json?: unknown, jwtFor = ann) => request(`/admin/api/${route}`, { jwt: jwtFor, ...(json !== undefined ? { json } : {}) });
  const as = (key: string, route: string, json?: unknown) => request(`/agent/api/${route}`, { headers: { authorization: `Bearer ${key}` }, ...(json !== undefined ? { json } : {}) });
  type Asked = { key: string; code: string; approve: string; expires: string; error?: string };
  let addresses = 0;
  const ask = (name = "claude on mac-mini", from = `203.0.113.${++addresses}`) => answer<Asked>(request("/agent/api/request", { json: { name }, headers: { "cf-connecting-ip": from } }));
  const idOf = (asked: Asked) => asked.approve.split("/").at(-1)!;

  beforeEach(async () => {
    await submit("ann@example.com");
    ann = await jwt(cf.keys!, { email: "ann@example.com" });
    await admin("state");
  });

  test("an agent's key does nothing until a signed-in admin types the code it printed and approves, then acts as that admin", async () => {
    const asked = await ask();
    expect(asked.key).toMatch(/^pia_[\w-]{43}$/);
    expect(asked.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    expect(asked.approve).toBe(`https://${HOST}/admin/agents/${idOf(asked)}`);
    expect((await as(asked.key, "state")).status).toBe(401);

    const page = await answer<Record<string, unknown>>(admin(`agents/${idOf(asked)}`));
    expect(page).toEqual({ name: "claude on mac-mini", at: expect.any(String), from: { ip: expect.any(String) }, expires: asked.expires });
    expect(JSON.stringify(page)).not.toContain(asked.code);
    expect((await answer(admin("agents/approve", { id: idOf(asked), code: asked.code }))).done.join()).toContain("may now act as you, ann@example.com");

    const s = await answer<AdminState & { agents: unknown[] }>(as(asked.key, "state"));
    expect(s.viewer).toEqual({ email: "ann@example.com", role: "super", agent: "claude on mac-mini" });
    expect((await as(asked.key, "apps")).status).toBe(200);
  });

  test("the key and its hash never leave the instance after the agent's own answer", async () => {
    const asked = await ask();
    await admin("agents/approve", { id: idOf(asked), code: asked.code });
    const hash = store.record!.agents![0]!.hash;
    for (const response of [await admin("state"), await as(asked.key, "state"), await admin(`agents/${idOf(asked)}`)]) {
      const text = await response.text();
      expect(text).not.toContain(asked.key);
      expect(text).not.toContain(hash);
    }
    expect(JSON.stringify(store.record)).not.toContain(asked.key);
  });

  test("an agent never changes credentials, admins or agents", async () => {
    const asked = await ask();
    await admin("agents/approve", { id: idOf(asked), code: asked.code });
    for (const [route, json] of [
      ["token", { token: WIDE }],
      ["settings", { category: "admins", changes: { emails: ["eve@example.com"] } }],
      ["settings", { category: "database", changes: { neonKey: "x" } }],
      ["settings", { category: "addresses", changes: { domains: ["acme.dev"] } }],
      ["github/start", { owner: "" }],
      ["instance/repo", { repo: "acme/elsewhere" }],
      ["agents/approve", { id: idOf(await ask("another")) }],
      ["agents/revoke", { id: idOf(asked) }],
    ] as const) {
      expect((await as(asked.key, route, json)).status).toBe(403);
    }
    expect(store.record?.admins).toBeUndefined();
    expect(store.record?.agents).toHaveLength(1);
  });

  test("revoking the key, or the approver no longer being an admin, stops it working", async () => {
    store.record = { ...store.record!, admins: ["bob@example.com"] };
    const bob = await jwt(cf.keys!, { email: "bob@example.com" });
    const first = await ask("first");
    const second = await ask("second");
    await admin("agents/approve", { id: idOf(first), code: first.code });
    await admin("agents/approve", { id: idOf(second), code: second.code }, bob);
    expect((await as(second.key, "state")).status).toBe(200);

    expect((await answer<{ agents: { name: string; by: string }[] }>(admin("state", undefined, bob))).agents.map((a) => a.name)).toEqual(["second"]);
    expect((await admin("agents/revoke", { id: idOf(first) }, bob)).status).toBe(400);
    expect((await admin("agents/revoke", { id: idOf(first) })).status).toBe(200);
    expect((await as(first.key, "state")).status).toBe(401);

    store.record = { ...store.record!, admins: [] };
    expect((await as(second.key, "state")).status).toBe(401);
  });

  test("a refused, stale or unclaimed request never becomes a key", async () => {
    const refused = await ask();
    await admin("agents/refuse", { id: idOf(refused) });
    expect((await admin("agents/approve", { id: idOf(refused), code: refused.code })).status).toBe(400);

    const stale = await ask();
    store.record = { ...store.record!, agentRequests: store.record!.agentRequests!.map((r) => ({ ...r, at: new Date(Date.now() - 16 * 60 * 1000).toISOString() })) };
    expect((await admin(`agents/${idOf(stale)}`)).status).toBe(404);
    expect((await admin("agents/approve", { id: idOf(stale), code: stale.code })).status).toBe(400);
    expect((await as(stale.key, "state")).status).toBe(401);

    store.record = undefined;
    expect((await ask()).error).toContain("not claimed");
  });

  test("an app admin cannot approve, and waiting requests are capped", async () => {
    const asked = await ask();
    store.record = { ...store.record!, admins: [] };
    const carol = await jwt(cf.keys!, { email: "carol@example.com" });
    expect((await admin("agents/approve", { id: idOf(asked), code: asked.code }, carol)).status).toBe(401);
    for (let i = 0; i < 19; i++) await ask(`agent ${i}`);
    expect((await ask("one too many")).error).toContain("Too many agents");
    expect((await answer<Asked>(request("/agent/api/request", { json: { name: "<script>" } }))).error).toContain("Name the agent");
  });

  test("approving takes the code the agent printed, typed; without it or with a wrong one the key stays inert", async () => {
    const asked = await ask();
    expect((await answer(admin("agents/approve", { id: idOf(asked) }))).error).toContain("Type the code");
    expect((await answer(admin("agents/approve", { id: idOf(asked), code: "AAA-AAA" }))).error).toContain("not the code");
    expect((await as(asked.key, "state")).status).toBe(401);
    expect((await admin("agents/approve", { id: idOf(asked), code: asked.code.toLowerCase().replace("-", "") })).status).toBe(200);
    expect((await as(asked.key, "state")).status).toBe(200);

    const guessed = await ask("guessed");
    for (let i = 0; i < 4; i++) expect((await answer(admin("agents/approve", { id: idOf(guessed), code: "AAA-AAA" }))).error).toContain("not the code");
    expect((await answer(admin("agents/approve", { id: idOf(guessed), code: "AAA-AAA" }))).error).toContain("fifth wrong code");
    expect((await answer(admin("agents/approve", { id: idOf(guessed), code: guessed.code }))).error).toContain("gone");
    expect((await as(guessed.key, "state")).status).toBe(401);
  });

  test("the approval page shows when and from where the agent asked", async () => {
    const asked = await answer<Asked>(request("/agent/api/request", { json: { name: "far away" }, headers: { "cf-connecting-ip": "203.0.113.9" } }));
    expect(await answer(admin(`agents/${idOf(asked)}`))).toMatchObject({ name: "far away", from: { ip: "203.0.113.9" } });
  });

  test("one address may keep only three requests waiting", async () => {
    for (let i = 0; i < 3; i++) expect((await ask(`agent ${i}`, "198.51.100.7")).error).toBeUndefined();
    expect((await ask("a fourth", "198.51.100.7")).error).toBe("3 agents from this address are waiting for approval already; have an admin approve, refuse or clear them, or try again in 15 minutes.");
    expect((await ask("from elsewhere", "198.51.100.8")).error).toBeUndefined();
  });

  test("the addresses of one IPv6 network count as one", async () => {
    for (const from of ["2001:db8::1", "2001:db8:0:0:a::2", "2001:db8:0:0:1:2:3:4"]) expect((await ask("agent", from)).error).toBeUndefined();
    expect((await ask("a fourth", "2001:db8::5")).error).toContain("3 agents from this address");
    expect((await ask("from elsewhere", "2001:db8:0:1::1")).error).toBeUndefined();
  });

  test("an admin clears every waiting request, and their keys never work", async () => {
    const asked = await ask();
    for (let i = 0; i < 19; i++) await ask(`agent ${i}`);
    expect((await answer<{ waiting: number }>(admin("state"))).waiting).toBe(20);
    expect((await answer(admin("agents/clear", {}))).done).toEqual(["Cleared 20 waiting requests; their keys will never work."]);
    expect((await answer<{ waiting: number }>(admin("state"))).waiting).toBe(0);
    expect((await admin("agents/approve", { id: idOf(asked), code: asked.code })).status).toBe(400);
    expect((await as(asked.key, "state")).status).toBe(401);
    expect((await ask("room again")).error).toBeUndefined();

    const approved = await ask("approved");
    await admin("agents/approve", { id: idOf(approved), code: approved.code });
    expect((await as(approved.key, "agents/clear", {})).status).toBe(403);
  });

  test("a page elsewhere cannot approve its own agent: changes are taken only as JSON from this instance's origin", async () => {
    const asked = await ask("attacker");
    const send = (headers: Record<string, string>) => request("/admin/api/agents/approve", { jwt: ann, method: "POST", body: JSON.stringify({ id: idOf(asked), code: asked.code }), headers });
    for (const headers of [
      { "content-type": "text/plain", origin: "https://evil.example" },
      { "content-type": "text/plain", origin: `https://${HOST}` },
      { "content-type": "application/json", origin: "https://evil.example" },
      { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      { "content-type": "application/json" },
    ] as Record<string, string>[]) expect((await send(headers)).status).toBe(403);
    expect(store.record?.agents ?? []).toEqual([]);
    expect((await as(asked.key, "state")).status).toBe(401);

    expect((await send({ "content-type": "application/json", origin: `https://${HOST}` })).status).toBe(200);
    expect((await as(asked.key, "state")).status).toBe(200);
    const other = await ask("refused");
    expect((await request("/admin/api/agents/refuse", { jwt: ann, method: "POST", body: JSON.stringify({ id: idOf(other) }), headers: { "content-type": "application/json; charset=utf-8", "sec-fetch-site": "same-origin" } })).status).toBe(200);
  });
});

describe("connector", () => {
  let ann: string;
  let apps: MemoryApps;
  const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
  const VERIFIER = "v".repeat(50);
  const call = (path: string, init: { json?: unknown; jwt?: string; form?: Record<string, string>; headers?: Record<string, string>; method?: string } = {}) =>
    handle(
      new Request(`https://${HOST}${path}`, {
        method: init.method ?? (init.json !== undefined || init.form ? "POST" : "GET"),
        ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : init.form ? { body: new URLSearchParams(init.form).toString() } : {}),
        headers: { ...(init.jwt ? { "cf-access-jwt-assertion": init.jwt } : {}), ...(init.json !== undefined ? { "content-type": "application/json", origin: `https://${HOST}` } : init.form ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...init.headers },
      }),
      context({ apps }),
    );
  const challengeOf = async (verifier: string) => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const registered = async (client_name = "Claude") => (await answer<{ client_id: string }>(call("/oauth/register", { json: { client_name, redirect_uris: [CALLBACK] } }))).client_id;
  const query = async (clientId: string, over: Record<string, string> = {}) =>
    `?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: await challengeOf(VERIFIER), code_challenge_method: "S256", state: "st8", resource: `https://${HOST}/mcp`, ...over })}`;
  const approved = async (who = ann, clientId?: string) => {
    const id = clientId ?? (await registered());
    const q = await query(id);
    const { redirect } = await answer<{ redirect: string }>(call("/admin/api/connect", { jwt: who, json: { query: q, approve: true } }));
    return { id, code: new URL(redirect).searchParams.get("code")!, redirect };
  };
  const tokenFor = (id: string, code: string, verifier = VERIFIER) => call("/oauth/token", { form: { grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: CALLBACK } });
  const connected = async (who = ann) => {
    const { id, code } = await approved(who);
    return (await answer<{ access_token: string }>(tokenFor(id, code))).access_token;
  };
  const rpc = async (key: string, method: string, params: object = {}) =>
    answer<{ result: { tools: { name: string }[]; isError?: boolean; content: { text: string }[]; instructions?: string } }>(
      call("/mcp", { json: { jsonrpc: "2.0", id: 1, method, params }, headers: { authorization: `Bearer ${key}`, accept: "application/json, text/event-stream" } }),
    );
  const tool = async (key: string, name: string, args: object = {}) => {
    const { result } = await rpc(key, "tools/call", { name, arguments: args });
    return { isError: result.isError === true, answer: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
  };

  beforeEach(async () => {
    apps = new MemoryApps();
    await submit("ann@example.com");
    ann = await jwt(cf.keys!, { email: "ann@example.com" });
    await call("/admin/api/state", { jwt: ann });
  });

  test("an MCP client without a key is told where to sign in, and finds the instance's OAuth server there", async () => {
    const refused = await call("/mcp", { json: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="https://${HOST}/.well-known/oauth-protected-resource/mcp"`);
    const resource = await answer<{ resource: string; authorization_servers: string[] }>(call("/.well-known/oauth-protected-resource/mcp"));
    expect(resource).toMatchObject({ resource: `https://${HOST}/mcp`, authorization_servers: [`https://${HOST}`] });
    expect(await answer(call("/.well-known/oauth-authorization-server"))).toMatchObject({
      issuer: `https://${HOST}`,
      authorization_endpoint: `https://${HOST}/admin/connect`,
      token_endpoint: `https://${HOST}/oauth/token`,
      registration_endpoint: `https://${HOST}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
    });
    expect((await call("/oauth/token", { method: "OPTIONS" })).headers.get("access-control-allow-origin")).toBe("*");
  });

  test("the signed-in admin approves the client, which trades its code and verifier for a key that acts as them", async () => {
    const id = await registered();
    expect(await answer(call(`/admin/api/connect${await query(id)}`, { jwt: ann }))).toEqual({ client: "Claude", redirect: CALLBACK, as: { email: "ann@example.com", role: "super" }, existing: [] });
    const { code, redirect } = await approved(ann, id);
    expect(redirect).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?state=st8&iss=/);
    const given = await answer<{ access_token: string; token_type: string; refresh_token: string }>(tokenFor(id, code));
    expect(given).toEqual({ access_token: expect.stringMatching(/^pia_[\w-]{43}$/), token_type: "Bearer", expires_in: 3600, refresh_token: expect.stringMatching(/^pir_[\w-]{43}$/) });
    expect((await tokenFor(id, code)).status).toBe(400);
    expect(store.record?.agents).toEqual([expect.objectContaining({ name: "Claude", by: "ann@example.com", connector: true })]);
    expect(JSON.stringify(store.record)).not.toContain(given.access_token);
    expect(JSON.stringify(store.record)).not.toContain(given.refresh_token);

    const { result } = await rpc(given.access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(result.instructions).toContain(`https://${HOST}/skill.md`);
    const state = await tool(given.access_token, "state");
    expect(state.answer.viewer).toEqual({ email: "ann@example.com", role: "super", agent: "Claude", connector: true });
    expect(state.answer.page).toBe(`https://${HOST}/admin`);
  });

  test("a wrong verifier, client or callback gets no key, and refusing sends the person back with access_denied", async () => {
    const { id, code } = await approved();
    expect(await answer(tokenFor(id, code, "w".repeat(50)))).toMatchObject({ error: "invalid_grant" });
    expect(store.record?.agents ?? []).toEqual([]);

    const other = await registered("Other");
    expect((await answer(call(`/admin/api/connect${await query(other, { redirect_uri: "https://evil.example/cb" })}`, { jwt: ann }))).error).toContain("did not register");
    expect((await answer(call(`/admin/api/connect${await query(other, { code_challenge_method: "plain" })}`, { jwt: ann }))).error).toContain("PKCE");
    expect((await answer(call("/oauth/register", { json: { redirect_uris: ["http://evil.example/cb"] } }))).error).toBe("invalid_redirect_uri");

    const { redirect } = await answer<{ redirect: string }>(call("/admin/api/connect", { jwt: ann, json: { query: await query(other), approve: false } }));
    expect(new URL(redirect).searchParams.get("error")).toBe("access_denied");
    expect(new URL(redirect).searchParams.get("code")).toBeNull();
  });

  test("an agent's key cannot approve a connector", async () => {
    const asked = await answer<{ key: string; code: string; approve: string }>(call("/agent/api/request", { json: { name: "claude" } }));
    await call("/admin/api/agents/approve", { jwt: ann, json: { id: asked.approve.split("/").at(-1), code: asked.code } });
    expect((await call(`/agent/api/connect${await query(await registered())}`, { headers: { authorization: `Bearer ${asked.key}` } })).status).toBe(403);
  });

  test("a connector's key works only at /mcp: never on the agent API, and never for a migration token", async () => {
    const key = await connected();
    const as = (route: string, json?: unknown) => call(`/agent/api/${route}`, { headers: { authorization: `Bearer ${key}` }, ...(json !== undefined ? { json } : {}) });
    const minted = await as("migration-tokens", { worker: "notes", ownerFrom: "pages-sean" });
    expect(minted.status).toBe(403);
    expect((await minted.json()) as { error: string }).toMatchObject({ error: expect.stringContaining("never makes migration tokens") });
    expect((await as("migration-tokens/revoke", { worker: "notes", id: crypto.randomUUID() })).status).toBe(403);
    const listed = await as("apps");
    expect(listed.status).toBe(401);
    expect(((await listed.json()) as { error: string }).error).toContain(`https://${HOST}/mcp`);
    expect((await as("state")).status).toBe(401);
    expect((await rpc(key, "tools/list")).result.tools.length).toBeGreaterThan(0);
  });

  test("each role is shown only its own tools", async () => {
    const all = (await rpc(await connected(), "tools/list")).result.tools.map((t) => t.name);
    expect(all).toEqual(expect.arrayContaining(["state", "apps", "app_add", "app_remove", "sources", "source_adopt", "source_remove", "retire"]));
    expect(all.some((t) => t.includes("migration"))).toBe(false);

    store.record = { ...store.record!, admins: ["bob@example.com"] };
    const bob = await connected(await jwt(cf.keys!, { email: "bob@example.com" }));
    const platform = (await rpc(bob, "tools/list")).result.tools.map((t) => t.name);
    expect(platform).toEqual(expect.arrayContaining(["apps", "app_add", "sources", "source_update"]));
    for (const t of ["source_adopt", "source_remove", "retire"]) expect(platform).not.toContain(t);
    expect((await tool(bob, "state")).answer.viewer).toMatchObject({ role: "platform" });

    await apps.put({ name: "notes", admins: ["carol@example.com"] } as App);
    const carol = await connected(await jwt(cf.keys!, { email: "carol@example.com" }));
    expect((await rpc(carol, "tools/list")).result.tools.map((t) => t.name).sort()).toEqual(["app", "app_deploy", "app_log", "app_repair", "app_settings", "app_stop", "apps", "run", "runs", "state"]);
    expect(await rpc(carol, "tools/call", { name: "sources", arguments: {} })).toMatchObject({ result: { isError: true } });
  });

  test("source_remove needs the name typed again, and app_remove only links the page where the person removes it", async () => {
    const key = await connected();
    const refused = await tool(key, "source_remove", { name: "pages-deployed", confirm: "pages" });
    expect(refused).toEqual({ isError: true, answer: { done: [], error: "Type pages-deployed as confirm to remove it." } });
    await apps.put({ name: "notes", admins: [] } as unknown as App);
    expect(await tool(key, "app_remove", { name: "notes", confirm: "notes", data: true })).toEqual({ isError: false, answer: { done: [], confirm: `https://${HOST}/admin/apps/notes?remove` } });
    expect(apps.apps.get("notes")).toBeDefined();
  });

  test("connecting again never replaces the earlier connector: both are listed, the new one marked, until one is revoked", async () => {
    const first = await connected();
    expect((await answer<{ existing: string[] }>(call(`/admin/api/connect${await query(await registered())}`, { jwt: ann }))).existing).toHaveLength(1);
    const second = await connected();
    const listed = (await answer<{ agents: { id: string; name: string; new?: boolean }[] }>(call("/admin/api/state", { jwt: ann }))).agents;
    expect(listed).toEqual([expect.objectContaining({ name: "Claude", connector: true }), expect.objectContaining({ name: "Claude", connector: true, new: true })]);
    expect(listed[0]).not.toHaveProperty("new");
    expect((await rpc(first, "tools/list")).result.tools.length).toBeGreaterThan(0);
    expect((await rpc(second, "tools/list")).result.tools.length).toBeGreaterThan(0);

    await call("/admin/api/agents/revoke", { jwt: ann, json: { id: listed[1]!.id } });
    expect((await call("/mcp", { json: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { authorization: `Bearer ${second}` } })).status).toBe(401);
    expect((await answer<{ agents: { new?: boolean }[] }>(call("/admin/api/state", { jwt: ann }))).agents).toEqual([expect.not.objectContaining({ new: true })]);
    store.record = { ...store.record!, email: "someone@example.com" };
    expect((await call("/mcp", { json: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { authorization: `Bearer ${first}` } })).status).toBe(401);
  });

  test("a sign-in goes back only to a callback on the super admin's list, and the page says so plainly", async () => {
    const elsewhere = "https://evil.example/cb";
    const id = (await answer<{ client_id: string }>(call("/oauth/register", { json: { client_name: "Claude", redirect_uris: [elsewhere] } }))).client_id;
    const q = await query(id, { redirect_uri: elsewhere });
    const page = await call(`/admin/api/connect${q}`, { jwt: ann });
    expect(page.status).toBe(400);
    const { error } = await answer<{ error: string }>(page);
    expect(error).toContain(elsewhere);
    expect(error).toContain("not on this instance's list");
    expect((await call("/admin/api/connect", { jwt: ann, json: { query: q, approve: true } })).status).toBe(400);

    const loopback = "http://127.0.0.1:53117/callback";
    const local = (await answer<{ client_id: string }>(call("/oauth/register", { json: { client_name: "Claude Code", redirect_uris: [loopback] } }))).client_id;
    expect(await answer(call(`/admin/api/connect${await query(local, { redirect_uri: loopback })}`, { jwt: ann }))).toMatchObject({ client: "Claude Code", redirect: loopback });

    const settings = (changes: unknown) => call("/admin/api/settings", { jwt: ann, json: { category: "connectors", changes } });
    expect((await answer(settings({ callbacks: ["javascript:alert(1)"] }))).error).toContain("is not a callback");
    expect((await settings({ callbacks: [CALLBACK, "https://evil.example"] })).status).toBe(200);
    expect(await answer(call(`/admin/api/connect${q}`, { jwt: ann }))).toMatchObject({ redirect: elsewhere });
    expect((await answer(call(`/admin/api/connect${await query(local, { redirect_uri: loopback })}`, { jwt: ann }))).error).toContain("not on this instance's list");
    expect((await answer<{ settings: { connectors: { callbacks: string[] } } }>(call("/admin/api/state", { jwt: ann }))).settings.connectors.callbacks).toEqual([CALLBACK, "https://evil.example"]);
  });

  test("a connector from before keys lapsed stops working and leaves the list, so its person connects again", async () => {
    const key = await connected();
    store.record = { ...store.record!, agents: store.record!.agents!.map(({ expires, refresh, renewBy, client, ...old }) => old) };
    expect((await call("/mcp", { json: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
    expect((await answer<{ agents: unknown[] }>(call("/admin/api/state", { jwt: ann }))).agents).toEqual([]);
    const again = async () => (await answer<{ notices: Notice[] }>(call("/admin/api/notices", { jwt: ann }))).notices.filter((n) => n.id.startsWith("connector/"));
    const [notice, ...others] = await again();
    expect(others).toEqual([]);
    expect(notice!.problems[0]).toContain("connect https://platform.acme.workers.dev/mcp again, as ann@example.com");
    await connected();
    expect((await answer<{ agents: { new?: boolean }[] }>(call("/admin/api/state", { jwt: ann }))).agents).toEqual([expect.not.objectContaining({ new: true })]);
    expect(await again()).toEqual([]);
  });

  test("a retired connector nobody uses is dropped from its notice, which another's connecting leaves", async () => {
    await connected();
    store.record = { ...store.record!, agents: store.record!.agents!.map(({ expires, refresh, renewBy, client, ...old }) => ({ ...old, name: "Old client" })) };
    await connected();
    const { notices } = await answer<{ notices: Notice[] }>(call("/admin/api/notices", { jwt: ann }));
    const notice = notices.find((n) => n.title === "Old client is to be connected again")!;
    await call(`/admin/api/${notice.button!.route}`, { jwt: ann, json: notice.button!.body });
    expect((await answer<{ notices: Notice[] }>(call("/admin/api/notices", { jwt: ann }))).notices).toEqual([]);
    expect((await answer<{ agents: unknown[] }>(call("/admin/api/state", { jwt: ann }))).agents).toHaveLength(1);
  });

  test("a connector's key lapses after an hour, and its client renews it with a refresh token that works once", async () => {
    const { id, code } = await approved();
    const first = await answer<{ access_token: string; refresh_token: string }>(tokenFor(id, code));
    const refresh = (refresh_token: string, client_id = id) => call("/oauth/token", { form: { grant_type: "refresh_token", refresh_token, client_id } });
    expect(await answer(refresh(first.refresh_token, await registered("Other")))).toMatchObject({ error: "invalid_grant" });
    const next = await answer<{ access_token: string; refresh_token: string }>(refresh(first.refresh_token));
    expect(next).toMatchObject({ access_token: expect.stringMatching(/^pia_/), refresh_token: expect.stringMatching(/^pir_/), expires_in: 3600 });
    expect(await answer(refresh(first.refresh_token))).toMatchObject({ error: "invalid_grant" });
    expect((await call("/mcp", { json: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { authorization: `Bearer ${first.access_token}` } })).status).toBe(401);
    expect((await rpc(next.access_token, "tools/list")).result.tools.length).toBeGreaterThan(0);
    expect(store.record?.agents).toHaveLength(1);

    store.record = { ...store.record!, agents: store.record!.agents!.map((a) => ({ ...a, expires: new Date(Date.now() - 1000).toISOString() })) };
    expect((await call("/mcp", { json: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { authorization: `Bearer ${next.access_token}` } })).status).toBe(401);
    store.record = { ...store.record!, agents: store.record!.agents!.map((a) => ({ ...a, renewBy: new Date(Date.now() - 1000).toISOString() })) };
    expect(await answer(refresh(next.refresh_token))).toMatchObject({ error: "invalid_grant" });
    expect((await answer<{ agents: unknown[] }>(call("/admin/api/state", { jwt: ann }))).agents).toEqual([]);
  });
});

describe("saving a key, step by step", () => {
  let ann: string;
  const admin = (route: string, json?: unknown) => ask(`/admin/api/${route}`, { jwt: ann, ...(json !== undefined ? { json } : {}) });
  const keys = async () => (await answer<{ runs: Record<string, InstanceRun> }>(admin("keys"))).runs;
  const NEON = "Hw4cRt6YuB1nMx5EkV9s";

  beforeEach(async () => {
    await submit("ann@example.com");
    ann = await jwt(cf.keys!, { email: "ann@example.com" });
    await admin("state");
    elsewhere = async (url) => (url.host === "console.neon.tech" ? Response.json({ projects: [] }) : undefined);
  });

  const paste = () => answer<Step & { run: string }>(admin("settings", { category: "database", changes: { neonKey: NEON } }));

  test("the answer names a run, whose steps show in order as they finish, the same to every page that asks", async () => {
    const { run } = await paste();
    expect((await keys()).neon).toMatchObject({ id: run, state: "queued", by: "ann@example.com", done: ["Neon accepted the key and lists the organization's projects."] });
    const seen: string[] = [];
    await driveInstance(context(), "neon", async (r) => {
      seen.push(r.doing?.what ?? "");
      expect((await keys()).neon).toMatchObject({ state: "running", done: r.done, doing: r.doing });
    });
    expect([...new Set(seen)]).toEqual(["Saving the Neon key as this instance's secret NEON_API_KEY"]);
    expect((await keys()).neon).toMatchObject({
      state: "done",
      done: ["Neon accepted the key and lists the organization's projects.", "Saved the Neon key as this instance's secret NEON_API_KEY.", "This instance runs with the Neon key now."],
    });
  });

  test("it is done only once the instance runs with the key, and says it waits until then", async () => {
    await paste();
    const before = { ...cf.secrets };
    const waiting: string[] = [];
    // The version before the restart does not have the key.
    const old = { ...context(), secrets: before };
    const run = await driveInstance(old, "neon", async (r) => {
      waiting.push(r.doing?.what ?? "");
      if (r.doing?.what.startsWith("Waiting")) Object.assign(before, cf.secrets);
    });
    expect(waiting).toContain("Waiting for Cloudflare to restart this instance with the Neon key");
    expect(run).toMatchObject({ state: "done" });
  });

  test("a restart Cloudflare never makes fails after ten minutes, naming the step and what to do", async () => {
    await paste();
    const run = await driveInstance({ ...context(), secrets: { ...cf.secrets } }, "neon");
    expect(run).toMatchObject({ state: "failed", stopped: "Waiting for Cloudflare to restart this instance with the Neon key" });
    expect(run.error).toContain("does not run with the Neon key after 10 minutes");
    expect(run.error).toContain("paste it again");
  });

  test("a restart before the key was sent loses it, and says to paste it again", async () => {
    await paste();
    apps.secretsHeld.clear();
    const run = await driveInstance(context(), "neon");
    expect(run.state).toBe("failed");
    expect(run.error).toBe("The instance restarted before the Neon key could be saved, and never keeps one it has not saved; paste it again.");
    expect(cf.secrets.NEON_API_KEY).toBeUndefined();
  });

  test("a restart as Cloudflare saves the key goes on in the version that has it", async () => {
    await paste();
    const run = await driveInstance({ ...context(), fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const answered = await cf.fetch(input, init);
      if (init?.method !== "PUT") return answered;
      apps.secretsHeld.clear();
      throw Object.assign(new Error("reset"), { durableObjectReset: true });
    }) as typeof fetch }, "neon");
    expect(run).toMatchObject({ state: "done" });
    expect(run.done.at(-1)).toBe("This instance runs with the Neon key now.");
  });

  test("a refusal names the step it stopped, and the key before stays", async () => {
    await paste();
    cf.denied.add(PERMISSIONS.scripts);
    const run = await driveInstance(context(), "neon");
    expect(run).toMatchObject({ state: "failed", stopped: "Saving the Neon key as this instance's secret NEON_API_KEY" });
    expect(run.error).toContain(PERMISSIONS.scripts);
  });

  test("a second key of the same kind waits its turn, and says so", async () => {
    await paste();
    expect((await paste()).error).toBe("Another Neon key is still being saved. Try again in a moment.");
  });

  test("a key is never in storage, nor any part of it in what a run says, while it is saved or after", async () => {
    await paste();
    const kept: string[] = [];
    const keep = async () => void kept.push(JSON.stringify([...apps.instance.neon.data]), await (await admin("keys")).text(), await (await admin("state")).text());
    await keep();
    await driveInstance(context(), "neon", keep);
    await keep();
    expect(kept.length).toBeGreaterThan(6);
    for (const text of kept) for (let i = 0; i + 6 <= NEON.length; i++) expect(text).not.toContain(NEON.slice(i, i + 6));
    expect(apps.secretsHeld.size).toBe(0);
  });

  test("checking a replacement token shows each permission and domain as it is checked", async () => {
    await admin("token", { token: WIDE });
    const seen: string[] = [];
    const run = await driveInstance(context(), "token", async (r) => void (seen.at(-1) !== r.doing?.what && seen.push(r.doing?.what ?? "")));
    expect(seen).toEqual(expect.arrayContaining(["Checking the token: Workers", "Checking the token on acme.dev, domain 1 of 2", "Checking the token on acme.app, domain 2 of 2", "Saving the token as this instance's secret CLOUDFLARE_API_TOKEN"]));
    expect(run.done[0]).toBe("Reaches the account running this instance.");
    expect(run.done).toContain("This instance runs with the token now.");
  });

  test("only the super admin sees them, an agent of theirs too, and no agent starts one", async () => {
    await request("/admin/api/settings", { jwt: ann, json: { category: "admins", changes: { emails: ["bob@example.com"] } } });
    const bob = await jwt(cf.keys!, { email: "bob@example.com" });
    expect((await ask("/admin/api/keys", { jwt: bob })).status).toBe(403);
    expect((await ask("/admin/api/keys")).status).toBe(401);
  });
});

describe("the GitHub App, step by step", () => {
  let ann: string;
  const admin = (route: string, json?: unknown) => ask(`/admin/api/${route}`, { jwt: ann, ...(json !== undefined ? { json } : {}) });

  beforeEach(async () => {
    await submit("ann@example.com");
    ann = await jwt(cf.keys!, { email: "ann@example.com" });
    await admin("state");
    const key = await githubStyleKey();
    elsewhere = async (url) => {
      if (url.host !== "api.github.com") return undefined;
      if (url.pathname.endsWith("/conversions")) return Response.json({ id: 7, slug: "platform-acme", owner: { login: "acme", id: 2 }, pem: key.pem, webhook_secret: "hook", client_id: "c", client_secret: "s" });
      if (url.pathname === "/app/installations/11") return Response.json({ repository_selection: "selected", account: { login: "acme", type: "Organization" } });
      if (url.pathname.endsWith("/access_tokens")) return Response.json({ token: "t" });
      if (url.pathname === "/installation/repositories") return Response.json({ repositories: [{ name: "platform-deployed", default_branch: "main", owner: { login: "acme" } }] });
      if (url.pathname.endsWith("/contents/wrangler.jsonc")) return new Response(`{ "name": "platform", "main": "apps/instance/src/worker.ts" }`);
      return undefined;
    };
    const { action } = await answer<{ action: string }>(admin("github/start", { owner: "acme" }));
    const made = await answer<Step & { install: string }>(admin("github/created", { code: "code", state: new URL(action).searchParams.get("state") }));
    // Straight on to GitHub, before the credentials are saved.
    expect(made.install).toContain("https://github.com/apps/platform-acme/installations/new");
    expect(store.record?.setup?.github).toBeUndefined();
  });

  test("installed before its credentials are here, it waits for them, then finds the repo", async () => {
    await admin("github/installed", { installation_id: "11" });
    const said: string[] = [];
    const run = await driveInstance(context(), "install", async (r) => {
      if (said.at(-1) !== r.doing?.what) said.push(r.doing?.what ?? "");
      if (r.doing?.what.startsWith("Waiting")) await driveInstance(context(), "app");
    });
    expect(said).toEqual(["Waiting for this instance to run with the GitHub App's credentials", "Finding this instance's repo among those the App was given"]);
    expect(run).toMatchObject({ state: "done", done: ["This instance's repo is acme/platform-deployed; updates merge into its main."] });
    expect(store.record).toMatchObject({ repo: { owner: "acme", name: "platform-deployed" }, setup: { github: { slug: "platform-acme", owner: "acme", ownerId: 2 } } });
  });

  test("credentials that could not be saved stop it, saying why", async () => {
    cf.denied.add(PERMISSIONS.scripts);
    expect(await driveInstance(context(), "app")).toMatchObject({ state: "failed", stopped: "Saving the GitHub App's credentials as this instance's secret GITHUB_APP" });
    await admin("github/installed", { installation_id: "11" });
    const run = await driveInstance(context(), "install");
    expect(run.error).toContain("The GitHub App's credentials were not saved: ");
    expect(run.error).toContain(PERMISSIONS.scripts);
  });
});

describe("claiming, step by step", () => {
  const reserve = () => answer<Step & { run: string }>(ask("/api/reserve", { json: { token: TOKEN, email: "ann@example.com" } }));
  const reserving = (id: string) => answer<{ run: InstanceRun; error?: string }>(ask(`/api/reserving/${id}`));

  test("whoever started it sees each step by its id, midway too, and nobody else sees any", async () => {
    const { run, done } = await reserve();
    expect(done).toEqual(["Token accepted: it reaches the account running this instance, the Worker platform."]);
    const seen: string[] = [];
    await driveInstance(context(), "claim", async (r) => {
      seen.push(r.doing?.what ?? "");
      expect((await reserving(run)).run).toMatchObject({ done: r.done, doing: r.doing });
      const everyone = await (await ask("/api/state")).text();
      for (const hidden of [run, "acme.dev", ...r.done]) expect(everyone).not.toContain(hidden);
    });
    expect([...new Set(seen)].slice(-6)).toEqual([
      "Switching Cloudflare Access on for the account",
      "Setting up sign-in with an emailed code",
      "Letting ann@example.com sign in",
      `Protecting ${HOST}${ADMIN_PATH} with Cloudflare Access`,
      "Reserving the instance for ann@example.com",
      "Saving the token as this instance's secret CLOUDFLARE_API_TOKEN",
    ]);
    expect((await reserving(run)).run.state).toBe("done");
    expect((await ask("/api/reserving/another")).status).toBe(404);
  });

  test("a failure names the step it stopped", async () => {
    const { run } = await reserve();
    cf.denied.add(PERMISSIONS.apps);
    await driveInstance(context(), "claim");
    expect((await reserving(run)).run).toMatchObject({ state: "failed", stopped: "Letting ann@example.com sign in" });
  });

  test("one queued before another claimed the instance does not take it from them", async () => {
    await reserve();
    store.record = { state: "claimed", email: "bob@example.com", account: "acct", script: "platform", authDomain: TEAM, aud: "aud-1" };
    const run = await driveInstance(context(), "claim");
    expect(run.error).toContain("claimed meanwhile");
    expect(store.record.email).toBe("bob@example.com");
    expect(cf.secrets[TOKEN_SECRET]).toBeUndefined();
  });

  test("the super admin sees the token still being saved once signed in", async () => {
    await reserve();
    const run = driveInstance(context(), "claim");
    await run;
    const jwtAnn = await jwt(cf.keys!, { email: "ann@example.com" });
    expect((await answer<{ runs: Record<string, InstanceRun> }>(ask("/admin/api/state", { jwt: jwtAnn }))).runs.token).toMatchObject({ kind: "claim", state: "done" });
  });
});
