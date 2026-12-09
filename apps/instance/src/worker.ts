// The Platform Instance's Worker: its state, its apps' runs, the machine apps are built in, its
// built pages, and the request handler routes.ts defines.

import { Container, getContainer } from "@cloudflare/containers";
import { DurableObject } from "cloudflare:workers";
import { deployEnv, type AppContext } from "./app-routes.ts";
import { adoptLegacy, type App, type AppStore, type LegacyApp, type Source } from "./apps.ts";
import type { Secrets } from "./complete.ts";
import { cleanup, deploy, type Run } from "./deploy.ts";
import { handle } from "./routes.ts";
import { checkUpdates } from "./source-routes.ts";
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

  async write(record: InstanceRecord): Promise<void> {
    await this.ctx.storage.put("record", record);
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

  async setAppSecret(name: string, key: string, value: string | undefined): Promise<void> {
    const secrets = await this.appSecrets(name);
    if (value === undefined) delete secrets[key];
    else secrets[key] = value;
    await this.ctx.storage.put(`secrets:${name}`, secrets);
  }
}

export const RUNS_KEPT = 30;

// One app's runs, run one at a time from an alarm, which may take the minutes a build needs.
export class AppRuns extends DurableObject<Env> {
  async list(): Promise<Run[]> {
    return (await this.ctx.storage.get<Run[]>("runs")) ?? [];
  }

  private async save(runs: Run[]): Promise<void> {
    await this.ctx.storage.put("runs", runs.slice(-RUNS_KEPT));
  }

  async enqueue(run: Run, host: string): Promise<void> {
    const same = (r: Run) => r.state === "queued" && r.kind === run.kind && JSON.stringify(r.target) === JSON.stringify(run.target);
    await this.save([...(await this.list()).filter((r) => !same(r)), run]);
    await this.ctx.storage.put("host", host);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm(): Promise<void> {
    let runs = await this.list();
    // A run still marked running was cut off, such as by a new version of the instance.
    for (const r of runs) if (r.state === "running") Object.assign(r, { state: "failed", error: "The run was interrupted; deploy again.", finishedAt: new Date().toISOString() });
    const run = runs.find((r) => r.state === "queued");
    if (!run) return this.save(runs);
    Object.assign(run, { state: "running", startedAt: new Date().toISOString() });
    await this.save(runs);
    const write = async (changed: Run) => {
      runs = (await this.list()).map((r) => (r.id === changed.id ? changed : r));
      await this.save(runs);
    };

    const state = stateStub(this.env);
    const patch: Partial<App> = {};
    let patching: string | undefined;
    try {
      const record = await state.read();
      const app = await state.app(run.app);
      if (!record || !app) throw new Error(`${run.app} is no longer an app here.`);
      const source = await state.source(app.source);
      if (!source) throw new Error(`${app.source}, the Source ${app.name} deploys, is gone.`);
      const host = (await this.ctx.storage.get<string>("host")) ?? "";
      const env = deployEnv(context(this.env, host), record, host, await state.appSecrets(app.name));
      patching = app.name;
      const outcome = run.kind === "deploy" ? await deploy(env, { ...app, repo: source.repo }, run, write, patch) : await cleanup(env, app, run, write);
      Object.assign(patch, outcome.patch);
      Object.assign(run, { state: "done" });
    } catch (error) {
      if (!(error instanceof Error && error.constructor.name === "SetupError")) console.error(error);
      Object.assign(run, { state: "failed", error: error instanceof Error ? error.message : String(error) });
    }
    // What the run made is kept even when it failed part way, such as the app's Neon project.
    if (patching && Object.keys(patch).length) await state.patchApp(patching, patch);
    run.finishedAt = new Date().toISOString();
    await write(run);
    if ((await this.list()).some((r) => r.state === "queued")) await this.ctx.storage.setAlarm(Date.now());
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
  return { get: () => stub.read(), put: (record) => stub.write(record) };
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

export default {
  fetch(request, env) {
    return handle(request, { ...context(env, new URL(request.url).host), assets: env.ASSETS });
  },
  async scheduled(_event, env, ctx) {
    const record = await store(env).get();
    if (record?.state !== "claimed" || !record.host) return;
    ctx.waitUntil(checkUpdates(context(env, record.host)));
  },
} satisfies ExportedHandler<Env>;
