<!-- Adding an app: pick the Source it deploys, see what it needs, give it a name, an address and its admins. -->
<script lang="ts">
  import { Button, Field, Icon } from './lib/service-dark';
  import Report from './Report.svelte';
  import { get, post, type SourceRow, type StepResult } from './api';

  let { go }: { go: (path: string) => void } = $props();

  interface Inspected {
    repo: { owner: string; name: string; private: boolean; defaultBranch: string };
    needs: string[];
    // Whether the app has sign-in, and so a first owner.
    auth: boolean;
    warnings: string[];
    zones: string[];
    name: string;
    // For an app that sends email: the default sender's domain, and the domains Resend already holds it may send from.
    email?: { sender?: string; domains: string[] };
  }

  // The Sources an app can deploy: every one but the instance's own, once cloned.
  let sources = $state<SourceRow[]>();
  let canAdopt = $state(false);
  get<{ sources: SourceRow[]; canAdopt: boolean }>('/admin/api/sources').then((answer) => {
    if ('error' in answer) return (readError = answer.error);
    sources = answer.sources.filter((s) => !s.instance && !s.cloning);
    canAdopt = answer.canAdopt;
    source = sources[0]?.name ?? '';
  });

  let source = $state('');
  let dir = $state('');
  let found = $state<Inspected>();
  let readError = $state('');
  let name = $state('');
  let address = $state('');
  let admins = $state('');
  let owner = $state('');
  let sendFrom = $state('default');
  let install = $state('');
  let build = $state('');
  let test = $state('');
  let report = $state<StepResult>({ done: [] });

  async function read() {
    readError = '';
    const answer = await post<Inspected & StepResult>('/admin/api/apps/inspect', { source, dir });
    if (answer.error) {
      found = undefined;
      return (readError = answer.error);
    }
    const first = !found;
    found = answer;
    if (first || !name) name = answer.name;
  }

  async function add() {
    const commands = Object.fromEntries(Object.entries({ install, build, test }).filter(([, v]) => v.trim()));
    const answer = await post<StepResult & { name?: string }>('/admin/api/apps/add', { source, dir, name, address, admins, ...(found?.auth && { owner }), sendFrom, build: commands });
    report = answer;
    if (answer.error) return answer.error;
    go(`/admin/apps/${name}`);
  }
</script>

<section class="sd-panel">
  <div class="sd-panel-head"><h2 class="sd-panel-title">Add an app</h2></div>
  <div class="sd-stack">
    {#if sources && !sources.length}
      <p class="body intro">An app deploys from a Source, a repo the instance's GitHub App manages, and none is adopted yet. {canAdopt ? 'Adopt one on Sources first.' : 'The super admin adopts one on Sources first.'}</p>
      {#if canAdopt}<div><Button variant="primary" icon="git-fork" onclick={() => go('/admin/sources')}>Open Sources</Button></div>{/if}
    {:else if sources}
      <p class="body intro">An app deploys from a Source with a platform.jsonc. The instance reads it, then builds and deploys it, and makes everything it needs.</p>
      <div class="sd-field">
        <label class="sd-field-label" for="add-source">Source</label>
        <div class="sd-select-wrap">
          <select id="add-source" class="sd-input sd-select sd-input-mono" bind:value={source} onchange={() => (found = undefined)}>
            {#each sources as s (s.name)}<option value={s.name}>{s.repo}{s.upstream ? `, from ${s.upstream.repo} ${s.upstream.ref}` : ''}</option>{/each}
          </select>
          <Icon name="chevron-down" />
        </div>
      </div>
      <Field label="Folder" bind:value={dir} mono autocomplete="off" hint="Only if the app is not at the repo's root." />
      <div><Button variant="secondary" onclick={() => read()}>{found ? 'Read again' : 'Read Source'}</Button></div>
      {#if readError}<p class="sd-field-error">{readError}</p>{/if}
    {/if}
  </div>
</section>

{#if found}
  <section class="sd-panel">
    <div class="sd-panel-head">
      <h2 class="sd-panel-title">{found.repo.owner}/{found.repo.name}</h2>
      <p class="sd-panel-sub">{found.repo.private ? 'Private' : 'Public'}, default branch {found.repo.defaultBranch}</p>
    </div>
    <div class="sd-stack">
      <div>
        <p class="label">What it needs</p>
        <ul class="body-sm list">{#each found.needs as need}<li><span class="ok"><Icon name="check" /></span>{need}</li>{/each}</ul>
      </div>
      {#each found.warnings as warning}<p class="body-sm warn">{warning}</p>{/each}
    </div>
  </section>

  <section class="sd-panel">
    <div class="sd-panel-head"><h2 class="sd-panel-title">The app</h2></div>
    <div class="sd-stack">
      <Field label="Name" bind:value={name} mono autocomplete="off" hint="Names its Worker, database and files; it cannot change later." />
      <Field label="Address" bind:value={address} mono autocomplete="off" placeholder={`${name || 'app'}.${found.zones[0] ?? 'example.com'}`} hint={found.zones.length ? `A domain or subdomain of ${found.zones.join(', ')}.` : 'The account has no domains yet; add one to Cloudflare first.'} />
      <Field label="App admins" bind:value={admins} autocomplete="off" placeholder="sam@example.com, kim@example.com" hint="They sign in here with an emailed code, and manage only this app." />
      {#if found.auth}
        <Field label="First owner" bind:value={owner} autocomplete="off" placeholder="Yours, when left empty" hint="The only address that may make the app's first account, which becomes its owner once the address is confirmed." />
      {/if}
      {#if found.email}
        <div class="sd-field">
          <label class="sd-field-label" for="add-send-from">Email from</label>
          <div class="sd-select-wrap">
            <select id="add-send-from" class="sd-input sd-select sd-input-mono" bind:value={sendFrom}>
              <option value="default">The default sender's domain{found.email.sender ? `, ${found.email.sender}` : ', or its own address while there is none'}</option>
              <option value="own">Its own address</option>
              {#each found.email.domains as d (d)}<option value={d}>{d}, already in Resend</option>{/each}
            </select>
            <Icon name="chevron-down" />
          </div>
          <div class="sd-field-hint">Its own address needs room for another domain in Resend's plan; a domain already in Resend, such as the address the app will move to, needs none.</div>
        </div>
      {/if}
    </div>
  </section>

  <section class="sd-panel">
    <div class="sd-panel-head">
      <h2 class="sd-panel-title">Build</h2>
      <p class="sd-panel-sub">Left empty, each is found from the repo: install by its lockfile, then its build and test scripts.</p>
    </div>
    <div class="sd-stack">
      <Field label="Install" bind:value={install} mono autocomplete="off" placeholder="npm ci" />
      <Field label="Build" bind:value={build} mono autocomplete="off" placeholder="npm run build" />
      <Field label="Test" bind:value={test} mono autocomplete="off" placeholder="npm run test" />
      <Report done={report.done} error={report.error} />
      <div class="row">
        <Button variant="primary" icon="rocket" onclick={() => add()}>Add and deploy</Button>
        <Button variant="quiet" onclick={() => go('/admin')}>Cancel</Button>
      </div>
    </div>
  </section>
{/if}

<style>
  .intro { margin: 0; color: var(--ink-200); }
  .warn { margin: 0; color: var(--warning); }
  .list { list-style: none; margin: var(--space-2) 0 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-1); }
  .list li { display: flex; gap: var(--space-2); }
  .ok { color: var(--success); }
  .row { display: flex; gap: var(--space-3); flex-wrap: wrap; }
</style>
