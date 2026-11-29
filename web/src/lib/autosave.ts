import type { CornellNote } from './cornell';
import type { NoteVersion } from './notes';

export type SaveStatus = Readonly<{
  phase: 'idle' | 'pending' | 'saving' | 'error';
  version: number | null;
}>;

const QUIET_MS = 600;

export function createNoteAutosave(
  initialVersion: number | null,
  save: (document: CornellNote) => Promise<NoteVersion>,
  onstatus: (status: SaveStatus) => void,
) {
  let version = initialVersion;
  let queued: CornellNote | undefined;
  let readyAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<boolean> | undefined;
  let paused = false;
  let disposed = false;

  function publish(phase: SaveStatus['phase']) {
    if (!disposed) onstatus({ phase, version });
  }

  function schedule() {
    clearTimeout(timer);
    if (queued && !inFlight && !paused && !disposed) {
      timer = setTimeout(() => { void commit(); }, Math.max(0, readyAt - Date.now()));
    }
  }

  function commit(): Promise<boolean> {
    clearTimeout(timer);
    if (inFlight) return inFlight;
    if (disposed || !queued) return Promise.resolve(true);

    const snapshot = queued;
    queued = undefined;
    publish('saving');

    // Keep one write in flight. Edits during that write replace only the queued snapshot.
    inFlight = Promise.resolve().then(() => save(snapshot)).then(
      (saved) => {
        inFlight = undefined;
        version = saved.version;
        publish(queued ? 'pending' : 'idle');
        schedule();
        return true;
      },
      () => {
        inFlight = undefined;
        queued ??= snapshot;
        publish('error');
        return false;
      },
    );
    return inFlight;
  }

  return {
    edit(document: CornellNote) {
      queued = document;
      readyAt = Date.now() + QUIET_MS;
      publish(inFlight ? 'saving' : 'pending');
      schedule();
    },

    async flush() {
      while (!disposed && (inFlight || queued)) {
        if (!await commit()) return false;
      }
      return !disposed;
    },

    pause() {
      paused = true;
      clearTimeout(timer);
    },

    resume() {
      paused = false;
      schedule();
    },

    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
