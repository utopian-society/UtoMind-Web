import { requestWorkspace, type WorkspaceRequest } from './workspace-request';

export type AiConnection = Readonly<{ baseUrl: string; apiKey: string }>;
export type AiSettings = AiConnection & Readonly<{ model: string }>;
export type AiRelayGrant = Readonly<{ version: number; kind: 'draft' | 'saved'; destination: string; salt: string }>;

const modelsEndpoint = { method: 'GET', path: '/models' } as const;
const completionEndpoint = { method: 'POST', path: '/chat/completions' } as const;
type AiEndpoint = typeof modelsEndpoint | typeof completionEndpoint;

export type AiRequestDiagnostic = AiEndpoint & Readonly<{
  outcome: 'no-response' | 'http-error' | 'invalid-json' | 'invalid-format';
  status: number | null;
  time: string;
}>;

export class AiServiceError extends Error {
  constructor(message: string, readonly diagnostic?: AiRequestDiagnostic) {
    super(message);
  }
}

const invalidUrl = '請輸入公開 HTTPS 網域的 API 基底網址。網址不可含帳密、查詢參數或片段。';
export const relayUnavailable = '目前未開放 Worker 的 AI 轉發，仍可使用手動模式。';

export function normalizeAiBaseUrl(value: string): string {
  const address = value.trim();
  const authority = /^https:\/\/([^/]+)/i.exec(address)?.[1];
  if (!authority || authority.includes('@') || /[\\?#\s\u0000-\u001f\u007f]/.test(address) || address.length > 2048) {
    throw new AiServiceError(invalidUrl);
  }
  let service: URL;
  try {
    service = new URL(address);
  } catch {
    throw new AiServiceError(invalidUrl);
  }
  const host = service.hostname.replace(/\.$/, '');
  if (host === location.hostname.replace(/\.$/, '')) {
    throw new AiServiceError('AI 服務網址不能指向本 App。');
  }
  if (!host.includes('.') || /^[\d.]+$/.test(host) || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host)
    || !host.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) {
    throw new AiServiceError(invalidUrl);
  }
  service.hostname = host;
  const baseUrl = `${service.origin}${service.pathname.replace(/\/+$/, '')}`;
  if (baseUrl.length > 2048) throw new AiServiceError(invalidUrl);
  return baseUrl;
}

export function normalizeAiConnection(connection: AiConnection): AiConnection {
  const baseUrl = normalizeAiBaseUrl(connection.baseUrl);
  const apiKey = connection.apiKey.trim();
  if (apiKey.length > 4096 || !/^[\x21-\x7e]+$/.test(apiKey)) throw new AiServiceError('請輸入有效的 API 金鑰。');
  return { baseUrl, apiKey };
}

function requestFailure(
  endpoint: AiEndpoint, outcome: AiRequestDiagnostic['outcome'], status: number | null, message: string,
): AiServiceError {
  const diagnostic: AiRequestDiagnostic = { ...endpoint, outcome, status, time: new Date().toISOString() };
  // Use only controlled request metadata. Provider errors can contain credentials or prompt content.
  console.warn(`[UtoMind AI] ${diagnostic.time} ${endpoint.method} ${endpoint.path} ${outcome} HTTP ${status ?? 'unavailable'}`);
  return new AiServiceError(message, diagnostic);
}

function httpHint(status: number): string {
  if (status >= 300 && status < 400) return 'Worker 拒絕服務要求的轉址。請填寫能直接呼叫的 API 基底網址。';
  switch (status) {
    case 401: return '服務未接受認證，請檢查 API 金鑰是否有效且屬於此服務。';
    case 403: return '服務拒絕存取，請檢查 API 金鑰的權限與服務端的存取限制。';
    case 404:
    case 405: return '請檢查 API 基底網址（有些服務需要包含 /v1），並確認服務支援這個端點與方法。';
    case 429: return '請檢查服務的速率限制或使用額度。';
    default: return status >= 500 ? '服務端發生錯誤，請檢查服務狀態或稍後再試。' : '請檢查服務設定，或改用手動模式。';
  }
}

const consentChanged = 'AI 轉發同意或設定已變更，請重新讀取設定，或改用手動模式。';
const accessHints: Partial<Record<number, string>> = {
  401: '登入已失效，請重新登入或改用手動模式。',
  403: consentChanged,
  409: consentChanged,
  503: relayUnavailable,
};

function accessFailure(endpoint: AiEndpoint, status: number): AiServiceError | null {
  const message = accessHints[status];
  return message ? requestFailure(endpoint, 'http-error', status, message) : null;
}

function invalidFormat(endpoint: AiEndpoint, status: number | null): AiServiceError {
  const message = endpoint === modelsEndpoint
    ? '模型清單格式不符：OpenAI-compatible 的 /models 應包含 data[].id。請確認服務支援這個端點。'
    : 'AI 服務的回覆格式不符：找不到 choices[0].message.content 的文字，或回覆過大。可檢查模型支援或改用手動模式。';
  return requestFailure(endpoint, 'invalid-format', status, message);
}

