#!/usr/bin/env node
// Works a Platform Instance's agent API from any machine with Node 22 or later, no install needed.
//
//   node instance.mjs access <instance address> [agent name]
//   node instance.mjs api <GET|POST> <route> [json body]
//   node instance.mjs with-tokens [--in <dir>] [--minutes <n>] NAME=<worker>[:<cap>][@<owner from>] ... -- <command> [args]
//
// access asks the instance for an agent key and keeps it, never printed, in the key file: $PLATFORM_INSTANCE_FILE,
// or ~/.config/celsoft-platform/instance.env, readable only by you. It prints the code an admin types, and the
// link they open to approve it. The key does nothing until then, and the request lapses after 15 minutes.
//
// api calls /agent/api/<route> with the key and prints the instance's JSON answer, exiting 1 when the
// instance refuses the call or its answer has an error.
//
// with-tokens runs a command with short-lived API tokens the instance makes in each site's own database for
// a migration, each put in the command's environment as NAME and never printed, and revokes them all when
// the command ends; one outliving this process still expires on its own after --minutes (30 by default, at
// most 60). <cap> is manage by default for an app of the instance, read for a Worker outside it. @<owner
// from> names the site whose owner the instance brings over first, when the Worker has no owner yet. The
// command gets neither the instance's address nor its key.
//
// PLATFORM_INSTANCE_URL and PLATFORM_INSTANCE_KEY in the environment, set together, win over the key file.
// The key file's key goes only to the address kept with it: a PLATFORM_INSTANCE_URL naming another is
// refused. Every address is https, but for this machine's own.
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";

const USAGE = `usage:
  instance.mjs access <instance address> [agent name]
  instance.mjs api <GET|POST> <route> [json body]
  instance.mjs with-tokens [--in <dir>] [--minutes <n>] NAME=<worker>[:<cap>][@<owner from>] ... -- <command> [args]`;
const SEAL_LABEL = "platform migration token ";
const TOKEN_PREFIX = "pat_";
const SPEC = /^([A-Z][A-Z0-9_]*)=([a-z0-9][a-z0-9-]*)(?::([a-z]+))?(?:@([a-z0-9][a-z0-9-]*))?$/;
const KEYS = ["PLATFORM_INSTANCE_URL", "PLATFORM_INSTANCE_KEY"];

function fail(message, code = 64) {
  console.error(`instance: ${message}`);
  process.exit(code);
}

const keyFile = () => process.env.PLATFORM_INSTANCE_FILE || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "celsoft-platform", "instance.env");

function readKeyFile(file) {
  if (!existsSync(file)) return {};
  const found = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) found[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return found;
}

function instance() {
  const { PLATFORM_INSTANCE_URL: envUrl, PLATFORM_INSTANCE_KEY: envKey } = process.env;
  if (envKey) {
    if (!envUrl) fail("PLATFORM_INSTANCE_KEY is set without PLATFORM_INSTANCE_URL; set both, or neither to use the key file");
    return { url: origin(envUrl), key: envKey };
  }
  const file = keyFile();
  const saved = readKeyFile(file);
  if (!saved.PLATFORM_INSTANCE_KEY) fail(`no instance key in ${file}; run: instance.mjs access <instance address>`);
  if (!saved.PLATFORM_INSTANCE_URL) fail(`the key in ${file} has no instance address beside it, so it goes nowhere; add the line PLATFORM_INSTANCE_URL=https://<instance address> to that file, or ask for a new key: instance.mjs access <instance address>`);
  const url = origin(saved.PLATFORM_INSTANCE_URL, ` (in ${file}; ask for a new key: instance.mjs access <instance address>)`);
  if (envUrl && origin(envUrl) !== url) fail(`PLATFORM_INSTANCE_URL is ${origin(envUrl)}, but the key in ${file} is for ${url}, and goes nowhere else; unset PLATFORM_INSTANCE_URL, or run: instance.mjs access ${origin(envUrl)}`);
  return { url, key: saved.PLATFORM_INSTANCE_KEY };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// An instance's address as an origin, https unless it is this machine.
function origin(address, where = "") {
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`);
  } catch {
    fail(`not an address: ${address}${where}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) fail(`${url.origin} is not https; an instance's key goes only over https${where}`);
  return url.origin;
}

