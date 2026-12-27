<!-- Signed in: the super admin's three setup steps, then the admin interface; a platform admin sees Apps only. -->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { Badge, Button, CodeInput, Dialog, Field, Icon, PropertyList, Settings, Sidebar } from './lib/service-dark';
  import type { SettingsPage } from './lib/service-dark/components/Settings.svelte';
  import Notices from './Notices.svelte';
  import { heard, instanceTime } from './clock.svelte';
  import Report from './Report.svelte';
  import RunSteps from './RunSteps.svelte';
  import { active as going, recent } from './runs';
  import Apps from './Apps.svelte';
  import AddApp from './AddApp.svelte';
  import AppPage from './AppPage.svelte';
  import Sources from './Sources.svelte';
  import Runs from './Runs.svelte';
  import { InstanceSettings } from './settings';
  import { get, LOOKS_MISSED, post, type AnyRun, type Build, type Notice, type SourceRow, type StepResult } from './api';

  interface State {
    build: Build;
    notices: Notice[];
    viewer: { email: string; role: 'super' | 'platform' | 'app' };
    setup?: { tokenWorks: boolean; setupToken: boolean; github?: { slug: string; owner: string } };
    settings?: InstanceSettings;
    configured?: Record<string, boolean>;
    // How saving each key last went, and making another app the default sender.
    runs?: Record<string, AnyRun>;
    now?: string;
    // The apps that send email, any of which can be the default sender, and the domain they send from now.
    senders?: { name: string; address: string }[];
    sending?: string;
    tokenUrl?: string;
    permissions?: string[];
    instance?: Instance;
    // The Sources the GitHub App manages, for Settings, GitHub.
    sources?: SourceRow[];
    agents?: Agent[];
    // Agents' requests still waiting for approval.
    waiting?: number;
    // Why apps cannot be built here, when the instance has no build machine.
    machine?: string;
  }

  interface Agent {
    id: string;
    name: string;
    by: string;
    at: string;
    used?: string;
    connector?: boolean;
    // An older agent of the same name acts as the same admin.
    new?: boolean;
  }

  interface Instance {
    repo: string;
    suggested: string;
    install: string;
    github: {
      callback: string;
      // selection: whether the owner put the app on all its repos or only selected ones.
      check?: { error: string } | { app: string[]; installation: string[]; installed: boolean; settings: string; installationUrl?: string; selection?: 'all' | 'selected' };
    };
  }

  let { path, onbuild }: { path: string; onbuild: (build: Build) => void } = $props();

  let state = $state<State>();
  let failed = $state('');
  let report = $state<StepResult & { doing?: { what: string; since: string } }>({ done: [] });
  let token = $state('');
  let owner = $state('');
  // Which page shows, kept in the address so it survives a reload: Apps (its list, Add app, or one
  // app's page), Sources, or a category of Settings.
  let current = $state(path);
  const appName = $derived(/^\/admin\/apps\/([^/]+)$/.exec(current)?.[1]);
  const section = (at: string) => (at.startsWith('/admin/sources') ? 'sources' : at.startsWith('/admin/runs') ? 'runs' : at.startsWith('/admin/settings') ? 'settings' : 'apps');
  let active = $state(section(path));
  // A phone has no room for the Sidebar's labels, so it always shows the icon rail; elsewhere the width chosen is kept.
  const phone = new MediaQuery('max-width: 600px');
  function go(to: string) {
    history.pushState(null, '', to);
    current = to;
    active = section(to);
    if (active === 'settings') category = /^\/admin\/settings\/([^/]+)/.exec(to)?.[1] ?? 'cloudflare';
    report = { done: [] };
  }
  addEventListener('popstate', () => {
    current = location.pathname;
    active = section(current);
  });
  // A link to a run opens it here, without loading the page again; a new tab still can.
  function follows(event: MouseEvent) {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const to = (event.target as Element).closest?.('a')?.getAttribute('href');
    if (!to?.startsWith('/admin/runs/')) return;
    event.preventDefault();
    go(to);
  }
  // What GitHub's answer to Adopt a Source made, shown on Sources.
  let adopted = $state<StepResult & { doing?: { what: string; since: string } }>();
  // An agent's approval link: who asks, when and from where. The page never shows the code: the admin
  // types the one their own agent printed, so a link and code someone else sends proves nothing.
  const agentRequest = /^\/admin\/agents\/([\w-]+)$/.exec(path)?.[1];
  interface Asking { name: string; at: string; from: { ip?: string; place?: string }; expires: string; error?: string }
  let asking = $state<Asking>();
  let typed = $state('');
  let decided = $state<StepResult>();
  if (agentRequest) get<Asking>(`/admin/api/agents/${agentRequest}`).then((a) => (asking = 'error' in a ? { name: '', at: '', from: {}, expires: '', error: a.error } : a));
  async function decide(choice: 'approve' | 'refuse') {
    decided = await post(`/admin/api/agents/${choice}`, { id: agentRequest, ...(choice === 'approve' ? { code: typed } : {}) });
  }
  // An MCP client's sign-in, such as claude.ai's connector: who asks, the full address approving sends
  // the person to, and when they connected one of that name before.
  const connecting = path === '/admin/connect';
  let connect = $state<{ client: string; redirect: string; existing: string[]; error?: string }>();
  let connectAnswer = $state<StepResult>();
  if (connecting) get<{ client: string; redirect: string; existing: string[] }>(`/admin/api/connect${location.search}`).then((c) => (connect = 'error' in c ? { client: '', redirect: '', existing: [], error: c.error } : c));
  async function answerConnect(approve: boolean) {
    const answer = await post<{ redirect?: string }>('/admin/api/connect', { query: location.search, approve });
    if (answer.redirect) return void (location.href = answer.redirect);
    connectAnswer = { done: [], error: answer.error };
  }
  async function revokeAgent(id: string) {
    report = await post('/admin/api/agents/revoke', { id });
    await load();
  }
  async function clearWaiting() {
    report = await post('/admin/api/agents/clear', {});
    await load();
  }

  // svelte-ignore state_referenced_locally
  let category = $state(/^\/admin\/settings\/([^/]+)/.exec(path)?.[1] ?? 'cloudflare');
  $effect(() => {
    if (active === 'settings' && current !== `/admin/settings/${category}`) history.replaceState(null, '', (current = `/admin/settings/${category}`));
  });
  let settings = $state<InstanceSettings>();

  // ended: a run did, rather than something the person saved.
  async function load(ended = false) {
    const answer = await get<State>('/admin/api/state');
    if ('error' in answer) return (failed = answer.error);
    heard(answer.now);
    state = answer;
    onbuild(answer.build);
    // Never under someone changing a setting.
    if (answer.settings && !(ended && active === 'settings')) settings = InstanceSettings.parse(answer.settings);
    missed = 0;
    follow();
  }

  // While a key is being saved, its steps appear as they happen, whoever started it, through the restart it causes.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;
  let missed = 0;
  function follow() {
    clearTimeout(timer);
    if (!gone && Object.values(state?.runs ?? {}).some(going)) timer = setTimeout(poll, 2000);
  }
  async function poll() {
    const answer = await get<{ runs: Record<string, AnyRun>; now: string }>('/admin/api/keys');
    if (!state || gone) return;
    if ('error' in answer) {
      if (!answer.passing || ++missed >= LOOKS_MISSED) return void (report = { done: [], error: answer.error });
      return follow();
    }
    missed = 0;
    heard(answer.now);
    const before = state.runs ?? {};
    state.runs = answer.runs;
    // What it saved shows elsewhere on the page.
    if (Object.entries(answer.runs).some(([key, run]) => going(before[key]) && !going(run))) return load(true);
    follow();
  }
  onDestroy(() => ((gone = true), clearTimeout(timer)));

  // GitHub sends the super admin back here after creating or installing the app.
  async function returned() {
    const params = new URLSearchParams(location.search);
    if (path === '/admin/github/created') {
      // GitHub's code works once, so a reload shows the run it started instead of trying it again.
      history.replaceState(null, '', (current = '/admin'));
      report = { done: [], doing: { what: 'Taking the new GitHub App from GitHub', since: instanceTime() } };
      // A made app goes straight on to GitHub's install page.
      const answer = await post<StepResult & { install?: string }>('/admin/api/github/created', { code: params.get('code'), state: params.get('state') });
      if (answer.install && !answer.error) return void (location.href = answer.install);
      report = answer;
    }
    if (path === '/admin/github/installed') {
      const answer = await post('/admin/api/github/installed', { installation_id: params.get('installation_id') });
      report = { done: [], error: answer.error };
    }
    if (path === '/admin/github/authorized') {
      // GitHub's answer to Adopt a Source: the instance makes the Source's repo, and its row shows the clone.
      adopted = params.get('error')
        ? { done: [], error: `GitHub did not let the instance make the repo: ${params.get('error_description') ?? params.get('error')}.` }
        : { done: [], doing: { what: 'Making the repo on GitHub', since: instanceTime() } };
      history.replaceState(null, '', '/admin/sources');
      current = '/admin/sources';
      active = 'sources';
      await load();
      if (!params.get('error')) adopted = await post('/admin/api/sources/authorized', { code: params.get('code'), state: params.get('state') });
      return;
    }
    if (path.startsWith('/admin/github/')) {
      history.replaceState(null, '', '/admin');
      current = '/admin';
    }
    await load();
  }
  returned();

  const CLOUDFLARE_TOKENS = 'https://dash.cloudflare.com/?to=/:account/api-tokens';
  // Asked for once claimed, in place of the setup token, and again once it stops working.
  const needsToken = $derived(state?.setup && (!state.setup.tokenWorks || state.setup.setupToken));
  const needsGithub = $derived(state?.setup && !needsToken && !state.setup.github);
  const needsInstall = $derived(state?.setup && !needsToken && !needsGithub && state.instance && !state.instance.repo);

  async function saveToken() {
    const answer = await post('/admin/api/token', { token });
    report = answer.error ? answer : { done: [] };
    if (answer.error) return answer.error;
    token = '';
    await load();
  }

  // GitHub creates an app from a manifest posted by the browser, so this posts it.
  async function createApp() {
    const answer = await post<{ action: string; manifest: string }>('/admin/api/github/start', { owner });
    if (answer.error) return answer.error;
    const form = Object.assign(document.createElement('form'), { method: 'post', action: answer.action });
    form.append(Object.assign(document.createElement('input'), { type: 'hidden', name: 'manifest', value: answer.manifest }));
    document.body.append(form);
    form.submit();
  }

  async function save({ category, changes }: { category: string; changes: Record<string, unknown> }) {
    const result = await post('/admin/api/settings', { category, changes });
    if (result.error) return result.error;
    await load();
  }

  // Settings' Save bar keeps an error on one line, so a long one goes above, where it wraps.
  async function saveCategory(change: { category: string; changes: Record<string, unknown> }) {
    const error = await save(change);
    report = { done: [], error };
    if (error) return 'Not saved: see above.';
  }

  // Where each key is made: Cloudflare's token page with every permission filled in, and the other services' key pages.
  const makers: Record<string, { label: string; url: () => string | undefined; note?: () => string[] | undefined }> = {
    token: { label: 'Create token', url: () => state?.tokenUrl, note: () => state?.permissions },
    neonKey: { label: 'Open Neon', url: () => 'https://console.neon.tech' },
    resendKey: { label: 'Open Resend API keys', url: () => 'https://resend.com/api-keys' },
  };
  // The run that saves each key.
  const RUN_OF: Record<string, string> = { token: 'token', neonKey: 'neon', resendKey: 'resend' };
  const open = (url: string | undefined) => void window.open(url, '_blank', 'noopener');

  // A key is write-only: typed into the dialog, sent once straight to the Worker, then cleared. It never
  // enters Settings' values, and nothing ever sends it back.
  let replacing = $state<{ category: string; key: string; title: string }>();
  let draft = $state('');

  function replace(page: SettingsPage, key: string, title: string) {
    draft = '';
    replacing = { category: page.category, key, title };
  }

  async function chooseSender(name: string) {
    report = await post('/admin/api/settings', { category: 'email', changes: { sender: name } });
    await load();
  }

  async function submitKey(): Promise<string | void | false> {
    if (!replacing) return;
    const sent = draft.trim();
    draft = '';
    if (!sent) return 'Paste the new key.';
    const error = await save({ category: replacing.category, changes: { [replacing.key]: sent } });
    if (error) return error;
    replacing = undefined;
  }
