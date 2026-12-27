// How long a step has been under way: measured from when the instance says it started, by the
// instance's own clock, which this computer's may differ from.

let now = $state(Date.now());
let ahead = 0;
setInterval(() => (now = Date.now()), 1000);

// Called with the time each answer about runs carries.
export function heard(instanceNow?: string) {
  if (instanceNow) ahead = Date.parse(instanceNow) - Date.now();
}

// The time by the instance's clock, for what a page itself is doing.
export const instanceTime = () => new Date(Date.now() + ahead).toISOString();

export function elapsed(since: string): string {
  const seconds = Math.max(0, Math.floor((now + ahead - Date.parse(since)) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
