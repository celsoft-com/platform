// The Neon calls deploying an app makes: each app gets a Neon project of its own, prod on its
// default branch, previews and backups as branches copied from it.

import { SetupError } from "./cloudflare.ts";

export const POSTGRES = 18;
export const DEFAULT_REGION = "aws-us-east-2";

export interface Branch {
  id: string;
  name: string;
  default: boolean;
  created_at?: string;
}

export interface Project {
  id: string;
  region_id: string;
  pg_version: number;
}

export interface Role {
  name: string;
  password?: string;
}

interface Operation {
  id: string;
  status: string;
}

export class Neon {
  constructor(
    private readonly key: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
  ) {}

  private async call<T>(what: string, method: string, path: string, body?: unknown): Promise<T> {
    const fetcher = this.fetcher;
    const response = await fetcher(`https://console.neon.tech/api/v2${path}`, {
      method,
      headers: { authorization: `Bearer ${this.key}`, accept: "application/json", "user-agent": "celsoft-platform-instance", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = (await response.json().catch(() => undefined)) as (T & { message?: string }) | undefined;
    if (response.status === 401) throw new SetupError("Neon no longer accepts the instance's key; replace it in Settings, Database.");
    if (!response.ok) throw new NeonFailure(what, response.status, result?.message ?? "");
    return result as T;
  }

  // An organization key makes projects in its organization; a personal key in one of the
  // person's, so it names the only one it has.
  async createProject(name: string, region = DEFAULT_REGION): Promise<Project> {
    const project = { name, pg_version: POSTGRES, region_id: region };
    try {
      return (await this.call<{ project: Project }>(`make the Neon project ${name}`, "POST", "/projects", { project })).project;
    } catch (error) {
      if (!(error instanceof NeonFailure) || !/org_id/i.test(error.message)) throw error;
      const { organizations } = await this.call<{ organizations: { id: string }[] }>("list your Neon organizations", "GET", "/users/me/organizations");
      if (organizations.length !== 1) throw new SetupError("The Neon key reaches more than one organization; use an organization API key instead, from the organization's Settings, API keys.");
      return (await this.call<{ project: Project }>(`make the Neon project ${name}`, "POST", "/projects", { project: { ...project, org_id: organizations[0]!.id } })).project;
    }
  }

  async project(id: string): Promise<Project | undefined> {
    try {
      return (await this.call<{ project: Project }>("read the app's Neon project", "GET", `/projects/${id}`)).project;
    } catch (error) {
      if (error instanceof NeonFailure && error.status === 404) return undefined;
      throw error;
    }
  }

  async projects(): Promise<{ id: string; name: string }[]> {
    return (await this.call<{ projects: { id: string; name: string }[] }>("list the Neon projects", "GET", "/projects?limit=400")).projects;
  }

  async endpoints(project: string): Promise<{ id: string; host: string; branch_id: string }[]> {
    return (await this.call<{ endpoints: { id: string; host: string; branch_id: string }[] }>("list a Neon project's endpoints", "GET", `/projects/${project}/endpoints`)).endpoints;
  }

  // The project and branch a database host, such as a Hyperdrive connection's, belongs to, among those the key reaches.
  async byHost(host: string): Promise<{ project: { id: string; name: string }; branch: string } | undefined> {
    const endpoint = host.split(".")[0]!.replace(/-pooler$/, "");
    for (const project of await this.projects()) {
      const found = (await this.endpoints(project.id)).find((e) => e.id === endpoint);
      if (found) return { project, branch: found.branch_id };
    }
    return undefined;
  }

  deleteProject(id: string) {
    return this.call<unknown>("delete the app's Neon project", "DELETE", `/projects/${id}`);
  }

  async branches(project: string): Promise<Branch[]> {
    return (await this.call<{ branches: Branch[] }>("list the app's database branches", "GET", `/projects/${project}/branches`)).branches;
  }

  async createBranch(project: string, name: string, parent: string, endpoint: boolean): Promise<Branch> {
    const body = { branch: { name, parent_id: parent }, ...(endpoint ? { endpoints: [{ type: "read_write" }] } : {}) };
    return (await this.call<{ branch: Branch }>(`make the database branch ${name}`, "POST", `/projects/${project}/branches`, body)).branch;
  }

  deleteBranch(project: string, id: string) {
    return this.call<unknown>("delete a database branch", "DELETE", `/projects/${project}/branches/${id}`);
  }

  async roles(project: string, branch: string): Promise<Role[]> {
    return (await this.call<{ roles: Role[] }>("list the database's roles", "GET", `/projects/${project}/branches/${branch}/roles`)).roles;
  }

  // A role Neon makes with a password of its own, ready to log in once this returns.
  async createRole(project: string, branch: string, name: string): Promise<Role> {
    const made = await this.call<{ role: Role; operations: Operation[] }>(`make the database role ${name}`, "POST", `/projects/${project}/branches/${branch}/roles`, { role: { name } });
    await this.settled(project, made.operations);
    return made.role;
  }

  async deleteRole(project: string, branch: string, name: string): Promise<void> {
    const done = await this.call<{ operations: Operation[] }>(`delete the database role ${name}`, "DELETE", `/projects/${project}/branches/${branch}/roles/${encodeURIComponent(name)}`);
    await this.settled(project, done.operations);
  }

  // A new password for a role, in force once this returns: the old one no longer logs in.
  async resetPassword(project: string, branch: string, name: string): Promise<void> {
    const done = await this.call<{ operations: Operation[] }>(`change the database role ${name}'s password`, "POST", `/projects/${project}/branches/${branch}/roles/${encodeURIComponent(name)}/reset_password`);
    await this.settled(project, done.operations);
  }

  // Waits, up to two minutes, for Neon to apply a change to the database.
  private async settled(project: string, operations: Operation[] = []): Promise<void> {
    for (const { id } of operations) {
      for (let waited = 0; ; waited += 1000) {
        const { operation } = await this.call<{ operation: Operation }>("check a database change", "GET", `/projects/${project}/operations/${id}`);
        if (operation.status === "finished" || operation.status === "skipped") break;
        if (["failed", "error", "cancelled"].includes(operation.status)) throw new SetupError(`Neon could not apply a change to the database (${operation.status}).`);
        if (waited >= 120_000) throw new SetupError("Neon took more than two minutes to apply a change to the database; deploy again.");
        await this.sleep(1000);
      }
    }
  }

  // The direct (unpooled) address of a branch's database: Hyperdrive pools connections itself.
  // `names` picks the database and role, such as a Hyperdrive connection's; else the branch's first database and its owner.
  async connectionUri(project: string, branch: string, names?: { database: string; role: string }): Promise<string> {
    let picked = names;
    if (!picked) {
      const { databases } = await this.call<{ databases: { name: string; owner_name: string }[] }>("read the database's name", "GET", `/projects/${project}/branches/${branch}/databases`);
      const db = databases[0];
      if (!db) throw new SetupError("The app's Neon branch has no database.");
      picked = { database: db.name, role: db.owner_name };
    }
    const query = new URLSearchParams({ branch_id: branch, database_name: picked.database, role_name: picked.role, pooled: "false" });
    return (await this.call<{ uri: string }>("read the database's address", "GET", `/projects/${project}/connection_uri?${query}`)).uri;
  }
}

type Row = Record<string, string | null>;

// One statement over Neon's SQL over HTTP, the way Neon's serverless driver sends it, answered as text.
export async function query(fetcher: typeof fetch, uri: string, sql: string, params: (string | null)[] = []): Promise<Row[]> {
  const host = new URL(uri).hostname.replace(/^[^.]+\./, "api.");
  const response = await fetcher(`https://${host}/sql`, {
    method: "POST",
    headers: { "content-type": "application/json", "Neon-Connection-String": uri, "Neon-Raw-Text-Output": "true", "Neon-Array-Mode": "true" },
    body: JSON.stringify({ query: sql, params }),
  });
  const result = (await response.json().catch(() => undefined)) as { fields?: { name: string }[]; rows?: (string | null)[][]; message?: string } | undefined;
  if (!response.ok || !result?.fields || !result.rows) throw new QueryRefused(response.status, result?.message ?? "");
  const fields = result.fields;
  return result.rows.map((row) => Object.fromEntries(row.map((value, i) => [fields[i]!.name, value])));
}

export class QueryRefused extends SetupError {
  constructor(
    readonly status: number,
    said: string,
  ) {
    super(`The database refused a query (${status}${said ? `: ${said}` : ""}).`);
  }
}

// A name as SQL quotes it.
export const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

export class NeonFailure extends SetupError {
  constructor(
    what: string,
    readonly status: number,
    said: string,
  ) {
    super(`Neon refused to ${what} (${status}${said ? `: ${said}` : ""}).`);
  }
}

// Cloudflare's placement hint for a Neon region, such as aws-us-east-2 to aws:us-east-2.
export function placement(region: string): string | undefined {
  const [, provider, rest] = /^(aws|azure|gcp)-(.+)$/.exec(region) ?? [];
  if (!provider || !rest) return undefined;
  return `${provider}:${provider === "azure" && rest === "gwc" ? "germanywestcentral" : rest}`;
}