</script>

<svelte:document onclick={follows} />

{#if failed || !state}
  <main class="page">
    <section class="sd-panel card">
      {#if failed}
        <p class="body">{failed}</p>
        <Button variant="primary" onclick={() => location.reload()}>Sign in</Button>
      {:else}
        <Report doing={report.doing} />
      {/if}
    </section>
  </main>
{:else if agentRequest}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Agent access</p>
      {#if asking?.error}
        <h1 class="display">No such request</h1>
        <p class="body intro">{asking.error}</p>
      {:else if asking}
        <h1 class="display">{asking.name} asks to act as you</h1>
        <p class="body intro">Approve only if you asked your own agent for access just now. Type the code it printed; this page never shows it, so if someone sent you this link or a code, refuse. Once approved it can add, deploy and manage apps as {state.viewer.email}, but never change this instance's keys, admins or agents. Revoke it any time in Settings, Agents.</p>
        <PropertyList
          rows={[
            { key: 'Asked', value: new Date(asking.at).toLocaleString() },
            { key: 'From', value: asking.from.ip ?? 'Unknown', mono: true },
            ...(asking.from.place ? [{ key: 'Place', value: asking.from.place }] : []),
          ]}
        />
        {#if !decided || decided.error}
          <CodeInput label="Code your agent printed" bind:value={typed} autofocus />
        {/if}
        <Report done={decided?.done ?? []} error={decided?.error} />
        {#if !decided || decided.error}
          <Button variant="primary" block disabled={typed.length < 6} onclick={() => decide('approve')}>Approve</Button>
          <Button variant="quiet" block onclick={() => decide('refuse')}>Refuse</Button>
        {/if}
      {/if}
      <Button variant="secondary" block onclick={() => (location.href = '/admin')}>Open the instance</Button>
    </section>
  </main>
{:else if connecting}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Connect</p>
      {#if connect?.error}
        <h1 class="display">Cannot connect</h1>
        <p class="body intro">{connect.error}</p>
      {:else if connect}
        <h1 class="display">{connect.client} asks to act as you</h1>
        <p class="body intro">Approve only if you just added this instance as a connector in {connect.client}. It can then do what you can here as {state.viewer.email}, {{ super: 'super admin', platform: 'platform admin', app: 'app admin' }[state.viewer.role]}, but never change this instance's keys, admins or agents, or see any secret. It works until revoked in Settings, Agents, or until it goes unused for 30 days.</p>
        <p class="body intro">Approving sends you, and your access, to <span class="mono">{connect.redirect}</span></p>
        {#if connect.existing.length}
          <p class="body intro">You already have a connector named {connect.client}, approved {connect.existing.map((at) => new Date(at).toLocaleString()).join(', ')}. Approving adds this one beside it, marked New in Settings, Agents.</p>
        {/if}
        <Report done={connectAnswer?.done ?? []} error={connectAnswer?.error} />
        <Button variant="primary" block onclick={() => answerConnect(true)}>Approve</Button>
        <Button variant="quiet" block onclick={() => answerConnect(false)}>Refuse</Button>
      {/if}
    </section>
  </main>
{:else if needsToken && going(state.runs?.token)}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Cloudflare token</p>
      <h1 class="display">Saving the token</h1>
      <p class="body intro">Cloudflare restarts the instance with its new token, which takes a moment; this page goes on by itself.</p>
      <RunSteps run={state.runs!.token!} />
    </section>
  </main>
{:else if needsToken}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">{state.setup?.setupToken && !state.setup.github ? 'Setup, step 1 of 3' : 'Cloudflare token'}</p>
      {#if state.setup?.tokenWorks}
        <h1 class="display">Create the running token</h1>
        <p class="body intro">The setup token could also change who signs in anywhere on your Cloudflare account, which the instance never needs again. Create the token it runs with from now on, with these permissions, the zone ones only on the zones apps will use, and paste it here. The instance then forgets the setup token.</p>
      {:else}
        <h1 class="display">Replace the token</h1>
        <p class="body intro">The instance's Cloudflare token stopped working: it was revoked, expired or deleted. Create a new one with these permissions, the zone ones only on the zones apps use, and paste it here.</p>
      {/if}
      <ul class="body-sm permissions">{#each state.permissions ?? [] as p}<li>{p}</li>{/each}</ul>
      <Button variant="secondary" icon="key-round" onclick={() => void window.open(state!.tokenUrl, '_blank', 'noopener')}>Create token</Button>
      <Field label="Token" bind:value={token} mono autocomplete="off" hint="If Cloudflare's page says it could not add a permission, add it there by hand." />
      {#if state.runs?.token?.state === 'failed' && !report.error}<RunSteps run={state.runs.token} />{/if}
      <Report done={report.done} error={report.error} />
      <Button variant="primary" block onclick={() => saveToken()}>Check and save</Button>
    </section>
  </main>
{:else if (needsGithub || needsInstall) && (going(state.runs?.app) || going(state.runs?.install))}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Setup, step {needsGithub && !state.runs?.install ? 2 : 3} of 3</p>
      <h1 class="display">Setting up the GitHub App</h1>
      <p class="body intro">Cloudflare restarts the instance with the App's credentials, which takes a moment; this page goes on by itself.</p>
      {#if state.runs?.app}<RunSteps run={state.runs.app} />{/if}
      {#if state.runs?.install}<RunSteps run={state.runs.install} />{/if}
      <Report error={report.error} />
    </section>
  </main>
{:else if needsGithub}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Setup, step 2 of 3</p>
      <h1 class="display">Create the GitHub App</h1>
      {#if state.runs?.token?.kind === 'token' && state.runs.token.state === 'done'}
        <p class="body intro">The instance runs with its new token. Delete the setup token, platform-setup, in Cloudflare: nothing uses it any more.</p>
        <Button variant="secondary" icon="link" onclick={() => open(CLOUDFLARE_TOKENS)}>Cloudflare's tokens</Button>
      {/if}
      <p class="body intro">The instance gets its own private GitHub App, which manages each Source's repo, merges updates into it, and hears its pushes and pull requests. A private app can only be installed where it belongs, so name the org your app repos live in, or leave it empty if they are in your own account.</p>
      <Field label="GitHub org where your app repos live" bind:value={owner} mono autocomplete="off" placeholder="celsoft-com" />
      {#if state.runs?.app?.state === 'failed'}<RunSteps run={state.runs.app} />{/if}
      {#if state.runs?.install?.state === 'failed'}<RunSteps run={state.runs.install} />{/if}
      <Report done={report.done} error={report.error} />
      <Button variant="primary" block onclick={() => createApp()}>Create on GitHub</Button>
    </section>
  </main>
{:else if needsInstall}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Setup, step 3 of 3</p>
      <h1 class="display">Install the GitHub App</h1>
      <p class="body intro">Install {state.setup?.github?.slug} on this instance's own repo, the one Deploy to Cloudflare made, likely <span class="mono">{state.instance?.suggested}</span>. On GitHub, choose Only select repositories and pick that repo; the instance learns it from there. Each Source's repo is added to the same installation when you adopt it.</p>
      {#if state.runs?.install?.state === 'failed'}<RunSteps run={state.runs.install} />{/if}
      <Report done={report.done} error={report.error} />
      <Button variant="primary" block onclick={() => (location.href = state!.instance!.install)}>Install on GitHub</Button>
    </section>
  </main>
{:else}
  <div class="shell">
    <Sidebar
      product="Platform"
      groups={[
        {
          items: [
            { id: 'apps', label: 'Apps', icon: 'box' },
            ...(state.viewer.role !== 'app' ? [{ id: 'sources', label: 'Sources', icon: 'git-fork' }] : []),
            { id: 'runs', label: 'Runs', icon: 'rocket' },
            ...(state.viewer.role === 'super' ? [{ id: 'settings', label: 'Settings', icon: 'settings' }] : []),
          ],
        },
      ]}
      footer={[{ id: 'signout', label: 'Sign out', icon: 'log-out', href: '/cdn-cgi/access/logout' }]}
      bind:active
      onselect={(id: string) => id !== 'signout' && go(id === 'apps' ? '/admin' : `/admin/${id}`)}
      storageKey="platform-sidebar-width"
      width={phone.current ? 56 : undefined}
      resizable={!phone.current}
    />
    <!-- The kit stacks its setting rows when the sd-settings-main around them is narrow. -->
    <main class="content sd-settings-main">
      <header class="topbar">
        <h1 class="title">{{ apps: 'Apps', sources: 'Sources', runs: 'Runs', settings: 'Settings' }[active]}</h1>
        <span class="body-sm who">{state.viewer.email}, {{ super: 'super admin', platform: 'platform admin', app: 'app admin' }[state.viewer.role]}</span>
      </header>
      <div class="body-area">
        <Notices notices={state.notices} at={current} />
        <Report error={state.machine} />
        <Report done={report.done} error={report.error} />
        {#if active === 'settings' && settings}
          <div class="settings">
            <Settings
              schema={InstanceSettings}
              bind:value={settings}
              bind:category
              label="Instance settings"
              onsave={saveCategory}
              pages={{ cloudflare: keyPage, github: githubPage, database: keyPage, email: emailPage, agents: agentsPage }}
            />
          </div>
        {:else if active === 'sources'}
          {#key adopted}<Sources returned={adopted} />{/key}
        {:else if active === 'runs'}
          {#key current}<Runs id={/^\/admin\/runs\/([\w-]+)$/.exec(current)?.[1]} updatesInstance={state.viewer.role === 'super'} {go} />{/key}
        {:else if current === '/admin/apps/new'}
          <AddApp {go} />
        {:else if appName}
          {#key appName}<AppPage name={appName} {go} />{/key}
        {:else}
          <Apps {go} />
        {/if}
      </div>
    </main>
  </div>
{/if}

{#snippet keyPage(page: SettingsPage)}
  {#each page.settings as s (s.key)}{@render keyRow(page, s)}{/each}
{/snippet}

{#snippet emailPage(page: SettingsPage)}
  {#each page.settings as s (s.key)}
    {#if s.key === 'sender'}
      <div class="sd-setting">
        <div class="sd-setting-text">
          <span class="sd-setting-label">{s.title}</span>
          <span class="sd-setting-desc">{s.description}{state?.sending ? ` Apps send from ${state.sending} now.` : ''}</span>
        </div>
        <div class="sd-setting-control">
          {#if state?.senders?.length}
            <div class="sd-select-wrap">
              <select class="sd-input sd-select" aria-label={s.title} value={settings?.email.sender} onchange={(e) => chooseSender(e.currentTarget.value)}>
                {#if !settings?.email.sender}<option value="">None yet</option>{/if}
                {#each state.senders as a (a.name)}<option value={a.name}>{a.name} ({a.address})</option>{/each}
              </select>
              <Icon name="chevron-down" />
            </div>
          {:else}
            <span class="sd-setting-desc">No app sends email yet; the first one deployed with email becomes the default sender.</span>
          {/if}
        </div>
        {@render runRow('sender', settings?.email.sender)}
      </div>
    {:else}
      {@render keyRow(page, s)}
    {/if}
  {/each}
{/snippet}

{#snippet keyRow(page: SettingsPage, s: SettingsPage['settings'][number])}
    {@const set = state?.configured?.[s.key]}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">{s.title}</span>
        {#if s.description}<span class="sd-setting-desc">{s.description}</span>{/if}
      </div>
      <div class="sd-setting-control key">
        <span class="mono">{set ? '•••••••• set' : 'Not set'}</span>
        <Button size="sm" variant="quiet" icon="link" onclick={() => open(makers[s.key]?.url())}>{makers[s.key]?.label}</Button>
        {#if s.key === 'token'}<Button size="sm" variant="quiet" icon="link" onclick={() => open(CLOUDFLARE_TOKENS)}>All tokens</Button>{/if}
        <Button size="sm" disabled={going(state?.runs?.[RUN_OF[s.key]!])} onclick={() => replace(page, s.key, s.title)}>{set ? 'Replace' : 'Add'}</Button>
      </div>
      {#if page.errors[s.key]}<span class="sd-field-error">{page.errors[s.key]}</span>{/if}
      {@render runRow(RUN_OF[s.key]!)}
    </div>
{/snippet}

{#snippet runRow(key: string, name?: string)}
  {@const run = state?.runs?.[key]}
  {#if run && recent(run)}<div class="run"><RunSteps {run} {name} /></div>{/if}
{/snippet}

{#snippet agentsPage(_page: SettingsPage)}
  {#if state?.waiting}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">{state.waiting} waiting for approval</span>
        <span class="sd-setting-desc">Requests lapse after 15 minutes. Clearing them makes their keys never work, and frees the queue for an agent of yours.</span>
      </div>
      <div class="sd-setting-control key"><Button size="sm" variant="danger" icon="trash-2" onclick={() => clearWaiting()}>Clear</Button></div>
    </div>
  {/if}
  {#each state?.agents ?? [] as a (a.id)}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">{a.name} {#if a.new}<Badge tone="warning">New</Badge>{/if}</span>
        <span class="sd-setting-desc">{a.connector ? 'Connector, acting' : 'Acts'} as {a.by}, approved {new Date(a.at).toLocaleString()}{a.used ? `, last used ${new Date(a.used).toLocaleString()}` : ', not used yet'}.{a.new ? ` Another ${a.name} acts as ${a.by} too; revoke whichever you did not add.` : ''}</span>
      </div>
      <div class="sd-setting-control key"><Button size="sm" variant="danger" icon="trash-2" onclick={() => revokeAgent(a.id)}>Revoke</Button></div>
    </div>
  {:else}
    <div class="sd-setting"><div class="sd-setting-text"><span class="sd-setting-desc">No agents. An agent asks for access and hands you a link to approve here; an MCP client, such as claude.ai, connects at /mcp and you approve it when you sign in.</span></div></div>
  {/each}
{/snippet}

{#snippet githubPage(page: SettingsPage)}
  {@const inst = state?.instance}
  {@const check = inst?.github.check}
  {#each page.settings as s (s.key)}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">{s.title}</span>
        {#if s.description}<span class="sd-setting-desc">{s.description}</span>{/if}
      </div>
      <div class="sd-setting-control"><span class="mono">{settings?.github[s.key as 'app' | 'owner']}</span></div>
      {#if s.key === 'app'}{@render runRow('app')}{/if}
    </div>
  {/each}
  {#if inst}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">Installed on</span>
        {#if check && 'error' in check}
          <span class="sd-field-error">{check.error}</span>
        {:else if check?.installed}
          <span class="sd-setting-desc">{settings?.github.owner}, on {check.selection === 'all' ? 'all its repos' : 'only the repos it was given'}. Each Source's repo is on it; GitHub adds the ones the instance makes.</span>
        {:else}
          <span class="sd-setting-desc">Not on {settings?.github.owner}, so no Source can be adopted. Install it there, with Only select repositories.</span>
        {/if}
      </div>
      <div class="sd-setting-control key">
        {#if check && !('error' in check) && check.installationUrl}
          <Button size="sm" variant="quiet" icon="link" onclick={() => open(check.installationUrl)}>Installation</Button>
        {:else if check && !('error' in check)}
          <Button size="sm" icon="link" onclick={() => (location.href = inst.install)}>Install on GitHub</Button>
        {/if}
      </div>
      {@render runRow('install')}
    </div>
    {#if check && !('error' in check)}
      <div class="sd-setting">
        <div class="sd-setting-text">
          <span class="sd-setting-label">What the app may do</span>
          {#if check.app.length || check.installation.length}
            <span class="sd-setting-desc">The app lacks some of what the instance uses it for: making each Source's repo, merging updates{[...check.app, ...check.installation].includes('checks: read') ? ", and Checks, which only reads how Cloudflare's build of this instance goes, so an update can show it" : ''}. In its settings, give it {[...new Set([...check.app, ...check.installation])].join(', ')}, and set its Callback URL to <span class="mono">{inst.github.callback}</span>; then accept the new permissions where it is installed.</span>
          {:else}
            <span class="sd-setting-desc">Everything it needs. Its Callback URL must be <span class="mono">{inst.github.callback}</span>.</span>
          {/if}
        </div>
        <div class="sd-setting-control key"><Button size="sm" variant="quiet" icon="link" onclick={() => open(check.settings)}>App settings</Button></div>
      </div>
    {/if}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">Sources</span>
        <span class="sd-setting-desc">The repos it manages: {(state?.sources ?? []).map((s) => `${s.repo}${s.instance ? ' (this instance)' : s.upstream ? ` (from ${s.upstream.repo})` : ''}`).join(', ') || 'none yet'}.</span>
      </div>
      <div class="sd-setting-control key"><Button size="sm" icon="git-fork" onclick={() => go('/admin/sources')}>Sources</Button></div>
    </div>
  {/if}
{/snippet}

{#if replacing}
  <Dialog open title={replacing.title} description="It is checked, then kept as this instance's secret. It is never shown again." icon="key-round" onclose={() => (replacing = undefined)} onsubmit={submitKey}>
    {@const maker = makers[replacing.key]}
    <div class="fields">
      {#if maker?.note?.()}<ul class="body-sm permissions">{#each maker.note() ?? [] as p}<li>{p}</li>{/each}</ul>{/if}
      {#if maker}<Button variant="secondary" icon="link" onclick={() => open(maker.url())}>{maker.label}</Button>{/if}
      <Field label={replacing.title} bind:value={draft} mono autocomplete="off" />
    </div>
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (replacing = undefined)}>Cancel</Button>
      <Button variant="primary" type="submit">Check and save</Button>
    {/snippet}
  </Dialog>
{/if}

<style>
  /* A Dialog leaves the space between what is in it to the page. */
  .fields { display: flex; flex-direction: column; align-items: stretch; gap: var(--space-4); }
  .run { grid-column: 1 / -1; padding-top: var(--space-2); }
  .key { flex-flow: row wrap; align-items: center; gap: var(--space-3); }
  .page { min-height: 100vh; display: grid; place-items: center; padding: var(--space-6) var(--space-4) var(--space-8); box-sizing: border-box; }
  .card { box-sizing: border-box; width: 100%; max-width: 530px; overflow-wrap: anywhere; padding: var(--space-6); display: flex; flex-direction: column; gap: var(--space-4); box-shadow: var(--shadow-pop); }
  h1, .intro, .step { margin: 0; }
  .intro { color: var(--ink-200); }
  .step { color: var(--ink-300); }
  .permissions { margin: 0; padding-left: var(--space-4); color: var(--ink-200); }
  .shell { display: flex; height: 100vh; height: 100dvh; }
  .content { box-sizing: border-box; padding-bottom: var(--space-8); background: var(--bg-100); }
  .topbar { flex: none; min-height: var(--topbar-height); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0 var(--space-4); padding: 0 var(--space-6); border-bottom: 1px solid var(--line-100); }
  .topbar h1 { margin: 0; }
  .who { min-width: 0; overflow-wrap: anywhere; color: var(--ink-300); }
  .body-area { flex: 1; min-height: 0; overflow: auto; overflow-wrap: anywhere; padding: var(--space-6); display: flex; flex-direction: column; gap: var(--space-6); max-width: 1080px; width: 100%; box-sizing: border-box; }
  /* A panel clips what it cannot show, so everything here keeps its full height, and the page scrolls. */
  .body-area > :global(*) { flex-shrink: 0; }
  .settings { height: 100%; display: flex; }
  @container sd-settings-main (max-width: 600px) {
    .topbar { min-height: 0; padding: var(--space-2) var(--space-3); }
    .body-area { padding: var(--space-3); gap: var(--space-4); }
  }
  @media (max-width: 600px) {
    .page { padding: var(--space-4) var(--space-2) var(--space-8); }
    .card { padding: var(--space-4); }
  }
</style>
