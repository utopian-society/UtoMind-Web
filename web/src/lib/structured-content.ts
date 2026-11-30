export type ContentText = Readonly<{ id: string; text: string }>;
export type ContentTextRun = ContentText & Readonly<{ type: 'text' }>;
export type ContentFormula = Readonly<{ id: string; type: 'formula'; latex: string; display: 'inline' | 'display' }>;
export type ContentInline = ContentTextRun | ContentFormula;
type InlineBody = Readonly<{ id: string; inlines: readonly ContentInline[] }>;
export type ContentBody = ContentText | InlineBody;
export type ContentEntry = ContentBody | Readonly<{ id: string; blocks: StructuredContent }>;
export type ContentList = Readonly<{ id: string; type: 'list'; items: readonly ContentEntry[] }>;
export type ContentTable = Readonly<{ id: string; type: 'table'; rows: readonly (readonly ContentEntry[])[] }>;
type ContentContainer = ContentList | ContentTable;
type ContentContainerType = ContentContainer['type'];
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
  /** Remap a text selection when its run splits or moves to a new ID. */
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

function contentEntries(block: ContentBlock): readonly ContentEntry[] {
  switch (block.type) {
    case 'paragraph': return [block];
    case 'formula': return [];
    case 'list': return block.items;
    case 'table': return block.rows.flat();
  }
}

export function contentBodies(block: ContentBlock): readonly ContentBody[] {
  return contentEntries(block).filter((entry): entry is ContentBody => !('blocks' in entry));
}

export function canNestContentBlock(type: ContentContainerType, ancestors: readonly ContentContainerType[]): boolean {
  return !ancestors.includes(type);
}

export function replaceContentEntry(block: ContentContainer, entry: ContentEntry): ContentContainer {
  const replace = (previous: ContentEntry) => previous.id === entry.id ? entry : previous;
  return block.type === 'list' ? { ...block, items: block.items.map(replace) }
    : { ...block, rows: block.rows.map((row) => row.map(replace)) };
}

export function replaceContentBody(block: ContentBlock, body: ContentBody): ContentBlock {
  switch (block.type) {
    case 'paragraph': return 'inlines' in body
      ? { id: body.id, type: 'paragraph', inlines: body.inlines }
      : { id: body.id, type: 'paragraph', text: body.text };
    case 'formula': return block;
    case 'list':
    case 'table': return replaceContentEntry(block, body);
  }
}

type ContentBlockLocation = Readonly<{
  block: ContentBlock;
  ancestors: readonly ContentContainerType[];
  replace: (blocks: StructuredContent) => StructuredContent;
}>;

function* contentBlockLocations(
  content: StructuredContent,
  ancestors: readonly ContentContainerType[] = [],
  update: (blocks: StructuredContent) => StructuredContent = (blocks) => blocks,
): Generator<ContentBlockLocation> {
  for (const [index, block] of content.entries()) {
    const replace = (blocks: StructuredContent) => {
      const next = [...content.slice(0, index), ...blocks, ...content.slice(index + 1)];
      return update(next.length ? next : [newContentBlock('paragraph')]);
    };
    yield { block, ancestors, replace };
    if (block.type !== 'list' && block.type !== 'table') continue;
    for (const entry of contentEntries(block)) {
      if ('blocks' in entry) {
        yield* contentBlockLocations(entry.blocks, [...ancestors, block.type], (blocks) =>
          replace([replaceContentEntry(block, { id: entry.id, blocks })]));
      }
    }
  }
}

export function findContentBlock(content: StructuredContent, id: string | undefined): ContentBlockLocation | undefined {
  if (!id) return undefined;
  for (const location of contentBlockLocations(content)) {
    if (location.block.id === id) return location;
  }
}

type FormulaTarget = Readonly<{ blockId: string; formula: ContentFormula; body?: InlineBody }>;

