import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const DEV_VARS_FILE = ".dev.vars";
export const VARS_FILE = ".env";

export function parseDotenv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, name, raw] = match;
    const value = /^(['"])(.*)\1$/.exec(raw!)?.[2] ?? raw!;
    if (value) values[name!] = value;
  }
  return values;
}

// The app's own secrets for `platform dev`, from wrangler's local secrets file beside platform.jsonc.
export async function loadDevVars(appDir: string): Promise<Record<string, string>> {
  return parseDotenv(await readFile(join(appDir, DEV_VARS_FILE), "utf8").catch(() => ""));
}

// Non-secret values platform.jsonc references as ${NAME}: the nearest .env, where the
// environment wins.
export async function loadVars(startDir: string, names: string[], env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  return { ...(await findEnvFile(startDir, VARS_FILE)), ...pick(env, names) };
}

function pick(env: NodeJS.ProcessEnv, names: string[]): Record<string, string> {
  return Object.fromEntries(names.filter((name) => env[name]).map((name) => [name, env[name]!]));
}

async function findEnvFile(dir: string, name: string): Promise<Record<string, string>> {
  for (let current = dir; ; current = dirname(current)) {
    try {
      return parseDotenv(await readFile(join(current, name), "utf8"));
    } catch {
      if (dirname(current) === current) return {};
    }
  }
}
