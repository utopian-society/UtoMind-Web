import { decryptJson, encryptJson, readEncryptedEnvelope, type ContentKeys } from './content-crypto';
import { isUuidV4, readCornellNote, type CornellNote } from './cornell';
import { verifyCornellConfirmation } from './cornell-review';
import { buildNoteIndex, canSearchNotes, prepareNoteSearch } from './note-search';
import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

export type NoteVersion = Readonly<{ id: string; version: number }>;
export type SavedNote = NoteVersion & Readonly<{ document: CornellNote }>;
type SnapshotNote = SavedNote & Readonly<{ envelopeNonce: string }>;
type NoteSnapshot = SnapshotNote & Readonly<{ notebookGeneration: number }>;
type SnapshotOptions = Readonly<{ withNotebookGeneration: true }>;

export type NotebookSnapshot = Readonly<{
  notebookGeneration: number;
  /** Decrypt from this snapshot only. Returns null for an absent note; throws on an unreadable note. */
  load(id: string): Promise<SnapshotNote | null>;
}>;

export interface NoteRepository {
  list(): Promise<NoteVersion[]>;
  search(query: string): Promise<NoteVersion[]>;
  snapshot(): Promise<NotebookSnapshot>;
  load(id: string): Promise<SavedNote>;
  load(id: string, options: SnapshotOptions): Promise<NoteSnapshot>;
  save(id: string, document: CornellNote): Promise<NoteVersion>;
  remove(note: NoteVersion): Promise<void>;
}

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

type StoredNote = NoteVersion & Readonly<{ envelope: unknown }>;

function readStored(value: unknown): StoredNote {
  if (typeof value !== 'object' || value === null || !('envelope' in value)) {
    throw new Error('Invalid note response');
  }
  return { ...readVersion(value), envelope: value.envelope };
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

  async function readSaved({ id, version, envelope }: StoredNote): Promise<SavedNote> {
    return { id, version, document: await verifyCornellConfirmation(await readDocument(id, envelope)) };
  }

  async function load(id: string): Promise<SavedNote>;
  async function load(id: string, options: SnapshotOptions): Promise<NoteSnapshot>;
  async function load(id: string, options?: SnapshotOptions): Promise<SavedNote | NoteSnapshot> {
    const response = await readResponse(notePath(id));
    const stored = readStored(await response.json());
    if (stored.id !== id) throw new Error('Note response does not match');
    const note = await readSaved(stored);
    if (!options) return note;

    const generationHeader = response.headers.get('X-UtoMind-Notebook-Generation');
    const notebookGeneration = Number(generationHeader);
    if (!generationHeader || !/^\d+$/.test(generationHeader) || !Number.isSafeInteger(notebookGeneration)) {
      throw new Error('Invalid notebook generation');
    }
    return { ...note, notebookGeneration, envelopeNonce: readEncryptedEnvelope(stored.envelope).nonce };
  }

  return {
    async list() {
      const result = await readJson('/api/notes');
      if (typeof result !== 'object' || result === null || !('notes' in result) || !Array.isArray(result.notes)) {
        throw new Error('Invalid note list');
      }
      return result.notes.map(readVersion);
    },

    async snapshot() {
      const result = await readJson('/api/notes/snapshot');
      if (typeof result !== 'object' || result === null
        || !('notebookGeneration' in result) || typeof result.notebookGeneration !== 'number'
        || !Number.isSafeInteger(result.notebookGeneration) || result.notebookGeneration < 0
        || !('notes' in result) || !Array.isArray(result.notes)) {
        throw new Error('Invalid notebook snapshot');
      }

      const stored = new Map<string, StoredNote>();
      for (const entry of result.notes) {
        const note = readStored(entry);
        if (stored.has(note.id)) throw new Error('Duplicate note in notebook snapshot');
        stored.set(note.id, note);
      }
      return {
        notebookGeneration: result.notebookGeneration,
        async load(id) {
          const note = stored.get(id);
          if (!note) return null;
          return { ...await readSaved(note), envelopeNonce: readEncryptedEnvelope(note.envelope).nonce };
        },
      };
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

    load,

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

    async remove({ id, version }) {
      await readResponse(notePath(id), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseVersion: version }),
      });
    },
  };
}
