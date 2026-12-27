import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generate } from "./generate.js";
import { steps } from "./terminal.js";

// An app whose Worker imports a module that only its own `generate` script writes.
async function app(scripts: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "generate-"));
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "platform.jsonc"), JSON.stringify({ name: "probe", hostname: "probe.example", worker: "src/worker.ts", compatibilityDate: "2026-10-01" }));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "probe", private: true, scripts }));
  await writeFile(join(dir, "make.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync("src/content.ts", 'export const claims = ["/docs"];');`);
  await writeFile(join(dir, "src/worker.ts"), `import { claims } from "./content"; export default { endpoints: {}, pages: claims, staticPoints: {} };`);
  return dir;
}

describe("generate", () => {
  it("runs the app's own generate script first, so the Worker can import what it writes", async () => {
    const dir = await app({ generate: "node make.mjs" });
    const { pages, uploads } = await generate(dir);
    expect(pages).toEqual(["/docs"]);
    expect(uploads).toBe(false);
    expect(await readFile(join(dir, ".platform/client.ts"), "utf8")).toContain("createCall");
  }, 60_000);

  const timeless = (lines: string[]) => lines.map((l) => l.replace(/[\d.]+s\b/, "0s"));

  it("says each step as it starts and as it ends", async () => {
    const lines: string[] = [];
    await generate(await app({ generate: "node make.mjs" }), steps({ log: (line) => lines.push(line) }));
    expect(timeless(lines)).toEqual(["• Running the app's own generate script", "✓ Running the app's own generate script (0s)", "• Reading the Worker's endpoints and pages", "✓ Reading the Worker's endpoints and pages (0s)"]);
  }, 60_000);

  it("names the step that failed, and stops there", async () => {
    const lines: string[] = [];
    await expect(generate(await app({ generate: "node missing.mjs" }), steps({ log: (line) => lines.push(line) }))).rejects.toThrow(/`generate` script failed/);
    expect(timeless(lines)).toEqual(["• Running the app's own generate script", "✗ Running the app's own generate script: failed after 0s"]);
  }, 60_000);

  it("refuses a generate script that would run platform generate again", async () => {
    const dir = await app({ generate: "node make.mjs && platform generate" });
    await expect(generate(dir)).rejects.toThrow(/runs `platform generate`/);
  });
});
