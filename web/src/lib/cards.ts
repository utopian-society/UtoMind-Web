import { readCardDocument, type CardDocument } from './card-content';
import { decryptJson, encryptJson } from './content-crypto';
import { isUuidV4 } from './cornell';
import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

/** Timestamps are Unix milliseconds; a null lastReviewedAt denotes a new card. */
export type CardSchedule = Readonly<{ id: string; dueAt: number; lastReviewedAt: number | null }>;
export type SavedCard = CardSchedule & Readonly<{ document: CardDocument }>;

export interface CardRepository {
  list(): Promise<SavedCard[]>;
  create(id: string, document: CardDocument, notebookGeneration: number): Promise<CardSchedule>;
}

export class NotebookChangedError extends Error {}
export class CardAlreadyExistsError extends Error {}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readSchedule(value: unknown): CardSchedule {
  if (typeof value !== 'object' || value === null
    || !('id' in value) || !isUuidV4(value.id)
    || !('dueAt' in value) || !isTimestamp(value.dueAt)
    || !('lastReviewedAt' in value) || (value.lastReviewedAt !== null && !isTimestamp(value.lastReviewedAt))) {
    throw new Error('Invalid card metadata');
  }
  return { id: value.id, dueAt: value.dueAt, lastReviewedAt: value.lastReviewedAt };
}

export function createCardRepository(
  dataKey: CryptoKey,
  request: WorkspaceRequest = (path, init) => fetch(path, init),
): CardRepository {
  return {
    async list() {
      const response = await requestWorkspace(request, '/api/cards');
      if (!response.ok) throw new Error('Could not read card library');
      const result: unknown = await response.json();
      if (typeof result !== 'object' || result === null || !('cards' in result) || !Array.isArray(result.cards)) {
        throw new Error('Invalid card list');
      }
      return Promise.all(Array.from(result.cards, async (entry: unknown) => {
        if (typeof entry !== 'object' || entry === null || !('envelope' in entry)) {
          throw new Error('Invalid saved card');
        }
        const schedule = readSchedule(entry);
        const decoded = await decryptJson(dataKey, `card:${schedule.id}`, entry.envelope);
        return { ...schedule, document: readCardDocument(decoded) };
      }));
    },

    async create(id, document, notebookGeneration) {
      if (!isUuidV4(id)) throw new Error('Invalid card ID');
      const envelope = await encryptJson(dataKey, `card:${id}`, readCardDocument(document));
      const response = await requestWorkspace(request, `/api/cards/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ envelope, notebookGeneration }),
      });
      if (response.status === 409) {
        const { error } = await response.json();
        if (error === 'notebook_changed') throw new NotebookChangedError();
        if (error === 'card_already_exists') throw new CardAlreadyExistsError();
      }
      if (!response.ok) throw new Error('Could not save card');
      const schedule = readSchedule(await response.json());
      if (schedule.id !== id) throw new Error('Card response does not match');
      return schedule;
    },
  };
}
