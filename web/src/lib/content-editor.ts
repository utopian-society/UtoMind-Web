import { tick } from 'svelte';
import { insertLatexChoice, type LatexChoice } from './latex';
import { newContentBlock, type ContentBlock, type ContentBlockType, type StructuredContent } from './structured-content';

export type ContentInsertion = ContentBlockType | LatexChoice;

function blockInput(editor: HTMLElement, id: string) {
  return editor.querySelector<HTMLTextAreaElement>(`[data-content-block-id="${id}"] textarea`);
}

export async function insertContentBlock(
  editor: HTMLElement,
  content: StructuredContent,
  afterId: string | undefined,
  insertion: ContentInsertion,
  onedit: (next: StructuredContent) => void,
) {
  const previous = content.findIndex(({ id }) => id === afterId);
  const following = previous === -1 ? content.length : previous + 1;
  let index = following;
  let block: ContentBlock;
  let selection: ReturnType<typeof insertLatexChoice> | undefined;
  if (typeof insertion === 'string') {
    block = newContentBlock(insertion);
  } else {
    const active = content[previous];
    const formula = active?.type === 'formula' ? active : null;
    if (formula) index = previous;
    selection = insertLatexChoice(formula?.latex ?? '', insertion, formula ? blockInput(editor, formula.id) : null);
    block = { id: formula?.id ?? crypto.randomUUID(), type: 'formula', latex: selection.latex };
  }
  onedit([...content.slice(0, index), block, ...content.slice(following)]);
  await tick();
  const input = blockInput(editor, block.id);
  input?.focus();
  if (selection) input?.setSelectionRange(selection.start, selection.end);
}
