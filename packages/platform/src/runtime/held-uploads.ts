import { sql } from "drizzle-orm";
import { z } from "zod";
import { hashToken } from "./access.js";
import { EndpointError } from "./endpoint-error.js";
import type { FilesBucket } from "./files.js";
import { rows, type Db } from "./shared.js";
import { size, sizeBeside } from "./size.js";

// Files on their way to an endpoint, for a sender that cannot put them in the call itself, such as
// an AI client's shell. A signed-in user creates an upload and gets an id and a one-use URL; the
// file is sent to the URL and held in a bucket of its own; the same user then passes the id where
// the endpoint takes a file. Nothing here ever answers with a held file: only the endpoint's own
// handler, called by the user who created the upload, reads it.

export const UPLOADS_PATH = "/api/platform/uploads";
export const CREATE_UPLOAD = "create_upload";

// What one user may hold at once, sent or still to be sent.
export const MAX_HELD_FILES = 200;
export const MAX_HELD_BYTES = 1024 * 1024 * 1024;
// What everyone together may hold at once in one app, so more accounts never mean more storage.
export const MAX_APP_HELD_FILES = 10 * MAX_HELD_FILES;
export const MAX_APP_HELD_BYTES = 10 * MAX_HELD_BYTES;

const SEND_WITHIN = sql`interval '15 minutes'`;
const USE_WITHIN = sql`interval '1 hour'`;
const SEND_WITHIN_MS = 15 * 60_000;
// R2 deletes at most this many objects in one call.
const CLEAN_AT_ONCE = 1000;

export const UPLOAD_STATEMENTS = [
  // `origin` is the address of the app the upload was made on: a preview's database is a copy of
  // prod's, and an upload made on one never works on the other.
  sql`create table if not exists platform_upload (
    id uuid primary key, user_id uuid not null, origin text not null, secret_hash text not null unique,
    name text not null, type text not null, bytes bigint not null, sha256 text not null,
    created_at timestamptz not null default now(), receiving_at timestamptz, held_at timestamptz, taken_at timestamptz)`,
  sql`create index if not exists platform_upload_user_idx on platform_upload (user_id)`,
  sql`create index if not exists platform_upload_created_idx on platform_upload (created_at)`,
];

// The bucket as the deployed Worker's entry took it out of the bindings; tests pass it as one.
let kept: FilesBucket | undefined;
export const keepUploadsBucket = (bucket: FilesBucket | undefined) => void (kept = bucket);
export const uploadsBucket = (bindings: { UPLOADS?: FilesBucket }) => kept ?? bindings.UPLOADS;

// Too late to be sent or used. One being used keeps its file until its call is long over.
const EXPIRED = sql`(coalesce(taken_at, created_at) <= now() - ${USE_WITHIN} or (receiving_at is null and created_at <= now() - ${SEND_WITHIN}))`;

