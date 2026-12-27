<!-- What a step did: each thing it confirmed, what is under way and for how long, then the sentence that stopped it, if one did. -->
<script lang="ts">
  import { Icon } from './lib/service-dark';
  import { elapsed } from './clock.svelte';

  // stopped: the step the error stopped, for a run.
  let { done = [], doing, error = '', stopped = '' }: { done?: string[]; doing?: { what: string; since: string }; error?: string; stopped?: string } = $props();
</script>

{#if done.length || doing || error}
  <ul class="report body-sm" aria-live="polite">
    {#each done as line}<li><span class="ok"><Icon name="check" /></span><span class="line">{line}</span></li>{/each}
    {#if doing}<li class="doing"><span class="sd-spinner" aria-hidden="true"></span><span class="line">{doing.what} <span class="time" aria-hidden="true">{elapsed(doing.since)}</span></span></li>{/if}
    {#if error}<li class="sd-field-error" role="alert"><Icon name="x" /><span class="line">{stopped ? `${stopped}: ` : ''}{error}</span></li>{/if}
  </ul>
{/if}

<style>
  .report { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
  .report li { display: flex; gap: var(--space-2); align-items: flex-start; }
  .line { min-width: 0; overflow-wrap: anywhere; }
  .ok { color: var(--success); }
  .doing .sd-spinner { margin: 2px 1px 0; color: var(--accent); }
  .time { color: var(--ink-300); font-variant-numeric: tabular-nums; }
</style>
