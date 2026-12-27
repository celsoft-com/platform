// File buckets the instance deletes once they are empty. R2 deletes only an empty bucket, so one still
// holding files has them set to expire, is kept here, and the scheduled check deletes it once they are gone.

import { CloudflareFailure, type Cloudflare } from "./cloudflare.ts";

export interface Emptying {
  bucket: string;
  since: string;
  // What it was emptied for: a Worker retired, or an app removed with its files.
  worker?: string;
  app?: string;
}

export interface EmptyingStore {
  emptying(): Promise<Emptying[]>;
  setEmptying(bucket: string, entry: Emptying | undefined): Promise<void>;
  own(resource: string, owned: boolean): Promise<void>;
}

// R2 deletes a file a day after it expires, at the latest.
const EXPIRE_DAYS = 1;
export const emptyBy = (entry: Emptying) => new Date(Date.parse(entry.since) + (EXPIRE_DAYS + 1) * 86_400_000).toISOString().slice(0, 10);

export const expiring = (entry: Emptying) => `The file bucket ${entry.bucket} still holds files; they now expire within a day, and the instance deletes the empty bucket itself by ${emptyBy(entry)}. Apps lists it until then.`;

// Deletes the bucket, true, or when it still holds files sets them to expire and keeps it to delete once empty.
export async function deleteOrEmpty(cf: Cloudflare, account: string, store: EmptyingStore, entry: Emptying): Promise<boolean> {
  try {
    await cf.deleteBucket(account, entry.bucket);
    return true;
  } catch (error) {
    if (!(error instanceof CloudflareFailure)) throw error;
    await cf.expireBucket(account, entry.bucket, EXPIRE_DAYS);
    await store.setEmptying(entry.bucket, entry);
    return false;
  }
}

export type Finished = "deleted" | "gone" | "waiting";

export async function finish(cf: Cloudflare, account: string, store: EmptyingStore, entry: Emptying): Promise<Finished> {
  if (!(await cf.bucketExists(account, entry.bucket))) {
    await forget(store, entry.bucket);
    return "gone";
  }
  try {
    await cf.deleteBucket(account, entry.bucket);
  } catch (error) {
    if (error instanceof CloudflareFailure) return "waiting";
    throw error;
  }
  await forget(store, entry.bucket);
  return "deleted";
}

// Its name is anyone's again: a bucket made by it later is not the instance's.
async function forget(store: EmptyingStore, bucket: string): Promise<void> {
  await store.own(`bucket:${bucket}`, false);
  await store.setEmptying(bucket, undefined);
}

// The scheduled check: deletes each bucket that is empty now, answering what became of each.
export async function finishAll(cf: Cloudflare, account: string, store: EmptyingStore): Promise<string[]> {
  const lines: string[] = [];
  for (const entry of await store.emptying()) {
    const became = { deleted: "is empty now and was deleted", gone: "is gone already", waiting: `still holds files, which expire by ${emptyBy(entry)}` }[await finish(cf, account, store, entry)];
    lines.push(`The file bucket ${entry.bucket} ${became}.`);
  }
  return lines;
}

// A deploy that uses the bucket again keeps it, and its files, after all.
export async function keep(store: EmptyingStore, bucket: string): Promise<boolean> {
  if (!(await store.emptying()).some((e) => e.bucket === bucket)) return false;
  await store.setEmptying(bucket, undefined);
  return true;
}
