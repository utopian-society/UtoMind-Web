import { readCardDocument, type CardSides } from './card-content';
import { decryptJson, encryptJson } from './content-crypto';
import { isUuidV4, readCornellNote, type CornellNote } from './cornell';
import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

export type CourseStatus = 'active' | 'graduated';
type CourseVersion = Readonly<{ id: string; status: CourseStatus; version: number }>;
export type Course = CourseVersion & Readonly<{ name: string | null }>;
export type CourseReference = Readonly<{ courseId: string; courseVersion: number }>;
export type CourseMembership = CourseReference & Readonly<{ courseStatus: CourseStatus }>;
export type CourseExportSnapshot = Readonly<{
  name: string;
  notes: readonly CornellNote[];
  cards: readonly CardSides[];
}>;
export type CourseDeletionScope = Readonly<{
  course: Course & { name: string };
  membershipVersion: number;
  noteCount: number;
  cardCount: number;
}>;

export interface CourseRepository {
  list(): Promise<Course[]>;
  create(name: string): Promise<Course>;
  rename(base: CourseVersion, name: string): Promise<Course>;
  changeStatus(base: Pick<CourseVersion, 'id' | 'version'>, status: CourseStatus): Promise<Course>;
  loadExportSnapshot(id: string, signal?: AbortSignal): Promise<CourseExportSnapshot>;
  loadDeletionScope(id: string): Promise<CourseDeletionScope | null>;
  remove(scope: CourseDeletionScope): Promise<void>;
}

export class CourseChangedError extends Error {}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function readCourseMembership(value: unknown): CourseMembership {
  if (typeof value !== 'object' || value === null
    || !('courseId' in value) || !isUuidV4(value.courseId)
    || !('courseVersion' in value) || typeof value.courseVersion !== 'number'
    || !Number.isSafeInteger(value.courseVersion) || value.courseVersion < 1
    || !('courseStatus' in value) || (value.courseStatus !== 'active' && value.courseStatus !== 'graduated')) {
    throw new Error('Invalid course membership');
  }
  return { courseId: value.courseId, courseVersion: value.courseVersion, courseStatus: value.courseStatus };
}