export function findContentFormula(content: StructuredContent, id: string): FormulaTarget | null {
  for (const { block } of contentBlockLocations(content)) {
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
  const location = findContentBlock(content, target.blockId);
  if (!location) return content;
  const { body } = target;
  if (body) {
    const inlines = next
      ? body.inlines.map((part) => part.id === target.formula.id ? next : part)
      : body.inlines.filter((part) => part.id !== target.formula.id);
    return location.replace([replaceContentBody(location.block, inlines.length ? { id: body.id, inlines } : { id: body.id, text: '' })]);
  }
  if (!next) return location.replace([]);
  if (next.display === 'display') return location.replace([{ id: next.id, type: 'formula', latex: next.latex }]);
  // An old standalone block keeps its formula ID when edited into a paragraph.
  return location.replace([{ id: crypto.randomUUID(), type: 'paragraph', inlines: [newContentTextRun(), next, newContentTextRun()] }]);
}

export function contentParts(content: StructuredContent): ContentPart[] {
  return content.flatMap((block): ContentPart[] => block.type === 'formula'
    ? [{ id: block.id, type: 'formula', source: block.latex }]
    : contentEntries(block).flatMap((entry) => 'blocks' in entry ? contentParts(entry.blocks) : contentInlines(entry).map((part) => ({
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

/** Cut at an editable text position. Pass a new paragraph ID when the original ID belongs to an entry. */
export function splitContentBody(body: ContentBody, cursor: ContentCursor, paragraphId = body.id): ContentBodySplit | null {
  const inlines = contentInlines(body);
  const index = inlines.findIndex((part) => part.id === cursor.id);
  const run = inlines[index];
  if (run?.type !== 'text') return null;

  let split = splitContentText(run, cursor.offset, 'text' in body ? paragraphId : run.id);
  if (split.offset === 0 && split.source !== '') {
    // The full run survives on the right; keep the assigned ID with that text.
    const { before, after } = split;
    split = { ...split, before: { ...before, id: after.id }, after: { ...after, id: before.id } };
  }
  const before = [...inlines.slice(0, index), split.before];
  const after = [split.after, ...inlines.slice(index + 1)];
  const hasContent = (part: ContentInline) => part.type === 'formula' || part.text !== '';
  const hasBefore = before.some(hasContent);
  const hasAfter = after.some(hasContent);
  if (!hasBefore || !hasAfter) {
    const whole = { ...body, id: paragraphId };
    return {
      before: hasBefore ? whole : null,
      after: hasAfter ? whole : null,
      split: 'text' in body && paragraphId !== body.id ? split : undefined,
    };
  }

  if ('text' in body) {
    return {
      before: { id: split.before.id, text: split.before.text },
      after: { id: split.after.id, text: split.after.text },
      split,
    };
  }
  return { before: { id: paragraphId, inlines: before }, after: { id: crypto.randomUUID(), inlines: after }, split };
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

type ContentReadOptions = Readonly<{
  // Saved content has IDs; model replies omit them and receive fresh IDs as we read.
  ids: Set<string> | null;
  allowRichContent: boolean;
}>;

function hasFieldCount(value: Record<string, unknown>, count: number, { ids }: ContentReadOptions): boolean {
  return Object.keys(value).length === count + (ids ? 1 : 0);
}

function readId(value: unknown, { ids }: ContentReadOptions): string {
  if (!ids) return crypto.randomUUID();
  if (!isContentId(value) || ids.has(value)) {
    throw new Error('Invalid structured content ID');
  }
  ids.add(value);
  return value;
}

function readInline(value: unknown, options: ContentReadOptions): ContentInline {
  if (isRecord(value)) {
    const { id, type, text, latex, display } = value;
    if (type === 'text' && hasFieldCount(value, 2, options) && typeof text === 'string') {
      return { id: readId(id, options), type, text };
    }
    if (type === 'formula' && hasFieldCount(value, 3, options) && typeof latex === 'string' && (display === 'inline' || display === 'display')) {
      return { id: readId(id, options), type, latex, display };
    }
  }
  throw new Error('Invalid structured content inline');
}

function readInlines(value: unknown, options: ContentReadOptions): readonly ContentInline[] {
  if (options.allowRichContent && Array.isArray(value) && value.length > 0) {
    return Array.from(value, (part) => readInline(part, options));
  }
  throw new Error('Invalid structured content body');
}

function readEntry(value: unknown, options: ContentReadOptions, ancestors: readonly ContentContainerType[]): ContentEntry {
  if (!options.ids && typeof value === 'string') return { id: readId(undefined, options), text: value };
  if (!isRecord(value) || !hasFieldCount(value, 1, options)) throw new Error('Invalid structured content entry');
  const id = readId(value.id, options);
  if (options.allowRichContent && 'blocks' in value) return { id, blocks: readBlocks(value.blocks, options, ancestors) };
  if (options.ids && typeof value.text === 'string') return { id, text: value.text };
  return { id, inlines: readInlines(value.inlines, options) };
}

function readTableRows(value: unknown, readCell: (cell: unknown) => ContentEntry): ContentTable['rows'] {
  if (!Array.isArray(value) || !Array.isArray(value[0]) || value[0].length === 0) {
    throw new Error('Invalid structured content table');
  }
  const columns = value[0].length;
  return Array.from(value, (row: unknown) => {
    if (!Array.isArray(row) || row.length !== columns) throw new Error('Invalid structured content table');
    return Array.from(row, readCell);
  });
}

function readBlocks(value: unknown, options: ContentReadOptions, ancestors: readonly ContentContainerType[]): StructuredContent {
  if (!Array.isArray(value) || value.length === 0) throw new Error('Invalid structured content');

  return Array.from(value, (block: unknown): ContentBlock => {
    if (!isRecord(block) || !hasFieldCount(block, 2, options)) {
      throw new Error('Invalid structured content block');
    }
    const id = readId(block.id, options);
    const { type } = block;
    if (type === 'paragraph') {
      if (typeof block.text === 'string') return { id, type, text: block.text };
      return { id, type, inlines: readInlines(block.inlines, options) };
    }
    if (type === 'formula' && typeof block.latex === 'string') {
      return { id, type, latex: block.latex };
    }
    if (type === 'list' || type === 'table') {
      if (!canNestContentBlock(type, ancestors)) throw new Error('Invalid structured content nesting');
      const path: readonly ContentContainerType[] = [...ancestors, type];
      const readChild = (entry: unknown) => readEntry(entry, options, path);
      if (type === 'table') return { id, type, rows: readTableRows(block.rows, readChild) };
      if (Array.isArray(block.items) && block.items.length > 0) return { id, type, items: Array.from(block.items, readChild) };
    }
    throw new Error('Invalid structured content block');
  });
}

export function readStructuredContent(value: unknown, allowRichContent = false): StructuredContent {
  return readBlocks(value, { ids: new Set(), allowRichContent }, []);
}

export function readReplyContent(value: unknown): StructuredContent {
  return readBlocks(value, { ids: null, allowRichContent: true }, []);
}
