export type AiConnection = Readonly<{ baseUrl: string; apiKey: string }>;
export type AiSettings = AiConnection & Readonly<{ model: string }>;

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

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const invalidUrl = '請輸入完整的 HTTPS API 服務網址；本機服務可用 HTTP。網址不可含帳密、查詢參數或片段。';

function httpPort(url: URL) {
  return url.port || (url.protocol === 'https:' ? '443' : '80');
}

export function normalizeAiConnection(connection: AiConnection): AiConnection {
  const address = connection.baseUrl.trim();
  if (!/^https?:\/\//i.test(address) || address.includes('?') || address.includes('#')) {
    throw new AiServiceError(invalidUrl);
  }
  let service: URL;
  try {
    service = new URL(address);
  } catch {
    throw new AiServiceError(invalidUrl);
  }
  const host = service.hostname.replace(/\.$/, '');
  const loopback = loopbackHosts.has(host);
  if (service.username || service.password || (service.protocol !== 'https:' && !loopback)) {
    throw new AiServiceError(invalidUrl);
  }

  // Treat loopback host aliases on the same port and a DNS trailing dot as the app address.
  const app = new URL(location.href);
  const appHost = app.hostname.replace(/\.$/, '');
  if (httpPort(service) === httpPort(app) && (host === appHost || (loopback && loopbackHosts.has(appHost)))) {
    throw new AiServiceError('AI 服務網址不能指向本 App。');
  }

  const apiKey = connection.apiKey.trim();
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new AiServiceError('請輸入有效的 API 金鑰。');
  return { baseUrl: `${service.origin}${service.pathname.replace(/\/+$/, '')}`, apiKey };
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
  switch (status) {
    case 401: return '服務未接受認證，請檢查 API 金鑰是否有效且屬於此服務。';
    case 403: return '服務拒絕存取，請檢查 API 金鑰的權限與服務端的存取限制。';
    case 404:
    case 405: return '請檢查 API 基底網址（有些服務需要包含 /v1），並確認服務支援這個端點與方法。';
    case 429: return '請檢查服務的速率限制或使用額度。';
    default: return status >= 500 ? '服務端發生錯誤，請檢查服務狀態或稍後再試。' : '請檢查服務設定，或改用手動模式。';
  }
}

async function fetchAiJson(connection: AiConnection, endpoint: AiEndpoint, init: RequestInit, signal?: AbortSignal) {
  const { baseUrl, apiKey } = normalizeAiConnection(connection);
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${apiKey}`);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${endpoint.path}`, {
      ...init,
      method: endpoint.method,
      headers,
      signal,
      mode: 'cors',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
  } catch {
    signal?.throwIfAborted();
    throw requestFailure(endpoint, 'no-response', null,
      '無法從瀏覽器直接連線：沒有可讀取的 HTTP 回應。可能是跨來源請求（CORS）、網路、憑證問題，或服務要求轉址。可查看診斷或改用手動模式。');
  }
  const { status } = response;
  if (!response.ok) {
    throw requestFailure(endpoint, 'http-error', status, `AI 服務拒絕請求（HTTP ${status}）。${httpHint(status)}`);
  }
  try {
    const data: unknown = await response.json();
    return { data, status };
  } catch {
    signal?.throwIfAborted();
    throw requestFailure(endpoint, 'invalid-json', status,
      '服務回應不是有效的 JSON。請確認服務網址是 API 基底網址，而不是服務首頁或登入頁。');
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function listAiModels(connection: AiConnection, signal?: AbortSignal): Promise<string[]> {
  const { data, status } = await fetchAiJson(connection, modelsEndpoint, {}, signal);
  const entries = isObject(data) && Array.isArray(data.data) ? data.data : null;
  if (!entries || !entries.every((entry: unknown): entry is { id: string } =>
    isObject(entry) && typeof entry.id === 'string' && entry.id.trim() !== '')) {
    throw requestFailure(modelsEndpoint, 'invalid-format', status,
      '模型清單格式不符：OpenAI-compatible 的 /models 應包含 data[].id。請確認服務支援這個端點。');
  }
  return [...new Set(entries.map(({ id }) => id))];
}

/** The owner submits the prompt to their chosen service. Callers verify the reply for their own workflow. */
export async function requestAiCompletion(settings: AiSettings, prompt: string, signal?: AbortSignal): Promise<string> {
  if (!settings.model.trim()) throw new AiServiceError('請先選擇模型。');
  const { data, status } = await fetchAiJson(settings, completionEndpoint, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: settings.model, messages: [{ role: 'user', content: prompt }] }),
  }, signal);
  const choice: unknown = isObject(data) && Array.isArray(data.choices) ? data.choices[0] : null;
  const message = isObject(choice) ? choice.message : null;
  if (!isObject(message) || typeof message.content !== 'string' || !message.content.trim()) {
    throw requestFailure(completionEndpoint, 'invalid-format', status,
      'AI 服務的回覆格式不符：找不到 choices[0].message.content 的文字。可檢查模型支援或改用手動模式。');
  }
  return message.content;
}
