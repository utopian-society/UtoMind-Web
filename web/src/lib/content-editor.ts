import { tick } from 'svelte';
import { insertLatexChoice, type LatexChoice } from './latex';
import {
  contentBodies, contentInlines, findContentFormula, newContentBlock, newContentTextRun, replaceContentBody, replaceContentFormula,
  splitContentBody, splitContentText, textareaText, type ContentBlock, type ContentBlockType, type ContentCursor, type ContentFormula,
  type ContentTextSplit, type StructuredContent,
} from './structured-content';

export type ContentInsertion = ContentBlockType | LatexChoice;
export type ContentActivation = { blockId?: string; input?: HTMLTextAreaElement };

export function contentCursor(editor: HTMLElement, input: HTMLTextAreaElement | undefined): ContentCursor | undefined {
  const id = input?.dataset.contentTextId;
  return input && id && editor.contains(input) ? { id, offset: input.selectionStart } : undefined;
}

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

function insertFormula(content: StructuredContent, blockId: string | undefined, cursor: ContentCursor | undefined, formula: ContentFormula) {
  const active = content.find((block) => block.id === blockId) ?? content.at(-1);
  const bodies = active ? contentBodies(active) : [];
  const body = bodies.find((entry) => contentInlines(entry).some((part) => part.id === cursor?.id)) ?? bodies[0];
  if (!active || !body) {
    const paragraph: ContentBlock = { id: crypto.randomUUID(), type: 'paragraph', inlines: [newContentTextRun(), formula, newContentTextRun()] };
    const index = active ? content.indexOf(active) + 1 : content.length;
    return { content: [...content.slice(0, index), paragraph, ...content.slice(index)] };
  }

  const inlines = contentInlines(body);
  const cursorIndex = inlines.findIndex((part) => part.id === cursor?.id);
  const index = cursorIndex === -1 ? inlines.length - 1 : cursorIndex;
  const current = inlines[index];
  const update = (next: typeof inlines) => content.map((block) => block === active
    ? replaceContentBody(block, { id: body.id, inlines: next }) : block);
  if (current?.type !== 'text') return { content: update([...inlines, formula, newContentTextRun()]) };

  const offset = cursorIndex !== -1 && cursor ? cursor.offset : textareaText(current.text).length;
  const split = splitContentText(current, offset, 'inlines' in body ? current.id : crypto.randomUUID());
  return { content: update([...inlines.slice(0, index), split.before, formula, split.after, ...inlines.slice(index + 1)]), split };
}

export async function insertContentAtCursor(
  editor: HTMLElement,
  content: StructuredContent,
  { blockId, input }: ContentActivation,
  insertion: ContentInsertion,
  onedit: (next: StructuredContent, split?: ContentTextSplit) => void,
): Promise<string | void> {
  if (insertion === 'paragraph') {
    return insertContentBlock(editor, content, blockId, insertion, onedit);
  }
  const cursor = contentCursor(editor, input);
  if (insertion === 'list' || insertion === 'table') {
    const index = content.findIndex((block) => block.id === blockId);
    const active = content[index];
    if (active?.type === insertion) {
      const label = insertion === 'list' ? '清單' : '表格';
      return `同一路徑不能重複插入${label}。`;
    }
    const halves = active?.type === 'paragraph' && cursor ? splitContentBody(active, cursor) : null;
    if (!halves) return '請將游標放在要插入的段落文字中。';

    const block = newContentBlock(insertion);
    const replacement: ContentBlock[] = [block];
    if (halves.before) replacement.unshift({ ...halves.before, type: 'paragraph' });
    if (halves.after) replacement.push({ ...halves.after, type: 'paragraph' });
    onedit([...content.slice(0, index), ...replacement, ...content.slice(index + 1)], halves.split);
    await tick();
    blockInput(editor, block.id)?.focus();
    return;
  }

  const activeId = input && editor.contains(input) ? input.dataset.contentLatexId : undefined;
  const target = insertion !== 'formula' && activeId ? findContentFormula(content, activeId) : null;
  const selection = insertion === 'formula' ? { latex: '', start: 0, end: 0 }
    : insertLatexChoice(target?.formula.latex ?? '', insertion, target ? input : null);
  const formula: ContentFormula = target ? { ...target.formula, latex: selection.latex }
    : { id: crypto.randomUUID(), type: 'formula', latex: selection.latex, display: 'inline' };
  if (target) onedit(replaceContentFormula(content, target, formula));
  else {
    const next = insertFormula(content, blockId, cursor, formula);
    onedit(next.content, next.split);
  }
  await tick();
  editor.querySelector<HTMLButtonElement>(`button[data-edit-formula-id="${formula.id}"]`)?.click();
  await tick();
  const latex = editor.querySelector<HTMLTextAreaElement>(`textarea[data-content-latex-id="${formula.id}"]`);
  latex?.focus();
  latex?.setSelectionRange(selection.start, selection.end);
}
