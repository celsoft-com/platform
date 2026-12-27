<!-- Every app the viewer may see, with how its latest run went. -->
<script lang="ts">
  import { Badge, Button } from './lib/service-dark';
  import { onDestroy } from 'svelte';
  import { get, LOOKS_MISSED, type AppRow, type EmptyingRow } from './api';
  import { active, runTone, runWord, when } from './runs';

  let { go }: { go: (path: string) => void } = $props();

  let apps = $state<AppRow[]>();
  let canAdd = $state(false);
  let failed = $state('');

  // Buckets of what was removed, which Cloudflare still has to empty.
  let emptying = $state<EmptyingRow[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let missed = 0;
  let gone = false;

  async function load() {
    const answer = await get<{ apps: AppRow[]; emptying?: EmptyingRow[]; canAdd: boolean }>('/admin/api/apps');
    if (gone) return;
    if ('error' in answer) {
      if (apps && answer.passing && ++missed < LOOKS_MISSED) return void (timer = setTimeout(load, 3000));
      return (failed = answer.error);
    }
    missed = 0;
    apps = answer.apps;
    emptying = answer.emptying ?? [];
    canAdd = answer.canAdd;
    // While a run goes on, how it stands, and an app removed, show as it happens.
    if (apps.some((a) => active(a.last))) timer = setTimeout(load, 3000);
  }
  load();
  onDestroy(() => ((gone = true), clearTimeout(timer)));

  function open(event: MouseEvent, name: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return;
    event.preventDefault();
    go(`/admin/apps/${name}`);
  }
</script>

<section class="sd-panel">
  <div class="sd-panel-head head">
    <h2 class="sd-panel-title">Apps</h2>
    {#if canAdd}<Button variant="primary" size="sm" icon="plus" onclick={() => go('/admin/apps/new')}>Add app</Button>{/if}
  </div>
  {#if failed}
    <p class="sd-field-error pad">{failed}</p>
  {:else if apps && !apps.length}
    <p class="sd-list-empty">{canAdd ? 'No apps yet. Add one from its GitHub repo.' : 'No apps name you as an admin yet.'}</p>
  {:else}
    <div class="rows">
      {#each apps ?? [] as app (app.name)}
        <div class="sd-setting">
          <div class="sd-setting-text">
            <a class="sd-setting-label" href="/admin/apps/{app.name}" onclick={(e) => open(e, app.name)}>{app.name}</a>
            <span class="sd-setting-desc mono-sm">{app.address} · {app.repo}{app.dir ? `/${app.dir}` : ''}</span>
          </div>
          <div class="sd-setting-control">
            <div class="row">
              {#if app.available}<Badge tone="info">Update available</Badge>{/if}
              {#if app.last}<Badge tone={runTone(app.last.state)} dot>{runWord(app.last)}</Badge>{:else}<Badge>Not deployed</Badge>{/if}
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</section>

{#if emptying.length}
  <section class="sd-panel">
    <div class="sd-panel-head">
      <div>
        <h2 class="sd-panel-title">Buckets being emptied</h2>
        <p class="sd-panel-sub">Each is deleted once its files have expired.</p>
      </div>
    </div>
    <div class="rows">
      {#each emptying as e (e.bucket)}
        <div class="sd-setting">
          <div class="sd-setting-text">
            <span class="sd-setting-label mono-sm">{e.bucket}</span>
            <span class="sd-setting-desc">{e.app ? `Of the app ${e.app}, removed` : `Of the Worker ${e.worker}, retired`} {when(e.since)}</span>
          </div>
          <div class="sd-setting-control"><div class="row"><Badge tone="info">Gone by {e.by}</Badge></div></div>
        </div>
      {/each}
    </div>
  </section>
{/if}

<style>
  .head { display: flex; align-items: center; justify-content: space-between; }
  .rows { padding: 0 var(--space-4); }
  .row { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-3); }
  .pad { padding: var(--space-4); margin: 0; }
  /* Under its text once the row stacks, as the kit's rows do. */
  @container sd-settings-main (max-width: 600px) {
    .row { justify-content: flex-start; }
  }
</style>
