// What this build of the instance is, written beside the pages for the Worker to read (src/release.ts):
// the commit it is built from, and the build machine that belongs to it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";
import { RELEASE_ASSET, type Release } from "./src/release.ts";

const file = (name: string) => readFileSync(new URL(`./builder/${name}`, import.meta.url));

// The build machine's version, as builder/server.mjs works out its own.
export const machineVersion = () => createHash("sha256").update(file("Dockerfile")).update(file("server.mjs")).digest("hex");

function commit(): string | undefined {
  if (process.env.WORKERS_CI_COMMIT_SHA) return process.env.WORKERS_CI_COMMIT_SHA;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

export function release(): Plugin {
  return {
    name: "release",
    generateBundle() {
      const built = commit();
      const source = { machine: machineVersion(), ...(built ? { commit: built } : {}) } satisfies Release;
      this.emitFile({ type: "asset", fileName: RELEASE_ASSET, source: JSON.stringify(source) });
    },
  };
}
