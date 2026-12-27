// The celsoft-platform-instance skill: every instance serves the copy the plugin ships, and the skill
// stays in step with the instance's code, SETUP.md and design.md.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { SKILL_SOURCES, skillAssets } from "../skill-assets.ts";
import { APP_PERMISSIONS, PERMISSIONS, SETUP_PERMISSIONS } from "./cloudflare.ts";
import { InstanceSettings } from "./client/settings.ts";
import { INSTANCE_RUNS } from "./instance-runs.ts";
import { TOOLS } from "./mcp.ts";
import { MemoryApps } from "./memory-apps.ts";
import { handle, type Context } from "./routes.ts";
import { SKILL_ASSETS } from "./skill.ts";
import { SETUP_TOKEN_URL, TOKEN_URL } from "./token-links.ts";

const root = new URL("../../../", import.meta.url);
const read = (path: string | URL) => readFileSync(typeof path === "string" ? new URL(path, root) : path, "utf8");
const SKILL_DIR = "plugins/celsoft-platform/skills/celsoft-platform-instance/";
const skill = read(`${SKILL_DIR}SKILL.md`);
const script = fileURLToPath(new URL(`${SKILL_DIR}scripts/instance.mjs`, root));
const HOST = "platform.acme.workers.dev";

// What the pages' build puts in dist/, from the build's own plugin.
function built(): Map<string, string> {
  const files = new Map<string, string>();
  const hook = skillAssets().generateBundle as (this: unknown) => void;
  hook.call({ emitFile: ({ fileName, source }: { fileName: string; source: Buffer }) => files.set(fileName, source.toString("utf8")) });
  return files;
}

function serve(files: Map<string, string>) {
  const ctx = {
    store: { get: async () => undefined, change: async () => undefined },
    self: { host: HOST, version: "v", deployedAt: "" },
    secrets: {},
    apps: new MemoryApps(),
    fetcher: fetch,
    assets: { fetch: async (request: Request) => (files.has(new URL(request.url).pathname.slice(1)) ? new Response(files.get(new URL(request.url).pathname.slice(1))) : new Response("Not found", { status: 404 })) },
  } as unknown as Context;
  return async (path: string) => {
    const response = await handle(new Request(`https://${HOST}${path}`), ctx);
    return { status: response.status, type: response.headers.get("content-type") ?? "", body: await response.text() };
  };
}

describe("served by every instance", () => {
  test("the pages' build copies the skill and its script from the plugin unchanged", () => {
    const files = built();
    expect([...files.keys()].sort()).toEqual(Object.values(SKILL_ASSETS).sort());
    for (const [path, source] of Object.entries(SKILL_SOURCES)) expect(files.get(path)).toBe(read(source));
  });

  test("/skill.md is the shipped skill with the instance's own address filled in", async () => {
    const answer = await serve(built())("/skill.md");
    expect(answer.status).toBe(200);
    expect(answer.type).toContain("text/markdown");
    expect(answer.body).toBe(skill.replaceAll("<instance>", HOST));
    expect(answer.body).not.toContain("<instance>");
  });

  test("the skill never has Claude fetch it, or its script, from an instance", () => {
    expect(skill).not.toMatch(/curl[^\n]*<instance>\/skill/);
    expect(skill).not.toContain("~/.claude/skills");
    expect(skill).toContain("/plugin install celsoft-platform");
  });

  test("/skill/instance.mjs is the shipped script", async () => {
    expect((await serve(built())("/skill/instance.mjs")).body).toBe(readFileSync(script, "utf8"));
  });

  test("/llms.txt points at the skill, its script and the docs", async () => {
    const answer = await serve(built())("/llms.txt");
    expect(answer.type).toContain("text/plain");
    for (const link of [`https://${HOST}/skill.md`, `https://${HOST}/skill/instance.mjs`]) expect(answer.body).toContain(link);
    expect(answer.body).toContain(`SHA-256 ${createHash("sha256").update(readFileSync(script)).digest("hex")}`);
    for (const link of answer.body.match(/https:\/\/github\.com\/celsoft-com\/platform\/blob\/main\/[^)]+/g)!) expect(resolves(link), link).toBe(true);
  });
});

