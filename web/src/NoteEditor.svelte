<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from 'svelte';
  import ContentField from './ContentField.svelte';
  import ContentToolbar from './ContentToolbar.svelte';
  import RecallReview from './RecallReview.svelte';
  import { createNoteAutosave, type SaveStatus } from './lib/autosave';
  import { newCornellRow, type CornellNote, type CornellRow } from './lib/cornell';
  import { confirmCornellNote, reviewCornellNote, reviseCornellNote } from './lib/cornell-review';
  import { NotesRequestError, type NoteRepository } from './lib/notes';
  import { newContentBlock, type ContentBlockType, type StructuredContent } from './lib/structured-content';

  let { initial, save, remove, onclose, cardGeneration }: {
    initial: { id: string; version: number | null; document: CornellNote };
    save: NoteRepository['save'];
    remove: NoteRepository['remove'];
    onclose: () => void;
    cardGeneration?: Snippet<[string]>;
  } = $props();

  const startingPoint = untrack(() => initial);
  let document = $state.raw(startingPoint.document);
  let status = $state<SaveStatus>({ phase: 'idle', version: startingPoint.version });
  let leaving = $state(false);
  let confirming = $state(false);
  let deleting = $state(false);
  let deletionError = $state('');
  let wasCompleted = $state(startingPoint.document.confirmation !== null);
  const review = $derived(reviewCornellNote(document));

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
    document = reviseCornellNote(document, next);
    autosave.edit(document);
  }

  async function confirm() {
    const snapshot = document;
    confirming = true;
    try {
      const completed = await confirmCornellNote(snapshot);
      if (!completed || document !== snapshot) return;
      wasCompleted = true;
      document = completed;
      autosave.edit(completed);
      await autosave.flush();
    } finally {
      confirming = false;
    }
  }

  function editField(address: ContentFieldAddress, content: StructuredContent) {
    if (address.field === 'summary') {
      edit({ ...document, summary: content });
    } else {
      const rows = document.rows.map((row) => row.id === address.rowId ? { ...row, [address.field]: content } : row);
      edit({ ...document, rows });
    }
  }

  function editRow(next: CornellRow) {
    edit({ ...document, rows: document.rows.map((row) => row.id === next.id ? next : row) });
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

  async function deleteNote() {
    const { phase, version } = status;
    if (phase !== 'idle' || version === null || leaving || confirming || deleting) return;
    if (!window.confirm('確定刪除這份筆記？已認收的卡片和複習進度會保留。')) return;
    deleting = true;
    deletionError = '';
    try {
      await remove({ id: startingPoint.id, version });
      onclose();
    } catch (error) {
      deletionError = error instanceof NotesRequestError && error.status === 409
        ? '筆記已變更或刪除。請返回列表重新確認。'
        : '無法刪除筆記，請重試。';
    } finally {
      deleting = false;
    }
  }
</script>

<button type="button" class="back-link" onclick={close} disabled={leaving || confirming || deleting}>← 返回筆記列表</button>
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
    {#if status.version !== null}
      <button
        type="button"
        class="secondary-button delete-note"
        onclick={deleteNote}
        disabled={status.phase !== 'idle' || leaving || confirming || deleting}
      >刪除筆記</button>
    {/if}
  </div>
</header>
{#if deletionError}<p role="alert" class="delete-note">{deletionError}</p>{/if}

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

<div class="editor" bind:this={editor} inert={deleting}>
  <ContentToolbar target={targetLabel} oninsert={insertBlock} />
  <ol class="learning-guide" aria-label="筆記引導">
    <li><strong>寫提示題</strong> 想一個值得回想的問題。</li>
    <li><strong>闔書回想</strong> 闔上教材，用自己的話作答。</li>
    <li><strong>核對</strong> 對照 App 外的教材，記下錯漏。</li>
    <li><strong>寫小結</strong> 整理這篇筆記的重點。</li>
  </ol>
  {#each document.rows as row, index (row.id)}
    <fieldset class="note-row" data-note-row-id={row.id}>
      <legend>筆記列 {index + 1}</legend>
      <div class="columns">
        {@render noteField({ rowId: row.id, field: 'cue' }, row.cue)}
        <div data-note-field="recall">
          <RecallReview
            {row}
            unresolved={review.rows[index].unresolved}
            onedit={editRow}
            onactivate={(blockId) => target = { rowId: row.id, field: 'recall', blockId }}
          />
        </div>
      </div>
    </fieldset>
  {/each}
  <button
    type="button"
    class="secondary-button add-row"
    onclick={() => edit({ ...document, rows: [...document.rows, newCornellRow()] })}
  >新增筆記列</button>
  {@render noteField({ field: 'summary' }, document.summary)}
  <section class="completion" aria-label="完成筆記">
    <h2>完成筆記</h2>
    <p class="completion-state" aria-live="polite">
      {#if document.confirmation === null}未完成
      {:else if status.phase === 'idle'}已完成
      {:else if status.phase === 'error'}完成確認尚未儲存
      {:else}已確認，等待儲存…{/if}
    </p>
    {#if document.confirmation === null}
      {#if wasCompleted}<p>出題內容已變更，請重新核對並確認完成。</p>{/if}
      {#if !review.ready}
        <ul>
          {#if !review.hasCompleteRow}<li>至少填寫一個完整的筆記列。</li>{/if}
          {#each review.rows as row, index (row.id)}
            {#if !row.blank && !row.hasCue}<li>筆記列 {index + 1} 缺少提示題。</li>{/if}
            {#if !row.blank && !row.hasRecall}<li>筆記列 {index + 1} 缺少回想作答。</li>{/if}
            {#if row.unfilled}<li>請填寫筆記列 {index + 1} 的勘誤。</li>{/if}
            {#if row.unresolved.size > 0}<li>請重新選取或移除筆記列 {index + 1} 失效的勘誤。</li>{/if}
          {/each}
          {#if !review.hasSummary}<li>請寫下全篇小結。</li>{/if}
        </ul>
      {:else if !wasCompleted}
        <p>核對後即可確認完成。若無錯漏，無須寫勘誤。</p>
      {/if}
      <button type="button" class="primary-button" onclick={confirm} disabled={!review.ready || confirming || leaving}>確認完成</button>
    {/if}
  </section>
</div>

{#if status.phase === 'idle' && status.version !== null && document.confirmation !== null}
  <div inert={deleting}>
    {@render cardGeneration?.(startingPoint.id)}
  </div>
{/if}

<style>
  code { display: inline-block; color: var(--muted); margin-top: 0.5rem; }
  .editor { display: grid; gap: 1rem; margin-top: 1.75rem; }
  .save-feedback { display: flex; align-items: center; gap: 0.75rem; }

  .save-feedback span { font-size: 0.9rem; color: var(--green-ink); }
  .save-feedback span.error { color: var(--coral-ink); }
  .delete-note { color: var(--coral-ink); }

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
  .learning-guide {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 1rem;
    margin: 0;
    padding: 0.8rem 1.2rem 0.8rem 2.4rem;
    color: var(--muted);
    background: var(--coral-soft);
    border-radius: 0.75rem;
    font-size: 0.9rem;
  }
  .learning-guide strong { display: block; color: var(--ink); }
  [data-note-field='cue'] { --content-input-background: #fff5f0; }
  [data-note-field='summary'] { --content-input-background: #f3f8ed; }
  .add-row { justify-self: start; }
  .completion { padding: 1rem; border: 1px solid var(--edge); border-radius: 0.85rem; background: var(--paper); }
  .completion h2, .completion p { margin: 0 0 0.6rem; }
  .completion-state { color: var(--green-ink); font-weight: 650; }
  .completion button:disabled { opacity: 0.55; }
</style>
