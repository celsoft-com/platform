// Agents: a program, such as a coding agent, that works the instance's admin API with a key. It asks
// for access, the instance answers it alone with an inert key and a code, and the key works only once a
// signed-in admin opens the approval link and types the code the agent printed, which the page never
// shows, so a link and code someone else sends them proves nothing. The key never reaches a browser,
// and the instance keeps only its hash. An agent acts as the admin who approved it, while that person is
// still an admin, but never changes the instance's credentials, its admins, its agents, any app's
// admins, or the instance's own code. A connector's key (connector.ts) works only at /mcp.

import { SetupError } from "./cloudflare.ts";
import { ADMIN_PATH, type InstanceRecord, type Store, type Viewer } from "./setup.ts";

export interface Agent {
  id: string;
  name: string;
  hash: string;
  // The admin who approved it, whose role it has.
  by: string;
  at: string;
  used?: string;
  // An MCP client, such as claude.ai, connected through the instance's OAuth sign-in (connector.ts):
  // its key lapses at expires, and its client renews it with its refresh token until renewBy.
  connector?: true;
  client?: string;
  expires?: string;
  refresh?: string;
  renewBy?: string;
}

// Where a request came from, as Cloudflare saw it.
export interface From {
  ip?: string;
  place?: string;
}

export interface AgentRequest {
  id: string;
  name: string;
  hash: string;
  code: string;
  at: string;
  from?: From;
  // Wrong codes typed so far.
  tries?: number;
}

export const AGENT_PATH = "/agent/api/";
const WAIT = 15 * 60 * 1000;
const MAX_WAITING = 20;
const MAX_WAITING_FROM = 3;
const USED_EVERY = 60 * 60 * 1000;
// No 0/O or 1/I, so a code read aloud is never ambiguous.
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const NAME = /^[\w .@-]{1,60}$/;
const MAX_TRIES = 5;
const KEY_LIFE = 60 * 60 * 1000;
const RENEW_WITHIN = 30 * 24 * 60 * 60 * 1000;

export const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
export const base64url = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

