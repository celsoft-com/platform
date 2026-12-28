// The Platform Instance's Worker: its state, its apps' runs, the machine apps are built in, its
// built pages, and the request handler routes.ts defines.

import { Container, getContainer } from "@cloudflare/containers";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { appStep, appStopped, deployEnv, type AppContext } from "./app-routes.ts";
import { adoptLegacy, type App, type AppStore, type LegacyApp, type Source } from "./apps.ts";
import type { Secrets } from "./complete.ts";
import { sameTarget, stopDeploy, type Progress, type Run } from "./deploy.ts";
import type { Emptying } from "./emptying.ts";
import { instanceStep, ITSELF, startInstanceRun, type InstanceRun, type InstanceRunKind } from "./instance-runs.ts";
import type { Held, KeyCarry } from "./keys.ts";
import { relay, type MailerProps, type RelayedMessage } from "./mailer.ts";
import { readRelease } from "./release.ts";
import { advance, enqueue, goAhead, join, Pulse, record, runs, type Place, type StopAnswer } from "./runs.ts";
import { handle } from "./routes.ts";
import { applyChange, type Change } from "./record.ts";
import type { InstanceRecord, Store } from "./setup.ts";
import { startUpdate, stopUpdate, updateStep, updateStopped, waitsFor, type Update, type UpdateEnv, type UpdateProgress } from "./updates.ts";

export interface Env extends Secrets {
  STATE: DurableObjectNamespace<InstanceState>;
  RUNS: DurableObjectNamespace<AppRuns>;
  UPDATES: DurableObjectNamespace<SourceUpdates>;
  INSTANCE_RUNS: DurableObjectNamespace<InstanceRuns>;
  BUILDER: DurableObjectNamespace<Builder>;
  CF_VERSION_METADATA: WorkerVersionMetadata;
  ASSETS: Fetcher;
}

