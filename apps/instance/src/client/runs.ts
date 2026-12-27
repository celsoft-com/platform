// How a run reads on the pages.

import type { RunRecord, RunView, UpdateView } from "./api";

export const active = (run?: RunRecord) => run?.state === "queued" || run?.state === "running";

export const runTone = (state: RunRecord["state"]) => (({ queued: "info", running: "accent", done: "success", failed: "danger" }) as const)[state];

export function runWord(run: RunView | UpdateView): string {
  const what = run.kind === "update" ? "Update" : run.kind === "cleanup" ? "Cleanup" : run.target.kind === "preview" ? `Preview ${run.target.pr}` : "Deploy";
  return `${what} ${run.state}`;
}

export const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : "");
