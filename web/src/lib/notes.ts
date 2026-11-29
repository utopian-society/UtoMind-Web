import { decryptJson, encryptJson, type ContentKeys } from './content-crypto';
import { isUuidV4, readCornellNote, type CornellNote } from './cornell';
import { verifyCornellConfirmation } from './cornell-review';
import { buildNoteIndex, canSearchNotes, prepareNoteSearch } from './note-search';

export type NoteVersion = Readonly<{ id: string; version: number }>;
export type SavedNote = NoteVersion & Readonly<{ document: CornellNote }>;

export interface NoteRepository {
  list(): Promise<NoteVersion[]>;
  search(query: string): Promise<NoteVersion[]>;
  load(id: string): Promise<SavedNote>;
  save(id: string, document: CornellNote): Promise<NoteVersion>;
}

type RequestNotes = (path: string, init: RequestInit) => Promise<Response>;

export class NotesRequestError extends Error {
  constructor(readonly status: number) {
    super(`Note request failed (${status})`);
  }
}

function readVersion(value: unknown): NoteVersion {
  if (typeof value !== 'object' || value === null
    || !('id' in value) || !isUuidV4(value.id)
    || !('version' in value) || typeof value.version !== 'number'
    || !Number.isSafeInteger(value.version) || value.version < 1) {
    throw new Error('Invalid note metadata');
  }
  return { id: value.id, version: value.version };
}

function notePath(id: string): string {
  if (!isUuidV4(id)) throw new Error('Invalid note ID');
  return `/api/notes/${id}`;
}

function readStored(value: unknown): NoteVersion & { envelope: unknown } {
  if (typeof value !== 'object' || value === null || !('envelope' in value)) {
    throw new Error('Invalid note response');
  }
  return { ...readVersion(value), envelope: value.envelope };
}

export function createNoteRepository(
  { dataKey, searchKey }: ContentKeys,
  request: RequestNotes = (path, init) => fetch(path, init),
): NoteRepository {
  async function readJson(path: string, init?: RequestInit): Promise<unknown> {
    const response = await request(path, {
      ...init,
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
    });
    if (!response.ok) throw new NotesRequestError(response.status);
    return response.json();
  }

  async function readDocument(id: string, envelope: unknown): Promise<CornellNote> {
    return readCornellNote(await decryptJson(dataKey, `cornell-note:${id}`, envelope));
  }

  return {
    async list() {
      const result = await readJson('/api/notes');
      if (typeof result !== 'object' || result === null || !('notes' in result) || !Array.isArray(result.notes)) {
        throw new Error('Invalid note list');
      }
      return result.notes.map(readVersion);
    },

    async search(query) {
      if (!canSearchNotes(query)) return [];
      const search = await prepareNoteSearch(searchKey, query);
      const result = await readJson('/api/notes/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positions: search.positions }),
      });
      if (typeof result !== 'object' || result === null || !('notes' in result) || !Array.isArray(result.notes)) {
        throw new Error('Invalid note search response');
      }

      const matches: NoteVersion[] = [];
      for (const candidate of result.notes) {
        const { id, version, envelope } = readStored(candidate);
        // An unreadable candidate cannot be confirmed, and need not hide readable notes.
        const document = await readDocument(id, envelope).catch(() => null);
        if (document && search.matches(document)) matches.push({ id, version });
      }
      return matches;
    },

    async load(id) {
      const stored = readStored(await readJson(notePath(id)));
      if (stored.id !== id) throw new Error('Note response does not match');
      const document = await verifyCornellConfirmation(await readDocument(id, stored.envelope));
      return { id, version: stored.version, document };
    },

    async save(id, document) {
      const path = notePath(id);
      const validated = await verifyCornellConfirmation(readCornellNote(document));
      const [envelope, searchIndex] = await Promise.all([
        encryptJson(dataKey, `cornell-note:${id}`, validated),
        buildNoteIndex(searchKey, validated),
      ]);
      const version = readVersion(await readJson(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...envelope, searchIndex }),
      }));
      if (version.id !== id) throw new Error('Note response does not match');
      return version;
    },
  };
}
