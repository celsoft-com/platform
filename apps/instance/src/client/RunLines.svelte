<!-- Runs, each a line that opens it: what it is, what started it, and what it does now or waits for. -->
<script lang="ts">
  import { Badge } from './lib/service-dark';
  import StartedBy from './StartedBy.svelte';
  import type { AnyRun } from './api';
  import { elapsed } from './clock.svelte';
  import { active, runPath, runTitle, runTone, STATE_WORD, took, when } from './runs';

  let { runs }: { runs: AnyRun[] } = $props();
</script>

<div class="rows">
  {#each runs as r (r.id)}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <a class="sd-setting-label" href={runPath(r.id)}>{runTitle(r)}</a>
        <span class="sd-setting-desc">
          {#if active(r)}{r.doing ? `${r.doing.what}, ${elapsed(r.doing.since)}.` : 'Waiting its turn.'}
          {:else}{when(r.finishedAt)}{took(r) ? `, took ${took(r)}` : ''}.{r.state === 'failed' && r.error ? ` ${r.error}` : ''}{/if}
          Started by <StartedBy run={r} />.
        </span>
      </div>
      <div class="sd-setting-control"><div class="row"><Badge tone={runTone(r.state)} dot>{STATE_WORD[r.state]}</Badge></div></div>
    </div>
  {/each}
</div>

<style>
  .row { display: flex; justify-content: flex-end; }
  .rows { padding: 0 var(--space-4); }
  /* Under its text once the row stacks, as the kit's rows do. */
  @container sd-settings-main (max-width: 600px) {
    .row { justify-content: flex-start; }
  }
</style>
