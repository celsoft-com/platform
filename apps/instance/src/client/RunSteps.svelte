<!-- A run: how it stands, whose it is, each step as it happens, and what stopped it; the same wherever a run shows. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Badge, Icon } from './lib/service-dark';
  import Report from './Report.svelte';
  import type { RunView, UpdateView } from './api';
  import { runTone, runWord, when } from './runs';

  // name: what the run is of, where that is not plain from the page; actions: buttons beside it.
  let { run, name, actions }: { run: RunView | UpdateView; name?: string; actions?: Snippet } = $props();
</script>

<div class="run">
  <div class="row">
    {#if name}<span class="mono-sm">{name}</span>{/if}
    <Badge tone={runTone(run.state)} dot>{runWord(run)}</Badge>
    <span class="mono-sm">{run.ref}{run.commit ? ` (${run.commit.slice(0, 7)})` : ''}</span>
    <span class="body-sm dim">by {run.by}, {when(run.finishedAt ?? run.startedAt ?? run.queuedAt)}</span>
    {@render actions?.()}
  </div>
  <Report done={run.done} doing={run.doing} error={run.error} stopped={run.stopped} />
  {#each run.warnings as w}<p class="body-sm warn"><Icon name="circle-help" /><span>{w}</span></p>{/each}
  {#if run.log?.length}<pre class="mono-sm log">{run.log.join('\n')}</pre>{/if}
</div>

<style>
  .run { display: flex; flex-direction: column; gap: var(--space-3); min-width: 0; }
  .row { display: flex; align-items: center; gap: var(--space-2) var(--space-3); flex-wrap: wrap; }
  .dim { color: var(--ink-300); }
  .warn { display: flex; gap: var(--space-2); margin: 0; color: var(--warning); }
  .log { margin: 0; padding: var(--space-3); background: var(--bg-000); border-radius: var(--radius-2, 6px); max-height: 320px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink-200); }
</style>
