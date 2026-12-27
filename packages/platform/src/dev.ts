import { execFileSync } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withClient } from "./adapters/database.js";
import { DrizzleMigrator } from "./adapters/drizzle.js";
import { WranglerCli } from "./adapters/process.js";
import type { Config } from "./config.js";
import type { StaticPoint } from "./runtime/access.js";
import { DEV_VARS_FILE, loadDevVars } from "./secrets.js";
import { steps, type Terminal } from "./terminal.js";
import { sharedPostgres } from "./test-postgres.js";
import { wranglerConfig } from "./wrangler-config.js";

export const DEV_URL = "http://localhost:8787";
const DEV_DATABASE = "dev";

export class DevError extends Error {}

export interface DevInput {
  appDir: string;
  config: Config;
  terminal: Terminal;
  // The paths the app's pages claim and its static control points, read from its Worker.
  pages: string[];
  staticPoints: Record<string, StaticPoint>;
  // Whether an endpoint takes files, so uploads need somewhere to be held.
  uploads: boolean;
  // Where the person opens the app: the frontend's dev server when the app has one.
  appUrl?: string;
}

// Runs the app locally: its Worker under wrangler dev, on a Postgres of its own on this machine
// kept between runs, brought up to date with the schema on every start. Nothing leaves the machine.
export async function dev({ appDir, config, terminal, pages, staticPoints, uploads, appUrl = DEV_URL }: DevInput): Promise<void> {
  const secrets = await devSecrets(appDir, config, terminal);
  const uri = config.database ? await prepareDatabase(appDir, config, terminal, staticPoints) : undefined;
  const vars: Record<string, string> = {
    APP_URL: appUrl,
    TRACE: "on",
    ...(config.email && { EMAIL_MODE: "capture", EMAIL_FROM: "noreply@localhost" }),
    DEPLOY_TARGET: "dev",
    DEPLOY_AT: new Date().toISOString(),
    ...gitSource(appDir),
  };
  const { routes: _routes, account_id: _account, ...local } = wranglerConfig({
    config,
    worker: `${config.name}-dev`,
    hostname: "localhost",
    accountId: "",
    hyperdriveId: config.database ? "local" : undefined,
    vars,
    // wrangler dev keeps these buckets on disk locally; nothing is created in Cloudflare.
    bucket: config.files ? `${config.name}-dev` : undefined,
    uploadsBucket: uploads ? `${config.name}-dev-uploads` : undefined,
    pages,
  }) as Record<string, unknown>;
  if (config.frontend) await ensureFrontendDir(appDir, config.frontend.dir, terminal);
  terminal.log(`• Starting the local Worker, to serve at ${appUrl}; email is captured to this terminal`);
  await new WranglerCli(appDir, config.worker).dev(local, { ...secrets, ...(config.auth && { BETTER_AUTH_SECRET: "local-development-only" }) }, uri);
}

// wrangler dev refuses to start when the assets folder is missing, as in a fresh clone.
async function ensureFrontendDir(appDir: string, dir: string, terminal: Terminal): Promise<void> {
  if (await exists(join(appDir, dir))) return;
  await mkdir(join(appDir, dir), { recursive: true });
  terminal.log(`• Made ${dir}, empty: the frontend is not built yet, so the local Worker has none of its files until it is`);
}

// The app's own secrets, from .dev.vars, wrangler's file for them.
async function devSecrets(appDir: string, config: Config, terminal: Terminal): Promise<Record<string, string>> {
  if (await exists(join(appDir, ".env.secrets"))) terminal.log(`  .env.secrets is no longer read; rename it to ${DEV_VARS_FILE}, keeping only the app's own secrets`);
  const available = await loadDevVars(appDir);
  const missing = config.secrets.filter((name) => !available[name]);
  if (missing.length > 0) throw new DevError(`missing secrets: ${missing.join(", ")}; add them to ${DEV_VARS_FILE} as NAME=value`);
  return Object.fromEntries(config.secrets.map((name) => [name, available[name]!]));
}

// Migrations from the schema are written first, as `db generate` would, then applied, with the
// access triggers, static points and page tables a deploy writes.
async function prepareDatabase(appDir: string, config: Config, terminal: Terminal, staticPoints: Record<string, StaticPoint>): Promise<string> {
  const step = steps(terminal);
  const server = await step("Reaching the app's local Postgres, starting it when it is not running", () => sharedPostgres(appDir, { tcp: true }));
  await withClient(server, async (client) => {
    const { rowCount } = await client.query("select 1 from pg_database where datname = $1", [DEV_DATABASE]);
    if (!rowCount) await client.query(`create database ${DEV_DATABASE}`);
  });
  const uri = server.replace(/\/postgres$/, `/${DEV_DATABASE}`);
  const migrator = new DrizzleMigrator(appDir, config);
  await step("Comparing the schema with the last migration", () => migrator.generate());
  await step("Applying new migrations to the local database", () => migrator.migrate(uri));
  await step("Preparing the platform's own tables", async () => {
    if (config.auth) await migrator.prepareAccess(uri, staticPoints);
    await migrator.prepareTables(uri);
  });
  return uri;
}

function gitSource(appDir: string): Record<string, string> {
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: appDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { DEPLOY_COMMIT: git("rev-parse", "HEAD"), DEPLOY_BRANCH: git("branch", "--show-current") };
  } catch {
    return {};
  }
}

const exists = (path: string) => access(path).then(() => true, () => false);
