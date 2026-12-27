import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { freshDatabase } from "../../test/database.js";
import { applyStaticPoints } from "./access.js";
import { createUploadEndpoint, endpoint, holdUploads } from "./endpoints.js";
import { createFiles, memoryBucket, type FilesBucket } from "./files.js";
import { createHeldUploads, HeldFile, MAX_APP_HELD_BYTES, MAX_APP_HELD_FILES, MAX_HELD_BYTES, MAX_HELD_FILES } from "./held-uploads.js";
import { defineApp } from "./index.js";
import { serveMcp } from "./mcp-server.js";
import { upload } from "./upload.js";

// Uploads sent ahead of the call that uses them, through the Worker with Better Auth and Postgres.

const { db, pool, url } = await freshDatabase();
const ORIGIN = "https://app.test";
const seenEnv: unknown[] = [];
let failOn: string | undefined;

const endpoints = {
  publish: endpoint(
    { serve: ["api", "mcp"], method: "POST", path: "/api/publish", input: z.object({ folder: z.string(), files: z.array(upload({ maxBytes: 5_000_000 })).min(1).max(50) }), output: z.object({ paths: z.array(z.string()) }), access: { level: "write" } },
    async ({ folder, files }, a) => {
      seenEnv.push(a.env);
      for (const file of files) {
        if (file.name === failOn) throw new Error("the handler failed");
        await a.files.put(`${folder}/${file.name}`, file, file.type);
      }
      return { paths: files.map((f) => `${folder}/${f.name}`) };
    },
  ),
  picture: endpoint({ method: "POST", path: "/api/picture", input: z.object({ file: upload({ maxBytes: 100, types: ["image/*"] }) }), output: z.string(), access: { level: "create" } }, async ({ file }) => `${file.name} ${file.type} ${await file.text()}`),
  intoDoc: endpoint({ method: "POST", path: "/api/docs/:id/file", input: z.object({ id: z.string(), file: upload() }), output: z.string(), access: { point: "id", level: "write" } }, ({ file }) => file.name),
  read: endpoint({ method: "GET", path: "/api/file", input: z.object({ path: z.string() }), output: z.object({ found: z.boolean() }), access: { level: "read" } }, async ({ path }, a) => ({ found: (await a.files.get(path)) !== null })),
};
const app = defineApp((request, a) => a.files.response(new URL(request.url).pathname.slice("/api/public/".length)), {
  pool: (connectionString) => new Pool({ connectionString, max: 2 }),
  endpoints,
});

// An app whose every endpoint taking a file checks a point.
const pointed = defineApp(undefined, {
  pool: (connectionString) => new Pool({ connectionString, max: 2 }),
  endpoints: {
    toSite: endpoint({ method: "POST", path: "/api/site", input: z.object({ file: upload({ maxBytes: 100_000_000 }) }), output: z.string(), access: { point: () => "site", level: "write" } }, ({ file }) => file.name),
    toDoc: endpoint({ method: "POST", path: "/api/docs/:id", input: z.object({ id: z.string(), file: upload() }), output: z.string(), access: { point: "id", level: "delete" } }, ({ file }) => file.name),
  },
});

let held: FilesBucket;
let files: FilesBucket;
beforeEach(async () => {
  held = memoryBucket();
  files = memoryBucket();
  failOn = undefined;
  await pool.query("delete from platform_upload");
});

const heldKeys = async () => (await held.list({ prefix: "", delimiter: "" })).objects.map((o) => o.key);
const publicKeys = async () => (await files.list({ prefix: "", delimiter: "" })).objects.map((o) => o.key);
const uploadRows = async () => (await pool.query("select * from platform_upload")).rows;

const env = (extra: object = {}) => ({
  DB: { connectionString: url },
  UPLOADS: held,
  FILES: files,
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
  AUTH_SIGNUP: "open",
  APP_URL: ORIGIN,
  APP_NAME: "test",
  ACCESS: "on",
  AUTH_API_TOKENS: "on",
  EMAIL_MODE: "capture",
  ...extra,
});
const fetchApp = (request: Request, extra?: object) => app.fetch(request, env(extra) as never, { waitUntil: () => {} });

