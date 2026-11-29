<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import AiConnectionSettings from './AiConnectionSettings.svelte';
  import AiErrorMessage from './AiErrorMessage.svelte';
  import CardEditor from './CardEditor.svelte';
  import CardSourceEditor from './CardSourceEditor.svelte';
  import SavedCardEditor from './SavedCardEditor.svelte';
  import type { AiSettingsRepository, ConsentedAiSettings } from './lib/ai-settings';
  import { hasCardContent, type CardSides } from './lib/card-content';
  import {
    buildCardDocument, cardSourceOptions, commitWithCardSource, evaluateCardReply, formatCardPrompt, InvalidCardReplyError,
    loadCardRewriteSource, loadCardSource, StaleCardSourceError, type CardDraft, type CardQuote, type CardRewriteSource, type CardSource,
  } from './lib/card-generation';
  import { CardAlreadyExistsError, CardChangedError, NotebookChangedError, type CardRepository, type SavedCard } from './lib/cards';
  import { CourseChangedError, type CourseReference } from './lib/courses';
  import type { NoteRepository } from './lib/notes';
  import { AiServiceError, relayUnavailable } from './lib/openai-client';

  type Rewrite = Readonly<{
    card: SavedCard;
    source: CardRewriteSource;
    onadopt: (card: SavedCard) => Promise<void>;
    oncancel: () => void;
  }>;
  let { notes, cards, aiSettings, target, unavailable = false }: {
    notes: NoteRepository;
    cards: CardRepository;
    aiSettings?: AiSettingsRepository;
    target: { noteId: string; course: CourseReference } | Rewrite;
    unavailable?: boolean;
  } = $props();
  type Candidate = CardDraft & Readonly<{ id: string }>;
  const rewrite = $derived('card' in target ? target : null);
  let mode = $state<'manual' | 'api' | null>(null);
  let relayEnabled = $state<boolean | null>(null);
  let showSettings = $state(false);
  const apiMode = $derived(relayEnabled === true && mode === 'api');
  let source = $state.raw<CardSource | null>(untrack(() => rewrite?.source ?? null));
  const prompt = $derived(source ? formatCardPrompt(source) : '');
  const sourceOptions = $derived(source ? cardSourceOptions(source) : []);
  const heading = $derived(rewrite ? 'AI 建議改寫' : '產生候選卡片');
  let reply = $state('');
  let candidates = $state.raw<Candidate[]>([]);
  let replacement = $state.raw<Candidate | null>(null);
  let sourceStale = $state(false);
  let courseStale = $state(false);
  const sourceCourseChanged = $derived(!!source && 'noteId' in target
    && source.course.courseVersion !== target.course.courseVersion);
  const cannotUseSource = $derived(unavailable || sourceCourseChanged || courseStale || sourceStale);
  const cannotGenerate = $derived(unavailable || (rewrite !== null && courseStale));
  let busy = $state(false);
  let notice = $state('');
  let error = $state<string | AiServiceError>('');
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());

  function clearSource() {
    source = null;
    sourceStale = false;
    reply = '';
    candidates = [];
    replacement = null;
  }

  function staleCourse() {
    courseStale = true;
    error = rewrite
      ? '課程已變更。請重新整理卡庫後再取得改寫建議。'
      : '課程已變更。請重新開啟筆記後再產生候選卡片。';
  }

  function staleSource() {
    sourceStale = true;
    if (rewrite) {
      error = '來源筆記已變更、刪除或不再是已完成版本。請使用最新完成版本重新取得改寫建議。';
      return;
    }
    error = apiMode
      ? '來源筆記已變更、刪除或不再是已完成版本。請使用最新完成版本重新送出 API 產卡。'
      : '來源筆記已變更、刪除或不再是已完成版本。請使用最新完成版本重新產生提示詞。';
  }

  function loadedSettings(enabled: boolean, consented: boolean) {
    relayEnabled = enabled;
    mode ??= enabled && consented ? 'api' : 'manual';
  }

  function switchMode(next: 'manual' | 'api') {
    if (mode === next || busy || courseStale || unavailable) return;
    mode = next;
    showSettings = false;
    clearSource();
    notice = '';
    error = '';
  }

  async function readCompleteSource() {
    try {
      return 'card' in target
        ? await loadCardRewriteSource(notes, target.card.document.source, target.card)
        : await loadCardSource(notes, target.noteId, target.course);
    } catch (failure) {
      if (failure instanceof CourseChangedError) staleCourse();
      else error = rewrite
        ? '無法讀取改寫的來源。請確認來源已完成且卡片仍有更新提醒。'
        : '無法讀取已完成的來源筆記。請確認最新版本已儲存並完成。';
      return null;
    }
  }

  async function generate() {
    if (busy || cannotGenerate) return;
    // A manual action taken during the settings read is an explicit mode choice.
    mode ??= 'manual';
    busy = true;
    courseStale = false;
    clearSource();
    notice = '';
    error = '';
    try {
      source = await readCompleteSource();
    } finally {
      busy = false;
    }
  }

  async function preview(current: CardSource, text: string) {
    const drafts = await evaluateCardReply(notes, current, text);
    if (lifetime.signal.aborted || cannotUseSource) return;
    if (rewrite) {
      const draft = drafts[0];
      replacement = draft ? { ...draft, id: crypto.randomUUID() } : null;
      if (!replacement) notice = '回覆未提出改寫建議。';
      return;
    }
    candidates = drafts.map((draft) => ({ ...draft, id: crypto.randomUUID() }));
    if (candidates.length === 0) notice = '回覆未提出候選卡片。';
  }

  function showReplyError(failure: unknown) {
    if (lifetime.signal.aborted) return;
    if (failure instanceof StaleCardSourceError) staleSource();
    else if (failure instanceof CourseChangedError) staleCourse();
    else if (failure instanceof InvalidCardReplyError) {
      error = apiMode
        ? 'AI 回覆的格式或來源引用不符合要求。請重試或改用手動模式。'
        : 'AI 回覆的格式或來源引用不符合要求。請貼上這次提示詞的完整回覆。';
    } else if (failure instanceof AiServiceError) error = failure;
    else error = '無法核對來源筆記，請重試。';
  }

  async function generateWithApi(settings: ConsentedAiSettings | null) {
    if (!aiSettings || !settings || busy || cannotGenerate) return;
    busy = true;
    courseStale = false;
    clearSource();
    notice = '';
    error = '';
    try {
      const current = await readCompleteSource();
      if (!current || lifetime.signal.aborted || unavailable) return;
      source = current;
      notice = rewrite ? '正在向所選 AI 服務請求改寫建議…' : '正在向所選 AI 服務請求候選卡片…';
      const text = await aiSettings.complete(settings, formatCardPrompt(current), lifetime.signal);
      notice = '';
      await preview(current, text);
    } catch (failure) {
      notice = '';
      showReplyError(failure);
    } finally {
      busy = false;
    }
  }

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(prompt);
      notice = '已複製提示詞。';
    } catch {
      notice = '無法存取剪貼簿，請從欄位選取並複製提示詞。';
    }
  }

  async function evaluate() {
    if (!source || busy || cannotUseSource) return;
    busy = true;
    notice = '';
    error = '';
    try {
      await preview(source, reply);
    } catch (failure) {
      showReplyError(failure);
    } finally {
      busy = false;
    }
  }

  function edit(id: string, changes: Partial<CardDraft>) {
    candidates = candidates.map((candidate) => candidate.id === id ? { ...candidate, ...changes } : candidate);
  }

  function editReplacementSources(sources: readonly CardQuote[]) {
    if (replacement) replacement = { ...replacement, sources };
  }

  function skip(id: string) {
    candidates = candidates.filter((candidate) => candidate.id !== id);
  }

  async function accept(candidate: Candidate) {
    if (!source || busy || cannotUseSource) return;
    busy = true;
    notice = '';
    error = '';
    try {
      const document = await buildCardDocument(candidate, source);
      await commitWithCardSource(notes, source, (generation, course) => cards.create(candidate.id, document, generation, course));
      skip(candidate.id);
      notice = '卡片已認收，可到卡庫查看。';
    } catch (failure) {
      if (failure instanceof StaleCardSourceError) staleSource();
      else if (failure instanceof CourseChangedError) staleCourse();
      else if (failure instanceof NotebookChangedError) error = '筆記正在更新，請重試認收。';
      else if (failure instanceof CardAlreadyExistsError) {
        skip(candidate.id);
        notice = '這張卡片已認收，請到卡庫查看已儲存的內容。';
      } else {
        error = '無法確認卡片是否已認收。請重試，或到卡庫查看。';
      }
    } finally {
      busy = false;
    }
  }

  async function adopt(sides: CardSides, resetProgress: boolean) {
    if (!rewrite || !source || !replacement || busy || cannotUseSource) return;
    const { card, onadopt } = rewrite;
    busy = true;
    notice = '';
    error = '';
    try {
      const document = await buildCardDocument({ ...sides, sources: replacement.sources }, source);
      const metadata = await commitWithCardSource(notes, source, (notebookGeneration) => cards.update(card, document, {
        notebookGeneration,
        resetScheduleVersion: resetProgress ? card.scheduleVersion : undefined,
      }));
      await onadopt({ ...metadata, document });
    } catch (failure) {
      if (failure instanceof StaleCardSourceError) staleSource();
      else if (failure instanceof CourseChangedError) staleCourse();
      else if (failure instanceof NotebookChangedError) error = '筆記正在更新，請重試採用。';
      else if (failure instanceof CardChangedError) error = '卡片內容或複習進度已有新版本，建議仍在此頁。可放棄改寫後重新整理卡庫。';
      else error = '無法確認是否已採用改寫。請重試，或放棄後重新整理卡庫。';
    } finally {
      busy = false;
    }
  }
