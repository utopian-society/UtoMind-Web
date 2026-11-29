import { decryptJson, encryptJson } from './content-crypto';
import { isUuidV4, readCornellNote, type CornellNote } from './cornell';
import { verifyCornellConfirmation } from './cornell-review';

export type NoteVersion = Readonly<{ id: string; version: number }>;
export type SavedNote = NoteVersion & Readonly<{ document: CornellNote }>;

export interface NoteRepository {
  list(): Promise<NoteVersion[]>;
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

export function createNoteRepository(
  dataKey: CryptoKey,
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

  return {
    async list() {
      const result = await readJson('/api/notes');
      if (typeof result !== 'object' || result === null || !('notes' in result) || !Array.isArray(result.notes)) {
        throw new Error('Invalid note list');
      }
      return result.notes.map(readVersion);
    },

    async load(id) {
      const result = await readJson(notePath(id));
      if (typeof result !== 'object' || result === null || !('envelope' in result)) {
        throw new Error('Invalid note response');
      }
      const version = readVersion(result);
      if (version.id !== id) throw new Error('Note response does not match');
      const decoded = await decryptJson(dataKey, `cornell-note:${id}`, result.envelope);
      const document = await verifyCornellConfirmation(readCornellNote(decoded));
      return { ...version, document };
    },

    async save(id, document) {
      const path = notePath(id);
      const validated = await verifyCornellConfirmation(readCornellNote(document));
      const envelope = await encryptJson(dataKey, `cornell-note:${id}`, validated);
      const version = readVersion(await readJson(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envelope),
      }));
      if (version.id !== id) throw new Error('Note response does not match');
      return version;
    },
  };
}