type Who = { cookie?: string; token?: string };
async function post(path: string, body: unknown, who: Who = {}, extra?: object, base = ORIGIN) {
  const headers: Record<string, string> = { "content-type": "application/json", origin: ORIGIN, ...(who.cookie && { cookie: who.cookie }), ...(who.token && { authorization: `Bearer ${who.token}` }) };
  const response = await fetchApp(new Request(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) }), extra);
  return { status: response.status, body: (await response.json()) as any, cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

async function person() {
  const signed = await post("/api/auth/sign-up/email", { name: "Pat", email: `${randomUUID()}@example.com`, password: "a-long-password-1" });
  return { cookie: signed.cookie, id: signed.body.user.id as string };
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const about = (name: string, type: string, bytes: Uint8Array | string) => ({ name, type, bytes: Buffer.byteLength(bytes as string), sha256: sha256(bytes) });
const create = (who: Who, list: object[], extra?: object) => post("/api/platform/uploads", { files: list }, who, extra);

// As `curl -T <file> "<url>"` sends it: a length, and no cookie, origin or type.
async function put(to: string, bytes: Uint8Array | string, options: { headers?: Record<string, string>; extra?: object } = {}) {
  const response = await fetchApp(new Request(to, { method: "PUT", headers: { "content-length": String(Buffer.byteLength(bytes as string)), ...options.headers }, body: bytes as BodyInit }), options.extra);
  return { status: response.status, body: (await response.json()) as any };
}

async function sent(who: Who, name: string, type: string, bytes: Uint8Array | string): Promise<string> {
  const { body } = await create(who, [about(name, type, bytes)]);
  expect((await put(body.uploads[0].url, bytes)).status).toBe(200);
  return body.uploads[0].upload;
}

const NOT_FOUND = "upload not found: it was never sent, was already used, or is over an hour old; create it again";
const later = (interval: string) => pool.query(`update platform_upload set created_at = created_at - interval '${interval}', taken_at = taken_at - interval '${interval}'`);

describe("Held uploads", () => {
  it("H1: ten files, 4.6 MB in all, go through create_upload, PUT and one call, and are served with their declared types", async () => {
    const p = await person();
    const kinds = [["m4a", "audio/mp4"], ["json", "application/json"], ["js", "text/javascript"]] as const;
    const ten = Array.from({ length: 10 }, (_, i) => {
      const [ext, type] = kinds[i % 3]!;
      return { name: `f${i}.${ext}`, type, bytes: randomBytes(i === 0 ? 2_200_000 : 267_000) };
    });
    const { status, body } = await create(p, ten.map((f) => about(f.name, f.type, f.bytes)));
    expect(status).toBe(200);
    expect(body.uploads.map((u: { name: string }) => u.name)).toEqual(ten.map((f) => f.name));
    for (const [i, u] of body.uploads.entries()) expect(await put(u.url, ten[i]!.bytes)).toEqual({ status: 200, body: { bytes: ten[i]!.bytes.length, sha256: sha256(ten[i]!.bytes) } });
    expect(await publicKeys()).toEqual([]);

    const published = await post("/api/publish", { folder: "a", files: body.uploads.map((u: { upload: string }) => ({ upload: u.upload })) }, p);
    expect(published).toMatchObject({ status: 200, body: { paths: ten.map((f) => `a/${f.name}`) } });
    for (const f of ten) {
      const served = await fetchApp(new Request(`${ORIGIN}/api/public/a/${f.name}`));
      expect(served.headers.get("content-type")).toBe(f.type);
      expect(sha256(new Uint8Array(await served.arrayBuffer()))).toBe(sha256(f.bytes));
    }
    expect(await heldKeys()).toEqual([]);
    expect(await uploadRows()).toEqual([]);
  });

  it("H2: a URL is on the app's address, carries 256 random bits apart from the id, and is stored only as a hash", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello")]);
    const [u] = body.uploads;
    const at = new URL(u.url);
    expect(at.origin + at.pathname).toBe(`${ORIGIN}/api/platform/uploads`);
    const secret = at.searchParams.get("secret")!;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(u.url).not.toContain(u.upload);
    const [row] = await uploadRows();
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row.secret_hash).toBe(sha256(secret));
    expect(new Date(u.expiresAt).getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(new Date(u.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  });

  it("H3: a second PUT, one after 15 minutes and one with a guessed secret get the same refusal and hold nothing", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello"), about("b.txt", "text/plain", "world")]);
    const [a, b] = body.uploads;
    expect((await put(a.url, "hello")).status).toBe(200);
    const again = await put(a.url, "hello");
    expect(again.status).toBe(404);
    expect(await put(`${ORIGIN}/api/platform/uploads?secret=${"0".repeat(64)}`, "hello")).toEqual(again);
    expect(await put(`${ORIGIN}/api/platform/uploads`, "hello")).toEqual(again);
    // The upload's id is no secret, and opens nothing.
    expect(await put(`${ORIGIN}/api/platform/uploads?secret=${b.upload}`, "world")).toEqual(again);
    await later("15 minutes");
    expect(await put(b.url, "world")).toEqual(again);
    expect(await heldKeys()).toEqual([a.upload]);
  });

  it("H4: other bytes of the same size, another size and no length are refused, hold nothing, and leave the URL for the right file", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello")]);
    const [u] = body.uploads;
    expect((await put(u.url, "jello")).status).toBe(422);
    expect(await put(u.url, "hello and more")).toMatchObject({ status: 413, body: { error: "this file is 14 bytes; the upload was created for 5 bytes" } });
    expect((await put(u.url, "hi")).status).toBe(400);
    // A length that lies about the bytes sent.
    expect((await put(u.url, "hello and more", { headers: { "content-length": "5" } })).status).toBe(422);
    const chunked = new Request(u.url, { method: "PUT", body: new Blob(["hello"]).stream(), duplex: "half" } as RequestInit);
    expect((await fetchApp(chunked)).status).toBe(411);
    expect(await heldKeys()).toEqual([]);
    expect((await post("/api/publish", { folder: "a", files: [{ upload: u.upload }] }, p)).status).toBe(404);
    expect((await put(u.url, "hello")).status).toBe(200);
  });

  it("H5: of two PUTs at once on one URL, one succeeds", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello")]);
    const statuses = await Promise.all(Array.from({ length: 5 }, async () => (await put(body.uploads[0].url, "hello")).status));
    expect(statuses.sort()).toEqual([200, 404, 404, 404, 404]);
  });

  it("H6: plain HTTP is refused for creating and sending, except in local dev", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello")]);
    const plain = body.uploads[0].url.replace("https:", "http:");
    expect((await put(plain, "hello")).status).toBe(403);
    expect((await post("/api/platform/uploads", { files: [about("a.txt", "text/plain", "x")] }, p, undefined, "http://app.test")).status).toBe(403);
    expect(await heldKeys()).toEqual([]);
    expect((await put(plain, "hello", { extra: { DEPLOY_TARGET: "dev" } })).status).toBe(200);
  });

  it("H7: only the user who created an upload can use it; anyone else gets the answer for an id that never existed", async () => {
    const [mine, theirs] = [await person(), await person()];
    const id = await sent(mine, "a.txt", "text/plain", "hello");
    const missing = await post("/api/publish", { folder: "a", files: [{ upload: randomUUID() }] }, theirs);
    expect(missing).toMatchObject({ status: 404, body: { error: NOT_FOUND } });
    expect(await post("/api/publish", { folder: "a", files: [{ upload: id }] }, theirs)).toEqual(missing);
    expect((await post("/api/publish", { folder: "a", files: [{ upload: id }] })).status).toBe(401);
    expect(await publicKeys()).toEqual([]);
    expect((await post("/api/publish", { folder: "a", files: [{ upload: id }] }, mine)).status).toBe(200);
  });

  it("H8: an id works once, for an hour, and a list with one that does not work uses none", async () => {
    const p = await person();
    const [a, b] = [await sent(p, "a.txt", "text/plain", "hello"), await sent(p, "b.txt", "text/plain", "world")];
    const publish = (...ids: string[]) => post("/api/publish", { folder: "x", files: ids.map((id) => ({ upload: id })) }, p);
    for (const refused of [await publish(a, randomUUID()), await publish(a, a)]) expect(refused).toMatchObject({ status: 404, body: { error: NOT_FOUND } });
    expect(await publicKeys()).toEqual([]);
    expect((await publish(a)).status).toBe(200);
    expect((await publish(a)).status).toBe(404);
    await later("1 hour");
    expect((await publish(b)).status).toBe(404);
    expect(await publicKeys()).toEqual(["x/a.txt"]);
  });

  it("H9: two calls at once with one id: one gets the file", async () => {
    const p = await person();
    const id = await sent(p, "a.txt", "text/plain", "hello");
    const statuses = await Promise.all(Array.from({ length: 4 }, async () => (await post("/api/publish", { folder: "x", files: [{ upload: id }] }, p)).status));
    expect(statuses.sort()).toEqual([200, 404, 404, 404]);
  });

  it("H10: the endpoint's own maxBytes, types and access apply to an id, and a refused or failed call leaves it to use again", async () => {
    const p = await person();
    const text = await sent(p, "a.txt", "text/plain", "hello");
    expect(await post("/api/picture", { file: { upload: text } }, p)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/not one of image/) } });
    const big = await sent(p, "big.png", "image/png", "x".repeat(101));
    expect(await post("/api/picture", { file: { upload: big } }, p)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/takes files up to 100 bytes/) } });
    expect((await post("/api/docs/not-mine/file", { file: { upload: text } }, p)).status).toBe(404);
    failOn = "a.txt";
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post("/api/publish", { folder: "x", files: [{ upload: text }] }, p)).status).toBe(500);
    failOn = undefined;
    expect((await heldKeys()).sort()).toEqual([text, big].sort());
    expect((await post("/api/publish", { folder: "x", files: [{ upload: text }] }, p)).status).toBe(200);
    expect(await heldKeys()).toEqual([big]);
  });

  it("H11: a token too weak to upload cannot create an upload, nor use one, and signed out nobody can", async () => {
    const p = await person();
    const token = async (cap: string) => (await post("/api/auth/api-key/create", { name: cap, password: "a-long-password-1", metadata: { cap } }, p)).body.key as string;
    const one = [about("a.txt", "text/plain", "hello")];
    expect((await create({ token: await token("read") }, one)).status).toBe(403);
    expect((await create({}, one)).status).toBe(401);
    expect(await uploadRows()).toEqual([]);
    const creator = { token: await token("create") };
    const id = await sent(creator, "a.txt", "text/plain", "hello");
    expect((await post("/api/publish", { folder: "x", files: [{ upload: id }] }, creator)).status).toBe(403);
    expect((await post("/api/publish", { folder: "x", files: [{ upload: id }] }, { token: await token("write") })).status).toBe(200);
  });

  it("H12: when every upload endpoint needs more than create, so does creating an upload", () => {
    const only = (level: "read" | "write") => createUploadEndpoint({ e: endpoint({ method: "POST", path: "/api/e", input: z.object({ file: upload() }), output: z.string(), access: { level } }, () => "") })!.access;
    expect(only("write")).toEqual({ level: "write" });
    expect(only("read")).toEqual({ level: "read" });
    expect(createUploadEndpoint({ read: endpoints.read })).toBeUndefined();
    const taking = (serve: ("api" | "mcp")[], level: "create" | "manage") => endpoint({ serve, description: "d", method: "POST", path: `/api/${level}`, input: z.object({ file: upload() }), output: z.string(), access: { level } }, () => "");
    // No API token reaches an endpoint only on MCP, so it opens nothing to a weak one.
    expect(createUploadEndpoint({ a: taking(["mcp"], "create"), b: taking(["api"], "manage") })).toMatchObject({ serve: ["api", "mcp"], access: { level: "manage" } });
    expect(createUploadEndpoint({ a: taking(["mcp"], "create") })).toMatchObject({ serve: ["mcp"], access: { level: "create" } });
    expect(() => createUploadEndpoint({ create_upload: endpoints.picture })).toThrow(/another name/);
  });

  it("H13: the type and name given to create_upload are kept, whatever the PUT says, and bad ones are refused", async () => {
    const p = await person();
    const { body } = await create(p, [about("icons/a.js", "Text/JavaScript", "1")]);
    expect((await put(body.uploads[0].url, "1", { headers: { "content-type": "text/plain", authorization: "Bearer nonsense" } })).status).toBe(200);
    await post("/api/publish", { folder: "x", files: [{ upload: body.uploads[0].upload }] }, p);
    expect((await files.get("x/icons/a.js"))!.httpMetadata).toEqual({ contentType: "text/javascript" });
    for (const bad of [{ type: "" }, { type: "text/html\r\nx: y" }, { type: "text/html\n;\na=b" }, { name: "" }, { name: "a\nb" }, { bytes: -1 }, { bytes: 1.5 }, { sha256: "abc" }]) {
      expect((await create(p, [{ ...about("a.txt", "text/plain", "x"), ...bad }])).status, JSON.stringify(bad)).toBe(400);
    }
    const { sha256: _, ...unhashed } = about("a.txt", "text/plain", "x");
    expect((await create(p, [unhashed])).status).toBe(400);
  });

  it("H13b: a file too large is refused in sizes people read, far over the limit and one byte over", async () => {
    const p = await person();
    const refused = async (bytes: number) => (await create(p, [{ ...about("big.mp4", "video/mp4", "x"), bytes }])).body.error;
    expect((await create(p, [{ ...about("a.txt", "text/plain", "x"), bytes: 10 * 1024 * 1024 + 1 }])).status).toBe(413);
    expect(await refused(140 * 1024 * 1024)).toBe("big.mp4 is 140 MB; this app takes files up to 10 MB");
    expect(await refused(10 * 1024 * 1024 + 1)).toBe("big.mp4 is 10 MB and 1 byte; this app takes files up to 10 MB");
  });

  it("H13c: the most files one call may name fit its body, past the 64 KB the platform's other routes take", async () => {
    const p = await person();
    const list = Array.from({ length: MAX_HELD_FILES }, (_, i) => about(`${"folder/".repeat(35)}${i}.txt`, "text/plain", "x"));
    expect(JSON.stringify({ files: list }).length).toBeGreaterThan(64 * 1024);
    const { status, body } = await create(p, list);
    expect(status).toBe(200);
    expect(body.uploads).toHaveLength(MAX_HELD_FILES);
  });

  it("H14: no route, app.files or app.env reaches a held file, and the URL answers nothing but a PUT", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello")]);
    const [u] = body.uploads;
    expect((await put(u.url, "hello")).status).toBe(200);
    for (const who of [{}, p]) {
      for (const method of ["GET", "HEAD", "POST", "PATCH", "DELETE"]) {
        const response = await fetchApp(new Request(u.url, { method, headers: { origin: ORIGIN, ...("cookie" in who && { cookie: who.cookie }) } }));
        expect(response.status, method).toBeGreaterThanOrEqual(400);
        expect(await response.text()).not.toContain("hello");
      }
      expect((await fetchApp(new Request(`${ORIGIN}/api/public/${u.upload}`, { headers: { ...("cookie" in who && { cookie: who.cookie }) } }))).status).toBe(404);
    }
    const found = await fetchApp(new Request(`${ORIGIN}/api/file?path=${u.upload}`, { headers: { cookie: p.cookie } }));
    expect(await found.json()).toEqual({ found: false });
    seenEnv.length = 0;
    await post("/api/publish", { folder: "x", files: [{ upload: u.upload }] }, p);
    expect(seenEnv[0]).toHaveProperty("FILES");
    expect(seenEnv[0]).not.toHaveProperty("UPLOADS");
  });

  it("H15: a user may have so many uploads and bytes waiting at once, others aside, and calls at once share the limit", async () => {
    const p = await person();
    const small = (n: number) => Array.from({ length: n }, (_, i) => about(`${i}`, "text/plain", "x"));
    expect((await create(p, small(MAX_HELD_FILES + 1))).status).toBe(400);
    const statuses = await Promise.all([1, 2, 3].map(async () => (await create(p, small(MAX_HELD_FILES - 50))).status));
    expect(statuses.sort()).toEqual([200, 429, 429]);
    expect((await create(p, small(51))).status).toBe(429);
    expect((await create(await person(), small(1))).status).toBe(200);
    const heavy = await person();
    await pool.query(`insert into platform_upload (id, user_id, origin, secret_hash, name, type, bytes, sha256) values (gen_random_uuid(), $1, $2, 'h', 'n', 'text/plain', $3, 's')`, [heavy.id, ORIGIN, MAX_HELD_BYTES]);
    expect((await create(heavy, small(1))).status).toBe(429);
    await later("15 minutes");
    expect((await create(heavy, small(1))).status).toBe(200);
  });

  it("H27: everyone together may have so many uploads and bytes waiting in one app, told without anyone's numbers", async () => {
    const one = [about("a", "text/plain", "x")];
    const waiting = (files: number, bytes: number, origin = ORIGIN) =>
      pool.query(`insert into platform_upload (id, user_id, origin, secret_hash, name, type, bytes, sha256) select gen_random_uuid(), gen_random_uuid(), $1, gen_random_uuid()::text, 'n', 'text/plain', $3, 's' from generate_series(1, $2)`, [origin, files, bytes]);
    const p = await person();
    await waiting(1, MAX_APP_HELD_BYTES, "https://pr-1.app.test");
    await waiting(1, MAX_APP_HELD_BYTES - 1);
    expect((await create(p, one)).status).toBe(200);
    expect(await create(p, one)).toMatchObject({ status: 429, body: { error: expect.stringMatching(/^this app has as many uploads waiting as it holds at once/) } });
    await later("15 minutes");
    expect((await create(p, one)).status).toBe(200);
    await waiting(MAX_APP_HELD_FILES - 2, 0);
    const statuses = await Promise.all([1, 2, 3].map(async () => (await create(await person(), one)).status));
    expect(statuses.sort()).toEqual([200, 429, 429]);
  });

  it("H28: when every endpoint taking a file checks a point, only someone with its level on some point can create an upload", async () => {
    await applyStaticPoints(db, { site: {}, elsewhere: {} });
    const ask = async (who: Who) => {
      const headers: Record<string, string> = { "content-type": "application/json", origin: ORIGIN, ...(who.cookie && { cookie: who.cookie }), ...(who.token && { authorization: `Bearer ${who.token}` }) };
      const response = await pointed.fetch(new Request(`${ORIGIN}/api/platform/uploads`, { method: "POST", headers, body: JSON.stringify({ files: [{ ...about("a.mp4", "video/mp4", "x"), bytes: 90_000_000 }] }) }), env() as never, { waitUntil: () => {} });
      return { status: response.status, body: (await response.json()) as any };
    };
    const grant = (user: string, point: string, level: number) => pool.query(`insert into access_grant (point_id, user_id, level) values ($1, $2, $3)`, [point, user, level]);
    const [none, reader, writer] = [await person(), await person(), await person()];
    await grant(reader.id, "site", 1);
    await grant(writer.id, "site", 3);
    for (const who of [none, reader]) expect(await ask(who)).toMatchObject({ status: 404, body: { error: "not found" } });
    expect(await uploadRows()).toEqual([]);
    expect((await ask(writer)).body.uploads).toHaveLength(1);
    const token = async (cap: string) => (await post("/api/auth/api-key/create", { name: cap, password: "a-long-password-1", metadata: { cap } }, writer)).body.key as string;
    expect((await ask({ token: await token("create") })).status).toBe(403);
    expect((await ask({ token: await token("write") })).status).toBe(200);
    await pool.query("delete from access_grant where user_id = $1", [writer.id]);
    expect((await ask(writer)).status).toBe(404);
  });

  it("H16: the next create_upload deletes what was not published within an hour, whoever sent it, but not what a call is using", async () => {
    const [p, q] = [await person(), await person()];
    const old = await sent(p, "old.txt", "text/plain", "old");
    const used = await sent(p, "used.txt", "text/plain", "used");
    await later("1 hour");
    await pool.query("update platform_upload set taken_at = now() where id = $1", [used]);
    const fresh = await sent(p, "new.txt", "text/plain", "new");
    expect((await heldKeys()).sort()).toEqual([used, fresh].sort());
    await later("1 hour");
    await create(q, [about("a", "text/plain", "x")]);
    expect(await heldKeys()).toEqual([]);
    expect((await uploadRows()).map((r) => r.user_id)).toEqual([q.id]);
    expect(old).toBeTruthy();
  });

  it("H17: an upload made on one address, such as prod, does nothing on another whose database is a copy", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello"), about("b.txt", "text/plain", "world")]);
    const [a, b] = body.uploads;
    expect((await put(a.url, "hello")).status).toBe(200);
    const preview = { APP_URL: "https://pr-1.app.test", UPLOADS: memoryBucket() };
    expect((await put(b.url, "world", { extra: preview })).status).toBe(404);
    const cookies = { cookie: p.cookie };
    expect((await post("/api/publish", { folder: "x", files: [{ upload: a.upload }] }, cookies, preview)).status).toBe(404);
  });

  it("H18: without the bucket the app works as before, with no create_upload", async () => {
    const p = await person();
    const none = { UPLOADS: undefined };
    expect((await create(p, [about("a.txt", "text/plain", "x")], none)).status).toBe(404);
    expect((await put(`${ORIGIN}/api/platform/uploads?secret=${"0".repeat(64)}`, "x", { extra: none })).status).toBeGreaterThanOrEqual(400);
    expect((await post("/api/publish", { folder: "x", files: [{ upload: randomUUID() }] }, p, none)).status).toBe(404);
    const form = new FormData();
    form.set("folder", "x");
    form.append("files[0]", new File(["one"], "one.txt", { type: "text/plain" }));
    form.append("files[1]", new File(["two"], "two.txt", { type: "text/plain" }));
    expect((await fetchApp(new Request(`${ORIGIN}/api/publish`, { method: "POST", headers: { origin: ORIGIN, cookie: p.cookie }, body: form }), none)).status).toBe(200);
    expect(await publicKeys()).toEqual(["x/one.txt", "x/two.txt"]);
    const document = async (extra?: object) => Object.keys(((await (await fetchApp(new Request(`${ORIGIN}/api/platform/openapi.json`, { headers: { cookie: p.cookie } }), extra)).json()) as { paths: object }).paths);
    expect(await document(none)).not.toContain("/api/platform/uploads");
    expect(await document()).toContain("/api/platform/uploads");
  });

  it("H19: a PUT spends its address's rate limit, and its secret is in no log", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello")]);
    const keys: string[] = [];
    const refuse = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
    expect((await put(body.uploads[0].url, "hello", { headers: { "cf-connecting-ip": "1.2.3.4" }, extra: { API_LIMIT: refuse } })).status).toBe(429);
    expect(keys).toEqual(["address 1.2.3.4"]);
    const logged: unknown[] = [];
    for (const level of ["log", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => void logged.push(...args));
    vi.spyOn(Math, "random").mockReturnValue(0);
    held.put = async () => Promise.reject(new Error("storage is down"));
    await expect(put(body.uploads[0].url, "hello", { extra: { TRACE: "sample" } })).rejects.toThrow("storage is down");
    held = memoryBucket();
    expect((await put(body.uploads[0].url, "hello", { extra: { TRACE: "sample" } })).status).toBe(200);
    vi.restoreAllMocks();
    expect(logged.length).toBeGreaterThan(0);
    expect(String(logged)).not.toContain(new URL(body.uploads[0].url).searchParams.get("secret"));
  });

  it("H20: a held copy that cannot be deleted after publishing stays unusable, and the call still succeeds", async () => {
    const p = await person();
    const id = await sent(p, "a.txt", "text/plain", "hello");
    const remove = held.delete;
    held.delete = async () => Promise.reject(new Error("storage is down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post("/api/publish", { folder: "x", files: [{ upload: id }] }, p)).status).toBe(200);
    held.delete = remove;
    expect((await post("/api/publish", { folder: "y", files: [{ upload: id }] }, p)).status).toBe(404);
  });

  it("H26: a PUT whose storing failed after the bucket had the file leaves nothing held", async () => {
    const p = await person();
    const { body } = await create(p, [about("a.txt", "text/plain", "hello")]);
    const store = held.put;
    held.put = async (...args) => {
      await store.apply(held, args);
      throw new Error("the answer was lost");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(put(body.uploads[0].url, "hello")).rejects.toThrow("the answer was lost");
    held.put = store;
    expect(await heldKeys()).toEqual([]);
    expect((await put(body.uploads[0].url, "hello")).status).toBe(200);
  });

  it("H21: an empty file goes the same way", async () => {
    const p = await person();
    const id = await sent(p, "empty.txt", "text/plain", "");
    expect((await post("/api/publish", { folder: "x", files: [{ upload: id }] }, p)).status).toBe(200);
    expect((await files.get("x/empty.txt"))!.size).toBe(0);
  });
});

describe("Held uploads over MCP", () => {
  const as = (userId: string, withBucket = true) => {
    const caller = { session: async () => ({ user: { id: userId } }), files: createFiles({ FILES: files }), env: {} };
    if (withBucket) holdUploads(caller, createHeldUploads({ db: () => db, bucket: held, origin: ORIGIN, secure: true }, async () => userId));
    const tools = withBucket ? { ...endpoints, create_upload: createUploadEndpoint(endpoints)! } : endpoints;
    return async (method: string, params: object = {}) => {
      const request = new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      return ((await (await serveMcp(request, caller as never, "test", tools as never)).json()) as { result: any }).result;
    };
  };

  it("H22: create_upload is a tool beside the app's, whose file fields take base64 or an id, mixed in one list", async () => {
    const p = await person();
    const mcp = as(p.id);
    const { tools } = await mcp("tools/list");
    expect(tools.map((t: { name: string }) => t.name)).toEqual(["publish", "create_upload"]);
    const shown = tools[0].inputSchema.properties.files;
    expect(shown).toMatchObject({ type: "array", minItems: 1, maxItems: 50 });
    expect(shown.items.anyOf.map((o: { properties: object }) => Object.keys(o.properties))).toEqual([["name", "type", "base64"], ["upload"]]);
    expect(tools[1].description).toMatch(/curl -T/);

    const made = await mcp("tools/call", { name: "create_upload", arguments: { files: [about("big.mp4", "video/mp4", "film")] } });
    const [u] = JSON.parse(made.content[0].text).uploads;
    expect((await put(u.url, "film")).status).toBe(200);
    const published = await mcp("tools/call", { name: "publish", arguments: { folder: "v", files: [{ upload: u.upload }, { name: "a.txt", type: "text/plain", base64: btoa("small") }] } });
    expect(published.isError).toBeFalsy();
    expect(await publicKeys()).toEqual(["v/a.txt", "v/big.mp4"]);
    const again = await mcp("tools/call", { name: "publish", arguments: { folder: "v", files: [{ upload: u.upload }] } });
    expect(again).toMatchObject({ isError: true, content: [{ text: NOT_FOUND }] });
  });

  it("H23: without the bucket the tools are as before, and an id is not offered", async () => {
    const { tools } = await as(randomUUID(), false)("tools/list");
    expect(tools.map((t: { name: string }) => t.name)).toEqual(["publish"]);
    expect(Object.keys(tools[0].inputSchema.properties.files.items.properties)).toEqual(["name", "type", "base64"]);
  });
});

describe("HeldFile", () => {
  const bytes = new TextEncoder().encode("0123456789");
  let reads: [number, number][];
  const file = () => new HeldFile({ name: "n.txt", type: "text/plain", lastModified: 5 }, bytes.length, async (offset, length) => (reads.push([offset, length]), new Response(bytes.slice(offset, offset + length)).body!));
  beforeEach(() => void (reads = []));

  it("H24: is a File that reads its bytes only when asked, slices included", async () => {
    const f = file();
    expect(f).toBeInstanceOf(File);
    expect([f.name, f.type, f.size, f.lastModified]).toEqual(["n.txt", "text/plain", 10, 5]);
    expect(reads).toEqual([]);
    expect(await f.text()).toBe("0123456789");
    expect(await f.bytes()).toEqual(bytes);
    expect(new Uint8Array(await f.arrayBuffer())).toEqual(bytes);
    reads = [];
    for (const [from, to] of [[2, 5], [-3, undefined], [8, 99], [5, 2], [undefined, -8]] as const) expect(await f.slice(from, to).text()).toBe(new Blob([bytes]).slice(from, to).size === 0 ? "" : await new Blob([bytes]).slice(from, to).text());
    expect(await f.slice(2, 8).slice(1, 3).text()).toBe("34");
    expect(reads[0]).toEqual([2, 3]);
  });

  it("H25: a failed read is the reader's error, and nothing takes it as text", async () => {
    const gone = new HeldFile({ name: "n", type: "", lastModified: 0 }, 3, async () => Promise.reject(new Error("no longer held")));
    await expect(gone.text()).rejects.toThrow();
    expect(() => `${file() as unknown as string}`).toThrow(/file.stream\(\)/);
  });
});
