// The instance's own GitHub App: the manifest that creates it, turning GitHub's code into its
// credentials, signing in as it, and checking its webhooks.

import { SetupError } from "./cloudflare.ts";

export interface GitHubApp {
  id: number;
  slug: string;
  owner: string;
  pem: string;
  webhook_secret: string;
  client_id: string;
  client_secret: string;
}

const API = "https://api.github.com";
const HEADERS = { accept: "application/vnd.github+json", "user-agent": "celsoft-platform-instance", "x-github-api-version": "2022-11-28" };

// GitHub's form that creates an app from a manifest, under a person or an org.
export function manifestAction(owner: string, state: string): string {
  const base = owner ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new` : "https://github.com/settings/apps/new";
  return `${base}?state=${encodeURIComponent(state)}`;
}

// What the instance's app needs: making each app's repo in its owner (administration), writing
// clones and merges into it (contents), and showing deploys on commits and pull requests.
// checks: Cloudflare says how its build of the instance goes only in a check on the commit.
export const PERMISSIONS = { administration: "write", contents: "write", metadata: "read", pull_requests: "write", statuses: "write", checks: "read" } as const;

export const callbackUrl = (host: string) => `https://${host}/admin/github/authorized`;

export function manifest(host: string, script: string): string {
  const account = host.split(".")[1] ?? "";
  return JSON.stringify({
    name: `${script}-${account}`.slice(0, 34),
    url: `https://${host}`,
    hook_attributes: { url: `https://${host}/github/webhook` },
    redirect_url: `https://${host}/admin/github/created`,
    setup_url: `https://${host}/admin/github/installed`,
    setup_on_update: true,
    callback_urls: [callbackUrl(host)],
    public: false,
    default_permissions: PERMISSIONS,
    default_events: ["push", "pull_request"],
  });
}

// A refusal's status and GitHub's own words, such as that its allowance is spent.
async function why(response: Response): Promise<string> {
  const { message } = ((await response.json().catch(() => undefined)) ?? {}) as { message?: string };
  return `${response.status}${message ? `: ${message}` : ""}`;
}

// `what` names the call in an error, in words, so a refusal never shows a one-time code.
async function github<T>(fetcher: typeof fetch, what: string, method: string, path: string, auth?: string, body?: unknown): Promise<T> {
  const response = await fetcher(`${API}${path}`, {
    method,
    headers: { ...HEADERS, ...(auth ? { authorization: auth } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = (await response.json().catch(() => undefined)) as (T & { message?: string }) | undefined;
  if (!response.ok) throw new SetupError(`GitHub refused to ${what} (${response.status}${result?.message ? `: ${result.message}` : ""}).`);
  return result as T;
}

// GitHub hands back a one-time code after the app is created; it is good for an hour.
export async function convert(code: string, fetcher: typeof fetch = fetch): Promise<GitHubApp & { ownerId: number }> {
  const app = await github<Omit<GitHubApp, "owner"> & { owner: { login: string; id: number } }>(fetcher, "finish creating the app; codes last an hour, so create it again if this one is old", "POST", `/app-manifests/${encodeURIComponent(code)}/conversions`);
  return { id: app.id, slug: app.slug, owner: app.owner.login, ownerId: app.owner.id, pem: app.pem, webhook_secret: app.webhook_secret, client_id: app.client_id, client_secret: app.client_secret };
}

// GitHub's page that installs the app; aimed at its owner when GitHub said who that is.
export function appInstallUrl(app: { slug: string }, ownerId?: number): string {
  return `https://github.com/apps/${app.slug}/installations/new${ownerId ? `/permissions?suggested_target_id=${ownerId}` : ""}`;
}

export interface Installed {
  // "all" or "selected": which repos the owner gave the app.
  selection: string;
  // Where the owner changes which repos the app is on.
  settings: string;
  repos: { owner: string; name: string; defaultBranch: string; wrangler?: string }[];
}

// Where an installation's owner changes which repos the app is on.
const installationSettings = ({ login, type }: { login: string; type: string }, id: number) =>
  type === "Organization" ? `https://github.com/organizations/${encodeURIComponent(login)}/settings/installations/${id}` : `https://github.com/settings/installations/${id}`;

// One of the app's installations, the repos it was given, and each one's root wrangler.jsonc.
export async function installationRepos(app: GitHubApp, id: number, fetcher: typeof fetch = fetch, now = Date.now()): Promise<Installed> {
  const jwt = `Bearer ${await appJwt(app, now)}`;
  const found = await fetcher(`${API}/app/installations/${id}`, { headers: { ...HEADERS, authorization: jwt } });
  if (found.status === 404) throw new SetupError("That installation is not this instance's GitHub App's; install it from this page again.");
  if (!found.ok) throw new SetupError(`GitHub refused to say where the instance's app is installed (${await why(found)}).`);
  const installation = (await found.json()) as { repository_selection: string; account: { login: string; type: string } };
  const settings = installationSettings(installation.account, id);
  if (installation.repository_selection !== "selected") return { selection: installation.repository_selection, settings, repos: [] };
  const token = `token ${(await github<{ token: string }>(fetcher, "get a token for the installation", "POST", `/app/installations/${id}/access_tokens`, jwt, { permissions: { contents: "read", metadata: "read" } })).token}`;
  const repos: Installed["repos"] = [];
  for (let page = 1; ; page++) {
    const list = await github<{ repositories: { name: string; default_branch: string; owner: { login: string } }[] }>(fetcher, "list the installation's repos", "GET", `/installation/repositories?per_page=100&page=${page}`, token);
    for (const r of list.repositories) {
      const file = await fetcher(`${API}/repos/${encodeURIComponent(r.owner.login)}/${encodeURIComponent(r.name)}/contents/wrangler.jsonc?ref=${encodeURIComponent(r.default_branch)}`, { headers: { ...HEADERS, accept: "application/vnd.github.raw+json", authorization: token } });
      repos.push({ owner: r.owner.login, name: r.name, defaultBranch: r.default_branch, ...(file.ok ? { wrangler: await file.text() } : {}) });
    }
    if (list.repositories.length < 100) return { selection: "selected", settings, repos };
  }
}

// The app's installation on an account, when it is there.
async function installationOn(app: GitHubApp, owner: string, fetcher: typeof fetch, now: number) {
  const found = await fetcher(`${API}/users/${encodeURIComponent(owner)}/installation`, { headers: { ...HEADERS, authorization: `Bearer ${await appJwt(app, now)}` } });
  if (found.status === 404) return undefined;
  if (!found.ok) throw new SetupError(`GitHub refused to say whether the instance's app is installed on ${owner} (${await why(found)}).`);
  return (await found.json()) as { id: number; repository_selection: "all" | "selected"; account: { login: string; type: string }; permissions?: Record<string, string> };
}

// Whether the app is installed on an account, so a repo it makes as the admin lands on that installation.
export async function installedOn(app: GitHubApp, owner: string, fetcher: typeof fetch = fetch, now = Date.now()): Promise<boolean> {
  return (await installationOn(app, owner, fetcher, now)) !== undefined;
}

const permissionsPage = (app: GitHubApp, org: boolean) => (org ? `https://github.com/organizations/${encodeURIComponent(app.owner)}/settings/apps/${app.slug}/permissions` : `https://github.com/settings/apps/${app.slug}/permissions`);

// What the owner is still to give the app, and where: GitHub lets only them, on its own pages, first add it to
// the app and then, with `accept`, accept it where the app is installed.
export interface Lacking {
  // In the words of GitHub's page, such as "Checks to Read-only".
  permissions: string[];
  accept?: true;
  url: string;
}

const LEVEL: Record<string, number> = { read: 1, write: 2, admin: 3 };

const lackedBy = (has: Record<string, string> = {}) => Object.entries(PERMISSIONS).filter(([key, level]) => (LEVEL[has[key] ?? ""] ?? 0) < LEVEL[level]!);

// GitHub's page calls statuses Commit statuses.
const inWords = ([key, level]: [string, string]) => `${key === "statuses" ? "Commit statuses" : key[0]!.toUpperCase() + key.slice(1).replace(/_/g, " ")} to ${level === "write" ? "Read and write" : "Read-only"}`;

// How the app's installation on its owner differs from what the instance needs, each as where the owner changes
// it: `widened` while it covers all the owner's repos, `workflows` while an older app has that permission, and
// `lacking` while it misses one.
export async function differencesOf(app: GitHubApp, fetcher: typeof fetch = fetch, now = Date.now()): Promise<{ widened?: string; workflows?: string; lacking?: Lacking }> {
  const found = await installationOn(app, app.owner, fetcher, now);
  if (!found) return {};
  const org = found.account.type === "Organization";
  const missing = lackedBy(found.permissions);
  let lacking: Lacking | undefined;
  if (missing.length) {
    const own = await github<{ permissions: Record<string, string> }>(fetcher, "read the instance's app", "GET", "/app", `Bearer ${await appJwt(app, now)}`);
    const toAdd = lackedBy(own.permissions);
    lacking = toAdd.length ? { permissions: toAdd.map(inWords), url: permissionsPage(app, org) } : { permissions: missing.map(inWords), accept: true, url: installationSettings(found.account, found.id) };
  }
  return {
    ...(lacking ? { lacking } : {}),
    ...(found.repository_selection === "all" ? { widened: installationSettings(found.account, found.id) } : {}),
    ...(found.permissions?.workflows ? { workflows: permissionsPage(app, org) } : {}),
  };
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const text = (s: string) => b64url(new TextEncoder().encode(s));

export async function appJwt(app: GitHubApp, now = Date.now()): Promise<string> {
  const seconds = Math.floor(now / 1000);
  const unsigned = `${text(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${text(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: String(app.id) }))}`;
  const key = await crypto.subtle.importKey("pkcs8", pkcs8(app.pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  return `${unsigned}.${b64url(signature)}`;
}

function derLength(n: number): number[] {
  if (n < 128) return [n];
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

// GitHub gives a PKCS#1 key ("BEGIN RSA PRIVATE KEY"); Web Crypto imports only PKCS#8, which wraps it.
export function pkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  if (pem.includes("BEGIN PRIVATE KEY")) return der;
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octets = [0x04, ...derLength(der.length), ...der];
  const body = [0x02, 0x01, 0x00, ...algorithm, ...octets];
  return new Uint8Array([0x30, ...derLength(body.length), ...body]);
}

export async function webhookSigned(app: GitHubApp, body: string, signature: string | null): Promise<boolean> {
  if (!signature?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(app.webhook_secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const hex = signature.slice(7);
  if (!/^[0-9a-f]{64}$/.test(hex)) return false;
  const bytes = new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  return crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(body));
}

// An app's repo: what it is, and reading it at a commit. Through the instance's GitHub App when
// it is installed there, which reaches private repos and hears pushes; otherwise only a public
// repo can be read.

export interface Repo {
  id: number;
  owner: string;
  ownerId: number;
  name: string;
  private: boolean;
  defaultBranch: string;
}

// owner/name, or any github.com link to the repo.
export function parseRepo(input: string): { owner: string; name: string } | undefined {
  const text = input.trim().replace(/^git@github\.com:/, "https://github.com/");
  const match = /^(?:https?:\/\/(?:www\.)?github\.com\/)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:\/.*)?$/.exec(text);
  return match ? { owner: match[1]!, name: match[2]! } : undefined;
}

export function installUrl(app: { slug: string }, repo: Repo): string {
  return `https://github.com/apps/${app.slug}/installations/new/permissions?suggested_target_id=${repo.ownerId}&repository_ids[]=${repo.id}`;
}

interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion?: string | null;
  details_url?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  app?: { slug: string } | null;
  output?: { title?: string | null; summary?: string | null; text?: string | null; annotations_count?: number };
}

export interface CloudflareBuild {
  // GitHub's words: queued, in_progress or completed, then success, failure, cancelled and so on.
  status: string;
  conclusion?: string;
  // The build's own page, on Cloudflare.
  url?: string;
  startedAt?: string;
  completedAt?: string;
  // Whatever Cloudflare wrote on the check about how the build went, word for word.
  said: string[];
}

export interface Brought {
  // GitHub's page of every change in them.
  compare: string;
  total: number;
  commits: { commit: string; title: string; by: string; at: string; url: string }[];
}

export class GitHubRepo {
  private auth?: Promise<string | undefined>;
  private read?: Promise<string | undefined>;

  constructor(
    readonly owner: string,
    readonly name: string,
    private readonly app: GitHubApp | undefined,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now = () => Date.now(),
  ) {}

  private get path() {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.name)}`;
  }

  // An installation token that reads this one repo, when the app is installed on it.
  token(): Promise<string | undefined> {
    this.auth ??= this.mint({ contents: "read", metadata: "read", statuses: "write", pull_requests: "write" });
    return this.auth;
  }

  // A token that writes only this repo's contents, for merging into it; never handed to an app's build.
  // Older apps may touch workflows too, which only removing the ones an upstream left there needs.
  async writeToken(): Promise<{ token: string; workflows: boolean }> {
    const workflows = (await this.installation())?.permissions?.workflows === "write";
    const token = await this.mint({ contents: "write", metadata: "read", ...(workflows ? { workflows: "write" } : {}) });
    if (!token) throw new SetupError(`The instance's GitHub App is not on ${this.owner}/${this.name}, so it cannot write to it.`);
    return { token, workflows };
  }

  // The app's installation on this repo, when it is there.
  private async installation(): Promise<{ id: number; permissions?: Record<string, string> } | undefined> {
    if (!this.app) return undefined;
    const jwt = `Bearer ${await appJwt(this.app, this.now())}`;
    const found = await (0, this.fetcher)(`${API}${this.path}/installation`, { headers: { ...HEADERS, authorization: jwt } });
    if (found.status === 404) return undefined;
    if (!found.ok) throw new SetupError(`GitHub refused to say whether the instance's app is installed on ${this.owner}/${this.name} (${await why(found)}).`);
    return (await found.json()) as { id: number; permissions?: Record<string, string> };
  }

  private async mint(permissions: Record<string, string>): Promise<string | undefined> {
    const found = await this.installation();
    if (!found) return undefined;
    const jwt = `Bearer ${await appJwt(this.app!, this.now())}`;
    const made = await github<{ token: string }>(this.fetcher, `get a token for ${this.owner}/${this.name}`, "POST", `/app/installations/${found.id}/access_tokens`, jwt, { repositories: [this.name], permissions });
    return made.token;
  }

  async installed(): Promise<boolean> {
    return (await this.token()) !== undefined;
  }

  // A public repo the app is not on is read as the app's own installation, not anonymously: GitHub
  // allows anonymous reads only 60 an hour, shared by every Worker on the same address.
  private reader(): Promise<string | undefined> {
    this.read ??= this.token().then(async (token) => {
      if (token || !this.app) return token;
      const jwt = `Bearer ${await appJwt(this.app, this.now())}`;
      const found = await (0, this.fetcher)(`${API}/users/${encodeURIComponent(this.app.owner)}/installation`, { headers: { ...HEADERS, authorization: jwt } });
      if (!found.ok) throw new SetupError(`The instance's GitHub App is not installed on ${this.app.owner} (GitHub answered ${found.status}), so it cannot read ${this.owner}/${this.name}. Install it from the GitHub page of Settings.`);
      const { id } = (await found.json()) as { id: number };
      return (await github<{ token: string }>(this.fetcher, `get a token for reading ${this.owner}/${this.name}`, "POST", `/app/installations/${id}/access_tokens`, jwt, { permissions: { metadata: "read" } })).token;
    });
    return this.read;
  }

  private async get(path: string, accept = HEADERS.accept): Promise<Response> {
    const token = await this.reader();
    return (0, this.fetcher)(`${API}${this.path}${path}`, { headers: { ...HEADERS, accept, ...(token ? { authorization: `token ${token}` } : {}) } });
  }

  async repo(): Promise<Repo> {
    const response = await this.get("");
    if (response.status === 404) {
      throw new SetupError(`${this.owner}/${this.name} was not found. If it is private, install the instance's GitHub App on it first.`);
    }
    if (!response.ok) throw new SetupError(`GitHub refused to read ${this.owner}/${this.name} (${await why(response)}).`);
    const r = (await response.json()) as { id: number; name: string; private: boolean; default_branch: string; owner: { login: string; id: number } };
    return { id: r.id, owner: r.owner.login, ownerId: r.owner.id, name: r.name, private: r.private, defaultBranch: r.default_branch };
  }

  // A file's text at a ref, or undefined when it is not there.
  async file(path: string, ref: string): Promise<string | undefined> {
    const response = await this.get(`/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`, "application/vnd.github.raw+json");
    if (response.status === 404) return undefined;
    if (!response.ok) throw new SetupError(`GitHub refused to read ${path} from ${this.owner}/${this.name} (${await why(response)}).`);
    return response.text();
  }

  // The repo's GitHub workflows at a ref, each by its path and content.
  async workflows(ref: string): Promise<string[]> {
    const response = await this.get(`/contents/.github/workflows?ref=${encodeURIComponent(ref)}`);
    if (response.status === 404) return [];
    if (!response.ok) throw new SetupError(`GitHub refused to list the workflows of ${this.owner}/${this.name} (${await why(response)}).`);
    return ((await response.json()) as { path: string; sha: string }[]).map((f) => `${f.path} ${f.sha}`);
  }

  async commit(ref: string): Promise<string> {
    const response = await this.get(`/commits/${encodeURIComponent(ref)}`, "application/vnd.github.sha");
    if (!response.ok) throw new SetupError(`GitHub has no commit ${ref} in ${this.owner}/${this.name} (${await why(response)}).`);
    return (await response.text()).trim();
  }

  // The commit a release's tag is on, or undefined when there is no such release.
  async release(tag: string): Promise<string | undefined> {
    const response = await this.get(`/releases/tags/${encodeURIComponent(tag)}`);
    if (response.status === 404) return undefined;
    if (!response.ok) throw new SetupError(`GitHub refused to read ${this.owner}/${this.name}'s release ${tag} (${await why(response)}).`);
    return this.commit(`tags/${tag}`);
  }

  async latestRelease(): Promise<string | undefined> {
    const response = await this.get("/releases/latest");
    if (response.status === 404) return undefined;
    if (!response.ok) throw new SetupError(`GitHub refused to read ${this.owner}/${this.name}'s releases (${await why(response)}).`);
    return ((await response.json()) as { tag_name: string }).tag_name;
  }

  // What came after one commit up to another, newest first: GitHub lists at most 250, and counts them all.
  async since(from: string, to: string): Promise<Brought> {
    const response = await this.get(`/compare/${from}...${to}`);
    if (!response.ok) throw new SetupError(`GitHub refused to compare commits of ${this.owner}/${this.name} (${await why(response)}).`);
    const { total_commits, commits } = (await response.json()) as { total_commits: number; commits: { sha: string; html_url: string; commit: { message: string; author?: { name?: string; date?: string } | null } }[] };
    return {
      compare: `https://github.com/${this.owner}/${this.name}/compare/${from}...${to}`,
      total: total_commits,
      commits: commits.reverse().map((c) => ({ commit: c.sha, title: c.commit.message.split("\n")[0]!, by: c.commit.author?.name ?? "", at: c.commit.author?.date ?? "", url: c.html_url })),
    };
  }

  // The newest commit on the default branch when this other repo was made, as a copy of it.
  async newestWhenMade(copy: GitHubRepo): Promise<string | undefined> {
    const made = await copy.get("");
    if (!made.ok) throw new SetupError(`GitHub refused to read ${copy.owner}/${copy.name} (${await why(made)}).`);
    const { created_at } = (await made.json()) as { created_at: string };
    const response = await this.get(`/commits?${new URLSearchParams({ until: created_at, per_page: "1" })}`);
    if (!response.ok) throw new SetupError(`GitHub refused to list the commits of ${this.owner}/${this.name} (${await why(response)}).`);
    return ((await response.json()) as { sha: string }[])[0]?.sha;
  }

  // Whether a commit's history holds another commit, itself included.
  async contains(commit: string, held: string): Promise<boolean> {
    if (commit === held) return true;
    const response = await this.get(`/compare/${held}...${commit}`);
    if (response.status === 404) return false;
    if (!response.ok) throw new SetupError(`GitHub refused to compare commits of ${this.owner}/${this.name} (${await why(response)}).`);
    const { status } = (await response.json()) as { status: string };
    return status === "ahead" || status === "identical";
  }

  // Cloudflare's build of a commit, as the check it puts there says, or "unseen" when the app may not
  // read checks: GitHub shows a private repo's only to an app with checks: read.
  async build(commit: string, worker: string): Promise<CloudflareBuild | "unseen" | undefined> {
    const allowed = Boolean((await this.installation())?.permissions?.checks);
    const token = allowed ? await this.mint({ checks: "read", metadata: "read" }) : await this.reader();
    const read = (path: string) => (0, this.fetcher)(`${API}${this.path}${path}`, { headers: { ...HEADERS, ...(token ? { authorization: `token ${token}` } : {}) } });
    const response = await read(`/commits/${commit}/check-runs?${new URLSearchParams({ check_name: `Workers Builds: ${worker}` })}`);
    if (!allowed && (response.status === 403 || response.status === 404)) return "unseen";
    if (!response.ok) throw new Error(`GitHub refused the checks of ${this.owner}/${this.name} (${response.status})`);
    const found = ((await response.json()) as { check_runs: CheckRun[] }).check_runs.filter((c) => c.app?.slug === "cloudflare-workers-and-pages").sort((a, b) => b.id - a.id)[0];
    if (!found) return undefined;
    const annotations = found.output?.annotations_count ? await read(`/check-runs/${found.id}/annotations`) : undefined;
    const noted = annotations?.ok ? ((await annotations.json()) as { path?: string; start_line?: number; message?: string }[]).map((a) => `${a.path ? `${a.path}${a.start_line ? `:${a.start_line}` : ""}: ` : ""}${a.message ?? ""}`) : [];
    const said = [found.output?.title === found.name ? "" : found.output?.title, found.output?.summary, found.output?.text, ...noted].flatMap((part) => (part ?? "").split("\n"));
    return {
      status: found.status,
      ...(found.conclusion ? { conclusion: found.conclusion } : {}),
      ...(found.details_url ? { url: found.details_url } : {}),
      ...(found.started_at ? { startedAt: found.started_at } : {}),
      ...(found.completed_at ? { completedAt: found.completed_at } : {}),
      // Its ids and links say nothing about how it went.
      said: said.filter((line) => line.trim() && !/^\W*(Build ID|Script|Version ID)\b/i.test(line)),
    };
  }

  // A new commit of the same files on a branch, so whatever builds each push builds again; nothing
  // when the branch has moved on from the commit asked for.
  async recommit(branch: string, from: string, message: string, author: { name: string; email: string }): Promise<string | undefined> {
    const auth = `token ${(await this.writeToken()).token}`;
    const what = `build ${this.owner}/${this.name} again`;
    const ref = `/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
    const { tree } = await github<{ tree: { sha: string } }>(this.fetcher, what, "GET", `${this.path}/git/commits/${from}`, auth);
    const { sha } = await github<{ sha: string }>(this.fetcher, what, "POST", `${this.path}/git/commits`, auth, { message, tree: tree.sha, parents: [from], author });
    const moved = await (0, this.fetcher)(`${API}${this.path}${ref}`, { method: "PATCH", headers: { ...HEADERS, authorization: auth, "content-type": "application/json" }, body: JSON.stringify({ sha }) });
    if (moved.status === 422) return undefined;
    if (!moved.ok) throw new SetupError(`GitHub refused to ${what} (${await why(moved)}).`);
    return sha;
  }

  // The source at a commit, as GitHub's gzipped tarball.
  async tarball(commit: string): Promise<ReadableStream> {
    const response = await this.get(`/tarball/${commit}`);
    if (!response.ok || !response.body) throw new SetupError(`GitHub refused the source of ${this.owner}/${this.name} at ${commit.slice(0, 7)} (${await why(response)}).`);
    return response.body;
  }

  // Shows the app's deploy on the commit in GitHub; only possible where the GitHub App is installed.
  // Each app has its own context: apps of one Source deploy the same commit, and GitHub shows only a context's last status.
  async status(app: string, commit: string, state: "pending" | "success" | "failure" | "error", description: string, url: string): Promise<void> {
    const token = await this.token();
    if (!token) return;
    await (0, this.fetcher)(`${API}${this.path}/statuses/${commit}`, {
      method: "POST",
      headers: { ...HEADERS, authorization: `token ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ state, description: description.slice(0, 140), target_url: url, context: `platform/${app}` }),
    });
  }
}

// The permissions the app or its installation on its owner lacks; an installation lags behind its
// app until the owner accepts the new permissions on GitHub.
export interface AppCheck {
  // What the app's settings lack, and what its installation on the owner has not accepted yet.
  app: string[];
  installation: string[];
  installed: boolean;
  // Where the owner changes the app's permissions and callback URL, and accepts them.
  settings: string;
  installationUrl?: string;
  // Whether the owner put the app on all its repos or only selected ones.
  selection?: "all" | "selected";
}

export async function checkApp(app: GitHubApp, fetcher: typeof fetch = fetch, now = Date.now()): Promise<AppCheck> {
  const jwt = `Bearer ${await appJwt(app, now)}`;
  const lacks = (has?: Record<string, string>) => lackedBy(has).map(([key, level]) => `${key.replace(/_/g, " ")}: ${level === "write" ? "read and write" : "read"}`);
  // Signed as the app: GitHub's anonymous reads are shared by every Worker on Cloudflare's addresses, and run out.
  const own = await github<{ permissions: Record<string, string>; owner: { type: string } }>(fetcher, "read the instance's app", "GET", "/app", jwt);
  const org = own.owner.type === "Organization";
  const settings = permissionsPage(app, org);
  const found = await fetcher(`${API}/users/${encodeURIComponent(app.owner)}/installation`, { headers: { ...HEADERS, authorization: jwt } });
  if (found.status === 404) return { app: lacks(own.permissions), installation: [], installed: false, settings };
  if (!found.ok) throw new SetupError(`GitHub refused to say where the instance's app is installed (${await why(found)}).`);
  const installation = (await found.json()) as { id: number; permissions: Record<string, string>; repository_selection: "all" | "selected" };
  const installationUrl = org ? `https://github.com/organizations/${encodeURIComponent(app.owner)}/settings/installations/${installation.id}` : `https://github.com/settings/installations/${installation.id}`;
  return { app: lacks(own.permissions), installation: lacks(installation.permissions), installed: true, settings, installationUrl, selection: installation.repository_selection };
}

// GitHub's page where the admin lets the instance act as them, once, to make a repo in its owner.
export function authorizeUrl(app: GitHubApp, host: string, state: string): string {
  return `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(app.client_id)}&redirect_uri=${encodeURIComponent(callbackUrl(host))}&state=${encodeURIComponent(state)}`;
}

// The admin's own token, good for this one request and never kept.
export async function userToken(app: GitHubApp, code: string, fetcher: typeof fetch = fetch): Promise<string> {
  const response = await fetcher("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": HEADERS["user-agent"] },
    body: JSON.stringify({ client_id: app.client_id, client_secret: app.client_secret, code }),
  });
  const result = (await response.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
  if (!result.access_token) throw new SetupError(`GitHub did not let the instance act as you: ${result.error_description ?? response.status}. Start again; GitHub's codes last ten minutes.`);
  return result.access_token;
}

