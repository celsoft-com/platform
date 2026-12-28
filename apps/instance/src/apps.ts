// Apps: what the instance keeps for each one, and what it reads from an app's platform.jsonc.
// docs/design.md section 16, Apps, is the design.

import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { z } from "zod";
import { SetupError } from "./cloudflare.ts";
import type { Facts } from "./app-setup.ts";
import type { Run } from "./deploy.ts";
import type { EmptyingStore } from "./emptying.ts";
import type { InstanceRun, InstanceRunKind } from "./instance-runs.ts";
import type { StopAnswer } from "./runs.ts";
import type { Held } from "./keys.ts";
import type { Repo } from "./github.ts";
import type { Update } from "./updates.ts";

export const CONFIG_FILE = "platform.jsonc";

// Everything named for an app is its name or starts with it and "--", which names never contain.
export const APP_NAME = /^(?=.{3,50}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// A Source: a repo the instance's GitHub App manages, cloned from its upstream into
// <owner>/<upstream>-deployed, or a repo already in the owner, adopted as it is. Apps deploy one.
export interface Source {
  // Its repo's name in the GitHub App's owner, such as pages-deployed; the key, never changed.
  name: string;
  repo: Repo;
  // The repo it was cloned from, and its commit last merged in; a repo adopted as it is has none.
  upstream?: Upstream;
  // The upstream's newer release, not merged yet.
  available?: { ref: string; commit: string };
  // Set while the upstream has made no release, so nothing can ever wait from it.
  unreleased?: true;
  // The clone still to be made, kept until it is, so Clone again can try it again.
  cloning?: { ref: string; commit: string; author: string };
  addedBy: string;
  addedAt: string;
}

export interface App {
  name: string;
  // The name of the Source it deploys.
  source: string;
  // The folder holding platform.jsonc, "" for the repo's root.
  dir: string;
  address: string;
  zone: { id: string; name: string };
  admins: string[];
  // The address the app's first owner signs up with; until the app has an owner, no other may sign up.
  // Apps added before it was asked for use the admin who added them.
  owner?: string;
  // Each command left out is found from the repo; an empty one is skipped.
  build: { install?: string; build?: string };
  // What the instance made for the app, found again by these on every deploy and on removal.
  // `neonAsked` is when Neon was asked to make the project, until its answer is kept.
  resources: { neonProject?: string; region?: string; neonAsked?: string };
  deployed?: { ref: string; commit: string; at: string };
  // Addresses the app had before, whose domains and sending domains its next deploy removes.
  moved?: { address: string; zone: { id: string; name: string } }[];
  // A Worker outside the instance that serves the address now, which the next production deploy takes it from.
  takeOver?: string;
  // Workers outside the instance it took an address from, kept after the move so retiring one can
  // check it; retired once the instance deleted that Worker and what it used.
  tookOver?: { worker: string; address: string; retired?: string }[];
  // The sending domain its prod sent from at its last deploy; its previews send from it too.
  sending?: string;
  // Sends from a sending domain at its own address instead of the default sender's.
  ownDomain?: boolean;
  // Sends from this sending domain Resend already holds and has verified, in one of the account's
  // domains, such as the address the app moves to; the instance never makes or deletes it.
  mailDomain?: string;
  // The database branches whose password a deploy changed without giving Hyperdrive the new one, by branchOf.
  unshared?: string[];
  previews: number[];
  // Its previews copy prod's data and get its secrets, which anyone who can push a branch then reads;
  // without it each starts empty and gets none. Only a platform admin sets it.
  previewsCopyProd?: boolean;
  // Set once someone removes it, until its removal is done or it is deployed again after one that failed.
  removing?: true;
  // What each of its Workers' last deploy learned, by "prod" or "pr-<n>", from which its setup is worked
  // out; one from an earlier version of the instance may lack what this one asks.
  setups?: Record<string, Facts>;
  // What comparing each with its setup last found, by the same names.
  checks?: Record<string, SetupCheck>;
  addedBy: string;
  addedAt: string;
}

export interface SetupCheck {
  at: string;
  // Each thing missing or wrong, in a sentence, with what to do when only a person can; none when all is in place.
  problems: string[];
  // How many looks in a row could not be finished.
  missed?: number;
}

// The domain an app sends from when it sends from its own: a domain Resend holds it chose, or its address.
export const ownMail = (app: App) => app.mailDomain ?? app.address;

// The address the app's first owner signs up with. Empty for an app from before it was asked for whose adder went unrecorded.
export const firstOwner = (app: App) => app.owner ?? app.addedBy;

// An app with its Source's repo, as a deploy needs it.
export type Placed = App & { repo: Repo };

// The app every other app sends email from, under its own name, and the domain it sends from now:
// the default app's address once its deploy has made it, until then the domain it sent from before.
export interface Sender {
  app: string;
  domain: string;
}

export interface Upstream {
  owner: string;
  name: string;
  ref: string;
  commit: string;
}

// The part of platform.jsonc the instance acts on. The app's own framework checks the rest when it builds.
const features = z
  .object({
    worker: z.string().min(1),
    compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date such as 2026-10-01"),
    frontend: z.object({ dir: z.string().min(1), spa: z.boolean().default(false) }).optional(),
    database: z.boolean().default(false),
    email: z.boolean().default(false),
    auth: z.union([z.boolean(), z.object({}).passthrough()]).default(false).transform((a) => a !== false),
    files: z.boolean().default(false),
    live: z.boolean().default(false),
    mcp: z.boolean().default(false),
    access: z.boolean().default(false),
    rateLimit: z.number().int().default(1200),
    previews: z.object({ sendEmailTo: z.array(z.string()).default([]) }).default({ sendEmailTo: [] }),
    secrets: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/, "must be an UPPER_SNAKE_CASE name")).default([]),
  })
  .passthrough();

