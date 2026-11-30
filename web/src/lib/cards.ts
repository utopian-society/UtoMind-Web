import { readCardDocument, type CardDocument } from './card-content';
import { decryptJson, encryptJson } from './content-crypto';
import { isUuidV4 } from './cornell';
import { CourseChangedError, readCourseMembership, type CourseMembership, type CourseReference } from './courses';
import type { ReviewMemory, ReviewRating, ReviewResult } from './review-scheduler';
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
type ReviewVersion = Pick<CardMetadata, 'id' | 'contentVersion' | 'scheduleVersion' | 'courseVersion'>;
export type DueCard = CardMetadata & Readonly<{ memory: ReviewMemory | null }>;
export type ReviewCard = DueCard & Pick<SavedCard, 'document'>;
type ReviewSubmission = ReviewResult & Readonly<{ rating: ReviewRating; reviewedAt: number }>;
type DueCards = Readonly<{
  cards: DueCard[];
  serverNow: number;
  nextDueAt: number | null;
  hasMore: boolean;
  keepCurrent: boolean;
}>;

export interface CardRepository {
  list(courseId?: string): Promise<SavedCard[]>;
  listDue(current?: ReviewVersion): Promise<DueCards>;
  openDue(card: DueCard): Promise<ReviewCard>;
  create(id: string, document: CardDocument, notebookGeneration: number, course: CourseReference): Promise<CardSchedule>;
  update(
    base: Pick<SavedCard, 'id' | 'contentVersion'> & CourseReference,
    document: CardDocument,
    options?: Readonly<{ resetScheduleVersion?: number; notebookGeneration?: number }>,
  ): Promise<CardMetadata>;
  review(base: ReviewVersion, submission: ReviewSubmission): Promise<CardSchedule & { lastReviewedAt: number }>;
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

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function readReviewMemory(value: unknown): ReviewMemory | null {
  if (value === null) return null;
  if (typeof value !== 'object'
    || !('stability' in value) || !isFiniteNumber(value.stability)
    || !('difficulty' in value) || !isFiniteNumber(value.difficulty)
    || !('stabilityFast' in value) || !isFiniteNumber(value.stabilityFast)) {
    throw new Error('Invalid review memory');
  }
  return { stability: value.stability, difficulty: value.difficulty, stabilityFast: value.stabilityFast };
}

function readDueCard(value: unknown, serverNow: number): DueCard {
  if (typeof value !== 'object' || value === null || !('memory' in value)) throw new Error('Invalid due card');
  const card = readCardMetadata(value);
  const memory = readReviewMemory(value.memory);
  if (card.courseStatus !== 'active' || card.dueAt > serverNow
    || (card.lastReviewedAt === null) !== (memory === null)) {
    throw new Error('Invalid due card');
  }
  return { ...card, memory };
}

function reviewVersion({ id, contentVersion, scheduleVersion, courseVersion }: ReviewVersion): string {
  return `${id}.${contentVersion}.${scheduleVersion}.${courseVersion}`;
}

export function createCardRepository(
  dataKey: CryptoKey,
  request: WorkspaceRequest = (path, init) => fetch(path, init),
): CardRepository {
  async function readDocument(value: unknown, id: string): Promise<CardDocument> {
    if (typeof value !== 'object' || value === null || !('envelope' in value)) throw new Error('Invalid saved card');
    return readCardDocument(await decryptJson(dataKey, `card:${id}`, value.envelope));
  }

  function readCards(result: unknown, courseId?: string): Promise<SavedCard[]> {
    if (typeof result !== 'object' || result === null || !('cards' in result) || !Array.isArray(result.cards)) {
      throw new Error('Invalid card list');
    }
    return Promise.all(Array.from(result.cards, async (entry: unknown) => {
      const metadata = readCardMetadata(entry);
      if (courseId !== undefined && metadata.courseId !== courseId) throw new Error('Card outside course');
      return { ...metadata, document: await readDocument(entry, metadata.id) };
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
      const query = current === undefined ? '' : `?current=${reviewVersion(current)}`;
      const response = await requestWorkspace(request, `/api/review/due${query}`);
      if (!response.ok) throw new Error('Could not read due cards');
      const result: unknown = await response.json();
      if (typeof result !== 'object' || result === null
        || !('cards' in result) || !Array.isArray(result.cards)
        || !('serverNow' in result) || !isNonNegativeInteger(result.serverNow)
        || !('nextDueAt' in result) || (result.nextDueAt !== null
          && (!isNonNegativeInteger(result.nextDueAt) || result.nextDueAt <= result.serverNow))
        || !('hasMore' in result) || typeof result.hasMore !== 'boolean'
        || !('keepCurrent' in result) || typeof result.keepCurrent !== 'boolean' || (result.keepCurrent && !current)) {
        throw new Error('Invalid due card metadata');
      }
      const { serverNow, nextDueAt, hasMore, keepCurrent } = result;
      return { cards: Array.from(result.cards, (row: unknown) => readDueCard(row, serverNow)), serverNow, nextDueAt, hasMore, keepCurrent };
    },

    async openDue(base) {
      const version = reviewVersion(base);
      const response = await requestWorkspace(request, `/api/review/cards/${base.id}?current=${version}`);
      if (response.status === 409) throw new ReviewUnavailableError();
      if (!response.ok) throw new Error('Could not open due card');
      const result: unknown = await response.json();
      const card = readCardMetadata(result);
      if (reviewVersion(card) !== version || card.courseId !== base.courseId || card.courseStatus !== 'active'
        || card.dueAt !== base.dueAt || card.lastReviewedAt !== base.lastReviewedAt) {
        throw new Error('Due card response does not match');
      }
      return { ...base, document: await readDocument(result, base.id) };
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

    async review({ id, contentVersion, scheduleVersion, courseVersion }, { rating, reviewedAt, dueAt, memory }) {
      if (!isUuidV4(id)) throw new Error('Invalid card ID');
      const response = await requestWorkspace(request, `/api/review/cards/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentVersion, scheduleVersion, courseVersion, rating, reviewedAt, dueAt, memory }),
      });
      if (response.status === 409) throw new ReviewUnavailableError();
      if (!response.ok) throw new Error('Could not save review rating');
      const { lastReviewedAt, ...schedule } = readSchedule(await response.json());
      if (schedule.id !== id || schedule.scheduleVersion !== scheduleVersion + 1
        || lastReviewedAt !== reviewedAt || schedule.dueAt !== dueAt) {
        throw new Error('Review response does not match');
      }
      return { ...schedule, lastReviewedAt };
    },
  };
}
