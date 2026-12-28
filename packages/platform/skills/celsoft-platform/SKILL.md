---
name: celsoft-platform
description: "MUST READ before changing an app built on @celsoft/platform: its endpoints, tables and migrations, pages, auth, files, email, live rooms, MCP tools, item access, platform.jsonc, deploys or previews. Matches the installed version of the package."
---

# Working on a @celsoft/platform app

The app runs on Cloudflare Workers with a Neon Postgres database. The org's Platform Instance
owns the Worker, the cloud resources and the deploys, from the app's repo; the app writes its
endpoints, tables and pages. Run every command as `npx @celsoft/platform <command>` from the app's
folder; none of them deploys. To create an app or run it for the first time, follow the
`celsoft-platform-setup` skill instead.

## Files

| File | Who writes it | Rule |
| --- | --- | --- |
| `platform.jsonc` | The app | What the app turns on; validated on every run |
| `src/worker.ts` | The app | `export default defineApp(handler, { schema, endpoints, pages, live })` |
| `src/schema.ts` | The app | Drizzle tables; `id()` and `timestamps()` from `@celsoft/platform/schema` |
| Frontend (`frontend` in `platform.jsonc`) | The app | Static files, or a `build` script's output; anything rendered per request is a server page |
| `drizzle/` | `db generate` | Commit; never edit |
| `.platform/` | The platform | Gitignored; regenerated on install, `dev` and deploy; never edit |
| `.dev.vars` | The person | The app's own secrets for `dev`; gitignored; never read |
| `src/*.test.ts` | The app | Tests through `@celsoft/platform/testing`; see Testing |

## Endpoints

Every type is a Zod schema. Declare each API or MCP function in `defineApp`'s `endpoints`:

```ts
import { defineApp, endpoint, EndpointError } from "@celsoft/platform";
import { z } from "zod";

export default defineApp(undefined, {
  schema,
  endpoints: {
    getNote: endpoint(
      {
        serve: ["api", "mcp"],          // the API by default; "mcp" makes it an MCP tool
        method: "GET",
        path: "/api/notes/:id",         // under /api/; :name must be an input field
        description: "Read one note",   // the MCP tool's description
        input: z.object({ id: z.uuid() }),
        output: z.object({ id: z.uuid(), body: z.string() }),
      },
      async ({ id }, app) => {
        const user = await app.requireUser();
        const [note] = await app.db.select().from(notes).where(and(eq(notes.id, id), eq(notes.userId, user.id)));
        if (!note) throw new EndpointError(404, "not found");
        return note;
      },
    ),
  },
});
```

1. **Inputs:** path parameters, the query and a JSON body merge into one input object; URL strings are converted to the schema's types. A GET carries arrays and objects in bracket notation: `?names[]=a&names[]=b&filter[status]=open`.
2. **Checks:** bad input is a 400; an output that does not match its schema is a 500, logged.
3. **Errors:** throw `EndpointError(status, message)`; a thrown `Response`, as `requireUser()` throws, keeps its status.
4. **Access:** every `/api/` path needs a signed-in user except under `/api/public/`; MCP calls always carry one.
5. **Access:** every endpoint says who may call it, or the app stops at start naming it; the function never runs for anyone refused, over the API and MCP alike.
   - **`{ level: "read" }`:** anyone signed in; an API token capped below the level gets a 403. Use `read` for reads, and `create`, `write`, `delete` or `manage` for what the call changes. Never under `/api/public/`.
   - **`{ point: "id", level: "write" }`:** with `access` on, the caller needs that level on the control point named by the input field, or by a function of the input, or gets a 404.
   - **A list of points:** the function, sync or async, may return several ids; the first that exists is checked, and only that one, so a point that refuses never falls through to the next: ``point: ({ path }) => [`path:${path}`, ...foldersAbove(path), "site"]``. A function returning anything but ids throws.
   - **`"anon"`:** anyone, signed in or not; only under `/api/public/`.
6. **Discovery:** `GET /api/platform/openapi.json`, for anyone signed in or holding a token, is the OpenAPI 3.1 document of every endpoint served over the API: method, path, description, input and output schemas, and `x-platform-access` saying what each needs (`{ anyone: true }`, `{ level }`, or `{ level, point }` with the input field or `"computed"`). A REST client or script learns the API from it; app code builds its own reference page with `openApiDocument(endpoints, { title })` from `@celsoft/platform`. Never keep a hand-written list of endpoints.
7. **Body size:** a call sends up to 1 MB beside its files, over the API and MCP alike; an endpoint that takes more, such as a whole page as HTML, names its own largest with `maxBody: 10_000_000`, in bytes, up to 100 MB. Over it, the API answers 413 and an MCP tool an error giving both sizes. A file belongs in an `upload()` field, not in a larger `maxBody`.
8. **Frontend calls:** a bundled frontend imports `call` from `.platform/client` and calls `call("getNote", { id })`, typed from the endpoints; a refusal throws `EndpointError` with the server's `status` and `message`, and failed validation names each field, such as `body: Too small`.
9. **Hand-written routes:** the `handler` (first argument, or `undefined`) takes every `/api/` request no endpoint answers, for downloads, streaming and webhooks; put them under `/api/`, since any other path that no file, page or platform route answers gets the one 404 page.
10. **Plain HTML forms:** a `<form method="post">` the browser submits itself, with no script, is refused with a 403 when it carries cookies, since content the app shows could hold one that acts as whoever clicks it. `call` and `fetch`, uploads, API tokens, `/mcp` and forms posting to `/api/auth/sign-in/email` or `/api/auth/sign-up/email` are unaffected. Submit with `call` from a script; where a form must work without one, say so:
   - **An endpoint:** `forms: true` beside its `method: "POST"`.
   - **A hand-written route:** its path in `defineApp(handler, { forms: ["/api/contact"] })`, each `:name` one segment, no wildcards.
   - **Only when harmless:** anyone who can write content the app shows can then make a reader send it, so never on what deletes, shares or changes someone's things.
   - **On an app taking 0.67.0:** search it for `<form` with an `action` under `/api/`, and `.submit()`; each one needs one of these or a script. The refusal names which, in the response and the app's logs.
