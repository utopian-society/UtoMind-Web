export type EncryptedEnvelope = Readonly<{
  format: 1;
  nonce: string;
  ciphertext: string;
}>;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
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

export async function decryptJson(key: CryptoKey, scope: string, envelope: unknown): Promise<unknown> {
  if (typeof envelope !== 'object' || envelope === null
    || !('format' in envelope) || envelope.format !== 1
    || !('nonce' in envelope) || typeof envelope.nonce !== 'string' || envelope.nonce.length !== 16
    || !('ciphertext' in envelope) || typeof envelope.ciphertext !== 'string') {
    throw new Error('Invalid encrypted envelope');
  }

  const nonce = fromBase64Url(envelope.nonce);
  const ciphertext = fromBase64Url(envelope.ciphertext);
  const plaintext = await crypto.subtle.decrypt(parameters(nonce, scope), key, ciphertext);
  return JSON.parse(decoder.decode(plaintext));
}
