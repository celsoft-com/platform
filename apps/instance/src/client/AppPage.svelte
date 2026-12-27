<!-- One app: where it is, deploying it, its secrets and settings, its runs, each a line that opens it, and removing it. -->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Button, Dialog, Field, Icon, PropertyList, Switch } from './lib/service-dark';
  import Report from './Report.svelte';
  import RunLines from './RunLines.svelte';
  import RunSteps from './RunSteps.svelte';
  import { heard, instanceTime } from './clock.svelte';
  import { get, LOOKS_MISSED, post, type AppRow, type RunView, type StepResult } from './api';
  import { active, when } from './runs';

  let { name, go }: { name: string; go: (path: string) => void } = $props();

  interface Page {
    app: AppRow;
    admins: string[];
    // The address that may make its first account, for an app with sign-in.
    owner?: string;
    // Where it has accounts, so an owner to reset: prod and each preview.
    ownerTargets: RunView['target'][];
    // Its previews copy prod's data and get its secrets; else each starts empty with none.
    previewsCopyProd: boolean;
    build: { install?: string; build?: string };
    runs: RunView[];
    secrets: { name: string; set: boolean }[];
    // The domain its prod sends from, whether that is its own address by choice, the domain Resend holds it
    // chose, whether it is the default sender, and, for platform admins, the held domains it may choose.
    // `note` says it still sends with a key of its own, and what moves it to the instance's.
    email: { from?: string; note?: string; own: boolean; held?: string; sender: boolean; domains?: string[] };
    installed: boolean;
    installUrl?: string;
    canManage: boolean;
    now: string;
  }

  let page = $state<Page>();
  let failed = $state('');
  let report = $state<StepResult & { doing?: { what: string; since: string } }>({ done: [] });
  // Its removal, once done: nothing else of it is left to show.
  let removed = $state<RunView>();
  let install = $state('');
  let build = $state('');
  let address = $state('');
  let admins = $state('');
  let owner = $state('');
  // Where it sends from: "default", "own", or a domain Resend holds; sent only when changed.
  let sendFrom = $state('default');
  let sentFrom = 'default';
  let timer: ReturnType<typeof setTimeout> | undefined;
  // What a link from Claude asks the person to confirm here: ?remove, ?address=<new address>, ?retire=<old Worker>.
  const asked = new URLSearchParams(location.search);

  // Looks gone unanswered in a row, as while the instance restarts onto a new version; the runs go on.
  let missed = 0;
  async function load(first = false) {
    const answer = await get<Page | { removed: RunView }>(`/admin/api/apps/${name}`);
    if ('error' in answer) {
      if (page?.runs.some(active) && answer.passing && ++missed < LOOKS_MISSED) return void (timer = setTimeout(() => load(), 3000));
      return (failed = answer.error);
    }
    missed = 0;
    if ('removed' in answer) {
      page = undefined;
      return void (removed = answer.removed);
    }
    heard(answer.now);
    page = answer;
    if (first) {
      install = answer.build.install ?? '';
      build = answer.build.build ?? '';
      address = answer.app.address;
      admins = answer.admins.join(', ');
      owner = answer.owner ?? '';
      sentFrom = sendFrom = answer.email.held ?? (answer.email.own || answer.email.sender ? 'own' : 'default');
      const moveTo = asked.get('address')?.trim();
      if (answer.canManage && moveTo) {
        address = moveTo;
        report = { done: [`Filled in the address ${moveTo}; Save moves ${name} there once you confirm taking it over.`] };
      }
      if (answer.canManage && asked.has('remove')) removing = true;
      const worker = asked.get('retire');
      if (worker) await askRetire(worker);
      if (location.search) history.replaceState(history.state, '', location.pathname);
    }
    // While a run is queued or running, its steps appear as they happen.
    clearTimeout(timer);
    if (answer.runs.some(active)) timer = setTimeout(() => load(), 3000);
  }
  load(true);
  onDestroy(() => clearTimeout(timer));

  // Saved as soon as it flips; the switch stays put until the instance has it.
  async function copyProd(on: boolean): Promise<string | void> {
    const answer = await post(`/admin/api/apps/${name}/settings`, { previewsCopyProd: on });
    report = answer;
    if (answer.error) return answer.error;
    await load();
  }

  async function deploy() {
    report = await post(`/admin/api/apps/${name}/deploy`, {});
    if (report.error) return report.error;
    await load();
  }

  // A new address another Worker serves is saved only once the super admin confirms taking it over.
  let takeOver = $state<{ worker: string; why: string }>();

  function cancelTakeOver() {
    takeOver = undefined;
    if (page) address = page.app.address;
  }

  async function saveSettings(confirmed?: string): Promise<string | void> {
    const commands = { install: install.trim() || undefined, build: build.trim() || undefined };
    const answer = await post<StepResult & { takeOver?: string }>(`/admin/api/apps/${name}/settings`, { build: commands, ...(page?.canManage ? { admins, address: address.trim(), takeOver: confirmed, ...(sendFrom !== sentFrom ? { sendFrom } : {}), ...(owner.trim() !== (page.owner ?? '') ? { owner } : {}) } : {}) });
    if (answer.takeOver && !confirmed) return void (takeOver = { worker: answer.takeOver, why: answer.error ?? '' });
    report = answer;
    takeOver = undefined;
    if (report.error) return report.error;
    await load();
  }

  // A secret is write-only: typed into the dialog, sent once, then cleared; nothing sends it back.
  let secretName = $state<string>();
  let draft = $state('');
  async function submitSecret(): Promise<string | void> {
    const value = draft;
    draft = '';
    if (!value.trim()) return 'Paste the value.';
    const answer = await post(`/admin/api/apps/${name}/secret`, { key: secretName, value });
    if (answer.error) return answer.error;
    report = answer;
    secretName = undefined;
    await load();
  }

  // The new password is write-only too: sent once, then cleared.
  let ownerEmail = $state('');
  let ownerOn = $state(0);
  let password = $state('');
  let again = $state('');
  let ownerReport = $state<StepResult>({ done: [] });
  async function resetOwner(): Promise<string | void> {
    ownerReport = { done: [] };
    if (password !== again) {
      ownerReport = { done: [], error: 'The two passwords differ; type the same one twice.' };
      return ownerReport.error;
    }
    const on = page!.ownerTargets.find((t) => (t.kind === 'preview' ? t.pr : 0) === ownerOn);
    if (!on) {
      ownerReport = { done: [], error: 'Pick where to reset the owner.' };
      return ownerReport.error;
    }
    ownerReport = await post(`/admin/api/apps/${name}/owner`, { email: ownerEmail, password, ...(on.kind === 'preview' ? { pr: on.pr } : {}) });
    if (ownerReport.error) return ownerReport.error;
    password = again = '';
    await load();
  }

  let removing = $state(false);
  let confirm = $state('');
  let data = $state(false);
  async function submitRemove(): Promise<string | void> {
    const answer = await post(`/admin/api/apps/${name}/remove`, { confirm, data });
    if (answer.error) return answer.error;
    removing = false;
    report = answer;
    await load();
  }

  // A Worker this app took its address from: the super admin reads what retiring it deletes and keeps, then retires it.
  let retiring = $state<{ worker: string; done: string[] }>();
  async function askRetire(worker: string) {
    report = { done: [], doing: { what: `Reading what ${worker} uses, and what of it anything else does`, since: instanceTime() } };
    const answer = await post('/admin/api/retire', { worker });
    report = { done: [], error: answer.error };
    if (answer.error) return;
    retiring = { worker, done: answer.done.filter((d) => !d.startsWith('Nothing was deleted;')) };
  }
  async function submitRetire(): Promise<string | void> {
    const answer = await post('/admin/api/retire', { worker: retiring!.worker, dryRun: false });
    if (answer.error) return answer.error;
    report = answer;
    retiring = undefined;
    await load();
  }

  const going = $derived(page?.runs.find((r) => r.kind === 'remove' && active(r)));

  const rows = $derived.by(() => {
    if (!page) return [];
    const a = page.app;
    return [
      { key: 'Address', value: `https://${a.address}`, mono: true },
      { key: 'Source', value: `${a.repo}${a.dir ? `/${a.dir}` : ''}${a.upstream ? `, from ${a.upstream.repo} ${a.upstream.ref}` : ''}`, mono: true },
      ...(page.email.from ? [{ key: 'Email from', value: `${page.email.from === (page.email.held ?? a.address) ? '' : `${a.name} `}noreply@${page.email.from}${page.email.sender ? ', the default sender' : ''}`, mono: true }] : []),
      { key: 'Deployed', value: a.deployed ? `${a.deployed.commit.slice(0, 7)}, ${when(a.deployed.at)}` : 'Not yet' },
      ...(a.available ? [{ key: 'Update waiting', value: `${a.upstream?.repo} ${a.available.ref}, which ${page.canManage ? 'Update on Sources' : 'a platform admin'} brings to every app on ${a.source}` }] : []),
      ...(a.previews.length ? [{ key: 'Previews', value: a.previews.map((p) => `https://pr-${p}.${a.address}`).join('\n'), mono: true }] : []),
      { key: 'Admins', value: page.admins.join(', ') || 'None' },
      ...(page.owner ? [{ key: 'First owner', value: page.owner }] : []),
    ];
  });