11. **Uploads:** an input field `upload({ maxBytes: 5_000_000, types: ["image/*"] })` takes a file; the handler gets a `File` (`name`, `type`, `size`, bytes), checked before it runs. `maxBytes` is 10 MB by default, at most 100 MB, and a larger body is a 413 unread; a refusal gives both sizes in words, such as "the file is 140 MB; this takes files up to 100 MB". Upload fields are top-level input fields, optional with `.optional()`; chain any Zod call on one, such as `.describe()`, which AI clients read, `.refine()` or `.default()`, but not `.or()` or `z.preprocess()`, which make it another kind of field.
   - **Several files:** `files: z.array(upload({ maxBytes })).min(1).max(50)` gives the handler a `File[]`, at most 200. A file's `name` may be a path, such as `icons/a.png`; treat it as input, and check access for each path it leads to.
   - **Sizes in the app's own words:** `size(bytes)` and `sizeBeside(bytes, limit)` from `@celsoft/platform/size`, in the browser or the Worker, word sizes as the refusals do: `size(5_000_000)` is "4.77 MB", and `sizeBeside` never reads the same as the limit it is over, such as "100 MB and 1 byte". Never format sizes by hand.
   - **Browser and tests:** pass a `File` to `call("addNote", { body, file })`; it goes as multipart. Never build an upload route by hand, or send base64 in JSON.
   - **Scripts:** `curl -H "Authorization: Bearer <token>" -F body=hi -F file=@a.png`; other fields arrive as strings and are converted to the schema's types.
   - **MCP:** an AI client sends `{ name, type, base64 }`, up to 5 MB whatever `maxBytes` says, or `{ upload: "<id>" }` for a file it sent ahead.
   - **Sent ahead (`create_upload`):** with auth, an app that takes files gets this for nothing: a tool on `/mcp` beside an MCP tool with an upload field, and `POST /api/platform/uploads` for pages and scripts beside an API endpoint with one. Never write either, or an endpoint of that name.
     1. **Create:** `{ files: [{ name, type, bytes, sha256 }] }` answers `{ uploads: [{ upload, name, url, expiresAt }] }`, in order; all four are required, and the type given here is the one the handler sees.
     2. **Send:** within 15 minutes, `curl -T <file> "<url>"`, or a `PUT` with the file as its body from a page; it needs no header and answers `{ bytes, sha256 }`. The URL takes that exact file once, and never reads anything back.
     3. **Use:** within an hour, the same user calls the endpoint with `{ upload }` where the file goes, over MCP or `call("publish", { files: [{ upload }] })`; the endpoint's own access, `maxBytes` and `types` apply. The held copy goes once the handler succeeds; if it throws, the id works again.
     4. **Who and how much:** whoever could call one of the app's upload endpoints: anyone signed in when one is `{ level }`, else only someone with the lowest level they ask for on some point, and a 404 for the rest. At most 200 files and 1 GB waiting per person, and 2,000 files and 10 GB for the whole app, past which it is a 429.
   - **Large files in the handler:** a file sent ahead is read from storage as it is used, never held whole. Pass it to `app.files.put(path, file, file.type)`, or read `file.stream()`; `new Response(file)`, `new Blob([file])` and a raw R2 `put` refuse it, so give them `file.stream()`. `await file.arrayBuffer()` loads all of it, so only for small ones. Read it before the handler returns, never in `waitUntil`.
   - **All or none:** the platform runs the handler once for the whole list; making the files go live together is the handler's, such as storing them first and switching their rows in one transaction.

## Server pages

Pages the Worker renders on each request, for share previews, printable views and pages search
engines must read.

**Rendering rule:** the Worker renders HTML only for content that is identical for everyone
allowed to see it. Anything that depends on who is looking or on what they have done (sign-in
state, saved choices, checkmarks, drafts, admin screens) is never rendered on the server; the
browser adds it with JavaScript after the page loads. A page's access gate decides who gets the
page, never what it says. A page can mix both: the server renders the shared content in its
default state, such as a checklist with every box unchecked, and the browser fills in the
visitor's own state.

A page claims a path and everything below it:

```ts
import { defineApp, page, route } from "@celsoft/platform";

const notesPage = page({
  path: "/notes",                       // claims /notes and /notes/*; no static file is served there
  routes: {
    "/": route({ access: "anon" }, () => "<h1>Notes</h1>"),
    "/new": route({ access: { level: "read" } }, () => "<h1>New</h1>"),   // text segments win over parameters
    "/:id": route(
      { params: z.object({ id: z.uuid() }), access: { point: "id", level: "read" }, cache: true },
      async ({ id }, app) => `<h1>${escape(await publishedBody(app, id))}</h1>`,
    ),
  },
});

export default defineApp(undefined, { schema, endpoints, pages: [notesPage] });
```

