export type EncryptedEnvelope = Readonly<{
  format: 1;
  nonce: string;
  ciphertext: string;
}>;

export type ContentKeys = Readonly<{ dataKey: CryptoKey; searchKey: CryptoKey }>;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export async function sha256Json(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export async function importContentKeys(bytes: BufferSource): Promise<ContentKeys> {
  const [dataKey, searchMaterial] = await Promise.all([
    crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']),
    crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']),
  ]);
  const searchKey = await crypto.subtle.deriveKey({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new Uint8Array(0),
    info: encoder.encode('UtoMind Cornell note Bloom v1'),
  }, searchMaterial, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  return { dataKey, searchKey };
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encrypted envelope');
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
}

function parameters(nonce: Uint8Array<ArrayBuffer>, scope: string): AesGcmParams {
  return {
    name: 'AES-GCM',
    iv: nonce,
    additionalData: encoder.encode(`UtoMind JSON v1\0${scope}`),
    tagLength: 128,
  };
}

export async function encryptJson(key: CryptoKey, scope: string, value: unknown): Promise<EncryptedEnvelope> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt(parameters(nonce, scope), key, plaintext);
  return { format: 1, nonce: toBase64Url(nonce), ciphertext: toBase64Url(new Uint8Array(ciphertext)) };
}

export function readEncryptedEnvelope(envelope: unknown): EncryptedEnvelope {
  if (typeof envelope !== 'object' || envelope === null
    || !('format' in envelope) || envelope.format !== 1
    || !('nonce' in envelope) || typeof envelope.nonce !== 'string' || envelope.nonce.length !== 16
    || !('ciphertext' in envelope) || typeof envelope.ciphertext !== 'string') {
    throw new Error('Invalid encrypted envelope');
  }
  return { format: envelope.format, nonce: envelope.nonce, ciphertext: envelope.ciphertext };
}

export async function decryptJson(key: CryptoKey, scope: string, envelope: unknown): Promise<unknown> {
  const encrypted = readEncryptedEnvelope(envelope);
  const nonce = fromBase64Url(encrypted.nonce);
  const ciphertext = fromBase64Url(encrypted.ciphertext);
  const plaintext = await crypto.subtle.decrypt(parameters(nonce, scope), key, ciphertext);
  return JSON.parse(decoder.decode(plaintext));
}
