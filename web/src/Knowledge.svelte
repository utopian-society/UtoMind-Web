<script lang="ts">
  import { onMount } from 'svelte';
  import CardGeneration from './CardGeneration.svelte';
  import CardLibrary from './CardLibrary.svelte';
  import NoteEditor from './NoteEditor.svelte';
  import type { CardRepository } from './lib/cards';
  import { newCornellNote, type CornellNote } from './lib/cornell';
  import type { NoteRepository, NoteVersion } from './lib/notes';

  let { notes, cards, onhome }: { notes: NoteRepository; cards?: CardRepository; onhome: () => void } = $props();
  let savedNotes = $state.raw<NoteVersion[]>([]);
  let loadingList = $state(true);
  let openingId = $state<string | null>(null);
  let error = $state('');
  let inCardLibrary = $state(false);
  let active = $state.raw<{ id: string; version: number | null; document: CornellNote } | null>(null);

  async function refreshList() {
    loadingList = true;
    error = '';
    try {
      savedNotes = await notes.list();
    } catch {
      error = '無法讀取筆記列表。';
    } finally {
      loadingList = false;
    }
  }

  onMount(() => { void refreshList(); });

  async function openNote(id: string) {
    openingId = id;
    error = '';
    try {
      active = await notes.load(id);
    } catch {
      error = '無法開啟這份筆記，請重試。';
    } finally {
      openingId = null;
    }
  }

  function createNote() {
    active = { id: crypto.randomUUID(), version: null, document: newCornellNote() };
  }

  function closeNote() {
    active = null;
    void refreshList();
  }
</script>

{#if active}
  <NoteEditor initial={active} save={notes.save} onclose={closeNote}>
    {#snippet cardGeneration(id: string)}
      {#if cards}<CardGeneration {notes} {cards} noteId={id} />{/if}
    {/snippet}
  </NoteEditor>
{:else if inCardLibrary && cards}
  <CardLibrary {cards} onclose={() => { inCardLibrary = false; void refreshList(); }} />
{:else}
  <button type="button" class="back-link" onclick={onhome}>← 返回首頁</button>
  <header class="section-header">
    <div>
      <p class="eyebrow">知識學習</p>
      <h1>Cornell 筆記</h1>
    </div>
    <div class="section-actions">
      {#if cards}
        <button type="button" class="secondary-button" onclick={() => inCardLibrary = true} disabled={openingId !== null}>卡庫</button>
      {/if}
      <button type="button" class="primary-button" onclick={createNote} disabled={openingId !== null}>建立 Cornell 筆記</button>
    </div>
  </header>

  {#if loadingList}
    <p role="status">讀取筆記列表中…</p>
  {:else if error}
    <p role="alert">{error} <button type="button" class="secondary-button" onclick={refreshList}>重新整理</button></p>
  {/if}

  {#if !loadingList && savedNotes.length === 0 && !error}
    <p class="empty">還沒有筆記。建立第一份 Cornell 筆記，從想回想的一題開始。</p>
  {:else if savedNotes.length > 0}
    <ul class="note-list">
      {#each savedNotes as note (note.id)}
        <li>
          <button
            type="button"
            class="note-link"
            aria-label={`開啟 Cornell 筆記 ${note.id.slice(0, 8)}`}
            disabled={openingId !== null || loadingList}
            onclick={() => openNote(note.id)}
          >
            <strong>Cornell 筆記 <code>{note.id.slice(0, 8)}</code></strong>
            <span>{openingId === note.id ? '開啟中…' : `版本 ${note.version} →`}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
{/if}

<style>
  .section-actions { display: flex; gap: 0.5rem; }

  .empty {
    margin-block: 1.5rem;
    padding: 2rem;
    background: var(--paper);
    border: 1px dashed var(--edge);
    border-radius: 1rem;
  }

  .note-list { display: grid; gap: 0.55rem; list-style: none; padding: 0; margin-block: 1.5rem; }

  .note-link {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    width: 100%;
    gap: 1rem;
    padding: 1rem 1.25rem;
    text-align: start;
    background: var(--paper);
    color: var(--ink);
    border: 1px solid var(--edge);
    border-radius: 0.75rem;
  }

  .note-link:hover { border-color: var(--green-ink); }
  .note-link span { color: var(--green-ink); }
  code { margin-inline-start: 0.4rem; color: var(--muted); font-weight: 500; }
</style>
