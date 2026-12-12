// Copies the celsoft-platform-instance skill from the plugin into the pages' build, unchanged, for the
// Worker to serve (src/skill.ts).
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";
import { SKILL_ASSETS } from "./src/skill.ts";

const skillDir = new URL("../../plugins/celsoft-platform/skills/celsoft-platform-instance/", import.meta.url);

export const SKILL_SOURCES: Record<string, URL> = {
  [SKILL_ASSETS.skill]: new URL("SKILL.md", skillDir),
  [SKILL_ASSETS.script]: new URL("scripts/instance.mjs", skillDir),
};

export function skillAssets(): Plugin {
  return {
    name: "skill-assets",
    generateBundle() {
      for (const [fileName, source] of Object.entries(SKILL_SOURCES)) this.emitFile({ type: "asset", fileName, source: readFileSync(source) });
    },
  };
}
