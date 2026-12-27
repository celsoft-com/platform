// How a run reads on the pages.

import type { AnyRun, RunRecord } from "./api";

export const active = (run?: RunRecord) => run?.state === "queued" || run?.state === "running";

export const runTone = (state: RunRecord["state"]) => (({ queued: "info", running: "accent", done: "success", failed: "danger", stopped: "neutral" }) as const)[state];

// A run that ended well, or was stopped, shows for a day; one that failed, until the next.
export const recent = (run?: RunRecord) => run && (!["done", "stopped"].includes(run.state) || Date.now() - Date.parse(run.finishedAt ?? "") < 86_400_000);

const SAVES = {
  look: "Look for newer versions",
  token: "Save of the Cloudflare token",
  neon: "Save of the Neon key",
  resend: "Save of the Resend key",
  app: "Save of the GitHub App",
  install: "Look for this instance's repo",
  claim: "Reservation",
};

function what(run: AnyRun): string {
  if (run.kind in SAVES) return SAVES[run.kind as keyof typeof SAVES];
  if (run.kind === "update") return run.clone ? "Clone" : run.converging ? "Check of every app" : "Update";
  if (!("target" in run)) return "Check of the instance and its apps";
  if (run.kind === "remove") return "Removal";
  if (run.kind === "retire") return `Retiring ${run.worker}`;
  const preview = run.target.kind === "preview" ? `Preview ${run.target.pr}` : "";
  if (run.kind === "owner") return `${preview && `${preview} `}Owner reset`;
  if (run.kind === "check") return `${preview || "Setup"} check`;
  return run.kind === "cleanup" ? "Cleanup" : preview || "Deploy";
}

// Where Stop asks, when it is offered: on a deploy, or a preview's, until it begins to change the app, and on
// an update, though not on a clone.
export function stopRoute(run: AnyRun): string | undefined {
  if (!active(run) || run.changing || run.stopping) return undefined;
  if (run.kind === "deploy") return `apps/${run.app}/stop`;
  return run.kind === "update" && !run.clone ? `sources/${run.source}/stop` : undefined;
}

// What a run is, of what: its name in the list of every run, and on its own page.
export function runTitle(run: AnyRun): string {
  if (run.kind === "update") return run.converging ? what(run) : `${what(run)} of ${run.instance ? "this instance" : run.source}`;
  if (!("target" in run) || run.kind === "retire") return what(run);
  const name = run.target.kind === "preview" ? `${run.app}'s preview ${run.target.pr}` : run.app;
  return { deploy: `Deploy of ${name}`, check: `Setup check of ${name}`, cleanup: `Cleanup of ${name}`, remove: `Removal of ${name}`, owner: `Owner reset of ${name}` }[run.kind];
}

export const STATE_WORD = { queued: "Waiting", running: "Running", done: "Done", failed: "Failed", stopped: "Stopped" } as const;

export const runPath = (id: string) => `/admin/runs/${id}`;

export function took(run: RunRecord): string {
  const seconds = run.startedAt && run.finishedAt ? Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000) : 0;
  return seconds < 1 ? "" : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function runWord(run: AnyRun): string {
  return `${what(run)} ${run.state}`;
}

export const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : "");
