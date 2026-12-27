import { z } from "zod";
import { EndpointError } from "./endpoint-error.js";
import { MAX_HELD_FILES, type HeldUploads } from "./held-uploads.js";
import { size, sizeBeside } from "./size.js";

// The most one upload may be: a Worker's request body limit on Cloudflare's free and Pro plans.
export const MAX_UPLOAD = 100 * 1024 * 1024;
export const DEFAULT_UPLOAD = 10 * 1024 * 1024;
// AI clients send a file inside a JSON tool call, as base64, so they get smaller files.
export const MAX_MCP_UPLOAD = 5 * 1024 * 1024;

export interface UploadOptions {
  // Bytes; 10 MB by default, at most 100 MB.
  maxBytes?: number;
  // Media types such as "image/png" or "image/*"; any type by default.
  types?: readonly string[];
}

type Limits = Required<UploadOptions>;

// Keyed by upload()'s own check, not its schema: Zod makes a new schema for each chained call, such
// as .describe() or .refine(), and every one carries the check along.
const uploads = new WeakMap<object, Limits>();

const allowed = (types: readonly string[], type: string) => types.length === 0 || types.some((t) => (t.endsWith("/*") ? type.startsWith(t.slice(0, -1)) : type === t));

// A file input field: the handler gets a `File`, checked against `maxBytes` and `types` before it
// runs, however it was sent. Over the API it arrives as multipart/form-data, which the generated
// client and testApp send for a File passed to `call`; over MCP as `{ name, type, base64 }`, up to
// 5 MB; and over either as `{ upload }`, the id of one sent through create_upload.
// `z.array(upload())` is a list of files, sent any of those ways.
export function upload(options: UploadOptions = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_UPLOAD;
  const types = options.types ?? [];
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_UPLOAD) throw new Error(`upload's maxBytes is a whole number of bytes from 1 to ${MAX_UPLOAD} (100 MB); got ${maxBytes}`);
  const schema = z.file().superRefine((file, ctx) => {
    if (file.size > maxBytes) ctx.addIssue({ code: "custom", message: `the file is ${sizeBeside(file.size, maxBytes)}; this takes files up to ${size(maxBytes)}` });
    if (!allowed(types, file.type)) ctx.addIssue({ code: "custom", message: `the file's type ${JSON.stringify(file.type)} is not one of ${types.join(", ")}` });
  });
  uploads.set(schema.def.checks!.at(-1)!, { maxBytes, types });
  return schema;
}

interface Def {
  type: string;
  checks?: object[];
  // What .optional(), .default() and the other wrappers wrap.
  innerType?: z.ZodType;
  // What .transform() and .pipe() start from.
  in?: z.ZodType;
  // What z.array() lists.
  element?: z.ZodType;
}

interface UploadField {
  limits: Limits;
  nullable: boolean;
  description?: string;
  // For a list of files: how many it takes, as its own .min(), .max() and .length() say.
  list?: { min: number; max: number };
}

// The upload(), or list of them, a field was built from, through any calls chained on it; undefined
// for other fields.
function uploadField(schema: z.ZodType): UploadField | undefined {
  const def = schema.def as unknown as Def;
  const limits = def.checks?.map((check) => uploads.get(check)).find((l) => l !== undefined);
  if (limits) return { limits, nullable: false, description: schema.description };
  if (def.type === "array") {
    const file = uploadField(def.element!);
    if (!file || file.list) return undefined;
    // Each length check says its bound as `minimum`, `maximum` or, for .length(), `length`.
    const lengths = (def.checks ?? []).map((check) => (check as { _zod: { def: { minimum?: number; maximum?: number; length?: number } } })._zod.def);
    const min = Math.max(0, ...lengths.map((l) => l.minimum ?? l.length ?? 0));
    const max = Math.min(MAX_HELD_FILES, ...lengths.map((l) => l.maximum ?? l.length ?? MAX_HELD_FILES));
    return { limits: file.limits, nullable: false, description: schema.description, list: { min, max } };
  }
  const inner = def.innerType ?? (def.type === "pipe" ? def.in : undefined);
  const found = inner && uploadField(inner);
  return found && { ...found, nullable: found.nullable || def.type === "nullable", description: schema.description ?? found.description };
}

function uploadFieldsOf(input: z.ZodType): [string, UploadField][] {
  const shape = (input as { shape?: Record<string, z.ZodType> }).shape ?? {};
  return Object.entries(shape).flatMap(([name, schema]): [string, UploadField][] => {
    const field = uploadField(schema);
    return field ? [[name, field]] : [];
  });
}

export const takesFiles = (input: z.ZodType): boolean => uploadFieldsOf(input).length > 0;

// The largest file any of the input's upload fields takes; 0 without one.
export const largestFile = (input: z.ZodType): number => Math.max(0, ...uploadFieldsOf(input).map(([, f]) => f.limits.maxBytes));

// The most a request body to an endpoint may be, or undefined when it takes no files: its files,
// which together are at most what a Worker's request may hold, plus room for its other fields. A
// larger body is refused before it is read.
export function bodyLimit(input: z.ZodType): number | undefined {
  const fields = uploadFieldsOf(input);
  if (fields.length === 0) return undefined;
  return fields.reduce((sum, [, { limits, list }]) => sum + (list ? Math.max(limits.maxBytes, Math.min(limits.maxBytes * list.max, MAX_UPLOAD)) : limits.maxBytes), 0) + 1024 * 1024;
}

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

