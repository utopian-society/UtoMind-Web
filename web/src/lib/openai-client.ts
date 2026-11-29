export type AiConnection = Readonly<{ baseUrl: string; apiKey: string }>;
export type AiSettings = AiConnection & Readonly<{ model: string }>;

export class AiServiceError extends Error {}

export class InvalidAiResponseError extends AiServiceError {
  constructor() {
    super('AI 服務回傳的資料格式不符合要求。');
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

async function fetchAiJson(connection: AiConnection, path: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
  const { baseUrl, apiKey } = normalizeAiConnection(connection);
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${apiKey}`);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/${path}`, {
      ...init,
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
    throw new AiServiceError('無法從瀏覽器直接連線。服務可能不允許跨來源請求（CORS）、要求轉址或暫時無法連線；可改用手動模式。');
  }
  if (!response.ok) throw new AiServiceError(`AI 服務拒絕請求（HTTP ${response.status}）；可檢查設定或改用手動模式。`);
  try {
    return await response.json();
  } catch {
    signal?.throwIfAborted();
    throw new InvalidAiResponseError();
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function listAiModels(connection: AiConnection, signal?: AbortSignal): Promise<string[]> {
  const response = await fetchAiJson(connection, 'models', { method: 'GET' }, signal);
  if (!isObject(response) || !Array.isArray(response.data)) throw new InvalidAiResponseError();
  const models = Array.from(response.data, (entry: unknown) => {
    if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id.trim()) throw new InvalidAiResponseError();
    return entry.id;
  });
  return [...new Set(models)];
}

/** The owner submits the prompt to their chosen service. Callers verify the reply for their own workflow. */
export async function requestAiCompletion(settings: AiSettings, prompt: string, signal?: AbortSignal): Promise<string> {
  if (!settings.model.trim()) throw new AiServiceError('請先選擇模型。');
  const response = await fetchAiJson(settings, 'chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: settings.model, messages: [{ role: 'user', content: prompt }] }),
  }, signal);
  const choice: unknown = isObject(response) && Array.isArray(response.choices) ? response.choices[0] : null;
  const message = isObject(choice) ? choice.message : null;
  if (!isObject(message) || typeof message.content !== 'string' || !message.content.trim()) throw new InvalidAiResponseError();
  return message.content;
}
