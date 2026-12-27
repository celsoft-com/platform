<!-- Claiming the instance: reserve it with a token and an email, then sign in as that email. Also /reset. -->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Button, Field } from './lib/service-dark';
  import { heard } from './clock.svelte';
  import Report from './Report.svelte';
  import RunSteps from './RunSteps.svelte';
  import { active } from './runs';
  import { get, LOOKS_MISSED, post, type Build, type InstanceRunView, type StepResult } from './api';

  interface State {
    // Only until the instance is claimed.
    build?: Build;
    stage: 'unclaimed' | 'reserved' | 'claimed';
    tokenUrl: string;
    permissions: string[];
  }

  let { resetting, onbuild }: { resetting: boolean; onbuild: (build: Build) => void } = $props();

  let state = $state<State>();
  let failed = $state('');
  let token = $state('');
  let email = $state('');
  let done = $state<string[]>([]);
  let error = $state('');
  let replacing = $state(false);

  async function load() {
    const answer = await get<State>('/api/state');
    if ('error' in answer) return (failed = answer.error);
    state = answer;
    if (answer.build) onbuild(answer.build);
    if (state.stage !== 'claimed' && resetting && !active(run)) location.href = '/';
  }

  // Reserving goes on without the page, and shows only here, in the browser that started it: anyone can
  // open these pages, and its steps name the account's domains.
  const KEPT = 'platform-reserving';
  let run = $state<InstanceRunView>();
  const reserved = $derived(run?.state === 'done' ? run.by : '');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let missed = 0;
  async function follow() {
    const id = sessionStorage.getItem(KEPT);
    if (!id) return;
    const answer = await get<{ run: InstanceRunView; now: string }>(`/api/reserving/${id}`);
    if ('error' in answer) {
      if (!answer.passing) sessionStorage.removeItem(KEPT);
      else if (++missed < LOOKS_MISSED) timer = setTimeout(follow, 2000);
      else error = answer.error;
      return;
    }
    missed = 0;
    heard(answer.now);
    const ended = active(run) && !active(answer.run);
    run = answer.run;
    if (active(run)) timer = setTimeout(follow, 2000);
    else if (ended) {
      if (run.state === 'done') replacing = false;
      await load();
    }
  }
  follow().then(load);
  onDestroy(() => clearTimeout(timer));

  async function reserve() {
    const result = await post<StepResult & { run?: string }>(resetting ? '/api/reset' : '/api/reserve', { token, email });
    done = result.done ?? [];
    error = result.error ?? '';
    if (error) return error;
    token = '';
    done = [];
    run = undefined;
    sessionStorage.setItem(KEPT, result.run!);
    clearTimeout(timer);
    await follow();
  }
</script>

<main class="page">
  <section class="sd-panel card">
    {#if failed}
      <p class="sd-field-error">{failed}</p>
    {:else if run && active(run)}
      <h1 class="display">{resetting ? 'Resetting the super admin' : 'Reserving this instance'}</h1>
      <p class="body intro">For <strong>{run.by}</strong>. It goes on if you leave, and ends with the instance restarting with its token.</p>
      <RunSteps {run} />
      {#if error}<Report {error} />{/if}
    {:else if state}
      {#if state.stage === 'claimed' && !resetting}
        <h1 class="display">Platform</h1>
        <p class="body intro">This instance is set up. Sign in with the code Cloudflare emails you.</p>
        <Button variant="primary" block onclick={() => (location.href = '/admin')}>Sign in</Button>
        <Button variant="quiet" block onclick={() => (location.href = '/reset')}>Lost access to your sign-in email?</Button>
      {:else if state.stage === 'reserved' && !replacing}
        <h1 class="display">One step left: sign in</h1>
        <p class="body intro">Sign in as {#if reserved}<strong>{reserved}</strong>, {/if}the email you entered. Cloudflare emails a code to that address; enter it on Cloudflare's sign-in page and you become the super admin.</p>
        {#if run}<RunSteps {run} />{/if}
        <Button variant="primary" block onclick={() => (location.href = '/admin')}>{reserved ? `Sign in as ${reserved}` : 'Sign in'}</Button>
        <Button variant="quiet" block onclick={() => (replacing = true)}>Wrong email, or no code arriving?</Button>
      {:else}
        <h1 class="display">{resetting ? 'Reset the super admin' : state.stage === 'reserved' ? 'Replace the reservation' : 'Set up this instance'}</h1>
        <p class="body intro">
          {resetting
            ? 'For a super admin who lost their email: a token for this Cloudflare account and a new email reserve the instance again for that email.'
            : 'Paste a setup token for this Cloudflare account and your email. You become the super admin once you sign in with the code Cloudflare emails you, and then replace this token with one that can do less.'}
        </p>
        <div class="body-sm permissions">
          <p class="label">The setup token needs, the zone ones only on the zones apps will use</p>
          <ul>{#each state.permissions as p}<li>{p}</li>{/each}</ul>
        </div>
        <Button variant="secondary" icon="key-round" onclick={() => void window.open(state!.tokenUrl, '_blank', 'noopener')}>Create token</Button>
        <Field label="Token" bind:value={token} mono autocomplete="off" hint="The token named platform-setup, not the build token Cloudflare made for this Worker. If Cloudflare's page says it could not add a permission, add it there by hand." />
        <Field label="Your email" type="email" bind:value={email} autocomplete="email" />
        {#if run?.state === 'failed' && !error}<RunSteps {run} />{/if}
        <Report {done} {error} />
        <Button variant="primary" block onclick={() => reserve()}>{resetting ? 'Reset' : 'Reserve'}</Button>
        {#if replacing}<Button variant="quiet" block onclick={() => (replacing = false)}>Back</Button>{/if}
        {#if resetting}<Button variant="quiet" block onclick={() => (location.href = '/')}>Back</Button>{/if}
      {/if}
    {/if}
  </section>
</main>

<style>
  .page { min-height: 100vh; display: grid; place-items: center; padding: var(--space-6) var(--space-4) var(--space-8); box-sizing: border-box; }
  .card { box-sizing: border-box; width: 100%; max-width: 490px; overflow-wrap: anywhere; padding: var(--space-6); display: flex; flex-direction: column; gap: var(--space-4); box-shadow: var(--shadow-pop); }
  h1, .intro { margin: 0; }
  .intro { color: var(--ink-200); }
  .permissions p { margin: 0 0 var(--space-1); color: var(--ink-300); }
  .permissions ul { margin: 0; padding-left: var(--space-4); color: var(--ink-200); }
  @media (max-width: 600px) {
    .page { padding: var(--space-4) var(--space-2) var(--space-8); }
    .card { padding: var(--space-4); }
  }
</style>
