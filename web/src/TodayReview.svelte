<script lang="ts">
  import { onMount } from 'svelte';
  import ContentField from './ContentField.svelte';
  import { ReviewUnavailableError, type CardRepository, type ReviewRating, type SavedCard } from './lib/cards';
  import { getWorkspaceChanges } from './lib/workspace-sync';

  let { cards, backLabel, realtimeSync, onclose }: {
    cards: CardRepository;
    backLabel: string;
    realtimeSync: boolean;
    onclose: () => void;
  } = $props();

  const ratings: ReadonlyArray<{ value: ReviewRating; label: string }> = [
    { value: 'again', label: '無法作答' },
    { value: 'hard', label: '困難' },
    { value: 'good', label: '尚可' },
    { value: 'easy', label: '簡單' },
  ];
  const MAX_TIMER_DELAY = 2_147_483_647;

  let current = $state.raw<SavedCard | null>(null);
  let dueCount = $state(0);
  let nextRefresh = $state<number | null>(null);
  let loading = $state(false);
  let saving = $state(false);
  let loadFailed = $state(false);
  let ratingError = $state('');
  let trial = $state('');
  let flipped = $state(false);
  let closed = false;
  let refreshPending = false;

  function showCard(card: SavedCard | null) {
    current = card;
    trial = '';
    flipped = false;
  }

  async function refresh() {
    if (closed) return;
    if (loading || saving) {
      refreshPending = true;
      return;
    }
    refreshPending = false;
    loading = true;
    loadFailed = false;
    try {
      const queue = await cards.listDue();
      if (refreshPending) return;
      const opened = current;
      const latest = queue.cards.find((card) => card.id === opened?.id);
      if (!opened || !latest || latest.courseVersion !== opened.courseVersion
        || latest.contentVersion !== opened.contentVersion || latest.scheduleVersion !== opened.scheduleVersion) {
        showCard(latest ?? queue.cards[0] ?? null);
      }
      dueCount = queue.cards.length;
      // Anchor to the Worker's clock so a device's wall clock cannot show a card early.
      nextRefresh = queue.nextDueAt === null ? null : performance.now() + (queue.nextDueAt - queue.serverNow);
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
      if (refreshPending) void refresh();
    }
  }

  async function rate(rating: ReviewRating) {
    if (!current || !flipped || saving || loading) return;
    saving = true;
    ratingError = '';
    let advance = true;
    try {
      await cards.review(current, rating);
    } catch (error) {
      if (error instanceof ReviewUnavailableError) {
        ratingError = '這次複習已不可提交，請依最新卡面及複習進度繼續。';
      } else {
        ratingError = '無法儲存複習評級，請重試。';
        advance = false;
      }
    } finally {
      saving = false;
    }
    if (advance) showCard(null);
    if (advance || refreshPending) void refresh();
  }

  const subscribe = getWorkspaceChanges();
  onMount(() => {
    void refresh();
    const unsubscribe = subscribe((change) => {
      if (change.kind === 'course' && change.deleted && current?.courseId === change.id) showCard(null);
      if (change.kind === 'reconcile' || change.kind === 'cards' || change.kind === 'course') void refresh();
    });
    return () => {
      closed = true;
      unsubscribe();
    };
  });

  $effect(() => {
    if (nextRefresh === null || loading || saving || loadFailed) return;
    const delay = Math.min(Math.max(0, nextRefresh - performance.now()), MAX_TIMER_DELAY);
    const timer = setTimeout(refresh, delay);
    return () => clearTimeout(timer);
  });
</script>

<svelte:document onvisibilitychange={() => { if (!realtimeSync && document.visibilityState === 'visible') void refresh(); }} />

<button type="button" class="back-link" onclick={onclose}>← {backLabel}</button>
<header class="section-header">
  <div>
    <p class="eyebrow">知識學習</p>
    <h1>今日複習</h1>
  </div>
  <button type="button" class="secondary-button" onclick={refresh} disabled={loading || saving}>重新整理今日複習</button>
</header>

{#if loadFailed}<p role="alert">無法讀取今日複習。</p>{/if}
{#if ratingError}<p role="alert">{ratingError}</p>{/if}

{#if current}
  <p role="status">待複習 {dueCount} 張卡片{current.lastReviewedAt === null ? ' · 目前是新卡' : ''}</p>
  <article aria-label="待複習卡片">
    <ContentField label="正面" content={current.document.front} />
    {#if flipped}
      <div class="comparison">
        <section aria-label="試答">
          <h2>你的試答</h2>
          <p class="trial">{trial.trim() ? trial : '未填寫試答。'}</p>
        </section>
        <ContentField label="背面" content={current.document.back} />
      </div>
      <p id="rating-help">「困難」是答得出但費力。答不出或答錯請選「無法作答」。</p>
      <div class="ratings" role="group" aria-label="複習評級" aria-describedby="rating-help">
        {#each ratings as { value, label } (value)}
          <button type="button" class="secondary-button" disabled={loading || saving} onclick={() => rate(value)}>{label}</button>
        {/each}
      </div>
    {:else}
      <label for="review-trial">試答（選填）</label>
      <textarea id="review-trial" rows="4" autocomplete="off" spellcheck="false" bind:value={trial}></textarea>
      <button type="button" class="primary-button" onclick={() => flipped = true}>翻面</button>
    {/if}
  </article>
{:else if loading}
  <p role="status">讀取今日複習中…</p>
{:else if !loadFailed}
  <p role="status">目前沒有到期的卡片。</p>
{/if}

<style>
  article { display: grid; gap: 1rem; padding: 1.25rem; border: 1px solid var(--edge); border-radius: 0.85rem; background: var(--paper); }
  article > button { justify-self: start; }
  label, h2 { margin: 0; font-size: 1rem; font-weight: 650; }
  textarea { resize: vertical; padding: 0.7rem; border: 1px solid var(--edge); border-radius: 0.5rem; background: var(--paper); color: var(--ink); }
  .comparison { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; border-top: 1px solid var(--edge); padding-top: 1rem; }
  .trial { margin-block: 0.5rem 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  #rating-help { margin-block: 0; }
  .ratings { display: flex; gap: 0.5rem; flex-wrap: wrap; }
  button:disabled { opacity: 0.55; }
</style>
