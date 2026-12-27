<!-- The Sources: the repos the instance's GitHub App manages, each cloned from its upstream or adopted as it is. -->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Badge, Button, Dialog, Field, Icon } from './lib/service-dark';
  import Report from './Report.svelte';
  import RunSteps from './RunSteps.svelte';
  import { heard } from './clock.svelte';
  import { active, recent, when } from './runs';
  import { get, LOOKS_MISSED, post, type InstanceRunView, type SourceRow, type StepResult, type UpdateView } from './api';

  let { go, returned }: { go: (path: string) => void; returned?: StepResult & { doing?: { what: string; since: string } } } = $props();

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
  // The last look for the Sources' newer versions, whoever or whatever asked for it.
  let looked = $state<InstanceRunView>();
  let canAdopt = $state(false);
  let owner = $state('');
  let failed = $state('');
  // svelte-ignore state_referenced_locally
  let report = $state<NonNullable<typeof returned>>(returned ?? { done: [] });

  async function load() {
    const answer = await get<{ sources: SourceRow[]; look?: InstanceRunView; canAdopt: boolean; owner: string; now: string }>('/admin/api/sources');
    if ('error' in answer) {
      if (!sources || !unanswered(answer)) return (failed = answer.error);
      clearTimeout(timer);
      timer = setTimeout(load, 3000);
      return;
    }
    failed = '';
    missed = 0;
    heard(answer.now);
    ({ sources, look: looked, canAdopt, owner } = answer);
    follow();
  }
  load();

  // Opening the page looks for newer versions, or shares a look just made; the button always looks again.
  let refusedLook = $state('');
  async function lookAgain(recent = false) {
    refusedLook = (await post('/admin/api/look', { recent })).error ?? '';
    await load();
  }
  lookAgain(true);

  // While an update or a look is queued or running, its steps appear as they happen, whoever started it.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;
  // Looks gone unanswered in a row, as for a moment while the instance restarts.
  let missed = $state(0);
  // Whether to look again after this answer, which a lasting one, or too many, is not.
  const unanswered = (answer: { passing?: boolean }) => !gone && Boolean(answer.passing) && ++missed < LOOKS_MISSED;
  function follow() {
    clearTimeout(timer);
    if (!gone && (active(looked) || sources?.some((s) => active(s.last)))) timer = setTimeout(poll, 3000);
  }
  async function poll() {
    let ended = false;
    let answered = true;
    if (active(looked)) {
      const answer = await get<{ runs: InstanceRunView[]; now: string }>('/admin/api/look');
      if ('error' in answer) {
        if (!unanswered(answer)) return (failed = answer.error);
        answered = false;
      } else {
        heard(answer.now);
        looked = answer.runs[0];
        ended = !active(looked);
      }
    }
    for (const s of sources!.filter((s) => active(s.last))) {
      const answer = await get<{ runs: UpdateView[]; now: string }>(`/admin/api/sources/${s.name}`);
      if ('error' in answer) {
        if (!unanswered(answer)) return (failed = answer.error);
        answered = false;
        continue;
      }
      heard(answer.now);
      s.last = answer.runs[0];
      if (!active(s.last)) {
        ended = true;
        if (s.instance && s.last?.state === 'done') restarted = true;
      }
    }
    if (answered) missed = 0;
    if (ended) return load();
    follow();
  }
  onDestroy(() => ((gone = true), clearTimeout(timer)));
  // The instance moved to a new version under this page, whose own code is still the old one's.
  let restarted = $state(false);

  // What stopped a click before its run, shown on the row it was on.
  let refused = $state<{ name: string; error: string }>();
  async function update(s: SourceRow) {
    refused = undefined;
    const answer = await post(`/admin/api/sources/${s.name}/update`, {});
    if (answer.error) refused = { name: s.name, error: answer.error };
    await load();
  }

  async function clone(s: SourceRow) {
    refused = undefined;
    const answer = await post(`/admin/api/sources/${s.name}/clone`, {});
    if (answer.error) refused = { name: s.name, error: answer.error };
    await load();
  }

  // Merged, but not everything runs it: updating again takes it from there.
  const unfinished = (s: SourceRow) => !s.available && s.last?.state === 'failed' && (s.last.commit || s.last.again);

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

<Report done={report.done} doing={report.doing} error={report.error} />

