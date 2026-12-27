import { beforeEach, describe, expect, test } from "vitest";
import { agentViewer, approve, requestAccess, revoke } from "./agents.ts";
import { applyChange } from "./record.ts";
import type { InstanceRecord, Store, Viewer } from "./setup.ts";

const ann: Viewer = { email: "ann@example.com", role: "super" };
let record: InstanceRecord | undefined;
const store: Store = { get: async () => record, change: async (c) => (record = applyChange(record, c)) };

async function approved(): Promise<{ key: string; id: string }> {
  const { key, code, approve: link } = await requestAccess(store, "platform.acme.dev", "Claude");
  const id = link.split("/").pop()!;
  await approve(store, ann, id, code, []);
  return { key, id };
}

beforeEach(() => {
  record = { state: "claimed", email: ann.email, account: "acct", script: "platform", authDomain: "acme.cloudflareaccess.com", aud: "aud-1" };
});

describe("changes made at once", () => {
  test("an agent's request in flight when it is revoked never brings its key back", async () => {
    const { key, id } = await approved();
    // Revoked after the request read the record and before it notes the key was used.
    const who = await agentViewer(store, `Bearer ${key}`, async () => {
      await revoke(store, ann, id, []);
      return "super";
    });
    expect(who?.agent).toBe("Claude");
    expect(record?.agents).toEqual([]);
    expect(await agentViewer(store, `Bearer ${key}`, async () => "super")).toBeUndefined();
  });

  test("a change to another field, from a record read before a revoke, keeps the revoke", async () => {
    const { id } = await approved();
    await revoke(store, ann, id, []);
    await store.change({ kind: "set", fields: { host: "platform.acme.dev" } });
    expect(record).toMatchObject({ agents: [], host: "platform.acme.dev" });
  });

  test("a field set to undefined is removed, and progress merges into setup", async () => {
    record = { ...record!, available: { ref: "v2", commit: "b" }, setup: { githubState: "s" } };
    await store.change({ kind: "set", fields: { source: { ref: "v2", commit: "b" }, available: undefined }, progress: { github: { slug: "g", owner: "acme" } } });
    expect(record).not.toHaveProperty("available");
    expect(record).toMatchObject({ source: { ref: "v2", commit: "b" }, setup: { githubState: "s", github: { slug: "g", owner: "acme" } } });
  });

  test("a request approved twice makes one agent and says the second is gone", async () => {
    const { code, approve: link } = await requestAccess(store, "platform.acme.dev", "Claude");
    const id = link.split("/").pop()!;
    await approve(store, ann, id, code, []);
    await expect(approve(store, ann, id, code, [])).rejects.toThrow("This request is gone");
    expect(record?.agents).toHaveLength(1);
  });
});
