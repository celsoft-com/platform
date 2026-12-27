import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { freshDatabase, world } from "../../test/database.js";
import { defineApp } from "./index.js";

// Workers read a Cookie header as UTF-8 and Node as one character a byte, so what a browser sends for
// a cookie named with a U+2000 can only be tried in the Workers runtime, with the bytes themselves.
const { db, pool, url } = await freshDatabase();
const w = world(db, pool);
const vars = { DB: { connectionString: url }, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret", AUTH_SIGNUP: "open", APP_URL: "https://app.test", APP_NAME: "test", ACCESS: "on", EMAIL_MODE: "capture" as const };
const SESSION = "__Host-better-auth.session_token";

describe("cookies as a browser sends them, in the Workers runtime", () => {
  let dir: string;
  let server: ReturnType<typeof createTestHarness>;
  let address: URL;
  // The test Postgres listens on a Unix socket alone, which a Worker cannot open.
  const socket = join(new URL(url).searchParams.get("host")!, ".s.PGSQL.5432");
  const relay = createServer((client) => {
    const postgres = connect(socket);
    client.pipe(postgres).pipe(client);
    for (const end of [client, postgres]) end.on("error", () => (client.destroy(), postgres.destroy()));
  });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "cookies-worker-"));
    await mkdir(join(dir, "node_modules/@celsoft"), { recursive: true });
    const platform = join(import.meta.dirname, "../..");
    await symlink(platform, join(dir, "node_modules/@celsoft/platform"));
    for (const name of ["drizzle-orm", "pg", "zod"]) await symlink(await realpath(join(platform, "node_modules", name)), join(dir, "node_modules", name));
    const main = join(dir, "worker.js");
    await writeFile(
      main,
      `import { defineApp, endpoint } from "@celsoft/platform";
import { z } from "zod";
const app = defineApp((request) => new Response(request.headers.get("cookie")), {
  endpoints: { page: endpoint({ method: "GET", path: "/api/public/pages/:id", input: z.object({ id: z.string() }), output: z.object({ id: z.string() }), access: { point: "id", level: "read" } }, ({ id }) => ({ id })) },
});
export default { fetch: (request, env, ctx) => app.fetch(request, env, ctx) };`,
    );
    await new Promise<void>((listening) => relay.listen(0, "127.0.0.1", listening));
    const reached = `postgresql://postgres@127.0.0.1:${(relay.address() as AddressInfo).port}${new URL(url).pathname}`;
    server = createTestHarness({ root: dir, workers: [{ config: { name: "cookies", main, compatibility_date: "2026-01-01", compatibility_flags: ["nodejs_compat"], vars: { ...vars, DB: { connectionString: reached } } } }] });
    address = (await server.listen()).url;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    relay.close();
    await rm(dir, { recursive: true, force: true });
  });

  const send = (path: string, cookie: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      // Node writes a header one byte a character, so these are the UTF-8 bytes a browser writes.
      const bytes = Buffer.from(cookie, "utf8").toString("latin1");
      httpRequest(new URL(path, address), { headers: { cookie: bytes } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString("utf8") }));
      })
        .on("error", reject)
        .end();
    });

  const signUp = async () => {
    const app = defineApp(undefined, { pool: (connectionString) => new Pool({ connectionString, max: 1 }) });
    const email = `${randomUUID()}@example.com`;
    const response = await app.fetch(
      new Request("https://app.test/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: "https://app.test" }, body: JSON.stringify({ name: "Pat", email, password: "a-long-password-1" }) }),
      vars,
      { waitUntil: () => {} },
    );
    const token = response.headers.getSetCookie().find((c) => c.startsWith(`${SESSION}=`))!.split(";")[0]!.slice(SESSION.length + 1);
    return { email, token };
  };
  const caller = (cookie: string) => send("/api/platform/caller", cookie);

  const SPACES = { "U+00A0": "\u00a0", "U+2000": "\u2000", "U+3000": "\u3000", "U+FEFF": "\ufeff", "U+0085": "\u0085" };

  it.each(Object.entries(SPACES))("ignores a session whose name has %s around it, and keeps the real one beside it", async (_, space) => {
    const [me, attacker] = [await signUp(), await signUp()];
    const real = await caller(`${SESSION}=${me.token}`);
    expect(real.status).toBe(200);
    for (const name of [`${space}${SESSION}`, `${SESSION}${space}`, `${space}__Secure-better-auth.session_token`, `__Secure-better-auth.session_token${space}`]) {
      const planted = `${name}=${attacker.token}`;
      expect((await caller(planted)).status, name).toBe(401);
      expect(await caller(`${planted}; ${SESSION}=${me.token}`), name).toEqual(real);
      expect(await caller(`${SESSION}=${me.token}; ${planted}`), name).toEqual(real);
    }
  });

  it.each(Object.entries(SPACES))("ignores a link cookie whose name has %s around it, and keeps the real one beside it", async (_, space) => {
    const owner = await w.user();
    const page = `page-${randomUUID()}`;
    await w.as(owner).create(page);
    const { token } = await w.as(owner).link(page, "read");
    const name = "__Host-platform_link_abc";
    expect((await send(`/api/public/pages/${page}`, `${name}=${token}`)).status).toBe(200);
    for (const planted of [`${space}${name}`, `${name}${space}`, `${space}platform_link_abc`, `platform_link_abc${space}`]) {
      expect((await send(`/api/public/pages/${page}`, `${planted}=${token}`)).status, planted).toBe(404);
      expect((await send(`/api/public/pages/${page}`, `${planted}=junk; ${name}=${token}`)).status, planted).toBe(200);
    }
  });

  it("still takes a session and a link under their old names", async () => {
    const { token } = await signUp();
    expect((await caller(`__Secure-better-auth.session_token=${token}`)).status).toBe(200);
    const owner = await w.user();
    const page = `page-${randomUUID()}`;
    await w.as(owner).create(page);
    const link = await w.as(owner).link(page, "read");
    expect((await send(`/api/public/pages/${page}`, `platform_link_abc=${link.token}`)).status).toBe(200);
  });

  it("leaves an app's own cookies as they were sent, beside one it drops", async () => {
    expect((await send("/api/public/cookies", `sidebar:state=open; \u00a0${SESSION}=x; name=Zoë Ünal; a="b=c"; flag`)).body).toBe('sidebar:state=open; name=Zoë Ünal; a="b=c"; flag');
  });
});
