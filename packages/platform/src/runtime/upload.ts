import { z } from "zod";
import { EndpointError } from "./endpoint-error.js";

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
// runs. Over the API it arrives as multipart/form-data, which the generated client and testApp send
// for a File passed to `call`; over MCP as `{ name, type, base64 }`, up to 5 MB.
export function upload(options: UploadOptions = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_UPLOAD;
  const types = options.types ?? [];
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_UPLOAD) throw new Error(`upload's maxBytes is a whole number of bytes from 1 to ${MAX_UPLOAD} (100 MB); got ${maxBytes}`);
  const schema = z.file().superRefine((file, ctx) => {
    if (file.size > maxBytes) ctx.addIssue({ code: "custom", message: `the file is ${file.size} bytes; this takes at most ${maxBytes}` });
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
}

interface UploadField {
  limits: Limits;
  nullable: boolean;
  description?: string;
}

// The upload() a field was built from, through any calls chained on it; undefined for other fields.
function uploadField(schema: z.ZodType): UploadField | undefined {
  const def = schema.def as unknown as Def;
  const limits = def.checks?.map((check) => uploads.get(check)).find((l) => l !== undefined);
  if (limits) return { limits, nullable: false, description: schema.description };
  const inner = def.innerType ?? (def.type === "pipe" ? def.in : undefined);
  const found = inner && uploadField(inner);
  return found && { limits: found.limits, nullable: found.nullable || def.type === "nullable", description: schema.description ?? found.description };
}

function uploadFieldsOf(input: z.ZodType): [string, UploadField][] {
  const shape = (input as { shape?: Record<string, z.ZodType> }).shape ?? {};
  return Object.entries(shape).flatMap(([name, schema]): [string, UploadField][] => {
    const field = uploadField(schema);
    return field ? [[name, field]] : [];
  });
}

// The input's upload fields and their limits; uploads are top-level fields of an object input.
export const uploadFields = (input: z.ZodType): Record<string, Limits> => Object.fromEntries(uploadFieldsOf(input).map(([name, field]) => [name, field.limits]));

// The most a request body to an endpoint may be: its files plus room for its other fields; any
// larger body is refused before it is read.
export const bodyLimit = (fields: Record<string, Limits>) => Object.values(fields).reduce((sum, f) => sum + f.maxBytes, 0) + 1024 * 1024;

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

// The input schema an MCP client sees: each upload field is `{ name, type, base64 }`. The input's own
// refinements are left to filesFromMcp, since they expect a `File`.
export function mcpInput(input: z.ZodType): z.ZodType {
  const fields = uploadFieldsOf(input);
  if (fields.length === 0) return input;
  const { def, shape } = input as z.ZodObject;
  const sent = fields.map(([name, { limits, nullable, description }]) => {
    const max = Math.min(limits.maxBytes, MAX_MCP_UPLOAD);
    const file = z.object({ name: z.string().min(1).max(255), type: z.string().max(255).default(""), base64: z.string().max(base64Length(max)) });
    const orNull = nullable ? file.nullable() : file;
    const optional = (shape[name] as z.ZodType)._zod.optin !== undefined;
    const what = `a file, as base64, up to ${max} bytes`;
    return [name, (optional ? orNull.optional() : orNull).describe(description ? `${description} (${what})` : what)];
  });
  return new z.ZodObject({ ...def, shape: { ...shape, ...Object.fromEntries(sent) }, checks: [] });
}

// Turns an MCP call's base64 files into the `File`s the handler gets, each parsed by the endpoint's
// own field schema, so upload() alone holds the checks the API applies; only the MCP cap is here.
export async function filesFromMcp(input: z.ZodType, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const fields = uploadFieldsOf(input);
  if (fields.length === 0) return args;
  const withFiles = { ...args };
  for (const [name, { limits }] of fields) {
    const sent = args[name] as { name: string; type: string; base64: string } | null | undefined;
    if (!sent) continue;
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(sent.base64), (c) => c.charCodeAt(0));
    } catch {
      throw new EndpointError(400, `${name}: base64 is not valid`);
    }
    const file = new File([bytes as BlobPart], sent.name, { type: sent.type });
    if (file.size > MAX_MCP_UPLOAD && limits.maxBytes > MAX_MCP_UPLOAD) throw new EndpointError(413, `${name}: the file is ${file.size} bytes; over MCP this takes at most ${MAX_MCP_UPLOAD}`);
    withFiles[name] = file;
  }
  // The other fields are parsed already, and parsing them again would transform them twice.
  const { def, shape } = input as z.ZodObject;
  const uploadNames = new Set(fields.map(([name]) => name));
  const unparsed = new z.ZodObject({ ...def, shape: Object.fromEntries(Object.entries(shape).map(([name, schema]) => [name, uploadNames.has(name) ? schema : z.any().optional()])) });
  const parsed = await unparsed.safeParseAsync(withFiles);
  if (!parsed.success) throw new EndpointError(400, parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "));
  return parsed.data;
}
