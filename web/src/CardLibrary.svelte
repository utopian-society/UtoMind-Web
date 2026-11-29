<script lang="ts">
  import { onMount } from 'svelte';
  import ContentField from './ContentField.svelte';
  import type { CardRepository, SavedCard } from './lib/cards';

  let { cards, onclose }: { cards: CardRepository; onclose: () => void } = $props();
  let saved = $state.raw<SavedCard[]>([]);
  let loading = $state(true);
  let loadFailed = $state(false);

  async function refresh() {
    loading = true;
    loadFailed = false;
    try {
      saved = await cards.list();
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  }

  onMount(() => { void refresh(); });
</script>

<button type="button" class="back-link" onclick={onclose}>← 返回筆記列表</button>
<header class="section-header">
  <div>
    <p class="eyebrow">知識學習</p>
    <h1>卡庫</h1>
  </div>
</header>
{#if loading}
  <p role="status">讀取卡庫中…</p>
{:else if loadFailed}
  <p role="alert">無法讀取卡庫。 <button type="button" class="secondary-button" onclick={refresh}>重新整理</button></p>
{:else if saved.length === 0}
  <p>卡庫還沒有已認收的卡片。</p>
{:else}
  {#each saved as card (card.id)}
    <article aria-label={`卡片 ${card.id.slice(0, 8)}`}>
      <header>
        <h2>卡片 <code>{card.id.slice(0, 8)}</code></h2>
        {#if card.lastReviewedAt === null}<span>可首次複習</span>{/if}
      </header>
      <div class="sides">
        <ContentField label="正面" content={card.document.front} />
        <ContentField label="背面" content={card.document.back} />
      </div>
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
</style>
