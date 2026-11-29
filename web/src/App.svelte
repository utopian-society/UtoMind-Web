<script lang="ts">
  import Home from './Home.svelte';
  import Knowledge from './Knowledge.svelte';
  import type { AiSettingsRepository } from './lib/ai-settings';
  import type { CardRepository } from './lib/cards';
  import type { CourseRepository } from './lib/courses';
  import type { NoteRepository } from './lib/notes';
  import './style.css';

  const brandIcon = new URL('./assets/utomind-icon.svg?no-inline', import.meta.url).href;
  let { notes, cards, courses, aiSettings }: {
    notes?: NoteRepository;
    cards?: CardRepository;
    courses?: CourseRepository;
    aiSettings?: AiSettingsRepository;
  } = $props();
  let inKnowledge = $state(false);
  const goHome = () => { inKnowledge = false; };
</script>

<svelte:head>
  <link rel="icon" type="image/svg+xml" sizes="any" href={brandIcon} />
</svelte:head>

<header class="site-header">
  <div class="site-header-inner">
    <span class="wordmark"><img src={brandIcon} alt="" width="32" height="32" /> UtoMind</span>
    <span class="site-caption">個人工作台</span>
  </div>
</header>

<main class="page">
  {#if inKnowledge && notes && courses}
    <Knowledge {notes} {cards} {courses} {aiSettings} onhome={goHome} />
  {:else if inKnowledge}
    <button type="button" class="back-link" onclick={goHome}>← 返回首頁</button>
    <h1>知識學習</h1>
    <p>登入並解鎖後才能讀寫筆記。</p>
  {:else}
    <Home onopen={() => { inKnowledge = true; }} />
  {/if}
</main>
