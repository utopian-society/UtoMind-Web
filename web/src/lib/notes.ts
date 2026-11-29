import { decryptJson, encryptJson, type ContentKeys } from './content-crypto';
import { isUuidV4, noteDisplayName, readCornellNote, type CornellNote } from './cornell';
import { verifyCornellConfirmation } from './cornell-review';
import { readCourseMembership, type CourseMembership, type CourseReference } from './courses';
import { buildNoteIndex, canSearchNotes, prepareNoteSearch } from './note-search';
import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

export type NoteVersion = Readonly<{ id: string; version: number; courseId: string }>;
export type NoteListEntry = NoteVersion & Readonly<{ displayName: string | null }>;
export type SavedNote = NoteVersion & CourseMembership & Readonly<{ document: CornellNote }>;

export type NotebookSnapshot = Readonly<{
  notebookGeneration: number;
  /** Decrypt from this snapshot only. Returns null for an absent note; throws on an unreadable note. */
  load(id: string): Promise<SavedNote | null>;
}>;

export interface NoteRepository {
  list(courseId: string): Promise<NoteListEntry[]>;
  search(query: string, courseId?: string): Promise<NoteListEntry[]>;
  snapshot(): Promise<NotebookSnapshot>;
  load(id: string): Promise<SavedNote>;
  save(id: string, document: CornellNote, course: CourseReference, baseVersion: number): Promise<NoteVersion>;
  remove(note: Pick<SavedNote, 'id' | 'version' | 'courseVersion'>): Promise<void>;
}

export class NotesRequestError extends Error {
  constructor(readonly status: number) {
    super(`Note request failed (${status})`);
  }
}

function readVersion(value: unknown): NoteVersion {
  if (typeof value !== 'object' || value === null
    || !('id' in value) || !isUuidV4(value.id)
    || !('courseId' in value) || !isUuidV4(value.courseId)
    || !('version' in value) || typeof value.version !== 'number'
    || !Number.isSafeInteger(value.version) || value.version < 1) {
    throw new Error('Invalid note metadata');
  }
  return { id: value.id, version: value.version, courseId: value.courseId };
}

function notePath(id: string): string {
  if (!isUuidV4(id)) throw new Error('Invalid note ID');
  return `/api/notes/${id}`;
}

type StoredNote = NoteVersion & CourseMembership & Readonly<{ envelope: unknown }>;

function readStored(value: unknown): StoredNote {
  if (typeof value !== 'object' || value === null || !('envelope' in value)) {
    throw new Error('Invalid note response');
  }
  return { ...readVersion(value), ...readCourseMembership(value), envelope: value.envelope };
}

export function createNoteRepository(
  { dataKey, searchKey }: ContentKeys,
  request: WorkspaceRequest = (path, init) => fetch(path, init),
): NoteRepository {
  async function readResponse(path: string, init?: RequestInit): Promise<Response> {
    const response = await requestWorkspace(request, path, init);
    if (!response.ok) throw new NotesRequestError(response.status);
    return response;
  }

  async function readJson(path: string, init?: RequestInit): Promise<unknown> {
    return (await readResponse(path, init)).json();
  }

  async function readDocument(id: string, envelope: unknown): Promise<CornellNote> {
    return readCornellNote(await decryptJson(dataKey, `cornell-note:${id}`, envelope));
  }

  async function readSaved({ envelope, ...metadata }: StoredNote): Promise<SavedNote> {
    return { ...metadata, document: await verifyCornellConfirmation(await readDocument(metadata.id, envelope)) };
  }

  async function load(id: string): Promise<SavedNote> {
    const stored = readStored(await readJson(notePath(id)));
    if (stored.id !== id) throw new Error('Note response does not match');
    return readSaved(stored);
  }

  async function readNotebook(courseId?: string) {
    if (courseId !== undefined && !isUuidV4(courseId)) throw new Error('Invalid course ID');
    const scope = courseId === undefined ? '' : `?courseId=${courseId}`;
    const result = await readJson(`/api/notes/snapshot${scope}`);
    if (typeof result !== 'object' || result === null
      || !('notebookGeneration' in result) || typeof result.notebookGeneration !== 'number'
      || !Number.isSafeInteger(result.notebookGeneration) || result.notebookGeneration < 0
      || !('notes' in result) || !Array.isArray(result.notes)) {
      throw new Error('Invalid notebook snapshot');
    }

    const stored = new Map<string, StoredNote>();
    for (const entry of result.notes) {
      const note = readStored(entry);
      if (stored.has(note.id) || (courseId !== undefined && note.courseId !== courseId)) {
        throw new Error('Invalid note in notebook snapshot');
      }
      stored.set(note.id, note);
    }
    return { notebookGeneration: result.notebookGeneration, stored };
  }

  return {
    async list(courseId) {
      const { stored } = await readNotebook(courseId);
      const entries: NoteListEntry[] = [];
      for (const { id, version, courseId, envelope } of stored.values()) {
        const document = await readDocument(id, envelope).catch(() => null);
        entries.push({ id, version, courseId, displayName: document ? noteDisplayName(document) : null });
      }
      return entries;
    },

    async snapshot() {
      const { notebookGeneration, stored } = await readNotebook();
      return {
        notebookGeneration,
        async load(id) {
          const note = stored.get(id);
          return note ? readSaved(note) : null;
        },
      };
    },

    async search(query, courseId) {
      if (!canSearchNotes(query)) return [];
      const search = await prepareNoteSearch(searchKey, query);
      const result = await readJson('/api/notes/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positions: search.positions, courseId }),
      });
      if (typeof result !== 'object' || result === null || !('notes' in result) || !Array.isArray(result.notes)) {
        throw new Error('Invalid note search response');
      }

      const matches: NoteListEntry[] = [];
      for (const candidate of result.notes) {
        const { id, version, courseId: ownerCourse, envelope } = readStored(candidate);
        if (courseId !== undefined && ownerCourse !== courseId) throw new Error('Search result outside course');
        // An unreadable candidate cannot be confirmed, and need not hide readable notes.
        const document = await readDocument(id, envelope).catch(() => null);
        if (document && search.matches(document)) matches.push({ id, version, courseId: ownerCourse, displayName: noteDisplayName(document) });
      }
      return matches;
    },

    load,

    async save(id, document, { courseId, courseVersion }, baseVersion) {
      const path = notePath(id);
      const validated = await verifyCornellConfirmation(readCornellNote(document));
      const [envelope, searchIndex] = await Promise.all([
        encryptJson(dataKey, `cornell-note:${id}`, validated),
        buildNoteIndex(searchKey, validated),
      ]);
      const version = readVersion(await readJson(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...envelope, searchIndex, courseId, courseVersion, baseVersion }),
      }));
      if (version.id !== id || version.courseId !== courseId || version.version !== baseVersion + 1) {
        throw new Error('Note response does not match');
      }
      return version;
    },

    async remove({ id, version, courseVersion }) {
      await readResponse(notePath(id), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseVersion: version, courseVersion }),
      });
    },
  };
}
