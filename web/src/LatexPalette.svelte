<script lang="ts">
  import { latexGroups, type LatexChoice } from './lib/latex';

  let { label = '插入 LaTeX', onpick, onblank }: {
    label?: string;
    onpick: (choice: LatexChoice) => void;
    onblank?: () => void;
  } = $props();
  let open = $state(false);
  let palette: HTMLDivElement;
  let toggle: HTMLButtonElement;

  function pick(choice: LatexChoice) {
    open = false;
    onpick(choice);
  }

  function pickBlank() {
    open = false;
    onblank?.();
  }
</script>

<svelte:window onkeydown={(event) => {
  if (open && event.key === 'Escape') {
    open = false;
    toggle.focus();
  }
}} />

<div class="palette" bind:this={palette} onfocusout={(event) => {
  if (!(event.relatedTarget instanceof Node) || !palette.contains(event.relatedTarget)) open = false;
}}>
  <button class="secondary-button" type="button" aria-expanded={open} bind:this={toggle} onclick={() => open = !open}>
    {label} <span aria-hidden="true">▾</span>
  </button>
  {#if open}
    <div class="symbols" role="group" aria-label="LaTeX 符號表">
      <p>點選符號或範本，公式預覽會隨之更新。</p>
      {#each latexGroups as group (group.label)}
        <div class="symbol-section" role="group" aria-label={group.label}>
          <strong>{group.label}</strong>
          <div class="symbol-grid">
            {#each group.choices as choice (choice.label)}
              <button type="button" aria-label={choice.label} title={choice.label} onclick={() => pick(choice)}>{choice.symbol}</button>
            {/each}
          </div>
        </div>
      {/each}
      {#if onblank}<button class="blank" type="button" onclick={pickBlank}>空白公式</button>{/if}
    </div>
  {/if}
</div>

<style>
  .palette { position: relative; width: fit-content; }
  .symbols {
    position: absolute;
    z-index: 2;
    top: calc(100% + 0.35rem);
    inset-inline-start: 0;
    display: grid;
    gap: 0.65rem;
    width: min(26rem, 80vw);
    max-height: min(27rem, 62vh);
    overflow: auto;
    padding: 0.85rem;
    border: 1px solid var(--edge);
    border-radius: 0.75rem;
    background: var(--paper);
    box-shadow: 0 0.65rem 1.5rem #392f2a22;
  }
  .symbols p { margin: 0; font-size: 0.88rem; }
  .symbol-section { display: grid; gap: 0.35rem; font-size: 0.85rem; }
  .symbol-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 0.3rem; }
  .symbol-grid button, .blank {
    min-height: 2rem;
    border: 1px solid var(--edge);
    border-radius: 0.4rem;
    background: #fffaf4;
    color: var(--ink);
  }
  .symbol-grid button { font-size: 1.05rem; }
  .symbol-grid button:hover, .blank:hover { background: var(--coral-green); }
  .blank { justify-self: start; padding-inline: 0.6rem; font-size: 0.85rem; }
</style>
