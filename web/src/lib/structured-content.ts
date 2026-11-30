export type ContentText = Readonly<{ id: string; text: string }>;
export type ContentTextRun = ContentText & Readonly<{ type: 'text' }>;
export type ContentFormula = Readonly<{ id: string; type: 'formula'; latex: string; display: 'inline' | 'display' }>;
export type ContentInline = ContentTextRun | ContentFormula;
type InlineBody = Readonly<{ id: string; inlines: readonly ContentInline[] }>;
export type ContentBody = ContentText | InlineBody;
export type ContentList = Readonly<{ id: string; type: 'list'; items: readonly ContentBody[] }>;
export type ContentTable = Readonly<{ id: string; type: 'table'; rows: readonly (readonly ContentBody[])[] }>;
export type ContentBlock = (ContentBody & Readonly<{ type: 'paragraph' }>)
  | Readonly<{ id: string; type: 'formula'; latex: string }>
  | ContentList
  | ContentTable;
export type ContentBlockType = ContentBlock['type'];

// IDs are unique within a field, so a note's row and field identify the scope of a selection.
export type StructuredContent = readonly ContentBlock[];

type ContentPart = Readonly<{ id: string; type: 'text' | 'formula'; source: string }>;
export type ContentCursor = Readonly<{ id: string; offset: number }>;
export type ContentSelection = Readonly<{ id: string; type: 'formula'; source: string }>
  | Readonly<{ id: string; type: 'text'; source: string; start: number; end: number }>;
export type ContentTextSplit = Readonly<{
  id: string; source: string; offset: number; before: ContentTextRun; after: ContentTextRun;
}>;
type ContentBodySplit = Readonly<{
  before: ContentBody | null;
  after: ContentBody | null;
  /** Remapping is needed only when the original body becomes two fragments. */
  split?: ContentTextSplit;
}>;

// Textarea selection offsets count UTF-16 code units after line-ending normalization.
export function textareaText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function selectedContent(selection: ContentSelection): string {
  return selection.type === 'formula' ? selection.source : selection.source.slice(selection.start, selection.end);
}

export function contentInlines(body: ContentBody): readonly ContentInline[] {
  return 'inlines' in body ? body.inlines : [{ id: body.id, type: 'text', text: body.text }];
}

export function contentBodies(block: ContentBlock): readonly ContentBody[] {
  switch (block.type) {
    case 'paragraph': return [block];
    case 'formula': return [];
    case 'list': return block.items;
    case 'table': return block.rows.flat();
  }
}

export function replaceContentBody(block: ContentBlock, body: ContentBody): ContentBlock {
  switch (block.type) {
    case 'paragraph': return 'inlines' in body
      ? { id: body.id, type: 'paragraph', inlines: body.inlines }
      : { id: body.id, type: 'paragraph', text: body.text };
    case 'formula': return block;
    case 'list': return { ...block, items: block.items.map((item) => item.id === body.id ? body : item) };
    case 'table': return { ...block, rows: block.rows.map((row) => row.map((cell) => cell.id === body.id ? body : cell)) };
  }
}

type FormulaTarget = Readonly<{ blockId: string; formula: ContentFormula; body?: InlineBody }>;

export function findContentFormula(content: StructuredContent, id: string): FormulaTarget | null {
  for (const block of content) {
    if (block.type === 'formula' && block.id === id) return { blockId: block.id, formula: { ...block, display: 'display' } };
    for (const body of contentBodies(block)) {
      if (!('inlines' in body)) continue;
      const formula = body.inlines.find((part) => part.type === 'formula' && part.id === id);
      if (formula?.type === 'formula') return { blockId: block.id, formula, body };
    }
  }
  return null;
}

export function replaceContentFormula(content: StructuredContent, target: FormulaTarget, next: ContentFormula | null): StructuredContent {
  const blocks = content.flatMap((block): ContentBlock[] => {
    if (block.id !== target.blockId) return [block];
    const { body } = target;
    if (body) {
      const inlines = next
        ? body.inlines.map((part) => part.id === target.formula.id ? next : part)
        : body.inlines.filter((part) => part.id !== target.formula.id);
      return [replaceContentBody(block, inlines.length ? { id: body.id, inlines } : { id: body.id, text: '' })];
    }
    if (!next) return [];
    if (next.display === 'display') return [{ id: next.id, type: 'formula', latex: next.latex }];
    // An old standalone block keeps its formula ID when edited into a paragraph.
    return [{ id: crypto.randomUUID(), type: 'paragraph', inlines: [newContentTextRun(), next, newContentTextRun()] }];
  });
  return blocks.length ? blocks : [newContentBlock('paragraph')];
}

export function contentParts(content: StructuredContent): ContentPart[] {
  return content.flatMap((block): ContentPart[] => block.type === 'formula'
    ? [{ id: block.id, type: 'formula', source: block.latex }]
    : contentBodies(block).flatMap((body) => contentInlines(body).map((part) => ({
      id: part.id, type: part.type, source: part.type === 'text' ? part.text : part.latex,
    }))));
}

export function newContentText(): ContentText {
  return { id: crypto.randomUUID(), text: '' };
}

export function newContentTextRun(text = ''): ContentTextRun {
  return { id: crypto.randomUUID(), type: 'text', text };
}

