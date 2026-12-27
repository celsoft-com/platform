import { sql } from "drizzle-orm";
import { LEVELS, type Level } from "./access.js";
import { refusal } from "./endpoint-error.js";
import { notFound, rows, UUID, type Db } from "./shared.js";

// AI clients a person connected over MCP: who a client says it is and where its codes go, the
// level the person capped it at, and revoking it. See docs/design.md, MCP.

export const CONNECTED_APPS_PATH = "/connected-apps";
export const CONNECTED_APPS_API = "/api/platform/connected-apps";

// Redirect hosts a client may name and still be shown as verified: Claude's own, and this machine.
const VERIFIED_HOSTS = ["claude.ai", "claude.com"];
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

export interface ConsentClient {
  name: string | null;
  // Where its codes and tokens go: each redirect URI's host, or its scheme for an app's own.
  hosts: string[];
  verified: boolean;
}

function redirectHost(uri: string): { host: string; verified: boolean } {
  try {
    const url = new URL(uri);
    if (url.protocol !== "https:" && url.protocol !== "http:") return { host: `${url.protocol}//`, verified: false };
    const verified = LOOPBACK.includes(url.hostname) || (url.protocol === "https:" && VERIFIED_HOSTS.includes(url.hostname));
    return { host: url.host, verified };
  } catch {
    return { host: uri, verified: false };
  }
}

export function describeClient(name: string | null, redirectUris: readonly string[]): ConsentClient {
  const seen = redirectUris.map(redirectHost);
  return { name, hosts: [...new Set(seen.map((h) => h.host))], verified: seen.length > 0 && seen.every((h) => h.verified) };
}

export async function consentClient(db: Db, clientId: string): Promise<ConsentClient | null> {
  const [row] = await rows<{ name: string | null; redirect_uris: string[] }>(db, sql`select name, redirect_uris from oauth_client where client_id = ${clientId}`);
  return row ? describeClient(row.name, row.redirect_uris) : null;
}

// Kept before the consent itself, so no consent made here is ever without its level.
export async function saveCap(db: Db, clientId: string, userId: string, cap: Level): Promise<void> {
  await db.execute(sql`
    insert into mcp_cap (client_id, user_id, cap) select client_id, ${userId}::uuid, ${cap} from oauth_client where client_id = ${clientId}
    on conflict (client_id, user_id) do update set cap = excluded.cap, updated_at = now()`);
}

// Whether the person still consents to the client, and the level they capped it at; a consent from
// before levels existed has none.
export async function mcpGrant(db: Db, clientId: string, userId: string): Promise<{ cap: Level | undefined } | null> {
  const [row] = await rows<{ cap: string | null }>(db, sql`
    select k.cap from oauth_consent c left join mcp_cap k on k.client_id = c.client_id and k.user_id = c.user_id
    where c.client_id = ${clientId} and c.user_id = ${userId}::uuid limit 1`);
  if (!row) return null;
  return { cap: LEVELS.includes(row.cap as Level) ? (row.cap as Level) : undefined };
}

// Ends one client's access for a person, or every client's: the consent, its level, and every token.
export async function endConnections(db: Pick<Db, "execute">, userId: string, clientId?: string): Promise<void> {
  const which = clientId === undefined ? sql`user_id = ${userId}::uuid` : sql`user_id = ${userId}::uuid and client_id = ${clientId}`;
  for (const table of ["oauth_consent", "mcp_cap", "oauth_access_token", "oauth_refresh_token"]) await db.execute(sql`delete from ${sql.identifier(table)} where ${which}`);
}

export interface ConnectedApp extends ConsentClient {
  id: string;
  cap: Level;
  connectedAt: Date;
}

export interface Connections {
  list(): Promise<ConnectedApp[]>;
  // Ends the client's access at once: the consent, its level, and every token it holds for the person.
  revoke(id: string): Promise<void>;
}

export function createConnections(db: Db, userId: string): Connections {
  return {
    async list() {
      const found = await rows<{ id: string; name: string | null; redirect_uris: string[]; cap: string | null; created_at: Date }>(db, sql`
        select c.id, o.name, o.redirect_uris, k.cap, c.created_at from oauth_consent c
        join oauth_client o on o.client_id = c.client_id
        left join mcp_cap k on k.client_id = c.client_id and k.user_id = c.user_id
        where c.user_id = ${userId}::uuid order by c.created_at desc`);
      return found.map((r) => ({ id: r.id, ...describeClient(r.name, r.redirect_uris), cap: (r.cap as Level | null) ?? "manage", connectedAt: new Date(r.created_at) }));
    },
    async revoke(id) {
      if (!UUID.test(id)) throw notFound();
      await db.transaction(async (tx) => {
        const [consent] = await rows<{ client_id: string }>(tx, sql`delete from oauth_consent where id = ${id}::uuid and user_id = ${userId}::uuid returning client_id`);
        if (!consent) throw notFound();
        await endConnections(tx, userId, consent.client_id);
      });
    },
  };
}

// The browser's side: GET lists, DELETE /<id> revokes.
export async function serveConnections(request: Request, path: string, connections: Connections): Promise<Response> {
  try {
    if (path === CONNECTED_APPS_API && request.method === "GET") return Response.json(await connections.list());
    const id = path.startsWith(`${CONNECTED_APPS_API}/`) ? path.slice(CONNECTED_APPS_API.length + 1) : undefined;
    if (id && request.method === "DELETE") {
      await connections.revoke(id);
      return Response.json({});
    }
    return Response.json({ error: "not found" }, { status: 404 });
  } catch (thrown) {
    const refused = await refusal(thrown);
    if (refused) return Response.json({ error: refused.message }, { status: refused.status });
    throw thrown;
  }
}
