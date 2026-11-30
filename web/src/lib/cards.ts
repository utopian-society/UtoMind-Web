import { readCardDocument, type CardDocument } from './card-content';
import { decryptJson, encryptJson } from './content-crypto';
import { isUuidV4 } from './cornell';
import { CourseChangedError, readCourseMembership, type CourseMembership, type CourseReference } from './courses';
import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

/** Timestamps are Unix milliseconds; a null lastReviewedAt denotes a new card. */
export type CardSchedule = Readonly<{
  id: string;
  dueAt: number;
  lastReviewedAt: number | null;
  scheduleVersion: number;
}>;
type CardMetadata = CardSchedule & CourseMembership & Readonly<{ contentVersion: number }>;
export type SavedCard = CardMetadata & Readonly<{ document: CardDocument }>;
export type ReviewRating = 'again' | 'hard' | 'good' | 'easy';
type ReviewVersion = Pick<SavedCard, 'id' | 'contentVersion' | 'scheduleVersion' | 'courseVersion'>;
type DueCards = Readonly<{
  cards: SavedCard[];
  serverNow: number;
  nextDueAt: number | null;
  hasMore: boolean;
  keepCurrent: boolean;
}>;

export interface CardRepository {
  list(courseId?: string): Promise<SavedCard[]>;
  listDue(current?: ReviewVersion): Promise<DueCards>;
  create(id: string, document: CardDocument, notebookGeneration: number, course: CourseReference): Promise<CardSchedule>;
  update(
    base: Pick<SavedCard, 'id' | 'contentVersion'> & CourseReference,
    document: CardDocument,
    options?: Readonly<{ resetScheduleVersion?: number; notebookGeneration?: number }>,
  ): Promise<CardMetadata>;
  review(base: ReviewVersion, rating: ReviewRating): Promise<CardSchedule & { lastReviewedAt: number }>;
}

export class NotebookChangedError extends Error {}
export class CardAlreadyExistsError extends Error {}
export class CardChangedError extends Error {}
export class ReviewUnavailableError extends Error {}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readSchedule(value: unknown): CardSchedule {
  if (typeof value !== 'object' || value === null
    || !('id' in value) || !isUuidV4(value.id)
    || !('dueAt' in value) || !isNonNegativeInteger(value.dueAt)
    || !('lastReviewedAt' in value) || (value.lastReviewedAt !== null && !isNonNegativeInteger(value.lastReviewedAt))
    || !('scheduleVersion' in value) || !isNonNegativeInteger(value.scheduleVersion)) {
    throw new Error('Invalid card metadata');
  }
  return { id: value.id, dueAt: value.dueAt, lastReviewedAt: value.lastReviewedAt, scheduleVersion: value.scheduleVersion };
}

function readCardMetadata(value: unknown): CardMetadata {
  if (typeof value !== 'object' || value === null || !('contentVersion' in value)
    || !isNonNegativeInteger(value.contentVersion) || value.contentVersion < 1) {
    throw new Error('Invalid card content version');
  }
  return { ...readSchedule(value), ...readCourseMembership(value), contentVersion: value.contentVersion };
}

