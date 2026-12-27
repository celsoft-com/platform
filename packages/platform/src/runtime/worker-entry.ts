import { env } from "cloudflare:workers";
import type { FilesBucket } from "./files.js";
import { keepUploadsBucket } from "./held-uploads.js";

// The first import of the Worker's generated entry, so it runs before any of the app's code. Workers
// give every module the bindings as `env` from "cloudflare:workers", the same object requests get, so
// the bucket of held uploads is taken off it for good and only the platform's own code has it.
const bindings = env as { UPLOADS?: FilesBucket };
keepUploadsBucket(bindings.UPLOADS);
Reflect.deleteProperty(bindings, "UPLOADS");
