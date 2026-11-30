<script lang="ts">
  import { getContext, onMount, tick, untrack, type Snippet } from 'svelte';
  import ContentField from './ContentField.svelte';
  import ContentToolbar from './ContentToolbar.svelte';
  import RecallReview from './RecallReview.svelte';
  import { createNoteAutosave, type SaveStatus } from './lib/autosave';
  import { insertContentAtCursor, type ContentActivation, type ContentInsertion } from './lib/content-editor';
  import { cornellSteps, newCornellRow, type CornellNote, type CornellRow, type CornellStep } from './lib/cornell';
  import { confirmCornellNote, relocateSplitCorrections, reviewCornellNote, reviseCornellNote } from './lib/cornell-review';
  import { CourseChangedError, type Course, type CourseReference } from './lib/courses';
  import { noteDraftCapture, type NoteDraft, type RegisterNoteDraft } from './lib/note-draft';
  import { NotesRequestError, type NoteRepository, type SavedNote } from './lib/notes';
  import type { ContentTextSplit, StructuredContent } from './lib/structured-content';
  import { getWorkspaceChanges } from './lib/workspace-sync';

  let { initial, courseLabel, currentCourse, notes, onclose, ongraduate, cardGeneration, onrestore, reconcileOnOpen = false }: {
    initial: NoteDraft;
    courseLabel: string;
    currentCourse: Course | null | undefined;
    notes: NoteRepository;
    onclose: () => void;
    ongraduate?: (base: CourseReference) => Promise<void>;
    cardGeneration?: Snippet<[string, CourseReference, boolean]>;
    onrestore?: () => void;
    reconcileOnOpen?: boolean;
  } = $props();

  const startingPoint = untrack(() => initial);
  let base = $state.raw(startingPoint);
  const readOnly = $derived(base.courseStatus === 'graduated');
  let document = $state.raw(startingPoint.document);
  let status = $state<SaveStatus>({ phase: 'idle', version: startingPoint.version });
  let leaving = $state(false);
  let confirming = $state(false);
  let deleting = $state(false);
  let deletionError = $state('');
  let graduation = $state<'idle' | 'choose' | 'submitting'>('idle');
  let graduationError = $state('');
  let draftNotice = $state('');
  let saveConflict = $state(false);
  let missing = $state(false);
  let latest = $state.raw<SavedNote | null>(null);
  const latestReview = $derived(latest ? reviewCornellNote(latest.document) : null);
  let viewingSaved = $state(false);
  let hasCardTools = $state(false);
  let invalidated = $state(false);
  const canGenerate = $derived(!missing && !readOnly && !saveConflict && document.confirmation !== null);
  let wasCompleted = $state(startingPoint.document.confirmation !== null);
  const review = $derived(reviewCornellNote(document));
  const guidance: Record<CornellStep, { label: string; hint: string }> = {
    questions: { label: '寫提示題', hint: '想一個值得回想的問題。' },
    recall: { label: '闔書回想', hint: '闔上教材，在右欄用自己的話作答。' },
    review: { label: '核對', hint: '對照 App 外的教材，記下錯漏。' },
    summary: { label: '寫小結', hint: '整理這篇筆記的重點。' },
  };
  const stepIndex = $derived(cornellSteps.indexOf(document.step));
  let stepHeading = $state<HTMLHeadingElement>();

  type ContentFieldAddress = { rowId: string; field: 'cue' | 'recall' } | { field: 'summary' };
  type ContentTarget = ContentFieldAddress & ContentActivation;
  const fieldLabels = { cue: '提示題', recall: '回想作答', summary: '全篇小結' };
  const fieldHints = { cue: '在這裡寫一個提示題…', recall: '在這裡寫下你的回想作答…', summary: '整理這篇筆記的重點…' };
  let focusedField = $state<ContentTarget>();
  let insertionError = $state('');
  const target = $derived.by((): ContentTarget | null => {
    const focused = focusedField;
    if (document.step === 'review') return null;
    if (document.step === 'summary') return focused?.field === 'summary' ? focused : { field: 'summary' };
    const field = document.step === 'questions' ? 'cue' : 'recall';
    if (focused?.field === field && document.rows.some(({ id }) => id === focused.rowId)) return focused;
    const first = field === 'cue' ? document.rows[0] : review.rows.find((row) => !row.blank);
    return first ? { rowId: first.id, field } : null;
  });
  let targetLabel = $derived.by(() => {
    const address = target;
    if (!address) return '';
    const label = fieldLabels[address.field];
    if (address.field === 'summary') return label;
    const rowNumber = document.rows.findIndex((row) => row.id === address.rowId) + 1;
    return `筆記列 ${rowNumber} · ${label}`;
  });
  let editor = $state<HTMLDivElement>();
  let disposed = false;
  let reconciling = false;
  let reconcilePending = false;
  const subscribe = getWorkspaceChanges();
  const registerDraft = getContext<RegisterNoteDraft | undefined>(noteDraftCapture);

  const autosave = createNoteAutosave(startingPoint.version, async (snapshot, baseVersion) => {
    try {
      return await notes.save(base.id, snapshot, base, baseVersion);
    } catch (error) {
      if (error instanceof NotesRequestError && error.status === 409) {
        holdDraft();
        reconcilePending = true;
      }
      throw error;
    }
  }, (next) => {
    status = next;
    if (reconcilePending && next.phase !== 'saving') reconcile();
  });
  if (untrack(() => onrestore)) autosave.restore(startingPoint.document);

  function holdDraft() {
    saveConflict = true;
    invalidated = true;
    autosave.blockStaleDraft();
  }

  function markMissing() {
    missing = true;
    latest = null;
    invalidated = true;
    if (status.phase !== 'idle') holdDraft();
  }

  function useSaved(note: SavedNote) {
    base = note;
    document = note.document;
    wasCompleted = note.document.confirmation !== null;
    saveConflict = false;
    missing = false;
    latest = null;
    viewingSaved = false;
    draftNotice = '';
    autosave.useSavedVersion(note.version);
  }

  async function readLatest() {
    if (currentCourse === null || (status.version === null && !saveConflict)) return;
    let loaded: SavedNote | null;
    try {
      loaded = await notes.load(base.id);
    } catch (error) {
      if (!(error instanceof NotesRequestError && error.status === 404)) return;
      loaded = null;
    }
    if (disposed || currentCourse === null) return;
    if (status.phase === 'saving') {
      reconcilePending = true;
      return;
    }
    if (!loaded) {
      // A never-saved draft may have a stale course without a saved note to show.
      if (status.version !== null) markMissing();
      return;
    }
    if (loaded.version < (status.version ?? 0) || loaded.courseVersion < base.courseVersion) return;
    if (loaded.version === status.version && loaded.courseVersion === base.courseVersion) return;
    invalidated = true;
    if (status.phase === 'idle') useSaved(loaded);
    else {
      latest = loaded;
      holdDraft();
    }
  }

  function reconcile() {
    reconcilePending = true;
    if (disposed || reconciling || status.phase === 'saving') return;
    reconcilePending = false;
    reconciling = true;
    void readLatest().finally(() => {
      reconciling = false;
      if (reconcilePending) reconcile();
    });
  }

  onMount(() => {
    const unregisterDraft = registerDraft?.(() => status.phase === 'idle' ? undefined : { ...base, version: status.version, document });
    const unsubscribe = subscribe((change) => {
      if (change.kind === 'reconcile'
        || (change.kind === 'course' && change.id === base.courseId)
        || (change.kind === 'note' && change.id === base.id && (change.version === null || change.version > (status.version ?? 0)))) {
        reconcile();
      }
    });
    onrestore?.();
    if (onrestore || reconcileOnOpen) reconcile();
    return () => {
      unregisterDraft?.();
      unsubscribe();
      disposed = true;
      autosave.dispose();
    };
  });

  $effect(() => {
    if (currentCourse === null) {
      untrack(markMissing);
      return;
    }
    // An unsaved note has no D1 record to reconcile; use the refreshed course instead.
    if (status.version !== null || status.phase === 'saving' || currentCourse === undefined) return;
    if (currentCourse.version === base.courseVersion) return;
    const course = currentCourse;
    untrack(() => {
      if (status.phase !== 'idle') holdDraft();
      else base = { ...base, courseVersion: course.version, courseStatus: course.status };
    });
  });

  $effect(() => {
    if (canGenerate && status.version !== null && status.phase === 'idle' && document.step === 'summary') hasCardTools = true;
  });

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
    if (readOnly || (missing && status.phase === 'idle') || graduation !== 'idle') return;
    document = reviseCornellNote(document, next);
    autosave.edit(document);
  }

  async function moveToStep(step: CornellStep) {
    focusedField = undefined;
    insertionError = '';
    edit({ ...document, step });
    await tick();
    stepHeading?.focus();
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

  function editField(address: ContentFieldAddress, content: StructuredContent, split?: ContentTextSplit) {
    if (address.field === 'summary') {
      edit({ ...document, summary: content });
    } else {
      const rows = document.rows.map((row) => row.id === address.rowId ? {
        ...row, [address.field]: content,
        corrections: address.field === 'recall' && split ? relocateSplitCorrections(row, split) : row.corrections,
      } : row);
      edit({ ...document, rows });
    }
  }

  function editRow(next: CornellRow) {
    edit({ ...document, rows: document.rows.map((row) => row.id === next.id ? next : row) });
  }

  async function deleteRow(id: string) {
    const row = review.rows.find((entry) => entry.id === id);
    if (!row || (!row.blank && !window.confirm('確定刪除這一列的提示題、回想作答與勘誤？'))) return;
    const rows = document.rows.filter((entry) => entry.id !== id);
    const hasQuestion = review.rows.some((entry) => entry.id !== id && entry.hasCue);
    edit({ ...document, rows: rows.length > 0 ? rows : [newCornellRow()], step: hasQuestion ? document.step : 'questions' });
    await tick();
    stepHeading?.focus();
  }

  async function insertBlock(insertion: ContentInsertion) {
    const address = target;
    if (!address) return;
    const content = address.field === 'summary'
      ? document.summary
      : document.rows.find((row) => row.id === address.rowId)?.[address.field];
    const selector = address.field === 'summary' ? '[data-note-field="summary"]'
      : `[data-note-row-id="${address.rowId}"] [data-note-field="${address.field}"]`;
    const field = editor?.querySelector<HTMLElement>(selector);
    if (content && field) {
      const message = await insertContentAtCursor(field, content, address, insertion, (next, split) => editField(address, next, split));
      insertionError = message ?? '';
    }
  }

  async function close() {
    leaving = true;
    const saved = await autosave.flush();
    leaving = false;
    if (saved) onclose();
  }

  function startGraduation() {
    if (status.phase === 'saving' || graduation !== 'idle') return;
    graduationError = '';
    if (status.phase === 'idle') {
      if (window.confirm(`確定將「${courseLabel}」標為已畢業？尚未認收的候選卡片會放棄。`)) void graduate(false);
      return;
    }
    autosave.pause();
    graduation = 'choose';
  }

  function cancelGraduation() {
    graduation = 'idle';
    graduationError = '';
    autosave.resume();
  }

  async function graduate(saveDraft: boolean) {
    if (!ongraduate) return;
    const choosing = graduation === 'choose';
    graduation = 'submitting';
    graduationError = '';
    try {
      if (saveDraft && !await autosave.flush()) {
        graduationError = '草稿尚未儲存，課程尚未畢業。';
        return;
      }
      await ongraduate(base);
      onclose();
    } catch (error) {
      graduationError = error instanceof CourseChangedError
        ? '課程已變更。請返回列表重新開啟筆記以確認最新狀態。'
        : '無法將課程標為已畢業，請重試。';
    } finally {
      graduation = choosing ? 'choose' : 'idle';
    }
  }

  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(document, null, 2));
      draftNotice = '已複製未儲存草稿。';
    } catch {
      draftNotice = '無法存取剪貼簿。草稿仍可在此頁選取並複製。';
    }
  }

  function discardDraft() {
    if (window.confirm('確定放棄這份未儲存草稿？')) onclose();
  }

  function viewSavedVersion() {
    viewingSaved = !viewingSaved;
    if (viewingSaved) reconcile();
  }

  function discardAndUseSaved() {
    if (latest && window.confirm('確定放棄本機草稿並載入已儲存版本？')) useSaved(latest);
  }

  async function deleteNote() {
    const { phase, version } = status;
    if (phase !== 'idle' || version === null || leaving || confirming || deleting) return;
    if (!window.confirm('確定刪除這份筆記？已認收的卡片和複習進度會保留。')) return;
    deleting = true;
    deletionError = '';
    try {
      await notes.remove({ id: base.id, version, courseVersion: base.courseVersion });
      onclose();
    } catch (error) {
      deletionError = error instanceof NotesRequestError && error.status === 409
        ? '筆記已變更或刪除，或課程已有新版本。請返回列表重新確認。'
        : '無法刪除筆記，請重試。';
    } finally {
      deleting = false;
    }
  }
