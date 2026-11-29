<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import CardLibrary from './CardLibrary.svelte';
  import CourseNotes from './CourseNotes.svelte';
  import TodayReview from './TodayReview.svelte';
  import type { AiSettingsRepository } from './lib/ai-settings';
  import type { CardRepository } from './lib/cards';
  import { downloadCourseMarkdown } from './lib/course-markdown';
  import { CourseChangedError, type Course, type CourseDeletionScope, type CourseRepository, type CourseStatus } from './lib/courses';
  import type { NoteRepository } from './lib/notes';
  import { getWorkspaceChanges } from './lib/workspace-sync';

  let { notes, cards, courses, aiSettings, onhome }: {
    notes: NoteRepository;
    cards?: CardRepository;
    courses: CourseRepository;
    aiSettings?: AiSettingsRepository;
    onhome: () => void;
  } = $props();

  let savedCourses = $state.raw<Course[]>([]);
  let selectedId = $state<string | null>(null);
  let lastSelected = $state.raw<Course | null>(null);
  let cardView = $state<'library' | 'course' | 'review' | null>(null);
  let loading = $state(true);
  let loadFailed = $state(false);
  let nameDraft = $state('');
  let renameBase = $state.raw<Course | null>(null);
  const renaming = $derived(renameBase !== null);
  let saving = $state(false);
  let saveError = $state('');
  let exportingId = $state<string | null>(null);
  let failedExportId = $state<string | null>(null);
  const exportLifetime = new AbortController();
  type Deletion = { id: string; changed: boolean } & (
    | { phase: 'loading' | 'missing' | 'loadFailed' }
    | { phase: 'ready' | 'submitting'; scope: CourseDeletionScope; submitFailed?: boolean }
  );
  let deletion = $state.raw<Deletion | null>(null);
  let deletionDialog: HTMLDialogElement;
  let courseListRequest = 0;
  const deletedCourses = new SvelteSet<string>();
  const courseById = $derived(new Map(savedCourses.map((course) => [course.id, course])));
  const selected = $derived(selectedId === null ? null : courseById.get(selectedId) ?? lastSelected);
  const courseUnavailable = $derived(selectedId !== null && !courseById.has(selectedId));
  const renameStale = $derived(renameBase !== null && renameBase.version !== courseById.get(renameBase.id)?.version);
  const backLabel = $derived(selected ? '返回筆記列表' : '返回課程總覽');

  function findCourse(id: string) {
    return deletedCourses.has(id) ? null : courseById.get(id);
  }

  function courseName(id: string) {
    return courseById.get(id)?.name ?? `無法讀取課名 · ${id.slice(0, 8)}`;
  }

  async function readCourses() {
    const request = ++courseListRequest;
    const latest = await courses.list();
    if (request !== courseListRequest) return;
    savedCourses = latest.filter(({ id }) => !deletedCourses.has(id));
    if (selectedId !== null) lastSelected = courseById.get(selectedId) ?? lastSelected;
  }

  async function refreshCourses() {
    loading = true;
    loadFailed = false;
    try {
      await readCourses();
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  }

  function editName(course: Course | null) {
    renameBase = course;
    nameDraft = course?.name ?? '';
    saveError = '';
  }

  function showOverview() {
    selectedId = null;
    lastSelected = null;
    cardView = null;
    editName(null);
  }

  async function openCourse(id: string) {
    await refreshCourses();
    const course = courseById.get(id);
    if (!loadFailed && course) {
      lastSelected = course;
      selectedId = id;
      editName(null);
    }
  }

  async function changeCourseStatus(base: Pick<Course, 'id' | 'version'>, status: CourseStatus) {
    saving = true;
    try {
      const saved = await courses.changeStatus(base, status);
      ++courseListRequest;
      savedCourses = savedCourses.map((course) => course.id === saved.id ? saved : course);
      if (selectedId === saved.id) lastSelected = saved;
    } finally {
      saving = false;
    }
  }

  async function changeSelectedStatus(course: Course) {
    const status = course.status === 'active' ? 'graduated' : 'active';
    saveError = '';
    try {
      await changeCourseStatus(course, status);
    } catch (error) {
      saveError = error instanceof CourseChangedError
        ? '課程已變更，請重新整理課程後再試。'
        : '無法變更課程狀態，請重試。';
    }
  }

  async function exportCourse(id: string) {
    if (exportingId !== null) return;
    exportingId = id;
    failedExportId = null;
    try {
      const snapshot = await courses.loadExportSnapshot(id, exportLifetime.signal);
      if (!exportLifetime.signal.aborted) downloadCourseMarkdown(snapshot);
    } catch {
      if (!exportLifetime.signal.aborted) failedExportId = id;
    } finally {
      exportingId = null;
    }
  }

  function forgetDeletedCourse(id: string) {
    ++courseListRequest;
    deletedCourses.add(id);
    savedCourses = savedCourses.filter((course) => course.id !== id);
  }

  async function readDeletionScope(id: string, changed = false) {
    const reading = { id, changed, phase: 'loading' } as const;
    deletion = reading;
    try {
      const scope = await courses.loadDeletionScope(id);
      if (deletion !== reading) return;
      if (scope) {
        deletion = { id, changed, phase: 'ready', scope };
      } else {
        deletion = { id, changed, phase: 'missing' };
        forgetDeletedCourse(id);
        if (selectedId === id) showOverview();
      }
    } catch {
      if (deletion === reading) deletion = { id, changed, phase: 'loadFailed' };
    }
  }

  function openDeletion(id: string) {
    failedExportId = null;
    deletionDialog.showModal();
    void readDeletionScope(id);
  }

  function closeDeletion() {
    if (deletion?.phase === 'submitting') return;
    deletion = null;
    deletionDialog.close();
  }

  async function confirmDeletion() {
    const confirmation = deletion;
    if (confirmation?.phase !== 'ready' || exportingId !== null) return;
    const { id, scope } = confirmation;
    deletion = { ...confirmation, phase: 'submitting', submitFailed: false };
    try {
      await courses.remove(scope);
      deletion = null;
      deletionDialog?.close();
      forgetDeletedCourse(id);
      if (selectedId === id) showOverview();
    } catch (error) {
      if (error instanceof CourseChangedError) await readDeletionScope(id, true);
      else deletion = { ...confirmation, submitFailed: true };
    }
  }

  async function saveName(event: SubmitEvent) {
    event.preventDefault();
    const name = nameDraft.trim();
    if (!name || saving || loading || loadFailed || renameStale) return;
    const base = renameBase;
    saving = true;
    saveError = '';
    try {
      const saved = base ? await courses.rename(base, name) : await courses.create(name);
      if (deletedCourses.has(saved.id)) return;
      ++courseListRequest;
      savedCourses = base
        ? savedCourses.map((course) => course.id === saved.id ? saved : course)
        : [saved, ...savedCourses.filter(({ id }) => id !== saved.id)];
      if (selectedId === saved.id) lastSelected = saved;
      editName(null);
    } catch (error) {
      saveError = error instanceof CourseChangedError
        ? '課程已變更，請重新整理課程後再試。'
        : base ? '無法儲存課名，請重試。' : '無法建立課程，請重試。';
    } finally {
      saving = false;
    }
  }

  const subscribe = getWorkspaceChanges();
  onMount(() => {
    void refreshCourses();
    return subscribe((change) => {
      if (change.kind === 'course' && change.deleted) {
        forgetDeletedCourse(change.id);
        if (deletion?.id === change.id && deletion.phase !== 'submitting') {
          deletion = { id: change.id, changed: false, phase: 'missing' };
        }
      }
      if (change.kind === 'course' || change.kind === 'reconcile') void readCourses().catch(() => {});
    });
  });
  onDestroy(() => exportLifetime.abort());
</script>

{#snippet globalActions(disabled: boolean)}
  {#if cards}
    <button type="button" class="secondary-button" onclick={() => cardView = 'library'} {disabled}>卡庫</button>
    <button type="button" class="secondary-button" onclick={() => cardView = 'review'} {disabled}>今日複習</button>
  {/if}
{/snippet}

{#snippet nameForm()}
  <form class="course-form" onsubmit={saveName}>
    <label for="course-name">課名</label>
    <div>
      <input id="course-name" type="text" bind:value={nameDraft} disabled={saving} required autocomplete="off" />
      <button type="submit" class="primary-button" disabled={!nameDraft.trim() || loading || saving || loadFailed || renameStale}>
        {renaming ? '儲存課名' : '建立課程'}
      </button>
      {#if renaming}
        <button type="button" class="secondary-button" onclick={() => editName(null)} disabled={saving}>取消更名</button>
      {/if}
    </div>
    {#if saveError}<p role="alert">{saveError}</p>{/if}
    {#if renameStale}<p role="alert">課程已變更。可先複製未儲存的課名，取消後再更名。</p>{/if}
    {#if renaming && (saveError || loadFailed)}
      <button type="button" class="secondary-button" onclick={refreshCourses} disabled={saving || loading}>重新整理課程</button>
    {/if}
  </form>
{/snippet}

{#snippet courseGroup(status: CourseStatus, label: string)}
  {@const group = savedCourses.filter((course) => course.status === status)}
  <section aria-label={label}>
    <h2>{label}</h2>
    {#if group.length === 0}
      <p>沒有{label}的課程。</p>
    {:else}
      <ul class="courses">
        {#each group as course (course.id)}
          <li>
            {#if course.name === null}
              <span>{courseName(course.id)}</span>
            {:else}
              <button type="button" class="course-link" aria-label={`開啟課程 ${course.name}`} disabled={saving || loading}
                onclick={() => openCourse(course.id)}>{course.name} <span aria-hidden="true">→</span></button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/snippet}

{#if selected}
  {#key selected.id}
    <CourseNotes course={selected} {courseUnavailable} {notes} {cards} {aiSettings} {courseName} {findCourse} refreshCourseNames={readCourses}
      visible={cardView === null} onoverview={showOverview} ongraduate={(base) => changeCourseStatus(base, 'graduated')}
      busy={saving || loading || renaming}>
      {#snippet actions(opening: boolean)}
        {@render globalActions(opening || saving || loading || renaming)}
        {#if cards && !courseUnavailable}
          <button type="button" class="secondary-button" onclick={() => cardView = 'course'} disabled={opening || saving || loading || renaming}>課程卡片</button>
        {/if}
        {#if selected && !renaming && !courseUnavailable}
          {@const course = selected}
          <button type="button" class="secondary-button" onclick={() => exportCourse(course.id)}
            disabled={opening || saving || loading || exportingId !== null}>
            {exportingId === course.id ? '匯出中…' : '匯出 Markdown'}
          </button>
          {#if course.status === 'active'}
            <button type="button" class="secondary-button" onclick={() => editName(course)} disabled={opening || saving || loading}>更改課名</button>
          {/if}
          <button type="button" class="secondary-button" onclick={() => changeSelectedStatus(course)} disabled={opening || saving || loading}>
            {course.status === 'active' ? '標為已畢業' : '恢復學習'}
          </button>
          <button type="button" class="secondary-button delete-course" onclick={() => openDeletion(course.id)}
            disabled={opening || saving || loading || exportingId !== null}>刪除課程</button>
        {/if}
      {/snippet}
      {#snippet management()}
        {#if renaming}{@render nameForm()}{/if}
        {#if failedExportId === selected?.id}<p role="alert">無法匯出完整的課程 Markdown，請重試。</p>{/if}
        {#if !renaming && saveError}
          <p role="alert">{saveError}</p>
          <button type="button" class="secondary-button" onclick={refreshCourses} disabled={saving || loading}>重新整理課程</button>
        {/if}
        {#if loadFailed}<p role="alert">無法重新讀取課程。</p>{/if}
      {/snippet}
    </CourseNotes>
  {/key}
{/if}

{#if cards && (cardView === 'library' || cardView === 'course')}
  <CardLibrary {notes} {cards} {aiSettings} {courseName} {backLabel} refreshCourseNames={readCourses}
    courseId={cardView === 'course' ? selected?.id : undefined} onclose={() => cardView = null} />
{:else if cards && cardView === 'review'}
  <TodayReview {cards} {backLabel} onclose={() => cardView = null} />
{:else if !selected}
  <button type="button" class="back-link" onclick={onhome} disabled={saving}>← 返回首頁</button>
  <header class="section-header">
    <div>
      <p class="eyebrow">知識學習</p>
      <h1>課程總覽</h1>
    </div>
    <div class="section-actions">{@render globalActions(loading || loadFailed || saving)}</div>
  </header>

  {#if loading}
    <p role="status">讀取課程中…</p>
  {:else if loadFailed}
    <p role="alert">無法讀取課程。 <button type="button" class="secondary-button" onclick={refreshCourses}>重新整理課程</button></p>
  {:else}
    {@render nameForm()}
    {@render courseGroup('active', '學習中')}
    {@render courseGroup('graduated', '已畢業')}
  {/if}
{/if}

<dialog bind:this={deletionDialog} aria-labelledby="delete-course-heading"
  oncancel={(event) => { event.preventDefault(); closeDeletion(); }}>
  <h2 id="delete-course-heading">永久刪除課程</h2>
  {#if deletion?.phase === 'loading'}
    <p role="status">讀取最新刪除範圍中…</p>
  {:else if deletion?.phase === 'missing'}
    <p role="status">課程已刪除。</p>
  {:else if deletion?.phase === 'loadFailed'}
    <p role="alert">無法讀取刪除範圍，請重試。</p>
  {:else if deletion?.phase === 'ready' || deletion?.phase === 'submitting'}
    {@const { course, noteCount, cardCount } = deletion.scope}
    {#if deletion.changed}<p role="alert">刪除範圍已變更，請重新確認。</p>{/if}
    <p>將永久刪除「<strong>{course.name}</strong>」（{course.status === 'active' ? '學習中' : '已畢業'}），
      包含 {noteCount} 份 Cornell 筆記和 {cardCount} 張卡片及其複習進度。</p>
    <p>刪除後無法復原。你可以先匯出 Markdown 留存。</p>
    {#if failedExportId === deletion.id}<p role="alert">無法匯出完整的課程 Markdown，請重試。</p>{/if}
    {#if deletion.submitFailed}<p role="alert">無法確認是否已刪除課程，請重試。</p>{/if}
  {/if}
  <div class="deletion-actions">
    <button type="button" class="secondary-button" onclick={closeDeletion} disabled={deletion?.phase === 'submitting'}>取消</button>
    {#if deletion?.phase === 'loadFailed'}
      {@const { id, changed } = deletion}
      <button type="button" class="secondary-button" onclick={() => readDeletionScope(id, changed)}>重新讀取刪除範圍</button>
    {:else if deletion?.phase === 'ready' || deletion?.phase === 'submitting'}
      {@const { id, phase } = deletion}
      <button type="button" class="secondary-button" onclick={() => exportCourse(id)} disabled={phase === 'submitting' || exportingId !== null}>
        {exportingId === id ? '匯出中…' : '匯出 Markdown'}
      </button>
      <button type="button" class="secondary-button delete-course" onclick={confirmDeletion} disabled={phase === 'submitting' || exportingId !== null}>
        {phase === 'submitting' ? '刪除中…' : '確認永久刪除'}
      </button>
    {/if}
  </div>
</dialog>

<style>
  .section-actions, .course-form div { display: flex; gap: 0.55rem; }
  .course-form { display: grid; gap: 0.5rem; justify-items: start; margin-block: 1.5rem; }
  .course-form input {
    min-width: 18rem;
    padding: 0.55rem 0.9rem;
    background: var(--paper);
    border: 1px solid var(--edge);
    border-radius: 0.55rem;
    color: var(--ink);
    font: inherit;
  }
  .course-form label { font-weight: 650; }
  .course-form p { margin: 0; color: var(--coral-ink); }
  .courses { display: grid; gap: 0.55rem; padding: 0; list-style: none; }
  .course-link, .courses li > span {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    width: 100%;
    padding: 1rem 1.25rem;
    border: 1px solid var(--edge);
    border-radius: 0.75rem;
    background: var(--paper);
    text-align: start;
    overflow-wrap: anywhere;
  }
  .course-link { color: var(--ink); font-weight: 650; }
  .course-link:hover { border-color: var(--green-ink); }
  .course-link span { color: var(--green-ink); }
  .courses li > span { color: var(--muted); }
  dialog {
    width: min(calc(100% - 2rem), 32rem);
    padding: 1.5rem;
    border: 1px solid var(--edge);
    border-radius: 0.85rem;
    background: var(--paper);
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  dialog::backdrop { background: #392f2a66; }
  dialog h2 { margin: 0; }
  .deletion-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.55rem; }
  .delete-course { color: var(--coral-ink); background: var(--coral-soft); }
  .delete-course:hover { border-color: var(--coral-ink); }
</style>
