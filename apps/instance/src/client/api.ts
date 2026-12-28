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

const NO_ANSWER = "The instance did not answer; reload, which may ask you to sign in again.";

// `passing`: the instance did not answer, or not properly, as for a moment while it restarts.
export async function get<T>(path: string): Promise<T | { error: string; passing?: boolean }> {
  const response = await fetch(path, { headers: { accept: "application/json" } }).catch(() => undefined);
  if (!response) return { error: NO_ANSWER, passing: true };
  const passing = response.status >= 500;
  const answer = await response.json().catch(() => ({ error: `The instance answered ${response.status}; reload to try again.` }));
  return passing ? { error: answer.error ?? NO_ANSWER, passing } : answer;
}

// Looks at a run in a row, 3 seconds apart, that may go unanswered before a page says so and stops.
export const LOOKS_MISSED = 20;

export async function post<T = StepResult>(path: string, body: unknown): Promise<T & { error?: string }> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
  if (!response) return { done: [], error: NO_ANSWER } as unknown as T & { error?: string };
  return response.json().catch(() => ({ done: [], error: `The instance answered ${response.status}; try again.` }));
}

// What every run says of itself, whatever it does; src/runs.ts keeps them.
export interface RunRecord {
  id: string;
  ref: string;
  commit?: string;
  by: string;
  // What started it, when no person did so directly: another run, or something on GitHub.
  cause?: { what: string; run?: string; url?: string };
  state: "queued" | "running" | "done" | "failed" | "stopped";
  // The step under way, and since when, by the instance's clock.
  doing?: { what: string; since: string };
  done: string[];
  warnings: string[];
  error?: string;
  // The step that error stopped, or that was under way when someone stopped the run.
  stopped?: string;
  // Who asked it to stop, while its step ends, and who stopped it, once it has.
  stopping?: { by: string; at: string };
  stoppedBy?: string;
  // Who had it go ahead without waiting for other runs.
  ahead?: { by: string; at: string };
  // It changes what is live, so it goes on to its end.
  changing?: true;
  log?: string[];
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface RunView extends RunRecord {
  app: string;
  // A check puts right what an app is missing, and reads as a deploy once it goes on as one.
  kind: "deploy" | "cleanup" | "check" | "remove" | "retire" | "owner";
  target: { kind: "prod" } | { kind: "preview"; pr: number };
  url?: string;
  // The Worker outside the instance a retire deletes.
  worker?: string;
}

// An update of a Source: the merge, then each app's deploy, or Cloudflare's build of the instance.
export interface UpdateView extends RunRecord {
  kind: "update";
  source: string;
  // The instance's own Source.
  instance?: true;
  // Each app's deploy, or the check that brings it, or a preview of it, along.
  deploys?: { app: string; pr?: number; run?: RunView }[];
  // Clones the upstream into the Source's new repo.
  clone?: true;
  // Only brings every app to the version the instance runs already.
  converging?: string;
  // The instance runs its new version, so what waited for that goes ahead.
  bringing?: true;
  link?: { label: string; url: string };
  // Cloudflare's list of builds, while the instance can't see which is this one's.
  builds?: string;
  // Set when it takes up what a failed update before it merged.
  again?: string;
}

// The instance's own runs: a look for newer versions of every Source, or a check of the instance and its apps.
// Or it saves one of the instance's keys, or finds its repo once its GitHub App is installed.
export interface InstanceRunView extends RunRecord {
  kind: "look" | "check" | "token" | "neon" | "resend" | "app" | "install" | "claim";
}

export type AnyRun = RunView | UpdateView | InstanceRunView;

// Something wrong now, shown on every page until it is dealt with; src/notices.ts says which are.
export interface Notice {
  id: string;
  title: string;
  problems: string[];
  // The run that failed, or that is putting it right, or that just did.
  run?: AnyRun;
  button?: { label: string; route: string; body: Record<string, unknown> };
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
  // The upstream has made no release, and only releases are merged.
  unreleased?: true;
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

// What the instance's update starts after, and what is queued behind the one under way.
export interface Queue {
  first: AnyRun[];
  after: AnyRun[];
}

// What the release waiting on a Source brings: its commits, newest first, of which GitHub lists at most 250.
export interface Changes {
  source: string;
  upstream: string;
  from: { ref: string; commit: string };
  to: { ref: string; commit: string };
  // GitHub's page of every change in them.
  compare: string;
  total: number;
  commits: { commit: string; title: string; by: string; at: string; url: string }[];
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
  // It is being removed, or its removal stopped part way.
  removing?: boolean;
  last?: RunView;
}

// A file bucket of something removed, deleted once its files have expired, by a date.
export interface EmptyingRow {
  bucket: string;
  since: string;
  by: string;
  app?: string;
  worker?: string;
}
