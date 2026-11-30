import { createContext } from 'svelte';
import { isUuidV4 } from './cornell';

type WorkspaceChange =
  | { kind: 'note'; id: string; courseId: string; version: number | null }
  | { kind: 'course'; id: string; deleted: boolean }
  | { kind: 'cards'; reviewed?: { id: string; scheduleVersion: number } }
  | { kind: 'aiSettings'; version: number }
  | { kind: 'reconcile' };
type Listener = (change: WorkspaceChange) => void;
export type ConnectWorkspace = (receive: Listener) => () => void;
export const [getWorkspaceChanges, setWorkspaceChanges] = createContext<(listener: Listener) => () => void>();

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readChange(data: unknown): WorkspaceChange | undefined {
  if (typeof data !== 'string') return;
  const value: unknown = JSON.parse(data);
  if (!value || typeof value !== 'object' || !('kind' in value)) return;
  switch (value.kind) {
    case 'note':
      if ('id' in value && isUuidV4(value.id) && 'courseId' in value && isUuidV4(value.courseId)
        && 'version' in value && (value.version === null || isVersion(value.version))) {
        return { kind: 'note', id: value.id, courseId: value.courseId, version: value.version };
      }
      return;
    case 'course':
    case 'courseDeleted':
      if ('id' in value && isUuidV4(value.id)) return { kind: 'course', id: value.id, deleted: value.kind === 'courseDeleted' };
      return;
    case 'cards': {
      const reviewed = 'reviewed' in value ? value.reviewed : null;
      if (reviewed && typeof reviewed === 'object' && 'id' in reviewed && isUuidV4(reviewed.id)
        && 'scheduleVersion' in reviewed && isVersion(reviewed.scheduleVersion)) {
        return { kind: 'cards', reviewed: { id: reviewed.id, scheduleVersion: reviewed.scheduleVersion } };
      }
      return { kind: 'cards' };
    }
    case 'aiSettings':
      if ('version' in value && isVersion(value.version)) return { kind: 'aiSettings', version: value.version };
  }
}

export function watchWorkspace(receive: Listener, sessionEnded: () => void): () => void {
  const url = new URL('/api/workspace/sync', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1_000;
  let stopped = false;
  let reconcileQueued = false;

  function reconcile() {
    if (reconcileQueued) return;
    reconcileQueued = true;
    queueMicrotask(() => {
      reconcileQueued = false;
      if (!stopped) receive({ kind: 'reconcile' });
    });
  }

  function connect() {
    clearTimeout(retry);
    if (stopped || socket || !navigator.onLine) return;
    const opened = new WebSocket(url);
    socket = opened;
    opened.onopen = () => {
      if (stopped) return;
      delay = 1_000;
      reconcile();
    };
    opened.onmessage = (message) => {
      if (stopped) return;
      let change: WorkspaceChange | undefined;
      try { change = readChange(message.data); } catch { return; }
      if (change) receive(change);
    };
    opened.onclose = (event) => {
      if (stopped) return;
      socket = undefined;
      if (event.code === 4001) {
        sessionEnded();
        return;
      }
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    };
  }

  function returnToPage() {
    if (document.visibilityState !== 'visible') return;
    reconcile();
    connect();
  }

  window.addEventListener('focus', returnToPage);
  window.addEventListener('online', returnToPage);
  document.addEventListener('visibilitychange', returnToPage);
  connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    socket?.close();
    window.removeEventListener('focus', returnToPage);
    window.removeEventListener('online', returnToPage);
    document.removeEventListener('visibilitychange', returnToPage);
  };
}
