export type ContentText = Readonly<{ id: string; text: string }>;
export type ContentList = Readonly<{ id: string; type: 'list'; items: readonly ContentText[] }>;
export type ContentTable = Readonly<{ id: string; type: 'table'; rows: readonly (readonly ContentText[])[] }>;
export type ContentBlock = (ContentText & Readonly<{ type: 'paragraph' }>)
  | Readonly<{ id: string; type: 'formula'; latex: string }>
  | ContentList
  | ContentTable;
export type ContentBlockType = ContentBlock['type'];

// IDs are unique within a field, so a note's row and field identify the scope of a selection.
export type StructuredContent = readonly ContentBlock[];

type ContentPart = Readonly<{ id: string; type: 'text' | 'formula'; source: string }>;
export type ContentSelection = Readonly<{ id: string; type: 'formula'; source: string }>
  | Readonly<{ id: string; type: 'text'; source: string; start: number; end: number }>;

// Textarea selection offsets count UTF-16 code units after line-ending normalization.
export function textareaText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function selectedContent(selection: ContentSelection): string {
  return selection.type === 'formula' ? selection.source : selection.source.slice(selection.start, selection.end);
}

export function contentParts(content: StructuredContent): ContentPart[] {
  const textPart = ({ id, text }: ContentText): ContentPart => ({ id, type: 'text', source: text });
  return content.flatMap((block): ContentPart[] => {
    switch (block.type) {
      case 'paragraph': return [textPart(block)];
      case 'formula': return [{ id: block.id, type: 'formula', source: block.latex }];
      case 'list': return block.items.map(textPart);
      case 'table': return block.rows.flatMap((row) => row.map(textPart));
    }
  });
}

export function newContentText(): ContentText {
  return { id: crypto.randomUUID(), text: '' };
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

function readText(value: unknown, ids: Set<string>): ContentText {
  if (!isRecord(value) || Object.keys(value).length !== 2 || typeof value.text !== 'string') {
    throw new Error('Invalid structured text entry');
  }
  return { id: readId(value.id, ids), text: value.text };
}

function readTableRows(value: unknown, ids: Set<string>): ContentTable['rows'] {
  if (!Array.isArray(value) || !Array.isArray(value[0]) || value[0].length === 0) {
    throw new Error('Invalid structured content table');
  }
  const columns = value[0].length;
  return Array.from(value, (row: unknown) => {
    if (!Array.isArray(row) || row.length !== columns) throw new Error('Invalid structured content table');
    return Array.from(row, (cell) => readText(cell, ids));
  });
}

export function readStructuredContent(value: unknown): StructuredContent {
  if (!Array.isArray(value) || value.length === 0) throw new Error('Invalid structured content');

  const ids = new Set<string>();
  return Array.from(value, (block: unknown): ContentBlock => {
    if (!isRecord(block) || Object.keys(block).length !== 3) {
      throw new Error('Invalid structured content block');
    }
    const id = readId(block.id, ids);
    const { type } = block;
    if (type === 'paragraph' && typeof block.text === 'string') {
      return { id, type, text: block.text };
    }
    if (type === 'formula' && typeof block.latex === 'string') {
      return { id, type, latex: block.latex };
    }
    if (type === 'list' && Array.isArray(block.items) && block.items.length > 0) {
      return { id, type, items: Array.from(block.items, (item) => readText(item, ids)) };
    }
    if (type === 'table') return { id, type, rows: readTableRows(block.rows, ids) };
    throw new Error('Invalid structured content block');
  });
}
