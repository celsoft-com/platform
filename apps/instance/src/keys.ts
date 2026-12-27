// Saving one of the instance's own secrets, as runs: a pasted key, the GitHub App's credentials, or the
// token that claims or resets the instance. Saving a secret makes Cloudflare restart the instance, so a
// run goes on in the version that has it, and is done only once that version runs. The secret itself is
// held in memory alone, never in storage: a restart before it was sent to Cloudflare loses it, and the
// run says to give it again. Storage keeps, for as long as the run goes on, only a salted hash by which
// the new version recognizes it.

import { parse } from "jsonc-parser";
import type { AppContext } from "./app-routes.ts";
import { Cloudflare, SetupError } from "./cloudflare.ts";
import { claimed, saved, SECRETS, stored } from "./complete.ts";
import { GitHubRepo, installationRepos, type GitHubApp } from "./github.ts";
import type { InstanceRun, InstanceRunKind } from "./instance-runs.ts";
import { active, type Place, type Say, type Wait } from "./runs.ts";
import { checkToken, reserve, TOKEN_SECRET, type Progress, type Reservation } from "./setup.ts";

export const KEY_RUNS = ["token", "neon", "resend", "app", "claim"] as const;
export type KeyKind = (typeof KEY_RUNS)[number];
export const savesKey = (kind: InstanceRunKind): kind is KeyKind => (KEY_RUNS as readonly string[]).includes(kind);

// What a run saves, handed to it in memory.
export interface Held {
  value: string;
  // For the GitHub App: what the record says of it.
  github?: Progress["github"];
  // For claiming or resetting: who for, and where.
  claim?: Reservation;
}

export interface KeyCarry {
  // Recognizes the secret in the version that has it.
  mark?: { salt: string; hash: string };
  // Set right before it is sent to Cloudflare, which may restart the instance before it answers.
  sent?: true;
  github?: Progress["github"];
  // It takes the place of another token, which nothing uses after.
  replaces?: true;
  waitingSince?: number;
}

const KEPT: Record<KeyKind, { secret: keyof AppContext["secrets"]; what: string; again: string }> = {
  token: { secret: TOKEN_SECRET, what: "the token", again: "paste it again" },
  neon: { secret: SECRETS.neon, what: "the Neon key", again: "paste it again" },
  resend: { secret: SECRETS.resend, what: "the Resend key", again: "paste it again" },
  app: { secret: SECRETS.github, what: "the GitHub App's credentials", again: "delete the App on GitHub and create it again" },
  claim: { secret: TOKEN_SECRET, what: "the token", again: "submit the token and email again" },
};

// How long Cloudflare is given to restart the instance with a secret it accepted.
export const RESTART_WAIT_MS = 10 * 60_000;
const LOOK: Wait = { wait: 2_000 };

export interface KeyStep {
  ctx: AppContext;
  run: InstanceRun;
  say: Say;
  save: () => Promise<void>;
  progress: Place<KeyCarry>;
  // Gone once the instance restarted.
  held: Held | undefined;
  now: number;
}

const STEPS = [prepare, send, restart];

export const keyStep = (step: KeyStep) => STEPS[step.progress.step]!(step);

const kept = ({ run }: KeyStep) => KEPT[run.kind as KeyKind];

function lost(step: KeyStep): SetupError {
  const { what, again } = kept(step);
  return new SetupError(`The instance restarted before ${what} could be saved, and never keeps one it has not saved; ${again}.`);
}

async function prepare(step: KeyStep): Promise<boolean> {
  const { ctx, run, say, progress, held } = step;
  if (!held) throw lost(step);
  progress.carry.github = held.github;
  if (run.kind === "token") {
    const record = await claimed(ctx);
    const zones = (await ctx.apps.list()).flatMap((a) => [a.zone, ...(a.moved ?? []).map((m) => m.zone)]);
    await checkToken(new Cloudflare(held.value, ctx.fetcher), record.account, record.script, say, { used: [...new Map(zones.map((z) => [z.id, z])).values()] });
    // One edited in Cloudflare and pasted again keeps its value, and is still in use.
    if (ctx.secrets.CLOUDFLARE_API_TOKEN && ctx.secrets.CLOUDFLARE_API_TOKEN !== held.value) progress.carry.replaces = true;
  }
  if (held.claim) await reserve(ctx.store, ctx.self.host, new Cloudflare(held.value, ctx.fetcher), held.claim, say);
  return true;
}

