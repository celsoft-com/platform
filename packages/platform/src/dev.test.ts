import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { configSchema } from "./config.js";
import { dev } from "./dev.js";

const seen = vi.hoisted(() => ({ files: undefined as string[] | undefined }));
vi.mock("./adapters/process.js", () => ({
  WranglerCli: class {
    constructor(private readonly appDir: string) {}
    async dev() {
      seen.files = await readdir(join(this.appDir, "dist"));
    }
  },
}));

const run = async (appDir: string) => {
  const said: string[] = [];
  const terminal = { interactive: false, log: (line: string) => void said.push(line), ask: async () => "" };
  const config = configSchema.parse({ name: "notes", hostname: "notes.example.com", worker: "src/worker.ts", compatibilityDate: "2026-10-01", frontend: { dir: "dist" } });
  await dev({ appDir, config, terminal, pages: [], staticPoints: {}, uploads: false });
  return said.join("\n");
};

beforeEach(() => void (seen.files = undefined));

it("makes the frontend's folder before wrangler starts when it was never built, saying so", async () => {
  const said = await run(await mkdtemp(join(tmpdir(), "dev-")));
  expect(seen.files).toEqual([]);
  expect(said).toContain("Made dist, empty");
});

it("leaves a built frontend as it is", async () => {
  const appDir = await mkdtemp(join(tmpdir(), "dev-"));
  await mkdir(join(appDir, "dist"));
  await writeFile(join(appDir, "dist", "index.html"), "built");
  expect(await run(appDir)).not.toContain("Made dist");
  expect(seen.files).toEqual(["index.html"]);
});
