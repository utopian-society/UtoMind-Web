import { fingerprintCardReference, MISSING_REFERENCE_FINGERPRINT, type CardDocument, type CardReference } from './card-content';
import type { SavedCard } from './cards';
import { getComparableQuestionContent, type ComparableQuestionContent } from './cornell-review';
import type { NotebookSnapshot, NoteRepository } from './notes';

async function loadEvidence(snapshot: NotebookSnapshot | null, noteId: string) {
  if (!snapshot) return 'unavailable';
  try {
    const note = await snapshot.load(noteId);
    if (!note) return 'deleted';
    return {
      content: getComparableQuestionContent(note.document),
      // Snapshot loading verifies the confirmation against the saved content.
      complete: note.document.confirmation !== null,
    };
  } catch {
    return 'unavailable';
  }
}

export type CardSourceCheck = Readonly<{ card: SavedCard }> & (
  | Readonly<{ status: 'current' | 'unavailable' }>
  | Readonly<{ status: 'changed' | 'deleted'; acknowledgedDocument: CardDocument; canRewrite: boolean }>
);

export async function changedCardReferences(
  evidence: ComparableQuestionContent | null,
  references: readonly CardReference[],
): Promise<readonly CardReference[] | null> {
  const checked = await Promise.all(references.map(async (reference) => {
    const current = evidence ? await fingerprintCardReference(evidence, reference.id) : null;
    const fingerprint = current ?? MISSING_REFERENCE_FINGERPRINT;
    return fingerprint === reference.fingerprint ? reference : { id: reference.id, fingerprint };
  }));
  return checked.every((reference, index) => reference === references[index]) ? null : checked;
}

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

    const checked = await changedCardReferences(evidence === 'deleted' ? null : evidence.content, references);
    if (!checked) return { card, status: 'current' };
    return {
      card,
      status: evidence === 'deleted' ? 'deleted' : 'changed',
      acknowledgedDocument: { ...card.document, source: { ...card.document.source, references: checked } },
      canRewrite: evidence !== 'deleted' && evidence.complete,
    };
  }));
}
