// The Neon calls deploying an app makes: each app gets a Neon project of its own, prod on its
// default branch, backups and prod copy previews as branches copied from it, and empty previews as
// databases of their own on a branch holding prod's schema and none of its rows.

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

interface Operation {
  id: string;
  status: string;
}

// How often Neon is asked whether a change to a database is made, for up to two minutes.
const CHANGE_LOOK_MS = 500;
const CHANGE_LOOKS = 240;

export class Neon {
  constructor(
    private readonly key: string,
    private readonly fetcher: typeof fetch = fetch,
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

  async projects(): Promise<{ id: string; name: string; created_at: string }[]> {
    return (await this.call<{ projects: { id: string; name: string; created_at: string }[] }>("list the Neon projects", "GET", "/projects?limit=400")).projects;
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

  async databases(project: string, branch: string): Promise<{ name: string; owner_name: string }[]> {
    return (await this.call<{ databases: { name: string; owner_name: string }[] }>("list a branch's databases", "GET", `/projects/${project}/branches/${branch}/databases`)).databases;
  }

  deleteProject(id: string) {
    return this.call<unknown>("delete the app's Neon project", "DELETE", `/projects/${id}`);
  }

  async branches(project: string): Promise<Branch[]> {
    return (await this.call<{ branches: Branch[] }>("list the app's database branches", "GET", `/projects/${project}/branches`)).branches;
  }

  // A schema-only branch copies the parent's tables and none of its rows, and needs an endpoint.
  async createBranch(project: string, name: string, parent: string, endpoint: boolean, schemaOnly = false): Promise<Branch> {
    const body = { branch: { name, parent_id: parent, ...(schemaOnly ? { init_source: "schema-only" } : {}) }, ...(endpoint || schemaOnly ? { endpoints: [{ type: "read_write" }] } : {}) };
    return (await this.call<{ branch: Branch }>(`make the database branch ${name}`, "POST", `/projects/${project}/branches`, body)).branch;
  }

  deleteBranch(project: string, id: string) {
    return this.call<unknown>("delete a database branch", "DELETE", `/projects/${project}/branches/${id}`);
  }

  createDatabase(project: string, branch: string, name: string, owner: string) {
    return this.call<unknown>(`make the database ${name}`, "POST", `/projects/${project}/branches/${branch}/databases`, { database: { name, owner_name: owner } });
  }

  deleteDatabase(project: string, branch: string, name: string) {
    return this.call<unknown>(`delete the database ${name}`, "DELETE", `/projects/${project}/branches/${branch}/databases/${encodeURIComponent(name)}`);
  }

  // Changes a role's password and answers with the new one, once the old one no longer logs in.
  async resetPassword(project: string, branch: string, role: string, sleep: (ms: number) => Promise<void>): Promise<string> {
    const made = await this.call<{ role: { password: string }; operations: Operation[] }>("change the database's password", "POST", `/projects/${project}/branches/${branch}/roles/${encodeURIComponent(role)}/reset_password`);
    for (const { id } of made.operations) {
      for (let looks = 1; ; looks++) {
        // The change goes on whether or not Neon answers just now, and Hyperdrive must hear of it.
        const status = await this.call<{ operation: Operation }>("check that the database's password changed", "GET", `/projects/${project}/operations/${id}`).then(
          ({ operation }) => operation.status,
          (error: Error) => error.message,
        );
        if (status === "finished" || status === "skipped") break;
        if (["failed", "error", "cancelled"].includes(status) || looks === CHANGE_LOOKS) throw new SetupError(`Neon did not finish changing the database's password (${status}); deploy again.`);
        await sleep(CHANGE_LOOK_MS);
      }
    }
    return made.role.password;
  }

  // The direct (unpooled) address of a branch's database: Hyperdrive pools connections itself.
  // `names` picks the database and role, such as a Hyperdrive connection's; else the branch's first database and its owner.
  async connectionUri(project: string, branch: string, names?: { database: string; role: string }): Promise<string> {
    let picked = names;
    if (!picked) {
      const db = (await this.databases(project, branch))[0];
      if (!db) throw new SetupError("The app's Neon branch has no database.");
      picked = { database: db.name, role: db.owner_name };
    }
    const query = new URLSearchParams({ branch_id: branch, database_name: picked.database, role_name: picked.role, pooled: "false" });
    return (await this.call<{ uri: string }>("read the database's address", "GET", `/projects/${project}/connection_uri?${query}`)).uri;
  }
}

export class NeonFailure extends SetupError {
  constructor(
    what: string,
    readonly status: number,
    said: string,
  ) {
    super(`Neon refused to ${what} (${status}${said ? `: ${said}` : ""}).`);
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
  if (!response.ok || !result?.fields || !result.rows) throw new SetupError(`The database refused a query (${response.status}${result?.message ? `: ${result.message}` : ""}).`);
  const fields = result.fields;
  return result.rows.map((row) => Object.fromEntries(row.map((value, i) => [fields[i]!.name, value])));
}

// Cloudflare's placement hint for a Neon region, such as aws-us-east-2 to aws:us-east-2.
export function placement(region: string): string | undefined {
  const [, provider, rest] = /^(aws|azure|gcp)-(.+)$/.exec(region) ?? [];
  if (!provider || !rest) return undefined;
  return `${provider}:${provider === "azure" && rest === "gwc" ? "germanywestcentral" : rest}`;
}
