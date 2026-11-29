<script lang="ts">
  import { tick } from 'svelte';
  import ContentField from './ContentField.svelte';
  import FormulaPreview from './FormulaPreview.svelte';
  import LatexPalette from './LatexPalette.svelte';
  import type { CornellRow } from './lib/cornell';
  import { unresolvedCorrections } from './lib/cornell-review';
  import { insertLatexChoice, type LatexChoice } from './lib/latex';
  import { selectedContent, type ContentSelection } from './lib/structured-content';

  let { row, unresolved, onedit }: {
    row: CornellRow;
    unresolved: ReadonlySet<string>;
    onedit?: (next: CornellRow) => void;
  } = $props();

  let panel = $state<HTMLDivElement>();
  let guide = $state<HTMLDivElement>();
  let notice = $state('');
  let reselectId = $state<string | null>(null);
  const reselecting = $derived(row.corrections.find(({ id }) => id === reselectId));

  async function applySelection(selection: ContentSelection | null) {
    if (!onedit) return;
    const existing = selection ? reselecting : undefined;
    const correction = existing ? { ...existing, selection } : { id: crypto.randomUUID(), selection, text: '' };
    const corrections = existing
      ? row.corrections.map((entry) => entry.id === existing.id ? correction : entry)
      : [...row.corrections, correction];
    const next = { ...row, corrections };
    if (selection && unresolvedCorrections(next).has(correction.id)) {
      notice = '選取已與其他勘誤重疊，或原文已變動。請重新選取。';
      return;
    }
    notice = '';
    if (existing) reselectId = null;
    onedit(next);
    await tick();
    panel?.querySelector<HTMLTextAreaElement>(`[data-correction-id="${correction.id}"] textarea`)?.focus();
  }

  async function startReselecting(id: string) {
    reselectId = id;
    notice = '';
    await tick();
    guide?.focus();
  }

  function removeCorrection(id: string) {
    if (reselectId === id) reselectId = null;
    notice = '';
    onedit?.({ ...row, corrections: row.corrections.filter((entry) => entry.id !== id) });
  }

  function editCorrection(id: string, text: string) {
    const corrections = row.corrections.map((entry) => entry.id === id ? { ...entry, text } : entry);
    onedit?.({ ...row, corrections });
  }

  async function addCorrectionSymbol(id: string, latex: string, choice: LatexChoice) {
    const input = panel?.querySelector<HTMLTextAreaElement>(`[data-correction-id="${id}"] textarea`);
    const next = insertLatexChoice(latex, choice, input);
    editCorrection(id, next.latex);
    await tick();
    input?.focus();
    input?.setSelectionRange(next.start, next.end);
  }
</script>

{#if onedit && reselecting?.selection}
  <div class="reselect" tabindex="-1" bind:this={guide}>
    <p>正在重新選取「<mark>{selectedContent(reselecting.selection)}</mark>」。在下方選取字詞並標記，或標記整個公式。</p>
    <button type="button" class="secondary-button" onclick={() => { reselectId = null; notice = ''; }}>取消重新選取</button>
  </div>
{/if}
<ContentField label="回想作答" content={row.recall} onmark={onedit ? applySelection : undefined} />
{#if onedit || row.corrections.length > 0}
<div class="review" bind:this={panel}>
  <h3>勘誤</h3>
  {#if onedit}
    <p>選取上方原作答的字詞或標記整個公式，再寫下更正。也可直接為本列補漏。</p>
    <button type="button" class="secondary-button" onclick={() => applySelection(null)}>新增補漏</button>
    <div class="review-notice" aria-live="polite">{notice}</div>
  {/if}
  {#each row.corrections as correction (correction.id)}
    <fieldset class="correction" data-correction-id={correction.id}>
      <legend>{#if !correction.selection}補漏{:else if correction.selection.type === 'formula'}更正公式{:else}更正{/if}</legend>
      {#if correction.selection}
        <p>原文：<mark>{selectedContent(correction.selection)}</mark></p>
      {/if}
      {#if unresolved.has(correction.id)}
        <p class="review-notice">找不到勘誤對應的原文。請重新選取或移除。</p>
      {/if}
      {#if onedit}
        <label>
          {#if !correction.selection}補漏內容{:else if correction.selection.type === 'formula'}更正公式（LaTeX）{:else}更正文字{/if}
          <textarea value={correction.text} oninput={(event) => editCorrection(correction.id, event.currentTarget.value)}></textarea>
        </label>
        {#if correction.selection?.type === 'formula'}
          <LatexPalette label="插入 LaTeX 符號" onpick={(choice) => addCorrectionSymbol(correction.id, correction.text, choice)} />
        {/if}
        <div class="correction-actions">
          {#if unresolved.has(correction.id)}
            <button type="button" class="secondary-button" onclick={() => startReselecting(correction.id)}>重新選取</button>
          {/if}
          <button type="button" class="secondary-button" onclick={() => removeCorrection(correction.id)}>移除勘誤</button>
        </div>
      {:else if correction.selection?.type !== 'formula'}
        <p class="correction-text">{correction.text}</p>
      {/if}
      {#if correction.selection?.type === 'formula'}<FormulaPreview latex={correction.text} />{/if}
    </fieldset>
  {/each}
</div>
{/if}

<style>
  .review { margin-block-start: 0.75rem; display: grid; gap: 0.5rem; }
  .review button { justify-self: start; }
  .review-notice { color: var(--coral-ink); font-size: 0.9rem; }
  .reselect { margin-block-end: 0.75rem; padding: 0.6rem; border-radius: 0.55rem; background: var(--coral-soft); }
  .reselect button { margin-block-start: 0.35rem; }
  h3, p { margin: 0; }
  h3 { font-size: 0.95rem; }
  p { font-size: 0.9rem; }
  .correction-text { white-space: pre-wrap; overflow-wrap: anywhere; }
  mark { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--coral-soft); color: var(--coral-ink); }
  .correction { display: grid; gap: 0.5rem; min-width: 0; margin: 0; border: 1px solid var(--edge); border-radius: 0.55rem; }
  .correction-actions { display: flex; flex-wrap: wrap; gap: 0.45rem; }
  .correction-actions button { font-size: 0.85rem; }
  .correction label { display: grid; gap: 0.35rem; font-size: 0.9rem; }
  textarea {
    width: 100%;
    min-height: 4rem;
    resize: vertical;
    padding: 0.55rem;
    border: 1px solid var(--edge);
    border-radius: 0.5rem;
    color: var(--ink);
    background: #fffaf1;
  }
</style>
