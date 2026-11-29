import { type EncryptedEnvelope, readEncryptedEnvelope } from './content-crypto';
import type { OwnerKdfParameters } from './owner-key';
import { requestWorkspace } from './workspace-request';

export type SignedInOwner = Readonly<{
  state: 'signedIn'; parameters: OwnerKdfParameters; sessionId: string; expiresAt: number; envelope: EncryptedEnvelope;
}>;

export type OwnerSessionStatus = SignedInOwner
  | Readonly<{ state: 'signedOut'; parameters: OwnerKdfParameters }>
  | Readonly<{ state: 'uninitialized' }>;

export class OwnerAuthError extends Error {
  constructor(readonly status: number) { super('Owner authentication failed'); }
}

const sessionPath = '/api/auth/session';

function readParameters(value: unknown): OwnerKdfParameters {
  if (typeof value !== 'object' || value === null || !('format' in value) || value.format !== 1
    || !('salt' in value) || typeof value.salt !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value.salt)) {
    throw new Error('Invalid owner KDF parameters');
  }
  return { format: 1, salt: value.salt };
}

async function readStatus(response: Response): Promise<OwnerSessionStatus> {
  if (!response.ok) throw new OwnerAuthError(response.status);
  const value: unknown = await response.json();
  if (typeof value === 'object' && value !== null && 'state' in value) {
    if (value.state === 'uninitialized') return { state: 'uninitialized' };
    if (value.state === 'signedOut' && 'parameters' in value) {
      return { state: 'signedOut', parameters: readParameters(value.parameters) };
    }
    if (value.state === 'signedIn' && 'parameters' in value && 'envelope' in value
      && 'sessionId' in value && typeof value.sessionId === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value.sessionId)
      && 'expiresAt' in value && typeof value.expiresAt === 'number' && Number.isSafeInteger(value.expiresAt)) {
      return {
        state: 'signedIn', parameters: readParameters(value.parameters),
        envelope: readEncryptedEnvelope(value.envelope), sessionId: value.sessionId, expiresAt: value.expiresAt,
      };
    }
  }
  throw new Error('Invalid owner session status');
}

async function readSignedIn(response: Response): Promise<SignedInOwner> {
  const status = await readStatus(response);
  if (status.state !== 'signedIn') throw new Error('Owner session was not issued');
  return status;
}

export async function getOwnerSession(): Promise<OwnerSessionStatus> {
  return readStatus(await requestWorkspace(fetch, sessionPath));
}

export async function initializeOwner(
  credential: string, setup: { parameters: OwnerKdfParameters; loginHash: string; envelope: EncryptedEnvelope },
): Promise<SignedInOwner> {
  return readSignedIn(await requestWorkspace(fetch, '/api/auth/bootstrap', {
    method: 'POST',
    headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(setup),
  }));
}

export async function signInOwner(loginHash: string): Promise<SignedInOwner> {
  return readSignedIn(await requestWorkspace(fetch, '/api/auth/login', {
    method: 'POST', headers: { Authorization: `Bearer ${loginHash}` },
  }));
}

export async function revokeOwnerSession(): Promise<void> {
  const response = await requestWorkspace(fetch, sessionPath, { method: 'DELETE' });
  if (!response.ok) throw new OwnerAuthError(response.status);
}
