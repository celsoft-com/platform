# Workers App Platform

This document is the source of truth for the platform's design. The original [Workers App Platform design page](https://claude.ai/artifact/VLaqjzoBjJ8DFivh2G9QUu) is superseded background: where they differ (Terraform, 1Password, two orgs, a GitHub Action), this document wins.

**Direction**: the platform is becoming a Platform Instance each org deploys once, which then deploys the org's apps; [section 16](#16-platform-instance) defines it. Sections 1 to 15 describe the per-app deploy that runs the demo today, which the instance is taking over. The framework, `@celsoft/platform`, is still published to npm for apps; the instance itself is only ever deployed from its repo.

## 1. Context

Goal: an open-source platform each org deploys once, as its own Platform Instance, to deploy its apps on Cloudflare Workers with every feature from the [Workers App Platform design](https://claude.ai/artifact/VLaqjzoBjJ8DFivh2G9QUu), each app isolated within its own scope, apps needing no wiring of their own, and the maintainer's ongoing upkeep kept minimal.

## 2. Approach

A repo each org copies and deploys as its Platform Instance (section 16). Inside it, a CLI, runtime library and app template create and reuse each app's cloud resources directly with no Terraform; until the instance takes them over, they deploy the demo using GitHub secrets as the secrets source.

## 3. Assumptions

1. **Apex on Cloudflare**: the project's apex domain is a zone in the same Cloudflare account as its Workers.
2. **GitHub hosted**: the project's repo is on GitHub, on a plan that allows Actions.

## 4. Tech Stack

1. **Runtime**: what runs a project's app.
    1. **Cloudflare Workers**: runs each app's server code at the edge, billed on CPU time only.
    2. **Static assets**: Workers feature that serves the built frontend from the same deploy, free.
    3. **Neon Postgres**: serverless Postgres whose instant branches give each PR its own database copy.
    4. **Hyperdrive**: Cloudflare's pool of Postgres connections between Workers and Neon, free on Workers Paid.
    5. **Drizzle**: the data layer; apps define tables in TypeScript, and the platform generates and applies the migrations.
    6. **Better Auth**: accounts and sessions as rows in the app's own Postgres, run inside the runtime library.
2. **Delivery**: what deploys it.
    1. **GitHub Actions**: runs the platform on pushes and PR events.
    2. **GitHub Environments**: hold the `production` and `preview` secrets.
    3. **Wrangler**: Cloudflare's CLI, used to deploy Workers and load their secrets.
3. **Platform**: what this repo is built with.
    1. **TypeScript on Node**: the language of the CLI and runtime library.
    2. **pnpm workspace**: builds the CLI, runtime library, template and instance in place; only `@celsoft/platform` is published.
    3. **Cloudflare and Neon SDKs**: official TypeScript clients the CLI uses to find, create and delete resources.

## 5. Responsibilities

1. **Project**: owns its accounts, zone, Neon project and secrets.
    1. **Accounts**: Cloudflare (Workers Paid), Neon and GitHub, and their billing.
    2. **Zone**: the apex domain's Cloudflare zone and every record the platform did not create.
    3. **Neon project**: one per app, on Postgres 18, in a region of its choosing; the platform manages only branches inside it.
    4. **Tokens**: creates the scoped Cloudflare token and a Neon key scoped to the app's project.
    5. **Secret values**: sets each app's secrets in its GitHub Environments.
    6. **Tool managers**: its own choice; the platform never requires mise or any other tool manager, and never writes their files, such as `mise.toml`, into an app; what it needs comes through `package.json`.
2. **Platform**: owns only what it creates.
    1. **Own resources only**: it changes or deletes only resources named the way Resource Identity says it names the app's.
    2. **Hostnames**: attaches app and preview hostnames in the zone, and never touches a record it did not create; a deploy refuses a hostname that has a DNS record it did not make or is another Worker's custom domain, since attaching a custom domain would silently replace it.
    3. **Lifecycle**: creates, updates and deletes its own resources, previews included.
    4. **Helper code**: for everything it sets up, the runtime library ships the code that uses it, so apps never hand-write the plumbing.
3. **Line in app code**: see App Code.

## 6. Domains

1. **Split**: resources are named after the app, and hostnames after the prod hostname; a preview hostname is the prod hostname with `pr-<n>.` in front.
2. **One zone, many apps**: the project adds its apex domain, such as `example.com`, to Cloudflare once; every app in that account can live in it.
3. **Prod hostname**: each app picks its own as `hostname` in `platform.jsonc`, either the apex itself or any name below it.
4. **Zone**: the platform tries the hostname, then each parent name, until one is a zone in the account; that zone is the one it works in.
5. **Previews**: `pr-<n>.<hostname>`, directly under the app's prod hostname, so changing the prod hostname moves its previews too.
6. **Email**: prod sends from `noreply@<hostname>`, with Resend's records below that hostname, so the zone's own mail records are never touched; previews never send.
7. **Attached**: each hostname is a custom domain on its Worker, so Cloudflare makes its DNS record and certificate.
8. **Hidden values**: `hostname` may be written as `${NAME}`, filled from a gitignored `.env` locally and a GitHub secret in CI, to keep it out of a public repo.
9. **Examples**:

| Setup | `name` | `hostname` | Zone | Preview for PR 3 | Email from |
| --- | --- | --- | --- | --- | --- |
| **App on the apex** | `shop` | `shop.dev` | `shop.dev` | `pr-3.shop.dev` | `noreply@shop.dev` |
| **App on a subdomain** | `notes` | `notes.example.com` | `example.com` | `pr-3.notes.example.com` | `noreply@notes.example.com` |
| **Second app, same zone** | `blog` | `blog.example.com` | `example.com` | `pr-3.blog.example.com` | `noreply@blog.example.com` |
| **Deeper subdomain** | `api` | `api.tools.example.com` | `example.com` | `pr-3.api.tools.example.com` | `noreply@api.tools.example.com` |

## 7. Resource Identity

1. **Names are identity**: a resource belongs to an app when its name is one the app's names produce, matched in full, never by prefix.
2. **Namespace**: every name the platform makes is the app name, alone or followed by a suffix that starts with `--`.
3. **App names**: 3 to 50 characters of `a-z`, `0-9` and single hyphens, starting with a letter; never `--`, so each name splits into app and suffix one way only.
4. **Length**: 50 leaves room for the longest suffix within the 63-character limit Cloudflare puts on Worker names, bucket names and hostname labels.
5. **Three or more**: a hostname label with `--` in positions 3 and 4 is reserved for internationalized names, such as `xn--`, so `ab--pr-1` is never made.
6. **Reserved**: anything in the account named `<app>` or `<app>--…`, and the bucket `celsoft-platform`, belongs to the platform; never create one by hand.
7. **App claims**: an app name belongs to one repo per Cloudflare account, enforced by a registry.
    1. **Registry**: the account-wide bucket `celsoft-platform` holds one object per app, `apps/<app>.json`, recording the deploying repo's numeric GitHub ID and its `owner/repo` name.
    2. **Claim**: the first deploy writes the object through R2's S3 API with `If-None-Match: *`, so of two first deploys only one lands; R2's REST API ignores that condition.
    3. **Check**: every deploy, cleanup and destroy stops before any change when the claim names a different repo ID; renames and transfers keep the ID, so they pass.
    4. **Move**: the error names the exact `apps move` command that re-points the claim, for when a different repo is meant to take over.
    5. **Release**: `destroy` deletes the claim last.
    6. **Lost registry**: deleting the bucket by hand erases every claim, and each app's next deploy claims its name again.
8. **Placeholders**: `<app>` is `name` in `platform.jsonc`, `<n>` is the PR number, and `<hostname>` is described under Domains.
9. **Nothing written on resources**: identity is never stored on a resource, so Workers carry no platform tags and buckets no marker object; email DNS records are the one exception, since Resend chooses their names.
10. **Destroy**: removes every resource the app's names produce that exists, whatever `platform.jsonc` turns on now; a provider whose key is missing is skipped with a warning.
11. **Earlier names**: versions before the `--` namespace used `-pr-<n>`, `-files` and `-previews`, with tags and a bucket marker as proof.
    1. **Prod bucket**: the first deploy on the new version copies `<app>-files` into `<app>--files`, binds the Worker to it, then deletes the old bucket.
    2. **Old previews**: cleanup and sweep also remove `<app>-pr-<n>` Workers and Hyperdrive configs and the `<app>-previews` bucket, only when they carry the old `app:<app>` tag or marker.
    3. **Dropped**: that old-name code is removed in the next major.
12. **Resources**:

<table>
<thead>
<tr><th>Resource</th><th>Preview name</th><th>Prod name</th><th>Matched by</th><th>Removed by</th></tr>
</thead>
<tbody>
<tr><td colspan="5"><strong>Cloudflare</strong>. Scope is an account ID, the one account <code>CLOUDFLARE_API_TOKEN</code> reaches, shared by every app in it.</td></tr>
<tr><td><strong>Worker</strong></td><td><code>&lt;app&gt;--pr-&lt;n&gt;</code></td><td><code>&lt;app&gt;</code></td><td>Exact name</td><td>Cleanup, sweep, destroy</td></tr>
<tr><td><strong>Hostname</strong></td><td><code>pr-&lt;n&gt;.&lt;hostname&gt;</code></td><td><code>&lt;hostname&gt;</code></td><td>A custom domain of the app's Worker for that PR</td><td>Deleted with its Worker</td></tr>
<tr><td><strong>Hyperdrive config</strong></td><td><code>&lt;app&gt;--pr-&lt;n&gt;</code></td><td><code>&lt;app&gt;</code></td><td>Exact name</td><td>Cleanup, sweep, destroy</td></tr>
<tr><td><strong>R2 bucket</strong></td><td><code>&lt;app&gt;--previews</code></td><td><code>&lt;app&gt;--files</code></td><td>Exact name; one preview bucket is shared by every PR</td><td>Destroy; the prod bucket only with <code>--data</code></td></tr>
<tr><td><strong>App claim</strong></td><td>(none)</td><td><code>apps/&lt;app&gt;.json</code> in <code>celsoft-platform</code></td><td>Exact name</td><td>Destroy, last</td></tr>
<tr><td><strong>Preview files folder</strong></td><td><code>pr-&lt;n&gt;/</code></td><td>(none)</td><td>Exact name, inside the preview bucket</td><td>Cleanup, sweep, and 14-day expiry</td></tr>
<tr><td><strong>Email DNS records</strong></td><td>(none)</td><td><code>resend._domainkey.&lt;hostname&gt;</code>, <code>send.&lt;hostname&gt;</code></td><td>Resend chooses the names, so each record's comment field reads <code>managed by @celsoft/platform for &lt;app&gt;</code></td><td>Destroy</td></tr>
<tr><td colspan="5"><strong>Neon</strong>. Scope is a project ID, <code>NEON_PROJECT_ID</code> in <code>.env.secrets</code> beside the key, kept with the secrets so a public repo never shows it, which every Neon call names and the only project its project-scoped <code>NEON_API_KEY</code> reaches, checked on every run because only a broader key can list projects; each app has its own project, and prod uses the project's default branch, which the project owns.</td></tr>
<tr><td><strong>Preview branch</strong></td><td><code>pr-&lt;n&gt;</code></td><td>(none)</td><td>Exact name</td><td>Cleanup, sweep, destroy</td></tr>
<tr><td><strong>Backup branch</strong></td><td>(none)</td><td><code>backup-&lt;time&gt;</code></td><td>Name starting <code>backup-</code></td><td>Deploy keeps the newest 3; <code>destroy --data</code></td></tr>
<tr><td><strong>Dev branch</strong></td><td>(none)</td><td><code>dev</code></td><td>Exact name</td><td><code>destroy --data</code></td></tr>
<tr><td colspan="5"><strong>Resend</strong>. Scope is an API key, <code>RESEND_API_KEY</code>, whose account may be shared by several apps; there is no account ID.</td></tr>
<tr><td><strong>Sending domain</strong></td><td>(none)</td><td><code>&lt;hostname&gt;</code></td><td>Exact name</td><td>Destroy</td></tr>
<tr><td><strong>Sending key</strong></td><td>(none)</td><td><code>platform &lt;hostname&gt;</code></td><td>Exact name</td><td>Replaced when a Worker lacks it; destroy</td></tr>
<tr><td colspan="5"><strong>GitHub</strong>. Scope is a repo name, the <code>owner/repo</code> the workflow runs in, from <code>GITHUB_REPOSITORY</code>.</td></tr>
<tr><td><strong>Preview link comment</strong></td><td>(none)</td><td>(none)</td><td>One per PR; its text starts with the hidden HTML comment <code>&lt;!-- platform-preview --&gt;</code></td><td>Never; edited in place on each push</td></tr>
</tbody>
</table>

## 8. Bootstrap

0. **Starting point**: an app's folder after `npm install @celsoft/platform`; an app deployed by a Platform Instance (section 16) needs only the files and local tools, never this deploy.
    1. **Run**: the demo runs the workspace's CLI with `mise run platform -- <command>`.
    2. **Follow**: the `celsoft-platform-setup` skill walks every remaining step; each file is written by a command, so the agent never reasons out a config or workflow by hand.
    3. **App files**: `platform new` writes the app's files in place, keeps any already there, fills in `package.json` and `.gitignore`, and installs dependencies; it refuses a folder with a `platform.jsonc`.
1. **Project steps**: one time, by hand, before the platform can act.
    1. **Accounts**: create the Cloudflare (Workers Paid) and Neon accounts.
    2. **Neon project**: create the app's Neon project, on Postgres 18.
    3. **Tokens**: create the scoped Cloudflare and Neon tokens and paste them into `.env.secrets`.
2. **Platform steps**: `init`, run from the project's machine; safe to rerun until it completes.
    1. **Prepare**: ensures a gitignored `.env.secrets` exists with a blank entry for every token, each documented with where to create it, and stops until all are filled.
    2. **Verify**: confirms each token reaches the zone, Workers and Neon.
    3. **Store**: saves the tokens as GitHub secrets and creates the `production` and `preview` Environments.
    4. **Wire**: writes the deploy workflow to the repo.
3. **Handoff**: after `init`, the next push to the main branch deploys prod, and every PR gets a preview.

## 9. Project Configuration

1. **One file**: `platform.jsonc` at the repo root, validated by a published JSON schema, is everything a project tells the platform.
    1. **App name**: unique within the Cloudflare account; every resource name derives from it, as Resource Identity describes.
    2. **Hostname**: the prod hostname in the zone, apex allowed.
    3. **Worker**: the path to the Worker's entry module.
    4. **Frontend**: `"frontend": { "dir": "public" }` names the directory holding the built static files, if any; an unknown path reaches the Worker, which answers it with the one 404 page, so a broken link shows as one, unless `"spa": true` answers it with the folder's `index.html` for browser routing (`upgrade` turns a bare folder name into `{ dir, spa: true }`, keeping what it served). When `package.json` has a `build` script, every deploy runs it first, and a failed build stops the deploy with the running version left in place. Output is static: pages search engines must read without JavaScript are rendered at build time by the app's own tool, such as SvelteKit's static adapter or Astro; anything rendered per request is a server page in the platform's Worker (section 13, item 14).
    5. **Database**: on or off; the Neon project is `NEON_PROJECT_ID`, kept in `.env.secrets` and GitHub secrets beside `NEON_API_KEY` rather than in the file, and `upgrade` moves an older file's `database.neonProject` there; its tables are found in `src/schema.ts` by convention.
    6. **Auth**: on or off, and whether organizations are on; either can change at any time.
    7. **Secrets**: the names of the secrets the app needs; values live in GitHub Environments.
    8. **Compatibility date**: the Workers runtime date the app runs against.
2. **Variables**: any value may be `${NAME}`, filled from a gitignored `.env` locally and from GitHub secrets in CI, so values the project would rather not publish stay out of the repo and its logs; `init` copies them to GitHub as secrets, because GitHub prints Actions variables in public logs.
3. **Derived**: everything else comes from that file and the environment, never written by the project.
    1. **Resource names**: Worker, Neon branch and Hyperdrive config, for prod and each PR.
    2. **Preview hostnames**: one per PR, under the zone.
    3. **Wrangler config**: generated at deploy with the real ids and bindings.

## 10. Deployment Methods

1. **GitHub Actions**: the default; deploys happen without anyone running anything.
    1. **Triggers**: a push to main deploys prod; PR events create, update or delete previews.
    2. **Secrets**: app secrets come from the repo's GitHub Environments.
    3. **Tokens**: the Cloudflare and Neon tokens `init` stored as GitHub secrets.
2. **Local CLI**: a developer runs a command by hand.
    1. **Uses**: trying a deploy before CI is wired, debugging, or recovering from a failed run.
    2. **Secrets and tokens**: both come from a local `.env.secrets` file.
3. **Same result**: both methods run the same CLI commands, so a deploy behaves identically either way.

## 11. Lifecycle

1. **Push to main**: deploys prod.
    1. **Backup**: takes a Neon backup branch of prod, with no compute, keeping only the newest 3.
    2. **Migrate**: runs migrations against prod, then installs the platform's access triggers and functions, fills any missing stored chains, and writes the app's static points.
    3. **Connect**: ensures the prod Hyperdrive config.
    4. **Secrets**: loads `production` Environment secrets onto the Worker.
    5. **Deploy**: deploys the Worker and attaches the prod hostname, with Cloudflare's placement hint set to the Neon project's region, so the Worker runs next to its database.
2. **PR opened or pushed**: creates or updates that PR's preview.
    1. **Branch**: ensures a Neon branch for the PR, copied from prod; a new copy drops prod's auth signing keys, which only prod's secret can decrypt, and Better Auth makes the preview its own. A newly generated auth secret does the same anywhere, and so does a new `dev` branch.
    2. **Migrate**: runs migrations against that branch, then the same access setup as prod.
    3. **Connect**: ensures a Hyperdrive config for that branch.
    4. **Secrets**: loads `preview` Environment secrets onto the preview Worker.
    5. **Deploy**: deploys the preview Worker and attaches its preview hostname.
    6. **HTTPS**: waits up to 10 minutes for the new hostname's certificate, retrying an HTTPS request, and fails the run naming the certificate if it never comes; prod waits the same way.
    7. **Link**: says `live at` and posts or updates the preview link on the PR, only once HTTPS answers.
3. **PR closed**: deletes that PR's preview.
    1. **Trigger**: `pull_request_target`, because GitHub can skip a `pull_request` run for a close when the PR's test merge commit is missing; it still runs only for the repo's own PRs.
    2. **Code**: the job checks out the PR's last commit, so the version that made the preview, and its `platform.jsonc`, clean it up.
    3. **By what exists**: cleanup removes whatever it finds for that PR, not only what the config says it made; see Resource Identity.
    4. **Worker**: deletes the preview Worker, its hostname with it.
    5. **Connect**: deletes its Hyperdrive config.
    6. **Branch**: deletes its Neon branch.
    7. **Files**: deletes the PR's folder in the preview bucket.
4. **Daily sweep**: a scheduled run lists every preview, asks GitHub which PRs are still open, and cleans up the rest, for any close whose cleanup never ran.
5. **Rules**: hold for every event.
    1. **Create or reuse**: every step finds by name first, so reruns are safe.
    2. **One run per PR**: a new push cancels the PR's run in progress.
    3. **Fail early**: a failed migration stops the run before deploy, leaving the running version in place.
    4. **Fork PRs**: get no secrets, so no preview.

## 12. Platform Components

1. **CLI**: holds all platform logic.
    1. **`init`**: the bootstrap's platform steps; rerunning it rewrites the workflow.
    2. **`deploy`**: deploys prod.
    3. **`dev`**: runs the app locally against its own `dev` Neon branch, with email captured to the terminal; regenerates migrations on start; when `package.json` has a `dev` script it also starts the frontend's dev server, which forwards the Worker's paths to the local Worker, so edits reload instantly; the package's Vite plugin sets that forwarding up.
    4. **`preview`**: creates or updates a PR's preview.
    5. **`cleanup`**: deletes a PR's preview.
    6. **`ci`**: run by the workflow; reads the GitHub event and runs `deploy`, `preview` or `cleanup`.
    7. **`db generate`**: writes new migrations from the platform's tables and the app's schema; `--custom <name>` writes an empty one the app fills with its own SQL, such as moving data; `--rename <old>=<new>` and `--create <new>` answer drizzle-kit's rename questions.
    8. **`destroy`**: deletes everything the platform created for an app, prod and previews; `--data` also drops the prod database's tables. It lists what will go, makes the user type the app's name, then asks a final Y/N.
    9. **`upgrade`**: the one command that rewrites an older `platform.jsonc` to the current shape, and adds what `new` now writes that the app lacks, never changing what the app has: a test script and vitest when it has no test script, and `embedded-postgres` when it has none.
    10. **`previews`**: lists every preview that exists, with its pull request's state and the pieces found; changes nothing.
    11. **`apps move`**: gives the app's name to the repo it runs in; only ever suggested by the error that needs it.
    12. **`db run <file> --pr <n>`**: runs a file of SQL on a preview's database in one transaction, such as load test data; it refuses prod.
    13. **`db stats [--pr <n>] [--reset]`**: lists the database's costliest queries from `pg_stat_statements`, turning it on the first time; `--reset` clears the counts before a measured run.
    14. **`--dry-run`**: prints what would be created, changed or deleted, and changes nothing; `new` lists the files it would write and keep and the install it would run; commands with no dry run (`skills`, `generate`, `upgrade`, `db generate`, `db stats --reset`) refuse the flag rather than ignore it.
    15. **Alignment checks**: every run stops with a fix if `platform.jsonc` has an older shape, the workflow differs from what `init` writes, or the schema has changes with no generated migration.
    16. **Resource modules**: one per resource (Worker, hostname, Neon branch, Hyperdrive config, secrets), each able to find, ensure and destroy it.
2. **Runtime library**: imported by the app's Worker; `defineApp` and its helpers, listed in App Code.
3. **App template**: the package ships `template/`, which `platform new` writes into a new app, already wired to the platform.
4. **Agent skills**: the package ships `skills/`, each a `SKILL.md`, describing how to work on an app at that version.
    1. **Version-matched**: they live in `node_modules/@celsoft/platform/skills/`, so upgrading the package upgrades them.
    2. **Copied for Claude Code**: `skills` copies them into the app's `.claude/skills/`, gitignored; `generate`, which runs on install, copies them again, so the copies always match the installed version.
    3. **Found through AGENTS.md**: the same commands write a marked block into the app's `AGENTS.md` pointing other agents at them, and rewrite only that block.
    4. **Two skills**: `celsoft-platform-setup` for creating an app and its first deploy, `celsoft-platform` for changing one.
    5. **Kept current**: every change to what apps write or run updates the skills in the same pull request.
5. **Deploy workflow**: written into the project by `init`; installs dependencies and runs `platform ci`.
    1. **Environment**: picks `production` for main and `preview` for PRs, which decides the secrets the job receives.
    2. **Concurrency**: cancels a PR's run in progress when a new one starts.

## 13. App Code

1. **Rule**: the platform writes the plumbing for anything it sets up; the app writes everything about what it does.
2. **Conventions over settings**: where a fixed name or path does the job, the platform uses it instead of a setting.
3. **No app deploys**: the app's API is the Worker entry named by `worker` in `platform.jsonc`, exporting a `defineApp` handler; every platform deploy bundles it with its imports and ships it with the pages, bindings and secrets, so apps never deploy anything themselves.
4. **Schema and migrations**: one flow for the platform's tables and the app's.
    1. **Tables**: the app defines its tables with Drizzle in `src/schema.ts` and references users through `user` from `@celsoft/platform/schema`.
    2. **Generate**: `platform db generate` (and `platform dev` on start) runs `drizzle-kit` over the platform's tables, auth when on, and the app's file, writing timestamped SQL files to `drizzle/` for the app to review and commit.
    3. **Apply**: every deploy applies new files with Drizzle's migrator, against prod after its backup, each PR's own branch, or the `dev` branch locally; the app has no migration script or setting.
    4. **Check**: `platform ci` stops a run whose schema has changes with no generated migration; CI never generates, because whether a name was renamed is the app's call.
    5. **Renames**: when a name disappears as another appears, drizzle-kit asks whether it was renamed; the platform never shows its terminal prompt, and answers from `--rename <old>=<new>` and `--create <new>` instead.
        1. **Unanswered**: `db generate`, and `dev` on start, stop with each question and the flags that answer it, and write nothing to `drizzle/`.
        2. **Unused**: a flag that answers no question stops the run the same way, so a typo never passes silently.
        3. **Errors**: drizzle-kit prints some errors, such as a schema file that fails to load, and exits 0 with no migration; the platform fails the run instead, so `testApp` and deploy never read that as up to date.
        4. **Pinned**: the answers reach drizzle-kit by rewriting its prompt call as it loads, so the platform pins drizzle-kit's exact version and stops with that fix if the call is not found.
    6. **Shape**: every table's id is a `uuid` filled by Postgres's `uuidv7()`, with snake_case columns and `created_at` and `updated_at`.
    7. **Upgrades**: a platform release that changes its tables shows up as a new generated migration in the app.
    8. **Edits**: the platform does not guard against editing a migration that already ran; the app owns its migration history.
5. **Platform provides**: through `defineApp` in the runtime library. How it stays fast on the same hardware is in [performance.md](performance.md).
    1. **Database**: `app.db`, a Drizzle client typed with the app's schema, over one `pg` pool shared with auth.
    2. **Auth routes**: every `/api/auth/*` route (sign-up, sign-in, sign-out, verification, password reset).
    3. **Session**: `app.session()`, looked up once per request, and `app.requireUser()`, which returns the user or answers 401.
    4. **Screens**: login, sign-up, forgot-password and reset pages with a default stylesheet and documented class names; `defineApp({ screens: { stylesheet } })` adds the app's own stylesheet after it.
    5. **Email**: `app.email.send()`, from `noreply@` the app's hostname in prod, captured to logs in previews and local dev. A preview really emails only the addresses in `previews.sendEmailTo` in `platform.jsonc`, such as `*@yourcompany.com`, sending from prod's domain with a Resend key of its own that only sends, made when the preview is and deleted by its cleanup; every other address stays captured, since a preview's database is a copy of prod. Each app sends from its own hostname, so the project's existing email setup is never touched: the platform registers the hostname in Resend and writes its DKIM and bounce records in the zone, tagged as its own. Mail comes from `noreply@`, with no receiving and no reply-to.
    6. **Files**: `app.files` in R2, storing, reading, listing, deleting and serving objects by path, `/` making folders, with JSON helpers; a file may carry up to 2 KB of string metadata beside its content type; a folder lists one page at a time, at most 1,000 entries, with a cursor for the next, so no call's work grows with the folder; prod has a bucket per app, and previews share one bucket under a per-PR folder, added out of sight, which closing a PR deletes and which expires after 14 days as a backstop.
        1. **Queries**: `app.files.query(path, expression, { limit, offset })` runs a JSONPath (RFC 9535) expression over one JSON file, with json-p3, and returns `{ items: [{ path, value }], total }`; the Worker reads and parses the whole file each time, so files over 25 MB are refused, as are expressions over 1,000 characters, `match()` and `search()` patterns over 100, and more than 1,000 items at once.
        2. **Expressions as input**: `jsonPath()` is a Zod string that refuses an expression that does not parse, naming where, so an endpoint takes one as a plain GET query value, such as `?where=$[?@.stars == 4]`, and its typed values arrive intact.
    7. **Live rooms**: Durable Objects rooms over WebSockets, offered as building blocks with no outside service; rooms carry messages and know nothing about documents or saving, which stay entirely the app's business.
        1. **Switch**: `"live": true` in `platform.jsonc`; no new token permission or account.
        2. **Rooms**: one per name the app chooses, such as `note:123`, each reaching one Durable Object; rooms start on first use and go idle when empty, so cost follows activity, not page count.
        3. **Joining**: browsers open `/api/live/<room>`; the app's `canJoin` decides who may join and refuses by default.
        4. **Sending**: the app's server sends with `app.live.publish(room, message)`; a browser may send to its room when the app's `canSend` allows, refused by default, with each message stamped with the sender's user id, and the app's optional `onMessage` sees every browser message on the server.
        5. **Messages**: any JSON up to 64 KB, delivered unchanged; no save hooks or merge library are built in.
        6. **Message schema**: an optional Zod schema, `live: { message }`, checks every browser message before `onMessage` and types `onMessage` and `app.live.publish`; rooms with several kinds of message use a discriminated union on a `type` field, which the docs show.
        7. **Catch up**: each room numbers its announcements and keeps the last 500 in its own storage; a reconnecting browser gets what it missed, or is told to reload.
        8. **Presence**: each room tracks who is connected and tells everyone on join and leave; quiet connections hibernate at no cost.
        9. **Client**: a small dependency-free browser client, served at `/api/live/client.js` for plain pages and exported from the package for bundled apps such as Svelte, which handles reconnecting and catching up.
        10. **Previews**: each preview Worker has its own rooms, deleted with it.
        11. **Entry file**: deploy generates a hidden entry module exporting the app's handler and the room class, so apps never export platform code.
    8. **Logs**: every Worker has Cloudflare's Workers Logs on; the platform adds no other observability.
6. **Auth behavior**: set by the platform for every app with auth on.
    1. **Private by default**: every `/api/*` route needs a signed-in user except those under `/api/public/`.
    2. **Cross-site forms**: POST, PUT, PATCH and DELETE requests sent as forms are refused unless their Origin is the app's own.
    3. **Cookie cache**: the session cookie carries a signed copy for 1 minute, so a request with a fresh cookie finds its caller without a query, and an active browser pays one session query a minute; a revoked session or a ban reaches every browser within that minute. Better Auth is built once per Worker instance, reaching each request's own connection, and the JWT plugin signs no `set-auth-jwt` header, so finding the session runs no plugin queries either.
    4. **Rate limits**: the Workers rate limiting binding guards sign-in and reset by email address and sign-up by client IP, with no database involved; counts are approximate per Cloudflare location. Every app also limits each caller on `/api/*`, server pages and `/mcp` to `rateLimit` requests a minute from `platform.jsonc`, 1,200 by default, counted per signed-in person, per API token, or per address when signed out, and answers 429 over it, so one caller cannot spend everyone's capacity. A token's allowance is spent before the token is looked up, so a refused token costs no query; a token that fails its check also spends from its sender's address, and an address with none left is refused for a minute before any lookup, so a stream of fake tokens cannot each claim a fresh allowance.
    5. **First owner**: the first account an app creates is saved with the owner role, chosen before the account is written so the sign-up reply and session say so; two sign-ups at the same instant on a new app may both become owner, which is accepted.
    6. **Owner recovery**: `npx @celsoft/platform owner reset <email>` makes that account the owner and sets a password typed into the terminal; only people holding the project's tokens can run it, and they already control the app, so no recovery secret ever exists or appears on a screen.
    7. **Signup**: invite-only once the app has its owner.
        1. **Rule**: sign-up is open until the first account exists, which becomes the owner; after that, every sign-up route on the server needs an invitation for that address.
        2. **Setting**: `"auth": { "signup": "invite" }` in `platform.jsonc`, shown in every new app's file by the template, as a comment beside the auth line it belongs to, since the template starts without auth; `"open"` reopens sign-up, and a file without it counts as `"invite"`. The deploy hands it to the Worker as `AUTH_SIGNUP`.
        3. **Who invites**: people with the owner or admin role, read from the user table on each call rather than the cached session, so a new owner may invite at once and a removed admin may not.
        4. **Other ways in**: an open organization invitation, or an access grant to an email address, also lets that address sign up.
        5. **Invitations**: one email address each, 14 days, used up when that address signs up; the address is confirmed by email as today, so a forwarded link helps no one else.
        6. **Screen and calls**: `/invites`, like `/tokens`, where the owner and admins invite by email, see open invitations and revoke them; the same calls are `app.invites` in code and `/api/platform/invites` for browsers; the email links to `/signup?email=...`.
        7. **Refusal**: the Worker checks `/api/auth/sign-up/email` before Better Auth sees it, and refuses an uninvited address with a 403 and "This app is invite-only; ask an admin for an invitation", the same whether or not it has an account. The table is `signup_invite`, in the platform's schema, so `db generate` adds it to each app's migrations.
        8. **Rollout**: upgrading closes sign-up for every app with an owner, the demo included, said in the release notes; previews follow prod's rule. The smoke test puts its test owner's invitation into the preview's database with `db run`, makes it the owner with `owner reset`, and invites everyone else through `/api/platform/invites`; the load test invites its user with `db run`.
    8. **Organizations**: the platform's own organizations, teams, members and invitations, behind `auth.organizations` in `platform.jsonc`, replacing Better Auth's organization plugin so no role checks run beside control points; turning it off hides its routes and keeps its tables and data.
        1. **Names**: an organization is the top-level group people join, and a team is a group inside an organization; teams hold no teams. Docs, the skill and the demo use both words only that way.
        2. **No roles**: members carry no roles; who may invite, remove, create teams or change settings is decided by control points, and the built-in Admins team does what an admin role would.
        3. **Membership**: `app.organizations.requireMember(organizationId)` throws a 404 unless the signed-in user belongs, so outsiders cannot tell an organization exists.
        4. **Explicit organization**: endpoints take the organization they act on as an input, such as `/api/orgs/:org/notes`; sessions carry no active organization.
        5. **Owner columns**: `...owner()` from `@celsoft/platform/schema` adds `userId` and an optional `organizationId`, each referencing the platform's tables and deleted with them, for the app's own queries.
        6. **Calls**: `app.organizations` creates, lists, renames and deletes organizations, invites and removes members, and creates teams and changes their members; browsers reach the same under `/api/platform/`, answered by the platform before the app.
        7. **Who may**: each call checks the organization's or the team's point: reading needs `read`, renaming `write`, deleting `delete`, creating teams `create`, and inviting, removing others and changing a team's members `manage`; anyone may leave, except the last admin.
        8. **Invitations**: emailed with a link to `/login?invitation=<id>` and accepted by whoever signs in with that confirmed address, so the id is no secret; an invitation can also name a team. People see the invitations sent to their confirmed address and may accept or decline them.
    9. **Access**: who may do what to an app's resources, through control points in `app.access`; see App Code, Access.
    10. **API tokens**: personal tokens for scripts, behind `"auth": { "apiTokens": true }`, through Better Auth's API key plugin, which stores only hashes; while off, its routes answer 404 and tokens are never accepted, and its table exists whenever auth is on.
        1. **Sending**: `Authorization: Bearer <token>` on `/api/` outside `/api/auth/`; the request runs as the person who made the token. A token is never accepted on `/api/auth/*`, so it can never make tokens, change a password or touch the account, and `/mcp` takes only OAuth tokens.
        2. **Cap**: the creator picks the token's highest level, `read` to `manage`, defaulting to `manage`; every control point check gives it at most that, an endpoint declared `{ level }` refuses a token capped below it, and a `read` token is refused on every method but GET, HEAD and OPTIONS. A GET carries arrays and objects in bracket notation, so structured reads stay open to read tokens.
        3. **Lifetime**: 90 days unless the creator picks another length, at most 365, never unlimited; tokens cannot be updated.
        4. **Making**: only a name, a lifetime and a cap are taken; Better Auth's server-only settings are dropped.
        5. **Screen**: `/tokens`, styled like `/login`, lists the signed-in person's tokens with name, level, last use and expiry, makes one shown exactly once, and revokes; apps may build their own on the same routes, `/api/auth/api-key/create`, `list`, `get` and `delete`.
        6. **Refused**: an unknown, altered, expired or revoked token, one whose owner is gone, or one whose cap is no level, is a 401, even beside a good cookie.
        7. **Checking**: one query reads the token and its owner, refusing a disabled, expired or revoked token and a banned owner; the last use is written at most hourly, which is the accuracy the screen shows.
7. **App writes**:
    1. **API**: routes, request handling and validation, with public routes under `/api/public/`.
    2. **Data**: tables in `src/schema.ts`, reviewed migrations, and every query.
    3. **Pages**: the frontend, any server pages, and any styling of the auth screens.
    4. **Content**: what its own emails say and how its files are organized.
8. **Access**: who may do what to an app's resources, through control points, kept in the app's Postgres database and reached through `app.access`, behind `"access": true` in `platform.jsonc`, which needs auth; its tables exist whenever auth is on.
    1. **Control points**: a control point gates one resource, such as one note, and is where access is checked and where a permissions page appears.
    2. **Identity**: a control point is identified by its resource, any value the app chooses, as long as it is globally unique, such as a note's id.
    3. **Principals**: a person, a team, an organization, Everyone, which matches every visitor, signed in or not and is granted `read` only, or the owner, which matches whoever has the owner role when a check runs, so an app owned by one person needs no organization and no address in code; principals only describe who belongs to what.
    4. **Static points**: declared in `defineApp` as `access: { points }`, written by every deploy and `dev` after migrations, never by a request, with their grants replaced each time, so they are reviewed in code and exist before the new code serves; at runtime their grants, links, parent and inheritance cannot change.
    5. **Dynamic points**: created by the app at runtime with `app.access.create(id, { parent, inherit, grants })`, whenever it sees fit, by a signed-in user; whoever creates one is always granted `manage` on it. Ids starting `organization:` and `team:` belong to the platform's own points for organizations and teams, which move and go only with them.
    6. **Parents**: a dynamic point's parent must already exist, and naming it requires at least `create` on it.
    7. **Levels**: one fixed ladder, each level including the ones below it: `read`, `create` (add things under it, such as notes in a team), `write`, `delete`, `manage` (change grants). Apps declare no permissions; an unusual action is mapped onto a level or checked by the app.
    8. **Grants**: a point is granted to one or more principals, each at its own level. Only users with `manage` on a point change its grants and whether it inherits, granting up to `manage`.
    9. **Email grants**: a grant can name an email address, and becomes a grant to that person when they sign up and confirm it.
    10. **Across organizations**: points under an organization can be granted to that organization, its teams and any person, never to another organization or its teams.
    11. **Sharing email**: a new grant to a person or an email address sends them an email from `noreply@` the app's hostname with a link to the path the app gives; the app may give its own `subject` and `text`, or send none; teams, organizations and changed levels get none; it is sent after the answer, so a failed email never fails the grant; previews and local dev capture it, except for the addresses previews may email.
    12. **Inheritance**: a point has its own grants and can also be set to inherit, so a check also uses its parents' grants, walking up until a point that does not inherit.
    13. **Resolving**: each of the user's principals (themselves, their teams, their organizations and Everyone) walks up on its own and stops at its nearest matching grant, and the user gets the highest level across their principals; so a grant to a narrow principal can lower that principal's level on one resource, while a grant to a broad one never lowers a narrower one.
    14. **Links**: an exception to principals; a link carries a secret token and gives anyone holding it, signed in or not, the link's level on that one point only, never walking up or down, until it expires or is revoked; it carries `read`, `create` or `write`, never `delete` or `manage`. A request carries the token in its `x-access-link` header, which the generated browser client fills from the page's `#link=<token>` fragment, so tokens never reach server logs; the client also posts it once to `/api/platform/link`, which keeps it as an HttpOnly cookie for its point so plain links such as downloads count it; only a hash of each is stored.
    15. **Admins**: every organization has a built-in Admins team whose members always get `manage` on every point under the organization's point; whoever creates an organization joins it, and the platform refuses to remove an organization's last admin.
    16. **Organization and team defaults**: a new organization's point grants the organization `read`, and a new team's point grants the team `write`, both changeable afterwards.
    17. **Creators stay**: a creator's `manage` is a grant to them personally, so it outlasts their leaving a team or organization; admins remove it when needed.
    18. **Checking**: the platform never checks on its own; each endpoint declares `access: { point, level }`, the point being an input field or a function of the input, sync or async, returning one id or a list of them, of which the first that exists is checked and only that one, so a refusal never falls through to the next, `{ level }` (anyone signed in, no point, and an API token needs that cap) or `"anon"` (anyone at all, no point), and an endpoint that declares nothing stops the app at start, with access on or off; with access on, each page route declares one too, and the app answers every request with a 500 naming the route until each does. `"user"` stops the app at start, naming `{ level }` as its replacement. Over the API the path agrees: an `"anon"` endpoint sits under `/api/public/` and a `{ level }` one never does, or `generate`, `dev` and the deploy stop naming it.
    19. **The check**: takes the current user and a point's identifier, and answers 404 when the user has less than `read`, the same as a point that does not exist, so people cannot tell what exists; otherwise it returns the user's level, which the handler compares before writing or deleting.
    20. **Tokens and jobs**: with an API token, a check returns the lower of the owner's level and the token's cap; a background job carries the user it acts for and checks as them; code acting as the app itself uses `app.access.asApp()`, which skips checks.
    21. **Lists**: `await app.access.readable(column)` and `allows(level, column)` are filters for the app's own query, such as `.where(await app.access.readable(notes.id))`, so the database returns only readable rows in one query, with paging and counts still correct.
    22. **Lists of ids and everyone's view**: `filter(ids, level)` returns, in order, the ids the caller has `level` on, in one query, for ids that are not a column of the app's tables, such as paths in files; `asEveryone()` is an Access bound to anyone signed out with no link, so only Everyone's grants count and its answers are the same for every visitor; it only reads. It is the one part of `app.access` a page handler may use, so a site-wide listing such as a contents page leaves out what not everyone may read while staying one cacheable copy for every visitor.
    22. **Moving**: a platform call changes a point's parent, requiring `manage` on the point and `create` on the new parent; its grants travel with it.
    23. **Deleting**: `app.access.remove(id)` needs `delete`, removes the point and every point under it with their grants and links, and returns their ids so the app deletes those resources in the same transaction; deleting a person, team or organization deletes every grant it holds, and an organization or team takes its points with it.
    24. **Queries**: each point's chain is stored in `access_ancestor`, kept by triggers on `access_point` that the deploy installs, so a check reads it by index instead of walking parents, at most a fixed number of levels as a backstop; a move or an inheritance change rewrites only the chains above the changed point. The rules live in the PL/pgSQL function `platform_access_level`, which each database connection plans once; the caller's teams and organizations are worked out once per statement, so a list filter pays for them once. Within one request a point's level is asked once and remembered until the request changes any grant, link, point or membership; nothing is cached between requests, so a removed member or a revoked grant takes effect on the next request. Every change to the tree (create, move, remove, inheritance) takes one lock, so two at once never leave a stored chain stale. A JSON read gets an `ETag` from its body and `private, no-cache`, so a browser asking again for data that has not changed gets a `304` with no body; the read still runs, so this saves transfer, not database work. Prod logs the `Server-Timing` of one request in 100, never sending it to the caller; previews and `dev` send it on every response.
    25. **Files**: files are stored in R2 under keys that never change, such as `files/<id>`, and where they sit lives only in their points' parents, so moving a file or a whole folder is one row, never a copy.
    26. **Later**: a Durable Object store for grants stays an option if checks ever need to be faster than a Postgres query.
9. **Escape hatches**: every helper exposes the tool underneath, so an app is never boxed in.
    1. **SQL**: `app.db` is Drizzle itself, with raw SQL through its `sql` tag.
    2. **Auth**: `app.auth` is the full Better Auth instance and API.
    3. **Bindings**: `app.env.DB` and `app.env.FILES` are Cloudflare's own bindings.
10. **Auth setup**: owned by the platform and never copied into apps, so upgrades can change it safely; permissions live in control points.
11. **Left out**: GitHub sign-in.
12. **Endpoints**: typed functions an app declares once and serves over its API, MCP, or both; some choices are still open.
    1. **Zod only**: every type an app writes is a Zod schema; whatever the API and MCP need beyond that is the package's wrapping, never the app's.
    2. **Named**: declared by name in `defineApp`'s `endpoints`; the name is the MCP tool name, so it stays stable when a path changes.
    3. **Where served**: each endpoint says `serve: ["api"]`, `["mcp"]` or both; only an API endpoint has a method and path.
    4. **URL inputs**: API endpoints take inputs from the path, the query and the JSON body, merged into one object matching the input schema; MCP passes that object directly.
    5. **Library**: oRPC does the API's path, query and body mapping and string conversion behind the package's wrapper, so apps never see it; MCP is the package's own: the official MCP SDK handles the protocol, and the package registers each MCP endpoint as a tool with its Zod schemas.
    6. **Types**: input and output are Zod schemas, which give the TypeScript types, the runtime checks and the JSON Schema MCP describes tools with.
    7. **Outputs checked**: every response is validated against its output schema; a mismatch is a 500, logged.
    8. **Errors**: a handler fails by throwing one typed error; over HTTP it is that status with `{ error }`, over MCP a tool result with `isError: true` and the message, input check failures included, as MCP asks so a model can correct itself.
    9. **Access**: the existing path rule; `/api/public/` needs no user, every other `/api/` path needs one, MCP calls always carry a signed-in user, and each endpoint declares the control point it checks or that it checks none.
    10. **Hand-written routes**: the `defineApp` handler stays for downloads, streaming and webhooks, under `/api/`: a path outside it that no file, page or platform route answers gets the one 404 page, never the handler, so a broken link is a 404 for everyone and `app.routes` agrees; both live in the package's request handling, so the app only writes its functions.
    11. **MCP sign-in**: AI clients connect with OAuth 2.1 served by Better Auth's MCP plugin; a person approves a client once, its calls run as that person, and its registered clients, tokens and consents add auth tables and a consent screen.
    12. **Frontend calls**: frontends call `call("getNote", { id: 42 })` from the package, which builds the URL from the endpoint's path and input and returns the output typed from its Zod schemas; oRPC's client does the URL building underneath, hidden; the paths come from a generated file the frontend imports.
    13. **Generated folder**: the package writes generated files into a gitignored `.platform/` folder in the app, such as the endpoint path list, generated on install, when `dev` starts and at deploy; the deploy's temporary files move there too.
    14. **Uploads**: an endpoint input field `upload({ maxBytes, types })` takes a file, so an upload gets declared access, token caps, `invalidates` and both doors like any endpoint. The handler gets a `File`, checked against `maxBytes` (10 MB by default, at most 100 MB, a Worker's body limit) and `types` (such as `"image/*"`) before it runs; a body whose content-length exceeds the endpoint's files plus 1 MB is a 413 before it is read. Over the API it is `multipart/form-data`, which oRPC decodes and the generated client and testApp send for a `File` passed to `call`; a form post carrying `Authorization` skips the cross-site form check, since a forged form cannot set it. Over MCP, whose tool arguments are JSON, the field is `{ name, type, base64 }`, capped at 5 MB, since larger files through an AI client are impractical; the platform checks the encoded length before decoding and hands the handler the same `File`. A `url` the platform fetches is not offered, since the Worker would then fetch addresses a caller chooses.
13. **MCP**: the app's MCP endpoints served to AI clients, behind auth.
    1. **Switch**: `"mcp": true` in `platform.jsonc`, which needs auth; off by default, and while off `/mcp`, the OAuth routes and the consent screen do not exist.
    2. **Route**: the app's Worker answers `/mcp` and OAuth discovery under `/.well-known/`; each call is one stateless request, run as the user the token was issued to.
    3. **Tokens**: JWTs bound to the app's `/mcp`, checked against signing keys read from the app's own database, since a Worker cannot fetch its own hostname.
    4. **Screens**: AI clients sign in through the built-in `/login`, which carries the OAuth request through, then approve on a built-in `/consent` screen.
    5. **Tables**: the JWT and MCP plugins' tables are installed for every app with auth, so turning MCP on never needs a migration.

14. **Server pages**: pages the Worker renders on each request, only for content identical for everyone allowed to see it, such as share previews, printable views and pages search engines must read.
    0. **Rendering rule**: the Worker renders HTML only for content that is identical for everyone allowed to see it. Anything that depends on who is looking or on what they have done (sign-in state, saved choices, checkmarks, admin screens) is never rendered on the server; the browser adds it with JavaScript after the page loads. A page's access gate (item 11) decides who gets the page, never what it says, so content only some may see gets a route of its own whose gate admits only them, such as drafts under `/preview/*path` gated at `write`; a query string such as `?preview` never changes who may see a page. A page can mix both: the server renders the shared content in its default state, such as a checklist with every box unchecked, and the browser fills in the visitor's own state. This is the same line as the edge cache (item 7): one kept copy serves everyone who passes the gate.
    1. **Claiming a path**: the app claims a path such as `/notes`, and the Worker answers it and everything below it, such as `/notes/7/edit`, with no static file ever served under it and no `*` to write; every path not claimed is still served from the static files.
    2. **Claimable**: plain segments, never a parameter or a trailing slash, so a parameter is never the first segment of a URL and vanity URLs sit under a prefix, such as `/u/ann`; the root is a special claim, `page({ path: "/", routes: { "/": handler } })`, answering `/` alone with no routes below it, so every other path stays static and a static `index.html` still serves the single-page fallback; like any claim it wins over a static file at its own path; never under a path the platform answers itself, which one list in the package names with the setting that turns each on (the sign-in screens, `/invites`, `/tokens`, `/api/auth/*`, `/api/platform/*`, `/api/live/*`, `/mcp` and `/.well-known/*`) and which the Worker's routing, this check, `app.routes` and the skill all read, and never the same as or nested in another claim.
    3. **Pages in code**: `defineApp`'s `pages` declares each with `page({ path, routes })`, such as `routes: { "/": ..., "/:id": ..., "/:id/edit": ..., "/*path": ... }`, where `"/"` is the claimed path itself and a last `*name` segment takes the rest of the path at any depth, for apps whose paths are made after the deploy, such as pages people save at any depth; segment by segment, text wins over `:name`, which wins over `*name`, so `/new` beats `/:id`, which beats `/*path`; and a path under the claim that no route matches is the same 404 a refused visitor gets (item 11); a page may give its claim a `notFound` answer of its own, such as JSON for a data claim, which then answers every 404 under it, missing and refused alike, always as a 404 and never kept.
    4. **Deploy**: the platform reads the claims from the Worker's code, as it reads the endpoints for the browser client, and routes each claim and everything below it to the Worker before static files.
    5. **Parameters**: a route gets its `:name` segments decoded as strings, and its `*name` as the rest of the path's decoded segments joined by `/`, one or more of them, none empty and none holding an encoded `/`, which would read the same as two; `*name` is only ever the last segment; a route is a function or `route({ params, access }, handler)`, whose Zod `params` checks and converts them as an endpoint's input does; a value it refuses is a 404.
    6. **Rendering**: a handler returns HTML as a string, sent as `text/html`, or a whole `Response` such as a redirect; it renders with any library the app likes, with `app.db` and the rest of `app`, except `app.session()`, `app.requireUser()` and `app.access`, which throw naming the route: the handler is blind, so its HTML can depend only on the URL and the data, never on who asked.
    7. **Caching**: static files are cached by Cloudflare, free, without the Worker; auth and API responses are never cached; a server page is uncached unless its route opts in with `route({ cache: true }, handler)`, kept 60 seconds, or `cache: { seconds }`.
        1. **Any page**: gated or not, any route may opt in, for 1 to 3,600 whole seconds; anything else throws when the page is defined, which stops `generate`, `dev` and the deploy with the fix. Per-person caching is not offered.
        2. **Cache API**: the Worker stores and reads copies with Cloudflare's Cache API, in each data center, so static files stay free; Workers Cache is not used, since turning it on bills every static file request.
        3. **Shared behind the gate**: the gate runs before the cache is looked at, and everyone who passes it, signed in or out, with a link or a token, gets the same kept copy, which is safe because the handler is blind; only `page()` routes are ever kept, never the hand-written handler's answers; only a GET answered 200 without `Set-Cookie` is kept, never a HEAD, an error page or a refused 404, and browsers are told `no-store`, so only the Cache API holds a copy. An uncached route's HTML string goes out `no-store` too; a `Response` its handler returns keeps the handler's headers. A `platform-cache: hit` or `miss` header says which happened.
        4. **Versions, not purges**: a copy's key is the deploy's version (the `CF_VERSION_METADATA` binding), the app's clear version, the page's version, and the path and the query parameters the route names in `cache: { query }`, sorted, under a path no page can claim. Every other parameter is left out of the key and removed from the request the handler gets, so a cache buster such as `?v=<time>`, a tracking tag or a bot's random query string gets the kept copy and never forces a render, and the handler can never answer differently for a parameter the key ignores; browsers still key on the whole address, so a buster still works against any browser copy. A query string picks a copy but never who may see it, so anything only some may see goes on its own gated route (item 0). `app.cache.clear()` bumps the app's version, a Postgres sequence, so it never waits on another writer; `app.cache.invalidate(path)` bumps that path's row in `platform_cache_page`, covering every query string of it. Old copies are simply never asked for again and expire on their own, so nothing is purged: no Cloudflare purge token, no purge rate limits shared across an account's apps, and every data center sees the change.
        5. **Within a second**: each Worker instance remembers a path's versions for one second, so a page costs at most one tiny query per instance per second however many visitors it has, and a clear or an invalidate is seen everywhere within a second. The app calls them after its write commits. Without a database, only the deploy version applies.
        6. **When to clear**: both cost one tiny query; `invalidate(path)` keeps every other page cached, and `clear()` makes every page render once more on its next visit, so an app whose templates span pages may clear on every write, which suits sites read far more than written.
        7. **Declared by endpoints**: an endpoint's `invalidates` (`"all"`, a list of paths, or a function of the input and output) is run by the platform once the handler succeeds and before the answer goes out, over the API and MCP alike; `defineApp`'s `invalidates` applies to every endpoint but a GET that sets none of its own. A failed handler empties nothing; a failed emptying is logged and the write still answers success, its pages expiring within `seconds`. Hand-written routes, live messages and jobs call `app.cache` themselves.
        8. **Setup**: deploy and `dev` create the sequence and table after migrations, as they install the access triggers; requests never do, and a page whose version cannot be read is served uncached, never stale.
        9. **Cost**: a hit is still a billed Worker request, the same as today, but skips the handler and its queries.
    8. **Methods**: pages answer GET and HEAD only; changes go through endpoints.
    9. **Assets**: a claimed page links its CSS, scripts and images from unclaimed paths such as `/assets/`, as the auth screens do with an app stylesheet.
    10. **Errors**: a thrown `EndpointError` is a small HTML page with its status and escaped message, except a 404, which is the one 404 page (item 12), its message logged and never shown.
    11. **Access gate**: `route({ access }, handler)` decides who gets the page, checked before the handler and the cache: `{ point, level }`, the point a parameter or a function of the parameters returning one id or a list, first existing checked, as endpoints declare it, so a path can be gated by its own point or else the nearest folder's above it; `{ level }` for anyone signed in; or `"anon"` for anyone at all. With access on, every route declares one, and the app answers every request with a 500 naming the route until each does.
    12. **One 404**: a refused visitor, a missing point, a path no route matches, a handler's own 404 and any path outside `/api/` that nothing answers all get the same 404 page, so none of them says which paths hold something. Signed out, it offers Sign in and Sign up, each returning to the page through `next`; nothing redirects unless the visitor clicks.
    13. **Links on pages**: browsers never send the part of the address after `#`, so the 404 page's script, finding `#link=` there, drops it from the address, posts it to `/api/platform/link`, which keeps it in an HttpOnly, same-site cookie, and reloads; the cookie then counts on pages, downloads and the API alike. The token never travels in a query string, which would put it in logs, history and Referer headers.
    14. **API tokens**: `Authorization: Bearer` counts on page GET and HEAD as on the API, capped at the token's level.
    15. **No framework server builds**: framework apps use their static or build-time output, and anything rendered per request is a server page in the platform's Worker.
    16. **What answers a path**: `app.routes.serves(path)` says what answers a GET of a path, `"platform"`, `"page"`, `"endpoint"`, `"file"` or `"fallback"` (the frontend's `index.html`, with `spa`), or `null` for a 404, so an app can check its own links; it reads lists built into the Worker and sends no request. The deploy lists the frontend folder's files after the build into the Worker's entry module, since a Worker cannot list its static files and, with `spa`, asking for a missing one answers 200; a hand-written handler's paths are not known.

## 14. Upgrades

1. **Versioning**: the CLI and runtime library release together under one version.
    1. **One build**: the demo depends on the workspace's own build (`workspace:*`), so it always runs the CLI and runtime beside it in the repo.
    2. **Stable workflow**: the workflow holds no logic, so it rarely changes, and rerunning `init` updates it when it does.
    3. **Template**: used only to create an app, never rewritten; `upgrade` adds only the template's files and entries an app lacks.
    4. **One Drizzle**: `drizzle-orm` is a peer dependency, so the app and the platform share one installed copy.
2. **Tested**: any PR that changes the platform version gets a preview with the new version and a prod `--dry-run` of the prod-only steps.
3. **Detection**: the platform acts on what exists, not on version numbers.
    1. **Converge**: every run compares the cloud to what the version wants and fixes the difference.
    2. **Structural changes**: a resource module also finds a resource's old form and converts it.
    3. **Config shape**: the CLI recognizes an older `platform.jsonc` by its fields, with no version number for anyone to write; other commands stop and point to `upgrade`, which rewrites it for the project to review and commit.
4. **Release rules**: what each kind of release may do.
    1. **Minor and patch**: never require project changes beyond committing the migration `db generate` writes when the platform's tables change.
    2. **Compatible within a major**: resource changes only add, so mixed versions and rollbacks keep working.
    3. **Majors only**: breaking runtime changes, new token permissions and new secrets.
    4. **Preflight**: every run checks tokens and secrets first and stops with exact fix instructions.
    5. **One major at a time**: projects never skip a major.
    6. **Latest major**: the only version that gets fixes.
    7. **Additive**: a new feature ships in a minor release, off until a project turns it on in `platform.jsonc`.
5. **Compatibility date**: set by the project in `platform.jsonc`, never changed by the platform.

## 15. Testing

1. **Dogfood**: the platform repo holds a demo app built with the platform as far as it can be.
    1. **Demo app**: a real, usable app (proposed: shared notes) living in the repo with its own `platform.jsonc`, in an account and zone the maintainer owns.
    2. **Demo first**: no feature ships until the demo uses it, so the running app always uses everything the platform offers.
        1. **Auth and email**: sign-up, login, verification and reset emails.
        2. **Files**: attachments on notes.
        3. **Live rooms**: team notes inside an organization, changing live with presence.
        4. **MCP**: team notes are tools, plus an MCP-only tool listing the user's teams; the preview smoke test signs in as an AI client and calls them.
        5. **Access**: personal notes shared by email and by link, with a list of notes shared with you.
    3. **No CI deploy**: CI never deploys the demo; apps deploy through the Platform Instance (section 16), and the framework's deploy commands are going away.
    4. **Release**: each push to main runs the platform's tests and template test, then publishes `@celsoft/platform` to npm when its version is new; the instance is never published, since each org's copy of the repo is what it runs.
2. **Fast tests**: resource modules run against in-memory fakes, covering every event's steps with no cloud account.
3. **Template test**: scaffolds an app from the template, builds it, and runs the test the template ships.
4. **App tests**: `@celsoft/platform/testing` runs an app's real runtime in its own tests, never a mock of the platform.
    1. **Why the platform**: apps reach the database, files, email and auth only through `app`, so only the platform can build one for a test.
    2. **Real code**: routing, access checks, token caps, validation and auth are the platform's own; only the cloud behind them is local.
    3. **Database**: Postgres 18 or later, as Neon runs, on a socket, one server for every test process of an app, so parallel test workers never each start one: processes register their pids in a folder named after the app, the first to take its lock starts the server and writes its address, and the rest connect; a separate process stops it once no registered process is left, however they ended, and its data stays for the next run. One template database, named by a hash of the schema, every file it imports, `drizzle/` and the static points, is copied for each `testApp` and dropped on `close`; when none exists yet, one process under a Postgres advisory lock checks the schema has no change without a migration, which stops testing, and builds it, while the rest wait, and older templates go.
    4. **Stand-ins**: R2 is a bucket in memory, Resend an outbox, and live rooms a list of what was published; browsers cannot join a room in a test.
    5. **Calls**: through the same client browsers use, as a signed-up person, an API token, or no one; sign-up goes through the app's own, inviting the address when sign-up needs it.
    6. **Tool versions**: through `package.json`, never a tool manager's files: Postgres from the app's `embedded-postgres` dev dependency, prebuilt for each machine, or else one on the `PATH`; Node 24 or later in the platform's `engines`, checked by every command.
    7. **Demo**: tests itself this way, as any app would.
6. **Fork PRs**: get no secrets, so a maintainer runs the end-to-end tests before merging.

## 16. Platform Instance

The direction the platform is taking: instead of each app deploying the platform for itself, an org deploys the platform once, as its own Platform Instance, and the instance deploys the org's apps from their repos. Setting it up and deploying apps are defined here; updating the instance itself comes later.

1. **What it is**: one deployment of this repo in an org's own Cloudflare account, which will create and deploy the org's apps from their GitHub repos, wired through a GitHub App of its own.
2. **One per org**: every org runs its own instance; nothing is shared between instances, the GitHub App included, and there is no central service.
3. **Roles**: top to bottom.
    1. **Super admin**: installs and uninstalls the instance.
    2. **Platform admin**: adds, updates and removes apps, and names each app's admin; updates the Sources apps deploy.
    3. **App admin**: owns one app and everything it does.
4. **Principles**: hold however the instance is built.
    1. **Scoped security**: each role acts only within its scope, and nothing at a lower layer can gain the powers of a layer above it, an app reaching the Cloudflare account included.
    2. **Visibility flows down**: every admin has full view of the layer below.
    3. **Trust doesn't matter**: who writes an app's code is irrelevant; the scopes protect everything else.
    4. **No per-app wiring**: pointing the instance at a repo is all an app will need.
5. **Two setup phases**: initial setup, below, needs only Cloudflare and GitHub; complete setup, on the admin page, gives the instance what deploying apps needs.
6. **Deploying the instance**: the repo's root is the instance.
    1. **Deploy to Cloudflare**: the button in the README clones the whole repo into a new repo in the org's GitHub account, not a fork, and connects it to Workers Builds, which deploys the root.
    2. **Every push deploys**: Workers Builds deploys each push to the clone's `main`; the instance's **Update** merges this repo's newer versions into it (item 18).
    3. **Push is super admin power**: whoever can push to the clone's `main` controls the instance's code and the token it holds, so push access belongs to super admins only, like membership in the Cloudflare account.
    4. **Its own storage**: the instance keeps its state in a Durable Object the deploy creates, so the button needs nothing filled in.
    5. **Where it lives**: `wrangler.jsonc` at the root deploys `apps/instance`: its Worker in `src/`, its pages in `src/client/`.
    6. **The framework package**: the instance builds from the code in its own copy of the repo and is never installed from npm. Apps install the framework, `@celsoft/platform`, from npm: its runtime, testing and local tools, which the instance's build uses too; nothing in it deploys.
7. **Initial setup**: what the super admin does, all in the browser.
    1. **Prerequisites**: a Cloudflare account on Workers Paid and a GitHub account.
    2. **Start**: on the repo's GitHub page, click **Deploy to Cloudflare**.
    3. **Sign in**: sign in to Cloudflare; the first time, connect GitHub and pick the account or org that will hold the clone.
    4. **Create**: confirm the repo and Worker names, `platform` by default, and click **Create and deploy**; the build runs on Cloudflare, about two minutes.
    5. **Open it**: visit the Worker's address, which shows the setup form.
    6. **Reserve it**: click **Create token**, which opens the Cloudflare dashboard with the token's permissions filled in; create it, paste it into the form with your email, and submit.
    7. **Claim it**: the page lists each step setup finished and says one step is left, with a **Sign in as** button naming the reserved email and the form behind a "Wrong email, or no code arriving?" toggle; sign in with the code Cloudflare emails to that address, and you are the super admin, on the admin page, which starts complete setup.
8. **States**: the instance is always in one, and its address shows the page for it.
    1. **Unclaimed**: the setup form.
    2. **Reserved**: a valid token and an email were submitted; the page shows which email it waits for, and the setup form stays open below it.
    3. **Claimed**: the reserved email signed in; the address leads to the home page behind Cloudflare Access.
    4. **Moves**: a valid token and email move Unclaimed to Reserved, and in Reserved replace the reservation; the reserved email's first sign-in moves Reserved to Claimed.
    5. **Reset**: in Claimed, the instance's address shows **Sign in** and a "Lost access to your sign-in email?" link to the reset form at `/reset`, which takes a valid token and an email and moves the instance back to Reserved for that email, so a super admin who loses their email recovers through the Cloudflare account.
9. **Valid token**: checked on every submit, which carries its own token, so claiming never rests on a cookie.
    1. **Same account**: the token must reach the account running this very Worker, found by the Worker's running version; a token for any other account is refused.
    2. **Permissions**: one token does everything the instance does, from claiming to deploying apps: Workers Scripts Edit, Account Settings Read, Access: Apps and Policies Edit, Access: Organizations, Identity Providers, and Groups Edit, Hyperdrive Edit, Workers R2 Storage Edit and Workers Containers Read on the account, and Zone Read, DNS Edit and Workers Routes Edit on all zones, checked against every domain the account has. A token missing any is refused before anything changes, naming every one missing at once; Access permissions are checked by using them, since an account that never used Access refuses every Access call until claiming switches it on. **Create token** opens Cloudflare's account token page with them filled in, and the form lists them too.
    3. **Kept**: the accepted token becomes the Worker's own secret, replacing any earlier one; it is never shown again and goes nowhere but Cloudflare's API.
10. **Sign-in**: Cloudflare Access, from the Zero Trust part of the account, free for up to 50 users.
    1. **Set up by the instance**: reserving creates what is missing, using the token: the Zero Trust organization, the one-time PIN login, and an Access application covering the instance's `/admin` path with one rule allowing the reserved email.
    2. **Email codes**: Cloudflare sends the codes itself, so no email service is needed.
    3. **Checked twice**: Access stops anyone else before the Worker, and the Worker also checks the `Cf-Access-Jwt-Assertion` header on every `/admin` request: Cloudflare's signature, the application's audience, and that the email is the super admin's.
    4. **Access off**: an account that has never used Access answers every Access call with a 403, `access.api.error.not_enabled`, which the instance tells apart from a missing permission; it then tries to create the Zero Trust organization itself, and if Cloudflare refuses, the form says to open Zero Trust in the dashboard, click **Enable Access**, choose the Free plan, and submit again.
    5. **Outside `/admin`**: the setup and reset forms stay public, since each needs a token for the account.
11. **Getting back in**: each case and what the super admin does.
    1. **Before Create and deploy**: click the button again.
    2. **After Create and deploy**: the build carries on without the browser; open the Worker's address from **Workers & Pages** in the dashboard.
    3. **Token lost before pasting**: Cloudflare shows a token once, so create another and delete the unused one.
    4. **Token refused**: the form says why; fix it and submit again.
    5. **Wrong email, a restart while waiting, or an expired code**: submit a token with the right email again, or ask Cloudflare's sign-in for a new code.
    6. **Someone else opens the address**: without a token for the account they can do nothing.
    7. **Signed out later**: sign in again with a new code.
12. **Admin**: once claimed, `/admin` is the super admin's two setup steps, then the admin interface; every step and setting is checked by the instance before it counts, and says what it confirmed or the sentence that stopped it.
    1. **Look**: every page is built with Service Dark's kit, copied into `apps/instance/src/client/lib/service-dark/` as it ships, in Svelte 5 built by Vite; `wrangler.jsonc`'s build command builds them on every deploy, and the Worker serves them as static assets, with a JSON API under `/api/` (claiming) and `/admin/api/` (behind Access).
    2. **Setup, step 1, the GitHub App**: the instance sends GitHub a manifest from the browser, under the org the app repos live in or the super admin's own account, with a one-time state it checks on return; GitHub's code becomes the app's credentials, kept as the secret `GITHUB_APP`. GitHub returns the admin straight to the app's install page, aimed at its owner. The app is private, so GitHub installs it only where it belongs. Its webhook, at `/github/webhook`, is accepted only with a valid signature, and starts the runs Apps describes.
    3. **Setup, step 2, installing the GitHub App**: the super admin installs it with Only select repositories, picking the instance's own repo; GitHub returns to `/admin/github/installed` with the installation, and the instance takes as its repo the one it was given whose root `wrangler.jsonc` runs `apps/instance/src/worker.ts` (with several, the one whose Worker `name` is the instance's). All repositories, or no such repo, is refused with a link to the installation's settings. A later return keeps a saved repo the app still reaches. Each Source's repo joins this installation when the Source is adopted; Adopt refuses to make a repo while the app is installed nowhere in its owner.
    4. **Admin interface**: Service Dark's Sidebar with Apps and Sources, below, and Settings, each at its own address (`/admin`, `/admin/sources`, `/admin/settings/<category>`); Settings is the kit's Settings component built from a Zod schema with categories Cloudflare (the token), GitHub (the App, where it is installed, what it may do, and the Sources it manages; read only), Database (a Neon organization API key, checked by listing its projects, kept as `NEON_API_KEY`), Email (a Resend key with full access, kept as `RESEND_API_KEY`, a send-only key refused; and the default sender, chosen from the apps that send email) and Platform admins. Keys are write-only: each shows only whether it is set, with a link to where a new one is made; Replace opens a dialog that sends the typed key straight to the Worker and clears it, so it never enters the Settings component's values; the Worker keeps it only as its own secret, and no response ever carries a stored secret or any part of one.
    5. **Platform admins**: their emails join the super admin's in the Access rule; signing in, they see Apps and Sources only, and every setup and settings route refuses them.
    6. **App admins**: each app's admins join the same Access rule; signing in, they see only the apps that name them.
    7. **Redeploys**: saving a secret deploys a new version; a step that reaches the old version in the seconds after says to wait and reload.
    8. **Kept through a reset**: resetting the super admin keeps every step's progress, the platform admins and the app admins.
    9. **Agents**: a program, such as a coding agent, works the admin API at `/agent/api/` with a key, outside Access.
        1. **Asking**: the agent posts its name to `/agent/api/request` and alone gets back the key, a code such as `QF7-K2M`, and an approval link under `/admin/agents/`; the key does nothing until approved, and the request lapses after 15 minutes.
        2. **Approving**: the super admin or a platform admin, signed in, opens the link, checks the code matches the one the agent showed, and approves or refuses.
        3. **Acting**: the agent acts as the admin who approved it while that person is still an admin, but never changes the instance's keys, its admins or its agents.
        4. **Kept**: the instance keeps only the key's SHA-256; no page or answer after the agent's own ever carries the key or its hash.
        5. **Revoking**: Settings, Agents lists each agent, who approved it and when it was last used, with **Revoke**.
    10. **Revoked token**: `/admin` checks the instance's token on every load; once it stops working, revoked, expired or deleted, a Replace the token page comes before anything else to take a new one with every permission. Signing in never needs the token.
13. **Sources**: a **Source** is a repo the instance's GitHub App manages, which apps, or the instance itself, deploy. Each runs from a repo in the GitHub App's owner cloned from its **Upstream**, the repo it takes updates from, and Update merges the Upstream's newer versions into it. Each GitHub App, so each instance, needs one Source for the platform and one for each app Upstream, however many apps that Upstream runs.
    1. **Sources page**: beside Apps, it lists every Source with its Upstream, the version last merged in, an update waiting, and the apps using it. The instance's own repo is listed first, as a Source never removed. The super admin and platform admins see it; app admins never do.
    2. **Adopting one**: only the super admin, since it makes a repo in the App's owner and only that account can approve GitHub's sign-in. **Adopt a Source** names a repo, as `owner/name` or its link; **Read repo** shows what adopting makes.
        1. **Outside the owner**: the Upstream is cloned, with its history, into a new private repo `<owner>/<upstream>-deployed`, not a fork, named like the instance's own `platform-deployed`. GitHub asks the super admin once to let the instance make the repo as them, since a GitHub App alone cannot make repos in a personal account; their token is used for that one request and never kept. GitHub puts the App on the repo it makes, and the instance waits until it has, then clones the Upstream's newest version into it while the page waits. A clone that fails leaves the Source marked Not cloned, with **Clone again**.
        2. **In the owner**: a repo already there is adopted as it is, once the App is on it; it has no Upstream and no Update.
        3. **Refused**: a second Source of the same Upstream, the instance's own repo, and a `<upstream>-deployed` repo already on GitHub that no Source names.
    3. **Updates**: every 15 minutes the instance checks each Upstream's latest release, or its default branch when it makes none, the instance's own included, and shows a newer one as waiting on its Source. **Update** merges it into the Source while the page waits; its push deploys every app on the Source. Changes the Source made to the same files stop it, naming them, to be merged by hand. Platform admins update the Sources apps deploy; only the super admin updates the instance's own.
    4. **Removing one**: the super admin's **Remove** is refused while any app uses the Source; otherwise the instance stops managing it, and the repo stays on GitHub.
    5. **Merging on its own machine**: clones and merges run in a Container of their own, never a build's, holding a token that writes only that one repo; no app code runs there.
    6. **From before Sources**: an app stored with its own repo becomes an app on a Source made from that repo, with its Upstream and update waiting, the first time the instance reads it.
14. **Apps**: an app is a folder of a Source with a `platform.jsonc` and its code; the instance builds and deploys it, and makes everything it needs, in the app's own namespace.
    1. **Adding one**: a platform admin opens Apps, clicks **Add app**, picks an adopted Source, and names its folder when the app is not at the root. The instance reads `platform.jsonc` from the Source's default branch and shows what the app needs and any warnings. Then the admin gives the app a name, an address, its admins, and optionally its build commands, and clicks **Add and deploy**. There is no GitHub step; with no Source adopted, Add app says so and points to Sources.
    2. **Name**: 3 to 50 characters of a-z, 0-9 and single hyphens; it names the app's Worker and everything else in Cloudflare, so it never changes, and is refused when the account already has a Worker by that name.
    3. **Address**: a domain or a subdomain of one of the account's domains, refused when it overlaps another app's; several apps share a domain on different subdomains. Apps on one domain share that domain's edge cache, so they could read or replace each other's cached responses; apps on different domains share nothing. A platform admin can change it: the next deploy serves the app at the new address, with email from there when it sends from its own, then retires the old address's domains and keys, and its sending domain and records once no app sends from them. An address a Worker outside the instance serves is refused when adding an app; moving an app there asks the admin to take it over, and the next production deploy takes the address from that Worker right before attaching it, leaving the rest of that Worker as it is.
    4. **Deploys**: every push to the Source's default branch deploys each app on it, and each pull request from the Source's repo gets a preview of each. An app's page shows its Source and an update waiting there.
15. **`platform.jsonc` under an instance**: it says only what kinds of things the app needs (its Worker, static files, database, email, sign-in, files, live rooms, MCP, access control, previews' email list, and secrets by name); the instance names and places everything.
    1. **Ignored**: `name` and `hostname`, with a warning on the deploy; the instance gives the app's build its own name and address in their place.
    2. **Refused**: `${NAME}` variables, a breaking change from the per-app CLI.
16. **Deploying**: a run, queued per app and run one at a time, with each step it finished shown on the app's page as it happens, and the build's last lines when the build stops it. Its steps (preparing, starting the machine, the build, migrating, uploading, serving) each run in a Durable Object alarm of their own, since an alarm may run only 15 minutes; a step cut off at that limit, or by a new version of the instance, is tried again from where the run had got to, up to three times, and the machine answers a build step asked for again with the one already running or finished.
    1. **Provisioned by the instance**: a Neon project of the app's own, Postgres 18, backed up as a branch before every prod deploy, keeping three; a Hyperdrive connection to it; an R2 bucket; email, as Sending email says; a generated auth secret; and the app's address as the Worker's custom domain, refused when another Worker or a DNS record the instance did not make holds it.
    2. **Built in a throwaway Container**: one per run, destroyed after, started by the instance. It gets the source, the app's own database address for migrations, and a one-hour token that uploads only this Worker's static files; never the instance's Cloudflare, Neon, Resend or GitHub credentials. It installs by the repo's lockfile, then runs the app's `build` and `test` scripts, each replaceable on the app's page, then uses the framework version the app installed to generate, migrate and bundle the Worker. Containers need Workers Paid; each build costs about a third of a cent past what the plan includes. Cloudflare starts one only when a container application serves the instance's Builder namespace, which only a deploy that builds the image makes (`wrangler deploy` with Docker, never `wrangler versions upload`); the instance checks for it through the API on every admin page visit and before every run or Update, and names the cause and fix on its own page instead of letting a run fail on Cloudflare's 503.
    3. **Uploaded by the instance**: the Worker with only the app's own bindings: its Hyperdrive connection, bucket, its own Durable Objects, rate limits and secrets. What the app's build says is taken only for settings; a binding it names into anything else, such as another Worker's Durable Objects, is dropped.
    4. **Secrets**: the app's own, named in `platform.jsonc`, are set by its admins on its page, write-only like the instance's keys, and handed to every Worker of the app.
    5. **Previews**: each pull request from the app's own repo gets a Worker at `pr-<number>.<address>`, a database branch copied from prod and email captured except to the addresses `previews.sendEmailTo` lists; closing it deletes them, and its files expire after 14 days.
    6. **On GitHub**: where the GitHub App is installed, each deploy shows as a status on its commit, linking to the preview or the app.
    7. **Sending email**: Resend Free holds one sending domain, so apps share one; there is no instance domain.
        1. **Default sender**: the first app to deploy with email becomes the default sender, and its address the sending domain, with Resend's DNS records below it marked as the app's. An app already sending from a Resend domain at its address, from before, takes the part over a newer one, so its domain is reused.
        2. **Every other app** sends from the default sender's domain under its own name, `<app> <noreply@<domain>>`, and adds no domain. Each Worker, prod and every preview that emails, gets a Resend key that sends only from that domain, named `platform <hostname> from <domain>` and made again only when the domain changes.
        3. **Its own address**: a platform admin can set an app to send from a domain at its own address, which needs room in the Resend plan. A deploy that needs a new domain tries it before changing anything: at Resend's limit it stops, naming the domains the account holds, and says to upgrade Resend or send from the default sender's domain, or, for the default sender, to free one or upgrade.
        4. **A domain Resend already holds**: in Add app or the app's settings, a platform admin can instead pick any sending domain the Resend account holds and has verified, in one of the account's domains, typically the address a live site will move to: added at `new-sean.celsoft.com`, it sends from `sean.celsoft.com` while the old Worker still serves it, needing no room in the Resend plan. Prod sends as `noreply@<domain>`; it counts as the app's own domain, so as the default sender others share it, and moving the app to that address later changes nothing about email. A domain Resend does not hold, or has not verified, is refused when chosen, and a deploy stops before changing anything if it no longer is. The instance makes no records for it and never deletes it.
        5. **Choosing another**: Settings, Email lists the apps that send email. One already sending from its own address takes over at once; another is deployed to make its domain, and apps keep the old one until then. Apps switch to the new domain on their next deploy.
        6. **Moving the default sender** moves the sending domain with it: its deploy makes the new one, and the others switch on their next deploy.
        7. **Retiring a domain**: a sending domain, and the records the instance made for it, go once no app sends from it, and only when the instance made it; a domain already in Resend, such as one from before the instance, is reused and never deleted.
        7. **Previews** capture email; those that email `previews.sendEmailTo` send from the domain prod uses.
17. **Removing an app**: a platform admin types its name to confirm; the instance deletes its Workers, previews, connections, keys and DNS records, and its sending domain once no app sends from it, and with **Also delete its database and files**, its Neon project and buckets too; without it they stay, and adding the app back by the same name finds them. The instance remembers each Hyperdrive connection, bucket and sending domain it made, and never uses, changes or deletes one of the account's others that shares an app's name: adding the app is refused, naming it. The default sender cannot be removed while other apps send email, until another is chosen in Settings, Email.
18. **Updating the instance**: the instance learns its repo, the one Deploy to Cloudflare made, from setup step 2, and Sources shows it as its own Source; the instance checks `celsoft-com/platform` the same way and shows a newer version, and the super admin's **Update** merges it into that repo, which Workers Builds deploys. A repo made by the button holds a copy of the source's files without its history, so the first merge takes the source's changes since the last source commit older than the repo's first commit, and links the histories from then on.
19. **Later**: how today's per-app CLI and skills give way to the instance.