function upstreamFailure(endpoint: AiEndpoint, value: unknown, status: number): AiServiceError {
  if (isObject(value)) {
    const upstream = typeof value.upstreamStatus === 'number' && Number.isInteger(value.upstreamStatus)
      && value.upstreamStatus >= 200 && value.upstreamStatus <= 599 ? value.upstreamStatus : null;
    switch (value.error) {
      case 'ai_upstream_unavailable':
        return requestFailure(endpoint, 'no-response', null, 'Worker 無法連線到 AI 服務。請確認服務是公開的 HTTPS 網域且可連線，或改用手動模式。');
      case 'ai_upstream_http':
        if (upstream !== null) return requestFailure(endpoint, 'http-error', upstream, `AI 服務未完成請求（HTTP ${upstream}）。${httpHint(upstream)}`);
        break;
      case 'ai_upstream_json':
        return requestFailure(endpoint, 'invalid-json', upstream,
          '服務回應不是有效的 JSON。請確認服務網址是 API 基底網址，而不是服務首頁或登入頁。');
      case 'ai_upstream_format': return invalidFormat(endpoint, upstream);
      case 'ai_destination_is_app': return requestFailure(endpoint, 'http-error', status, 'AI 服務網址不能指向本 App。');
      case 'invalid_ai_destination': return requestFailure(endpoint, 'http-error', status, invalidUrl);
      case 'request_too_large': return requestFailure(endpoint, 'http-error', status, '出題依據超過 API 可送出的大小，可改用手動模式。');
    }
  }
  return requestFailure(endpoint, 'http-error', status, 'App 無法完成 AI 轉發，請重試或改用手動模式。');
}

async function fetchAiJson(
  request: WorkspaceRequest, connection: AiConnection, grant: AiRelayGrant, endpoint: AiEndpoint,
  completion?: { model: string; prompt: string }, signal?: AbortSignal,
): Promise<unknown> {
  const normalized = normalizeAiConnection(connection);
  const path = endpoint === modelsEndpoint ? '/api/ai-relay/models' : '/api/ai-relay/completions';
  const headers = { 'X-UtoMind-AI-Grant': `${grant.kind}:${grant.version}:${grant.destination}` };
  let allowed: Response;
  let response: Response;
  try {
    // Don't upload credentials or source text from a stale device that no longer has permission.
    allowed = await requestWorkspace(request, path, { method: 'HEAD', headers, signal, referrerPolicy: 'no-referrer' });
    if (allowed.status !== 204) {
      throw accessFailure(endpoint, allowed.status) ?? upstreamFailure(endpoint, null, allowed.status);
    }
    response = await requestWorkspace(request, path, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, signal, referrerPolicy: 'no-referrer',
      body: JSON.stringify({ ...normalized, salt: grant.salt, completion }),
    });
  } catch (failure) {
    signal?.throwIfAborted();
    if (failure instanceof AiServiceError) throw failure;
    throw requestFailure(endpoint, 'no-response', null,
      '無法讀取 App 的 AI 轉發回應。請檢查網路連線，或改用手動模式。');
  }
  const denied = accessFailure(endpoint, response.status);
  if (denied) throw denied;
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    signal?.throwIfAborted();
    if (response.ok) throw requestFailure(endpoint, 'invalid-json', response.status, 'App 的 AI 轉發回應無法解析。可重試或改用手動模式。');
  }
  if (!response.ok) throw upstreamFailure(endpoint, data, response.status);
  return data;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function listAiModels(request: WorkspaceRequest, connection: AiConnection, grant: AiRelayGrant, signal?: AbortSignal): Promise<string[]> {
  const data = await fetchAiJson(request, connection, grant, modelsEndpoint, undefined, signal);
  const models = isObject(data) && Array.isArray(data.models) ? data.models : null;
  if (!models || !models.every((id: unknown): id is string => typeof id === 'string' && id.trim() !== '')) {
    throw invalidFormat(modelsEndpoint, null);
  }
  return [...new Set(models)];
}

/** The owner submits the prompt to their chosen service. Callers verify the reply for their own workflow. */
export async function requestAiCompletion(
  request: WorkspaceRequest, settings: AiSettings, grant: AiRelayGrant, prompt: string, signal?: AbortSignal,
): Promise<string> {
  if (!settings.model.trim()) throw new AiServiceError('請先選擇模型。');
  const data = await fetchAiJson(request, settings, grant, completionEndpoint, { model: settings.model, prompt }, signal);
  if (!isObject(data) || typeof data.text !== 'string' || !data.text.trim()) throw invalidFormat(completionEndpoint, null);
  return data.text;
}
