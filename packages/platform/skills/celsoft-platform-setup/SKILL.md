---
name: celsoft-platform-setup
description: "MUST READ to create a new app on @celsoft/platform, or to get one running for the first time: writing the app's files, local secrets, the first migration, running it locally, and deploying it through the org's Platform Instance. Matches the installed version of the package."
---

# Setting up a @celsoft/platform app

Walk the user through these steps in order, one at a time. Run every command yourself from the
app's folder. Every step is safe to repeat. Once the app runs, the `celsoft-platform` skill covers
changing it.

- **Deploys:** the org's Platform Instance deploys the app from its repo; nothing in this package deploys, and the app holds no Cloudflare, Neon, Resend or GitHub tokens.
- **Never read `.dev.vars`:** it holds the app's own secrets for local runs; the user fills it in.
- **No hand-written setup:** every file below is written by a command; never write them yourself.
- **The app's own copy:** run every command from the app's folder after `npm install`; a different version, such as one npx downloads, is refused.

## 0. Start

Already done if you are reading this from the app's `.claude/skills/`.

```sh
npm install @celsoft/platform
npx @celsoft/platform skills
```

The first adds the package to `package.json`; the second copies its skills into `.claude/skills/`
and points `AGENTS.md` at them.

## 1. Tools

1. **Node:** version 24 or later, installed however you like; every command checks it.
2. **GitHub:** a repo for the app, with the app's folder inside a clone of it.

## 2. App

Skip this step if the folder already has a `platform.jsonc`; for a copy of another app, see **Copying an app** below.

```sh
npx @celsoft/platform new --name my-app --hostname app.example.com
```

It writes `platform.jsonc`, `src/worker.ts`, `src/schema.ts`, `public/`, `tsconfig.json` and a
`README.md`, fills in `package.json` and `.gitignore`, keeps any file already there, then installs
the app's dependencies, `embedded-postgres` among them, the Postgres its tests and `dev` run on.
The name and hostname are for local runs; the instance gives the app its own when it is added.
Without the flags it asks for each in a terminal. Add `--dry-run` to list what it would write first.

## 3. Write the app

The `celsoft-platform` skill covers writing the Worker, the schema, pages and tests.

## 4. Local secrets

Only when `platform.jsonc` names `secrets`: put each in `.dev.vars` beside `platform.jsonc`, one
`NAME=value` a line, which `new` already gitignores. `dev` names any that are missing. The
deployed app's secrets are set by its admins on its page in the instance.

## 5. First migration

```sh
npx @celsoft/platform db generate
```

It writes the SQL for the app's tables in `src/schema.ts`, plus the platform's own tables when auth is on, to `drizzle/`. Commit `drizzle/`.

## 6. Run it

```sh
npm test
npx @celsoft/platform dev
```

`dev` serves the app at `http://localhost:8787`, or at the frontend's dev server when
`package.json` has a `dev` script, on a Postgres of its own on this machine, kept between runs and
migrated on every start. Email is captured to the terminal.

## 7. Deploy

Push the app's repo to GitHub. A platform admin of the org's Platform Instance adopts the repo as
a Source, if it is not one already, then adds the app on the instance's Apps page, naming its
folder when it is not at the repo's root. From then on, every push to the default branch deploys
prod and every pull request gets a preview, each shown on the app's page in the instance.

## Copying an app

When the repo starts as a copy of another app, such as a site made from a shared template, it already has `platform.jsonc` and `drizzle/`.

1. **Name and hostname:** the instance gives the app its own when it is added, so the copied ones only name it locally.
2. **The rest:** steps 3 to 7 as written; `drizzle/` is kept, and `db generate` adds only what this app's schema changes.