1. **Paths:** plain segments, never a parameter, a trailing slash, or under a path the platform answers: `/api`, `/login`, `/signup`, `/forgot`, `/reset`, `/consent`, `/invites`, `/tokens`, `/connected-apps`, `/mcp` or `/.well-known`; two claims never overlap. Every path not claimed is still a static file.
   - **Root page:** `page({ path: "/", routes: { "/": handler } })` answers `/` alone, never the paths below it; it wins over a static `index.html` at `/`, which still serves every other unmatched path.
2. **Routes:** `"/"` is the claimed path itself; a path matching no route under the claim gets the 404 page. A plain function gets its `:name` segments as decoded strings.
   - **Any depth:** a last `*name` segment, such as `"/*path"` or `"/:owner/*path"`, matches one or more segments and gets them joined by `/`, so `/trip/2026/italy/day1` gives `path` = `2026/italy/day1`; use it when paths are made after the deploy, never a route per depth. Text routes win over `:name`, which wins over `*name`; `*name` is only ever last, so split anything after it in the handler. Gate it with a function, `access: { point: ({ path }) => pointFor(path), level: "read" }`.
   - **Checked params:** `route({ params })` checks and converts them with Zod, and a refused value is a 404.
3. **Answers:** return an HTML string, sent as `text/html`, or a whole `Response`. Escape every value you put in the HTML; nothing escapes it for you.
4. **Methods:** GET and HEAD only; send changes to endpoints.
5. **Assets:** link CSS, scripts and images from unclaimed paths such as `/assets/`.
6. **Access gate:** with `access` on, every route declares who may read it: `{ point: "id", level: "read" }` (a param, or a function of the params), `{ level: "read" }` (anyone signed in) or `"anon"` (anyone); the app refuses every request until each does. It is checked before the handler and the cache.
   - **Refused:** a refused visitor, a missing point and an unmatched path get one 404 page; signed out, it offers Sign in and Sign up, which return to the page. Never build a redirect for it.
   - **Own 404:** `page({ path: "/data", notFound: () => Response.json({ error: "Not found" }), routes })` answers every 404 under that claim, missing and refused alike, such as JSON for a data claim; it is always sent as a 404 and never kept.
   - **Share links:** `/print/7#link=<token>` opens a gated page; the 404 page swaps the token for a cookie and reloads, so put links after `#`, never in the query.
   - **API tokens:** count on page GET and HEAD, capped at their level.
   - **Blind handler:** `app.session()`, `app.requireUser()` and `app.access` throw inside a page's handler, except `app.access.asEveryone()`; fetch anything personal in the browser from an endpoint.
   - **Site-wide listings:** a contents page leaves out what not everyone may read with `await app.access.asEveryone().filter(paths.map(pointsFor), "read")`, where `pointsFor` gives the same list a route's `point` does, so it stays one copy for every visitor.
   - **The gate's point:** a handler's fourth argument is `{ point }`, the control point its route let the request in on, or `null` for `anon` and `{ level }`: `(params, app, request, { point })`. A page inside a private scope lists that scope's pages with it, `asEveryone()` listings plus the paths under `point`, and still stays one cached copy per URL, since everyone the gate admits sees the same page.
7. **Errors:** throw `EndpointError(status, message)` for an HTML error page with that status; a 404 is the same 404 page the gate answers, its message only in the logs, so a missing page and a refused one look alike.
8. **Deploy:** claims are read from the Worker's code at deploy and `dev`; there is nothing to configure.
9. **Caching:** a page renders on every request unless its route opts in:
    `route({ cache: true }, async (_, app) => html)` keeps it 60 seconds; `cache: { seconds: 300 }` sets up to 3,600; `cache: { query: ["page", "q"] }` names the query parameters that change the page.
    1. **Where:** the platform keeps copies only in Cloudflare's Cache API, which the Worker reads and writes in each data center; every page answer it builds goes out with `cache-control: no-store`, so browsers and anything between keep none.
    2. **What:** a GET answered 200 without `Set-Cookie`; never a HEAD, an error page, a refused 404, the API, or a hand-written handler's answer.
    3. **Key:** the deploy, the page's version, which `invalidate` and `clear` bump, the path and the parameters named in `query`, so with `query: ["page"]`, `/p?page=2` and `/p?page=3` are separate copies. Every other parameter is left out of the key and out of the `request` the handler gets, so a cache buster such as `?v=<time>`, a tracking tag or a bot's random query string gets the kept copy and never forces a render. A page whose answer depends on a parameter names it, or the parameter has no effect.
    4. **Same for everyone who passes:** the gate runs on every request, hit or miss, before the cache; everyone who passes gets the kept copy, so a page's HTML must depend only on the URL and the data, never on cookies, `accept-language` or location. After a write, invalidate every page showing it, such as `/print/${id}`.
    5. **Drafts and per-person content:** the handler is blind and a query string picks a copy, never who may see it, so with `query: ["preview"]`, `/p?preview` renders for anyone `/p`'s gate lets in. Content only some may see, such as drafts, gets its own route gated to them, such as `/preview/*path` with `{ point, level: "write" }`; anything that depends on who is looking is rendered in the browser from an endpoint.
    6. **Uncached answers:** an HTML string goes out `no-store`; a `Response` the handler returns keeps its own headers, so never give it `cache-control: public`.
    7. **Emptying it from endpoints:** an endpoint declares what it empties, and the platform empties it once the handler succeeds, before the answer goes out, over the API and MCP alike; a failed handler empties nothing.
       - `invalidates: ["/stats"]`, or `({ id }, output) => [`/print/${id}`]`, empties those pages, every query string of each.
       - `invalidates: "all"` empties every page; `[]` empties none.
       - `defineApp(handler, { invalidates: "all" })` applies to every endpoint but a GET that sets none of its own, so a write never forgets.
    8. **Emptying it by hand:** in hand-written routes, live messages and jobs, after the write commits, `await app.cache.invalidate("/stats")` or `await app.cache.clear()`; both reach every data center within a second and need a database. `invalidate` takes a path in any spelling, `/print/café` or `/print/caf%C3%A9`, with or without a trailing slash, and empties the one copy they share.
    9. **Which to use:** both cost one tiny query; `invalidate` keeps every other page cached, and `clear` makes every page render once more on its next visit, so an app whose templates span pages may clear on every write.
    10. **Deploys:** every deploy starts empty.
    11. **Seeing it:** the `platform-cache` header is `hit` or `miss`; a hit runs no handler and no query of yours.