export function createCardRepository(
  dataKey: CryptoKey,
  request: WorkspaceRequest = (path, init) => fetch(path, init),
): CardRepository {
  function readCards(result: unknown, courseId?: string): Promise<SavedCard[]> {
    if (typeof result !== 'object' || result === null || !('cards' in result) || !Array.isArray(result.cards)) {
      throw new Error('Invalid card list');
    }
    return Promise.all(Array.from(result.cards, async (entry: unknown) => {
      if (typeof entry !== 'object' || entry === null || !('envelope' in entry)) {
        throw new Error('Invalid saved card');
      }
      const metadata = readCardMetadata(entry);
      if (courseId !== undefined && metadata.courseId !== courseId) throw new Error('Card outside course');
      const decoded = await decryptJson(dataKey, `card:${metadata.id}`, entry.envelope);
      return { ...metadata, document: readCardDocument(decoded) };
    }));
  }

  return {
    async list(courseId) {
      if (courseId !== undefined && !isUuidV4(courseId)) throw new Error('Invalid course ID');
      const scope = courseId === undefined ? '' : `?courseId=${courseId}`;
      const response = await requestWorkspace(request, `/api/cards${scope}`);
      if (!response.ok) throw new Error('Could not read card library');
      return readCards(await response.json(), courseId);
    },

    async listDue(current) {
      const query = current === undefined ? ''
        : `?current=${current.id}.${current.contentVersion}.${current.scheduleVersion}.${current.courseVersion}`;
      const response = await requestWorkspace(request, `/api/cards/due${query}`);
      if (!response.ok) throw new Error('Could not read due cards');
      const result: unknown = await response.json();
      if (typeof result !== 'object' || result === null
        || !('serverNow' in result) || !isNonNegativeInteger(result.serverNow)
        || !('nextDueAt' in result) || (result.nextDueAt !== null
          && (!isNonNegativeInteger(result.nextDueAt) || result.nextDueAt <= result.serverNow))
        || !('hasMore' in result) || typeof result.hasMore !== 'boolean'
        || !('keepCurrent' in result) || typeof result.keepCurrent !== 'boolean' || (result.keepCurrent && !current)) {
        throw new Error('Invalid due card metadata');
      }
      const { serverNow, nextDueAt, hasMore, keepCurrent } = result;
      return { cards: await readCards(result), serverNow, nextDueAt, hasMore, keepCurrent };
    },

    async create(id, document, notebookGeneration, { courseId, courseVersion }) {
      if (!isUuidV4(id)) throw new Error('Invalid card ID');
      const envelope = await encryptJson(dataKey, `card:${id}`, readCardDocument(document));
      const response = await requestWorkspace(request, `/api/cards/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ envelope, notebookGeneration, courseId, courseVersion }),
      });
      if (response.status === 409) {
        const { error } = await response.json();
        if (error === 'notebook_changed') throw new NotebookChangedError();
        if (error === 'card_already_exists') throw new CardAlreadyExistsError();
        if (error === 'course_changed') throw new CourseChangedError();
      }
      if (!response.ok) throw new Error('Could not save card');
      const schedule = readSchedule(await response.json());
      if (schedule.id !== id) throw new Error('Card response does not match');
      return schedule;
    },

    async update({ id, contentVersion, courseId, courseVersion }, document, { resetScheduleVersion, notebookGeneration } = {}) {
      if (!isUuidV4(id)) throw new Error('Invalid card ID');
      const envelope = await encryptJson(dataKey, `card:${id}`, readCardDocument(document));
      const response = await requestWorkspace(request, `/api/cards/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseVersion: contentVersion, courseVersion, envelope, resetScheduleVersion, notebookGeneration }),
      });
      if (response.status === 409) {
        const { error } = await response.json();
        if (error === 'notebook_changed') throw new NotebookChangedError();
        if (error === 'course_changed') throw new CourseChangedError();
        throw new CardChangedError();
      }
      if (!response.ok) throw new Error('Could not update card');
      const metadata = readCardMetadata(await response.json());
      if (metadata.id !== id || metadata.courseId !== courseId || metadata.courseStatus !== 'active'
        || metadata.courseVersion !== courseVersion || metadata.contentVersion !== contentVersion + 1) {
        throw new Error('Card response does not match');
      }
      if (resetScheduleVersion !== undefined
        && (metadata.scheduleVersion !== resetScheduleVersion + 1 || metadata.lastReviewedAt !== null)) {
        throw new Error('Reset response does not match');
      }
      return metadata;
    },

    async review({ id, contentVersion, scheduleVersion, courseVersion }, rating) {
      if (!isUuidV4(id)) throw new Error('Invalid card ID');
      const response = await requestWorkspace(request, `/api/cards/${id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentVersion, scheduleVersion, courseVersion, rating }),
      });
      if (response.status === 409) throw new ReviewUnavailableError();
      if (!response.ok) throw new Error('Could not save review rating');
      const { lastReviewedAt, ...schedule } = readSchedule(await response.json());
      if (schedule.id !== id || schedule.scheduleVersion !== scheduleVersion + 1
        || lastReviewedAt === null || schedule.dueAt <= lastReviewedAt) {
        throw new Error('Review response does not match');
      }
      return { ...schedule, lastReviewedAt };
    },
  };
}
