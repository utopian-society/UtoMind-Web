<script lang="ts">
  import type { Snippet } from 'svelte';
  import Home from './Home.svelte';
  import Knowledge from './Knowledge.svelte';
  import type { AiSettingsRepository } from './lib/ai-settings';
  import type { CardRepository } from './lib/cards';
  import type { CourseRepository } from './lib/courses';
  import type { NoteRepository } from './lib/notes';
  import { setWorkspaceChanges, type ConnectWorkspace } from './lib/workspace-sync';
  import './style.css';

  const brandIcon = new URL('./assets/utomind-icon.svg?no-inline', import.meta.url).href;
  let { notes, cards, courses, aiSettings, connectWorkspace, lockedContent, accountControls }: {
    notes?: NoteRepository;
    cards?: CardRepository;
    courses?: CourseRepository;
    aiSettings?: AiSettingsRepository;
    connectWorkspace?: ConnectWorkspace;
    lockedContent?: Snippet;
    accountControls?: Snippet;
  } = $props();
  let inKnowledge = $state(false);
  const goHome = () => { inKnowledge = false; };
  const listeners = new Set<Parameters<ConnectWorkspace>[0]>();
  setWorkspaceChanges((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  $effect(() => connectWorkspace?.((change) => {
    for (const listener of listeners) listener(change);
  }));
</script>

<svelte:head>
  <link rel="icon" type="image/svg+xml" sizes="any" href={brandIcon} />
</svelte:head>

<header class="site-header">
  <div class="site-header-inner">
    <span class="wordmark"><img src={brandIcon} alt="" width="32" height="32" /> UtoMind</span>
    {#if accountControls}{@render accountControls()}{:else}<span class="site-caption">個人工作台</span>{/if}
  </div>
</header>

<main class="page">
  {#if inKnowledge && notes && courses}
    <Knowledge {notes} {cards} {courses} {aiSettings} onhome={goHome} />
  {:else if inKnowledge}
    <button type="button" class="back-link" onclick={goHome}>← 返回首頁</button>
    <h1>知識學習</h1>
    <p>登入並解鎖後才能讀寫筆記。</p>
    {@render lockedContent?.()}
  {:else}
    <Home onopen={() => { inKnowledge = true; }} />
  {/if}
</main>
