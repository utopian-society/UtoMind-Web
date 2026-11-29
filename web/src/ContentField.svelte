<script lang="ts">
  import { tick } from 'svelte';
  import FormulaPreview from './FormulaPreview.svelte';
  import {
    newContentBlock, newContentText, selectedContent, type ContentBlock, type ContentList, type ContentSelection,
    type ContentTable, type StructuredContent,
  } from './lib/structured-content';

  let { label, content, placeholder, onedit, onactivate, onmark }: {
    label: string;
    content: StructuredContent;
    placeholder?: string;
    onedit?: (next: StructuredContent) => void;
    onactivate?: (blockId: string) => void;
    onmark?: (selection: ContentSelection) => void;
  } = $props();
  let field: HTMLDivElement;
  let selectionInput: HTMLTextAreaElement | undefined;
  let selectionError = $state('');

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
    onedit?.(content.map((block) => block.id === next.id ? next : block));
  }

  async function focusText(id: string) {
    await tick();
    field.querySelector<HTMLTextAreaElement>(`textarea[data-content-text-id="${id}"]`)?.focus();
  }

  function removeBlock(id: string) {
    const remaining = content.filter((block) => block.id !== id);
    if (remaining.length > 0) {
      onedit?.(remaining);
    } else {
      const paragraph = newContentBlock('paragraph');
      onedit?.([paragraph]);
      void focusText(paragraph.id);
    }
  }

  function addListItem(block: ContentList) {
    const item = newContentText();
    replaceBlock({ ...block, items: [...block.items, item] });
    void focusText(item.id);
  }

  function editCell(block: ContentTable, rowIndex: number, cellId: string, text: string) {
    const rows = block.rows.map((row, index) => index === rowIndex
      ? row.map((cell) => cell.id === cellId ? { ...cell, text } : cell)
      : row);
    replaceBlock({ ...block, rows });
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

{#snippet textEditor(name: string, value: string, oninput: (text: string) => void, textId?: string, hint?: string)}
  <textarea
    data-content-text-id={textId}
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

<div class="content-field" bind:this={field}>
  <div class="content-label">{label}</div>
  {#each content as block, index (block.id)}
    <div class="content-block" data-content-block-id={block.id} data-content-block-type={block.type} onfocusin={() => onactivate?.(block.id)}>
      {#if block.type === 'paragraph'}
        {#if onedit || onmark}
          {@render textEditor(index === 0 ? label : `${label} · 段落 ${index + 1}`, block.text,
            (text) => replaceBlock({ ...block, text }), block.id, index === 0 ? placeholder : undefined)}
        {:else}
          <p class="content-text" data-content-text-id={block.id}>{block.text}</p>
        {/if}
      {:else if block.type === 'formula'}
        {#if onedit}
          {@render textEditor(`${label} · LaTeX ${index + 1}`, block.latex, (latex) => replaceBlock({ ...block, latex }))}
        {/if}
        <FormulaPreview latex={block.latex} />
        {#if onmark}
          <button
            type="button"
            class="edit-control add-item"
            disabled={!block.latex.trim()}
            onclick={() => {
              selectionError = '';
              onmark?.({ id: block.id, type: 'formula', source: block.latex });
            }}
          >標記整個公式</button>
        {/if}
      {:else if block.type === 'list'}
        <ul aria-label={`${label} · 清單 ${index + 1}`}>
          {#each block.items as item, itemIndex (item.id)}
            <li>
              {#if onedit || onmark}
                <div class="list-item-editor">
                  {@render textEditor(`清單項目 ${itemIndex + 1}`, item.text, (text) => replaceBlock({
                    ...block, items: block.items.map((entry) => entry.id === item.id ? { ...entry, text } : entry),
                  }), item.id)}
                  {#if onedit && block.items.length > 1}
                    <button
                      type="button"
                      class="edit-control"
                      aria-label={`移除清單項目 ${itemIndex + 1}`}
                      onclick={() => replaceBlock({ ...block, items: block.items.filter((entry) => entry.id !== item.id) })}
                    >移除項目</button>
                  {/if}
                </div>
              {:else}
                <span class="content-text" data-content-text-id={item.id}>{item.text}</span>
              {/if}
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
                    <td>
                      {#if onedit || onmark}
                        {@render textEditor(`第 ${rowIndex + 1} 列第 ${columnIndex + 1} 欄`, cell.text, (text) => editCell(block, rowIndex, cell.id, text), cell.id)}
                      {:else}
                        <span class="content-text" data-content-text-id={cell.id}>{cell.text}</span>
                      {/if}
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
      {#if onedit && (content.length > 1 || block.type !== 'paragraph')}
        <button
          type="button"
          class="edit-control remove-block"
          aria-label={`移除區塊 ${index + 1}`}
          onclick={() => removeBlock(block.id)}
        >移除區塊</button>
      {/if}
    </div>
  {/each}
  {#if onmark}
    <button type="button" class="edit-control add-item" onclick={markText}>標記所選字詞</button>
    <div aria-live="polite">{selectionError}</div>
  {/if}
</div>

<style>
  .content-field { display: grid; align-content: start; gap: 0.6rem; min-width: 0; }
  .content-label { display: var(--content-label-display, block); color: var(--ink); font-size: 0.95rem; font-weight: 650; }
  .content-block { display: grid; gap: 0.4rem; min-width: 0; }
  .content-block:not([data-content-block-type='paragraph']) {
    padding: 0.6rem;
    border: 1px solid var(--edge);
    border-radius: 0.6rem;
  }
  .content-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink); }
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

  [data-content-block-type='formula'] textarea { min-height: 3.2rem; font-family: monospace; }
  ul { margin: 0; padding-inline-start: 1.25rem; }
  li + li { margin-block-start: 0.35rem; }
  .list-item-editor { display: flex; align-items: start; gap: 0.35rem; }
  .list-item-editor textarea { min-width: 0; min-height: 2.7rem; padding: 0.45rem; }
  .list-item-editor button { flex: none; }

  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; }
  td { min-width: 6rem; padding: 0.25rem; border: 1px solid var(--edge); vertical-align: top; }
  td textarea { display: block; min-height: 2.7rem; padding: 0.4rem; }
  .table-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; }
</style>