async function send(step: KeyStep): Promise<boolean | Wait> {
  const { ctx, run, say, save, progress, held } = step;
  const { carry } = progress;
  const { secret, what } = kept(step);
  // Restarted meanwhile: once sent, whether it was saved shows in what this version holds.
  if (!held) {
    if (carry.sent) return true;
    throw lost(step);
  }
  await say.doing(`Saving ${what} as this instance's secret ${secret}`);
  if (!carry.mark) {
    const salt = crypto.randomUUID();
    carry.mark = { salt, hash: await digest(salt, held.value) };
    // Its next look comes soon even when the restart cuts it off.
    return { wait: 0 };
  }
  carry.sent = true;
  await save();
  const { account, script } = held.claim ?? (await claimed(ctx));
  // A new token saves itself: the one before may have stopped working.
  const cf = run.kind === "token" || run.kind === "claim" ? new Cloudflare(held.value, ctx.fetcher) : stored(ctx);
  await cf.setSecret(account, script, secret, held.value);
  if (!(await cf.secrets(account, script)).some((s) => s.name === secret)) throw new SetupError(`Cloudflare accepted ${what} as a secret but does not list it; try again.`);
  await say.done(`Saved ${what} as this instance's secret ${secret}.`);
  return true;
}

async function restart(step: KeyStep): Promise<boolean | Wait> {
  const { ctx, run, say, progress, now } = step;
  const { carry } = progress;
  const { secret, what, again } = kept(step);
  const { salt, hash } = carry.mark!;
  if ((await digest(salt, ctx.secrets[secret] ?? "")) === hash) {
    if (carry.github) await saved(ctx, await ctx.store.change({ kind: "set", fields: {}, progress: { github: carry.github } }), ["setup"]);
    if (run.kind === "token") await saved(ctx, await ctx.store.change({ kind: "set", fields: {}, progress: { setupToken: undefined } }), ["setup"]);
    await say.done(`This instance runs with ${what} now.`);
    if (carry.replaces) await say.done("Nothing here uses the token before it any more; delete that one in Cloudflare, under Manage Account, Account API Tokens.");
    return false;
  }
  carry.waitingSince ??= now;
  if (now - carry.waitingSince >= RESTART_WAIT_MS) throw new SetupError(`This instance does not run with ${what} after ${RESTART_WAIT_MS / 60_000} minutes, so Cloudflare may not have kept it; ${again}.`);
  await say.doing(`Waiting for Cloudflare to restart this instance with ${what}`);
  return LOOK;
}

async function digest(salt: string, value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${value}`)));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const INSTANCE_WORKER = "apps/instance/src/worker.ts";

// Setup's last step, after GitHub's return from installing the App: the instance's repo is the one the App
// was given that runs the instance. The App's credentials may still be on their way.
export async function findRepo({ ctx, run, say, progress, now }: KeyStep): Promise<boolean | Wait> {
  const record = await claimed(ctx);
  const { carry } = progress;
  const app = ctx.secrets.GITHUB_APP ? (JSON.parse(ctx.secrets.GITHUB_APP) as GitHubApp) : undefined;
  const making = (await ctx.apps.instanceRuns("app")).at(-1);
  if (active(making) || (record.setup?.github && app?.slug !== record.setup.github.slug)) {
    carry.waitingSince ??= now;
    if (now - carry.waitingSince >= RESTART_WAIT_MS) throw new SetupError(`This instance does not run with the GitHub App's credentials after ${RESTART_WAIT_MS / 60_000} minutes; reload to see how saving them went, then install the App again.`);
    await say.doing("Waiting for this instance to run with the GitHub App's credentials");
    return LOOK;
  }
  if (!record.setup?.github || !app) throw new SetupError(making?.state === "failed" ? `The GitHub App's credentials were not saved: ${making.error}` : "Create the GitHub App first.");
  await say.doing("Finding this instance's repo among those the App was given");
  if (record.repo && (await new GitHubRepo(record.repo.owner, record.repo.name, app, ctx.fetcher).installed())) {
    await say.done(`The app is on this instance's repo, ${record.repo.owner}/${record.repo.name}.`);
    return false;
  }
  const found = await installationRepos(app, run.installation!, ctx.fetcher);
  if (found.selection !== "selected") throw new SetupError(`The app was given all repositories. In its installation settings, ${found.settings}, choose Only select repositories, pick this instance's repo, and save.`);
  const instances = found.repos.filter((r) => r.wrangler && (parse(r.wrangler, [], { allowTrailingComma: true }) as { main?: string } | undefined)?.main === INSTANCE_WORKER);
  const named = instances.length > 1 ? instances.filter((r) => (parse(r.wrangler!, [], { allowTrailingComma: true }) as { name?: string }).name === record.script) : instances;
  const listed = found.repos.map((r) => `${r.owner}/${r.name}`).join(", ") || "none";
  if (named.length !== 1) throw new SetupError(`None of the repos the app was given (${listed}) is the one this instance runs from. In its installation settings, ${found.settings}, add the repo Deploy to Cloudflare made, and save.`);
  const repo = named[0]!;
  await saved(ctx, await ctx.store.change({ kind: "set", fields: { repo: { owner: repo.owner, name: repo.name, branch: repo.defaultBranch } } }), ["repo"]);
  await say.done(`This instance's repo is ${repo.owner}/${repo.name}; updates merge into its ${repo.defaultBranch}.`);
  return false;
}
