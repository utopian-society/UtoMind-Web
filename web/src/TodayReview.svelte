<script lang="ts">
  import { onMount } from 'svelte';
  import ContentField from './ContentField.svelte';
  import { ReviewUnavailableError, type CardRepository, type CardSchedule, type DueCard, type ReviewCard } from './lib/cards';
  import { schedule, type ReviewRating } from './lib/review-scheduler';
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

  type ReviewNotice = Pick<CardSchedule, 'id' | 'scheduleVersion'>;
  let current = $state.raw<ReviewCard | null>(null);
  let batch = $state.raw<{ remaining: DueCard[]; hasMore: boolean } | null>(null);
  let nextRefresh = $state<number | null>(null);
  let loading = $state(false);
  let submitting = $state.raw<(ReviewNotice & { notified: boolean }) | null>(null);
  const saving = $derived(submitting !== null);
  let loadFailed = $state(false);
  let ratingError = $state('');
  let trial = $state('');
  let flipped = $state(false);
  let closed = false;
  let refreshPending = false;
  let lastReview: ReviewNotice | null = null;
  let clock: { serverNow: number; seenAt: number } | null = null;

  function showCard(card: ReviewCard | null) {
    current = card;
    trial = '';
    flipped = false;
  }

  function refresh() {
    return loadReview(false);
  }

  async function loadReview(fromBatch: boolean) {
    if (closed) return;
    if (loading || saving) {
      refreshPending = true;
      return;
    }
    refreshPending = false;
    loading = true;
    loadFailed = false;
    try {
      if (!fromBatch) {
        const queue = await cards.listDue(current ?? undefined);
        if (closed || refreshPending) return;
        const seenAt = performance.now();
        // Use the Worker's time with a monotonic clock for due times and ratings.
        clock = { serverNow: queue.serverNow, seenAt };
        nextRefresh = queue.nextDueAt === null ? null : seenAt + (queue.nextDueAt - queue.serverNow);
        batch = { remaining: queue.cards, hasMore: queue.hasMore };
        if (queue.keepCurrent) return;
        showCard(null);
      }
      const queued = batch;
      if (!queued?.remaining.length) return;
      const [next, ...remaining] = queued.remaining;
      const opened = await cards.openDue(next);
      if (closed || refreshPending) return;
      batch = { remaining, hasMore: queued.hasMore };
      showCard(opened);
    } catch (error) {
      if (closed || refreshPending) return;
      batch = null;
      if (error instanceof ReviewUnavailableError) refreshPending = true;
      else loadFailed = true;
    } finally {
      loading = false;
      if (refreshPending) void refresh();
    }
  }

  async function rate(rating: ReviewRating) {
    const base = current;
    if (!base || !clock || !flipped || saving || loading) return;
    const { serverNow, seenAt } = clock;
    const reviewedAt = serverNow + Math.floor(performance.now() - seenAt);
    ratingError = '';
    const attempt = { id: base.id, scheduleVersion: base.scheduleVersion + 1, notified: false };
    submitting = attempt;
    let reviewed = false;
    try {
      const next = await schedule({ rating, reviewedAt, lastReviewedAt: base.lastReviewedAt, memory: base.memory });
      if (closed || current !== base) return;
      const saved = await cards.review(base, { ...next, rating, reviewedAt });
      if (closed) return;
      lastReview = saved;
      const due = seenAt + (saved.dueAt - serverNow);
      nextRefresh = Math.min(nextRefresh ?? due, due);
      showCard(null);
      reviewed = true;
    } catch (error) {
      if (closed) return;
      if (error instanceof ReviewUnavailableError) {
        ratingError = '這次複習已不可提交，請依最新卡面及複習進度繼續。';
        showCard(null);
        refreshPending = true;
      } else {
        ratingError = '無法儲存複習評級，請重試。';
        // The response could have been lost after the Worker committed.
        if (attempt.notified) refreshPending = true;
      }
    } finally {
      submitting = null;
      if (refreshPending) void refresh();
      else if (reviewed) {
        if (!batch || (nextRefresh !== null && nextRefresh <= performance.now())) void refresh();
        else if (batch.remaining.length) void loadReview(true);
        else if (batch.hasMore) void refresh();
      }
    }
  }

  const subscribe = getWorkspaceChanges();
  onMount(() => {
    void refresh();
    const unsubscribe = subscribe((change) => {
      if (change.kind === 'course' && change.deleted && current?.courseId === change.id) showCard(null);
      if (change.kind === 'cards' && change.reviewed) {
        const { id, scheduleVersion } = change.reviewed;
        if (lastReview?.id === id && lastReview.scheduleVersion === scheduleVersion) return;
        if (submitting?.id === id && submitting.scheduleVersion === scheduleVersion) {
          submitting.notified = true;
          return;
        }
      }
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

<svelte:window ononline={() => { if (!realtimeSync) void refresh(); }} />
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
  <p role="status">
    {#if !batch}
      目前有到期卡片。
    {:else if batch.remaining.length > 0 || batch.hasMore}
      還有其他到期卡片。
    {:else}
      這是目前最後一張到期卡片。
    {/if}
    {current.lastReviewedAt === null ? ' 目前是新卡。' : ''}
  </p>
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