</script>

<section aria-label={heading}>
  <h2>{heading}</h2>
  {#if unavailable || sourceCourseChanged}<p>筆記、卡片或課程已變更。這次的草稿仍可查看，無法依舊版本提交。</p>{/if}
  {#if aiSettings}
    <div class="modes" role="group" aria-label={rewrite ? '改寫方式' : '產卡方式'}>
      <button type="button" class="secondary-button" aria-pressed={!apiMode} onclick={() => switchMode('manual')} disabled={busy || courseStale || unavailable}>手動模式</button>
      <button type="button" class="secondary-button" aria-pressed={apiMode} onclick={() => switchMode('api')} disabled={busy || courseStale || unavailable || relayEnabled !== true}>API 模式</button>
      {#if !apiMode}
        <button type="button" class="secondary-button" onclick={() => showSettings = !showSettings} aria-expanded={showSettings} disabled={busy}>AI 連線設定</button>
      {/if}
    </div>
    {#if apiMode}<p>按下送出後，Worker 會將這份已完成筆記的出題依據轉發給你設定的 AI 服務和模型。</p>{/if}
    {#if relayEnabled === false && !showSettings}<p>{relayUnavailable}</p>{/if}
    <AiConnectionSettings repository={aiSettings} visible={apiMode || showSettings} disabled={busy} onload={loadedSettings}>
      {#snippet children(settings)}
        {#if apiMode}
          <button type="button" class="primary-button" onclick={() => generateWithApi(settings)} disabled={busy || cannotGenerate || !settings}>
            {rewrite ? '送出出題依據並請 AI 改寫' : '送出出題依據並產卡'}
          </button>
        {/if}
      {/snippet}
    </AiConnectionSettings>
  {/if}
  {#if !apiMode}
    <p>複製提示詞到你選擇的 AI 聊天服務，再把回覆貼回此處。</p>
    <button type="button" class="secondary-button" onclick={generate} disabled={busy || cannotGenerate}>產生純文字提示詞</button>
    {#if prompt}
      <label>
        純文字提示詞
        <textarea readonly value={prompt} rows="8"></textarea>
      </label>
      <button type="button" class="secondary-button" onclick={copyPrompt} disabled={busy || cannotUseSource}>複製提示詞</button>
      <label>
        AI 回覆
        <textarea bind:value={reply} rows="6" disabled={busy} readonly={cannotUseSource}></textarea>
      </label>
      <button type="button" class="secondary-button" onclick={evaluate} disabled={busy || cannotUseSource || !reply.trim()}>驗證 AI 回覆</button>
    {/if}
  {/if}
  <AiErrorMessage {error} />
  {#if notice}<p aria-live="polite">{notice}</p>{/if}
  {#if rewrite}
    {#if replacement}
      <article aria-label="改寫建議">
        <h3>改寫建議</h3>
        <CardSourceEditor options={sourceOptions} sources={replacement.sources} disabled={busy || cannotUseSource} onedit={editReplacementSources} />
        {#key replacement.id}
          <SavedCardEditor
            initial={replacement}
            saving={busy}
            onsave={adopt}
            oncancel={rewrite.oncancel}
            submitLabel="採用改寫"
            cancelLabel="放棄改寫"
            submitDisabled={cannotUseSource || replacement.sources.length === 0}
          />
        {/key}
      </article>
    {:else}
      <button type="button" class="secondary-button" onclick={rewrite.oncancel}>放棄改寫</button>
    {/if}
  {/if}
  {#each candidates as candidate, index (candidate.id)}
    <article aria-label={`候選卡片 ${index + 1}`}>
      <h3>候選卡片 {index + 1}</h3>
      <fieldset disabled={busy}>
        <CardEditor value={candidate} onedit={(next) => edit(candidate.id, next)} />
        <CardSourceEditor options={sourceOptions} sources={candidate.sources} onedit={(sources) => edit(candidate.id, { sources })} />
        <div class="actions">
          <button type="button" class="secondary-button" onclick={() => skip(candidate.id)}>略過</button>
          <button
            type="button"
            class="primary-button"
            onclick={() => accept(candidate)}
            disabled={cannotUseSource || candidate.sources.length === 0 || !hasCardContent(candidate.front) || !hasCardContent(candidate.back)}
          >認收</button>
        </div>
      </fieldset>
    </article>
  {/each}
</section>

<style>
  section { display: grid; justify-items: start; gap: 0.65rem; margin-top: 1rem; padding: 1rem; border: 1px solid var(--edge); border-radius: 0.85rem; background: var(--paper); }
  h2, p { margin: 0; }
  label { display: grid; gap: 0.35rem; width: 100%; }
  textarea { width: 100%; resize: vertical; padding: 0.65rem; color: var(--ink); background: #fffaf1; border: 1px solid var(--edge); border-radius: 0.5rem; }
  article { width: 100%; padding: 1rem; border: 1px solid var(--edge); border-radius: 0.85rem; }
  h3 { margin: 0 0 0.65rem; }
  fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
  .modes { display: flex; gap: 0.5rem; }
  .modes [aria-pressed='true'] { background: var(--green-soft); color: var(--green-ink); }
  .actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 0.65rem; }
</style>
