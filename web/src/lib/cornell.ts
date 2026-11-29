export type CornellRow = Readonly<{
  id: string;
  cue: string;
  recall: string;
}>;

export type CornellNote = Readonly<{
  schemaVersion: 1;
  rows: readonly CornellRow[];
  summary: string;
}>;

export function newCornellRow(): CornellRow {
  return { id: crypto.randomUUID(), cue: '', recall: '' };
}

export function newCornellNote(): CornellNote {
  return { schemaVersion: 1, rows: [newCornellRow()], summary: '' };
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function readCornellNote(value: unknown): CornellNote {
  if (typeof value !== 'object' || value === null
    || !('schemaVersion' in value) || value.schemaVersion !== 1
    || !('summary' in value) || typeof value.summary !== 'string'
    || !('rows' in value) || !Array.isArray(value.rows) || value.rows.length === 0) {
    throw new Error('Invalid Cornell note');
  }

  const ids = new Set<string>();
  const rows = value.rows.map((row: unknown): CornellRow => {
    if (typeof row !== 'object' || row === null
      || !('id' in row) || !isUuidV4(row.id) || ids.has(row.id)
      || !('cue' in row) || typeof row.cue !== 'string'
      || !('recall' in row) || typeof row.recall !== 'string') {
      throw new Error('Invalid Cornell row');
    }

    ids.add(row.id);
    return { id: row.id, cue: row.cue, recall: row.recall };
  });

  return { schemaVersion: 1, rows, summary: value.summary };
}
