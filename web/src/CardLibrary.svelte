<script lang="ts">
  import { onMount } from 'svelte';
  import ContentField from './ContentField.svelte';
  import SavedCardEditor from './SavedCardEditor.svelte';
  import type { CardDocument } from './lib/card-content';
  import { checkCardSources, type CardSourceCheck } from './lib/card-source-check';
  import { CardChangedError, type CardRepository, type SavedCard } from './lib/cards';
  import type { NoteRepository } from './lib/notes';

  let { notes, cards, onclose }: { notes: NoteRepository; cards: CardRepository; onclose: () => void } = $props();
  let saved = $state.raw<CardSourceCheck[]>([]);
  let loading = $state(true);
  let loadFailed = $state(false);
  let editingId = $state<string | null>(null);
  let saving = $state(false);
  let saveError = $state<{ id: string; message: string } | null>(null);

  async function refresh() {
    loading = true;
    loadFailed = false;
    saveError = null;
    try {
      saved = await checkCardSources(notes, await cards.list());
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  }

  function editCard(id: string | null) {
    editingId = id;
    saveError = null;
  }

  async function saveCard(card: SavedCard, document: CardDocument, resetProgress = false) {
    saving = true;
    saveError = null;
    try {
      const options = resetProgress ? { resetScheduleVersion: card.scheduleVersion } : undefined;
      const metadata = await cards.update(card, document, options);
      const [updated] = await checkCardSources(notes, [{ ...metadata, document }]);
      saved = saved.map((entry) => entry.card.id === card.id ? updated : entry);
      editingId = null;
    } catch (error) {
      const message = error instanceof CardChangedError
        ? (editingId === null
          ? '卡片已有新版本。請重新整理卡庫。'
          : '卡片內容或複習進度已有新版本，未儲存的草稿仍在這裡。可取消編輯後重新整理卡庫。')
        : '無法儲存卡片，請重試。';
      saveError = { id: card.id, message };
    } finally {
      saving = false;
    }
  }

  onMount(() => { void refresh(); });
</script>

<button type="button" class="back-link" onclick={onclose} disabled={saving || editingId !== null}>← 返回筆記列表</button>
<header class="section-header">
  <div>
    <p class="eyebrow">知識學習</p>
    <h1>卡庫</h1>
  </div>
  <button type="button" class="secondary-button" onclick={refresh} disabled={loading || saving || editingId !== null}>重新整理卡庫</button>
</header>
{#if loading}
  <p role="status">讀取卡庫中…</p>
{:else if loadFailed}
  <p role="alert">無法讀取卡庫。 <button type="button" class="secondary-button" onclick={refresh}>重新整理</button></p>
{:else if saved.length === 0}
  <p>卡庫還沒有已認收的卡片。</p>
{:else}
  {#each saved as entry (entry.card.id)}
    {@const { card, status } = entry}
    <article aria-label={`卡片 ${card.id.slice(0, 8)}`}>
      <header>
        <h2>卡片 <code>{card.id.slice(0, 8)}</code></h2>
        {#if card.lastReviewedAt === null}<span>可首次複習</span>{/if}
      </header>
      {#if 'acknowledgedDocument' in entry}
        <p><strong>卡片更新提醒</strong>：{status === 'deleted' ? '來源筆記已刪除。' : '來源引用的內容已變更。'}</p>
      {:else if status === 'unavailable'}
        <p>暫時無法核對來源。請重新整理卡庫。</p>
      {/if}
      {#if editingId === card.id}
        <SavedCardEditor
          initial={'acknowledgedDocument' in entry ? entry.acknowledgedDocument : card.document}
          {saving}
          onsave={(document, resetProgress) => saveCard(card, document, resetProgress)}
          oncancel={() => editCard(null)}
        />
      {:else}
        <div class="sides">
          <ContentField label="正面" content={card.document.front} />
          <ContentField label="背面" content={card.document.back} />
        </div>
        <div class="actions">
          {#if 'acknowledgedDocument' in entry}
            <button type="button" class="secondary-button" onclick={() => saveCard(card, entry.acknowledgedDocument)} disabled={saving || editingId !== null}>保留原卡</button>
          {/if}
          <button type="button" class="secondary-button" onclick={() => editCard(card.id)} disabled={saving || editingId !== null}>手動改卡</button>
        </div>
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
