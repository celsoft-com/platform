import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDevVars, parseDotenv } from "./secrets.js";

describe("parseDotenv", () => {
  it("reads names and values, skipping comments, blanks and empty values", () => {
    expect(parseDotenv(`# comment\nA=1\nexport B="two"\nC=\n\nD='x=y'`)).toEqual({ A: "1", B: "two", D: "x=y" });
  });
});

describe("loadDevVars", () => {
  it("reads the app's .dev.vars, and nothing when it has none", async () => {
    const app = await mkdtemp(join(tmpdir(), "secrets-"));
    expect(await loadDevVars(app)).toEqual({});
    await writeFile(join(app, ".dev.vars"), "STRIPE_KEY=sk_test\n");
    expect(await loadDevVars(app)).toEqual({ STRIPE_KEY: "sk_test" });
  });
});
