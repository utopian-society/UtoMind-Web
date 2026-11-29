import { fingerprintCardReference, type CardDocument } from './card-content';
import type { SavedCard } from './cards';
import { getComparableQuestionContent } from './cornell-review';
import { NotesRequestError, type NoteRepository } from './notes';

async function loadEvidence(notes: NoteRepository, noteId: string) {
  try {
    const note = await notes.load(noteId);
    return getComparableQuestionContent(note.document);
  } catch (error) {
    return error instanceof NotesRequestError && error.status === 404 ? 'deleted' : 'unavailable';
  }
}

export type CardSourceCheck = Readonly<{ card: SavedCard }> & (
  | Readonly<{ status: 'current' | 'unavailable' }>
  | Readonly<{ status: 'changed' | 'deleted'; acknowledgedDocument: CardDocument }>
);

export async function checkCardSources(notes: NoteRepository, cards: readonly SavedCard[]): Promise<CardSourceCheck[]> {
  const sources = new Map<string, ReturnType<typeof loadEvidence>>();
  return Promise.all(cards.map(async (card) => {
    const { noteId, references } = card.document.source;
    let source = sources.get(noteId);
    if (!source) {
      source = loadEvidence(notes, noteId);
      sources.set(noteId, source);
    }
    const evidence = await source;
    if (evidence === 'unavailable') return { card, status: 'unavailable' };

    const checked = await Promise.all(references.map(async (reference) => {
      const current = evidence === 'deleted' ? null : await fingerprintCardReference(evidence, reference.id);
      const previous = reference.checkedFingerprint === undefined ? reference.fingerprint : reference.checkedFingerprint;
      return current === previous ? reference : { ...reference, checkedFingerprint: current };
    }));
    if (checked.every((reference, index) => reference === references[index])) return { card, status: 'current' };
    return {
      card,
      status: evidence === 'deleted' ? 'deleted' : 'changed',
      acknowledgedDocument: { ...card.document, source: { ...card.document.source, references: checked } },
    };
  }));
}