<section class="sd-panel">
  <div class="sd-panel-head head">
    <div>
      <h2 class="sd-panel-title">Sources</h2>
      <p class="sd-panel-sub">The repos the instance's GitHub App manages in {owner || 'its owner'}. An app deploys one; Update brings in its upstream's newer version, and its push deploys every app on it.</p>
    </div>
    {#if canAdopt}<Button variant="primary" size="sm" icon="plus" onclick={() => ((upstream = ''), (found = undefined), (adopting = true))}>Adopt a Source</Button>{/if}
  </div>
  {#if !failed && sources}
    <div class="look">
      {#snippet again()}{#if !active(looked)}<Button size="sm" variant="quiet" icon="refresh-cw" onclick={() => lookAgain()}>Look again</Button>{/if}{/snippet}
      {#if looked && looked.state !== 'done'}
        <RunSteps run={looked} actions={again} />
      {:else}
        <div class="row left"><span class="body-sm dim">{looked ? `Last looked for newer versions ${when(looked.finishedAt)}.` : 'Not looked for newer versions yet.'}</span>{@render again()}</div>
      {/if}
      <Report error={refusedLook} />
    </div>
  {/if}
  {#if failed}
    <p class="sd-field-error pad">{failed}</p>
  {:else}
    <div class="rows">
      {#each sources ?? [] as s (s.name)}
        <div class="source">
        <div class="sd-setting setting">
          <div class="sd-setting-text">
            <span class="sd-setting-label mono">{s.repo}</span>
            <span class="sd-setting-desc">
              {s.upstream ? `${s.cloning ? 'To be cloned' : 'Cloned'} from ${s.upstream.repo}, at ${version(s)}` : 'Adopted as it is'}. {usedBy(s)}.
              {#if !s.installed}The GitHub App is not on it, so pushes do not deploy and Update cannot merge.{/if}
            </span>
          </div>
          <div class="sd-setting-control">
            <div class="row">
              {#if s.instance}<Badge tone="accent">This instance</Badge>{/if}
              {#if s.cloning && active(s.last)}
                <Badge tone="accent" dot>Cloning</Badge>
              {:else if s.cloning}
                <Badge tone="danger" dot>Not cloned</Badge>
                {#if canAdopt}<Button size="sm" variant="primary" icon="rotate-ccw" onclick={() => clone(s)}>Clone again</Button>{/if}
              {:else if active(s.last)}
                <Badge tone="accent" dot>Updating{s.last?.ref ? ` to ${s.last.ref}` : ''}</Badge>
              {:else if s.available}
                <Badge tone="info">{s.available.ref} waiting</Badge>
                {#if !s.instance || canAdopt}<Button size="sm" variant="primary" icon="refresh-cw" onclick={() => update(s)}>Update to {s.available.ref}</Button>{/if}
              {:else if unfinished(s)}
                {#if !s.instance || canAdopt}<Button size="sm" variant="primary" icon="refresh-cw" onclick={() => update(s)}>Try again</Button>{/if}
              {:else if !s.instance && s.last?.state === 'stopped' && s.last.commit}
                <Button size="sm" icon="refresh-cw" onclick={() => update(s)}>Deploy what was merged</Button>
              {/if}
              <Button size="sm" variant="quiet" icon="git-branch" onclick={() => void window.open(`https://github.com/${s.repo}`, '_blank', 'noopener')}>GitHub repo</Button>
              {#if canAdopt && !s.instance}<Button size="sm" variant="danger" icon="trash-2" onclick={() => (removing = s)}>Remove</Button>{/if}
            </div>
          </div>
        </div>
        {#if refused?.name === s.name}<Report error={refused.error} />{/if}
        {#if s.last && recent(s.last)}
          {@const last = s.last}
          <div class="update">
            <RunSteps run={last} mayStop={!s.instance || canAdopt}>
              {#snippet actions()}
                {#if last.link}<Button size="sm" variant="quiet" icon="link" onclick={() => void window.open(last.link!.url, '_blank', 'noopener')}>{last.link.label}</Button>{/if}
                {#if s.instance && restarted}<Button size="sm" icon="refresh-cw" onclick={() => location.reload()}>Reload for its new pages</Button>{/if}
              {/snippet}
            </RunSteps>
            {#if missed && active(last)}<p class="body-sm dim">The instance did not answer just now; asking again.</p>{/if}
            {#each last.deploys ?? [] as d (`${d.app}/${d.pr ?? ''}`)}
              {@const name = d.pr === undefined ? d.app : `${d.app}, preview ${d.pr}`}
              {#snippet open()}<Button size="sm" variant="quiet" icon="box" onclick={() => go(`/admin/apps/${d.app}`)}>App page</Button>{/snippet}
              <div class="deploy">
                {#if d.run}
                  <RunSteps run={d.run} {name} actions={open} />
                {:else}
                  <div class="row left"><span class="mono-sm">{name}</span><span class="body-sm dim">{active(last) ? 'Not started yet.' : 'Its run is on its page.'}</span>{@render open()}</div>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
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
  .look { padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--line-100); }
  .rows { padding: 0 var(--space-4); }
  .row { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-3); }
  .left { justify-content: flex-start; }
  .source { border-bottom: 1px solid var(--line-100); }
  .source:last-child { border-bottom: 0; }
  .source > .setting { border-bottom: 0; }
  .update { display: flex; flex-direction: column; gap: var(--space-4); padding: 0 0 var(--space-4); }
  .deploy { padding-left: var(--space-4); border-left: 1px solid var(--line-100); }
  .dim { margin: 0; color: var(--ink-300); }
  .pad { padding: var(--space-4); margin: 0; }
  .note { margin: 0; color: var(--ink-200); }
  .ok { color: var(--success); }
  p.body-sm { display: flex; gap: var(--space-2); margin: 0; }
  /* Under its text once the row stacks, as the kit's rows do. */
  @container sd-settings-main (max-width: 600px) {
    .row { justify-content: flex-start; }
  }
</style>
