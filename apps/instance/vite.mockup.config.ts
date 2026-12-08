import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

// A plan's live mockup: mockup/index.html built on the mock data named by MOCKUP_DATA, as one script.
export default defineConfig({
  root: new URL(".", import.meta.url).pathname,
  plugins: [svelte()],
  resolve: { alias: { "mockup-data": process.env.MOCKUP_DATA! } },
  build: {
    outDir: process.env.MOCKUP_OUT!,
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: { input: "mockup/index.html", output: { inlineDynamicImports: true } },
  },
});