// The instance's record, its apps and their Sources, kept where only this Worker reaches them.
export class InstanceState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Apps stored before Sources each become an app on a Source made from their repo, once.
    ctx.blockConcurrencyWhile(async () => {
      const moved = adoptLegacy([...(await ctx.storage.list<LegacyApp>({ prefix: "app:" })).values()], await this.sources());
      for (const source of moved.sources) await ctx.storage.put(`source:${source.name}`, source);
      for (const app of moved.apps) await ctx.storage.put(`app:${app.name}`, app);
    });
  }

  async read(): Promise<InstanceRecord | undefined> {
    return this.ctx.storage.get<InstanceRecord>("record");
  }

  // Read and written in one call, so no other request's change lands between them.
  async change(change: Change): Promise<InstanceRecord | undefined> {
    const next = applyChange(await this.read(), change);
    if (next) await this.ctx.storage.put("record", next);
    return next;
  }

  async apps(): Promise<App[]> {
    return [...(await this.ctx.storage.list<App>({ prefix: "app:" })).values()];
  }

  async app(name: string): Promise<App | undefined> {
    return this.ctx.storage.get<App>(`app:${name}`);
  }

  async putApp(app: App): Promise<void> {
    await this.ctx.storage.put(`app:${app.name}`, app);
  }

  // One call, so a deploy finishing and an admin's change never overwrite each other.
  async patchApp(name: string, patch: Partial<App>): Promise<App | undefined> {
    const app = await this.app(name);
    if (!app) return undefined;
    const next = { ...app, ...patch };
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as Record<string, unknown>)[key];
    await this.putApp(next);
    return next;
  }

  async deleteApp(name: string, kept?: App["resources"]): Promise<void> {
    await this.ctx.storage.transaction(async (storage) => {
      await storage.delete([`app:${name}`, `secrets:${name}`, `kept:${name}`]);
      if (kept) await storage.put(`kept:${name}`, kept);
    });
  }

  async kept(name: string): Promise<App["resources"] | undefined> {
    return this.ctx.storage.get<App["resources"]>(`kept:${name}`);
  }

  async sources(): Promise<Source[]> {
    return [...(await this.ctx.storage.list<Source>({ prefix: "source:" })).values()];
  }

  async source(name: string): Promise<Source | undefined> {
    return this.ctx.storage.get<Source>(`source:${name}`);
  }

  async putSource(source: Source): Promise<void> {
    await this.ctx.storage.put(`source:${source.name}`, source);
  }

  async patchSource(name: string, patch: Partial<Source>): Promise<Source | undefined> {
    const source = await this.source(name);
    if (!source) return undefined;
    const next = { ...source, ...patch };
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as Record<string, unknown>)[key];
    await this.putSource(next);
    return next;
  }

  async deleteSource(name: string): Promise<void> {
    await this.ctx.storage.delete(`source:${name}`);
  }

  async appSecrets(name: string): Promise<Record<string, string>> {
    return (await this.ctx.storage.get<Record<string, string>>(`secrets:${name}`)) ?? {};
  }

  // Held for at most an hour; GitHub's codes last ten minutes.
  async hold(key: string, value: unknown): Promise<void> {
    await this.ctx.storage.put(`held:${key}`, { value, at: Date.now() });
  }

  async take(key: string): Promise<unknown> {
    const held = await this.ctx.storage.get<{ value: unknown; at: number }>(`held:${key}`);
    await this.ctx.storage.delete(`held:${key}`);
    return held && Date.now() - held.at < 3_600_000 ? held.value : undefined;
  }

  async owns(resource: string): Promise<boolean> {
    return (await this.ctx.storage.get(`owned:${resource}`)) === true;
  }

  async own(resource: string, owned: boolean): Promise<void> {
    if (owned) await this.ctx.storage.put(`owned:${resource}`, true);
    else await this.ctx.storage.delete(`owned:${resource}`);
  }

  async emptying(): Promise<Emptying[]> {
    return [...(await this.ctx.storage.list<Emptying>({ prefix: "emptying:" })).values()];
  }

  async setEmptying(bucket: string, entry: Emptying | undefined): Promise<void> {
    if (entry) await this.ctx.storage.put(`emptying:${bucket}`, entry);
    else await this.ctx.storage.delete(`emptying:${bucket}`);
  }

  async setAppSecret(name: string, key: string, value: string | undefined): Promise<void> {
    const secrets = await this.appSecrets(name);
    if (value === undefined) delete secrets[key];
    else secrets[key] = value;
    await this.ctx.storage.put(`secrets:${name}`, secrets);
  }
}

// One app's runs, run one at a time, one step to an alarm, as runs.ts says.
export class AppRuns extends DurableObject<Env> {
  private pulse = new Pulse();

  async list(): Promise<Run[]> {
    return runs(this.ctx.storage);
  }

  async enqueue(run: Run, host: string): Promise<void> {
    await this.ctx.storage.put("host", host);
    await enqueue(this.ctx.storage, run, sameTarget(run), await this.ctx.storage.getAlarm(), Date.now());
  }

  async record(run: Run): Promise<void> {
    await record(this.ctx.storage, run);
  }

  async stop(id: string, by: string): Promise<StopAnswer> {
    return stopDeploy(this.ctx.storage, { id, by, stepping: this.pulse.alive(Date.now()), now: Date.now() }, (run) => machine(this.env, run));
  }

  async alarm(): Promise<void> {
    const state = stateStub(this.env);
    await advance<Run, Progress>(this.ctx.storage, {
      pulse: this.pulse,
      now: () => Date.now(),
      waits: (run) => waits(this.env, this.ctx.storage, run),
      start: () => ({ step: 0, tries: 0, carry: {}, patch: {} }),
      // What the run made is kept even when it failed part way, such as the app's Neon project.
      ended: async (run, { patch }) => void (Object.keys(patch).length && (await state.patchApp(run.app, patch))),
      stopped: async (run) => {
        const { record, host } = await this.instance();
        await appStopped(context(this.env, host), record, host, run);
      },
      step: async (run, progress, save, stopping) => {
        const { record, host } = await this.instance();
        return appStep(context(this.env, host), record, host, run, save, progress, stopping);
      },
    });
  }

  private async instance() {
    const record = await stateStub(this.env).read();
    if (!record) throw new Error("the instance's record could not be read");
    return { record, host: (await this.ctx.storage.get<string>("host")) ?? "" };
  }
}

