import { isSha256Hex, sha256Json } from './content-crypto';
import { isUuidV4 } from './cornell';
import type { ComparableQuestionContent } from './cornell-review';
import { contentParts, readStructuredContent, type StructuredContent } from './structured-content';

export type CardSides = Readonly<{ front: StructuredContent; back: StructuredContent }>;
export type CardReference = Readonly<{
  id: string;
  /** The comparison value at acceptance or the most recent acknowledgement. */
  fingerprint: string;
}>;
export type CardSourceReferences = Readonly<{ noteId: string; version: number; references: readonly CardReference[] }>;
export type CardDocument = CardSides & Readonly<{ schemaVersion: 1 | 2; source: CardSourceReferences }>;

export const SUMMARY_REFERENCE_ID = 'summary';
// Keep the encrypted card size stable if an acknowledged missing reference later reappears.
export const MISSING_REFERENCE_FINGERPRINT = '-'.repeat(64);

export async function fingerprintCardReference(source: ComparableQuestionContent, id: string): Promise<string | null> {
  const content = id === SUMMARY_REFERENCE_ID ? source.summary : source.rows.find((row) => row.id === id);
  if (!content || (id === SUMMARY_REFERENCE_ID && source.summary.length === 0)) return null;
  return sha256Json(content);
}

export function hasCardContent(content: StructuredContent): boolean {
  return contentParts(content).some(({ source }) => source.trim() !== '');
}

export function readCardSide(value: unknown, allowRichContent = false): StructuredContent {
  const content = readStructuredContent(value, allowRichContent);
  if (!hasCardContent(content)) throw new Error('Empty card side');
  return content;
}

function usesRichContent(content: StructuredContent): boolean {
  return content.some((block) => {
    switch (block.type) {
      case 'paragraph': return 'inlines' in block;
      case 'formula': return false;
      case 'list': return block.items.some((item) => !('text' in item));
      case 'table': return block.rows.some((row) => row.some((cell) => !('text' in cell)));
    }
  });
}

export function makeCardDocument(
  { front, back }: CardSides,
  source: CardSourceReferences,
  previousSchemaVersion: CardDocument['schemaVersion'] = 1,
): CardDocument {
  // Flat v1 cards can be saved again in their original format.
  const schemaVersion = previousSchemaVersion === 2 || usesRichContent(front) || usesRichContent(back) ? 2 : 1;
  return { schemaVersion, front, back, source };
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
      || !('fingerprint' in reference)
      || (!isSha256Hex(reference.fingerprint) && reference.fingerprint !== MISSING_REFERENCE_FINGERPRINT)) {
      throw new Error('Invalid card reference');
    }
    const { id, fingerprint } = reference;
    const checked = 'checkedFingerprint' in reference ? reference.checkedFingerprint : undefined;
    if (Object.keys(reference).length !== (checked === undefined ? 2 : 3)
      || (checked !== undefined && (!isSha256Hex(fingerprint) || (checked !== null && !isSha256Hex(checked))))) {
      throw new Error('Invalid card reference check');
    }
    ids.add(id);
    return { id, fingerprint: checked === null ? MISSING_REFERENCE_FINGERPRINT : checked ?? fingerprint };
  });
  return { noteId: value.noteId, version: value.version, references };
}

export function readCardDocument(value: unknown): CardDocument {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 4
    || !('schemaVersion' in value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2)
    || !('front' in value) || !('back' in value) || !('source' in value)) {
    throw new Error('Invalid card document');
  }
  const { schemaVersion } = value;
  const allowRichContent = schemaVersion === 2;
  return {
    schemaVersion,
    front: readCardSide(value.front, allowRichContent),
    back: readCardSide(value.back, allowRichContent),
    source: readSource(value.source),
  };
}
