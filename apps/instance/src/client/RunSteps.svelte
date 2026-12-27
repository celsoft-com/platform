<!-- A run: how it stands, whose it is, each step as it happens, and what stopped it,
     with Stop while it can be; the same wherever a run shows. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Badge, Button, Icon } from './lib/service-dark';
  import Report from './Report.svelte';
  import StartedBy from './StartedBy.svelte';
  import { post, type AnyRun } from './api';
  import { active, runTone, runWord, stopRoute, when } from './runs';

  // name: what the run is of, where that is not plain from the page; actions: buttons beside it.
  // mayStop: whether who looks may stop it.
  let { run, name, actions, mayStop = true }: { run: AnyRun; name?: string; actions?: Snippet; mayStop?: boolean } = $props();

  const route = $derived(mayStop ? stopRoute(run) : undefined);

  // The run Stop was clicked on, until the page reads that it stops; and why it could not be.
  let stopping = $state('');
  let refused = $state<{ run: string; error: string }>();
  async function stop(route: string) {
    const id = (stopping = run.id);
    const { error } = await post(`/admin/api/${route}`, { run: id });
    if (error) stopping = '';
    refused = error ? { run: id, error } : undefined;
  }
</script>

<div class="run">
  <div class="row">
    {#if name}<span class="mono-sm">{name}</span>{/if}
    <Badge tone={runTone(run.state)} dot>{runWord(run)}</Badge>
    {#if run.ref}<span class="mono-sm">{run.ref}{run.commit ? ` (${run.commit.slice(0, 7)})` : ''}</span>{/if}
    <span class="body-sm dim">started by <StartedBy {run} />, {when(run.finishedAt ?? run.startedAt ?? run.queuedAt)}</span>
    {#if route && stopping !== run.id}<Button size="sm" variant="danger" icon="x" onclick={() => stop(route)}>Stop</Button>{/if}
    {@render actions?.()}
  </div>
  <Report done={run.done} doing={run.doing} error={run.error} stopped={run.stopped} />
  {#if run.state === 'stopped'}
    <p class="body-sm dim">Stopped by {run.stoppedBy}{run.stopped ? `, at: ${run.stopped}` : ' before it started'}.{run.kind === 'update' ? '' : ' What is live stays as it was.'}</p>
  {:else if active(run) && (run.stopping || stopping === run.id)}
    <p class="body-sm dim">Stopping{run.stopping ? `, asked by ${run.stopping.by}` : ''}. It ends as soon as the step under way does.</p>
  {:else if active(run) && run.changing}
    <p class="body-sm dim">It is changing the app now, so it goes on to its end and can no longer be stopped.</p>
  {/if}
  {#if refused?.run === run.id && active(run)}<Report error={refused.error} />{/if}
  {#each run.warnings as w}<p class="body-sm warn"><Icon name="circle-help" /><span>{w}</span></p>{/each}
  {#if run.log?.length}<pre class="mono-sm log">{run.log.join('\n')}</pre>{/if}
</div>

<style>
  .run { display: flex; flex-direction: column; gap: var(--space-3); min-width: 0; }
  .row { display: flex; align-items: center; gap: var(--space-2) var(--space-3); flex-wrap: wrap; }
  p { margin: 0; }
  .dim { color: var(--ink-300); }
  .warn { display: flex; gap: var(--space-2); margin: 0; color: var(--warning); }
  .log { margin: 0; padding: var(--space-3); background: var(--bg-000); border-radius: var(--radius-2, 6px); max-height: 320px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink-200); }
</style>
