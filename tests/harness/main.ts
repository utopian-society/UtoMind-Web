import { mount } from 'svelte';
import App from '../../web/src/App.svelte';
import { createNoteRepository } from '../../web/src/lib/notes';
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
  const key = await crypto.subtle.importKey('raw', fixtureKeyBytes(), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const notes = createNoteRepository(key, (path, init) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${fixture.token}`);
    return fetch(path, { ...init, headers });
  });
  mount(App, { target, props: { notes } });
} else {
  mount(App, { target });
}