export type Features = z.output<typeof features>;

export interface AppConfig {
  features: Features;
  warnings: string[];
  // The file as the app's build reads it: the instance's name and address in place of the app's.
  text: string;
}

export function readConfig(text: string, name: string, address: string): AppConfig {
  const errors: ParseError[] = [];
  const raw = parse(text, errors, { allowTrailingComma: true }) as Record<string, unknown> | undefined;
  if (errors.length) throw new SetupError(`${CONFIG_FILE} is not valid JSON: ${printParseErrorCode(errors[0]!.error)} at offset ${errors[0]!.offset}.`);
  if (!raw || typeof raw !== "object") throw new SetupError(`${CONFIG_FILE} must hold an object.`);
  const variables = [...new Set([...text.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1]))];
  if (variables.length) throw new SetupError(`${CONFIG_FILE} uses ${variables.map((v) => `\${${v}}`).join(", ")}; an instance names and places every app itself, so remove them.`);
  const result = features.safeParse(raw);
  if (!result.success) throw new SetupError(`${CONFIG_FILE} is invalid: ${result.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}.`);
  const f = result.data;
  const needs = [
    [f.auth && !(f.database && f.email), "auth needs database and email"],
    [f.mcp && !f.auth, "mcp needs auth"],
    [f.access && !f.auth, "access needs auth"],
  ] as const;
  const broken = needs.filter(([bad]) => bad).map(([, why]) => why);
  if (broken.length) throw new SetupError(`${CONFIG_FILE} is invalid: ${broken.join("; ")}.`);

  const warnings: string[] = [];
  for (const key of ["name", "hostname"] as const) {
    if (raw[key] !== undefined) warnings.push(`${CONFIG_FILE} sets ${key}, which this instance ignores: it names the app and gives it its address itself.`);
  }
  const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
  let rewritten = applyEdits(text, modify(text, ["name"], name, options));
  rewritten = applyEdits(rewritten, modify(rewritten, ["hostname"], address, options));
  return { features: f, warnings, text: rewritten };
}

// What the app needs, in words, as Add app shows it.
export function needs(f: Features): string[] {
  return [
    "A Worker",
    ...(f.frontend ? ["Static files"] : []),
    ...(f.database ? ["A Postgres database"] : []),
    ...(f.email ? ["Email sending"] : []),
    ...(f.auth ? ["Sign-in"] : []),
    ...(f.files ? ["File storage"] : []),
    ...(f.live ? ["Live rooms"] : []),
    ...(f.mcp ? ["MCP for AI clients"] : []),
    ...(f.access ? ["Access control"] : []),
    ...f.secrets.map((s) => `Secret ${s}`),
  ];
}

// The Cloudflare names of everything an app or one of its previews uses.
export type Target = { kind: "prod" } | { kind: "preview"; pr: number };

// `uploads` holds files on their way to the app's upload endpoints; previews share one apart from
// prod's, so nothing held on one is within the other's reach. `branch` holds a preview's copy of prod's
// database; an empty preview's is `database`, on PREVIEWS_BRANCH.
export function names(app: string, target: Target) {
  if (target.kind === "prod") return { worker: app, hyperdrive: app, branch: undefined, database: undefined, bucket: `${app}--files`, uploads: `${app}--uploads`, filesPrefix: "" };
  const suffix = `pr-${target.pr}`;
  return { worker: `${app}--${suffix}`, hyperdrive: `${app}--${suffix}`, branch: suffix, database: `pr_${target.pr}`, bucket: `${app}--previews`, uploads: `${app}--pr-uploads`, filesPrefix: `${suffix}/` };
}

// The database branch empty previews share, each in a database of its own: prod's tables, none of its rows.
export const PREVIEWS_BRANCH = "previews";

// A preview runs code anyone who can push a branch wrote, so it gets prod's data and the app's
// secrets only when a platform admin chose that for the app.
export const emptyPreview = (app: App, target: Target) => target.kind === "preview" && !app.previewsCopyProd;

