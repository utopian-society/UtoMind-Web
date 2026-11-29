<script lang="ts">
  import { onMount } from 'svelte';
  import CardGeneration from './CardGeneration.svelte';
  import CardLibrary from './CardLibrary.svelte';
  import NoteEditor from './NoteEditor.svelte';
  import TodayReview from './TodayReview.svelte';
  import type { AiSettingsRepository } from './lib/ai-settings';
  import type { CardRepository } from './lib/cards';
  import { newCornellNote, type CornellNote } from './lib/cornell';
  import { canSearchNotes } from './lib/note-search';
  import type { NoteListEntry, NoteRepository } from './lib/notes';

  let { notes, cards, aiSettings, onhome }: {
    notes: NoteRepository;
    cards?: CardRepository;
    aiSettings?: AiSettingsRepository;
    onhome: () => void;
  } = $props();
  let savedNotes = $state.raw<NoteListEntry[]>([]);
  let loadingList = $state(true);
  let openingId = $state<string | null>(null);
  let error = $state('');
  let cardView = $state<'library' | 'review' | null>(null);
  let active = $state.raw<{ id: string; version: number | null; document: CornellNote } | null>(null);
  let searchText = $state('');
  let submittedQuery = $state<string | null>(null);
  let listRequest = 0;

  async function refreshList() {
    const request = ++listRequest;
    const query = submittedQuery;
    loadingList = true;
    savedNotes = [];
    error = '';
    try {
      const found = query === null ? await notes.list() : await notes.search(query);
      if (request === listRequest) savedNotes = found;
    } catch {
      if (request === listRequest) error = query === null ? '無法讀取筆記列表。' : '無法搜尋筆記。';
    } finally {
      if (request === listRequest) loadingList = false;
    }
  }

  onMount(() => { void refreshList(); });

  function searchNotes(event: SubmitEvent) {
    event.preventDefault();
    if (!canSearchNotes(searchText) || openingId !== null) return;
    submittedQuery = searchText;
    void refreshList();
  }

  function showAllNotes() {
    searchText = '';
    submittedQuery = null;
    void refreshList();
  }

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

  function closeCardView() {
    cardView = null;
    void refreshList();
  }
</script>

{#if active}
  <NoteEditor initial={active} save={notes.save} remove={notes.remove} onclose={closeNote}>
    {#snippet cardGeneration(id: string)}
      {#if cards}<CardGeneration {notes} {cards} {aiSettings} target={{ noteId: id }} />{/if}
    {/snippet}
  </NoteEditor>
{:else if cardView === 'library' && cards}
  <CardLibrary {notes} {cards} {aiSettings} onclose={closeCardView} />
{:else if cardView === 'review' && cards}
  <TodayReview {cards} onclose={closeCardView} />
{:else}
  <button type="button" class="back-link" onclick={onhome}>← 返回首頁</button>
  <header class="section-header">
    <div>
      <p class="eyebrow">知識學習</p>
      <h1>Cornell 筆記</h1>
    </div>
    <div class="section-actions">
      {#if cards}
        <button type="button" class="secondary-button" onclick={() => cardView = 'library'} disabled={openingId !== null}>卡庫</button>
        <button type="button" class="secondary-button" onclick={() => cardView = 'review'} disabled={openingId !== null}>今日複習</button>
      {/if}
      <button type="button" class="primary-button" onclick={createNote} disabled={openingId !== null}>建立 Cornell 筆記</button>
    </div>
  </header>

  <form class="search-form" role="search" onsubmit={searchNotes}>
    <label for="note-search">搜尋 Cornell 筆記</label>
    <div>
      <input id="note-search" type="search" bind:value={searchText} placeholder="輸入至少兩個字元" autocomplete="off" spellcheck="false" />
      <button type="submit" class="primary-button" disabled={!canSearchNotes(searchText) || openingId !== null}>搜尋</button>
      {#if submittedQuery !== null}
        <button type="button" class="secondary-button" onclick={showAllNotes} disabled={openingId !== null}>顯示全部筆記</button>
      {/if}
    </div>
  </form>

  {#if loadingList}
    <p role="status">{submittedQuery === null ? '讀取筆記列表中…' : '搜尋已儲存筆記中…'}</p>
  {:else if error}
    <p role="alert">{error} <button type="button" class="secondary-button" onclick={refreshList}>重新整理</button></p>
  {:else if submittedQuery !== null}
    <p role="status">找到 {savedNotes.length} 份 Cornell 筆記。</p>
  {/if}

  {#if !loadingList && savedNotes.length === 0 && !error && submittedQuery === null}
    <p class="empty">還沒有筆記。建立第一份 Cornell 筆記，從想回想的一題開始。</p>
  {:else if savedNotes.length > 0}
    <ul class="note-list">
      {#each savedNotes as note (note.id)}
        <li>
          <button
            type="button"
            class="note-link"
            aria-label={`開啟 Cornell 筆記 ${note.displayName ?? note.id.slice(0, 8)}`}
            disabled={openingId !== null || loadingList}
            onclick={() => openNote(note.id)}
          >
            <strong>
              {#if note.displayName}{note.displayName}
              {:else}Cornell 筆記 <code>{note.id.slice(0, 8)}</code>{/if}
            </strong>
            <span>{openingId === note.id ? '開啟中…' : `版本 ${note.version} →`}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
{/if}

<style>
  .section-actions { display: flex; gap: 0.5rem; }

  .search-form { display: grid; gap: 0.5rem; margin-block-start: 1.5rem; }
  .search-form label { font-weight: 650; }
  .search-form div { display: flex; gap: 0.55rem; }
  .search-form input {
    width: min(100%, 24rem);
    padding: 0.55rem 0.9rem;
    background: var(--paper);
    color: var(--ink);
    border: 1px solid var(--edge);
    border-radius: 0.55rem;
    font: inherit;
  }
  .search-form button:disabled { opacity: 0.55; }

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
  .note-link strong { overflow-wrap: anywhere; }
  .note-link span { color: var(--green-ink); }
  code { margin-inline-start: 0.4rem; color: var(--muted); font-weight: 500; }
</style>
