import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

// The MCP server is imported on first use, so esbuild gives everything it reaches an init call. While
// it does not reach schema.ts, esbuild leaves out the calls for drizzle's pg-core, and a Worker fails
// to start on the first table unless defineApp is used. Today it does through endpoints.ts, guard.ts
// and auth.ts.
describe("a Worker that never calls defineApp starts", () => {
  let app: string;
  beforeAll(async () => {
    app = await mkdtemp(join(tmpdir(), "worker-start-"));
    await mkdir(join(app, "node_modules/@celsoft"), { recursive: true });
    const platform = join(import.meta.dirname, "../..");
    await symlink(platform, join(app, "node_modules/@celsoft/platform"));
    await symlink(await realpath(join(platform, "node_modules/drizzle-orm")), join(app, "node_modules/drizzle-orm"));
    await writeFile(join(app, "tables.js"), `import { pgTable, uuid } from "drizzle-orm/pg-core"; export const notes = pgTable("notes", { id: uuid("id") });`);
  });
  afterAll(() => rm(app, { recursive: true, force: true }));

  it.concurrent.each([
    ["one small export", "small", `import { EndpointError } from "@celsoft/platform"; const said = EndpointError.name;`, "EndpointError"],
    ["its own tables first", "own-tables", `import { notes } from "./tables.js"; import { EndpointError } from "@celsoft/platform"; const said = [notes.id.name, EndpointError.name].join();`, "id,EndpointError"],
  ])("with %s", async (_, name, source, said) => {
    const main = join(app, `${name}.js`);
    await writeFile(main, `${source} export default { fetch: () => new Response(said) };`);
    const server = createTestHarness({ root: app, workers: [{ config: { name, main, compatibility_date: "2026-01-01", compatibility_flags: ["nodejs_compat"] } }] });
    try {
      await server.listen();
      expect(await (await server.fetch("/")).text()).toBe(said);
    } finally {
      await server.close();
    }
  }, 30_000);
});