// The database branch a target is on, "prod" for prod's own.
export const branchOf = (app: App, target: Target) => (emptyPreview(app, target) ? PREVIEWS_BRANCH : (names(app.name, target).branch ?? "prod"));

export const previewAddress = (pr: number, address: string) => `pr-${pr}.${address}`;

// The zone an address belongs to: the longest of the account's domains it ends with.
export function zoneFor<Z extends { name: string }>(address: string, zones: Z[]): Z | undefined {
  return zones.filter((z) => address === z.name || address.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
}

// Where apps, their Sources, secrets and runs are kept: the instance's storage, which only this Worker reaches.
export interface AppStore extends EmptyingStore {
  sources(): Promise<Source[]>;
  source(name: string): Promise<Source | undefined>;
  putSource(source: Source): Promise<void>;
  patchSource(name: string, patch: Partial<Source>): Promise<Source | undefined>;
  deleteSource(name: string): Promise<void>;
  list(): Promise<App[]>;
  get(name: string): Promise<App | undefined>;
  put(app: App): Promise<void>;
  patch(name: string, patch: Partial<App>): Promise<App | undefined>;
  // `kept` is what removing it left of its data, for an app added by its name again.
  delete(name: string, kept?: App["resources"]): Promise<void>;
  kept(name: string): Promise<App["resources"] | undefined>;
  // An app's own secrets: set by its admins, handed to its Workers, never sent back.
  secrets(name: string): Promise<Record<string, string>>;
  setSecret(name: string, key: string, value: string | undefined): Promise<void>;
  runs(name: string): Promise<Run[]>;
  // Queues a run; a queued run for the same app and target is replaced, since only the newest matters.
  enqueue(run: Run, host: string): Promise<void>;
  // Keeps a run that is over already, for the app's history.
  record(run: Run): Promise<void>;
  // Stops an app's deploy, if it has not begun to change the app.
  stopRun(app: string, run: string, by: string): Promise<StopAnswer>;
  // A Source's updates, the instance's own included, oldest first.
  updates(source: string): Promise<Update[]>;
  enqueueUpdate(update: Update, host: string): Promise<void>;
  // Stops an update before its next step.
  stopUpdate(source: string, run: string, by: string): Promise<StopAnswer>;
  // Has an update wait for no other run any more; answers whether it is still to end.
  goAhead(source: string, run: string, by: string): Promise<boolean>;
  forgetUpdates(source: string): Promise<void>;
  // The instance's own runs of a kind, oldest first.
  instanceRuns(kind: InstanceRunKind): Promise<InstanceRun[]>;
  // Queues one, or answers with the one under way or ended within `within` ms, in one turn, so two at once are one.
  // `held` is a secret the run it queues saves, never put in storage.
  joinInstanceRun(run: InstanceRun, host: string, within: number, held?: Held): Promise<InstanceRun>;
  // Keeps an Adopt between the form and GitHub's answer, taken once.
  hold(key: string, value: unknown): Promise<void>;
  take(key: string): Promise<unknown>;
  // The Hyperdrive connections, buckets and sending domains this instance made, such as "bucket:blog--files", so it
  // never takes over or deletes one of the account's others that happens to share a name.
  owns(resource: string): Promise<boolean>;
  own(resource: string, owned: boolean): Promise<void>;
}

export const appAdmins = async (apps: AppStore, without?: string) => [...new Set((await apps.list()).flatMap((a) => (a.name === without ? [] : a.admins)))];

// Apps stored before Sources held their repo, upstream, update and clone still to make themselves.
export interface LegacyApp extends Omit<App, "source"> {
  repo: Repo;
  source?: Upstream | string;
  available?: Source["available"];
  cloning?: Source["cloning"] & { source?: { owner: string; name: string } };
}

// Each app stored the old way becomes an app on a Source made from its repo, shared by apps on the same repo.
export function adoptLegacy(apps: LegacyApp[], sources: Source[]): { apps: App[]; sources: Source[] } {
  const made: Source[] = [];
  const moved: App[] = [];
  for (const old of apps) {
    if (typeof old.source === "string") continue;
    const { repo, source: upstream, available, cloning, ...app } = old;
    const name = repo.name.toLowerCase();
    if (![...sources, ...made].some((s) => s.name === name)) {
      const from = upstream ?? (cloning?.source ? { ...cloning.source, ref: cloning.ref, commit: cloning.commit } : undefined);
      made.push({
        name,
        repo,
        ...(from ? { upstream: { owner: from.owner, name: from.name, ref: from.ref, commit: from.commit } } : {}),
        ...(available ? { available } : {}),
        ...(cloning ? { cloning: { ref: cloning.ref, commit: cloning.commit, author: cloning.author } } : {}),
        addedBy: old.addedBy,
        addedAt: old.addedAt,
      });
    }
    moved.push({ ...app, source: name });
  }
  return { apps: moved, sources: made };
}
