import { isUuidV4 } from './cornell';
import type { ComparableQuestionContent } from './cornell-review';
import { contentParts, readStructuredContent, type StructuredContent } from './structured-content';

export type CardSides = Readonly<{ front: StructuredContent; back: StructuredContent }>;
export type CardReference = Readonly<{
  id: string;
  fingerprint: string;
  checkedFingerprint?: string | null;
}>;
export type CardSourceReferences = Readonly<{ noteId: string; version: number; references: readonly CardReference[] }>;
export type CardDocument = CardSides & Readonly<{ schemaVersion: 1; source: CardSourceReferences }>;

export const SUMMARY_REFERENCE_ID = 'summary';

export async function fingerprintCardReference(source: ComparableQuestionContent, id: string): Promise<string | null> {
  const content = id === SUMMARY_REFERENCE_ID ? source.summary : source.rows.find((row) => row.id === id);
  if (!content || (id === SUMMARY_REFERENCE_ID && source.summary.length === 0)) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(content)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function hasCardContent(content: StructuredContent): boolean {
  return contentParts(content).some(({ source }) => source.trim() !== '');
}

export function readCardSide(value: unknown): StructuredContent {
  const content = readStructuredContent(value);
  if (!hasCardContent(content)) throw new Error('Empty card side');
  return content;
}

function isFingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function readSource(value: unknown): CardSourceReferences {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 3
    || !('noteId' in value) || !isUuidV4(value.noteId)
    || !('version' in value) || typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 1
    || !('references' in value) || !Array.isArray(value.references) || value.references.length === 0) {
    throw new Error('Invalid card source');
  }
  const ids = new Set<string>();
  const references = Array.from(value.references, (reference: unknown): CardReference => {
    if (typeof reference !== 'object' || reference === null
      || !('id' in reference) || (reference.id !== SUMMARY_REFERENCE_ID && !isUuidV4(reference.id)) || ids.has(reference.id)
      || !('fingerprint' in reference) || !isFingerprint(reference.fingerprint)) {
      throw new Error('Invalid card reference');
    }
    const { id, fingerprint } = reference;
    const checked = 'checkedFingerprint' in reference ? reference.checkedFingerprint : undefined;
    if (Object.keys(reference).length !== (checked === undefined ? 2 : 3)
      || (checked !== undefined && checked !== null && !isFingerprint(checked))) {
      throw new Error('Invalid card reference check');
    }
    ids.add(id);
    return checked === undefined ? { id, fingerprint } : { id, fingerprint, checkedFingerprint: checked };
  });
  return { noteId: value.noteId, version: value.version, references };
}

export function readCardDocument(value: unknown): CardDocument {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 4
    || !('schemaVersion' in value) || value.schemaVersion !== 1
    || !('front' in value) || !('back' in value) || !('source' in value)) {
    throw new Error('Invalid card document');
  }
  return { schemaVersion: 1, front: readCardSide(value.front), back: readCardSide(value.back), source: readSource(value.source) };
}
