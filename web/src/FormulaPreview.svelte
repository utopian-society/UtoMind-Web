<script lang="ts">
  import { render } from 'katex';
  import 'katex/dist/katex.min.css';

  let { latex }: { latex: string } = $props();
  let output: HTMLDivElement;

  $effect(() => {
    if (!latex.trim()) {
      output.textContent = '';
      return;
    }
    try {
      // Keep HTML and external-resource commands disabled for stored and typed formulas.
      render(latex, output, { displayMode: true, trust: false, strict: 'ignore', maxExpand: 1_000, maxSize: 20 });
    } catch {
      output.textContent = latex;
    }
  });
</script>

<div class="formula" data-content-formula bind:this={output} hidden={!latex.trim()}></div>

<style>
  .formula { min-width: 0; overflow-x: auto; white-space: pre-wrap; }
</style>
