<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { createNoteAutosave, type SaveStatus } from './lib/autosave';
  import { newCornellRow, type CornellNote } from './lib/cornell';
  import type { NoteRepository } from './lib/notes';

  let { initial, save, onclose }: {
    initial: { id: string; version: number | null; document: CornellNote };
    save: NoteRepository['save'];
    onclose: () => void;
  } = $props();

  const startingPoint = untrack(() => initial);
  let document = $state.raw(startingPoint.document);
  let status = $state<SaveStatus>({ phase: 'idle', version: startingPoint.version });
  let leaving = $state(false);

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

  function editRow(id: string, field: 'cue' | 'recall', value: string) {
    const rows = document.rows.map((row) => row.id === id ? { ...row, [field]: value } : row);
    edit({ ...document, rows });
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

{#snippet textField(label: string, value: string, onedit: (value: string) => void)}
  <label class="field">
    <span>{label}</span>
    <textarea {value} oninput={(event) => onedit(event.currentTarget.value)}></textarea>
  </label>
{/snippet}

<div class="editor">
  {#each document.rows as row, index (row.id)}
    <fieldset class="note-row">
      <legend>筆記列 {index + 1}</legend>
      <div class="columns">
        {@render textField('提示題', row.cue, (text) => editRow(row.id, 'cue', text))}
        {@render textField('回想作答', row.recall, (text) => editRow(row.id, 'recall', text))}
      </div>
    </fieldset>
  {/each}
  <button
    type="button"
    class="secondary-button add-row"
    onclick={() => edit({ ...document, rows: [...document.rows, newCornellRow()] })}
  >新增筆記列</button>
  <div class="summary">
    {@render textField('全篇小結', document.summary, (summary) => edit({ ...document, summary }))}
  </div>
</div>

<style>
  code { display: inline-block; color: var(--muted); margin-top: 0.5rem; }
  .editor { display: grid; gap: 1rem; margin-top: 1.75rem; }
  .save-feedback { display: flex; align-items: center; gap: 0.75rem; }

  .save-feedback span { font-size: 0.9rem; color: var(--green-ink); }
  .save-feedback span.error { color: var(--coral-ink); }

  .note-row, .summary {
    min-width: 0;
    margin: 0;
    padding: 1rem;
    border: 1px solid var(--edge);
    border-radius: 0.85rem;
    background: var(--paper);
  }

  legend { padding-inline: 0.55rem; color: var(--muted); font-size: 0.9rem; }
  .columns { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 7fr); gap: 1rem; }
  .field { display: grid; gap: 0.55rem; color: var(--ink); font-size: 0.95rem; font-weight: 650; }

  textarea {
    width: 100%;
    min-height: 7rem;
    resize: vertical;
    padding: 0.7rem;
    color: var(--ink);
    background: #fffaf1;
    border: 1px solid var(--edge);
    border-radius: 0.5rem;
    font-weight: 400;
    line-height: 1.55;
  }

  .columns .field:first-child textarea { background: #fff5f0; }
  .summary textarea { background: #f3f8ed; }
  .add-row { justify-self: start; }
</style>