export function createCourseRepository(
  dataKey: CryptoKey,
  request: WorkspaceRequest = (path, init) => fetch(path, init),
): CourseRepository {
  const courseScope = (id: string) => `course:${id}`;

  async function readCourse(value: unknown): Promise<Course> {
    if (typeof value !== 'object' || value === null
      || !('id' in value) || !isUuidV4(value.id)
      || !('status' in value) || (value.status !== 'active' && value.status !== 'graduated')
      || !('version' in value) || typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 1
      || !('envelope' in value)) {
      throw new Error('Invalid course metadata');
    }
    const name = await decryptJson(dataKey, courseScope(value.id), value.envelope).catch(() => null);
    return { id: value.id, status: value.status, version: value.version, name: typeof name === 'string' && name.trim() ? name : null };
  }

  function readDocuments<T>(entries: unknown[], courseId: string, scope: string, read: (value: unknown) => T): Promise<T[]> {
    const seen = new Set<string>();
    return Promise.all(Array.from(entries, async (entry: unknown) => {
      if (typeof entry !== 'object' || entry === null
        || !('id' in entry) || !isUuidV4(entry.id) || seen.has(entry.id)
        || !('courseId' in entry) || entry.courseId !== courseId || !('envelope' in entry)) {
        throw new Error('Invalid course snapshot content');
      }
      seen.add(entry.id);
      return read(await decryptJson(dataKey, `${scope}:${entry.id}`, entry.envelope));
    }));
  }

  async function loadList() {
    const response = await requestWorkspace(request, '/api/courses');
    if (!response.ok) throw new Error('Could not read courses');
    const result: unknown = await response.json();
    if (typeof result !== 'object' || result === null
      || !('hasLegacyContent' in result) || typeof result.hasLegacyContent !== 'boolean'
      || !('courses' in result) || !Array.isArray(result.courses)) {
      throw new Error('Invalid course list');
    }
    return { courses: result.courses, hasLegacyContent: result.hasLegacyContent };
  }

  async function save(id: string, baseVersion: number, name: string): Promise<Course> {
    if (!isUuidV4(id) || !name.trim()) throw new Error('Invalid course name or ID');
    const envelope = await encryptJson(dataKey, courseScope(id), name.trim());
    const response = await requestWorkspace(request, `/api/courses/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelope, baseVersion }),
    });
    if (response.status === 409) throw new CourseChangedError();
    if (!response.ok) throw new Error('Could not save course');
    const course = await readCourse(await response.json());
    if (course.id !== id || course.version !== baseVersion + 1 || course.name !== name.trim()) {
      throw new Error('Course response does not match');
    }
    return course;
  }

  return {
    async list() {
      let result = await loadList();
      if (result.hasLegacyContent) {
        const id = crypto.randomUUID();
        const envelope = await encryptJson(dataKey, courseScope(id), '未分類');
        const response = await requestWorkspace(request, '/api/courses/migrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, envelope }),
        });
        if (!response.ok) throw new Error('Could not assign legacy content');
        result = await loadList();
        if (result.hasLegacyContent) throw new Error('Legacy content was not assigned');
      }
      return Promise.all(Array.from(result.courses, readCourse));
    },

    create(name) {
      return save(crypto.randomUUID(), 0, name);
    },

    rename({ id, version }, name) {
      return save(id, version, name);
    },

    async changeStatus({ id, version }, status) {
      if (!isUuidV4(id)) throw new Error('Invalid course ID');
      const response = await requestWorkspace(request, `/api/courses/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseVersion: version, status }),
      });
      if (response.status === 409) throw new CourseChangedError();
      if (!response.ok) throw new Error('Could not change course status');
      const course = await readCourse(await response.json());
      if (course.id !== id || course.version !== version + 1 || course.status !== status) {
        throw new Error('Course response does not match');
      }
      return course;
    },

    async loadExportSnapshot(id, signal) {
      if (!isUuidV4(id)) throw new Error('Invalid course ID');
      const response = await requestWorkspace(request, `/api/courses/${id}/snapshot`, { signal });
      if (!response.ok) throw new Error('Could not read course snapshot');
      const result: unknown = await response.json();
      if (typeof result !== 'object' || result === null || !('course' in result)
        || !('notes' in result) || !Array.isArray(result.notes) || !('cards' in result) || !Array.isArray(result.cards)) {
        throw new Error('Invalid course snapshot');
      }
      const course = await readCourse(result.course);
      if (course.id !== id || course.name === null) throw new Error('Unreadable course in snapshot');
      signal?.throwIfAborted();
      const [notes, cards] = await Promise.all([
        readDocuments(result.notes, id, 'cornell-note', readCornellNote),
        readDocuments(result.cards, id, 'card', (value) => {
          const { front, back } = readCardDocument(value);
          return { front, back };
        }),
      ]);
      return { name: course.name, notes, cards };
    },

    async loadDeletionScope(id) {
      if (!isUuidV4(id)) throw new Error('Invalid course ID');
      const response = await requestWorkspace(request, `/api/courses/${id}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('Could not read course deletion scope');
      const result: unknown = await response.json();
      if (typeof result !== 'object' || result === null || !('course' in result)
        || !('membershipVersion' in result) || !isNonNegativeInteger(result.membershipVersion)
        || !('noteCount' in result) || !isNonNegativeInteger(result.noteCount)
        || !('cardCount' in result) || !isNonNegativeInteger(result.cardCount)) {
        throw new Error('Invalid course deletion scope');
      }
      const course = await readCourse(result.course);
      if (course.id !== id || course.name === null) throw new Error('Unreadable course in deletion scope');
      return {
        course: { ...course, name: course.name },
        membershipVersion: result.membershipVersion,
        noteCount: result.noteCount,
        cardCount: result.cardCount,
      };
    },

    async remove({ course: { id, version }, membershipVersion }) {
      if (!isUuidV4(id)) throw new Error('Invalid course ID');
      const response = await requestWorkspace(request, `/api/courses/${id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseVersion: version, membershipVersion }),
      });
      if (response.status === 409) throw new CourseChangedError();
      if (response.status !== 204) throw new Error('Could not delete course');
    },
  };
}
