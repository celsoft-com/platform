// Looking for newer versions: each upstream's newest, the instance's own included, shown as waiting on
// its Source until someone updates.

import { github, type AppContext } from "./app-routes.ts";
import { said, tracked } from "./checks.ts";
import { SetupError } from "./cloudflare.ts";
import { GitHubRepo } from "./github.ts";
import { passes, type Say } from "./runs.ts";
import { PLATFORM_SOURCE } from "./setup.ts";
import { full, newest } from "./updates.ts";

type Waiting = { ref: string; commit: string };

// Answers what could not be looked at, each with its reason; the rest is looked at all the same.
export async function lookForUpdates(ctx: AppContext, say: Say): Promise<string[]> {
  const failed: string[] = [];
  await tracked(ctx, "updates", async () => {
    const gh = github(ctx);
    const look = async (upstream: { owner: string; name: string }, at: string | undefined, note: (found: Waiting | undefined) => Promise<unknown>) => {
      await say.doing(`Looking for a newer version of ${full(upstream)}`);
      try {
        const found = await newest(new GitHubRepo(upstream.owner, upstream.name, gh, ctx.fetcher));
        await note(found.commit === at ? undefined : found);
        await say.done(`${full(upstream)}: ${found.ref} is the newest${found.commit === at ? ", and is here" : ""}.`);
      } catch (error) {
        if (passes(error)) throw error;
        failed.push(`${full(upstream)}: ${said(error)}`);
      }
    };
    const record = await ctx.store.get();
    // Noted only where no update merged it meanwhile.
    if (record?.repo) {
      await look(PLATFORM_SOURCE, record.source?.commit, async (available) => {
        if ((await ctx.store.get())?.source?.commit === record.source?.commit) await ctx.store.change({ kind: "set", fields: { available } });
      });
    }
    for (const { name, upstream, cloning } of await ctx.apps.sources()) {
      if (!upstream || cloning) continue;
      await look(upstream, upstream.commit, async (available) => {
        if ((await ctx.apps.source(name))?.upstream?.commit === upstream.commit) await ctx.apps.patchSource(name, { available });
      });
    }
    if (failed.length) throw new SetupError(failed.join(" "));
  });
  return failed;
}