const MEDIA_TYPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+([ \t]*;[ \t]*[\w!#$&^.+-]+=("[\w !#$&^.+-]*"|[\w!#$&^.+-]+))*$/;

export const NewUpload = z.object({
  name: z.string().min(1).max(255).regex(/^\P{Cc}+$/u, "has control characters").describe("The file's name, or its path below the place it goes, such as icons/a.png"),
  type: z.string().max(255).regex(MEDIA_TYPE, "is a media type such as text/javascript").describe("Its media type, such as video/mp4 or text/javascript; the file is stored and served as this"),
  bytes: z.int().min(0).describe("Its exact size in bytes"),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, "is 64 hex digits").describe("Its SHA-256 in hex, as `shasum -a 256 <file>` prints it"),
});
export type NewUpload = z.output<typeof NewUpload>;

export const CreatedUpload = z.object({
  upload: z.string().describe("The id to pass as { upload } where a tool takes a file"),
  name: z.string(),
  url: z.string().describe("Where to send the file, once"),
  expiresAt: z.string().describe("When the URL stops working"),
});
export type CreatedUpload = z.output<typeof CreatedUpload>;

// The files a call was given by id. They stay the caller's until `done`, which deletes the held
// copies; `release` gives them back, so a call that failed can be made again.
export interface Taken {
  files: ReadonlyMap<string, File>;
  done(): Promise<void>;
  release(): Promise<void>;
}

export interface HeldUploads {
  create(files: readonly NewUpload[], maxBytes: number): Promise<CreatedUpload[]>;
  take(ids: readonly string[]): Promise<Taken>;
}

// Where uploads are held and the request they came with; `origin` is the app's own address.
export interface HeldUploadsPlace {
  db: () => Db;
  bucket: FilesBucket;
  origin: string;
  // Whether the request came over HTTPS, or needs not to, as in local dev.
  secure: boolean;
}

// The same answer whether an id never existed, is another user's, was used or has expired, so
// it tells nobody anything about an upload that is not theirs to use.
const noUpload = () => new EndpointError(404, "upload not found: it was never sent, was already used, or is over an hour old; create it again");
const noUrl = () => new EndpointError(404, "upload URL not found: it was already used or has expired; create the upload again");
const plainHttp = () => new EndpointError(403, "uploads need HTTPS");

const uuids = (ids: readonly string[]) => sql`${sql.param([...ids])}::uuid[]`;

export function createHeldUploads({ db, bucket, origin, secure }: HeldUploadsPlace, caller: () => Promise<string | null>): HeldUploads {
  return {
    async create(files, maxBytes) {
      if (!secure) throw plainHttp();
      const userId = await caller();
      if (!userId) throw new EndpointError(401, "sign in first");
      const big = files.find((f) => f.bytes > maxBytes);
      if (big) throw new EndpointError(413, `${big.name} is ${sizeBeside(big.bytes, maxBytes)}; this app takes files up to ${size(maxBytes)}`);
      await clean(db(), bucket);
      const made = await Promise.all(
        files.map(async (file) => {
          const secret = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
          return { ...file, id: crypto.randomUUID(), secret, hash: await hashToken(secret) };
        }),
      );
      const total = files.reduce((sum, f) => sum + f.bytes, 0);
      await db().transaction(async (tx) => {
        // The app's calls take turns, so two at once cannot both fit under a limit.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`platform_upload ${origin}`}, 0))`);
        const [held] = await rows<{ files: string; bytes: string; app_files: string; app_bytes: string }>(
          tx,
          sql`select count(*) filter (where user_id = ${userId}) as files, coalesce(sum(bytes) filter (where user_id = ${userId}), 0) as bytes,
              count(*) as app_files, coalesce(sum(bytes), 0) as app_bytes
            from platform_upload where origin = ${origin} and not ${EXPIRED}`,
        );
        if (Number(held!.files) + files.length > MAX_HELD_FILES || Number(held!.bytes) + total > MAX_HELD_BYTES) {
          throw new EndpointError(429, `you may have ${MAX_HELD_FILES} uploads and ${size(MAX_HELD_BYTES)} waiting at once, and have ${held!.files} and ${sizeBeside(Number(held!.bytes), MAX_HELD_BYTES)}, with ${files.length} and ${size(total)} more asked for; use those, or wait up to an hour for them to expire`);
        }
        if (Number(held!.app_files) + files.length > MAX_APP_HELD_FILES || Number(held!.app_bytes) + total > MAX_APP_HELD_BYTES) {
          throw new EndpointError(429, "this app has as many uploads waiting as it holds at once, from everyone together; try again within the hour, as they are used or expire");
        }
        const values = made.map((u) => sql`(${u.id}, ${userId}, ${origin}, ${u.hash}, ${u.name}, ${u.type.toLowerCase()}, ${u.bytes}, ${u.sha256.toLowerCase()})`);
        await tx.execute(sql`insert into platform_upload (id, user_id, origin, secret_hash, name, type, bytes, sha256) values ${sql.join(values, sql`, `)}`);
      });
      const expiresAt = new Date(Date.now() + SEND_WITHIN_MS).toISOString();
      return made.map((u) => ({ upload: u.id, name: u.name, url: `${origin}${UPLOADS_PATH}?secret=${u.secret}`, expiresAt }));
    },

    async take(ids) {
      const userId = await caller();
      if (!userId) throw noUpload();
      const release = () => settle("giving an upload back", () => db().execute(sql`update platform_upload set taken_at = null where id = any(${uuids(taken.map((u) => u.id))})`));
      const taken = await rows<{ id: string; name: string; type: string; bytes: string; created_at: string | Date }>(
        db(),
        sql`update platform_upload set taken_at = now()
          where id = any(${uuids(ids)}) and user_id = ${userId} and origin = ${origin} and held_at is not null and taken_at is null and created_at > now() - ${USE_WITHIN}
          returning id, name, type, bytes, created_at`,
      );
      // Fewer than asked for means one is not usable, or was named twice.
      if (taken.length < ids.length) {
        if (taken.length > 0) await release();
        throw noUpload();
      }
      return {
        files: new Map(taken.map((u) => [u.id, new HeldFile({ name: u.name, type: u.type, lastModified: new Date(u.created_at).getTime() }, Number(u.bytes), (offset, length) => read(bucket, u.id, offset, length))])),
        // What cannot be deleted now stays unusable, and the next create_upload after an hour or the
        // bucket's own expiry deletes it, so the call that used it still succeeds.
        done: () => settle("deleting a used upload", () => discard(db(), bucket, taken.map((u) => u.id))),
        release,
      };
    },
  };
}

async function settle(what: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    console.error(`${what} failed`, error);
  }
}

// Files first, so a row is never gone while its file is still held.
async function discard(db: Db, bucket: FilesBucket, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await bucket.delete(ids);
  await db.execute(sql`delete from platform_upload where id = any(${uuids(ids)})`);
}

const clean = (db: Db, bucket: FilesBucket) =>
  settle("deleting expired uploads", async () => {
    const expired = await rows<{ id: string }>(db, sql`select id from platform_upload where ${EXPIRED} order by created_at limit ${CLEAN_AT_ONCE}`);
    await discard(db, bucket, expired.map((u) => u.id));
  });

