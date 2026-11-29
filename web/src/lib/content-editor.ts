import { tick } from 'svelte';
import { newContentBlock, type ContentBlockType, type StructuredContent } from './structured-content';

export async function insertContentBlock(
  editor: HTMLElement,
  content: StructuredContent,
  afterId: string | undefined,
  type: ContentBlockType,
  onedit: (next: StructuredContent) => void,
) {
  const block = newContentBlock(type);
  const previous = content.findIndex(({ id }) => id === afterId);
  const index = previous === -1 ? content.length : previous + 1;
  onedit([...content.slice(0, index), block, ...content.slice(index)]);
  await tick();
  editor.querySelector<HTMLTextAreaElement>(`[data-content-block-id="${block.id}"] textarea`)?.focus();
}
