import initKdf, { derive_owner_root } from '../generated/owner-kdf/owner_kdf.js';
import {
  type ContentKeys, type EncryptedEnvelope, fromBase64Url, importContentKeys, toBase64Url,
} from './content-crypto';

export type OwnerKdfParameters = Readonly<{ format: 1; salt: string }>;

const encoder = new TextEncoder();
const envelopeContext = encoder.encode('UtoMind owner data key envelope v1');

export class DataKeyUnlockError extends Error {}

export function createOwnerKdfParameters(): OwnerKdfParameters {
  return { format: 1, salt: toBase64Url(crypto.getRandomValues(new Uint8Array(16))) };
}

async function importRoot(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  await initKdf();
  const bytes = encoder.encode(passphrase);
  try {
    const output = derive_owner_root(bytes, salt);
    const root = new Uint8Array(output);
    output.fill(0);
    try {
      return await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits', 'deriveKey']);
    } finally {
      root.fill(0);
    }
  } finally {
    bytes.fill(0);
  }
}

export async function deriveOwnerKeys(passphrase: string, parameters: OwnerKdfParameters) {
  const salt = fromBase64Url(parameters.salt);
  const root = await importRoot(passphrase, salt);
  const hkdf = { name: 'HKDF', hash: 'SHA-256', salt };
  const wrappingKey = await crypto.subtle.deriveKey(
    { ...hkdf, info: encoder.encode('UtoMind owner wrapping key v1') },
    root, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
  const login = new Uint8Array(await crypto.subtle.deriveBits(
    { ...hkdf, info: encoder.encode('UtoMind owner login hash v1') }, root, 256,
  ));
  try {
    return { loginHash: toBase64Url(login), wrappingKey };
  } finally {
    login.fill(0);
  }
}

export async function createDataKeyEnvelope(wrappingKey: CryptoKey): Promise<EncryptedEnvelope> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const dataKey = crypto.getRandomValues(new Uint8Array(32));
  try {
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: envelopeContext }, wrappingKey, dataKey,
    );
    return { format: 1, nonce: toBase64Url(nonce), ciphertext: toBase64Url(new Uint8Array(ciphertext)) };
  } finally {
    dataKey.fill(0);
  }
}

export async function unlockDataKey(
  wrappingKey: CryptoKey,
  envelope: EncryptedEnvelope,
  onDataKey?: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>,
): Promise<ContentKeys> {
  const nonce = fromBase64Url(envelope.nonce);
  const ciphertext = fromBase64Url(envelope.ciphertext);
  if (nonce.length !== 12 || ciphertext.length !== 48) throw new DataKeyUnlockError();
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: envelopeContext }, wrappingKey, ciphertext,
  ).catch(() => { throw new DataKeyUnlockError(); });
  const bytes = new Uint8Array(raw);
  try {
    const keys = await importContentKeys(bytes);
    // A device can wrap the key during this callback; the bytes are cleared when it returns.
    await onDataKey?.(bytes);
    return keys;
  } finally {
    bytes.fill(0);
  }
}