/** Split at a textarea's normalized UTF-16 offset, preserving the stored line endings. */
export function splitContentText(run: ContentTextRun, position: number, beforeId = run.id): ContentTextSplit {
  const source = textareaText(run.text);
  const offset = Math.max(0, Math.min(position, source.length));
  let index = offset;
  for (const { index: lineBreak } of run.text.matchAll(/\r\n/g)) {
    if (lineBreak >= index) break;
    index += 1;
  }
  return {
    id: run.id, source, offset,
    before: { id: beforeId, type: 'text', text: run.text.slice(0, index) },
    after: newContentTextRun(run.text.slice(index)),
  };
}

/** Cut at an editable text position. An empty side is omitted; a whole body keeps its IDs. */
export function splitContentBody(body: ContentBody, cursor: ContentCursor): ContentBodySplit | null {
  const inlines = contentInlines(body);
  const index = inlines.findIndex((part) => part.id === cursor.id);
  const run = inlines[index];
  if (run?.type !== 'text') return null;

  let split = splitContentText(run, cursor.offset);
  if (split.offset === 0 && split.source !== '') {
    // The full run survives on the right; reserve its original ID for that text.
    const { before, after } = split;
    split = { ...split, before: { ...before, id: after.id }, after: { ...after, id: before.id } };
  }
  const before = [...inlines.slice(0, index), split.before];
  const after = [split.after, ...inlines.slice(index + 1)];
  const hasContent = (part: ContentInline) => part.type === 'formula' || part.text !== '';
  const hasBefore = before.some(hasContent);
  const hasAfter = after.some(hasContent);
  if (!hasBefore || !hasAfter) return { before: hasBefore ? body : null, after: hasAfter ? body : null };

  if ('text' in body) {
    return {
      before: { id: split.before.id, text: split.before.text },
      after: { id: split.after.id, text: split.after.text },
      split,
    };
  }
  return { before: { id: body.id, inlines: before }, after: { id: crypto.randomUUID(), inlines: after }, split };
}

export function newContentBlock(type: ContentBlockType): ContentBlock {
  const id = crypto.randomUUID();
  switch (type) {
    case 'paragraph': return { id, type, text: '' };
    case 'formula': return { id, type, latex: '' };
    case 'list': return { id, type, items: [newContentText()] };
    case 'table': return { id, type, rows: [[newContentText(), newContentText()], [newContentText(), newContentText()]] };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isContentId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function readId(value: unknown, ids: Set<string>): string {
  if (!isContentId(value) || ids.has(value)) {
    throw new Error('Invalid structured content ID');
  }
  ids.add(value);
  return value;
}

function readInline(value: unknown, ids: Set<string>): ContentInline {
  if (isRecord(value)) {
    const { id, type, text, latex, display } = value;
    const keys = Object.keys(value).length;
    if (type === 'text' && keys === 3 && typeof text === 'string') return { id: readId(id, ids), type, text };
    if (type === 'formula' && keys === 4 && typeof latex === 'string' && (display === 'inline' || display === 'display')) {
      return { id: readId(id, ids), type, latex, display };
    }
  }
  throw new Error('Invalid structured content inline');
}

function readBody(value: Record<string, unknown>, ids: Set<string>, allowInlines: boolean) {
  if (typeof value.text === 'string') return { text: value.text };
  if (allowInlines && Array.isArray(value.inlines) && value.inlines.length > 0) {
    return { inlines: Array.from(value.inlines, (part) => readInline(part, ids)) };
  }
  throw new Error('Invalid structured content body');
}

function readEntry(value: unknown, ids: Set<string>, allowInlines: boolean): ContentBody {
  if (!isRecord(value) || Object.keys(value).length !== 2) throw new Error('Invalid structured text entry');
  return { id: readId(value.id, ids), ...readBody(value, ids, allowInlines) };
}

function readTableRows(value: unknown, ids: Set<string>, allowInlines: boolean): ContentTable['rows'] {
  if (!Array.isArray(value) || !Array.isArray(value[0]) || value[0].length === 0) {
    throw new Error('Invalid structured content table');
  }
  const columns = value[0].length;
  return Array.from(value, (row: unknown) => {
    if (!Array.isArray(row) || row.length !== columns) throw new Error('Invalid structured content table');
    return Array.from(row, (cell) => readEntry(cell, ids, allowInlines));
  });
}

export function readStructuredContent(value: unknown, allowInlines = false): StructuredContent {
  if (!Array.isArray(value) || value.length === 0) throw new Error('Invalid structured content');

  const ids = new Set<string>();
  return Array.from(value, (block: unknown): ContentBlock => {
    if (!isRecord(block) || Object.keys(block).length !== 3) {
      throw new Error('Invalid structured content block');
    }
    const id = readId(block.id, ids);
    const { type } = block;
    if (type === 'paragraph') return { id, type, ...readBody(block, ids, allowInlines) };
    if (type === 'formula' && typeof block.latex === 'string') {
      return { id, type, latex: block.latex };
    }
    if (type === 'list' && Array.isArray(block.items) && block.items.length > 0) {
      return { id, type, items: Array.from(block.items, (item) => readEntry(item, ids, allowInlines)) };
    }
    if (type === 'table') return { id, type, rows: readTableRows(block.rows, ids, allowInlines) };
    throw new Error('Invalid structured content block');
  });
}
