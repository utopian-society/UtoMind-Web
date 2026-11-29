import { decryptJson, encryptJson, isSha256Hex, sha256Json } from './content-crypto';
import {
  AiServiceError, listAiModels, normalizeAiBaseUrl, normalizeAiConnection, relayUnavailable, requestAiCompletion,
  type AiConnection, type AiRelayGrant, type AiSettings,
} from './openai-client';
import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

export type AiConsent = Readonly<{ baseUrl: string; destination: string; salt: string }>;
type ConsentMetadata = Readonly<{ scope: number; destination: string }>;
export type AiDraftGrant = Readonly<{ baseVersion: number; consent: ConsentMetadata }>;
export type SavedAiSettings = Readonly<{
  settings: AiSettings;
  version: number;
  consent: AiConsent | null;
  hasStoredConsent: boolean;
}>;
export type ConsentedAiSettings = Readonly<{ settings: AiSettings; version: number; consent: AiConsent }>;

export interface AiSettingsRepository {
  load(): Promise<{ relayEnabled: boolean; saved: SavedAiSettings | null; draft: AiDraftGrant | null }>;
  approveDraft(baseUrl: string, baseVersion: number): Promise<{ consent: AiConsent; grant: AiDraftGrant }>;
  save(settings: AiSettings, baseVersion: number, consent: AiConsent | null): Promise<SavedAiSettings>;
  withdraw(baseVersion: number): Promise<number>;
  withdrawDraft(grant: AiDraftGrant): Promise<void>;
  listModels(connection: AiConnection, grant: AiRelayGrant, signal: AbortSignal): Promise<string[]>;
  complete(saved: ConsentedAiSettings, prompt: string, signal: AbortSignal): Promise<string>;
}

export class AiSettingsChangedError extends Error {}

const settingsPath = '/api/ai-settings';
const consentPath = '/api/ai-settings/consent';
const settingsScope = 'ai-settings';
// Increment with DISCLOSURE_SCOPE in the Worker when the disclosed data or its use changes.
const disclosureScope = 1;

function readVersion(value: unknown): number {
  if (typeof value !== 'object' || value === null || !('version' in value)
    || typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 1) {
    throw new Error('Invalid AI settings version');
  }
  return value.version;
}

function readSettings(value: unknown): { settings: AiSettings; salt: string | null } {
  if (typeof value !== 'object' || value === null
    || !('baseUrl' in value) || typeof value.baseUrl !== 'string' || !value.baseUrl.trim()
    || !('apiKey' in value) || typeof value.apiKey !== 'string' || !value.apiKey.trim()
    || !('model' in value) || typeof value.model !== 'string' || !value.model.trim()) {
    throw new Error('Invalid AI settings');
  }
  const salt = 'relaySalt' in value && isSha256Hex(value.relaySalt) ? value.relaySalt : null;
  return { settings: { baseUrl: value.baseUrl, apiKey: value.apiKey, model: value.model }, salt };
}

async function readConsent(metadata: unknown, baseUrl: string, salt: string | null): Promise<AiConsent | null> {
  if (!salt || typeof metadata !== 'object' || metadata === null
    || !('scope' in metadata) || metadata.scope !== disclosureScope
    || !('destination' in metadata) || !isSha256Hex(metadata.destination)) return null;
  const destination = await sha256Json([salt, baseUrl]);
  return metadata.destination === destination ? { baseUrl, salt, destination } : null;
}

function consentMetadata(consent: AiConsent): ConsentMetadata {
  return { scope: disclosureScope, destination: consent.destination };
}

function readDraftGrant(header: string | null, baseVersion: number): AiDraftGrant | null {
  if (header === null) return null;
  const [scopeText, destination, extra] = header.split(':');
  const scope = Number(scopeText);
  if (extra !== undefined || !Number.isInteger(scope) || scope < 1 || scope > 65535 || !isSha256Hex(destination)) {
    throw new Error('Invalid AI draft grant');
  }
  return { baseVersion, consent: { scope, destination } };
}

export function createAiSettingsRepository(
  dataKey: CryptoKey,
  request: WorkspaceRequest = (path, init) => fetch(path, init),
): AiSettingsRepository {
  function edit(path: string, method: 'POST' | 'PUT' | 'DELETE', body: object) {
    return requestWorkspace(request, path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  async function readWriteVersion(response: Response, baseVersion: number) {
    if (response.status === 409) throw new AiSettingsChangedError();
    if (!response.ok) throw new Error('Could not update AI settings');
    const version = readVersion(await response.json());
    if (version !== baseVersion + 1) throw new Error('Unexpected AI settings version');
    return version;
  }

  return {
    async load() {
      const response = await requestWorkspace(request, settingsPath);
      if (!response.ok) throw new Error('Could not read AI settings');
      const relayEnabled = response.headers.get('X-UtoMind-AI-Relay') === 'enabled';
      const draftHeader = response.headers.get('X-UtoMind-AI-Draft');
      const stored: unknown = await response.json();
      if (stored === null) return { relayEnabled, saved: null, draft: readDraftGrant(draftHeader, 0) };
      const version = readVersion(stored);
      if (typeof stored !== 'object' || !('envelope' in stored)) throw new Error('Invalid saved AI settings');
      const { settings, salt } = readSettings(await decryptJson(dataKey, settingsScope, stored.envelope));
      const metadata = 'consent' in stored ? stored.consent : null;
      const consent = await readConsent(metadata, settings.baseUrl, salt);
      return {
        relayEnabled,
        saved: { settings, version, consent, hasStoredConsent: metadata != null },
        draft: readDraftGrant(draftHeader, version),
      };
    },

    async approveDraft(value, baseVersion) {
      const baseUrl = normalizeAiBaseUrl(value);
      const salt = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const consent = { baseUrl, salt, destination: await sha256Json([salt, baseUrl]) };
      const grant = { baseVersion, consent: consentMetadata(consent) };
      const response = await edit(consentPath, 'POST', grant);
      if (response.status === 409) throw new AiSettingsChangedError();
      if (response.status === 503) throw new AiServiceError(relayUnavailable);
      if (response.status !== 204) throw new Error('Could not approve AI relay');
      return { consent, grant };
    },

    async save(value, baseVersion, consent) {
      const { settings } = readSettings({ ...normalizeAiConnection(value), model: value.model });
      if (consent && consent.baseUrl !== settings.baseUrl) throw new AiSettingsChangedError();
      const envelope = await encryptJson(dataKey, settingsScope, { ...settings, relaySalt: consent?.salt });
      const response = await edit(settingsPath, 'PUT', { baseVersion, envelope, consent: consent && consentMetadata(consent) });
      const version = await readWriteVersion(response, baseVersion);
      return { settings, version, consent, hasStoredConsent: consent !== null };
    },

    async withdraw(baseVersion) {
      return readWriteVersion(await edit(consentPath, 'DELETE', { baseVersion }), baseVersion);
    },

    async withdrawDraft({ baseVersion, consent }) {
      const response = await edit(consentPath, 'DELETE', { baseVersion, draft: consent });
      if (response.status === 409) throw new AiSettingsChangedError();
      if (response.status !== 204) throw new Error('Could not withdraw AI draft consent');
    },

    listModels(connection, grant, signal) {
      return listAiModels(request, connection, grant, signal);
    },

    complete({ settings, version, consent }, prompt, signal) {
      return requestAiCompletion(request, settings, { ...consent, version, kind: 'saved' }, prompt, signal);
    },
  };
}
