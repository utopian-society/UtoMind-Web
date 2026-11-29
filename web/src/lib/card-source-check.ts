import { fingerprintCardReference, MISSING_REFERENCE_FINGERPRINT, type CardDocument } from './card-content';
import type { SavedCard } from './cards';
import { getComparableQuestionContent } from './cornell-review';
import type { NotebookSnapshot, NoteRepository } from './notes';

async function loadEvidence(snapshot: NotebookSnapshot | null, noteId: string) {
  if (!snapshot) return 'unavailable';
  try {
    const note = await snapshot.load(noteId);
    return note ? getComparableQuestionContent(note.document) : 'deleted';
  } catch {
    return 'unavailable';
  }
}

export type CardSourceCheck = Readonly<{ card: SavedCard }> & (
  | Readonly<{ status: 'current' | 'unavailable' }>
  | Readonly<{ status: 'changed' | 'deleted'; acknowledgedDocument: CardDocument }>
);

export async function checkCardSources(
  notes: Pick<NoteRepository, 'snapshot'>,
  cards: readonly SavedCard[],
): Promise<CardSourceCheck[]> {
  const snapshot = await notes.snapshot().catch(() => null);
  const sources = new Map<string, ReturnType<typeof loadEvidence>>();
  return Promise.all(cards.map(async (card) => {
    const { noteId, references } = card.document.source;
    let source = sources.get(noteId);
    if (!source) {
      source = loadEvidence(snapshot, noteId);
      sources.set(noteId, source);
    }
    const evidence = await source;
    if (evidence === 'unavailable') return { card, status: 'unavailable' };

    const checked = await Promise.all(references.map(async (reference) => {
      const current = evidence === 'deleted' ? null : await fingerprintCardReference(evidence, reference.id);
      const fingerprint = current ?? MISSING_REFERENCE_FINGERPRINT;
      return fingerprint === reference.fingerprint ? reference : { id: reference.id, fingerprint };
    }));
    if (checked.every((reference, index) => reference === references[index])) return { card, status: 'current' };
    return {
      card,
      status: evidence === 'deleted' ? 'deleted' : 'changed',
      acknowledgedDocument: { ...card.document, source: { ...card.document.source, references: checked } },
    };
  }));
}
