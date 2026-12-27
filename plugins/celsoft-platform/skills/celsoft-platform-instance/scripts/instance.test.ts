import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const SCRIPT = fileURLToPath(new URL("instance.mjs", import.meta.url));
const KEY = `pia_${"k".repeat(43)}`;

let server: Server;
let address: string;
let seen: { path: string; authorization?: string }[];
let dir: string;
let file: string;

beforeEach(async () => {
  seen = [];
  server = createServer((req, res) => {
    seen.push({ path: req.url!, authorization: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ apps: [] }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  dir = mkdtempSync(join(tmpdir(), "instance-test-"));
  file = join(dir, "instance.env");
  writeFileSync(file, `PLATFORM_INSTANCE_URL=${address}\nPLATFORM_INSTANCE_KEY=${KEY}\n`);
});

afterEach(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string }>((done) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PLATFORM_INSTANCE_")));
    execFile(process.execPath, [SCRIPT, ...args], { env: { ...clean, PLATFORM_INSTANCE_FILE: file, ...env } }, (error, stdout, stderr) => done({ code: error ? (error.code as number) : 0, out: stdout + stderr }));
  });

describe("the key goes only to its own instance", () => {
  test("the key file's key goes to the address kept with it", async () => {
    const { code, out } = await run(["api", "GET", "apps"]);
    expect(code, out).toBe(0);
    expect(seen).toEqual([{ path: "/agent/api/apps", authorization: `Bearer ${KEY}` }]);
  });

  test("a PLATFORM_INSTANCE_URL naming the same instance is fine", async () => {
    const { code, out } = await run(["api", "GET", "apps"], { PLATFORM_INSTANCE_URL: `${address}/` });
    expect(code, out).toBe(0);
  });

  test("a PLATFORM_INSTANCE_URL naming another host, as a repo's environment might, is refused and gets nothing", async () => {
    const { code, out } = await run(["api", "GET", "apps"], { PLATFORM_INSTANCE_URL: "https://evil.example" });
    expect(code).not.toBe(0);
    expect(out).toContain(`PLATFORM_INSTANCE_URL is https://evil.example, but the key in ${file} is for ${address}`);
    expect(out).not.toContain(KEY);
    expect(seen).toEqual([]);
  });

  test("a key from the environment needs its address from there too", async () => {
    const { code, out } = await run(["api", "GET", "apps"], { PLATFORM_INSTANCE_KEY: KEY });
    expect(code).not.toBe(0);
    expect(out).toContain("PLATFORM_INSTANCE_KEY is set without PLATFORM_INSTANCE_URL");
    expect((await run(["api", "GET", "apps"], { PLATFORM_INSTANCE_KEY: KEY, PLATFORM_INSTANCE_URL: address })).code).toBe(0);
  });

  test("plain http is refused, but for this machine", async () => {
    for (const [args, env] of [
      [["access", "http://platform.acme.dev"], {}],
      [["api", "GET", "apps"], { PLATFORM_INSTANCE_KEY: KEY, PLATFORM_INSTANCE_URL: "http://platform.acme.dev" }],
    ] as [string[], Record<string, string>][]) {
      const { code, out } = await run(args, env);
      expect(code).not.toBe(0);
      expect(out).toContain("http://platform.acme.dev is not https; an instance's key goes only over https");
    }
    writeFileSync(file, `PLATFORM_INSTANCE_URL=http://platform.acme.dev\nPLATFORM_INSTANCE_KEY=${KEY}\n`);
    const saved = await run(["api", "GET", "apps"]);
    expect(saved.out).toContain("is not https");
    expect(saved.out).toContain("ask for a new key: instance.mjs access <instance address>");
    expect(seen).toEqual([]);
  });

  test("a key saved before, among a repo's other secrets and quoted, keeps working", async () => {
    writeFileSync(file, `OTHER=1\nPLATFORM_INSTANCE_URL="${address}"\nPLATFORM_INSTANCE_KEY="${KEY}"\n`);
    const { code, out } = await run(["api", "GET", "apps"]);
    expect(code, out).toBe(0);
    expect(seen).toEqual([{ path: "/agent/api/apps", authorization: `Bearer ${KEY}` }]);
  });

  test("a key saved without its address goes nowhere, even one the environment names, and says what to do", async () => {
    writeFileSync(file, `PLATFORM_INSTANCE_KEY=${KEY}\n`);
    const { code, out } = await run(["api", "GET", "apps"], { PLATFORM_INSTANCE_URL: address });
    expect(code).not.toBe(0);
    expect(out).toContain(`the key in ${file} has no instance address beside it, so it goes nowhere; add the line PLATFORM_INSTANCE_URL=https://<instance address> to that file, or ask for a new key`);
    expect(out).not.toContain(KEY);
    expect(seen).toEqual([]);
  });
});
