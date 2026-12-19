// The Platform Instance's Worker: its state, its apps' runs, the machine apps are built in, its
// built pages, and the request handler routes.ts defines.

import { Container, getContainer } from "@cloudflare/containers";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { deployEnv, type AppContext } from "./app-routes.ts";
import { adoptLegacy, type App, type AppStore, type LegacyApp, type Source } from "./apps.ts";
import { Cloudflare } from "./cloudflare.ts";
import { secureAccessApp, type Secrets } from "./complete.ts";
import { runStep, type Run } from "./deploy.ts";
import { finishAll, type Emptying } from "./emptying.ts";
import { relay, type MailerProps, type RelayedMessage } from "./mailer.ts";
import { advance, enqueue, runs } from "./runs.ts";
import { handle } from "./routes.ts";
import { checkUpdates } from "./source-routes.ts";
import { applyChange, type Change } from "./record.ts";
import type { InstanceRecord, Store } from "./setup.ts";

export interface Env extends Secrets {
  STATE: DurableObjectNamespace<InstanceState>;
  RUNS: DurableObjectNamespace<AppRuns>;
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

  async deleteApp(name: string): Promise<void> {
    await this.ctx.storage.delete([`app:${name}`, `secrets:${name}`]);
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
  async list(): Promise<Run[]> {
    return runs(this.ctx.storage);
  }

  async enqueue(run: Run, host: string): Promise<void> {
    await this.ctx.storage.put("host", host);
    await enqueue(this.ctx.storage, run, await this.ctx.storage.getAlarm(), Date.now());
  }

  async alarm(): Promise<void> {
    const state = stateStub(this.env);
    await advance(this.ctx.storage, {
      now: () => Date.now(),
      keep: async (name, patch) => void (await state.patchApp(name, patch)),
      step: async (run, progress, save) => {
        const record = await state.read();
        const app = await state.app(run.app);
        if (!record || !app) throw new Error(`${run.app} is no longer an app here.`);
        const source = await state.source(app.source);
        if (!source) throw new Error(`${app.source}, the Source ${app.name} deploys, is gone.`);
        const host = (await this.ctx.storage.get<string>("host")) ?? "";
        const env = deployEnv(context(this.env, host), record, host, await state.appSecrets(app.name));
        return runStep(env, { ...app, repo: source.repo }, run, save, progress);
      },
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

function store(env: Env): Store {
  const stub = stateStub(env);
  return { get: () => stub.read(), change: (change) => stub.change(change) };
}

function apps(env: Env): AppStore {
  const stub = stateStub(env);
  const runs = (name: string) => env.RUNS.get(env.RUNS.idFromName(name));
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
    delete: (name) => stub.deleteApp(name),
    secrets: (name) => stub.appSecrets(name),
    setSecret: (name, key, value) => stub.setAppSecret(name, key, value),
    runs: (name) => runs(name).list(),
    enqueue: (run, host) => runs(run.app).enqueue(run, host),
    hold: (key, value) => stub.hold(key, value),
    take: (key) => stub.take(key),
    owns: (resource) => stub.owns(resource),
    own: (resource, owned) => stub.own(resource, owned),
    emptying: () => stub.emptying(),
    setEmptying: (bucket, entry) => stub.setEmptying(bucket, entry),
  };
}

function context(env: Env, host: string): AppContext {
  const { CLOUDFLARE_API_TOKEN, GITHUB_APP, NEON_API_KEY, RESEND_API_KEY } = env;
  return {
    store: store(env),
    apps: apps(env),
    self: { version: env.CF_VERSION_METADATA.id, deployedAt: env.CF_VERSION_METADATA.timestamp, host },
    secrets: { CLOUDFLARE_API_TOKEN, GITHUB_APP, NEON_API_KEY, RESEND_API_KEY },
    fetcher: fetch,
    builder: (run) => {
      const machine = getContainer(env.BUILDER, run);
      return { fetch: (request) => machine.fetch(request), destroy: () => machine.destroy() };
    },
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
  async scheduled(_event, env, ctx) {
    const record = await store(env).get();
    if (record?.state !== "claimed" || !record.host) return;
    ctx.waitUntil(checkUpdates(context(env, record.host)));
    if (!env.CLOUDFLARE_API_TOKEN) return;
    const cf = new Cloudflare(env.CLOUDFLARE_API_TOKEN, fetch, true);
    ctx.waitUntil(secureAccessApp(cf, record).catch((error) => console.error("securing the Access app's cookie", error)));
    ctx.waitUntil(finishAll(cf, record.account, apps(env)).catch((error) => console.error("deleting emptied file buckets", error)));
  },
} satisfies ExportedHandler<Env>;
