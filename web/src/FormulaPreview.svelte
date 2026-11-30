<script lang="ts">
  import { render } from 'katex';
  import 'katex/dist/katex.min.css';

  let { latex, displayMode = true }: { latex: string; displayMode?: boolean } = $props();
  let output: HTMLSpanElement;

  $effect(() => {
    if (!latex.trim()) {
      output.textContent = '';
      return;
    }
    try {
      // Keep HTML and external-resource commands disabled for stored and typed formulas.
      render(latex, output, { displayMode, trust: false, strict: 'ignore', maxExpand: 1_000, maxSize: 20 });
    } catch {
      output.textContent = latex;
    }
  });
</script>

<span class="formula" class:display={displayMode} data-content-formula bind:this={output} hidden={!latex.trim()}></span>

<style>
  .formula:not([hidden]) { display: inline-block; max-width: 100%; overflow-x: auto; white-space: pre-wrap; vertical-align: middle; }
  .formula.display:not([hidden]) { display: block; min-width: 0; }
</style>
