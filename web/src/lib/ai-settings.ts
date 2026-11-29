import { decryptJson, encryptJson } from './content-crypto';
import { normalizeAiConnection, type AiSettings } from './openai-client';
import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

export type SavedAiSettings = Readonly<{ settings: AiSettings; version: number }>;

export interface AiSettingsRepository {
  load(): Promise<SavedAiSettings | null>;
  save(settings: AiSettings, baseVersion: number): Promise<SavedAiSettings>;
}

export class AiSettingsChangedError extends Error {}

const settingsPath = '/api/ai-settings';
const settingsScope = 'ai-settings';

function readVersion(value: unknown): number {
  if (typeof value !== 'object' || value === null || !('version' in value)
    || typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 1) {
    throw new Error('Invalid AI settings version');
  }
  return value.version;
}

function readSettings(value: unknown): AiSettings {
  if (typeof value !== 'object' || value === null
    || !('baseUrl' in value) || typeof value.baseUrl !== 'string' || !value.baseUrl.trim()
    || !('apiKey' in value) || typeof value.apiKey !== 'string' || !value.apiKey.trim()
    || !('model' in value) || typeof value.model !== 'string' || !value.model.trim()) {
    throw new Error('Invalid AI settings');
  }
  return { baseUrl: value.baseUrl, apiKey: value.apiKey, model: value.model };
}

export function createAiSettingsRepository(
  dataKey: CryptoKey,
  request: WorkspaceRequest = (path, init) => fetch(path, init),
): AiSettingsRepository {
  return {
    async load() {
      const response = await requestWorkspace(request, settingsPath);
      if (!response.ok) throw new Error('Could not read AI settings');
      const stored: unknown = await response.json();
      if (stored === null) return null;
      const version = readVersion(stored);
      if (typeof stored !== 'object' || !('envelope' in stored)) throw new Error('Invalid saved AI settings');
      const settings = readSettings(await decryptJson(dataKey, settingsScope, stored.envelope));
      return { settings, version };
    },

    async save(value, baseVersion) {
      const settings = readSettings({ ...normalizeAiConnection(value), model: value.model });
      const envelope = await encryptJson(dataKey, settingsScope, settings);
      const response = await requestWorkspace(request, settingsPath, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseVersion, envelope }),
      });
      if (response.status === 409) throw new AiSettingsChangedError();
      if (!response.ok) throw new Error('Could not save AI settings');
      const version = readVersion(await response.json());
      if (version !== baseVersion + 1) throw new Error('Unexpected AI settings version');
      return { settings, version };
    },
  };
}
