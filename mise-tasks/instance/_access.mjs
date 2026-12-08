// Asks the instance for an agent key and keeps it in .env.secrets as PLATFORM_INSTANCE_KEY, beside
// PLATFORM_INSTANCE_URL; the key is never printed. Prints what the approving admin needs: the code and the link.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";

const [file, url, name = `${userInfo().username} on ${hostname().split(".")[0]}`] = process.argv.slice(2);
if (!url) throw new Error("usage: mise run instance:access -- <instance url> [agent name]");
const base = new URL(url).origin;
const response = await fetch(`${base}/agent/api/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
const answer = await response.json();
if (!response.ok) throw new Error(answer.error ?? `the instance answered ${response.status}`);

const keep = { PLATFORM_INSTANCE_URL: base, PLATFORM_INSTANCE_KEY: answer.key };
const lines = (existsSync(file) ? readFileSync(file, "utf8").split("\n") : []).filter((l) => l && !Object.keys(keep).some((k) => l.startsWith(`${k}=`)));
writeFileSync(file, [...lines, ...Object.entries(keep).map(([k, v]) => `${k}=${v}`)].join("\n") + "\n", { mode: 0o600 });
chmodSync(file, 0o600);

console.log(`Asked ${base} for access as "${name}"; the key is in ${file} and works once approved.`);
console.log(`Code: ${answer.code}`);
console.log(`Approve: ${answer.approve}`);
console.log(`The link lapses at ${answer.expires}.`);
