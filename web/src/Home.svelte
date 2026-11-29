<script lang="ts">
  let { onopen }: { onopen: () => void } = $props();

  const areas = [
    {
      name: '知識學習',
      description: '用 Cornell 筆記整理回想、記下所學。',
      icon: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm4 0v11M4 15h16m-8-7h4m-4 3h4',
      available: true,
    },
    {
      name: '語言學習',
      description: '為新學到的字詞與表達留個位置。',
      icon: 'M4 5h12a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H9l-4 3v-3a2 2 0 0 1-2-2V7a2 2 0 0 1 1-2Zm8 12h4l4 3v-3a2 2 0 0 0 2-2V9',
      available: false,
    },
    {
      name: '悠閒寫作',
      description: '慢慢寫下靈感與還沒有定形的想法。',
      icon: 'm14 6 4 4M4 20l5-1 11-11a2.8 2.8 0 0 0-4-4L5 15l-1 5Zm9 0h7',
      available: false,
    },
    {
      name: '子彈筆記',
      description: '收好日常待辦、紀錄與計畫。',
      icon: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
      available: false,
    },
  ];
</script>

<section aria-labelledby="home-title">
  <p class="eyebrow">學習與書寫</p>
  <h1 id="home-title">今天想做什麼？</h1>
  <p class="intro">挑一個空間，開始整理今天的所學與想法。</p>

  <div class="areas">
    {#each areas as area (area.name)}
      <button type="button" class="area" class:available={area.available} disabled={!area.available} onclick={onopen}>
        <span class="area-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d={area.icon} />
          </svg>
        </span>
        <span class="area-copy">
          <strong>{area.name}</strong>
          <span>{area.description}</span>
        </span>
        <span class="area-status">{area.available ? '進入 →' : '尚未開放'}</span>
      </button>
    {/each}
  </div>
</section>

<style>
  .intro { margin-bottom: 2rem; }

  .areas {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
  }

  .area {
    display: grid;
    grid-template-columns: auto 1fr auto;
    align-items: start;
    gap: 1rem;
    min-height: 9.25rem;
    padding: 1.5rem;
    text-align: start;
    color: var(--ink);
    background: var(--paper);
    border: 1px solid var(--edge);
    border-radius: 1.125rem;
  }

  .area:disabled { cursor: default; }

  .available {
    background: linear-gradient(140deg, var(--coral-soft), #fff8ed 78%);
    border-color: #edc2b5;
    box-shadow: 0 5px 14px #9f4f3610;
  }

  .available:hover { border-color: var(--coral-ink); }

  .area-icon {
    display: grid;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 0.8rem;
    color: var(--green-ink);
    background: var(--coral-green);
  }

  .available .area-icon { background: var(--coral-pink); color: var(--coral-ink); }
  svg { width: 1.4rem; height: 1.4rem; }

  .area-copy { display: grid; gap: 0.4rem; }
  .area-copy strong { font-size: 1.2rem; }
  .area-copy span { color: var(--muted); font-size: 0.9rem; line-height: 1.55; }

  .area-status {
    align-self: start;
    border-radius: 999px;
    padding: 0.3rem 0.55rem;
    white-space: nowrap;
    color: var(--muted);
    background: #f6f1ec;
    font-size: 0.75rem;
  }

  .available .area-status { color: var(--green-ink); background: var(--coral-green); font-weight: 650; }
</style>
