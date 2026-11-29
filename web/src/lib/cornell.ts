import { newContentBlock, readStructuredContent, type StructuredContent } from './structured-content';

export type CornellRow = Readonly<{
  id: string;
  cue: StructuredContent;
  recall: StructuredContent;
}>;

export type CornellNote = Readonly<{
  schemaVersion: 2;
  rows: readonly CornellRow[];
  summary: StructuredContent;
}>;

export function newCornellRow(): CornellRow {
  return { id: crypto.randomUUID(), cue: [newContentBlock('paragraph')], recall: [newContentBlock('paragraph')] };
}

export function newCornellNote(): CornellNote {
  return { schemaVersion: 2, rows: [newCornellRow()], summary: [newContentBlock('paragraph')] };
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function readField(value: unknown, version: 1 | 2): StructuredContent {
  if (version === 2) return readStructuredContent(value);
  if (typeof value !== 'string') throw new Error('Invalid Cornell text field');
  // Keep all original text, with the same scoped ID on each read even before the first edit.
  return [{ id: 'legacy-paragraph', type: 'paragraph', text: value }];
}

export function readCornellNote(value: unknown): CornellNote {
  if (typeof value !== 'object' || value === null
    || !('schemaVersion' in value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2)
    || !('summary' in value)
    || !('rows' in value) || !Array.isArray(value.rows) || value.rows.length === 0) {
    throw new Error('Invalid Cornell note');
  }

  const version = value.schemaVersion;
  if (version === 2 && Object.keys(value).length !== 3) throw new Error('Invalid Cornell note');

  const ids = new Set<string>();
  const rows = Array.from(value.rows, (row: unknown): CornellRow => {
    if (typeof row !== 'object' || row === null
      || !('id' in row) || !isUuidV4(row.id) || ids.has(row.id)
      || !('cue' in row) || !('recall' in row)
      || (version === 2 && Object.keys(row).length !== 3)) {
      throw new Error('Invalid Cornell row');
    }

    ids.add(row.id);
    return { id: row.id, cue: readField(row.cue, version), recall: readField(row.recall, version) };
  });

  return { schemaVersion: 2, rows, summary: readField(value.summary, version) };
}