</script>

{#if failed}
  <section class="sd-panel"><p class="sd-field-error pad">{failed}</p></section>
{:else if removed}
  <section class="sd-panel">
    <div class="sd-panel-head"><h2 class="sd-panel-title">{name} was removed</h2></div>
    <div class="sd-stack">
      <RunSteps run={removed} />
      <div><Button onclick={() => go('/admin')}>All apps</Button></div>
    </div>
  </section>
{:else if page}
  <PropertyList title={page.app.name} rows={rows}>
    {#snippet actions()}
      <div class="actions">
        {#if !going}<Button variant="primary" size="sm" icon="rocket" onclick={() => deploy()}>Deploy now</Button>{/if}
        <Button size="sm" icon="link" onclick={() => void window.open(`https://${page!.app.address}`, '_blank', 'noopener')}>Open</Button>
        <Button size="sm" icon="git-branch" onclick={() => void window.open(`https://github.com/${page!.app.repo}${page!.app.dir ? `/tree/HEAD/${page!.app.dir}` : ''}`, '_blank', 'noopener')}>GitHub repo</Button>
        {#if page!.canManage && !going}<Button size="sm" variant="danger" icon="trash-2" onclick={() => ((confirm = ''), (data = false), (removing = true))}>Remove</Button>{/if}
      </div>
    {/snippet}
  </PropertyList>

  <Report done={report.done} doing={report.doing} error={report.error} />

  {#if !page.installed && page.installUrl}
    <section class="sd-panel">
      <div class="sd-stack">
        <p class="body-sm note">The instance's GitHub App is not on this repo, so pushes do not deploy it and pull requests get no previews. Install it on this repo to have both.</p>
        <div><Button variant="secondary" icon="link" onclick={() => void window.open(page!.installUrl, '_blank', 'noopener')}>Install on this repo</Button></div>
      </div>
    </section>
  {/if}

  {#if page.email.note && !page.app.removing}
    <section class="sd-panel">
      <div class="sd-stack">
        <p class="body-sm note">{page.email.note}</p>
        {#if page.canManage && page.app.available}<div><Button variant="secondary" icon="refresh-cw" onclick={() => go('/admin/sources')}>Update {page.app.source}</Button></div>{/if}
      </div>
    </section>
  {/if}

  <section class="sd-panel">
    <div class="sd-panel-head"><h2 class="sd-panel-title">Runs</h2></div>
    {#if !page.runs.length}<p class="sd-list-empty">No runs yet.</p>{/if}
    <RunLines runs={page.runs} />
  </section>

  {#if page.secrets.length && !page.app.removing}
    <section class="sd-panel">
      <div class="sd-panel-head">
        <div>
          <h2 class="sd-panel-title">Secrets</h2>
          <p class="sd-panel-sub">What platform.jsonc asks for. Each is kept by the instance and handed to the app's Workers; it is never shown again.</p>
        </div>
      </div>
      <div class="rows">
        {#each page.secrets as s (s.name)}
          <div class="sd-setting">
            <div class="sd-setting-text"><span class="sd-setting-label mono">{s.name}</span></div>
            <div class="sd-setting-control">
              <div class="row">
                <span class="mono">{s.set ? '•••••••• set' : 'Not set'}</span>
                <Button size="sm" onclick={() => ((draft = ''), (secretName = s.name))}>{s.set ? 'Replace' : 'Add'}</Button>
              </div>
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  {#if page.canManage && !page.app.removing}
    <section class="sd-panel">
      <div class="sd-panel-head"><h2 class="sd-panel-title">Previews</h2></div>
      <div class="rows">
        <div class="sd-setting">
          <div class="sd-setting-text">
            <span class="sd-setting-label">Copy prod's data and secrets</span>
            <p class="sd-setting-desc">Anyone who can push a branch to the repo then reads both. Off, each preview starts with an empty database and none of the app's secrets.</p>
          </div>
          <div class="sd-setting-control"><Switch checked={page.previewsCopyProd} wait onchange={copyProd} aria-label="Previews copy prod's data and secrets" /></div>
        </div>
      </div>
    </section>
  {/if}

  {#if page.ownerTargets.length}
    <section class="sd-panel">
      <div class="sd-panel-head">
        <div>
          <h2 class="sd-panel-title">Reset the owner</h2>
          <p class="sd-panel-sub">For an owner who lost their password or email, or whose account someone else got into, and for an app with accounts but no owner. Makes an account the app already has its only owner, with a new password, and ends that account's sessions, API tokens and AI clients; its tokens must be made again and its clients connected again. If another account was the owner, it becomes an ordinary user and keeps its own sessions, tokens and clients at that level.</p>
        </div>
      </div>
      <div class="sd-stack">
        <Field label="Account's email" type="email" bind:value={ownerEmail} autocomplete="off" />
        <div class="sd-field">
          <label class="sd-field-label" for="app-owner-on">On</label>
          <div class="sd-select-wrap">
            <select id="app-owner-on" class="sd-input sd-select" bind:value={ownerOn}>
              {#each page.ownerTargets as t (t.kind === 'preview' ? t.pr : 0)}<option value={t.kind === 'preview' ? t.pr : 0}>{t.kind === 'preview' ? `Preview ${t.pr}` : 'Production'}</option>{/each}
            </select>
            <Icon name="chevron-down" />
          </div>
        </div>
        <Field label="New password" type="password" bind:value={password} autocomplete="new-password" hint="8 to 128 characters. It is never shown again." />
        <Field label="Same password again" type="password" bind:value={again} autocomplete="new-password" />
        <Report done={ownerReport.done} error={ownerReport.error} />
        <div><Button variant="danger" onclick={() => resetOwner()}>Reset owner</Button></div>
      </div>
    </section>
  {/if}

  {#if !page.app.removing}<section class="sd-panel">
    <div class="sd-panel-head"><h2 class="sd-panel-title">Settings</h2></div>
    <div class="sd-stack">
      {#if page.canManage}<Field label="Address" bind:value={address} mono autocomplete="off" hint="A new address moves the app: its next deploy serves it there, with email from there, and retires the old one." />{/if}
      {#if page.canManage}
        <div class="sd-field">
          <label class="sd-field-label" for="app-send-from">Email from</label>
          <div class="sd-select-wrap">
            <select id="app-send-from" class="sd-input sd-select sd-input-mono" bind:value={sendFrom}>
              {#if !page.email.sender}<option value="default">The default sender's domain</option>{/if}
              <option value="own">Its own address</option>
              {#each new Set([...(page.email.domains ?? []), ...(page.email.held ? [page.email.held] : [])]) as d (d)}<option value={d}>{d}, already in Resend</option>{/each}
            </select>
            <Icon name="chevron-down" />
          </div>
          <div class="sd-field-hint">Its own address needs room for another domain in Resend's plan; a domain already in Resend, such as the address the app will move to, needs none.</div>
        </div>
      {/if}
      {#if page.canManage}<Field label="App admins" bind:value={admins} autocomplete="off" hint="They sign in with an emailed code and manage only this app." />{/if}
      {#if page.canManage && page.owner !== undefined}<Field label="First owner" bind:value={owner} autocomplete="off" hint="The only address that may make the app's first account, which becomes its owner. A new one deploys the app; an owner the app already has stays." />{/if}
      <Field label="Install" bind:value={install} mono autocomplete="off" placeholder="Found from the lockfile" />
      <Field label="Build" bind:value={build} mono autocomplete="off" placeholder="The build script, if any" />
      <div><Button variant="primary" onclick={() => saveSettings()}>Save</Button></div>
    </div>
  </section>{/if}
{/if}

{#if secretName}
  <Dialog open title={secretName} description="Kept by the instance and handed to the app on its next deploy. It is never shown again." icon="key-round" onclose={() => (secretName = undefined)} onsubmit={submitSecret}>
    <Field label="Value" bind:value={draft} mono autocomplete="off" />
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (secretName = undefined)}>Cancel</Button>
      <Button variant="primary" type="submit">Save</Button>
    {/snippet}
  </Dialog>
{/if}

{#if takeOver}
  <Dialog open title={`Take over ${address.trim()}`} description={takeOver.why} icon="globe" onclose={cancelTakeOver} onsubmit={() => saveSettings(takeOver!.worker)}>
    {#snippet footer()}
      <Button variant="quiet" onclick={cancelTakeOver}>Cancel</Button>
      <Button variant="danger" type="submit">Take over</Button>
    {/snippet}
  </Dialog>
{/if}

{#if removing}
  <Dialog open title={`Remove ${name}`} description="Deletes its Workers, address and previews, and its sending domain once no app sends from it." icon="trash-2" onclose={() => (removing = false)} onsubmit={submitRemove}>
    <div class="fields">
      <Switch bind:checked={data} label="Also delete its database and files; this cannot be undone" />
      <Field label={`Type ${name} to confirm`} bind:value={confirm} mono autocomplete="off" />
    </div>
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (removing = false)}>Cancel</Button>
      <Button variant="danger" type="submit">Remove</Button>
    {/snippet}
  </Dialog>
{/if}

{#if retiring}
  <Dialog open title={`Retire ${retiring.worker}`} description="Deletes for good what it would delete below, and keeps the rest." icon="trash-2" onclose={() => (retiring = undefined)} onsubmit={submitRetire}>
    <Report done={retiring.done} />
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (retiring = undefined)}>Cancel</Button>
      <Button variant="danger" type="submit">Retire</Button>
    {/snippet}
  </Dialog>
{/if}

<style>
  /* A Dialog leaves the space between what is in it to the page. */
  .fields { display: flex; flex-direction: column; align-items: stretch; gap: var(--space-4); }
  .pad { padding: var(--space-4); margin: 0; }
  .rows { padding: 0 var(--space-4); }
  .note { margin: 0; color: var(--ink-200); }
  /* From no width of its own, so the name beside it keeps its own first. */
  .actions { flex: 1 1 0; display: flex; align-items: center; justify-content: flex-end; gap: var(--space-2); flex-wrap: wrap; }
  .row { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
</style>