## `app`

Each request gets `app`: `db` (Drizzle, typed with `schema`), `auth`, `invites`, `cache`, `routes`, `session()`, `requireUser()`,
`files` (R2, folders; see `app.files`), `email` (`app.email.send(...)`), `live` (`app.live.publish(room, message)`),
`redirects` (with a database; see Redirects below), `access` (with `access` on), `organizations` (with organizations on), `cap` (the level the request's API token or MCP client is capped at, or undefined), `env` and `waitUntil`. Each is created on first use.

`app.routes.serves(path)` says what answers a GET of a path, for checking links: `"platform"` (a screen or platform API that is on), `"page"` (a page route matches), `"endpoint"` (a GET endpoint's path matches), `"file"` (a frontend file, `/about` for `about.html` or `about/index.html`), `"fallback"` (nothing else, and `spa` gives `index.html`), or `null` for a 404. It is free: lists built into the Worker, no request. A query or `#fragment` is ignored, and hand-written handler paths are unknown, so a link to one reads `null`.

Code outside the handlers takes `app` as a parameter typed `App`, so `app.db` knows the app's tables:

```ts
import type { App } from "@celsoft/platform";
import * as schema from "./schema";

export async function getSettings(app: App<typeof schema>, id: string) {
  const [row] = await app.db.select().from(schema.settings).where(eq(schema.settings.id, id));
  return row;
}
```

**App secrets:** list each in `platform.jsonc` as `"secrets": ["STRIPE_KEY"]`; the app's admins set its value on the app's page in the Platform Instance, and for `dev` it goes in `.dev.vars` beside `platform.jsonc` as `STRIPE_KEY=...`. The Worker gets it as `app.env.STRIPE_KEY`, and `dev` stops, naming it, when it has no value. `App<typeof schema, { STRIPE_KEY: string }>` types it, and a test passes its own value with `testApp(app, { env: { STRIPE_KEY: "test" } })`.

`app.env.APP_URL` is the app's own address with no trailing slash: the prod hostname, `https://pr-4.<preview zone>` on preview 4, and the local address in `dev`. Build absolute links from it, such as share links and the MCP address, since an endpoint never sees the request.

`app.env.DEPLOY_TARGET` is `"production"`, `"preview"`, `"dev"` or `"test"`; `DEPLOY_AT` is when that deploy or `dev` run started, as an ISO time; `DEPLOY_COMMIT` and `DEPLOY_BRANCH` name the commit and branch it was made from, and are absent under `testApp`. Show which deploy served a page from them rather than writing a stamp at build time.

## Redirects

`app.redirects` keeps moved paths as data, so content can move without a deploy:

1. **Set:** `await app.redirects.set("/about", "/p/about")` answers a GET or HEAD of `/about` with a 301 to `/p/about`, keeping the query; `{ status: 308 }` picks 301, 302, 307 or 308, and `to` may be an `https://` address.
2. **Folders:** `set("/essay", "/p/essay", { prefix: true })` also moves every path below it, keeping the rest: `/essay/x` goes to `/p/essay/x`; the longest matching prefix wins, and an exact one beats any prefix.
3. **Only where the 404 page would go:** a redirect is read when nothing answers a path, and when a page route answers 404 (no matching route, refused params, the gate, or the handler's own 404), so a moved page inside a claim, such as `/p/trip`, still redirects; a path that answers keeps answering and costs nothing more. `/`, `/api/` and loops are refused.
4. **Manage:** `list()` and `remove(from)`; leave a redirect when content moves, so links into it keep working. `app.routes.serves` does not know redirects.

## `app.files`

With `"files": true`, `app.files` keeps files in an R2 bucket under paths such as `assets/logo.png`; `/` makes folders.

```ts
await app.files.put("assets/7f3a.png", request.body!, { contentType: "image/png", metadata: { name: "Logo.PNG" } });
const file = await app.files.get("assets/7f3a.png");      // null when missing
file?.metadata.name;                                     // "Logo.PNG"
await app.files.putJson("collections/products/42.json", { title: "Hat" });
await app.files.getJson<{ title: string }>("collections/products/42.json");
return app.files.response("assets/7f3a.png");            // streams it, with its content type; 404 when missing; only common image, audio, video, plain text and JSON types show, the rest download; pages still use a stored stylesheet, script, worker or SVG image, but never one as a service worker
await app.files.query("collections/books.json", "$[?@.stars == 4]", { limit: 50 });
// { items: [{ path: "$[1]", value: { title: "Emma", stars: 4 } }], total: 1 }; null when missing
```

1. **`put(path, body, options?)`:** `body` is a string, `ArrayBuffer`, `Blob` or `ReadableStream`, such as `request.body`; `options` is a content type string, or `{ contentType, metadata }` with up to 2 KB of string names and values.
2. **`get(path)`:** `{ body, size, httpMetadata: { contentType }, metadata, text() }`, or `null`; `body` is a stream, read once.
3. **`list(folder, { cursor, limit })`:** one page, at most `limit` entries, 1,000 by default and at most: `{ files: [{ path, size, uploaded }], folders: ["a/b/"], cursor }`; pass `cursor` back for the next page, and it is missing on the last. Loop for a whole folder; page an endpoint's own answer straight from it.
4. **`delete(path)`:** removes one file; deleting a missing one is not an error.
5. **`query(path, expression, { limit, offset })`:** runs a JSONPath (RFC 9535) expression over one JSON file and returns `{ items: [{ path, value }], total }`, or `null` when the file is missing.
   - **Paging:** `limit` is 100 by default, 0 to 1,000, with 0 returning only `total`; `offset` skips that many matches; `total` counts them all.
   - **Typed values:** they live in the expression, so `@.stars == 4` and `@.stars == '4'` differ, and a GET query string carries them exactly.
   - **Refused with a 400:** an expression that does not parse, or is over 1,000 characters, or a `match()` or `search()` pattern over 100.
   - **Other refusals:** a file that is not JSON (422) or over 25 MB (413), since each query reads and parses the whole file.
   - **Endpoint input:** `input: z.object({ where: jsonPath() })`, with `jsonPath` from `@celsoft/platform`, refuses a bad expression before the handler, naming where it fails.
   - **JSON already in hand:** `query(data, expression, options)` from `@celsoft/platform` does the same.
6. **Metadata or a table:** metadata goes with the file and is deleted with it, but cannot be searched; anything to query or sort across files belongs in `app.db`, keyed by the path.
7. **Limits:** a file through the Worker is at most 100 MB; paths with `..` are refused; previews share one bucket under their PR's folder, which `app.files` adds and hides.

## Access

With `"access": true`, the platform keeps who may do what to the app's resources through control points:

1. **A point per resource:** `await app.db.transaction(async (tx) => { ...insert...; await app.access.in(tx).create(row.id, { parent, inherit }); })`.
   The id is the resource's own id, any globally unique string; ids starting `organization:` or `team:` are the platform's. Whoever creates it gets `manage`; creating needs a signed-in user and, with a `parent`, `create` on it.
2. **Levels:** `read` < `create` < `write` < `delete` < `manage`; each includes those below.
3. **Principals:** a person (`{ user }` or a confirmed `{ email }`), `{ team }`, `{ organization }`, `{ everyone: true }` (read only, signed in or not) and `{ owner: true }`, whoever has the owner role when the check runs, so moving the owner role moves it.
4. **Inheritance:** with `inherit: true` a point also uses its parent's grants, up to the first point that does not inherit. Each principal stops at its nearest grant and the highest wins, so a grant to a person on a note can lower that person there, while a grant to a whole organization never lowers its teams.
5. **Grants:** `app.access.grant(point, to, level, { email: { path: "/notes/7" } })`, `revoke`, `grants`, `inherit(point, true)`; all need `manage`. A new grant to a person emails them a link to `path` (`email: false` sends none). Points under an organization take only its own teams and organization, plus people and Everyone.
6. **Links:** `app.access.link(point, level, { expires, label })` returns `{ id, token }`, at most `write`, good on that one point only; `links(point)` lists each link's `id`, `level`, `label`, `expiresAt` and `createdAt`, and `revokeLink(point, id)` ends one, all needing `manage`; build addresses such as `/#note=7&link=<token>`, and `call()` sends the `#link=` token as the `x-access-link` header and keeps it as a cookie, so plain `<a href>` downloads count it too. Endpoints a signed-out link holder uses go under `/api/public/`.
7. **Endpoints:** every endpoint declares `access: { point: "id", level: "read" }`, `access: { point: (input) => organizationPoint(input.org), level: "create" }`, `access: { level: "write" }` or `access: "anon"`; see Endpoints above.
8. **Check:** `app.access.check(point)` returns the level or throws a 404 below `read`; `require(point, level)` and `can(point, level)` in hand-written routes, `anywhere(level)` for whether the caller has that level on any point at all, `require` also taking a list whose first existing point is checked, and `admit(point, level)` returning `{ point, level }` with the point that decided; `point(id)` returns its parent and whether it inherits; `points({ prefix })` lists the ids starting with `prefix` that the caller can read, sorted, such as every `path:` point, and with `asEveryone()` the ones the public can read.
9. **Lists:** `.where(await app.access.readable(notes.id))` or `allows(level, column)` filters in the same query; for ids that are no column, such as paths, `await app.access.filter(ids, "read")` keeps those the caller may read, in order, in one query; an entry may also be a list, such as `["path:" + p, ...foldersAbove(p), "site"]`, whose first existing point is checked, as in `require`.
10. **Move and delete:** `move(point, parent)` needs `manage` and `create` on the new parent; `remove(point)` needs `delete` and returns the ids of the point and everything under it, so delete those rows in the same transaction.
11. **Static points:** `defineApp(handler, { access: { points: { site: { grants: [{ to: { owner: true }, level: "manage" }] } } } })`, written by every deploy and `dev`; their grants change only in code. A grant to `{ owner: true }` gives the app's owner a point with no organization and no address in code.
12. **Organizations:** each has the point `organizationPoint(id)` granting its members `read`, and each team `teamPoint(id)` granting the team `write`; members of the built-in Admins team get `manage` on everything under their organization.
13. **As the app:** `app.access.asApp()` passes every check, for work no person asked for; never use it for a request's own data.
14. **As everyone:** `app.access.asEveryone()` answers as anyone signed out with no link, the same for every visitor; it only reads.

## Speed

The platform keeps its own work per request near zero; keep the app's the same:

1. **Round trips:** every query is a trip to the database, and they add up; count them, not milliseconds.
2. **Together:** run independent queries with `Promise.all`, never one after another.
3. **Lists:** filter and page in the query, `.where(and(eq(notes.userId, me.id), await app.access.readable(notes.id))).limit(50)`, by an indexed column first; never check rows one by one in code.
4. **Lookups:** load related names for many rows with one `inArray` query, never one query per row.
5. **Checks:** asking the same point's level twice in a request costs nothing the second time.
6. **Seeing it:** previews and `dev` answer every request with a `Server-Timing` header listing each query and its time; the browser's network panel shows it under Timing. Prod logs it for one request in 100, in the Worker's logs.
7. **Pages:** the browser should make one request per action, and redraw only what changed.
8. **Repeat reads:** a JSON read gets an `ETag`, and an unchanged repeat answers `304` by itself; send `cache-control: no-store` on a response that must never be kept, even privately.

## Organizations

With `"auth": { "organizations": true }`, the platform keeps organizations, teams, members and invitations itself, with no roles:

1. **In code:** `app.organizations` has `create`, `list`, `get`, `rename`, `remove`, `requireMember`, `members`, `removeMember`, `invite`, `invitations`, `revokeInvitation`, `accept`, `myInvitations`, `decline`, `teams`, `team`, `createTeam`, `renameTeam`, `removeTeam`, `teamMembers`, `addToTeam` and `removeFromTeam`.
2. **From browsers:** the same under `/api/platform/`: `organizations`, `organizations/:id`, `organizations/:id/members`, `organizations/:id/invitations`, `invitations` (the caller's own), `invitations/:id/accept`, `invitations/:id` (decline), `organizations/:id/teams`, `teams/:id` and `teams/:id/members`.
3. **Who may:** reading needs `read` on the organization's point, renaming `write`, deleting `delete`, inviting and removing others `manage`, creating teams `create`; a team's members need `manage` on its point. Anyone may leave, except the last admin.
4. **Admins:** the creator is the first member of the Admins team; add others with `addToTeam(adminsTeamId, userId)`.
5. **Invitations:** emailed with a link to `/login?invitation=<id>`, accepted by whoever signs in with that confirmed address and then says Join there; an invitation can name a team. Inviting an address again while its invitation is open renews it without another email, and one person sends at most 10 invitations a minute (429 over it).
6. **Leaving:** leaving or being removed deletes every grant to that person themselves on a point under the organization, so they also lose `manage` on what they created there.

## API tokens

With `"auth": { "apiTokens": true }`, people make personal tokens for scripts:

1. **Screen:** `/tokens` lists, makes and revokes the signed-in person's tokens; link to it from the app's settings. Making one needs the person's password, sent as `password` with `/api/auth/api-key/create`; without it the answer is a 403.
2. **Sending:** `Authorization: Bearer <token>` on `/api/` outside `/api/auth/`, and on page reads; `requireUser()` returns the token's owner. A script sends its own `User-Agent`, such as `my-app-script/1`: Cloudflare's browser check refuses some default clients, Python's `urllib` among them, with its own 403 (error 1010) before the app sees the request.
3. **Cap:** each token has a level cap, `read` to `manage`; `app.access` checks give it at most that, an endpoint declared `{ level }` refuses a token capped below it with a 403, a `read` token gets a 403 on anything but GET, and a hand-written route holds a token to its method: POST needs `create`, PUT and PATCH `write`, DELETE `delete`; a handler that does more than its method says checks `app.cap` itself. Send structured reads as GET in bracket notation so read tokens reach them. On a point, a cap too low answers the same 404 as a missing point.
4. **Who:** `GET /api/platform/caller` answers `{ user: { id, email, name, role }, cap }`, `cap` null for a session, so a script can tell a token capped too low from a resource that is not there.
5. **Lifetime:** 90 days unless chosen, at most 365.
6. **Never:** on `/api/auth/*` or `/mcp`.
7. **New password:** `/reset` shows a ticked box to end the person's tokens with the reset. A page of the app's own that posts `/api/auth/reset-password` ends them unless it sends `endApiTokens: false`, so offer that choice and say what it stops. One that posts `/api/auth/change-password` keeps them unless it sends `endApiTokens: true`; offer the same choice there. Both answer `apiTokens: { ended, kept }`; show the person what became of them.

## Tables and migrations

1. **Change** `src/schema.ts`, then run `npx @celsoft/platform db generate`; read and commit the SQL in `drizzle/`.
   For data changes, `db generate --custom <name>` writes an empty migration to fill with SQL; it is the one `drizzle/` file you edit, before it is deployed.
   When a table, column or other name disappears as another appears, drizzle-kit asks whether it was renamed; `db generate` stops, writes nothing, and lists each question with the flags that answer it.
   Answer with `--rename <old>=<new>` or `--create <new>`, such as `--rename users=accounts` or `--rename accounts.full_name=accounts.name`, and run it again; a renamed table can raise new questions about its columns.
2. **Deploy** applies new migrations, and `dev` applies them on start; a deploy stops before any change when the schema has changes with no generated migration.
3. **Auth tables** come from the platform; reference users with `user.id` from `@celsoft/platform/schema`.
4. **Ids** are `uuid` filled by Postgres's `uuidv7()`; never supply them.

## Features in `platform.jsonc`

1. **`database`:** `true` turns on a Postgres database: a Neon project of the app's own from the Platform Instance, with a database of its own for each preview, empty unless a platform admin has the app's previews copy prod, and in `dev` a local Postgres kept between runs. An older `"database": { "neonProject": ... }` stops every command until `npx @celsoft/platform upgrade` makes it `true`.
2. **`email`:** sending from `noreply@<hostname>` through Resend (under a Platform Instance, through the instance, which sets the from-address: the default sender app's domain under the app's own name, unless the app is set to send from its own; the app holds no Resend key); previews and `dev` capture email instead of sending, except that previews really email the addresses in `"previews": { "sendEmailTo": ["*@yourcompany.com"] }`, so testers can confirm accounts and receive sharing emails. The list is read from the default branch, so a change to it takes effect once merged. Previews ask people to confirm their email as prod does, and log only whom a captured email was for and its subject, so someone not on the list cannot finish signing up there.
3. **`auth`:** sign-up and sign-in at `/login`, `/signup`, `/forgot`, `/reset`, reached in the same window (`/login?next=<path>`), never a popup: a window that opens one loses hold of it; `{ "organizations": true }` adds organizations and teams, and `{ "apiTokens": true }` personal API tokens; see those sections above. Needs `database` and `email`.
   `"signup"` is `"invite"` unless set to `"open"`: the first account is saved as the owner, and its session says `role: "owner"` (deployed, only the first-owner address the app was added with may make it, and it becomes owner once that address is confirmed); after it, only invited addresses may sign up. The owner and admins invite at `/invites`, or in code with `app.invites.create(email)`, `list()` and `revoke(id)`; an open organization invitation or a share to an address also lets that address sign up. An invitation's emailed link carries a token its sign-up needs, so `app.invites.create` is the only way to invite; where email is sent, every other sign-up chooses its password again after confirming its address. Never build a sign-up path around it; to open sign-up, set `"open"`. Only an owner may act on an owner's account or give the owner role; an admin gets a 403. The platform limits sign-in, reset and confirmation mail requests, and sends one address at most 10 emails a minute, `app.email` included: one over it is dropped and logged.
4. **`files`:** `app.files` in an R2 bucket; see `app.files` above.
5. **`live`:** rooms over WebSockets; `live: { message: schema, canJoin, canSend, onMessage }` in `defineApp`; browsers use `live()` from `@celsoft/platform/live`. Joining and sending are refused unless `canJoin` and `canSend` say yes. Over an API token, joining needs any cap and sending a cap above `read`: a `read` token never sends, whatever `canSend` says; check `app.cap` in `canSend` to ask for more. A join's answer stands for 5 minutes: then the room closes the socket before sending it anything more, and `live()` rejoins, is asked again and catches up on what it missed, so a removed grant stops reaching that person within 5 minutes.
6. **`mcp`:** serves endpoints with `serve` including `"mcp"` at `/mcp` to AI clients that sign in with OAuth, with the same access checks as the API, capped at the level the person picked on `/consent` as an API token is; a `read` client runs only GET tools. People list and revoke their clients at `/connected-apps`; link to it from the app's settings. Needs `auth`. `defineApp(handler, { mcp: { instructions } })` gives the text every client is told when it connects, such as which tool to call first.
7. **`access`:** `app.access`, for who may do what to the app's resources; see Access above. Needs `auth`.
8. **`rateLimit`:** requests a minute one caller may make to `/api/*`, server pages and `/mcp`, 1,200 by default; counted per person, per API token, or per address when signed out (an IPv6 one by its /64 network), and a bad token also counts against its sender's address; over it, a 429 with `retry-after`.
9. **`frontend`:** `{ "dir": "public" }` serves that folder's files free, before the Worker; a path with no file is the one 404 page (signed out, it offers sign-in), unless `"spa": true` gives it `index.html` for browser routing. A bare `"frontend": "public"` is the older shape: `upgrade` rewrites it to `{ "dir": "public", "spa": true }`; drop `spa` unless the app routes in the browser.

## Testing

`@celsoft/platform/testing` runs the app's real runtime in a test: routing, access checks, token caps, validation and auth are the platform's own code, on a local Postgres, files in memory and captured email. Never build a fake `app` instead.

```ts
import { testApp } from "@celsoft/platform/testing";
import { afterAll, expect, it } from "vitest";
import { items } from "./schema";
import app from "./worker";

const t = await testApp(app);                             // run from the app's folder, or pass { dir }
afterAll(() => t.close());

it("lists items to the signed-in person", async () => {
  const alice = await t.signUp("alice@example.com");      // the first sign-up is the owner
  await t.db.insert(items).values({ name: "first" });
  expect(await t.as(alice).call("listItems", {})).toMatchObject([{ name: "first" }]);
});
```

1. **Database:** each `testApp` gets a database of its own, copied from one migrated with `drizzle/`, static points included. One `testApp` per file, as above, shares that database across the file's tests; for a clean database per test, create it in `beforeEach` and `close()` it in `afterEach`. It stops when the schema has changes with no migration, in `src/schema.ts` or, after an upgrade, in the platform's own tables: run `db generate`.
2. **Postgres:** from the app's `embedded-postgres` dev dependency, which `new` and `upgrade` add and npm installs for each machine, or else Postgres 18 or later on the `PATH`. With pnpm, allow its binaries' install script under `allowBuilds` in `pnpm-workspace.yaml`. npm 11 skips dependencies' install scripts until approved and lists them, such as `esbuild`, `workerd` and the `@embedded-postgres` binaries; tests and deploys run without them, so `npm install-scripts deny --all` records that and ends the notice. One server serves every test process of the app, however many run in parallel: the first starts it, the rest connect, and it stops within a second of the last ending, keeping its data for the next run. The migrated template is shared and kept too, made once per change to `src/schema.ts`, the files it imports, or `drizzle/`; each test's database is dropped when it closes.
3. **Calls:** `t.call(name, input)` signed out, `t.as(caller).call(...)` as a person, `t.as({ token })` with an API token; refusals throw `EndpointError` from `@celsoft/platform/client` with its `status` and the server's `message`, so `rejects.toThrow("only the owner may publish")` checks what it says. `t.fetch(path, init)` and `t.as(caller).fetch(...)` reach pages, hand-written routes and `/api/auth/*`.
4. **People:** `t.signUp(email)` signs up through the app's own sign-up, inviting the address first when sign-up is invite-only; the person it returns carries `password`, for the calls that ask for it again.
   - **Files sent ahead:** works as deployed: call `create_upload` over `mcp` or `POST /api/platform/uploads`, then `t.fetch` its URL's path and query with `PUT`, a `content-length` header and the bytes.
   - **MCP:** `t.as(person).mcp(method, params)` sends one JSON-RPC request to `/mcp` as that person, signing in first through the app's own OAuth flow as an AI client would: `mcp("initialize", {...})` shows `instructions`, `mcp("tools/list")` the tools, and `mcp("tools/call", { name, arguments })` runs one.
5. **Seen:** `t.db` and `t.files` are the app's own, for seeding and checking; `t.emails` holds every email sent, and `t.published` every live room message, `{ room, message }`. Browsers cannot join live rooms in a test.
6. **As deployed:** `t.fetch(path)` gets a frontend file before the Worker, as a deploy serves it, unless a page or platform path claims it, and with `spa` a page request no file answers gets `index.html`; cached page routes keep their copy and answer `platform-cache: hit` or `miss`, and endpoints empty them as in a deploy.
7. **Running:** `npm test`, which runs `vitest run`.

## Commands

| Command | What it does |
| --- | --- |
| `skills` | Copies these skills into `.claude/skills/`; also runs on install |
| `new` | Writes a new app's files; see `celsoft-platform-setup` |
| `dev` | Runs the app locally on a Postgres of its own, migrated on start, with its secrets from `.dev.vars`; starts the `dev` script beside it, with `plugins: [platform()]` from `@celsoft/platform/vite`. It prints each step as it starts and ends, and a failed one by name |
| `db generate` | Writes migrations for schema changes; `--rename <old>=<new>` and `--create <new>` answer its rename questions |
| `generate` | Rewrites `.platform/`; also runs on install, before `dev`, and in every deploy. It first runs the app's own `generate` script, if `package.json` has one, which writes modules the Worker imports, such as content built from `docs/*.md`; gitignore them, and never call `platform generate` from it |
| `upgrade` | After installing a newer version: rewrites an older `platform.jsonc`, and adds what `new` now writes and the app lacks, such as a test script and `embedded-postgres`, keeping what the app has; review and commit |
| `--dry-run` | `new` lists the files it would write and keep, writing nothing; every other command refuses it |

**Deploys:** the Platform Instance deploys every push to the default branch as prod and every pull request as a preview: it installs by the lockfile, runs the app's `build` script if `package.json` has one, then generates, migrates and bundles with the framework version the app installed, so a failed build deploys nothing. A preview starts with an empty database and none of the app's `secrets`, so read each secret where it is used and let the rest of the app work without it; a platform admin can have an app's previews copy prod's data and secrets on its page. It never runs the app's tests: run them before pushing, or in the repo's own CI. Each run's steps show on the app's page there.

## Rules

1. **Never edit generated files:** `drizzle/` (except a new `--custom` migration) and `.platform/`; regenerate them instead.
2. **Never read or print** `.dev.vars`; it holds the app's secrets.
3. **Resource names are reserved:** anything in the Cloudflare account named after the app, or the app followed by `--`, belongs to the platform.
4. **Failures stop the run:** a failed build, migration or check leaves the running version in place; fix the cause rather than working around it.