// Makes the app's repo in the instance's owner, as the admin, private, and puts the instance's app on it.
export async function createRepo(app: GitHubApp, token: string, name: string, description: string, fetcher: typeof fetch = fetch): Promise<Repo> {
  const user = `token ${token}`;
  const me = await github<{ login: string }>(fetcher, "say who you are", "GET", "/user", user);
  const path = me.login.toLowerCase() === app.owner.toLowerCase() ? "/user/repos" : `/orgs/${encodeURIComponent(app.owner)}/repos`;
  // The checks before the admin went to GitHub see only repos the app is on; a private repo of the
  // same name that it is not on shows up only here, when GitHub refuses the name.
  const created = await fetcher(`${API}${path}`, { method: "POST", headers: { ...HEADERS, authorization: user, "content-type": "application/json" }, body: JSON.stringify({ name, description, private: true, has_wiki: false }) });
  const result = (await created.json().catch(() => undefined)) as { message?: string; errors?: { message?: string }[] } | undefined;
  if (created.status === 422 && result?.errors?.some((e) => /already exists/i.test(e.message ?? ""))) {
    throw new SetupError(`${app.owner}/${name} already exists on GitHub, where the instance's app cannot see it, so nothing was made; add the app again with another name.`);
  }
  if (!created.ok) throw new SetupError(`GitHub refused to make the repo ${app.owner}/${name} as ${me.login} (${created.status}${result?.message ? `: ${result.message}` : ""}).`);
  const made = result as unknown as { id: number; name: string; private: boolean; owner: { login: string; id: number } };
  return { id: made.id, owner: made.owner.login, ownerId: made.owner.id, name: made.name, private: made.private, defaultBranch: "main" };
}
