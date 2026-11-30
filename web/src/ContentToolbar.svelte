<script lang="ts">
  import LatexPalette from './LatexPalette.svelte';
  import type { ContentInsertion } from './lib/content-editor';

  let { target, error = '', oninsert }: {
    target: string;
    error?: string;
    oninsert: (insertion: ContentInsertion) => void;
  } = $props();
</script>

<div class="toolbar" role="group" aria-label="內容工具列">
  <button type="button" class="secondary-button" onclick={() => oninsert('paragraph')}>新增段落</button>
  <LatexPalette onpick={oninsert} onblank={() => oninsert('formula')} />
  <button type="button" class="secondary-button" onclick={() => oninsert('list')}>插入清單</button>
  <button type="button" class="secondary-button" onclick={() => oninsert('table')}>插入表格</button>
  <span>插入至：{target}</span>
  {#if error}<p class="insertion-error" role="alert">{error}</p>{/if}
</div>

<style>
  .toolbar {
    position: sticky;
    top: 0.5rem;
    z-index: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem;
    border: 1px solid var(--edge);
    border-radius: 0.85rem;
    background: var(--paper);
  }

  span { margin-inline-start: auto; color: var(--muted); font-size: 0.9rem; }
  .insertion-error { flex-basis: 100%; margin: 0; color: var(--coral-ink); font-size: 0.9rem; }
</style>