// One Source's updates, the instance's own included, run as an app's runs are; an update of the
// instance goes on here in the version it brought.
export class SourceUpdates extends DurableObject<Env> {
  private pulse = new Pulse();

  async list(): Promise<Update[]> {
    return runs(this.ctx.storage);
  }

  async forget(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async enqueue(update: Update, host: string): Promise<void> {
    await this.ctx.storage.put("host", host);
    await enqueue(this.ctx.storage, update, () => true, await this.ctx.storage.getAlarm(), Date.now());
  }

  async stop(id: string, by: string): Promise<StopAnswer> {
    return stopUpdate(this.ctx.storage, { id, by, stepping: this.pulse.alive(Date.now()), now: Date.now() }, (run) => machine(this.env, run));
  }

  async goAhead(id: string, by: string): Promise<boolean> {
    return goAhead(this.ctx.storage, { id, by, stepping: this.pulse.alive(Date.now()), now: Date.now() });
  }

  private async on(): Promise<UpdateEnv> {
    const record = await stateStub(this.env).read();
    if (!record) throw new Error("the instance's record could not be read");
    const host = (await this.ctx.storage.get<string>("host")) ?? "";
    const ctx = context(this.env, host);
    return { ctx, record, env: deployEnv(ctx, record, host, {}), release: () => readRelease(this.env.ASSETS) };
  }

  async alarm(): Promise<void> {
    await advance<Update, UpdateProgress>(this.ctx.storage, {
      pulse: this.pulse,
      now: () => Date.now(),
      waits: (run) => waits(this.env, this.ctx.storage, run),
      start: startUpdate,
      stopped: async (run, progress) => updateStopped(await this.on(), run, progress),
      step: async (run, progress, save, stopping) => {
        const on = await this.on();
        return updateStep({ ...on, env: { ...on.env, stopping } }, run, save, progress);
      },
    });
  }
}

// The instance's own runs of one kind, run as an app's runs are.
export class InstanceRuns extends DurableObject<Env> {
  private pulse = new Pulse();
  // The secrets runs save, by run, in memory only, so a restart before one is saved loses it.
  private held = new Map<string, Held>();

  async list(): Promise<InstanceRun[]> {
    return runs(this.ctx.storage);
  }

  async join(run: InstanceRun, host: string, within: number, held?: Held): Promise<InstanceRun> {
    await this.ctx.storage.put("host", host);
    // Before the run is queued, which starts it.
    if (held) this.held.set(run.id, held);
    const joined = await join(this.ctx.storage, run, within, await this.ctx.storage.getAlarm(), Date.now());
    if (joined.id !== run.id) this.held.delete(run.id);
    return joined;
  }

  async alarm(): Promise<void> {
    await advance<InstanceRun, Place<KeyCarry>>(this.ctx.storage, {
      pulse: this.pulse,
      now: () => Date.now(),
      start: () => ({ step: 0, tries: 0, carry: {} }),
      step: async (run, progress, save) => instanceStep(context(this.env, (await this.ctx.storage.get<string>("host")) ?? ""), run, save, progress, this.held.get(run.id)),
      ended: async (run) => void this.held.delete(run.id),
    });
  }
}

// The throwaway machine an app is built in; builder/ holds its image.
export class Builder extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "20m";

  // Starting answers with Cloudflare's reason when the machine cannot start, causes included,
  // where a request through the machine would only say none is available.
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/start") return super.fetch(request);
    try {
      await this.startAndWaitForPorts(this.defaultPort, { instanceGetTimeoutMS: 15_000, portReadyTimeoutMS: 15_000 });
      return new Response("started");
    } catch (error) {
      const reasons: string[] = [];
      for (let e: unknown = error; e && reasons.length < 4; e = e instanceof Error ? e.cause : undefined) reasons.push(e instanceof Error ? e.message : String(e));
      return new Response(reasons.join("; because: "), { status: 503 });
    }
  }
}

function stateStub(env: Env) {
  return env.STATE.get(env.STATE.idFromName("instance"));
}