// A file sent ahead with create_upload, by its id.
const HeldId = z.object({ upload: z.uuid() });

// The input as it is sent, with each upload field replaced by `file`'s schema for what stands for a
// file there. The input's own refinements are left to openFiles, since they expect a `File`.
function asSent(input: z.ZodType, file: (field: UploadField) => { schema: z.ZodType; description?: string }): z.ZodType {
  const fields = uploadFieldsOf(input);
  if (fields.length === 0) return input;
  const { def, shape } = input as z.ZodObject;
  const sent = fields.map(([name, field]) => {
    const { schema, description } = file(field);
    const listed = field.list ? z.array(schema).min(field.list.min).max(field.list.max) : schema;
    const orNull = field.nullable ? listed.nullable() : listed;
    const optional = (shape[name] as z.ZodType)._zod.optin !== undefined;
    const whole = optional ? orNull.optional() : orNull;
    return [name, description === undefined ? whole : whole.describe(description)];
  });
  return new z.ZodObject({ ...def, shape: { ...shape, ...Object.fromEntries(sent) }, checks: [] });
}

// What the API takes: a file in a multipart body, or the id of one sent ahead.
export const apiInput = (input: z.ZodType): z.ZodType => asSent(input, ({ description }) => ({ schema: z.union([z.file(), HeldId]), description }));

// The input schema an MCP client sees: each file is `{ name, type, base64 }` or, when the app holds
// uploads (`held`), `{ upload }`.
export const mcpInput = (input: z.ZodType, held = false): z.ZodType =>
  asSent(input, ({ limits, list, description }) => {
    const max = Math.min(limits.maxBytes, MAX_MCP_UPLOAD);
    const base64 = z.object({ name: z.string().min(1).max(255), type: z.string().max(255).default(""), base64: z.string().max(base64Length(max)) });
    const each = held ? `as base64 up to ${size(max)}, or as { upload }, the id create_upload gave for one sent to its URL, up to ${size(limits.maxBytes)}` : `as base64, up to ${size(max)}`;
    const what = list ? `files, each ${each}` : `a file, ${each}`;
    return { schema: held ? z.union([base64, HeldId]) : base64, description: description ? `${description} (${what})` : what };
  });

export interface Opened {
  input: unknown;
  // The endpoint succeeded, so files it was given by id are deleted from where they were held.
  done(): Promise<void>;
  // It failed, so they can be used again.
  release(): Promise<void>;
}

const nothing = async () => {};

// Turns the files of a call, already parsed as apiInput or mcpInput, into the `File`s the handler
// gets, each then parsed by the endpoint's own field schema, so upload() alone holds the checks
// however a file was sent; only the MCP cap is here.
export async function openFiles(input: z.ZodType, sent: unknown, held?: HeldUploads): Promise<Opened> {
  const fields = uploadFieldsOf(input);
  if (fields.length === 0) return { input: sent, done: nothing, release: nothing };
  const args = sent as Record<string, unknown>;
  const ids = fields.flatMap(([name]) => [args[name]].flat()).flatMap((file) => (isHeldId(file) ? [file.upload] : []));
  if (ids.length > 0 && !held) throw new EndpointError(404, "this app holds no uploads; send the file itself");
  const taken = ids.length > 0 ? await held!.take(ids) : { files: new Map<string, File>(), done: nothing, release: nothing };
  try {
    const open = (name: string, limits: Limits, file: unknown) => (isHeldId(file) ? taken.files.get(file.upload) : isBase64(file) ? decode(name, limits, file) : file);
    const files = fields.map(([name, { limits }]) => {
      const value = args[name];
      return [name, Array.isArray(value) ? value.map((file, i) => open(`${name}.${i}`, limits, file)) : open(name, limits, value)] as const;
    });
    // The other fields are parsed already, and parsing them again would transform them twice.
    const { def, shape } = input as z.ZodObject;
    const uploadNames = new Set(fields.map(([name]) => name));
    const unparsed = new z.ZodObject({ ...def, shape: Object.fromEntries(Object.entries(shape).map(([name, schema]) => [name, uploadNames.has(name) ? schema : z.any().optional()])) });
    const parsed = await unparsed.safeParseAsync({ ...args, ...Object.fromEntries(files.filter(([, file]) => file !== undefined)) });
    if (!parsed.success) throw new EndpointError(400, parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "));
    return { input: parsed.data, done: taken.done, release: taken.release };
  } catch (error) {
    await taken.release();
    throw error;
  }
}

interface Base64File {
  name: string;
  type: string;
  base64: string;
}

const isHeldId = (file: unknown): file is { upload: string } => typeof file === "object" && file !== null && !(file instanceof File) && "upload" in file;
const isBase64 = (file: unknown): file is Base64File => typeof file === "object" && file !== null && !(file instanceof File) && "base64" in file;

function decode(name: string, limits: Limits, sent: Base64File): File {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(sent.base64), (c) => c.charCodeAt(0));
  } catch {
    throw new EndpointError(400, `${name}: base64 is not valid`);
  }
  const file = new File([bytes as BlobPart], sent.name, { type: sent.type });
  if (file.size > MAX_MCP_UPLOAD && limits.maxBytes > MAX_MCP_UPLOAD) throw new EndpointError(413, `${name}: the file is ${sizeBeside(file.size, MAX_MCP_UPLOAD)}; over MCP this takes files up to ${size(MAX_MCP_UPLOAD)}`);
  return file;
}
