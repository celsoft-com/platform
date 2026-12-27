// Looking for newer versions: each upstream's newest, the instance's own included, shown as waiting on
// its Source until someone updates.

import { github, type AppContext } from "./app-routes.ts";
import { said, tracked } from "./checks.ts";
import { SetupError } from "./cloudflare.ts";
import { GitHubRepo } from "./github.ts";
import { passes, type Say } from "./runs.ts";
import { PLATFORM_SOURCE } from "./setup.ts";
import { full, newestRelease, type Version } from "./updates.ts";

// Answers what could not be looked at, each with its reason; the rest is looked at all the same.
export async function lookForUpdates(ctx: AppContext, say: Say): Promise<string[]> {
  const failed: string[] = [];
  await tracked(ctx, "updates", async () => {
    const gh = github(ctx);
    const look = async (upstream: { owner: string; name: string }, at: string | undefined, note: (available: Version | undefined, released: boolean) => Promise<unknown>) => {
      await say.doing(`Looking for a newer version of ${full(upstream)}`);
      try {
        const repo = new GitHubRepo(upstream.owner, upstream.name, gh, ctx.fetcher);
        const found = await newestRelease(repo);
        // What is here may be later than any release, as when it was cloned before there was one.
        const here = Boolean(found && at && (await repo.contains(at, found.commit)));
        await note(here ? undefined : found, found !== undefined);
        await say.done(found ? `${full(upstream)}: ${found.ref} is the newest release${here ? ", and is here" : ""}.` : `${full(upstream)} has made no release yet, so nothing is waiting.`);
      } catch (error) {
        if (passes(error)) throw error;
        failed.push(`${full(upstream)}: ${said(error)}`);
      }
    };
    let record = await ctx.store.get();
    // An instance never updated knows only when its repo was made, as a copy of the platform's newest commit then.
    if (record?.repo && !record.source) {
      try {
        const { owner, name } = record.repo;
        const commit = await new GitHubRepo(PLATFORM_SOURCE.owner, PLATFORM_SOURCE.name, gh, ctx.fetcher).newestWhenMade(new GitHubRepo(owner, name, gh, ctx.fetcher));
        if (commit) record = await ctx.store.change({ kind: "set", fields: { source: { ref: "main", commit } } });
      } catch (error) {
        if (passes(error)) throw error;
        failed.push(`${full(PLATFORM_SOURCE)}: ${said(error)}`);
      }
    }
    // Noted only where no update merged it meanwhile.
    if (record?.repo) {
      await look(PLATFORM_SOURCE, record.source?.commit, async (available) => {
        if ((await ctx.store.get())?.source?.commit === record.source?.commit) await ctx.store.change({ kind: "set", fields: { available } });
      });
    }
    for (const { name, upstream, cloning } of await ctx.apps.sources()) {
      if (!upstream || cloning) continue;
      await look(upstream, upstream.commit, async (available, released) => {
        if ((await ctx.apps.source(name))?.upstream?.commit === upstream.commit) await ctx.apps.patchSource(name, { available, unreleased: released ? undefined : true });
      });
    }
    if (failed.length) throw new SetupError(failed.join(" "));
  });
  return failed;
}
