# {{name}}

Built on [@celsoft/platform](https://github.com/celsoft-com/platform), for Cloudflare Workers with a
Neon database, and deployed by the org's Platform Instance.

## First deploy

Follow `.claude/skills/celsoft-platform-setup/SKILL.md` from "Write the app". Once a platform admin
adds the app on the instance, every push to main deploys it, and every PR gets a preview.

## Your code

Read `.claude/skills/celsoft-platform/SKILL.md` before changing the app. Every install rewrites
the skills to match the installed version of the package.

1. **API:** `src/worker.ts`, where each `endpoint` is a typed function with Zod schemas for its input and output, given `db`, a Drizzle client typed with your tables.
2. **Calling endpoints:** a bundled frontend imports `call` from `.platform/client.ts`, which the platform generates on install, and calls `call("listItems", {})`; never edit or commit `.platform/`.
3. **Pages:** `public/`, served as static files.
4. **Tables:** `src/schema.ts`; after changing it, run `npx @celsoft/platform db generate`, read the SQL it writes, and commit it. Each deploy applies new migrations.
5. **Local:** `npx @celsoft/platform dev` runs the app on a local Postgres of its own, generating migrations as you go; its secrets go in `.dev.vars`.
