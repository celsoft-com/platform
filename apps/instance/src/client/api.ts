// The Worker's JSON API, as the pages call it.

export interface Build {
  version: string;
  deployedAt?: string;
}

// What a step reports: what it confirmed, and the sentence that stopped it.
export interface StepResult {
  done: string[];
  error?: string;
}

export async function get<T>(path: string): Promise<T | { error: string }> {
  const response = await fetch(path, { headers: { accept: "application/json" } }).catch(() => undefined);
  if (!response) return { error: "The instance did not answer; check your connection and reload." };
  return response.json().catch(() => ({ error: `The instance answered ${response.status}; reload to try again.` }));
}

export async function post<T = StepResult>(path: string, body: unknown): Promise<T & { error?: string }> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return response.json().catch(() => ({ done: [], error: `The instance answered ${response.status}; try again.` }));
}

// What every run says of itself, whatever it does; src/runs.ts keeps them.
export interface RunRecord {
  id: string;
  ref: string;
  commit?: string;
  by: string;
  state: "queued" | "running" | "done" | "failed";
  // The step under way, and since when, by the instance's clock.
  doing?: { what: string; since: string };
  done: string[];
  warnings: string[];
  error?: string;
  // The step that error stopped.
  stopped?: string;
  log?: string[];
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface RunView extends RunRecord {
  kind: "deploy" | "cleanup";
  target: { kind: "prod" } | { kind: "preview"; pr: number };
  url?: string;
}

// An update of a Source: the merge, then each app's deploy, or Cloudflare's build of the instance.
export interface UpdateView extends RunRecord {
  kind: "update";
  deploys?: { app: string; run?: RunView }[];
  link?: { label: string; url: string };
}

// A Source: a repo the instance's GitHub App manages, which apps, or the instance itself, deploy.
export interface SourceRow {
  // Its repo's name in the GitHub App's owner, such as pages-deployed.
  name: string;
  repo: string;
  // The repo it was cloned from, and the version of it last merged in; a repo adopted as it is has none.
  upstream?: { repo: string; ref: string; commit: string };
  available?: { ref: string; commit: string };
  // Its clone is not made yet, since the first one failed.
  cloning?: boolean;
  // Whether the GitHub App is on its repo, so pushes deploy and Update can merge.
  installed: boolean;
  apps: string[];
  // The instance's own repo, which Cloudflare deploys; never removed.
  instance?: boolean;
  // Its newest update.
  last?: UpdateView;
}

export interface AppRow {
  name: string;
  address: string;
  // The Source it deploys, and that Source's repo.
  source: string;
  repo: string;
  dir: string;
  upstream?: SourceRow["upstream"];
  deployed?: { ref: string; commit: string; at: string };
  available?: { ref: string; commit: string };
  previews: number[];
  last?: RunView;
}
