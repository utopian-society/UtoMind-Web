<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import ContentField from './ContentField.svelte';
  import ContentToolbar from './ContentToolbar.svelte';
  import { createNoteAutosave, type SaveStatus } from './lib/autosave';
  import { newCornellRow, type CornellNote } from './lib/cornell';
  import type { NoteRepository } from './lib/notes';
  import { newContentBlock, type ContentBlockType, type StructuredContent } from './lib/structured-content';

  let { initial, save, onclose }: {
    initial: { id: string; version: number | null; document: CornellNote };
    save: NoteRepository['save'];
    onclose: () => void;
  } = $props();

  const startingPoint = untrack(() => initial);
  let document = $state.raw(startingPoint.document);
  let status = $state<SaveStatus>({ phase: 'idle', version: startingPoint.version });
  let leaving = $state(false);

  type ContentFieldAddress = { rowId: string; field: 'cue' | 'recall' } | { field: 'summary' };
  const fieldLabels = { cue: '提示題', recall: '回想作答', summary: '全篇小結' };
  let target = $state<ContentFieldAddress & { blockId?: string }>({ rowId: startingPoint.document.rows[0].id, field: 'recall' });
  let targetLabel = $derived.by(() => {
    const address = target;
    const label = fieldLabels[address.field];
    if (address.field === 'summary') return label;
    const rowNumber = document.rows.findIndex((row) => row.id === address.rowId) + 1;
    return `筆記列 ${rowNumber} · ${label}`;
  });
  let editor: HTMLDivElement;

  const autosave = createNoteAutosave(startingPoint.version, (snapshot) => save(startingPoint.id, snapshot), (next) => {
    status = next;
  });
  onDestroy(autosave.dispose);

  $effect(() => {
    if (status.phase === 'idle') return;
    function warnAboutDraft(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', warnAboutDraft);
    return () => window.removeEventListener('beforeunload', warnAboutDraft);
  });

  function edit(next: CornellNote) {
    document = next;
    autosave.edit(next);
  }

  function editField(address: ContentFieldAddress, content: StructuredContent) {
    if (address.field === 'summary') {
      edit({ ...document, summary: content });
    } else {
      const rows = document.rows.map((row) => row.id === address.rowId ? { ...row, [address.field]: content } : row);
      edit({ ...document, rows });
    }
  }

  async function insertBlock(type: ContentBlockType) {
    const address = target;
    const content = address.field === 'summary'
      ? document.summary
      : document.rows.find((row) => row.id === address.rowId)?.[address.field];
    if (!content) return;

    const block = newContentBlock(type);
    const previous = content.findIndex(({ id }) => id === address.blockId);
    const index = previous === -1 ? content.length : previous + 1;
    editField(address, [...content.slice(0, index), block, ...content.slice(index)]);
    await tick();
    editor.querySelector<HTMLTextAreaElement>(`[data-content-block-id="${block.id}"] textarea`)?.focus();
  }

  async function close() {
    leaving = true;
    const saved = await autosave.flush();
    leaving = false;
    if (saved) onclose();
  }
</script>

<button type="button" class="back-link" onclick={close} disabled={leaving}>← 返回筆記列表</button>
<header class="section-header">
  <div>
    <p class="eyebrow">知識學習</p>
    <h1>Cornell 筆記</h1>
    <code>{startingPoint.id.slice(0, 8)}</code>
  </div>
  <div class="save-feedback">
    <span class:error={status.phase === 'error'} role="status">
      {#if status.phase === 'error'}無法儲存，未儲存草稿仍在這裡。
      {:else if status.phase === 'saving'}儲存中…
      {:else if status.phase === 'pending'}等待自動儲存
      {:else if status.version !== null}已儲存 · 版本 {status.version}
      {:else}尚未儲存{/if}
    </span>
    {#if status.phase === 'error'}
      <button type="button" class="secondary-button" onclick={() => autosave.flush()}>重試儲存</button>
    {/if}
  </div>
</header>

{#snippet noteField(address: ContentFieldAddress, content: StructuredContent)}
  <div data-note-field={address.field}>
    <ContentField
      label={fieldLabels[address.field]}
      {content}
      onedit={(next) => editField(address, next)}
      onactivate={(blockId) => target = { ...address, blockId }}
    />
  </div>
{/snippet}

<div class="editor" bind:this={editor}>
  <ContentToolbar target={targetLabel} oninsert={insertBlock} />
  {#each document.rows as row, index (row.id)}
    <fieldset class="note-row" data-note-row-id={row.id}>
      <legend>筆記列 {index + 1}</legend>
      <div class="columns">
        {@render noteField({ rowId: row.id, field: 'cue' }, row.cue)}
        {@render noteField({ rowId: row.id, field: 'recall' }, row.recall)}
      </div>
    </fieldset>
  {/each}
  <button
    type="button"
    class="secondary-button add-row"
    onclick={() => edit({ ...document, rows: [...document.rows, newCornellRow()] })}
  >新增筆記列</button>
  {@render noteField({ field: 'summary' }, document.summary)}
</div>

<style>
  code { display: inline-block; color: var(--muted); margin-top: 0.5rem; }
  .editor { display: grid; gap: 1rem; margin-top: 1.75rem; }
  .save-feedback { display: flex; align-items: center; gap: 0.75rem; }

  .save-feedback span { font-size: 0.9rem; color: var(--green-ink); }
  .save-feedback span.error { color: var(--coral-ink); }

  .note-row, [data-note-field='summary'] {
    min-width: 0;
    margin: 0;
    padding: 1rem;
    border: 1px solid var(--edge);
    border-radius: 0.85rem;
    background: var(--paper);
  }

  legend { padding-inline: 0.55rem; color: var(--muted); font-size: 0.9rem; }
  .columns { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 7fr); gap: 1rem; }
  [data-note-field='cue'] { --content-input-background: #fff5f0; }
  [data-note-field='summary'] { --content-input-background: #f3f8ed; }
  .add-row { justify-self: start; }
</style>
