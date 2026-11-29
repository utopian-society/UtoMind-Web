import { mount } from 'svelte';
import App from '../../web/src/App.svelte';
import { createAiSettingsRepository } from '../../web/src/lib/ai-settings';
import { createCardRepository } from '../../web/src/lib/cards';
import { importContentKeys } from '../../web/src/lib/content-crypto';
import { createCourseRepository } from '../../web/src/lib/courses';
import { createNoteRepository } from '../../web/src/lib/notes';
import type { WorkspaceRequest } from '../../web/src/lib/workspace-request';
import fixture from './fixture.json';

function fixtureKeyBytes(): Uint8Array<ArrayBuffer> {
  const stored = sessionStorage.getItem(fixture.keySlot);
  if (stored) return Uint8Array.from(atob(stored), (char) => char.charCodeAt(0));

  // This synthetic key originates in the browser and stays in this fixture tab across reloads.
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  sessionStorage.setItem(fixture.keySlot, btoa(String.fromCharCode(...bytes)));
  return bytes;
}

const target = document.getElementById('app')!;
if (location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(location.hostname)) {
  const keys = await importContentKeys(fixtureKeyBytes());
  const request: WorkspaceRequest = (path, init) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${fixture.token}`);
    return fetch(path, { ...init, headers });
  };
  const notes = createNoteRepository(keys, request);
  const cards = createCardRepository(keys.dataKey, request);
  const courses = createCourseRepository(keys.dataKey, request);
  const aiSettings = createAiSettingsRepository(keys.dataKey, request);
  mount(App, { target, props: { notes, cards, courses, aiSettings } });
} else {
  mount(App, { target });
}
