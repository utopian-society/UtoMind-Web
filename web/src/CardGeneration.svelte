<script lang="ts">
  import { onDestroy } from 'svelte';
  import AiConnectionSettings from './AiConnectionSettings.svelte';
  import CardEditor from './CardEditor.svelte';
  import type { AiSettingsRepository } from './lib/ai-settings';
  import { hasCardContent, type CardSides } from './lib/card-content';
  import {
    buildCardDocument, commitWithCardSource, evaluateCardReply, formatCardPrompt, InvalidCardReplyError,
    loadCardSource, StaleCardSourceError, type CardDraft, type CardSource,
  } from './lib/card-generation';
  import { CardAlreadyExistsError, NotebookChangedError, type CardRepository } from './lib/cards';
  import type { NoteRepository } from './lib/notes';
  import { AiServiceError, InvalidAiResponseError, requestAiCompletion, type AiSettings } from './lib/openai-client';

  let { notes, cards, aiSettings, noteId }: {
    notes: NoteRepository;
    cards: CardRepository;
    aiSettings?: AiSettingsRepository;
    noteId: string;
  } = $props();
  type Candidate = CardDraft & Readonly<{ id: string }>;
  let apiMode = $state(false);
  let source = $state.raw<CardSource | null>(null);
  const prompt = $derived(source ? formatCardPrompt(source) : '');
  let reply = $state('');
  let candidates = $state.raw<Candidate[]>([]);
  let busy = $state(false);
  let notice = $state('');
  let error = $state('');
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());

  function clearSource() {
    source = null;
    reply = '';
    candidates = [];
  }

  function staleSource() {
    clearSource();
    error = apiMode
      ? '來源筆記已變更、刪除或不再是已完成版本。請使用最新完成版本重新送出 API 產卡。'
      : '來源筆記已變更、刪除或不再是已完成版本。請使用最新完成版本重新產生提示詞。';
  }

  function switchMode(useApi: boolean) {
    if (apiMode === useApi || busy) return;
    apiMode = useApi;
    clearSource();
    notice = '';
    error = '';
  }

  async function readCompleteSource() {
    try {
      return await loadCardSource(notes, noteId);
    } catch {
      error = '無法讀取已完成的來源筆記。請確認最新版本已儲存並完成。';
      return null;
    }
  }

  async function generate() {
    busy = true;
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
    if (lifetime.signal.aborted) return;
    candidates = drafts.map((draft) => ({ ...draft, id: crypto.randomUUID() }));
    if (candidates.length === 0) notice = '回覆未提出候選卡片。';
  }

  function showReplyError(failure: unknown) {
    if (lifetime.signal.aborted) return;
    if (failure instanceof StaleCardSourceError) staleSource();
    else if (failure instanceof InvalidCardReplyError || failure instanceof InvalidAiResponseError) {
      error = apiMode
        ? 'AI 回覆的格式或來源引用不符合要求。請重試或改用手動模式。'
        : 'AI 回覆的格式或來源引用不符合要求。請貼上這次提示詞的完整回覆。';
    } else if (failure instanceof AiServiceError) error = failure.message;
    else error = '無法核對來源筆記，請重試。';
  }

  async function generateWithApi(settings: AiSettings | null) {
    if (!settings || busy) return;
    busy = true;
    clearSource();
    notice = '';
    error = '';
    try {
      const current = await readCompleteSource();
      if (!current || lifetime.signal.aborted) return;
      source = current;
      notice = '正在向所選 AI 服務請求候選卡片…';
      const text = await requestAiCompletion(settings, formatCardPrompt(current), lifetime.signal);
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
    if (!source || busy) return;
    busy = true;
    candidates = [];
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

  function edit(id: string, sides: CardSides) {
    candidates = candidates.map((candidate) => candidate.id === id ? { ...candidate, ...sides } : candidate);
  }

  function skip(id: string) {
    candidates = candidates.filter((candidate) => candidate.id !== id);
  }

  async function accept(candidate: Candidate) {
    if (!source || busy) return;
    busy = true;
    notice = '';
    error = '';
    try {
      const document = await buildCardDocument(candidate, source);
      await commitWithCardSource(notes, source, (generation) => cards.create(candidate.id, document, generation));
      skip(candidate.id);
      notice = '卡片已認收，可到卡庫查看。';
    } catch (failure) {
      if (failure instanceof StaleCardSourceError) staleSource();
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
</script>

<section aria-label="產生候選卡片">
  <h2>產生候選卡片</h2>
  {#if aiSettings}
    <div class="modes" role="group" aria-label="產卡方式">
      <button type="button" class="secondary-button" aria-pressed={!apiMode} onclick={() => switchMode(false)} disabled={busy}>手動模式</button>
      <button type="button" class="secondary-button" aria-pressed={apiMode} onclick={() => switchMode(true)} disabled={busy}>API 模式</button>
    </div>
  {/if}
  {#if apiMode && aiSettings}
    <p>按下送出後，瀏覽器會將這份已完成筆記的出題依據送到你設定的 AI 服務和模型。</p>
    <AiConnectionSettings repository={aiSettings} disabled={busy}>
      {#snippet children(settings)}
        <button type="button" class="primary-button" onclick={() => generateWithApi(settings)} disabled={busy || !settings}>送出出題依據並產卡</button>
      {/snippet}
    </AiConnectionSettings>
  {:else}
    <p>複製提示詞到你選擇的 AI 聊天服務，再把回覆貼回此處。</p>
    <button type="button" class="secondary-button" onclick={generate} disabled={busy}>產生純文字提示詞</button>
    {#if prompt}
      <label>
        純文字提示詞
        <textarea readonly value={prompt} rows="8"></textarea>
      </label>
      <button type="button" class="secondary-button" onclick={copyPrompt} disabled={busy}>複製提示詞</button>
      <label>
        AI 回覆
        <textarea bind:value={reply} rows="6" disabled={busy}></textarea>
      </label>
      <button type="button" class="secondary-button" onclick={evaluate} disabled={busy || !reply.trim()}>驗證 AI 回覆</button>
    {/if}
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p aria-live="polite">{notice}</p>{/if}
  {#each candidates as candidate, index (candidate.id)}
    <article aria-label={`候選卡片 ${index + 1}`}>
      <h3>候選卡片 {index + 1}</h3>
      <fieldset disabled={busy}>
        <CardEditor value={candidate} onedit={(next) => edit(candidate.id, next)} />
        <div class="actions">
          <button type="button" class="secondary-button" onclick={() => skip(candidate.id)}>略過</button>
          <button
            type="button"
            class="primary-button"
            onclick={() => accept(candidate)}
            disabled={!hasCardContent(candidate.front) || !hasCardContent(candidate.back)}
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
  [role='alert'] { color: var(--coral-ink); }
</style>
