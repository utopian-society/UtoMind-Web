<script lang="ts">
  import { tick } from 'svelte';
  import FormulaPreview from './FormulaPreview.svelte';
  import {
    findContentBlock, findContentFormula, newContentBlock, newContentText, replaceContentBody, replaceContentFormula, selectedContent,
    type ContentBlock, type ContentBody, type ContentEntry, type ContentFormula, type ContentList, type ContentSelection, type ContentTable,
    type StructuredContent,
  } from './lib/structured-content';

  let { label, content, placeholder, inlineFormulas = false, onedit, onactivate, onmark }: {
    label: string;
    content: StructuredContent;
    placeholder?: string;
    onedit?: (next: StructuredContent) => void;
    inlineFormulas?: boolean;
    onactivate?: (blockId: string, input?: HTMLTextAreaElement) => void;
    onmark?: (selection: ContentSelection) => void;
  } = $props();
  let field: HTMLDivElement;
  let selectionInput: HTMLTextAreaElement | undefined;
  let selectionError = $state('');
  let editingFormulaId = $state<string>();
  let latexInput = $state<HTMLTextAreaElement>();
  const editingFormula = $derived(editingFormulaId ? findContentFormula(content, editingFormulaId) : null);

  function markText() {
    const id = selectionInput?.dataset.contentTextId;
    if (selectionInput && id && field.contains(selectionInput)) {
      const { value: source, selectionStart: start, selectionEnd: end } = selectionInput;
      const selection: ContentSelection = { id, type: 'text', source, start, end };
      if (selectedContent(selection).trim()) {
        selectionError = '';
        onmark?.(selection);
        return;
      }
    }
    selectionError = '請先在單一段落、清單項目或表格儲存格內選取字詞。';
  }

  function replaceBlock(next: ContentBlock) {
    const location = findContentBlock(content, next.id);
    if (location) onedit?.(location.replace([next]));
  }

  function replaceBody(block: ContentBlock, body: ContentBody) {
    replaceBlock(replaceContentBody(block, body));
  }

  async function openFormula(id: string) {
    editingFormulaId = id;
    await tick();
    latexInput?.focus();
  }

  async function closeFormula() {
    const id = editingFormulaId;
    editingFormulaId = undefined;
    await tick();
    field.querySelector<HTMLButtonElement>(`button[data-edit-formula-id="${id}"]`)?.focus();
  }

  function editFormula(change: Partial<Pick<ContentFormula, 'latex' | 'display'>>) {
    if (editingFormula) onedit?.(replaceContentFormula(content, editingFormula, { ...editingFormula.formula, ...change }));
  }

  async function removeFormula() {
    if (!editingFormula) return;
    const body = editingFormula.body;
    onedit?.(replaceContentFormula(content, editingFormula, null));
    editingFormulaId = undefined;
    if (body) {
      await focusText(body.inlines.find((part) => part.type === 'text')?.id ?? body.id);
      return;
    }
    await tick();
    field.querySelector<HTMLTextAreaElement>('textarea[data-content-text-id]')?.focus();
  }

  function markFormula({ id, latex }: Pick<ContentFormula, 'id' | 'latex'>) {
    selectionError = '';
    onmark?.({ id, type: 'formula', source: latex });
  }

  async function focusText(id: string) {
    await tick();
    field.querySelector<HTMLTextAreaElement>(`textarea[data-content-text-id="${id}"]`)?.focus();
  }

  function removeBlock(id: string, siblings: StructuredContent) {
    const location = findContentBlock(content, id);
    if (!location) return;
    if (siblings.length === 1) {
      const paragraph = newContentBlock('paragraph');
      onedit?.(location.replace([paragraph]));
      void focusText(paragraph.id);
    } else {
      onedit?.(location.replace([]));
    }
  }

  function addListItem(block: ContentList) {
    const item = newContentText();
    replaceBlock({ ...block, items: [...block.items, item] });
    void focusText(item.id);
  }

  function addTableRow(block: ContentTable) {
    const row = block.rows[0].map(() => newContentText());
    replaceBlock({ ...block, rows: [...block.rows, row] });
    void focusText(row[0].id);
  }

  function addTableColumn(block: ContentTable) {
    const rows = block.rows.map((row) => [...row, newContentText()]);
    replaceBlock({ ...block, rows });
    void focusText(rows[0][block.rows[0].length].id);
  }
</script>

