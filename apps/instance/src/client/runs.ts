// How a run reads on the pages.

import type { RunRecord, RunView, UpdateView } from "./api";

export const active = (run?: RunRecord) => run?.state === "queued" || run?.state === "running";

export const runTone = (state: RunRecord["state"]) => (({ queued: "info", running: "accent", done: "success", failed: "danger" }) as const)[state];

function what(run: RunView | UpdateView): string {
  if (run.kind === "update") return run.converging ? "Check of every app" : "Update";
  const preview = run.target.kind === "preview" ? `Preview ${run.target.pr}` : "";
  if (run.kind === "check") return `${preview || "Setup"} check`;
  return run.kind === "cleanup" ? "Cleanup" : preview || "Deploy";
}

export function runWord(run: RunView | UpdateView): string {
  return `${what(run)} ${run.state}`;
}

export const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : "");
