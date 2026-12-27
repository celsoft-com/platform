import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { size, sizeBeside } from "./size.js";

const MB = 1024 * 1024;

describe("sizes people read", () => {
  it("counts in the unit that fits, never 1024 of one", () => {
    expect([0, 1, 1023, 1024, 1536, MB - 1, MB, 5_000_000, 146_800_640, 1024 * MB].map(size)).toEqual(["0 bytes", "1 byte", "1023 bytes", "1 KB", "1.5 KB", "1 MB", "1 MB", "4.77 MB", "140 MB", "1 GB"]);
  });

  it("says by how much two sizes differ when both would read the same", () => {
    const limit = 100 * MB;
    expect(sizeBeside(140 * MB, limit)).toBe("140 MB");
    expect(sizeBeside(limit + 1, limit)).toBe("100 MB and 1 byte");
    expect(sizeBeside(limit + 4096, limit)).toBe("100 MB and 4 KB");
    expect(sizeBeside(limit - 1, limit)).toBe("1 byte less than 100 MB");
    for (let over = 1; over < 40 * MB; over = over * 3 + 1) expect(sizeBeside(limit + over, limit)).not.toBe(size(limit));
  });
});

describe("the package's exports, in an app that installed it", () => {
  const said = ["4.77 MB", "100 MB and 1 byte"];
  const saying = (from: string) => `import { size, sizeBeside } from "${from}"; const said = [size(5_000_000), sizeBeside(${100 * MB + 1}, ${100 * MB})];`;
  let app: string;
  beforeAll(async () => {
    app = await mkdtemp(join(tmpdir(), "size-"));
    await mkdir(join(app, "node_modules/@celsoft"), { recursive: true });
    await symlink(join(import.meta.dirname, "../.."), join(app, "node_modules/@celsoft/platform"));
  });
  afterAll(() => rm(app, { recursive: true, force: true }));

  it("reach a browser bundle", async () => {
    const { outputFiles } = await build({ stdin: { contents: `${saying("@celsoft/platform/size")} export default said;`, resolveDir: app }, bundle: true, write: false, format: "esm", platform: "browser" });
    expect((await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(outputFiles[0]!.text)}`)).default).toEqual(said);
  });

  it.each(["@celsoft/platform/size", "@celsoft/platform"])("reach a Worker from %s", async (from) => {
    await writeFile(join(app, "worker.js"), `${saying(from)} import { defineApp } from "@celsoft/platform"; export default defineApp(() => Response.json(said));`);
    const server = createTestHarness({ root: app, workers: [{ config: { name: "size", main: join(app, "worker.js"), compatibility_date: "2026-01-01", compatibility_flags: ["nodejs_compat"] } }] });
    try {
      await server.listen();
      expect(await (await server.fetch("/api/said")).json()).toEqual(said);
    } finally {
      await server.close();
    }
  }, 30_000);
});
