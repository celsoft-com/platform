# AGENTS.md

The celsoft-com platform repository. This file is for working on the platform itself; to build
a new app with it, follow [SETUP.md](SETUP.md) instead, in the app's own repo.

## Design

- **Source of truth:** read [docs/design.md](docs/design.md) before designing or changing
  anything; update it when a design decision changes.

- **Guide:** [docs/how-it-works.md](docs/how-it-works.md) explains what the platform provides
  and what an app writes, summary first; update it whenever either side changes.

- **Progress is shown as it happens:** the rule at the top of the design governs every change:
  whatever takes more than a moment shows each real step where the person started it, to done or
  failed with the reason and what to do; never an invented step, and what can't be seen is said.
  Such work is a run (`apps/instance/src/runs.ts`), shown by `RunSteps.svelte`.

- **Everything ends up as it should be, by itself:** the design's second rule. An app's setup is
  described once, in `apps/instance/src/app-setup.ts`: what a deploy makes, what it ends by reading
  back, what the instance's update brings every app to and what the scheduled check compares. To give
  apps something new, add it to `describe` and `look` there, and any new fact it needs to
  `factsShape`, never as optional, so apps deployed before get it with the instance's next update.
  Never tell a person to deploy after an update, and never replace what holds data.

- **Judged on an older install that only presses Update:** never on the maintainers' own instance. A
  change to the instance, the framework or the plugin must bring an install from weeks ago, whose owner
  reads nothing, through by itself, whatever order they press things in: what it had keeps working,
  nothing ends as failed that only needs time or another update, and what only a person can do is said
  on the page where they are, with the link. Never rely on an order of clicks, or on a step told
  anywhere else. Test it from that older install's state.

## Setup

- **Direction:** the repo is becoming a Platform Instance each org deploys once
  ([docs/design.md](docs/design.md) section 16); the instance is deployed only from its repo, and
  only the framework, `packages/platform`, is published to npm, for apps.
- **Builds use the app's framework:** the instance's build machine (`apps/instance/builder/`) loads
  `dist/config.js`, `dist/generate.js`, `dist/adapters/drizzle.js` and `dist/wrangler-config.js` from
  the framework version an app installed (`dist/config.js` and `dist/adapters/drizzle.js` again on the
  machine that migrates, which installs that version from npm), and resolves `wrangler` from the framework's dependencies;
  keep them, and their exports, working across versions.
- **Guide:** [SETUP.md](SETUP.md) is an org's initial setup of its instance; keep it current
  with section 16.
- **Instance pages:** `apps/instance/src/client/` is Svelte 5 built with Service Dark's kit, copied
  unchanged into `src/client/lib/service-dark/` from the Service Dark design system; use its
  components as they ship, never restyle or fork them, and ask for a kit change instead.
- **Terms:** a **Source** is a repo the instance's GitHub App manages, which apps or the instance
  itself deploy; its **Upstream** is the repo it is cloned from and takes updates from
  ([docs/design.md](docs/design.md) section 16, Sources).
- **Mockups:** a plan's live mockup of the instance pages is `mise run mockups:build -- <mock.json>
  <out dir>`, the real pages with each request answered from `mock.json` (`path` to open, and
  `routes` from a pathname, or `POST <pathname>`, to its answer); inline `<out dir>/mockup/index.html`
  into one file with the plan-page skill's `scripts/inline`. Each page has its own address, such as
  `/admin/sources` or `/admin/settings/github`, so `path` opens it directly. The mockup is blank
  opened as a file; view it served over HTTP, as the plan page does.
- **Dogfood:** `apps/demo` is still set up and run as the
  [celsoft-platform-setup](packages/platform/skills/celsoft-platform-setup/SKILL.md) skill says,
  from the workspace; never build repo-only tooling that stands in for a user command.
- **No workarounds in the demo:** the demo exists to prove the platform, so it uses every
  feature the platform's own way; when it cannot, stop and fix or track the platform gap,
  never hand-write around it in the demo.
- **No mise for apps:** this repo runs on mise, but apps never have to; never require mise, or
  write `mise.toml` or any tool manager's files, in what the platform does to an app; what an app
  needs comes through its `package.json`.
- **Secrets:** `mise run instance:access` keeps an instance agent key in this repo's
  `.env.secrets`, and an app's own secrets for `dev` live in its `.dev.vars`; never read either.
- **Framework scope:** `@celsoft/platform` holds the runtime, testing and local tools (`dev`, the
  Vite plugin, `db generate`) and nothing that deploys; deploying is the instance's alone.

## Agent skills

- **Shipped skills:** `packages/platform/skills/` is what agents read in every app, at that
  version; update it in the same change whenever what apps write or run changes.
- **Instance skill:** `plugins/celsoft-platform/skills/celsoft-platform-instance/` is how Claude
  deploys and runs an instance, shipped as this repo's Claude Code plugin and served by every
  instance at `/skill.md` ([docs/design.md](docs/design.md) section 16, item 22); update it with
  SETUP.md and section 16, and bump `plugins/celsoft-platform/.claude-plugin/plugin.json`'s
  `version` in the same commit, or `/plugin` never delivers the change. `instance:access`, `instance:api`
  and `instance:with-tokens` run its `scripts/instance.mjs`.
- **Connector:** the instance's MCP tools (`apps/instance/src/mcp.ts`) each call an agent API route
  and are listed in the skill's Tools table with their route and roles; change both together, since
  its tests check them. Its OAuth server is `apps/instance/src/connector.ts`, and a connector's
  token is an agent key.

## Issues

- **Tracking:** track things to deal with later as one markdown file each in `tmp/issues/`
  (gitignored, local only); add new ones as they come up and delete a file when it is done.

## Code conventions

- **Design:** design and change code following the `codebase-design` skill. If it is not
  available, install it with `npx -y skills add mattpocock/skills --skill codebase-design -g -y`.
- **Commits:** auto-commit and push every change, so any step can be rolled back
- **Pull requests:** after opening one, give the user the PR link, and merge only when the
  user says to.
- **CI:** `test.yml` runs the tests on every pull request. `release.yml` runs `test` and
  `test:template` side by side on every push to main, and a newer push cancels the ones still
  running; when both pass it publishes `@celsoft/platform` if its version is new and the commit is
  still main's head, then makes a GitHub release of that commit, `v<version>-<run number>`; neither is
  ever cut off. Instances update only to those releases, so what lands reaches them by itself once its
  tests pass, with no version bump. CI never deploys the demo.
- **Tests before landing:** never run the whole suite (`mise run test` with no file, or
  `mise run test:template`) before landing; run at most the one test file you are changing,
  `mise run test -- <file>`. The release run is where it all runs.
- **Tools:** pin every tool version in this project's `mise.toml` and run tools through
  mise, following the `seanodell-mise-usage` skill. Install nothing globally (`brew`,
  `npm -g`, `pip --user`, `uv tool`, `go install`) unless mise cannot provide the tool, and
  then say why.
- **Tasks:** write automation as mise file tasks under `mise-tasks/`, never as tasks in
  `mise.toml` and never as standalone shell scripts unless a mise task cannot do the job.
  Group related tasks into folders, so `mise-tasks/db/migrate` runs as `mise run db:migrate`.
- **Task shell:** write tasks in bash (`#!/usr/bin/env bash`), not zsh, so CI runners run
  them without installing anything; keep them compatible with macOS's bash 3.2.
- **Running things:** at the start of a session run `mise tasks` to learn every task, and
  use a task over the equivalent raw command whenever one exists. Never run `mise exec`;
  when a command needs the mise environment
  (tools, env vars, `.env`), write a mise task for it and run that.
