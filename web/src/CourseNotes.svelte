<script lang="ts">
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import CardGeneration from './CardGeneration.svelte';
  import NoteEditor from './NoteEditor.svelte';
  import type { AiSettingsRepository } from './lib/ai-settings';
  import type { CardRepository } from './lib/cards';
  import { newCornellNote } from './lib/cornell';
  import type { Course } from './lib/courses';
  import type { NoteDraft } from './lib/note-draft';
  import { canSearchNotes } from './lib/note-search';
  import type { NoteListEntry, NoteRepository, SavedNote } from './lib/notes';
  import { getWorkspaceChanges } from './lib/workspace-sync';

  let { course, courseUnavailable, notes, cards, aiSettings, courseName, findCourse, refreshCourseNames, visible, onoverview, ongraduate, busy, actions, management }: {
    course: Course;
    courseUnavailable: boolean;
    notes: NoteRepository;
    cards?: CardRepository;
    aiSettings?: AiSettingsRepository;
    courseName: (id: string) => string;
    findCourse: (id: string) => Course | null | undefined;
    refreshCourseNames: () => Promise<void>;
    visible: boolean;
    onoverview: () => void;
    ongraduate: (base: Pick<Course, 'id' | 'version'>) => Promise<void>;
    busy: boolean;
    actions: Snippet<[boolean]>;
    management: Snippet;
  } = $props();
  let savedNotes = $state.raw<NoteListEntry[]>([]);
  let loadingList = $state(true);
  let openingId = $state<string | null>(null);
  let openingCourseId: string | null = null;
  let openingChanged = $state(false);
  let error = $state('');
  let active = $state.raw<NoteDraft | null>(null);
  let searchText = $state('');
  let searchAll = $state(false);
  let submittedQuery = $state<{ text: string; all: boolean } | null>(null);
  let listRequest = 0;

  async function refreshList(background = false) {
    const request = ++listRequest;
    const query = submittedQuery;
    if (!background) {
      loadingList = true;
      savedNotes = [];
      error = '';
    }
    try {
      const found = query === null
        ? await notes.list(course.id)
        : await notes.search(query.text, query.all ? undefined : course.id);
      if (request === listRequest && query?.all && found.length > 0) await refreshCourseNames();
      if (request === listRequest) {
        savedNotes = found;
        error = '';
      }
    } catch {
      if (request === listRequest) error = query === null ? '無法讀取筆記列表。' : '無法搜尋筆記。';
    } finally {
      if (request === listRequest) loadingList = false;
    }
  }

  $effect(() => {
    if (visible && !active && !courseUnavailable) untrack(() => { void refreshList(); });
  });

  const subscribe = getWorkspaceChanges();
  onMount(() => subscribe((change) => {
    if (openingId !== null && (change.kind === 'reconcile'
      || (change.kind === 'note' && change.id === openingId)
      || (change.kind === 'course' && change.id === openingCourseId))) openingChanged = true;
    if (change.kind === 'course' && change.deleted) savedNotes = savedNotes.filter((note) => note.courseId !== change.id);
    if (!visible || active || courseUnavailable) return;
    const allCourses = submittedQuery?.all === true;
    if (change.kind === 'reconcile'
      || (change.kind === 'note' && (allCourses || change.courseId === course.id))
      || (change.kind === 'course' && (allCourses || change.id === course.id))) void refreshList(true);
  }));

  function searchNotes(event: SubmitEvent) {
    event.preventDefault();
    if (!canSearchNotes(searchText) || openingId !== null) return;
    submittedQuery = { text: searchText, all: searchAll };
    void refreshList();
  }

  function showCourseNotes() {
    searchText = '';
    searchAll = false;
    submittedQuery = null;
    void refreshList();
  }

  async function openNote({ id, courseId }: NoteListEntry) {
    openingId = id;
    openingCourseId = courseId;
    error = '';
    try {
      let loaded: SavedNote;
      do {
        openingChanged = false;
        loaded = await notes.load(id);
      } while (openingChanged);
      active = loaded;
      // Keep collecting changes until the editor has its own subscription.
      await tick();
    } catch {
      error = '無法開啟這份筆記，請重試。';
    } finally {
      openingId = null;
      openingCourseId = null;
    }
  }

  function createNote() {
    active = {
      id: crypto.randomUUID(), version: null, document: newCornellNote(),
      courseId: course.id, courseVersion: course.version, courseStatus: course.status,
    };
  }

  function closeNote() {
    active = null;
  }
</script>

