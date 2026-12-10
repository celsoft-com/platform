#!/usr/bin/env node
// Runs a command with short-lived API tokens a Platform Instance makes for a migration, then revokes them.
//
//   node _with-tokens.mjs [--in <dir>] [--minutes <n>] NAME=<worker>[:<cap>][@<owner from>] ... -- <command> [args]
//
// Each NAME=... asks the instance (POST /agent/api/migration-tokens) for a token for that Worker: an app
// of the instance, or a Worker outside it, capped at <cap>: manage by default for an app, read for a Worker outside. @<owner from>
// names the site whose owner the instance brings over first, when the Worker has no owner yet. The
// instance answers each token sealed to this agent's key; it is opened here and put in the command's
// environment as NAME, never printed. The command gets neither the instance's address nor its key.
// Every token is revoked when the command ends, however it ends, and expires on its own after
// --minutes (30 by default, at most 60) if this process dies first.
//
// PLATFORM_INSTANCE_URL and PLATFORM_INSTANCE_KEY come from the environment (a managed script run by
// Coordinator's hub) or from the .env.secrets beside this repo's mise.toml (mise run instance:access).
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SEAL_LABEL = "platform migration token ";
const TOKEN_PREFIX = "pat_";
const SPEC = /^([A-Z][A-Z0-9_]*)=([a-z0-9][a-z0-9-]*)(?::([a-z]+))?(?:@([a-z0-9][a-z0-9-]*))?$/;

function fail(message) {
  console.error(`with-tokens: ${message}`);
  process.exit(64);
}

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
if (split < 0 || split === argv.length - 1) fail("usage: [--in <dir>] [--minutes <n>] NAME=<worker>[:<cap>][@<owner from>] ... -- <command> [args]");
let dir = process.cwd();
let minutes;
const specs = [];
for (let i = 0; i < split; i++) {
  const arg = argv[i];
  if (arg === "--in") dir = argv[++i];
  else if (arg === "--minutes") minutes = Number(argv[++i]);
  else {
    const m = SPEC.exec(arg);
    if (!m) fail(`not NAME=<worker>[:<cap>][@<owner from>]: ${arg}`);
    specs.push({ name: m[1], worker: m[2], cap: m[3], ownerFrom: m[4] });
  }
}
const [command, ...args] = argv.slice(split + 1);

const secrets = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), ".env.secrets");
if (!process.env.PLATFORM_INSTANCE_KEY && existsSync(secrets)) process.loadEnvFile(secrets);
const { PLATFORM_INSTANCE_URL: instance, PLATFORM_INSTANCE_KEY: key } = process.env;
if (!instance || !key) fail("PLATFORM_INSTANCE_URL and PLATFORM_INSTANCE_KEY are not set");

async function call(route, body) {
  const response = await fetch(`${instance}/agent/api/${route}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({ error: `the instance answered ${response.status}` }));
  for (const line of answer.done ?? []) console.log(line);
  if (answer.error) throw new Error(answer.error);
  return answer;
}

const unseal = (id, sealed) => {
  const pad = createHmac("sha256", key).update(`${SEAL_LABEL}${id}`).digest();
  const bytes = Buffer.from(sealed, "base64url").map((b, i) => b ^ pad[i]);
  return `${TOKEN_PREFIX}${Buffer.from(bytes).toString("base64url")}`;
};

const made = [];
async function revokeAll() {
  for (const { worker, id } of made.splice(0)) await call("migration-tokens/revoke", { worker, id }).catch((error) => console.error(`with-tokens: could not revoke ${id} on ${worker} (${error.message}); it expires on its own`));
}

const env = { ...process.env };
delete env.PLATFORM_INSTANCE_URL;
delete env.PLATFORM_INSTANCE_KEY;
try {
  for (const spec of specs) {
    const vended = await call("migration-tokens", { worker: spec.worker, ...(spec.cap ? { cap: spec.cap } : {}), ...(spec.ownerFrom ? { ownerFrom: spec.ownerFrom } : {}), ...(minutes ? { minutes } : {}) });
    made.push({ worker: vended.worker, id: vended.id });
    env[spec.name] = unseal(vended.id, vended.sealed);
  }
} catch (error) {
  console.error(`with-tokens: ${error.message}`);
  await revokeAll();
  process.exit(1);
}

const child = spawn(command, args, { cwd: dir, env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
const code = await new Promise((done) => {
  child.on("error", (error) => (console.error(`with-tokens: ${error.message}`), done(127)));
  child.on("exit", (status, signal) => done(status ?? (signal ? 128 : 1)));
});
await revokeAll();
process.exit(code);