// Answers a PUT of a file to an upload's URL. The URL's secret is the only credential, so no
// session, token or cookie is read, and what the sender says of the file, its Content-Type
// included, is ignored: the file must be the one the upload was created for. Its length is checked
// before a byte is read, and the bucket itself refuses other bytes, by their SHA-256, as they stream in.
export async function receiveUpload(request: Request, url: URL, { db, bucket, origin, secure }: HeldUploadsPlace): Promise<Response> {
  if (!secure) throw plainHttp();
  const secret = url.searchParams.get("secret") ?? "";
  if (!/^[0-9a-f]{64}$/.test(secret)) throw noUrl();
  const [upload] = await rows<{ id: string; bytes: string; sha256: string }>(
    db(),
    sql`update platform_upload set receiving_at = now()
      where secret_hash = ${await hashToken(secret)} and origin = ${origin} and receiving_at is null and created_at > now() - ${SEND_WITHIN}
      returning id, bytes, sha256`,
  );
  if (!upload) throw noUrl();
  const bytes = Number(upload.bytes);
  let sent = false;
  try {
    const length = request.headers.get("content-length");
    if (length === null && request.body) throw new EndpointError(411, "send the file with its Content-Length, as `curl -T <file>` does");
    if (Number(length ?? 0) !== bytes) throw new EndpointError(Number(length) > bytes ? 413 : 400, `this file is ${sizeBeside(Number(length ?? 0), bytes)}; the upload was created for ${size(bytes)}`);
    sent = true;
    try {
      await bucket.put(upload.id, request.body ?? "", { sha256: upload.sha256 });
    } catch (error) {
      if (!/sha-?256|checksum/i.test(String(error))) throw error;
      throw new EndpointError(422, "this file's SHA-256 is not the one the upload was created with");
    }
    const held = await rows(db(), sql`update platform_upload set held_at = now() where id = ${upload.id} and not ${EXPIRED} returning id`);
    if (held.length === 0) throw noUrl();
  } catch (error) {
    // The file goes before the URL works again, so a failure here never deletes a later try's file,
    // and even when storing it failed, since the bucket may have stored it and lost the answer.
    await settle("undoing a refused upload", async () => {
      if (sent) await bucket.delete(upload.id);
      await db().execute(sql`update platform_upload set receiving_at = null, held_at = null where id = ${upload.id}`);
    });
    throw error;
  }
  return Response.json({ bytes, sha256: upload.sha256 }, { headers: { "cache-control": "no-store" } });
}

async function read(bucket: FilesBucket, id: string, offset: number, length: number): Promise<ReadableStream> {
  const object = await bucket.get(id, { range: { offset, length } });
  if (!object) throw new Error("this upload is no longer held; read a file before its endpoint returns");
  return object.body;
}

type Read = (offset: number, length: number) => Promise<ReadableStream>;

// A File whose bytes stay in the bucket until read, so a 100 MB one never fills the Worker's
// memory: it passes `instanceof File` and every File method works. It holds no bytes of its own, so
// the runtime's natives, such as `new Response(file)`, cannot take it; they throw rather than send
// something else, and are given `file.stream()` instead. `app.files.put` takes it as it is.
export class HeldFile implements File {
  readonly name: string;
  readonly type: string;
  readonly lastModified: number;
  readonly size: number;
  readonly webkitRelativePath = "";
  readonly #read: Read;

  constructor(about: { name: string; type: string; lastModified: number }, size: number, read: Read) {
    this.name = about.name;
    this.type = about.type;
    this.lastModified = about.lastModified;
    this.size = size;
    this.#read = read;
  }

  stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    // R2 stores only a stream whose length it knows, which Workers' FixedLengthStream carries.
    const Fixed = (globalThis as { FixedLengthStream?: new (length: number) => TransformStream }).FixedLengthStream;
    const { readable, writable } = Fixed ? new Fixed(this.size) : new TransformStream();
    const sent = this.size === 0 ? writable.close() : this.#read(0, this.size).then((body) => body.pipeTo(writable));
    // A failed read reaches whoever reads the stream, as its error.
    sent.catch((error: unknown) => writable.abort(error).catch(() => {}));
    return readable;
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return new Response(this.stream()).arrayBuffer();
  }

  async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await this.arrayBuffer());
  }

  text(): Promise<string> {
    return new Response(this.stream()).text();
  }

  slice(start = 0, end = this.size, type = ""): Blob {
    const at = (n: number) => (n < 0 ? Math.max(this.size + n, 0) : Math.min(n, this.size));
    const from = at(start);
    return new HeldFile({ name: this.name, type, lastModified: this.lastModified }, Math.max(at(end) - from, 0), (offset, length) => this.#read(from + offset, length));
  }

  get [Symbol.toStringTag](): string {
    return "File";
  }

  [Symbol.toPrimitive](): never {
    throw new TypeError("this file is read from storage as it is used, so it cannot be passed on whole here; pass file.stream(), or await file.arrayBuffer() for a small one");
  }
}
Object.setPrototypeOf(HeldFile.prototype, File.prototype);
