// Apps kept in memory, for tests.

import type { App, AppStore, Source } from "./apps.ts";
import { sameTarget, type Run } from "./deploy.ts";
import type { Emptying } from "./emptying.ts";
import type { AppContext } from "./app-routes.ts";
import { instanceStep, type InstanceRun, type InstanceRunKind } from "./instance-runs.ts";
import { KEY_RUNS, type Held, type KeyCarry } from "./keys.ts";
import { MemoryStorage } from "./memory-runs.ts";
import { active, advance, join, Pulse, runs, type Place, type StopAnswer } from "./runs.ts";
import type { Update } from "./updates.ts";

export class MemoryApps implements AppStore {
  apps = new Map<string, App>();
  sourceRecords = new Map<string, Source>();
  secretValues = new Map<string, Record<string, string>>();
  queued: Run[] = [];
  history = new Map<string, Run[]>();
  updated = new Map<string, Update[]>();
  instance: Record<InstanceRunKind, MemoryStorage> = Object.fromEntries((["look", "check", "install", ...KEY_RUNS] as const).map((kind) => [kind, new MemoryStorage()])) as Record<InstanceRunKind, MemoryStorage>;
  // Secrets handed to runs, by run; gone when the instance restarts.
  secretsHeld = new Map<string, Held>();
  private turn: Promise<InstanceRun> = Promise.resolve({} as InstanceRun);
  held = new Map<string, unknown>();
  owned = new Set<string>();
  keptResources = new Map<string, App["resources"]>();
  emptyingBuckets = new Map<string, Emptying>();

  async sources() {
    return [...this.sourceRecords.values()];
  }
  async source(name: string) {
    return this.sourceRecords.get(name);
  }
  async putSource(source: Source) {
    this.sourceRecords.set(source.name, structuredClone(source));
  }
  async patchSource(name: string, patch: Partial<Source>) {
    const source = this.sourceRecords.get(name);
    if (!source) return undefined;
    const next = { ...source, ...patch };
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as Record<string, unknown>)[key];
    this.sourceRecords.set(name, next);
    return next;
  }
  async deleteSource(name: string) {
    this.sourceRecords.delete(name);
  }
  async list() {
    return [...this.apps.values()];
  }
  async get(name: string) {
    return this.apps.get(name);
  }
  async put(app: App) {
    this.apps.set(app.name, structuredClone(app));
  }
  async patch(name: string, patch: Partial<App>) {
    const app = this.apps.get(name);
    if (!app) return undefined;
    const next = { ...app, ...patch };
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as Record<string, unknown>)[key];
    this.apps.set(name, next);
    return next;
  }
  async delete(name: string, kept?: App["resources"]) {
    this.apps.delete(name);
    this.secretValues.delete(name);
    if (kept) this.keptResources.set(name, structuredClone(kept));
    else this.keptResources.delete(name);
  }
  async kept(name: string) {
    return this.keptResources.get(name);
  }
  async secrets(name: string) {
    return { ...this.secretValues.get(name) };
  }
  async setSecret(name: string, key: string, value: string | undefined) {
    const all = { ...this.secretValues.get(name) };
    if (value === undefined) delete all[key];
    else all[key] = value;
    this.secretValues.set(name, all);
  }
  async runs(name: string) {
    return [...(this.history.get(name) ?? []), ...this.queued.filter((r) => r.app === name)];
  }
  async enqueue(run: Run) {
    this.queued = [...this.queued.filter((r) => !(r.app === run.app && sameTarget(run)(r))), run];
  }
  async record(run: Run) {
    this.history.set(run.app, [...(this.history.get(run.app) ?? []), structuredClone(run)]);
  }
  async stopRun(app: string, id: string, by: string): Promise<StopAnswer> {
    const run = this.queued.find((r) => r.app === app && r.id === id);
    if (!run) return "none";
    this.queued = this.queued.filter((r) => r !== run);
    this.history.set(app, [...(this.history.get(app) ?? []), { ...run, state: "stopped", stoppedBy: by }]);
    return "stopped";
  }
  async updates(source: string) {
    return structuredClone(this.updated.get(source) ?? []);
  }
  async stopUpdate(source: string, id: string, by: string): Promise<StopAnswer> {
    const run = this.updated.get(source)?.find((u) => u.id === id);
    if (run?.state !== "queued") return run ? "ended" : "none";
    Object.assign(run, { state: "stopped", stoppedBy: by });
    return "stopped";
  }
  async goAhead(source: string, id: string, by: string) {
    const run = this.updated.get(source)?.find((u) => u.id === id);
    if (!run || !active(run)) return false;
    run.ahead = { by, at: new Date().toISOString() };
    return true;
  }
  async forgetUpdates(source: string) {
    this.updated.delete(source);
  }
  async enqueueUpdate(update: Update) {
    this.updated.set(update.source, [...(this.updated.get(update.source) ?? []).filter((u) => u.state !== "queued"), structuredClone(update)]);
  }
  async instanceRuns(kind: InstanceRunKind) {
    return runs<InstanceRun>(this.instance[kind]);
  }
  // One at a time, as a Durable Object's storage has it.
  joinInstanceRun(run: InstanceRun, _host: string, within: number, held?: Held) {
    const storage = this.instance[run.kind];
    return (this.turn = this.turn.then(async () => {
      const joined = await join(storage, run, within, storage.alarm, Date.now());
      if (held && joined.id === run.id) this.secretsHeld.set(run.id, held);
      return joined;
    }));
  }
  async hold(key: string, value: unknown) {
    this.held.set(key, structuredClone(value));
  }
  async owns(resource: string) {
    return this.owned.has(resource);
  }
  async own(resource: string, owned: boolean) {
    if (owned) this.owned.add(resource);
    else this.owned.delete(resource);
  }
  async emptying() {
    return [...this.emptyingBuckets.values()];
  }
  async setEmptying(bucket: string, entry: Emptying | undefined) {
    if (entry) this.emptyingBuckets.set(bucket, structuredClone(entry));
    else this.emptyingBuckets.delete(bucket);
  }
  async take(key: string) {
    const value = this.held.get(key);
    this.held.delete(key);
    return value;
  }
}

// Runs one of the instance's own runs to its end, `during` called after each thing it says.
export async function driveInstance(ctx: AppContext, kind: InstanceRunKind, during?: (run: InstanceRun) => Promise<unknown>): Promise<InstanceRun> {
  const apps = ctx.apps as MemoryApps;
  const storage = apps.instance[kind];
  const last = async () => (await runs<InstanceRun>(storage)).at(-1);
  while (active(await last())) {
    // Time passes as its waits do.
    const now = Math.max(Date.now(), storage.alarm ?? 0);
    await advance<InstanceRun, Place<KeyCarry>>(storage, {
      pulse: new Pulse(),
      now: () => now,
      start: () => ({ step: 0, tries: 0, carry: {} }),
      step: (run, progress, save) => instanceStep(ctx, run, async (r) => (await save(r), void (await during?.(structuredClone(r)))), progress, apps.secretsHeld.get(run.id), now),
      ended: async (run) => void apps.secretsHeld.delete(run.id),
    });
  }
  return (await last())!;
}
