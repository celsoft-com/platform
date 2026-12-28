<!-- Every run, in one list; and one of them, opened by its line, with its steps and its parts as they happen. -->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Button } from './lib/service-dark';
  import RunLines from './RunLines.svelte';
  import RunSteps from './RunSteps.svelte';
  import { heard } from './clock.svelte';
  import { get, LOOKS_MISSED, type AnyRun, type UpdateView } from './api';
  import { active, runTitle } from './runs';

  // id: the run opened; without it, the list. updatesInstance: whether who looks may update the instance, and so stop that.
  let { id, updatesInstance, go }: { id?: string | undefined; updatesInstance: boolean; go: (path: string) => void } = $props();

  let runs = $state<AnyRun[]>();
  let run = $state<AnyRun>();
  let updates = $state<UpdateView[]>([]);
  let failed = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;
  // Looks gone unanswered in a row, as while the instance restarts onto a new version; the runs go on.
  let missed = $state(0);

  async function load() {
    const answer = await get<{ runs?: AnyRun[]; run?: AnyRun; updates?: UpdateView[]; now: string }>(`/admin/api/runs${id ? `/${id}` : ''}`);
    if (gone) return;
    if ('error' in answer) {
      if (!answer.passing || ++missed >= LOOKS_MISSED) return void (failed = answer.error);
    } else {
      missed = 0;
      heard(answer.now);
      ({ runs, run, updates = [] } = answer);
    }
    const going = run ? active(run) : runs?.some(active);
    // The list looks now and then for what others start; a run that ended says nothing new.
    if (!id || going || missed) timer = setTimeout(load, going || missed ? 3_000 : 15_000);
  }
  load();
  onDestroy(() => ((gone = true), clearTimeout(timer)));

  const open = (url: string) => void window.open(url, '_blank', 'noopener');
</script>

{#if failed}
  <section class="sd-panel"><p class="sd-field-error pad">{failed}</p></section>
{:else if id && run}
  {@const shown = run}
  <section class="sd-panel">
    <div class="sd-panel-head head">
      <h2 class="sd-panel-title">{runTitle(shown)}</h2>
      <Button size="sm" variant="quiet" onclick={() => go('/admin/runs')}>All runs</Button>
    </div>
    <div class="sd-stack">
      <RunSteps run={shown} mayStop={shown.kind !== 'update' || !shown.instance || updatesInstance}>
        {#snippet actions()}
          {#if shown.kind === 'update'}
            {#if shown.link}<Button size="sm" variant="quiet" icon="link" onclick={() => open(shown.link!.url)}>{shown.link.label}</Button>{/if}
            {#if shown.builds}<Button size="sm" variant="quiet" icon="link" onclick={() => open(shown.builds!)}>Builds on Cloudflare</Button>{/if}
          {:else if 'app' in shown}
            {#if shown.url && shown.state === 'done'}<Button size="sm" variant="quiet" icon="link" onclick={() => open(shown.url!)}>Open</Button>{/if}
            <Button size="sm" variant="quiet" icon="box" onclick={() => go(`/admin/apps/${shown.app}`)}>App page</Button>
          {/if}
        {/snippet}
      </RunSteps>
      {#if missed && active(shown)}<p class="body-sm dim">The instance did not answer just now; asking again.</p>{/if}
    </div>
    {#each updates as u (u.id)}
      <div class="sd-stack part"><RunSteps run={u} name={u.source} /></div>
    {/each}
    {#if shown.kind === 'update'}
      {#each shown.deploys ?? [] as d (`${d.app}/${d.pr ?? ''}`)}
        {@const name = d.pr === undefined ? d.app : `${d.app}, preview ${d.pr}`}
        <div class="sd-stack part">
          {#if d.run}<RunSteps run={d.run} {name} />{:else}<p class="body-sm dim"><span class="mono-sm">{name}</span> {active(shown) ? 'Not started yet.' : 'Its run is on its page.'}</p>{/if}
        </div>
      {/each}
    {/if}
  </section>
{:else if runs}
  <section class="sd-panel">
    <div class="sd-panel-head">
      <div>
        <h2 class="sd-panel-title">Runs</h2>
        <p class="sd-panel-sub">A run waits only for one that changes the same app, or this instance, whose own update waits for all that is running. Open one to watch it.</p>
      </div>
    </div>
    {#if !runs.length}<p class="sd-list-empty">No runs yet.</p>{/if}
    <RunLines {runs} />
  </section>
{/if}

<style>
  .head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); }
  .part { border-top: 1px solid var(--line-100); }
  .pad { padding: var(--space-4); margin: 0; }
  .dim { margin: 0; color: var(--ink-300); }
</style>