{#snippet textEditor(name: string, value: string, oninput: (text: string) => void, textId?: string, hint?: string, mixed = false)}
  <textarea
    data-content-text-id={textId}
    class:mixed
    rows={mixed ? 1 : undefined}
    aria-label={name}
    placeholder={hint}
    {value}
    readonly={!onedit}
    onfocus={(event) => {
      if (!onmark) return;
      selectionInput = textId ? event.currentTarget : undefined;
      selectionError = '';
    }}
    oninput={(event) => oninput(event.currentTarget.value)}
  ></textarea>
{/snippet}

{#snippet formulaPreview(formula: ContentFormula)}
  <span class="formula-part" class:own-line={formula.display === 'display'} data-content-formula-id={formula.id}>
    {#if onedit}
      <button type="button" class="formula-button" aria-label="編輯公式" aria-expanded={editingFormulaId === formula.id}
        data-edit-formula-id={formula.id} onclick={() => openFormula(formula.id)}>
        <FormulaPreview latex={formula.latex} displayMode={formula.display === 'display'} />
        {#if !formula.latex.trim()}空白公式{/if}
      </button>
    {:else}
      <FormulaPreview latex={formula.latex} displayMode={formula.display === 'display'} />
      {#if onmark}
        <button type="button" class="edit-control" disabled={!formula.latex.trim()} onclick={() => markFormula(formula)}>標記整個公式</button>
      {/if}
    {/if}
  </span>
{/snippet}

{#snippet textBody(name: string, body: ContentBody, replace: (next: ContentBody) => void, hint?: string)}
  {#if 'inlines' in body}
    <div class="content-text">
      {#each body.inlines as part, index (part.id)}
        {#if part.type === 'text'}
          {#if onedit || onmark}
            {@const run = body.inlines.slice(0, index).filter((entry) => entry.type === 'text').length + 1}
            {@render textEditor(run === 1 ? name : `${name} · 文字段 ${run}`, part.text,
              (text) => replace({ id: body.id, inlines: body.inlines.map((entry) => entry.id === part.id ? { ...part, text } : entry) }),
              part.id, undefined, true)}
          {:else}
            <span data-content-text-id={part.id}>{part.text}</span>
          {/if}
        {:else}
          {@render formulaPreview(part)}
        {/if}
      {/each}
    </div>
  {:else if onedit || onmark}
    {@render textEditor(name, body.text, (text) => replace({ id: body.id, text }), body.id, hint)}
  {:else}
    <span class="content-text" data-content-text-id={body.id}>{body.text}</span>
  {/if}
{/snippet}

{#snippet entryBody(name: string, entry: ContentEntry, block: ContentBlock)}
  {#if 'blocks' in entry}
    <div class="entry-blocks">{@render blockGroup(entry.blocks, name)}</div>
  {:else}
    {@render textBody(name, entry, (next) => replaceBody(block, next))}
  {/if}
{/snippet}

{#snippet blockGroup(blocks: StructuredContent, label: string, placeholder?: string)}
  {#each blocks as block, index (block.id)}
    <div class="content-block" data-content-block-id={block.id} data-content-block-type={block.type}>
      {#if block.type === 'paragraph'}
        {@render textBody(index === 0 ? label : `${label} · 段落 ${index + 1}`, block,
          (next) => replaceBody(block, next), index === 0 ? placeholder : undefined)}
      {:else if block.type === 'formula'}
        {#if onedit && inlineFormulas}
          {@render formulaPreview({ ...block, display: 'display' })}
        {:else}
          {#if onedit}
            {@render textEditor(`${label} · LaTeX ${index + 1}`, block.latex, (latex) => replaceBlock({ ...block, latex }))}
          {/if}
          <FormulaPreview latex={block.latex} />
          {#if onmark}
            <button type="button" class="edit-control add-item" disabled={!block.latex.trim()}
              onclick={() => markFormula(block)}>標記整個公式</button>
          {/if}
        {/if}
      {:else if block.type === 'list'}
        <ul aria-label={`${label} · 清單 ${index + 1}`}>
          {#each block.items as item, itemIndex (item.id)}
            <li data-content-entry-id={item.id}>
              <div class:list-item-editor={onedit || onmark}>
                <div class="list-item-body">{@render entryBody(`清單項目 ${itemIndex + 1}`, item, block)}</div>
                {#if onedit && block.items.length > 1}
                  <button
                    type="button"
                    class="edit-control"
                    aria-label={`移除清單項目 ${itemIndex + 1}`}
                    onclick={() => replaceBlock({ ...block, items: block.items.filter((entry) => entry.id !== item.id) })}
                  >移除項目</button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
        {#if onedit}
          <button type="button" class="edit-control add-item" onclick={() => addListItem(block)}>新增清單項目</button>
        {/if}
      {:else if block.type === 'table'}
        <div class="table-scroll">
          <table aria-label={`${label} · 表格 ${index + 1}`}>
            <tbody>
              {#each block.rows as row, rowIndex (row[0].id)}
                <tr>
                  {#each row as cell, columnIndex (cell.id)}
                    <td data-content-entry-id={cell.id}>
                      {@render entryBody(`第 ${rowIndex + 1} 列第 ${columnIndex + 1} 欄`, cell, block)}
                    </td>
                  {/each}
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#if onedit}
          <div class="table-actions">
            <button type="button" class="edit-control" onclick={() => addTableRow(block)}>新增表格列</button>
            <button type="button" class="edit-control" onclick={() => addTableColumn(block)}>新增表格欄</button>
            <button
              type="button"
              class="edit-control"
              disabled={block.rows.length === 1}
              onclick={() => replaceBlock({ ...block, rows: block.rows.slice(0, -1) })}
            >移除末列</button>
            <button
              type="button"
              class="edit-control"
              disabled={block.rows[0].length === 1}
              onclick={() => replaceBlock({ ...block, rows: block.rows.map((row) => row.slice(0, -1)) })}
            >移除末欄</button>
          </div>
        {/if}
      {/if}
      {#if onedit && (blocks.length > 1 || block.type !== 'paragraph')}
        <button
          type="button"
          class="edit-control remove-block"
          aria-label={`移除區塊 ${index + 1}`}
          onclick={() => removeBlock(block.id, blocks)}
        >移除區塊</button>
      {/if}
    </div>
  {/each}
{/snippet}

<div class="content-field" bind:this={field} onfocusin={(event) => {
  if (!(event.target instanceof Element)) return;
  const block = event.target.closest<HTMLElement>('[data-content-block-id]');
  const id = block?.dataset.contentBlockId;
  if (id) onactivate?.(id, event.target instanceof HTMLTextAreaElement ? event.target : undefined);
}}>
  <div class="content-label">{label}</div>
  {@render blockGroup(content, label, placeholder)}
  {#if onedit && editingFormula}
    <div class="formula-editor" role="group" aria-label="編輯 LaTeX" onfocusin={() => onactivate?.(editingFormula.blockId, latexInput)}>
      <textarea aria-label={`${label} · LaTeX`} data-content-latex-id={editingFormula.formula.id} bind:this={latexInput}
        value={editingFormula.formula.latex} oninput={(event) => editFormula({ latex: event.currentTarget.value })}></textarea>
      <div class="formula-actions">
        <label>公式顯示方式
          <select value={editingFormula.formula.display} onchange={(event) => {
            editFormula({ display: event.currentTarget.value === 'display' ? 'display' : 'inline' });
          }}>
            <option value="inline">行內</option>
            <option value="display">獨佔一行</option>
          </select>
        </label>
        <button type="button" class="edit-control" onclick={closeFormula}>完成公式編輯</button>
        <button type="button" class="edit-control" onclick={removeFormula}>移除公式</button>
      </div>
    </div>
  {/if}
  {#if onmark}
    <button type="button" class="edit-control add-item" onclick={markText}>標記所選字詞</button>
    <div aria-live="polite">{selectionError}</div>
  {/if}
</div>

<style>
  .content-field { display: grid; align-content: start; gap: 0.6rem; min-width: 0; }
  .content-label { display: var(--content-label-display, block); color: var(--ink); font-size: 0.95rem; font-weight: 650; }
  .content-block { display: grid; gap: 0.4rem; min-width: 0; }
  .entry-blocks { display: grid; gap: 0.4rem; min-width: 0; }
  .content-block:not([data-content-block-type='paragraph']) {
    padding: 0.6rem;
    border: 1px solid var(--edge);
    border-radius: 0.6rem;
  }
  .content-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink); }
  .formula-part { display: inline-block; max-width: 100%; vertical-align: middle; }
  .formula-part.own-line { display: block; }
  .formula-button { max-width: 100%; border: 1px solid var(--edge); border-radius: 0.35rem; padding: 0.12rem 0.4rem; color: inherit; background: var(--paper); }
  .formula-part.own-line > .formula-button { display: block; width: 100%; }
  .formula-button:hover, .formula-button[aria-expanded='true'] { border-color: var(--green-ink); }
  .formula-editor { display: grid; gap: 0.4rem; }
  .formula-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
  .edit-control {
    padding: 0.25rem 0.55rem;
    border: 1px solid var(--edge);
    border-radius: 0.45rem;
    color: var(--green-ink);
    background: var(--paper);
    font-size: 0.8rem;
  }
  .edit-control:not(:disabled):hover { border-color: var(--green-ink); }
  .edit-control:disabled { opacity: 0.55; }
  .remove-block { justify-self: end; }
  .add-item { justify-self: start; }

  textarea {
    width: 100%;
    min-height: 7rem;
    resize: vertical;
    padding: 0.7rem;
    color: var(--ink);
    background: var(--content-input-background, #fffaf1);
    border: 1px solid var(--content-input-edge, var(--edge));
    border-radius: 0.5rem;
    line-height: 1.55;
  }

  textarea.mixed {
    display: inline-block; field-sizing: content; width: auto; min-width: 2.5ch; max-width: 100%; min-height: 0;
    padding: 0.15rem 0.3rem; resize: none; vertical-align: middle;
  }
  .formula-editor textarea, [data-content-block-type='formula'] textarea { min-height: 3.2rem; font-family: monospace; }
  ul { margin: 0; padding-inline-start: 1.25rem; }
  li + li { margin-block-start: 0.35rem; }
  .list-item-editor { display: flex; align-items: start; gap: 0.35rem; }
  .list-item-body { flex: 1; min-width: 0; }
  .list-item-editor textarea:not(.mixed) { min-width: 0; min-height: 2.7rem; padding: 0.45rem; }
  .list-item-editor > .edit-control { flex: none; }

  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; }
  td { min-width: 6rem; padding: 0.25rem; border: 1px solid var(--edge); vertical-align: top; }
  td textarea:not(.mixed) { display: block; min-height: 2.7rem; padding: 0.4rem; }
  .table-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; }
</style>
