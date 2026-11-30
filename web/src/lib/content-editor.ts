import { tick } from 'svelte';
import { insertLatexChoice, type LatexChoice } from './latex';
import {
  canNestContentBlock, contentBodies, contentInlines, findContentBlock, findContentFormula, newContentBlock, newContentTextRun,
  replaceContentBody, replaceContentEntry, replaceContentFormula, splitContentBody, splitContentText, textareaText,
  type ContentBlock, type ContentBlockType, type ContentCursor, type ContentFormula, type ContentTextSplit, type StructuredContent,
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
  const location = findContentBlock(content, afterId);
  const active = location?.block;
  const formula = active?.type === 'formula' && typeof insertion !== 'string' ? active : null;
  let block: ContentBlock;
  let selection: ReturnType<typeof insertLatexChoice> | undefined;
  if (typeof insertion === 'string') {
    block = newContentBlock(insertion);
  } else {
    selection = insertLatexChoice(formula?.latex ?? '', insertion, formula ? blockInput(editor, formula.id) : null);
    block = { id: formula?.id ?? crypto.randomUUID(), type: 'formula', latex: selection.latex };
  }
  onedit(location ? location.replace(formula ? [block] : [location.block, block]) : [...content, block]);
  await tick();
  const input = blockInput(editor, block.id);
  input?.focus();
  if (selection) input?.setSelectionRange(selection.start, selection.end);
}

function bodyAt(block: ContentBlock, id: string) {
  return contentBodies(block).find((entry) => contentInlines(entry).some((part) => part.id === id));
}

function insertFormula(
  content: StructuredContent, blockId: string | undefined, cursor: ContentCursor | undefined, formula: ContentFormula,
  activeFormulaId: string | undefined,
) {
  const location = findContentBlock(content, blockId) ?? findContentBlock(content, content.at(-1)?.id);
  const anchorId = cursor?.id ?? activeFormulaId;
  const body = location && (anchorId ? bodyAt(location.block, anchorId) : contentBodies(location.block)[0]);
  if (!location || !body) {
    if (cursor) return null;
    const paragraph: ContentBlock = { id: crypto.randomUUID(), type: 'paragraph', inlines: [newContentTextRun(), formula, newContentTextRun()] };
    return { content: location ? location.replace([location.block, paragraph]) : [...content, paragraph] };
  }

  const inlines = contentInlines(body);
  const index = anchorId ? inlines.findIndex((part) => part.id === anchorId) : inlines.length - 1;
  const current = inlines[index];
  const update = (next: typeof inlines) => location.replace([replaceContentBody(location.block, { id: body.id, inlines: next })]);
  if (current.type === 'formula') {
    return { content: update([...inlines.slice(0, index + 1), newContentTextRun(), formula, newContentTextRun(), ...inlines.slice(index + 1)]) };
  }

  const offset = cursor?.offset ?? textareaText(current.text).length;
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
    const location = findContentBlock(content, blockId);
    const active = location?.block;
    const body = active && cursor ? bodyAt(active, cursor.id) : undefined;
    if (!location || !body || !cursor) return '請將游標放在要插入的段落文字中。';

    const container = active?.type === 'list' || active?.type === 'table' ? active : undefined;
    const path = container ? [...location.ancestors, container.type] : location.ancestors;
    if (!canNestContentBlock(insertion, path)) {
      input?.focus();
      const label = insertion === 'list' ? '清單' : '表格';
      return `同一路徑不能重複插入${label}。`;
    }
    const halves = splitContentBody(body, cursor, container ? crypto.randomUUID() : body.id);
    if (!halves) return '請將游標放在要插入的段落文字中。';

    const block = newContentBlock(insertion);
    const replacement: ContentBlock[] = [block];
    if (halves.before) replacement.unshift({ ...halves.before, type: 'paragraph' });
    if (halves.after) replacement.push({ ...halves.after, type: 'paragraph' });
    const blocks = container ? [replaceContentEntry(container, { id: body.id, blocks: replacement })] : replacement;
    onedit(location.replace(blocks), halves.split);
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
    const next = insertFormula(content, blockId, cursor, formula, activeId);
    if (!next) return '請將游標放在要插入的段落文字中。';
    onedit(next.content, next.split);
  }
  await tick();
  editor.querySelector<HTMLButtonElement>(`button[data-edit-formula-id="${formula.id}"]`)?.click();
  await tick();
  const latex = editor.querySelector<HTMLTextAreaElement>(`textarea[data-content-latex-id="${formula.id}"]`);
  latex?.focus();
  latex?.setSelectionRange(selection.start, selection.end);
}
