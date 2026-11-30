import { isSha256Hex } from './content-crypto';
import { isContentId, newContentBlock, readStructuredContent, type ContentSelection, type StructuredContent } from './structured-content';

export type CornellCorrection = Readonly<{ id: string; selection: ContentSelection | null; text: string }>;

export type CornellRow = Readonly<{
  id: string;
  cue: StructuredContent;
  recall: StructuredContent;
  corrections: readonly CornellCorrection[];
}>;

export const cornellSteps = ['questions', 'recall', 'review', 'summary'] as const;
export type CornellStep = typeof cornellSteps[number];

export type CornellNote = Readonly<{
  schemaVersion: 5;
  title: string;
  name: string;
  step: CornellStep;
  rows: readonly CornellRow[];
  summary: StructuredContent;
  /** Completion UUID plus content fingerprint; older notes store the fingerprint alone. */
  confirmation: string | null;
}>;

export function newCornellRow(): CornellRow {
  return { id: crypto.randomUUID(), cue: [newContentBlock('paragraph')], recall: [newContentBlock('paragraph')], corrections: [] };
}

export function newCornellNote(): CornellNote {
  return {
    schemaVersion: 5, title: '', name: '', step: 'questions', rows: [newCornellRow()],
    summary: [newContentBlock('paragraph')], confirmation: null,
  };
}

export function noteDisplayName({ title, name }: CornellNote): string | null {
  return name.trim() || title.trim() || null;
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function isConfirmation(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split(':');
  return parts.length === 1 ? isSha256Hex(parts[0])
    : parts.length === 2 && isUuidV4(parts[0]) && isSha256Hex(parts[1]);
}

function readField(value: unknown, version: 1 | 2 | 3 | 4 | 5): StructuredContent {
  if (version !== 1) return readStructuredContent(value, version === 5);
  if (typeof value !== 'string') throw new Error('Invalid Cornell text field');
  // Keep all original text, with the same scoped ID on each read even before the first edit.
  return [{ id: 'legacy-paragraph', type: 'paragraph', text: value }];
}

function readSelection(value: unknown): ContentSelection | null {
  if (value === null) return null;
  if (typeof value !== 'object' || !('id' in value) || !isContentId(value.id)
    || !('source' in value) || typeof value.source !== 'string' || !('type' in value)) {
    throw new Error('Invalid Cornell correction selection');
  }
  const { id, type, source } = value;
  if (type === 'formula' && Object.keys(value).length === 3 && source.trim()) return { id, type, source };
  if (type === 'text' && Object.keys(value).length === 5 && 'start' in value && 'end' in value) {
    const { start, end } = value;
    if (typeof start === 'number' && typeof end === 'number' && Number.isSafeInteger(start) && Number.isSafeInteger(end)
      && start >= 0 && end > start && end <= source.length && source.slice(start, end).trim()) {
      return { id, type, source, start, end };
    }
  }
  throw new Error('Invalid Cornell correction selection');
}

function readCorrections(value: unknown): CornellCorrection[] {
  if (!Array.isArray(value)) throw new Error('Invalid Cornell corrections');
  const ids = new Set<string>();
  return Array.from(value, (entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || Object.keys(entry).length !== 3
      || !('id' in entry) || !isUuidV4(entry.id) || ids.has(entry.id)
      || !('selection' in entry) || !('text' in entry) || typeof entry.text !== 'string') {
      throw new Error('Invalid Cornell correction');
    }
    ids.add(entry.id);
    return { id: entry.id, selection: readSelection(entry.selection), text: entry.text };
  });
}

export function readCornellNote(value: unknown): CornellNote {
  if (typeof value !== 'object' || value === null
    || !('schemaVersion' in value) || !isNoteSchemaVersion(value.schemaVersion)
    || !('summary' in value)
    || !('rows' in value) || !Array.isArray(value.rows) || value.rows.length === 0) {
    throw new Error('Invalid Cornell note');
  }

  const version = value.schemaVersion;
  if (version === 2 && Object.keys(value).length !== 3) throw new Error('Invalid Cornell note');
  let title = '';
  let name = '';
  let step: CornellStep | undefined;
  if (version >= 4) {
    if (!('title' in value) || typeof value.title !== 'string'
      || !('name' in value) || typeof value.name !== 'string' || Object.keys(value).length !== 7
      || !('step' in value) || !isCornellStep(value.step)) {
      throw new Error('Invalid Cornell note');
    }
    ({ title, name, step } = value);
  }
  let confirmation: CornellNote['confirmation'] = null;
  if (version >= 3) {
    if ((version === 3 && Object.keys(value).length !== 4) || !('confirmation' in value)
      || (value.confirmation !== null && !isConfirmation(value.confirmation))) {
      throw new Error('Invalid Cornell confirmation');
    }
    confirmation = value.confirmation;
  }

  const ids = new Set<string>();
  const rows = Array.from(value.rows, (row: unknown): CornellRow => {
    if (typeof row !== 'object' || row === null
      || !('id' in row) || !isUuidV4(row.id) || ids.has(row.id)
      || !('cue' in row) || !('recall' in row)
      || (version === 2 && Object.keys(row).length !== 3)
      || (version >= 3 && (Object.keys(row).length !== 4 || !('corrections' in row)))) {
      throw new Error('Invalid Cornell row');
    }

    ids.add(row.id);
    return {
      id: row.id,
      cue: readField(row.cue, version),
      recall: readField(row.recall, version),
      corrections: version >= 3 && 'corrections' in row ? readCorrections(row.corrections) : [],
    };
  });

  return {
    schemaVersion: 5, title, name, step: step ?? (confirmation === null ? 'questions' : 'summary'),
    rows, summary: readField(value.summary, version), confirmation,
  };
}

function isCornellStep(value: unknown): value is CornellStep {
  return cornellSteps.some((step) => step === value);
}

function isNoteSchemaVersion(value: unknown): value is 1 | 2 | 3 | 4 | 5 {
  return value === 1 || value === 2 || value === 3 || value === 4 || value === 5;
}