</script>

<button type="button" class="back-link" onclick={close} disabled={leaving || confirming || deleting || graduation !== 'idle'}>← {onrestore ? '返回課程總覽' : '返回筆記列表'}</button>
<header class="section-header">
  <div>
    <p class="eyebrow">知識學習 · Cornell 筆記 · {courseLabel}</p>
    <h1>{missing && status.phase === 'idle' ? '筆記已刪除' : document.title.trim() || 'Cornell 筆記'}</h1>
    <code>{startingPoint.id.slice(0, 8)}</code>
  </div>
  <div class="save-feedback">
    <span class:error={status.phase === 'error'} role="status">
      {#if status.phase === 'error'}無法儲存，未儲存草稿仍在這裡。
      {:else if missing}已無可讀取的儲存版本
      {:else if readOnly}已畢業 · 唯讀
      {:else if status.phase === 'saving'}儲存中…
      {:else if status.phase === 'pending'}等待自動儲存
      {:else if status.version !== null}已儲存
      {:else}尚未儲存{/if}
    </span>
    {#if !readOnly && status.phase === 'error' && !saveConflict}
      <button type="button" class="secondary-button" onclick={() => autosave.flush()} disabled={graduation !== 'idle'}>重試儲存</button>
    {/if}
    {#if !readOnly && !missing && status.version !== null}
      <button
        type="button"
        class="secondary-button delete-note"
        onclick={deleteNote}
        disabled={status.phase !== 'idle' || leaving || confirming || deleting || graduation !== 'idle'}
      >刪除筆記</button>
    {/if}
    {#if ongraduate && !readOnly && !missing && !saveConflict}
      <button type="button" class="secondary-button" onclick={startGraduation}
        disabled={status.phase === 'saving' || leaving || confirming || deleting || graduation !== 'idle'}>標為已畢業</button>
    {/if}
  </div>
</header>
{#if deletionError}<p role="alert" class="delete-note">{deletionError}</p>{/if}
{#if graduationError}<p role="alert">{graduationError}</p>{/if}
{#if status.phase === 'error'}
  <div class="save-feedback">
    {#if saveConflict}
      <p>筆記或課程已變更，保留此裝置上的草稿。</p>
      <button type="button" class="secondary-button" aria-expanded={viewingSaved} onclick={viewSavedVersion}>
        {viewingSaved ? '隱藏已儲存版本' : '查看已儲存版本'}
      </button>
    {/if}
    <button type="button" class="secondary-button" onclick={copyDraft}>複製未儲存草稿</button>
    <button type="button" class="secondary-button" onclick={discardDraft} disabled={graduation !== 'idle'}>放棄草稿並返回</button>
    {#if draftNotice}<p aria-live="polite">{draftNotice}</p>{/if}
  </div>
{/if}
{#if viewingSaved}
  <section class="saved-version" aria-label="已儲存版本">
    {#if latest && latestReview}
      <h2>{latest.document.title.trim() || 'Cornell 筆記'}</h2>
      {#if latest.courseStatus === 'graduated'}<p>已畢業 · 唯讀</p>{/if}
      {#if latest.document.name.trim()}<p>顯示名稱：{latest.document.name}</p>{/if}
      {#each latest.document.rows as row, index (row.id)}
        <h3>筆記列 {index + 1}</h3>
        <ContentField label="提示題" content={row.cue} />
        <RecallReview {row} unresolved={latestReview.rows[index].unresolved} />
      {/each}
      <ContentField label="全篇小結" content={latest.document.summary} />
      <button type="button" class="secondary-button" onclick={discardAndUseSaved}>放棄草稿並載入已儲存版本</button>
    {:else if missing || status.version === null}
      <p>目前沒有可讀取的已儲存版本。</p>
    {:else}
      <p>暫時無法讀取新版。可再次查看，未儲存草稿仍保留。</p>
    {/if}
  </section>
{/if}
{#if graduation !== 'idle'}
  <section role="group" aria-label="畢業前處理未儲存草稿" class="graduation">
    <p>將「{courseLabel}」標為已畢業前，請決定如何處理這份草稿。尚未認收的候選卡片會放棄。</p>
    <div class="save-feedback">
      <button type="button" class="primary-button" onclick={() => graduate(true)} disabled={graduation === 'submitting' || saveConflict}>儲存並畢業</button>
      <button type="button" class="secondary-button" onclick={() => graduate(false)} disabled={graduation === 'submitting'}>放棄草稿並畢業</button>
      <button type="button" class="secondary-button" onclick={cancelGraduation} disabled={graduation === 'submitting'}>取消</button>
    </div>
  </section>
{/if}

{#snippet noteField(address: ContentFieldAddress, content: StructuredContent, editable = true)}
  <div data-note-field={address.field}>
    <ContentField
      label={fieldLabels[address.field]}
      {content}
      inlineFormulas
      placeholder={editable ? fieldHints[address.field] : undefined}
      onedit={editable ? (next) => editField(address, next) : undefined}
      onactivate={editable ? (blockId, input) => {
        focusedField = { ...address, blockId, input };
        insertionError = '';
      } : undefined}
    />
  </div>
{/snippet}

{#snippet rowHeading(id: string, number: number)}
  <div class="row-heading">
    <p>筆記列 {number}</p>
    {#if !readOnly}
      <button type="button" class="delete-row" aria-label={`刪除筆記列 ${number}`} onclick={() => deleteRow(id)}
        disabled={leaving || confirming}>刪除筆記列</button>
    {/if}
  </div>
{/snippet}

{#if !missing || status.phase !== 'idle'}
<div class="editor" bind:this={editor} inert={deleting || graduation !== 'idle'}>
  {#if readOnly}
    {#if document.name.trim()}<p>顯示名稱：{document.name}</p>{/if}
  {:else}
    <div class="note-identity">
      <label>筆記標題
        <input value={document.title} oninput={(event) => edit({ ...document, title: event.currentTarget.value })} />
      </label>
      <label>顯示名稱（選填）
        <input value={document.name} oninput={(event) => edit({ ...document, name: event.currentTarget.value })}
          placeholder="未填寫時顯示筆記標題" />
      </label>
    </div>
    <ol class="learning-guide" aria-label="筆記引導">
      {#each cornellSteps as step, index (step)}
        <li aria-current={index === stepIndex ? 'step' : undefined}>
          {#if index < stepIndex}
            <button type="button" aria-label={guidance[step].label} onclick={() => moveToStep(step)}>{guidance[step].label}</button>
          {:else}
            <strong>{guidance[step].label}</strong>
          {/if}
          <span>{guidance[step].hint}</span>
        </li>
      {/each}
    </ol>
    <h2 class="step-heading" tabindex="-1" bind:this={stepHeading}>{guidance[document.step].label}</h2>
    {#if target}<ContentToolbar target={targetLabel} error={insertionError} oninsert={insertBlock} />{/if}
  {/if}

  {#if !readOnly && document.step === 'questions'}
    <section class="question-list" aria-label="提示題編輯">
      {#each document.rows as row, index (row.id)}
        <div class="question-row" role="group" aria-label={`筆記列 ${index + 1}`} data-note-row-id={row.id}>
          {@render rowHeading(row.id, index + 1)}
          {@render noteField({ rowId: row.id, field: 'cue' }, row.cue)}
        </div>
      {/each}
    </section>
    <div class="step-actions">
      <button type="button" class="secondary-button" onclick={() => edit({ ...document, rows: [...document.rows, newCornellRow()] })}
      >新增筆記列</button>
      <button type="button" class="primary-button" onclick={() => moveToStep('recall')} disabled={!review.canConfirmQuestions}
      >確認提示題</button>
    </div>
    {#if !review.canConfirmQuestions}<p class="step-hint">請至少寫一題，並為使用中的筆記列補齊提示題。</p>{/if}
  {:else}
    <section class="notebook" aria-label="Cornell 筆記本">
      <div class="notebook-columns" aria-hidden="true"><span>提示題</span><span>回想作答</span></div>
      {#each document.rows as row, index (row.id)}
        {#if !review.rows[index].blank}
          <div class="notebook-row" role="group" aria-label={`筆記列 ${index + 1}`} data-note-row-id={row.id}>
            <div class="prompt-column">
              {@render rowHeading(row.id, index + 1)}
              {@render noteField({ rowId: row.id, field: 'cue' }, row.cue, false)}
            </div>
            <div class="answer-column">
              {#if !readOnly && document.step === 'recall'}
                {@render noteField({ rowId: row.id, field: 'recall' }, row.recall)}
              {:else}
                <div data-note-field="recall">
                  <RecallReview {row} unresolved={review.rows[index].unresolved} onedit={!readOnly && document.step === 'review' ? editRow : undefined} />
                </div>
              {/if}
            </div>
          </div>
        {/if}
      {/each}
    </section>
  {/if}

  {#if !readOnly && document.step === 'recall'}
    {#each review.rows as row, index (row.id)}
      {#if !row.blank && !row.hasRecall}<p class="step-hint">筆記列 {index + 1} 缺少回想作答。</p>{/if}
    {/each}
    <div class="step-actions">
      <button type="button" class="primary-button" onclick={() => moveToStep('review')} disabled={!review.canConfirmRecall}
      >確認作答</button>
    </div>
  {:else if !readOnly && document.step === 'review'}
    <p class="step-hint">若無錯漏，可直接確認核對。</p>
    <div class="step-actions">
      <button type="button" class="primary-button" onclick={() => moveToStep('summary')} disabled={!review.canConfirmReview}
      >確認核對</button>
    </div>
  {:else if readOnly || document.step === 'summary'}
    <section class="completion" aria-label="完成筆記">
      {@render noteField({ field: 'summary' }, document.summary, !readOnly)}
      <div class="completion-actions">
        <p class="completion-state" aria-live="polite">
          {#if document.confirmation === null}未完成
          {:else if status.phase === 'idle'}已完成
          {:else if status.phase === 'error'}完成確認尚未儲存
          {:else}已確認，等待儲存…{/if}
        </p>
        {#if !readOnly && document.confirmation === null}
          <button type="button" class="primary-button" onclick={confirm} disabled={!review.ready || confirming || leaving}>確認完成</button>
        {/if}
      </div>
      {#if !readOnly}
        {#if wasCompleted && document.confirmation === null}<p>出題內容已變更，請重新核對並確認完成。</p>{/if}
        {#if !review.hasSummary}<p>請寫下全篇小結。</p>{/if}
        {#if !review.canConfirmReview}<p>請回到前面的步驟補齊提示題及作答，或處理勘誤。</p>{/if}
      {/if}
    </section>
  {/if}
</div>
{/if}

{#if hasCardTools && cardGeneration}
  <div hidden={!(invalidated && !canGenerate) && (status.phase !== 'idle' || document.step !== 'summary' || !canGenerate)}
    inert={deleting || graduation !== 'idle'}>
    {@render cardGeneration(base.id, base, !canGenerate)}
  </div>
{/if}

<style>
  code { display: inline-block; color: var(--muted); margin-top: 0.5rem; }
  h1 { overflow-wrap: anywhere; }
  .editor { display: grid; gap: 1rem; margin-top: 1.75rem; }
  .note-identity { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: 1rem; }
  .note-identity label { display: grid; gap: 0.4rem; color: var(--ink); font-size: 0.95rem; }
  .note-identity input {
    width: 100%; padding: 0.6rem 0.75rem; border: 1px solid var(--edge); border-radius: 0.5rem;
    background: var(--paper); color: var(--ink); font: inherit;
  }
  .save-feedback { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }

  .graduation, .saved-version { padding: 1rem; border: 1px solid var(--edge); border-radius: 0.85rem; background: var(--paper); }
  .saved-version { margin-block: 1rem; }
  .graduation p { margin: 0 0 0.75rem; }

  .save-feedback span { font-size: 0.9rem; color: var(--green-ink); }
  .save-feedback span.error { color: var(--coral-ink); }
  .delete-note { color: var(--coral-ink); }

  .question-list, .notebook, .completion {
    min-width: 0;
    border: 1px solid var(--edge);
    border-radius: 0.85rem;
    background: var(--paper);
  }

  .question-row { padding: 1rem; }
  .notebook { --content-label-display: none; }
  .notebook-columns, .notebook-row { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 7fr); }
  .notebook-columns { border-radius: 0.85rem 0.85rem 0 0; background: var(--coral-soft); color: var(--coral-ink); font-weight: 650; }
  .notebook-columns > span, .prompt-column, .answer-column { min-width: 0; padding: 0.8rem 1rem; }
  .notebook-columns > span:first-child, .prompt-column { border-inline-end: 1px solid var(--coral-pink); }
  .notebook-row, .question-row + .question-row { border-block-start: 1px solid var(--edge); }
  .prompt-column { background: #fff6ef; overflow-wrap: anywhere; }
  .notebook-row:last-child .prompt-column { border-end-start-radius: 0.85rem; }
  .answer-column { --content-input-background: transparent; --content-input-edge: transparent; }
  .row-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.3rem; margin-block-end: 0.55rem; }
  .row-heading p { margin: 0; color: var(--muted); font-size: 0.85rem; }
  .delete-row { padding: 0.3rem 0.5rem; border: 1px solid var(--edge); border-radius: 0.45rem; background: var(--paper); color: var(--coral-ink); font-size: 0.8rem; }
  .delete-row:not(:disabled):hover { border-color: var(--coral-ink); background: var(--coral-soft); }
  .learning-guide {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 1rem;
    margin: 0;
    padding: 0.8rem 1.2rem;
    list-style-position: inside;
    color: var(--muted);
    background: var(--coral-soft);
    border-radius: 0.75rem;
    font-size: 0.9rem;
  }
  .learning-guide li { padding: 0.25rem 0.35rem; }
  .learning-guide li[aria-current='step'] {
    outline: 2px solid color-mix(in srgb, var(--coral-green) 30%, var(--green-ink));
  }
  .learning-guide span { display: block; padding-inline-start: 1.15em; }
  .learning-guide strong { color: var(--ink); }
  .learning-guide button {
    padding: 0; border: 0; background: transparent; color: var(--coral-ink); font-weight: 650; text-decoration: underline;
  }
  .step-heading { margin: 0; font-size: 1.35rem; }
  .step-actions, .completion-actions { display: flex; align-items: center; justify-content: flex-end; gap: 0.6rem; }
  .step-hint { margin: 0; font-size: 0.9rem; }
  [data-note-field='cue'] { --content-input-background: #fff5f0; }
  [data-note-field='summary'] { --content-input-background: #f3f8ed; }
  .completion { padding: 1rem; }
  .completion-actions { justify-content: space-between; margin-block-start: 0.75rem; }
  .completion-state { margin: 0; color: var(--green-ink); font-weight: 650; }
  .step-actions button:disabled, .completion button:disabled { opacity: 0.55; }
</style>
