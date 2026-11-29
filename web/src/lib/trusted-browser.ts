import { type ContentKeys, importContentKeys } from './content-crypto';
import type { SignedInOwner } from './owner-session';

const databaseName = 'utomind-trusted-browser';
const trustGeneration = `${databaseName}:generation`;
const storeName = 'unlock';
const recordName = 'owner';
const encoder = new TextEncoder();

type TrustedEnvelope = Readonly<{
  scope: string;
  key: CryptoKey;
  nonce: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}>;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(storeName); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });
}

async function withStore<T>(mode: IDBTransactionMode, access: (store: IDBObjectStore) => IDBRequest<T> | undefined) {
  const database = await openDatabase();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      transaction.onabort = () => reject(transaction.error);
      const request = access(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request?.result);
    });
  } finally {
    database.close();
  }
}

function scopeFor(owner: SignedInOwner, generation: string) {
  return `UtoMind trusted browser v1\0${owner.sessionId}\0${owner.expiresAt}\0${generation}`;
}

function parameters(scope: string, nonce: Uint8Array<ArrayBuffer>): AesGcmParams {
  return { name: 'AES-GCM', iv: nonce, additionalData: encoder.encode(scope) };
}

export async function forgetTrustedBrowser(): Promise<void> {
  // Remove the local permission first so a failed deletion or an in-flight write cannot restore trust.
  try {
    localStorage.removeItem(trustGeneration);
  } finally {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Trusted browser storage is in use'));
    });
  }
}

export async function trustBrowser(owner: SignedInOwner, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const generation = localStorage.getItem(trustGeneration) ?? crypto.randomUUID();
  localStorage.setItem(trustGeneration, generation);
  const scope = scopeFor(owner, generation);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const ciphertext = await crypto.subtle.encrypt(parameters(scope, nonce), key, bytes);
  // The unlock caller has already imported its working keys. Do not retain raw bytes for the storage write.
  bytes.fill(0);
  const envelope: TrustedEnvelope = { scope, key, nonce, ciphertext };
  const saved = await withStore('readwrite', (store) => {
    if (localStorage.getItem(trustGeneration) === generation) return store.put(envelope, recordName);
  });
  return saved !== undefined && localStorage.getItem(trustGeneration) === generation;
}

/** Call only after verifying the current session with the Worker. */
export async function unlockTrustedBrowser(owner: SignedInOwner): Promise<ContentKeys | undefined> {
  let generation: string | null | undefined;
  try {
    generation = localStorage.getItem(trustGeneration);
    if (!generation) return;
    if (owner.expiresAt > Date.now()) {
      const scope = scopeFor(owner, generation);
      const envelope = await withStore<TrustedEnvelope>('readonly', (store) => store.get(recordName));
      if (envelope?.scope === scope && localStorage.getItem(trustGeneration) === generation) {
        const bytes = new Uint8Array(await crypto.subtle.decrypt(
          parameters(scope, envelope.nonce), envelope.key, envelope.ciphertext,
        ));
        try {
          const keys = await importContentKeys(bytes);
          if (localStorage.getItem(trustGeneration) === generation && owner.expiresAt > Date.now()) return keys;
        } finally {
          bytes.fill(0);
        }
      }
    }
  } catch {
    // Unavailable or unreadable local storage requires a manual unlock.
  }
  try {
    if (generation !== undefined && localStorage.getItem(trustGeneration) !== generation) return;
  } catch {
    // IndexedDB may still be available for cleanup.
  }
  await forgetTrustedBrowser().catch(() => {});
}
