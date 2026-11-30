const SESSION_COOKIE = '__Host-utomind-session';

export function isLoopbackHttp(url) {
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
}

export function secureRequest(request, url = new URL(request.url)) {
  return url.protocol === 'https:' || isLoopbackHttp(url);
}

export function sameOrigin(request, url = new URL(request.url)) {
  return secureRequest(request, url) && request.headers.get('Origin') === url.origin;
}

export async function authenticateOwner(request, env, now) {
  const cookies = request.headers.get('Cookie');
  if (!cookies) return null;
  const prefix = `${SESSION_COOKIE}=`;
  const entry = cookies.split(';').map((value) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ''))
    .find((value) => value.startsWith(prefix));
  const token = entry?.slice(prefix.length);
  // A 32-byte token has 43 unpadded base64url characters and two zero trailing bits.
  if (token?.length !== 43 || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(token)) return null;

  const decoded = atob(token.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const encoded = btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').slice(0, 43);
  return env.DB.prepare(`SELECT id, expires_at FROM owner_sessions
    WHERE token_digest = ?1 AND revoked_at IS NULL AND expires_at > ?2`).bind(encoded, now).first();
}
