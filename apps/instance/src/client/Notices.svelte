<!-- What is wrong now, at the top of every page until it is dealt with: each thing's reason, its button,
     and, once that is clicked, the run putting it right as it goes. -->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Badge, Button } from './lib/service-dark';
  import Report from './Report.svelte';
  import RunSteps from './RunSteps.svelte';
  import { heard } from './clock.svelte';
  import { active } from './runs';
  import { get, post, type Notice } from './api';

  // at: the page shown, since each page opened looks again.
  let { notices, at }: { notices: Notice[]; at: string } = $props();

  // svelte-ignore state_referenced_locally
  let shown = $state(notices);
  // What a click could not even start, by its notice.
  let refused = $state<Record<string, string>>({});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;

  async function look() {
    clearTimeout(timer);
    const answer = await get<{ notices: Notice[]; now: string }>('/admin/api/notices');
    if (gone) return;
    // One look gone unanswered, as while the instance restarts, leaves what is shown until the next.
    if (!('error' in answer)) {
      heard(answer.now);
      shown = answer.notices;
    }
    clearTimeout(timer);
    timer = setTimeout(look, shown.some((n) => active(n.run)) ? 3_000 : 30_000);
  }
  $effect(() => {
    void at;
    look();
  });
  onDestroy(() => ((gone = true), clearTimeout(timer)));

  async function press({ id, button }: Notice) {
    const answer = await post(`/admin/api/${button!.route}`, button!.body);
    refused = answer.error ? { [id]: answer.error } : {};
    await look();
  }

  const tone = (n: Notice) => (active(n.run) ? 'accent' : n.button || n.run?.state !== 'done' ? 'danger' : 'success');
  const word = (n: Notice) => ({ accent: 'Being put right', danger: 'Needs attention', success: 'Put right' })[tone(n)];
</script>

<!-- Back from GitHub, what was done there shows at once. -->
<svelte:document onvisibilitychange={() => document.visibilityState === 'visible' && void look()} />

{#if shown.length}
  <section class="sd-panel notices" aria-label="What needs attention">
    {#each shown as n (n.id)}
      <div class="notice">
        <div class="sd-setting setting">
          <div class="sd-setting-text">
            <span class="sd-setting-label">{n.title}</span>
            {#each n.problems as problem}<p class="sd-setting-desc">{problem}</p>{/each}
          </div>
          <div class="sd-setting-control">
            <div class="row">
              <Badge tone={tone(n)} dot>{word(n)}</Badge>
              {#if n.link}<Button size="sm" icon="link" onclick={() => void window.open(n.link!.url, '_blank', 'noopener')}>{n.link.label}</Button>{/if}
              {#if n.button}<Button size="sm" variant="primary" icon="rotate-ccw" onclick={() => press(n)}>{n.button.label}</Button>{/if}
            </div>
          </div>
        </div>
        {#if refused[n.id]}<Report error={refused[n.id]} />{/if}
        {#if n.run}<RunSteps run={n.run} />{/if}
      </div>
    {/each}
  </section>
{/if}

<style>
  .notices { padding: 0 var(--space-4); }
  .notice { padding-bottom: var(--space-4); border-bottom: 1px solid var(--line-100); }
  .notice:last-child { border-bottom: 0; }
  .notice > .setting { border-bottom: 0; }
  .row { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-3); }
  /* Under its text once the row stacks, as the kit's rows do. */
  @container sd-settings-main (max-width: 600px) {
    .row { justify-content: flex-start; }
  }
</style>
