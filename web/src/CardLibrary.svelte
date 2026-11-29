<script lang="ts">
  import { onMount } from 'svelte';
  import CardGeneration from './CardGeneration.svelte';
  import ContentField from './ContentField.svelte';
  import SavedCardEditor from './SavedCardEditor.svelte';
  import type { AiSettingsRepository } from './lib/ai-settings';
  import type { CardDocument } from './lib/card-content';
  import { loadCardRewriteSource, StaleCardSourceError, type CardRewriteSource } from './lib/card-generation';
  import { checkCardSources, type CardSourceCheck } from './lib/card-source-check';
import { CardChangedError, type CardRepository, type SavedCard } from './lib/cards';
  import { CourseChangedError } from './lib/courses';
  import type { NoteRepository } from './lib/notes';

  let { notes, cards, aiSettings, courseId, courseName, refreshCourseNames, backLabel, onclose }: {
    notes: NoteRepository;
    cards: CardRepository;
    aiSettings?: AiSettingsRepository;
    courseId?: string;
    courseName: (id: string) => string;
    refreshCourseNames: () => Promise<void>;
    backLabel: string;
    onclose: () => void;
  } = $props();
  let saved = $state.raw<CardSourceCheck[]>([]);
  let loading = $state(true);
  let loadFailed = $state(false);
  type Edit = { id: string; mode: 'manual' } | { id: string; mode: 'rewrite'; source: CardRewriteSource };
  let editing = $state.raw<Edit | null>(null);
  let saving = $state(false);
  let saveError = $state<{ id: string; message: string } | null>(null);

  async function refresh() {
    loading = true;
    loadFailed = false;
    saveError = null;
    try {
      const loaded = await cards.list(courseId);
      if (courseId === undefined && loaded.length > 0) await refreshCourseNames();
      saved = await checkCardSources(notes, loaded);
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  }

  function editCard(next: Edit | null) {
    editing = next;
    saveError = null;
  }

  async function openRewrite(card: SavedCard) {
    saving = true;
    saveError = null;
    try {
      const source = await loadCardRewriteSource(notes, card.document.source, card);
      editCard({ id: card.id, mode: 'rewrite', source });
    } catch (error) {
      let message = '無法讀取改寫的來源筆記，請重試。';
      if (error instanceof CourseChangedError) message = '課程已變更，請重新整理卡庫。';
      else if (error instanceof StaleCardSourceError) message = '改寫需要已完成的來源及卡片更新提醒。請重新整理卡庫。';
      saveError = { id: card.id, message };
    } finally {
      saving = false;
    }
  }

  async function showUpdatedCard(card: SavedCard) {
    const [updated] = await checkCardSources(notes, [card]);
    saved = saved.map((entry) => entry.card.id === card.id ? updated : entry);
    editCard(null);
  }

  async function saveCard(card: SavedCard, document: CardDocument, resetProgress = false) {
    saving = true;
    saveError = null;
    try {
      const options = resetProgress ? { resetScheduleVersion: card.scheduleVersion } : undefined;
      const metadata = await cards.update(card, document, options);
      await showUpdatedCard({ ...metadata, document });
    } catch (error) {
      let message = '無法儲存卡片，請重試。';
      if (error instanceof CourseChangedError) {
        message = editing === null
          ? '課程已變更，請重新整理卡庫。'
          : '課程已變更，未儲存的草稿仍在這裡。可取回草稿後重新整理卡庫。';
      } else if (error instanceof CardChangedError) {
        message = editing === null
          ? '卡片已有新版本。請重新整理卡庫。'
          : '卡片內容或複習進度已有新版本，未儲存的草稿仍在這裡。可取消編輯後重新整理卡庫。';
      }
      saveError = { id: card.id, message };
    } finally {
      saving = false;
    }
  }

  onMount(() => { void refresh(); });
</script>

<button type="button" class="back-link" onclick={onclose} disabled={saving || editing !== null}>← {backLabel}</button>
<header class="section-header">
  <div>
    <p class="eyebrow">知識學習{courseId ? ` · ${courseName(courseId)}` : ''}</p>
    <h1>{courseId ? '課程卡片' : '卡庫'}</h1>
  </div>
  <button type="button" class="secondary-button" onclick={refresh} disabled={loading || saving || editing !== null}>重新整理卡庫</button>
</header>
{#if loading}
  <p role="status">讀取卡庫中…</p>
{:else if loadFailed}
  <p role="alert">無法讀取卡庫。 <button type="button" class="secondary-button" onclick={refresh}>重新整理</button></p>
{:else if saved.length === 0}
  <p>{courseId ? '這門課程' : '卡庫'}還沒有已認收的卡片。</p>
{:else}
  {#each saved as entry (entry.card.id)}
    {@const { card, status } = entry}
    <article aria-label={`卡片 ${card.id.slice(0, 8)}`}>
      <header>
        <h2>卡片 <code>{card.id.slice(0, 8)}</code></h2>
        {#if card.courseStatus === 'graduated'}<span>已畢業 · 唯讀</span>
        {:else if card.lastReviewedAt === null}<span>可首次複習</span>{/if}
      </header>
      {#if courseId === undefined}<p>課程：{courseName(card.courseId)}</p>{/if}
      {#if 'acknowledgedDocument' in entry}
        <p><strong>卡片更新提醒</strong>：{status === 'deleted' ? '來源筆記已刪除。' : '來源引用的內容已變更。'}</p>
      {:else if status === 'unavailable'}
        <p>暫時無法核對來源。請重新整理卡庫。</p>
      {/if}
      {#if editing?.id === card.id}
        {#if editing.mode === 'rewrite'}
          <CardGeneration {notes} {cards} {aiSettings} target={{
            card, source: editing.source, onadopt: showUpdatedCard, oncancel: () => editCard(null),
          }} />
        {:else}
          {@const initial = 'acknowledgedDocument' in entry ? entry.acknowledgedDocument : card.document}
          <SavedCardEditor
            {initial}
            {saving}
            onsave={(sides, resetProgress) => saveCard(card, { ...initial, ...sides }, resetProgress)}
            oncancel={() => editCard(null)}
          />
        {/if}
      {:else}
        <div class="sides">
          <ContentField label="正面" content={card.document.front} />
          <ContentField label="背面" content={card.document.back} />
        </div>
        {#if card.courseStatus === 'active'}
          <div class="actions">
            {#if 'acknowledgedDocument' in entry}
              <button type="button" class="secondary-button" onclick={() => saveCard(card, entry.acknowledgedDocument)} disabled={saving || editing !== null}>保留原卡</button>
              {#if entry.canRewrite}
                <button type="button" class="secondary-button" onclick={() => openRewrite(card)} disabled={saving || editing !== null}>請 AI 建議改寫</button>
              {/if}
            {/if}
            <button type="button" class="secondary-button" onclick={() => editCard({ id: card.id, mode: 'manual' })} disabled={saving || editing !== null}>手動改卡</button>
          </div>
        {/if}
      {/if}
      {#if saveError?.id === card.id}<p role="alert">{saveError.message}</p>{/if}
    </article>
  {/each}
{/if}

<style>
  article { margin-top: 1rem; padding: 1rem; border: 1px solid var(--edge); border-radius: 0.85rem; background: var(--paper); }
  article header { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin-bottom: 0.75rem; }
  h2 { margin: 0; font-size: 1.05rem; }
  code { color: var(--muted); }
  span { color: var(--green-ink); }
  .sides { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
  .actions { display: flex; gap: 0.5rem; justify-content: flex-end; margin-top: 0.75rem; }
</style>
