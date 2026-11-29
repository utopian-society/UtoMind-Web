import { decryptJson, encryptJson, readEncryptedEnvelope } from './content-crypto';
import { isUuidV4, readCornellNote, type CornellNote } from './cornell';
import { verifyCornellConfirmation } from './cornell-review';
import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

export type NoteVersion = Readonly<{ id: string; version: number }>;
export type SavedNote = NoteVersion & Readonly<{ document: CornellNote }>;
type LoadedNote = SavedNote & Readonly<{ notebookGeneration: number; envelopeNonce: string }>;

export interface NoteRepository {
  list(): Promise<NoteVersion[]>;
  load(id: string): Promise<LoadedNote>;
  save(id: string, document: CornellNote): Promise<NoteVersion>;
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

export function createNoteRepository(
  dataKey: CryptoKey,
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

  return {
    async list() {
      const result = await readJson('/api/notes');
      if (typeof result !== 'object' || result === null || !('notes' in result) || !Array.isArray(result.notes)) {
        throw new Error('Invalid note list');
      }
      return result.notes.map(readVersion);
    },

    async load(id) {
      const response = await readResponse(notePath(id));
      const generationHeader = response.headers.get('X-UtoMind-Notebook-Generation');
      const notebookGeneration = Number(generationHeader);
      if (!generationHeader || !/^\d+$/.test(generationHeader) || !Number.isSafeInteger(notebookGeneration)) {
        throw new Error('Invalid notebook generation');
      }
      const result: unknown = await response.json();
      if (typeof result !== 'object' || result === null || !('envelope' in result)) {
        throw new Error('Invalid note response');
      }
      const version = readVersion(result);
      if (version.id !== id) throw new Error('Note response does not match');
      const envelope = readEncryptedEnvelope(result.envelope);
      const decoded = await decryptJson(dataKey, `cornell-note:${id}`, envelope);
      const document = await verifyCornellConfirmation(readCornellNote(decoded));
      return { ...version, document, notebookGeneration, envelopeNonce: envelope.nonce };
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