async function hash(key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function code(): string {
  const letters = [...bytes(6)].map((b) => CODE_LETTERS[b % CODE_LETTERS.length]).join("");
  return `${letters.slice(0, 3)}-${letters.slice(3)}`;
}

const waiting = (record: InstanceRecord, now: number) => (record.agentRequests ?? []).filter((r) => now - Date.parse(r.at) < WAIT);
const ahead = (at: string | undefined, now: number) => at !== undefined && Date.parse(at) > now;
// A connector its client stopped renewing is gone, and so is one from before connector keys lapsed,
// whose person connects again.
const live = (agents: Agent[] | undefined, now: number) => (agents ?? []).filter((a) => !a.connector || ahead(a.renewBy, now));
const retired = (a: Agent) => a.connector === true && !a.renewBy;
// The retired ones stay in the record, their keys dead, until their person connects again or drops them.
const kept = (agents: Agent[], now: number) => agents.filter((a) => retired(a) || live([a], now).length);
// The connectors from before keys lapsed that the viewer is to connect again, or drop.
export const toConnectAgain = (record: InstanceRecord, who: Viewer) => (record.agents ?? []).filter((a) => retired(a) && (who.role === "super" || a.by === who.email));
const bare = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

const fromSame = (requests: AgentRequest[], request: AgentRequest) => requests.filter((r) => network(r.from?.ip) === network(request.from?.ip)).length;

// One IPv6 customer holds a whole /64, so its addresses count as one.
function network(address = ""): string {
  if (!address.includes(":")) return address;
  const [head, tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  if (tail !== undefined) while (groups.length + end.length < 8) groups.push("0");
  return [...groups, ...end].slice(0, 4).join(":");
}

// The changes to agents and their requests, applied to the stored record in one step (record.ts).
export type AgentChange =
  | { kind: "request"; request: AgentRequest; now: number }
  | { kind: "connect"; agent: Agent; now: number }
  | { kind: "renew"; client: string; refresh: string; to: Pick<Agent, "hash" | "refresh" | "expires" | "renewBy">; now: number }
  | { kind: "approve"; id: string; by: string; code: string; now: number }
  | { kind: "refuse"; id: string; now: number }
  | { kind: "clear" }
  | { kind: "revoke"; id: string }
  | { kind: "touch"; id: string; now: number };

export function changeAgents(record: InstanceRecord, change: AgentChange): InstanceRecord {
  const agents = record.agents ?? [];
  switch (change.kind) {
    case "request": {
      const requests = waiting(record, change.now);
      return requests.length >= MAX_WAITING || fromSame(requests, change.request) >= MAX_WAITING_FROM ? record : { ...record, agentRequests: [...requests, change.request] };
    }
    case "connect":
      return { ...record, agents: [...kept(agents, change.now).filter((a) => !(retired(a) && a.by === change.agent.by && a.name === change.agent.name)), change.agent] };
    case "renew": {
      const found = live(agents, change.now).find((a) => a.connector && a.refresh === change.refresh && a.client === change.client);
      return found ? { ...record, agents: kept(agents, change.now).map((a) => (a === found ? { ...a, ...change.to } : a)) } : record;
    }
    case "approve": {
      const requests = waiting(record, change.now);
      const request = requests.find((r) => r.id === change.id);
      if (!request) return record;
      if (bare(change.code) !== bare(request.code)) {
        const tries = (request.tries ?? 0) + 1;
        return { ...record, agentRequests: requests.flatMap((r) => (r !== request ? [r] : tries < MAX_TRIES ? [{ ...r, tries }] : [])) };
      }
      const agent: Agent = { id: request.id, name: request.name, hash: request.hash, by: change.by, at: new Date(change.now).toISOString() };
      return { ...record, agentRequests: requests.filter((r) => r !== request), agents: [...agents, agent] };
    }
    case "refuse":
      return { ...record, agentRequests: waiting(record, change.now).filter((r) => r.id !== change.id) };
    case "clear":
      return { ...record, agentRequests: [] };
    case "revoke":
      return { ...record, agents: agents.filter((a) => a.id !== change.id) };
    case "touch":
      return { ...record, agents: agents.map((a) => (a.id === change.id ? { ...a, used: new Date(change.now).toISOString() } : a)) };
  }
}

// An agent asks: it alone gets the key, inert until approved, with the code its person types and the link.
export async function requestAccess(store: Store, host: string, name: string, from: From = {}, now = Date.now()) {
  const record = await store.get();
  if (record?.state !== "claimed") throw new SetupError("This instance is not claimed yet.");
  if (!NAME.test(name)) throw new SetupError("Name the agent in 1 to 60 letters, digits, spaces, dots, @, _ or -.");
  const key = `pia_${base64url(bytes(32))}`;
  const request: AgentRequest = { id: base64url(bytes(12)), name, hash: await hash(key), code: code(), at: new Date(now).toISOString(), from };
  const next = await store.change({ kind: "request", request, now });
  if (!next?.agentRequests?.some((r) => r.id === request.id)) {
    if (next && fromSame(waiting(next, now), request) >= MAX_WAITING_FROM) throw new SetupError(`${MAX_WAITING_FROM} agents from this address are waiting for approval already; have an admin approve, refuse or clear them, or try again in 15 minutes.`);
    throw new SetupError("Too many agents are waiting for approval; an admin can clear them in Settings, Agents, or try again in 15 minutes.");
  }
  return { key, code: request.code, approve: `https://${host}${ADMIN_PATH}/agents/${request.id}`, expires: new Date(now + WAIT).toISOString() };
}

export interface Grant {
  key: string;
  refresh: string;
  expiresIn: number;
}

async function grant(now: number) {
  const key = `pia_${base64url(bytes(32))}`;
  const refresh = `pir_${base64url(bytes(32))}`;
  return {
    to: { hash: await hash(key), refresh: await hash(refresh), expires: new Date(now + KEY_LIFE).toISOString(), renewBy: new Date(now + RENEW_WITHIN).toISOString() },
    given: { key, refresh, expiresIn: KEY_LIFE / 1000 } satisfies Grant,
  };
}

export const connectorName = (client: string) => client.replace(/[^\w .@-]+/g, " ").trim().slice(0, 60) || "MCP client";

// An MCP client's sign-in, finished: it gets a key like any agent's, approved by the admin who signed
// in, of any role, good for an hour and renewed with its refresh token. Connecting again never replaces
// an earlier connector: both are listed, the newer marked, and the person revokes the one they did not add.
export async function connect(store: Store, by: string, client: string, name: string, now = Date.now()): Promise<Grant> {
  const record = await store.get();
  if (record?.state !== "claimed") throw new SetupError("This instance is not claimed yet.");
  const { to, given } = await grant(now);
  await store.change({ kind: "connect", agent: { id: base64url(bytes(12)), name: connectorName(name), by, at: new Date(now).toISOString(), connector: true, client, ...to }, now });
  return given;
}

// A connector's client trades its refresh token for a new key and refresh token; the old ones stop working.
export async function renew(store: Store, client: string, refresh: string, now = Date.now()): Promise<Grant | undefined> {
  if (!/^pir_[\w-]{43}$/.test(refresh)) return undefined;
  const { to, given } = await grant(now);
  const after = await store.change({ kind: "renew", client, refresh: await hash(refresh), to, now });
  return after?.agents?.some((a) => a.refresh === to.refresh) ? given : undefined;
}

// The viewer's connectors already named name, for the sign-in page to warn of.
export const namesake = (record: InstanceRecord, by: string, name: string, now = Date.now()) =>
  live(record.agents, now).filter((a) => a.connector && a.by === by && a.name === connectorName(name)).map((a) => a.at);

// What the approval page shows: who asks, when and from where; never the code or the key's hash.
export async function pending(store: Store, id: string, now = Date.now()) {
  const record = (await store.get())!;
  const request = waiting(record, now).find((r) => r.id === id);
  if (!request) return undefined;
  return { name: request.name, at: request.at, from: request.from ?? {}, expires: new Date(Date.parse(request.at) + WAIT).toISOString() };
}

const GONE = "This request is gone: it was approved or refused already, is over 15 minutes old, or had too many wrong codes. Ask the agent for a new link.";

// Approving takes the code the agent printed, typed by the admin; a few wrong ones end the request.
export async function approve(store: Store, who: Viewer, id: string, typed: string, done: string[], now = Date.now()) {
  if (!typed.trim()) throw new SetupError("Type the code your agent printed.");
  const before = await store.get();
  const after = await store.change({ kind: "approve", id, by: who.email, code: typed, now });
  const agent = after?.agents?.find((a) => a.id === id);
  const asked = (record: InstanceRecord | undefined) => (record ? waiting(record, now).find((r) => r.id === id) : undefined);
  if (!agent || before?.agents?.some((a) => a.id === id)) {
    if (!asked(before)) throw new SetupError(GONE);
    if (!asked(after)) throw new SetupError("That was the fifth wrong code, so this request is gone. If your agent asked, have it ask again.");
    throw new SetupError("That is not the code this agent printed. Type the code your own agent shows you; if someone sent you this link or a code, refuse.");
  }
  done.push(`${agent.name} may now act as you, ${who.email}, until it is revoked in Settings, Agents.`);
}

export async function refuse(store: Store, id: string, done: string[], now = Date.now()) {
  await store.change({ kind: "refuse", id, now });
  done.push("Refused; that agent's key will never work.");
}

// Drops every request still waiting, so a queue someone filled frees up at once.
export async function clearWaiting(store: Store, done: string[], now = Date.now()) {
  const count = waitingCount((await store.get())!, now);
  await store.change({ kind: "clear" });
  done.push(count ? `Cleared ${count} waiting request${count === 1 ? "" : "s"}; their keys will never work.` : "No requests were waiting.");
}

export const waitingCount = (record: InstanceRecord, now = Date.now()) => waiting(record, now).length;

export async function revoke(store: Store, who: Viewer, id: string, done: string[]) {
  const record = (await store.get())!;
  const agent = record.agents?.find((a) => a.id === id);
  if (!agent || (who.role !== "super" && agent.by !== who.email)) throw new SetupError("No such agent.");
  await store.change({ kind: "revoke", id });
  done.push(`${agent.name}'s key no longer works.`);
}

// What Settings lists: who approved each agent and when it was last used, never its hash. One with an
// older namesake acting as the same admin is marked new, so a connector someone else added stands out.
export const listed = (record: InstanceRecord, who: Viewer, now = Date.now()) => {
  const agents = live(record.agents, now);
  // Agents are kept in the order they were approved.
  const isNew = (a: Agent, i: number) => agents.slice(0, i).some((b) => b.name === a.name && b.by === a.by);
  return agents
    .map((a, i) => ({ a, fresh: isNew(a, i) }))
    .filter(({ a }) => who.role === "super" || a.by === who.email)
    .map(({ a, fresh }) => ({ id: a.id, name: a.name, by: a.by, at: a.at, used: a.used, ...(a.connector ? { connector: true as const } : {}), ...(fresh ? { new: true as const } : {}) }));
};

// The agent a request's key belongs to, acting as the admin who approved it while they still are one.
export async function agentViewer(store: Store, header: string | null, role: (email: string, record: InstanceRecord) => Promise<Viewer["role"] | undefined>, now = Date.now()): Promise<Viewer | undefined> {
  const key = /^Bearer (pia_[\w-]{43})$/.exec(header ?? "")?.[1];
  if (!key) return undefined;
  const record = await store.get();
  if (record?.state !== "claimed") return undefined;
  const sought = await hash(key);
  const agent = record.agents?.find((a) => a.hash === sought);
  if (!agent || (agent.connector && !ahead(agent.expires, now))) return undefined;
  const as = await role(agent.by, record);
  if (!as) return undefined;
  if (!agent.used || now - Date.parse(agent.used) > USED_EVERY) {
    await store.change({ kind: "touch", id: agent.id, now });
  }
  return { email: agent.by, role: as, agent: agent.name, ...(agent.connector ? { connector: true as const } : {}) };
}
