import type { CornellNote } from './cornell';
import type { NoteVersion } from './notes';

export type SaveStatus = Readonly<{
  phase: 'idle' | 'pending' | 'saving' | 'error';
  version: number | null;
}>;

const QUIET_MS = 600;

export function createNoteAutosave(
  initialVersion: number | null,
  save: (document: CornellNote, baseVersion: number) => Promise<NoteVersion>,
  onstatus: (status: SaveStatus) => void,
) {
  let version = initialVersion;
  let queued: CornellNote | undefined;
  let readyAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<boolean> | undefined;
  let paused = false;
  let conflicted = false;
  let disposed = false;

  function publish(phase: SaveStatus['phase']) {
    if (!disposed) onstatus({ phase, version });
  }

  function schedule() {
    clearTimeout(timer);
    if (queued && !inFlight && !paused && !conflicted && !disposed) {
      timer = setTimeout(() => { void commit(); }, Math.max(0, readyAt - Date.now()));
    }
  }

  function commit(): Promise<boolean> {
    clearTimeout(timer);
    if (inFlight) return inFlight;
    if (disposed || !queued) return Promise.resolve(true);
    if (conflicted) return Promise.resolve(false);

    const snapshot = queued;
    queued = undefined;
    publish('saving');

    // Keep one write in flight. Edits during that write replace only the queued snapshot.
    inFlight = Promise.resolve().then(() => save(snapshot, version ?? 0)).then(
      (saved) => {
        inFlight = undefined;
        version = saved.version;
        if (!queued) publish('idle');
        else publish(conflicted ? 'error' : 'pending');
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
    restore(document: CornellNote) {
      queued = document;
      publish('error');
    },

    edit(document: CornellNote) {
      queued = document;
      readyAt = Date.now() + QUIET_MS;
      publish(inFlight ? 'saving' : conflicted ? 'error' : 'pending');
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

    blockStaleDraft() {
      conflicted = true;
      clearTimeout(timer);
      if (queued && !inFlight) publish('error');
    },

    useSavedVersion(next: number | null) {
      clearTimeout(timer);
      queued = undefined;
      version = next;
      conflicted = false;
      publish('idle');
    },

    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