{#if active && visible}
  {@const opened = active}
  <NoteEditor initial={opened} courseLabel={courseName(opened.courseId)} {notes} onclose={closeNote} reconcileOnOpen={openingChanged}
    currentCourse={opened.courseId === course.id ? (courseUnavailable ? null : course) : findCourse(opened.courseId)}
    ongraduate={(base) => ongraduate({ id: base.courseId, version: base.courseVersion })}>
    {#snippet cardGeneration(id, base, unavailable)}
      {#if cards}<CardGeneration {notes} {cards} {aiSettings}
        {unavailable} target={{ noteId: id, course: base }} />{/if}
    {/snippet}
  </NoteEditor>
{:else if visible && courseUnavailable}
  <button type="button" class="back-link" onclick={onoverview}>← 返回課程總覽</button>
  <h1>課程已刪除</h1>
  {@render management()}
{:else if visible}
  <button type="button" class="back-link" onclick={onoverview} disabled={busy || openingId !== null}>← 返回課程總覽</button>
  <header class="section-header">
    <div>
      <p class="eyebrow">知識學習 · {course.status === 'active' ? '學習中' : '已畢業'}</p>
      <h1>{courseName(course.id)}</h1>
    </div>
    <div class="section-actions">
      {@render actions(openingId !== null)}
      {#if course.status === 'active'}
        <button type="button" class="primary-button" onclick={createNote} disabled={busy || openingId !== null}>建立 Cornell 筆記</button>
      {/if}
    </div>
  </header>
  {@render management()}

  <form class="search-form" role="search" onsubmit={searchNotes}>
    <label for="note-search">搜尋 Cornell 筆記</label>
    <div>
      <input id="note-search" type="search" bind:value={searchText} placeholder="輸入至少兩個字元" autocomplete="off" spellcheck="false" />
      <select aria-label="搜尋範圍" bind:value={searchAll}>
        <option value={false}>本課程</option>
        <option value={true}>全部課程</option>
      </select>
      <button type="submit" class="primary-button" disabled={!canSearchNotes(searchText) || openingId !== null}>搜尋</button>
      {#if submittedQuery !== null}
        <button type="button" class="secondary-button" onclick={showCourseNotes} disabled={openingId !== null}>顯示本課筆記</button>
      {/if}
    </div>
  </form>

  {#if loadingList}
    <p role="status">{submittedQuery === null ? '讀取筆記列表中…' : '搜尋已儲存筆記中…'}</p>
  {:else if error}
    <p role="alert">{error} <button type="button" class="secondary-button" onclick={() => refreshList()}>重新整理</button></p>
  {:else if submittedQuery !== null}
    <p role="status">找到 {savedNotes.length} 份 Cornell 筆記。</p>
  {/if}

  {#if !loadingList && savedNotes.length === 0 && !error && submittedQuery === null && course.status === 'active'}
    <p class="empty">還沒有筆記。建立第一份 Cornell 筆記，從想回想的一題開始。</p>
  {:else if !loadingList && savedNotes.length === 0 && !error && submittedQuery === null}
    <p class="empty">還沒有筆記。</p>
  {:else if savedNotes.length > 0}
    <ul class="note-list">
      {#each savedNotes as note (note.id)}
        <li>
          <button
            type="button"
            class="note-link"
            aria-label={`開啟 Cornell 筆記 ${note.displayName ?? note.id.slice(0, 8)}`}
            aria-describedby={submittedQuery?.all ? `note-course-${note.id}` : undefined}
            disabled={busy || openingId !== null || loadingList}
            onclick={() => openNote(note)}
          >
            <strong>
              {#if note.displayName}{note.displayName}
              {:else}Cornell 筆記 <code>{note.id.slice(0, 8)}</code>{/if}
            </strong>
            {#if submittedQuery?.all}<span id={`note-course-${note.id}`}>課程：{courseName(note.courseId)}</span>{/if}
            <span>{openingId === note.id ? '開啟中…' : `版本 ${note.version} →`}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
{/if}

<style>
  .section-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.5rem; }

  .search-form { display: grid; gap: 0.5rem; margin-block-start: 1.5rem; }
  .search-form label { font-weight: 650; }
  .search-form div { display: flex; gap: 0.55rem; }
  .search-form input, .search-form select {
    padding: 0.55rem 0.9rem;
    background: var(--paper);
    color: var(--ink);
    border: 1px solid var(--edge);
    border-radius: 0.55rem;
    font: inherit;
  }
  .search-form input { width: min(100%, 24rem); }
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
  h1, .note-link span { overflow-wrap: anywhere; }
  code { margin-inline-start: 0.4rem; color: var(--muted); font-weight: 500; }
</style>
