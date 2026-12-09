<!-- The Sources: the repos the instance's GitHub App manages, each cloned from its upstream or adopted as it is. -->
<script lang="ts">
  import { Badge, Button, Dialog, Field, Icon } from './lib/service-dark';
  import Report from './Report.svelte';
  import { get, post, type SourceRow, type StepResult } from './api';

  let { go, returned }: { go: (path: string) => void; returned?: StepResult } = $props();

  interface Inspected {
    repo: { owner: string; name: string; private: boolean; defaultBranch: string };
    release?: string;
    // Cloned into the GitHub App's owner as this repo, or, for a repo already there, adopted as it is.
    clone: boolean;
    into: string;
    installed: boolean;
    installUrl?: string;
  }

  let sources = $state<SourceRow[]>();
  let canAdopt = $state(false);
  let owner = $state('');
  let failed = $state('');
  // svelte-ignore state_referenced_locally
  let report = $state<StepResult>(returned ?? { done: [] });

  async function load() {
    const answer = await get<{ sources: SourceRow[]; canAdopt: boolean; owner: string }>('/admin/api/sources');
    if ('error' in answer) return (failed = answer.error);
    ({ sources, canAdopt, owner } = answer);
  }
  load();

  async function act(s: SourceRow, action: 'update' | 'clone', working: string) {
    report = { done: [working] };
    report = await post(`/admin/api/sources/${s.name}/${action}`, {});
    await load();
  }

  // Adopting: name the upstream, read what adopting makes, then GitHub asks once to make the repo.
  let adopting = $state(false);
  let upstream = $state('');
  let found = $state<Inspected>();

  async function adopt(): Promise<string | void | false> {
    if (!found) {
      const answer = await post<Inspected & StepResult>('/admin/api/sources/inspect', { repo: upstream });
      if (answer.error) return answer.error;
      found = answer;
      return false;
    }
    const answer = await post<StepResult & { authorize?: string }>('/admin/api/sources/adopt', { repo: upstream });
    if (answer.error) return answer.error;
    if (answer.authorize) return void location.assign(answer.authorize);
    report = answer;
    await load();
  }

  let removing = $state<SourceRow>();
  async function submitRemove(): Promise<string | void> {
    const answer = await post(`/admin/api/sources/${removing!.name}/remove`, {});
    if (answer.error) return answer.error;
    report = answer;
    removing = undefined;
    await load();
  }

  const version = (s: SourceRow) => (s.upstream ? `${s.upstream.ref} (${s.upstream.commit.slice(0, 7)})` : '');
  const usedBy = (s: SourceRow) => (s.instance ? 'This instance deploys it' : s.apps.length ? `Used by ${s.apps.join(', ')}` : 'No app uses it yet');
</script>

<Report done={report.done} error={report.error} />