async function access([address, name]) {
  if (!address) fail(USAGE);
  const base = origin(address);
  const who = (name || `${userInfo().username} on ${hostname().split(".")[0]}`).replace(/[^\w .@-]+/g, "-").slice(0, 60);
  const response = await fetch(`${base}/agent/api/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: who }) });
  const answer = await response.json().catch(() => ({ error: `${base} answered ${response.status}; is it a Platform Instance?` }));
  if (!response.ok || answer.error) fail(answer.error ?? `the instance answered ${response.status}`, 1);

  const file = keyFile();
  const kept = Object.entries(readKeyFile(file)).filter(([k]) => !KEYS.includes(k));
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, [...kept, ["PLATFORM_INSTANCE_URL", base], ["PLATFORM_INSTANCE_KEY", answer.key]].map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);

  console.log(`Asked ${base} for access as "${who}"; the key is in ${file} and works once approved.`);
  console.log(`Code: ${answer.code} (the admin types it on the approval page, which never shows it)`);
  console.log(`Approve: ${answer.approve}`);
  console.log(`The link lapses at ${answer.expires}.`);
}

async function api([method, route, body]) {
  if (!["GET", "POST"].includes(method?.toUpperCase()) || !route) fail(USAGE);
  const { url, key } = instance();
  const response = await fetch(`${url}/agent/api/${route.replace(/^\/+/, "")}`, {
    method: method.toUpperCase(),
    headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body } : {}),
  });
  const text = await response.text();
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    fail(`the instance answered ${response.status}: ${text.slice(0, 200)}`, 1);
  }
  console.log(JSON.stringify(answer, null, 2));
  if (!response.ok || answer?.error) process.exit(1);
}

async function withTokens(argv) {
  const split = argv.indexOf("--");
  if (split < 0 || split === argv.length - 1) fail(USAGE);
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
  const { url, key } = instance();

  async function call(route, body) {
    const response = await fetch(`${url}/agent/api/${route}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = await response.json().catch(() => ({ error: `the instance answered ${response.status}` }));
    for (const line of answer.done ?? []) console.log(line);
    if (!response.ok || answer.error) throw new Error(answer.error ?? `the instance answered ${response.status}`);
    return answer;
  }

  // The instance seals each token to this key: its bytes XOR HMAC-SHA256 of the key over the token's id.
  const unseal = (id, sealed) => {
    const pad = createHmac("sha256", key).update(`${SEAL_LABEL}${id}`).digest();
    const bytes = Buffer.from(sealed, "base64url").map((b, i) => b ^ pad[i]);
    return `${TOKEN_PREFIX}${Buffer.from(bytes).toString("base64url")}`;
  };

  const made = [];
  async function revokeAll() {
    for (const { worker, id } of made.splice(0)) {
      console.log(`Revoking the token on ${worker}`);
      await call("migration-tokens/revoke", { worker, id }).catch((error) => console.error(`instance: could not revoke ${id} on ${worker} (${error.message}); it expires on its own`));
    }
  }

  const env = { ...process.env };
  let making;
  for (const k of [...KEYS, "PLATFORM_INSTANCE_FILE"]) delete env[k];
  try {
    for (const spec of specs) {
      making = spec.worker;
      console.log(`Making a token for ${spec.worker}, as ${spec.name}${spec.ownerFrom ? `, bringing its owner over from ${spec.ownerFrom} first if it has none` : ""}`);
      const vended = await call("migration-tokens", { worker: spec.worker, ...(spec.cap ? { cap: spec.cap } : {}), ...(spec.ownerFrom ? { ownerFrom: spec.ownerFrom } : {}), ...(minutes ? { minutes } : {}) });
      made.push({ worker: vended.worker, id: vended.id });
      env[spec.name] = unseal(vended.id, vended.sealed);
    }
  } catch (error) {
    console.error(`instance: no token for ${making}: ${error.message}`);
    await revokeAll();
    process.exit(1);
  }

  const child = spawn(command, args, { cwd: dir, env, stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  const code = await new Promise((done) => {
    child.on("error", (error) => (console.error(`instance: ${error.message}`), done(127)));
    child.on("exit", (status, signal) => done(status ?? (signal ? 128 : 1)));
  });
  await revokeAll();
  process.exit(code);
}

const [sub, ...rest] = process.argv.slice(2);
const commands = { access, api, "with-tokens": withTokens };
if (!commands[sub]) fail(USAGE);
await commands[sub](rest);