async function waits(env: Env, storage: DurableObjectStorage, run: Run | Update): Promise<string | undefined> {
  const record = await stateStub(env).read();
  return record && waitsFor(context(env, (await storage.get<string>("host")) ?? ""), record, run);
}

function store(env: Env): Store {
  const stub = stateStub(env);
  return { get: () => stub.read(), change: (change) => stub.change(change) };
}

function apps(env: Env): AppStore {
  const stub = stateStub(env);
  const runs = (name: string) => env.RUNS.get(env.RUNS.idFromName(name));
  const updates = (source: string) => env.UPDATES.get(env.UPDATES.idFromName(source));
  const instance = (kind: InstanceRunKind) => env.INSTANCE_RUNS.get(env.INSTANCE_RUNS.idFromName(kind));
  return {
    sources: () => stub.sources(),
    source: (name) => stub.source(name),
    putSource: (source) => stub.putSource(source),
    patchSource: (name, patch) => stub.patchSource(name, patch),
    deleteSource: (name) => stub.deleteSource(name),
    list: () => stub.apps(),
    get: (name) => stub.app(name),
    put: (app) => stub.putApp(app),
    patch: (name, patch) => stub.patchApp(name, patch),
    delete: (name, kept) => stub.deleteApp(name, kept),
    kept: (name) => stub.kept(name),
    secrets: (name) => stub.appSecrets(name),
    setSecret: (name, key, value) => stub.setAppSecret(name, key, value),
    runs: (name) => runs(name).list(),
    enqueue: (run, host) => runs(run.app).enqueue(run, host),
    record: (run) => runs(run.app).record(run),
    stopRun: (app, run, by) => runs(app).stop(run, by),
    updates: (source) => updates(source).list(),
    enqueueUpdate: (update, host) => updates(update.source).enqueue(update, host),
    stopUpdate: (source, run, by) => updates(source).stop(run, by),
    goAhead: (source, run, by) => updates(source).goAhead(run, by),
    forgetUpdates: (source) => updates(source).forget(),
    instanceRuns: (kind) => instance(kind).list(),
    joinInstanceRun: (run, host, within, held) => instance(run.kind).join(run, host, within, held),
    hold: (key, value) => stub.hold(key, value),
    take: (key) => stub.take(key),
    owns: (resource) => stub.owns(resource),
    own: (resource, owned) => stub.own(resource, owned),
    emptying: () => stub.emptying(),
    setEmptying: (bucket, entry) => stub.setEmptying(bucket, entry),
  };
}

function machine(env: Env, run: string) {
  const container = getContainer(env.BUILDER, run);
  return { fetch: (request: Request) => container.fetch(request), destroy: () => container.destroy() };
}

function context(env: Env, host: string): AppContext {
  const { CLOUDFLARE_API_TOKEN, GITHUB_APP, NEON_API_KEY, RESEND_API_KEY } = env;
  return {
    store: store(env),
    apps: apps(env),
    self: { version: env.CF_VERSION_METADATA.id, deployedAt: env.CF_VERSION_METADATA.timestamp, host },
    secrets: { CLOUDFLARE_API_TOKEN, GITHUB_APP, NEON_API_KEY, RESEND_API_KEY },
    fetcher: fetch,
    release: () => readRelease(env.ASSETS),
    builder: (run) => machine(env, run),
  };
}

// Every app's Worker sends email through its EMAIL binding to this entrypoint, with the props the
// instance gave it at deploy; mailer.ts says why.
export class Mailer extends WorkerEntrypoint<Env, MailerProps> {
  send(message: RelayedMessage): Promise<void> {
    return relay(this.env.RESEND_API_KEY, this.ctx.props, message);
  }
}

export default {
  fetch(request, env) {
    return handle(request, { ...context(env, new URL(request.url).host), assets: env.ASSETS });
  },
  async scheduled(_event, env) {
    const record = await store(env).get();
    if (record?.state !== "claimed" || !record.host) return;
    const ctx = context(env, record.host);
    await Promise.all([startInstanceRun(ctx, "look", ITSELF), startInstanceRun(ctx, "check", ITSELF)]);
  },
} satisfies ExportedHandler<Env>;
