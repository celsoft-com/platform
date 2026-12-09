<!-- Signed in: the super admin's two setup steps, then the admin interface; a platform admin sees Apps only. -->
<script lang="ts">
  import { Button, Dialog, Field, Icon, PairingCode, Settings, Sidebar } from './lib/service-dark';
  import type { SettingsPage } from './lib/service-dark/components/Settings.svelte';
  import Report from './Report.svelte';
  import Apps from './Apps.svelte';
  import AddApp from './AddApp.svelte';
  import AppPage from './AppPage.svelte';
  import { InstanceSettings } from './settings';
  import { get, post, type Build, type StepResult } from './api';

  interface State {
    build: Build;
    viewer: { email: string; role: 'super' | 'platform' | 'app' };
    setup?: { tokenWorks: boolean; github?: { slug: string; owner: string } };
    settings?: InstanceSettings;
    configured?: Record<string, boolean>;
    // The apps that send email, any of which can be the default sender, and the domain they send from now.
    senders?: { name: string; address: string }[];
    sending?: string;
    tokenUrl?: string;
    permissions?: string[];
    instance?: Instance;
    agents?: Agent[];
    // Why apps cannot be built here, when the instance has no build machine.
    machine?: string;
  }

  interface Agent {
    id: string;
    name: string;
    by: string;
    at: string;
    used?: string;
  }

  interface Instance {
    repo: string;
    suggested: string;
    install: string;
    source: string;
    merged?: { ref: string; commit: string };
    available?: { ref: string; commit: string };
    github: {
      callback: string;
      check?: { error: string } | { app: string[]; installation: string[]; installed: boolean; settings: string; installationUrl?: string };
    };
  }

  let { path, onbuild }: { path: string; onbuild: (build: Build) => void } = $props();

  let state = $state<State>();
  let failed = $state('');
  let report = $state<StepResult>({ done: [] });
  let token = $state('');
  let owner = $state('');
  let active = $state('apps');
  // Which apps page shows: the list, Add app, or one app's page, kept in the address so it survives a reload.
  let current = $state(path);
  const appName = $derived(/^\/admin\/apps\/([^/]+)$/.exec(current)?.[1]);
  function go(to: string) {
    history.pushState(null, '', to);
    current = to;
    active = 'apps';
    report = { done: [] };
  }
  addEventListener('popstate', () => (current = location.pathname));
  // An agent's approval link: who asks, and the code it shows its person.
  const agentRequest = /^\/admin\/agents\/([\w-]+)$/.exec(path)?.[1];
  let asking = $state<{ name: string; code: string; expires: string; error?: string }>();
  let decided = $state<StepResult>();
  if (agentRequest) get<{ name: string; code: string; expires: string }>(`/admin/api/agents/${agentRequest}`).then((a) => (asking = 'error' in a ? { name: '', code: '', expires: '', error: a.error } : a));
  async function decide(choice: 'approve' | 'refuse') {
    decided = await post(`/admin/api/agents/${choice}`, { id: agentRequest });
  }
  async function revokeAgent(id: string) {
    report = await post('/admin/api/agents/revoke', { id });
    await load();
  }

  let category = $state('cloudflare');
  let settings = $state<InstanceSettings>();

  async function load() {
    const answer = await get<State>('/admin/api/state');
    if ('error' in answer) return (failed = answer.error);
    state = answer;
    onbuild(answer.build);
    if (answer.settings) settings = InstanceSettings.parse(answer.settings);
  }

  // GitHub sends the super admin back here after creating or installing the app.
  async function returned() {
    const params = new URLSearchParams(location.search);
    if (path === '/admin/github/created') {
      // A made app goes straight on to GitHub's install page.
      const answer = await post<StepResult & { install?: string }>('/admin/api/github/created', { code: params.get('code'), state: params.get('state') });
      if (answer.install && !answer.error) return void (location.href = answer.install);
      report = answer;
    }
    if (path === '/admin/github/installed') report = await post('/admin/api/github/installed', { installation_id: params.get('installation_id') });
    if (path === '/admin/github/authorized' && params.get('error')) report = { done: [], error: `GitHub did not let the instance make the repo: ${params.get('error_description') ?? params.get('error')}.` };
    else if (path === '/admin/github/authorized') {
      // GitHub's answer to Add app: the instance makes the app's repo and queues its first run.
      const answer = await post<StepResult & { name?: string }>('/admin/api/apps/authorized', { code: params.get('code'), state: params.get('state') });
      if (answer.name && !answer.error) {
        history.replaceState(null, '', `/admin/apps/${answer.name}`);
        current = `/admin/apps/${answer.name}`;
        return load();
      }
      report = answer;
    }
    if (path.startsWith('/admin/github/')) {
      history.replaceState(null, '', '/admin');
      current = '/admin';
    }
    await load();
  }
  returned();

  // The token given when claiming does everything; this asks again only once it stops working.
  const needsToken = $derived(state?.setup && !state.setup.tokenWorks);
  const needsGithub = $derived(state?.setup && !needsToken && !state.setup.github);
  const needsInstall = $derived(state?.setup && !needsToken && !needsGithub && state.instance && !state.instance.repo);

  async function saveToken() {
    report = await post('/admin/api/token', { token });
    if (report.error) return report.error;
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

  // Where each key is made: Cloudflare's token page with every permission filled in, and the other services' key pages.
  const makers: Record<string, { label: string; url: () => string | undefined; note?: () => string[] | undefined }> = {
    token: { label: 'Create token', url: () => state?.tokenUrl, note: () => state?.permissions },
    neonKey: { label: 'Open Neon', url: () => 'https://console.neon.tech' },
    resendKey: { label: 'Open Resend API keys', url: () => 'https://resend.com/api-keys' },
  };
  const open = (url: string | undefined) => void window.open(url, '_blank', 'noopener');

  // The instance's own repo and its updates, on the GitHub page of Settings.
  let githubReport = $state<StepResult>({ done: [] });
  async function updateInstance() {
    githubReport = { done: ['Merging; this takes a minute.'] };
    githubReport = await post('/admin/api/instance/update', {});
    if (!githubReport.error) await load();
  }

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

{#if failed || !state}
  <main class="page">
    <section class="sd-panel card">
      {#if failed}
        <p class="body">{failed}</p>
        <Button variant="primary" onclick={() => location.reload()}>Sign in</Button>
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
        <p class="body intro">Approve only if your agent showed you this same code. It can then add, deploy and manage apps as {state.viewer.email}, but never change this instance's keys, admins or agents. Revoke it any time in Settings, Agents.</p>
        <PairingCode code={asking.code} status={decided && !decided.error ? 'paired' : 'waiting'} device={asking.name} />
        <Report done={decided?.done ?? []} error={decided?.error} />
        {#if !decided || decided.error}
          <Button variant="primary" block onclick={() => decide('approve')}>Approve</Button>
          <Button variant="quiet" block onclick={() => decide('refuse')}>Refuse</Button>
        {/if}
      {/if}
      <Button variant="secondary" block onclick={() => (location.href = '/admin')}>Open the instance</Button>
    </section>
  </main>
{:else if needsToken}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Cloudflare token</p>
      <h1 class="display">Replace the token</h1>
      <p class="body intro">The instance's Cloudflare token stopped working: it was revoked, expired or deleted. Create a new one with these permissions, the zone ones on all zones, and paste it here.</p>
      <ul class="body-sm permissions">{#each state.permissions ?? [] as p}<li>{p}</li>{/each}</ul>
      <Button variant="secondary" icon="key-round" onclick={() => void window.open(state!.tokenUrl, '_blank', 'noopener')}>Create token</Button>
      <Field label="Token" bind:value={token} mono autocomplete="off" hint="If Cloudflare's page says it could not add a permission, add it there by hand." />
      <Report done={report.done} error={report.error} />
      <Button variant="primary" block onclick={() => saveToken()}>Check and save</Button>
    </section>
  </main>
{:else if needsGithub}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Setup, step 1 of 2</p>
      <h1 class="display">Create the GitHub App</h1>
      <p class="body intro">The instance gets its own private GitHub App, which makes each app's repo, merges updates into it, and hears its pushes and pull requests. A private app can only be installed where it belongs, so name the org your app repos live in, or leave it empty if they are in your own account.</p>
      <Field label="GitHub org where your app repos live" bind:value={owner} mono autocomplete="off" placeholder="celsoft-com" />
      <Report done={report.done} error={report.error} />
      <Button variant="primary" block onclick={() => createApp()}>Create on GitHub</Button>
    </section>
  </main>
{:else if needsInstall}
  <main class="page">
    <section class="sd-panel card">
      <p class="label step">Setup, step 2 of 2</p>
      <h1 class="display">Install the GitHub App</h1>
      <p class="body intro">Install {state.setup?.github?.slug} on this instance's own repo, the one Deploy to Cloudflare made, likely <span class="mono">{state.instance?.suggested}</span>. On GitHub, choose Only select repositories and pick that repo; the instance learns it from there. Each app's repo is added to the same installation when you add the app.</p>
      <Report done={report.done} error={report.error} />
      <Button variant="primary" block onclick={() => (location.href = state!.instance!.install)}>Install on GitHub</Button>
    </section>
  </main>
{:else}
  <div class="shell">
    <Sidebar
      product="Platform"
      groups={[{ items: [{ id: 'apps', label: 'Apps', icon: 'box' }, ...(state.viewer.role === 'super' ? [{ id: 'settings', label: 'Settings', icon: 'settings' }] : [])] }]}
      footer={[{ id: 'signout', label: 'Sign out', icon: 'log-out', href: '/cdn-cgi/access/logout' }]}
      bind:active
      onselect={(id: string) => id === 'apps' && go('/admin')}
      storageKey="platform-sidebar-width"
    />
    <main class="content">
      <header class="topbar">
        <h1 class="title">{active === 'settings' ? 'Settings' : 'Apps'}</h1>
        <span class="body-sm who">{state.viewer.email}, {{ super: 'super admin', platform: 'platform admin', app: 'app admin' }[state.viewer.role]}</span>
      </header>
      <div class="body-area">
        <Report error={state.machine} />
        <Report done={report.done} error={report.error} />
        {#if active === 'settings' && settings}
          <Settings
            schema={InstanceSettings}
            bind:value={settings}
            bind:category
            label="Instance settings"
            onsave={save}
            pages={{ cloudflare: keyPage, github: githubPage, database: keyPage, email: emailPage, agents: agentsPage }}
          />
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
        <Button size="sm" onclick={() => replace(page, s.key, s.title)}>{set ? 'Replace' : 'Add'}</Button>
      </div>
      {#if page.errors[s.key]}<span class="sd-field-error">{page.errors[s.key]}</span>{/if}
    </div>
{/snippet}

{#snippet agentsPage(_page: SettingsPage)}
  {#each state?.agents ?? [] as a (a.id)}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">{a.name}</span>
        <span class="sd-setting-desc">Acts as {a.by}, approved {new Date(a.at).toLocaleString()}{a.used ? `, last used ${new Date(a.used).toLocaleString()}` : ', not used yet'}.</span>
      </div>
      <div class="sd-setting-control key"><Button size="sm" variant="danger" icon="trash-2" onclick={() => revokeAgent(a.id)}>Revoke</Button></div>
    </div>
  {:else}
    <div class="sd-setting"><div class="sd-setting-text"><span class="sd-setting-desc">No agents. An agent asks for access and hands you a link to approve here.</span></div></div>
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
    </div>
  {/each}
  {#if inst}
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">What the app may do</span>
        {#if check && 'error' in check}
          <span class="sd-field-error">{check.error}</span>
        {:else if check && (check.app.length || check.installation.length || !check.installed)}
          <span class="sd-setting-desc">Making each app's repo and merging updates needs more than the app has. In its settings, give it {[...new Set([...check.app, ...check.installation])].join(', ')}, and set its Callback URL to <span class="mono">{inst.github.callback}</span>; then accept the new permissions where it is installed.</span>
        {:else}
          <span class="sd-setting-desc">Everything it needs. Its Callback URL must be <span class="mono">{inst.github.callback}</span>.</span>
        {/if}
      </div>
      <div class="sd-setting-control key">
        {#if check && !('error' in check)}
          <Button size="sm" variant="quiet" icon="link" onclick={() => open(check.settings)}>App settings</Button>
          {#if check.installationUrl}<Button size="sm" variant="quiet" icon="link" onclick={() => open(check.installationUrl)}>Installation</Button>{/if}
        {/if}
      </div>
    </div>
    <div class="sd-setting">
      <div class="sd-setting-text">
        <span class="sd-setting-label">This instance's repo</span>
        <span class="sd-setting-desc">{inst.repo ? `The repo Deploy to Cloudflare made, which Cloudflare deploys. Update merges ${inst.source}'s newer versions into it.` : 'Not known yet: install the app on the repo Deploy to Cloudflare made, with Only select repositories.'}</span>
      </div>
      <div class="sd-setting-control key">
        {#if inst.repo}
          <span class="mono">{inst.repo}</span>
          <Button size="sm" icon="git-branch" onclick={() => open(`https://github.com/${inst.repo}`)}>GitHub repo</Button>
        {:else}<Button size="sm" icon="link" onclick={() => (location.href = inst.install)}>Install on GitHub</Button>{/if}
      </div>
    </div>
    {#if inst.repo}
      <div class="sd-setting">
        <div class="sd-setting-text">
          <span class="sd-setting-label">Version</span>
          <span class="sd-setting-desc">
            {inst.merged ? `${inst.source} ${inst.merged.ref} (${inst.merged.commit.slice(0, 7)})` : `Not updated by this instance yet`}{inst.available ? `; ${inst.available.ref} (${inst.available.commit.slice(0, 7)}) is available` : ''}.
          </span>
        </div>
        <div class="sd-setting-control key">
          <Button size="sm" variant={inst.available ? 'primary' : 'secondary'} icon="refresh-cw" onclick={() => updateInstance()}>{inst.available ? `Update to ${inst.available.ref}` : 'Update now'}</Button>
        </div>
      </div>
    {/if}
    <Report done={githubReport.done} error={githubReport.error} />
  {/if}
{/snippet}

{#if replacing}
  <Dialog open title={replacing.title} description="It is checked, then kept as this instance's secret. It is never shown again." icon="key-round" onclose={() => (replacing = undefined)} onsubmit={submitKey}>
    {@const maker = makers[replacing.key]}
    {#if maker?.note?.()}<ul class="body-sm permissions">{#each maker.note() ?? [] as p}<li>{p}</li>{/each}</ul>{/if}
    {#if maker}<Button variant="secondary" icon="link" onclick={() => open(maker.url())}>{maker.label}</Button>{/if}
    <Field label={replacing.title} bind:value={draft} mono autocomplete="off" />
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (replacing = undefined)}>Cancel</Button>
      <Button variant="primary" type="submit">Check and save</Button>
    {/snippet}
  </Dialog>
{/if}

<style>
  .key { display: flex; align-items: center; gap: var(--space-3); }
  .page { min-height: 100vh; display: grid; place-items: center; padding: var(--space-6) var(--space-4); box-sizing: border-box; }
  .card { width: 100%; max-width: 480px; padding: var(--space-6); display: flex; flex-direction: column; gap: var(--space-4); box-shadow: var(--shadow-pop); }
  h1, .intro, .step { margin: 0; }
  .intro { color: var(--ink-200); }
  .step { color: var(--ink-300); }
  .permissions { margin: 0; padding-left: var(--space-4); color: var(--ink-200); }
  .shell { display: flex; height: 100vh; }
  .content { flex: 1; min-width: 0; display: flex; flex-direction: column; background: var(--bg-100); }
  .topbar { height: var(--topbar-height); display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); padding: 0 var(--space-6); border-bottom: 1px solid var(--line-100); }
  .topbar h1 { margin: 0; }
  .who { color: var(--ink-300); }
  .body-area { flex: 1; min-height: 0; overflow: auto; padding: var(--space-6); display: flex; flex-direction: column; gap: var(--space-6); max-width: 1080px; width: 100%; box-sizing: border-box; }
</style>
