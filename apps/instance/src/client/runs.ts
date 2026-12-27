// How a run reads on the pages.

import type { AnyRun, RunRecord } from "./api";

export const active = (run?: RunRecord) => run?.state === "queued" || run?.state === "running";

export const runTone = (state: RunRecord["state"]) => (({ queued: "info", running: "accent", done: "success", failed: "danger" }) as const)[state];

function what(run: AnyRun): string {
  if (run.kind === "look") return "Look for newer versions";
  if (run.kind === "update") return run.clone ? "Clone" : run.converging ? "Check of every app" : "Update";
  if (!("target" in run)) return "Check of the instance and its apps";
  if (run.kind === "remove") return "Removal";
  if (run.kind === "retire") return `Retiring ${run.worker}`;
  const preview = run.target.kind === "preview" ? `Preview ${run.target.pr}` : "";
  if (run.kind === "check") return `${preview || "Setup"} check`;
  return run.kind === "cleanup" ? "Cleanup" : preview || "Deploy";
}

export function runWord(run: AnyRun): string {
  return `${what(run)} ${run.state}`;
}

export const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : "");
