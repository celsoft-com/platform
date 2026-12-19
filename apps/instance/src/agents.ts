// Agents: a program, such as a coding agent, that works the instance's admin API with a key. It asks
// for access, the instance answers it alone with an inert key, and the key works only once a signed-in
// admin opens the approval link and approves the code the agent shows. The key never reaches a browser,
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
  // An MCP client, such as claude.ai, connected through the instance's OAuth sign-in (connector.ts).
  connector?: true;
}

export interface AgentRequest {
  id: string;
  name: string;
  hash: string;
  code: string;
  at: string;
}

export const AGENT_PATH = "/agent/api/";
const WAIT = 15 * 60 * 1000;
const MAX_WAITING = 10;
const USED_EVERY = 60 * 60 * 1000;
// No 0/O or 1/I, so a code read aloud is never ambiguous.
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const NAME = /^[\w .@-]{1,60}$/;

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

// The changes to agents and their requests, applied to the stored record in one step (record.ts).
export type AgentChange =
  | { kind: "request"; request: AgentRequest; now: number }
  | { kind: "connect"; agent: Agent }
  | { kind: "approve"; id: string; by: string; now: number }
  | { kind: "refuse"; id: string; now: number }
  | { kind: "revoke"; id: string }
  | { kind: "touch"; id: string; now: number };

export function changeAgents(record: InstanceRecord, change: AgentChange): InstanceRecord {
  const agents = record.agents ?? [];
  switch (change.kind) {
    case "request": {
      const requests = waiting(record, change.now);
      return requests.length >= MAX_WAITING ? record : { ...record, agentRequests: [...requests, change.request] };
    }
    case "connect": {
      const { by, name } = change.agent;
      return { ...record, agents: [...agents.filter((a) => !(a.connector && a.by === by && a.name === name)), change.agent] };
    }
    case "approve": {
      const requests = waiting(record, change.now);
      const request = requests.find((r) => r.id === change.id);
      if (!request) return record;
      const agent: Agent = { id: request.id, name: request.name, hash: request.hash, by: change.by, at: new Date(change.now).toISOString() };
      return { ...record, agentRequests: requests.filter((r) => r !== request), agents: [...agents, agent] };
    }
    case "refuse":
      return { ...record, agentRequests: waiting(record, change.now).filter((r) => r.id !== change.id) };
    case "revoke":
      return { ...record, agents: agents.filter((a) => a.id !== change.id) };
    case "touch":
      return { ...record, agents: agents.map((a) => (a.id === change.id ? { ...a, used: new Date(change.now).toISOString() } : a)) };
  }
}

// An agent asks: it alone gets the key, inert until approved, with the code and link to hand its person.
export async function requestAccess(store: Store, host: string, name: string, now = Date.now()) {
  const record = await store.get();
  if (record?.state !== "claimed") throw new SetupError("This instance is not claimed yet.");
  if (!NAME.test(name)) throw new SetupError("Name the agent in 1 to 60 letters, digits, spaces, dots, @, _ or -.");
  const key = `pia_${base64url(bytes(32))}`;
  const request: AgentRequest = { id: base64url(bytes(12)), name, hash: await hash(key), code: code(), at: new Date(now).toISOString() };
  const next = await store.change({ kind: "request", request, now });
  if (!next?.agentRequests?.some((r) => r.id === request.id)) throw new SetupError("Too many agents are waiting for approval; try again in 15 minutes.");
  return { key, code: request.code, approve: `https://${host}${ADMIN_PATH}/agents/${request.id}`, expires: new Date(now + WAIT).toISOString() };
}

// An MCP client's sign-in, finished: it gets a key like any agent's, approved by the admin who signed
// in, of any role. Connecting the same client again as the same admin replaces its earlier key.
export async function connect(store: Store, by: string, client: string, now = Date.now()): Promise<string> {
  const record = await store.get();
  if (record?.state !== "claimed") throw new SetupError("This instance is not claimed yet.");
  const name = client.replace(/[^\w .@-]+/g, " ").trim().slice(0, 60) || "MCP client";
  const key = `pia_${base64url(bytes(32))}`;
  const agent: Agent = { id: base64url(bytes(12)), name, hash: await hash(key), by, at: new Date(now).toISOString(), connector: true };
  await store.change({ kind: "connect", agent });
  return key;
}

// What the approval page shows, never the key's hash.
export async function pending(store: Store, id: string, now = Date.now()) {
  const record = (await store.get())!;
  const request = waiting(record, now).find((r) => r.id === id);
  if (!request) return undefined;
  return { name: request.name, code: request.code, expires: new Date(Date.parse(request.at) + WAIT).toISOString() };
}

export async function approve(store: Store, who: Viewer, id: string, done: string[], now = Date.now()) {
  const before = await store.get();
  const after = await store.change({ kind: "approve", id, by: who.email, now });
  const agent = after?.agents?.find((a) => a.id === id);
  if (!agent || before?.agents?.some((a) => a.id === id)) throw new SetupError("This request is gone: it was approved or refused already, or is over 15 minutes old. Ask the agent for a new link.");
  done.push(`${agent.name} may now act as you, ${who.email}, until it is revoked in Settings, Agents.`);
}

export async function refuse(store: Store, id: string, done: string[], now = Date.now()) {
  await store.change({ kind: "refuse", id, now });
  done.push("Refused; that agent's key will never work.");
}

export async function revoke(store: Store, who: Viewer, id: string, done: string[]) {
  const record = (await store.get())!;
  const agent = record.agents?.find((a) => a.id === id);
  if (!agent || (who.role !== "super" && agent.by !== who.email)) throw new SetupError("No such agent.");
  await store.change({ kind: "revoke", id });
  done.push(`${agent.name}'s key no longer works.`);
}

// What Settings lists: who approved each agent and when it was last used, never its hash.
export const listed = (record: InstanceRecord, who: Viewer) =>
  (record.agents ?? []).filter((a) => who.role === "super" || a.by === who.email).map(({ id, name, by, at, used, connector }) => ({ id, name, by, at, used, ...(connector ? { connector } : {}) }));

// The agent a request's key belongs to, acting as the admin who approved it while they still are one.
export async function agentViewer(store: Store, header: string | null, role: (email: string, record: InstanceRecord) => Promise<Viewer["role"] | undefined>, now = Date.now()): Promise<Viewer | undefined> {
  const key = /^Bearer (pia_[\w-]{43})$/.exec(header ?? "")?.[1];
  if (!key) return undefined;
  const record = await store.get();
  if (record?.state !== "claimed") return undefined;
  const sought = await hash(key);
  const agent = record.agents?.find((a) => a.hash === sought);
  if (!agent) return undefined;
  const as = await role(agent.by, record);
  if (!as) return undefined;
  if (!agent.used || now - Date.parse(agent.used) > USED_EVERY) {
    await store.change({ kind: "touch", id: agent.id, now });
  }
  return { email: agent.by, role: as, agent: agent.name, ...(agent.connector ? { connector: true as const } : {}) };
}
