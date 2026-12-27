<!-- What started a run, linked where there is something to open: another run, or a push or pull request on GitHub. -->
<script lang="ts">
  import type { AnyRun } from './api';
  import { runPath } from './runs';

  let { run }: { run: AnyRun } = $props();
  const cause = $derived(run.cause);
</script>

{#if cause?.run}<a href={runPath(cause.run)}>{cause.what}</a>{:else if cause?.url}<a href={cause.url} target="_blank" rel="noopener">{cause.what}</a>{:else}{cause?.what ?? (run.by === 'the instance' ? 'the instance, on its schedule' : run.by)}{/if}

<style>
  a { color: inherit; }
</style>