// A link to this repo on GitHub names a file here, and a heading in it when it has an anchor.
function resolves(link: string): boolean {
  const [path, anchor] = link.replace("https://github.com/celsoft-com/platform/blob/main/", "").split("#");
  if (!existsSync(new URL(path!, root))) return false;
  if (!anchor) return true;
  const slugs = read(path!).split("\n").filter((l) => l.startsWith("#")).map((l) => l.replace(/^#+\s*/, "").toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"));
  return slugs.includes(anchor);
}

const section = (text: string, heading: string) => text.split(/\n(?=#+ )/).find((s) => s.startsWith(`## ${heading}`) || s.startsWith(`### ${heading}`)) ?? "";
const labels = (text: string) => [...text.matchAll(/^\d+\. (\*\*[^*]+:\*\*)/gm)].map((m) => m[1]!);

describe("in step with the instance", () => {
  test("its frontmatter parses for any agent, and the plugin names it", () => {
    expect(skill).toMatch(/^---\nname: celsoft-platform-instance\ndescription: "[^"]+"\n---\n/);
    const plugin = JSON.parse(read("plugins/celsoft-platform/.claude-plugin/plugin.json"));
    const market = JSON.parse(read(".claude-plugin/marketplace.json"));
    expect(market.plugins).toEqual([expect.objectContaining({ name: plugin.name, source: "./plugins/celsoft-platform" })]);
    expect(skill).toContain(`/plugin install ${plugin.name} --marketplace celsoft-com/platform`);
    expect(skill).toContain(`/plugin install ${plugin.name}@${market.name}`);
  });

  test("its Create token links are the ones the instance's pages open, and it names every permission", () => {
    for (const link of [SETUP_TOKEN_URL, TOKEN_URL]) expect(skill).toContain(`(${link})`);
    for (const permission of [...Object.values(PERMISSIONS), ...Object.values(SETUP_PERMISSIONS), ...Object.values(APP_PERMISSIONS)]) expect(skill.replace(/\s+/g, " ")).toContain(permission);
  });

  test("every plan and price SETUP.md names is in it", () => {
    const need = section(read("SETUP.md"), "You need").replace(/\s+/g, " ");
    const facts = [...need.matchAll(/\$[\d.]+(?: a month)?|about \d+ builds a month|up to \d+ people|Workers Paid|Zero Trust Free|GitHub Free|Resend Free/g)].map((m) => m[0]);
    expect(facts.length).toBeGreaterThan(5);
    const flat = skill.replace(/\s+/g, " ");
    for (const fact of facts) expect(flat, fact).toContain(fact);
  });

  test("every case SETUP.md's Getting back in and Keep it safe name is in it", () => {
    for (const heading of ["Getting back in", "Keep it safe"]) {
      const theirs = labels(section(read("SETUP.md"), heading));
      expect(theirs.length).toBeGreaterThan(1);
      for (const label of theirs) expect(section(skill, heading), label).toContain(label);
    }
  });

  test("every link resolves: this repo's files and headings, and well-formed outside addresses", () => {
    const links = [...skill.matchAll(/\]\((https?:[^)\s]+)\)/g)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(10);
    for (const link of links) {
      expect(() => new URL(link), link).not.toThrow();
      if (link.startsWith("https://github.com/celsoft-com/platform/blob/")) expect(resolves(link), link).toBe(true);
    }
  });

  test("every agent route it names is one the instance answers, and every route an agent may use is named", () => {
    const routes = [...section(skill, "API").matchAll(/^\| `(GET|POST) ([^`]+)`/gm)].map((m) => `${m[1]} ${m[2]}`);
    const used = [...skill.matchAll(/api (GET|POST) ([\w/<>-]+)/g)].map((m) => `${m[1]} ${m[2]}`);
    for (const route of used) expect(routes, route).toContain(route);

    const code = (file: string) => read(`apps/instance/src/${file}`);
    const appActions = [...code("app-routes.ts").matchAll(/case "(\w+)":/g)].map((m) => m[1]);
    const sourceActions = [...code("source-routes.ts").matchAll(/case "(\w+)":/g)].map((m) => m[1]);
    const answered = new Set([
      "GET state",
      "GET apps",
      ...[...code("app-routes.ts").matchAll(/route === "(\w+)" && post/g)].map((m) => `POST apps/${m[1]}`),
      "GET apps/<name>",
      ...appActions.map((a) => `POST apps/<name>/${a}`),
      ...INSTANCE_RUNS.flatMap((kind) => [`GET ${kind}`, `POST ${kind}`]),
      "GET runs",
      "GET runs/<id>",
      "GET keys",
      "GET sources",
      "GET sources/<name>",
      "GET sources/<name>/changes",
      ...[...code("source-routes.ts").matchAll(/route === "(\w+)"\) return adopts/g)].map((m) => `POST sources/${m[1]}`),
      ...sourceActions.map((a) => `POST sources/<name>/${a}`),
      ...[...code("routes.ts").matchAll(/route === "([\w/-]+)"/g)].map((m) => m[1]).filter((r) => ["migration-tokens", "migration-tokens/revoke", "retire"].includes(r!)).map((r) => `POST ${r}`),
    ]);
    // Secrets, an owner's new password among them, pass only from a person to the app's page, and GitHub's return is finished by the Sources page.
    const unnamed = new Set(["POST apps/<name>/secret", "POST apps/<name>/owner", "POST sources/authorized"]);
    for (const route of routes) expect(answered, route).toContain(route);
    for (const route of answered) if (!unnamed.has(route)) expect(routes, route).toContain(route);
  });

  test("every connector tool is in its Tools table, with the route it calls and who is shown it", () => {
    const rows = [...section(skill, "Tools").matchAll(/^\| `(\w+)`[^|]*\| `(GET|POST) ([^`]+)` \| ([\w ]+) \|$/gm)];
    const roles = { everyone: ["super", "platform", "app"], "platform admins": ["super", "platform"], "super admin": ["super"] } as Record<string, string[]>;
    expect(rows.map((r) => r[1]).sort()).toEqual(Object.keys(TOOLS).sort());
    for (const [, tool, method, route, who] of rows) {
      const [m, r] = TOOLS[tool!]!.route({ name: "<name>", run: "<id>" });
      expect(`${m} ${decodeURIComponent(r)}`, tool).toBe(`${method} ${route}`);
      expect(TOOLS[tool!]!.roles, tool).toEqual(roles[who!]);
    }
  });

  test("every settings page it links is a category of the instance's Settings", () => {
    const named = section(skill, "Pages").match(/Settings: ([\w, ]+) \|/)![1]!.split(", ");
    expect(named.sort()).toEqual(Object.keys(InstanceSettings.shape).sort());
    for (const [, category] of skill.matchAll(/\/admin\/settings\/(\w+)/g)) expect(Object.keys(InstanceSettings.shape)).toContain(category);
  });

  test("every script command it names is one the script runs", () => {
    const commands = [...skill.matchAll(/node scripts\/instance\.mjs (\w[\w-]*)/g)].map((m) => m[1]);
    expect(new Set(commands)).toEqual(new Set(["access", "api", "with-tokens"]));
    const usage = readFileSync(script, "utf8");
    for (const command of commands) expect(usage).toContain(`instance.mjs ${command}`);
  });
});

describe("its script", () => {
  const run = (args: string[], env: Record<string, string>) =>
    new Promise<{ code: number; out: string }>((done) => execFile(process.execPath, [script, ...args], { env: { PATH: process.env.PATH!, ...env } }, (error, stdout, stderr) => done({ code: error ? (error.code as number) : 0, out: stdout + stderr })));

  test("asks for access, keeps the key only in its file, and calls the agent API with it", async () => {
    const KEY = `pia_${"q".repeat(43)}`;
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/agent/api/request") res.end(JSON.stringify({ key: KEY, code: "QF7-K2M", approve: `https://${HOST}/admin/agents/abc`, expires: "soon" }));
      else res.end(JSON.stringify({ viewer: { email: "ann@example.com", role: "super", agent: "claude" } }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const file = join(mkdtempSync(join(tmpdir(), "instance-key-")), "nested", "instance.env");

    const asked = await run(["access", address, "claude on test"], { PLATFORM_INSTANCE_FILE: file });
    expect(asked.code, asked.out).toBe(0);
    expect(asked.out).toContain("Code: QF7-K2M");
    expect(asked.out).toContain(`Approve: https://${HOST}/admin/agents/abc`);
    expect(asked.out).not.toContain(KEY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(read(new URL(`file://${file}`))).toBe(`PLATFORM_INSTANCE_URL=${address}\nPLATFORM_INSTANCE_KEY=${KEY}\n`);

    const state = await run(["api", "GET", "state"], { PLATFORM_INSTANCE_FILE: file });
    server.close();
    expect(state.code, state.out).toBe(0);
    expect(JSON.parse(state.out).viewer.role).toBe("super");
    expect(state.out).not.toContain(KEY);
    expect(seen).toEqual(["POST /agent/api/request ", `GET /agent/api/state Bearer ${KEY}`]);
  });

  test("exits 1 on a refusal or an answer with an error, still printing it", async () => {
    const server = createServer((req, res) => {
      const [status, answer] = { "/agent/api/apps/no-such-app": [404, { error: "No such app." }], "/agent/api/odd": [200, { error: "Not done." }], "/agent/api/apps": [200, { apps: [] }] }[req.url!] as [number, object];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const env = { PLATFORM_INSTANCE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, PLATFORM_INSTANCE_KEY: "pia_test" };
    const refused = await run(["api", "GET", "apps/no-such-app"], env);
    const failed = await run(["api", "GET", "odd"], env);
    const fine = await run(["api", "GET", "apps"], env);
    server.close();
    expect([refused.code, failed.code, fine.code]).toEqual([1, 1, 0]);
    expect(JSON.parse(refused.out)).toEqual({ error: "No such app." });
    expect(JSON.parse(failed.out)).toEqual({ error: "Not done." });
  });

  test("says how to connect when it has no key", async () => {
    const none = await run(["api", "GET", "state"], { PLATFORM_INSTANCE_FILE: join(tmpdir(), "no-such-instance.env") });
    expect(none.code).toBe(64);
    expect(none.out).toContain("run: instance.mjs access <instance address>");
  });
});
