import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";
import { release } from "./release.ts";
import { skillAssets } from "./skill-assets.ts";

// The instance's pages, built into dist/ for the Worker to serve as static assets.
export default defineConfig({
  root: new URL(".", import.meta.url).pathname,
  plugins: [svelte(), skillAssets(), release()],
  build: { outDir: "dist", emptyOutDir: true },
});