<section class="sd-panel">
  <div class="sd-panel-head head">
    <div>
      <h2 class="sd-panel-title">Sources</h2>
      <p class="sd-panel-sub">The repos the instance's GitHub App manages in {owner || 'its owner'}. An app deploys one; Update brings in its upstream's newer version, and its push deploys every app on it.</p>
    </div>
    {#if canAdopt}<Button variant="primary" size="sm" icon="plus" onclick={() => ((upstream = ''), (found = undefined), (adopting = true))}>Adopt a Source</Button>{/if}
  </div>
  {#if failed}
    <p class="sd-field-error pad">{failed}</p>
  {:else}
    <div class="rows">
      {#each sources ?? [] as s (s.name)}
        <div class="sd-setting">
          <div class="sd-setting-text">
            <span class="sd-setting-label mono">{s.repo}</span>
            <span class="sd-setting-desc">
              {s.upstream ? `Cloned from ${s.upstream.repo}, at ${version(s)}` : 'Adopted as it is'}. {usedBy(s)}.
              {#if !s.installed}The GitHub App is not on it, so pushes do not deploy and Update cannot merge.{/if}
            </span>
          </div>
          <div class="sd-setting-control">
            <div class="row">
              {#if s.instance}<Badge tone="accent">This instance</Badge>{/if}
              {#if s.cloning}
                <Badge tone="danger" dot>Not cloned</Badge>
                {#if canAdopt}<Button size="sm" variant="primary" icon="rotate-ccw" onclick={() => act(s, 'clone', `Cloning ${s.upstream?.repo} into ${s.repo}; this takes a minute.`)}>Clone again</Button>{/if}
              {:else if s.available}
                <Badge tone="info">{s.available.ref} waiting</Badge>
                {#if !s.instance || canAdopt}<Button size="sm" variant="primary" icon="refresh-cw" onclick={() => act(s, 'update', `Merging ${s.upstream?.repo} ${s.available?.ref} into ${s.repo}; this takes a minute.`)}>Update to {s.available.ref}</Button>{/if}
              {/if}
              <Button size="sm" variant="quiet" icon="git-branch" onclick={() => void window.open(`https://github.com/${s.repo}`, '_blank', 'noopener')}>GitHub repo</Button>
              {#if canAdopt && !s.instance}<Button size="sm" variant="danger" icon="trash-2" onclick={() => (removing = s)}>Remove</Button>{/if}
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</section>

{#if adopting}
  <Dialog open title="Adopt a Source" description={`Name a repo with an app in it. One outside ${owner} is cloned into ${owner}, once; one already in ${owner} is adopted as it is.`} icon="git-fork" onclose={() => (adopting = false)} onsubmit={adopt}>
    <Field label="Upstream repo" bind:value={upstream} mono autocomplete="off" placeholder="celsoft-com/pages" oninput={() => (found = undefined)} />
    {#if found}
      <p class="body-sm">{found.repo.owner}/{found.repo.name}: {found.repo.private ? 'private' : 'public'}, default branch {found.repo.defaultBranch}{found.release ? `, latest release ${found.release}` : ''}.</p>
      {#if found.clone}
        <p class="body-sm note">Makes {found.into}, a private clone of {found.repo.owner}/{found.repo.name} at {found.release ?? found.repo.defaultBranch}. GitHub asks you once to let the instance make it as you.</p>
      {:else if found.installed}
        <p class="body-sm note"><span class="ok"><Icon name="check" /></span>The repo is in {owner} with the GitHub App on it, so it is adopted as it is.</p>
      {:else if found.installUrl}
        <p class="body-sm note">The repo is in {owner}; put the GitHub App on it first, then adopt it.</p>
        <div><Button variant="secondary" icon="link" onclick={() => void window.open(found!.installUrl, '_blank', 'noopener')}>Install on this repo</Button></div>
      {/if}
    {/if}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (adopting = false)}>Cancel</Button>
      <Button variant="primary" type="submit">{!found ? 'Read repo' : found.clone ? 'Continue on GitHub' : 'Adopt'}</Button>
    {/snippet}
  </Dialog>
{/if}

{#if removing}
  <Dialog open title={`Remove ${removing.name}`} description={removing.apps.length ? `${removing.apps.join(', ')} ${removing.apps.length === 1 ? 'deploys' : 'deploy'} it; remove ${removing.apps.length === 1 ? 'that app' : 'those apps'} first.` : `The instance stops managing ${removing.repo}. The repo stays on GitHub, where you can delete it.`} icon="trash-2" onclose={() => (removing = undefined)} onsubmit={submitRemove}>
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (removing = undefined)}>Cancel</Button>
      {#if !removing!.apps.length}<Button variant="danger" type="submit">Remove</Button>{/if}
    {/snippet}
  </Dialog>
{/if}

<style>
  .head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); }
  .rows { padding: 0 var(--space-4); }
  .row { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-3); }
  .pad { padding: var(--space-4); margin: 0; }
  .note { margin: 0; color: var(--ink-200); }
  .ok { color: var(--success); }
  p.body-sm { display: flex; gap: var(--space-2); margin: 0; }
</style>
