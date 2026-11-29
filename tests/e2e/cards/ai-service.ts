import { createServer, type IncomingHttpHeaders } from 'node:http';
import { expect, type Page } from '@playwright/test';
import fixture from '../../harness/fixture.json' with { type: 'json' };

export const mockModel = 'fixture-multiplication';
export const mockKey = 'sk-fixture-ai-only';

export async function startAiService(
  complete: (prompt: string) => unknown,
  options: {
    redirectCompletion?: string;
    modelsResponse?: () => { status: number; body: string } | null;
  } = {},
) {
  const received: { method: string; path: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const preflights: string[] = [];
  const server = createServer(async (request, response) => {
    const path = request.url!;
    // Deliberately omit CORS and offer cache/cookie headers the App must not relay.
    if (request.method === 'OPTIONS') {
      preflights.push(path);
      response.writeHead(204).end();
      return;
    }
    let body = '';
    for await (const chunk of request.setEncoding('utf8')) body += chunk;
    received.push({ method: request.method!, path, headers: request.headers, body });
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Cache-Control', 'public, max-age=3600');
    response.setHeader('Set-Cookie', 'fixture-provider-cookie=private');
    if (request.method === 'GET' && path === '/provider/v1/models') {
      const override = options.modelsResponse?.();
      if (override === null) response.destroy();
      else if (override) response.writeHead(override.status).end(override.body);
      else response.end(JSON.stringify({ data: [{ id: 'fixture-other-model' }, { id: mockModel }] }));
    } else if (request.method === 'POST' && path === '/provider/v1/chat/completions') {
      if (options.redirectCompletion) {
        response.writeHead(307, { Location: options.redirectCompletion }).end();
        return;
      }
      try {
        const { messages } = JSON.parse(body);
        response.end(JSON.stringify({ choices: [{ message: { content: await complete(messages[0].content) } }] }));
      } catch {
        response.writeHead(500).end();
      }
    } else {
      response.writeHead(404).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('AI mock did not bind a TCP port');
  return {
    url: `https://${fixture.aiProviderHost}:${address.port}/provider/v1`,
    received,
    preflights,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function watchSettingsSave(page: Page) {
  return page.waitForResponse((response) => new URL(response.url()).pathname === '/api/ai-settings'
    && response.request().method() === 'PUT');
}

export async function configureAi(page: Page, url: string, submitLabel = '送出出題依據並產卡') {
  await page.getByRole('textbox', { name: '服務網址' }).fill(`${url}/`);
  await page.getByLabel('API 金鑰', { exact: true }).fill(mockKey);
  await page.getByRole('button', { name: '同意 AI 轉發' }).click();
  await page.getByRole('button', { name: '列出模型' }).click();
  await page.getByRole('combobox', { name: '模型' }).selectOption(mockModel);
  const saved = watchSettingsSave(page);
  await page.getByRole('button', { name: '儲存 AI 設定' }).click();
  await expect(page.getByRole('button', { name: submitLabel })).toBeEnabled();
  return saved;
}
