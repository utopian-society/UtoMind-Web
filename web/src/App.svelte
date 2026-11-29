<script lang="ts">
  import Home from './Home.svelte';
  import Knowledge from './Knowledge.svelte';
  import type { AiSettingsRepository } from './lib/ai-settings';
  import type { CardRepository } from './lib/cards';
  import type { NoteRepository } from './lib/notes';
  import './style.css';

  let { notes, cards, aiSettings }: {
    notes?: NoteRepository;
    cards?: CardRepository;
    aiSettings?: AiSettingsRepository;
  } = $props();
  let inKnowledge = $state(false);
  const goHome = () => { inKnowledge = false; };
</script>

<header class="site-header">
  <div class="site-header-inner">
    <span class="wordmark"><span class="brand-mark" aria-hidden="true"></span> UtoMind</span>
    <span class="site-caption">個人工作台</span>
  </div>
</header>

<main class="page">
  {#if inKnowledge && notes}
    <Knowledge {notes} {cards} {aiSettings} onhome={goHome} />
  {:else if inKnowledge}
    <button type="button" class="back-link" onclick={goHome}>← 返回首頁</button>
    <h1>知識學習</h1>
    <p>登入並解鎖後才能讀寫筆記。</p>
  {:else}
    <Home onopen={() => { inKnowledge = true; }} />
  {/if}
</main>
