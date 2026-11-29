import type { CornellNote } from './cornell';
import { getNoteSearchFields } from './cornell-review';

// The wire format packs four bits into each lowercase hex digit, lowest bit first.
const BLOOM_BITS = 16_384;
const MAX_QUERY_BIGRAMS = 32;
const HASH_BATCH_SIZE = 128;
const encoder = new TextEncoder();

export function canSearchNotes(query: string): boolean {
  return /^.{2}/su.test(query);
}

function* bigrams(text: string) {
  let previous = '';
  for (const character of text) {
    if (previous) yield previous + character;
    previous = character;
  }
}

async function bloomPositions(key: CryptoKey, bigram: string): Promise<number[]> {
  const signature = new DataView(await crypto.subtle.sign('HMAC', key, encoder.encode(bigram)));
  return [0, 2, 4, 6].map((offset) => signature.getUint16(offset) % BLOOM_BITS);
}

export async function buildNoteIndex(key: CryptoKey, document: CornellNote): Promise<string> {
  const grams = new Set<string>();
  for (const field of getNoteSearchFields(document)) {
    for (const gram of bigrams(field.toLowerCase())) grams.add(gram);
  }

  const digits = new Uint8Array(BLOOM_BITS / 4);
  const distinct = [...grams];
  for (let start = 0; start < distinct.length; start += HASH_BATCH_SIZE) {
    const batch = distinct.slice(start, start + HASH_BATCH_SIZE);
    const positions = await Promise.all(batch.map((gram) => bloomPositions(key, gram)));
    for (const position of positions.flat()) {
      digits[Math.floor(position / 4)] |= 1 << (position % 4);
    }
  }
  return Array.from(digits, (digit) => digit.toString(16)).join('');
}

export async function prepareNoteSearch(key: CryptoKey, query: string) {
  const phrase = query.toLowerCase();
  const grams = new Set<string>();
  for (const gram of bigrams(phrase)) {
    grams.add(gram);
    // A bounded subset keeps the Worker query small. Only the full literal can be a match.
    if (grams.size === MAX_QUERY_BIGRAMS) break;
  }
  const hashes = await Promise.all([...grams].map((gram) => bloomPositions(key, gram)));
  const positions = [...new Set(hashes.flat())].sort((left, right) => left - right);
  return {
    positions,
    matches(document: CornellNote): boolean {
      return getNoteSearchFields(document).some((field) => field.toLowerCase().includes(phrase));
    },
  };
}
