<script lang="ts">
  import { tick } from 'svelte';
  import ContentField from './ContentField.svelte';
  import ContentToolbar from './ContentToolbar.svelte';
  import type { CardSides } from './lib/card-content';
  import { newContentBlock, type ContentBlockType, type StructuredContent } from './lib/structured-content';

  let { value, onedit }: { value: CardSides; onedit: (next: CardSides) => void } = $props();
  const sides = ['front', 'back'] as const;
  const labels = { front: '正面', back: '背面' };
  type Side = keyof CardSides;
  let editing = $state(false);
  let target = $state<{ side: Side; blockId?: string }>({ side: 'front' });
  let editor: HTMLDivElement;

  function editSide(side: Side, content: StructuredContent) {
    onedit({ front: value.front, back: value.back, [side]: content });
  }

  async function insertBlock(type: ContentBlockType) {
    const { side, blockId } = target;
    const content = value[side];
    const block = newContentBlock(type);
    const previous = content.findIndex(({ id }) => id === blockId);
    const index = previous === -1 ? content.length : previous + 1;
    editSide(side, [...content.slice(0, index), block, ...content.slice(index)]);
    await tick();
    editor.querySelector<HTMLTextAreaElement>(`[data-content-block-id="${block.id}"] textarea`)?.focus();
  }
</script>

<div class="card-editor" bind:this={editor}>
  {#if editing}
    <ContentToolbar target={labels[target.side]} oninsert={insertBlock} />
  {/if}
  <div class="sides">
    {#each sides as side}
      <ContentField
        label={labels[side]}
        content={value[side]}
        onedit={editing ? (next) => editSide(side, next) : undefined}
        onactivate={(blockId) => target = { side, blockId }}
      />
    {/each}
  </div>
  <button type="button" class="secondary-button" onclick={() => editing = !editing}>
    {editing ? '預覽雙面' : '編輯雙面'}
  </button>
</div>

<style>
  .card-editor { display: grid; gap: 0.65rem; justify-items: start; }
  .sides { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; width: 100%; }
  .card-editor :global(.toolbar) { width: 100%; }
</style>
