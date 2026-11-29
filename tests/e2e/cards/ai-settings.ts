import { createDecipheriv } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, type Request } from '@playwright/test';
import { fixtureD1 } from '../../harness/d1';
import { configureAi, mockKey, mockModel, startAiService, watchSettingsSave } from './ai-service';
import {
  cardReply, evaluateReply, fixtureKey, openSavedNote, promptRequestId, secondDevice, startCardGeneration,
} from './support';

export function registerAiSettings() {
  test('AI 設定以密文寫入 D1，另一個已解鎖裝置可解密讀回', async ({ page, browser, baseURL }) => {
    const appOrigin = new URL(baseURL!).origin;
    const service = await startAiService(appOrigin, () => '不應自動送出產卡請求');
    const requests: Request[] = [];
    const watchWorkspace = (request: Request) => {
      if (new URL(request.url()).origin === appOrigin) requests.push(request);
    };
    page.on('request', watchWorkspace);
    try {
      const { noteId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      const write = await configureAi(page, service.url);
      expect(write.ok()).toBe(true);
      const { baseVersion, envelope } = write.request().postDataJSON();
      expect(baseVersion).toBe(0);
      expect(Object.keys(envelope).sort()).toEqual(['ciphertext', 'format', 'nonce']);
      expect(envelope.format).toBe(1);
      expect(await write.json()).toEqual({ version: 1 });

      const other = await secondDevice(browser, page);
      let network: string[];
      try {
        const device = await other.newPage();
        device.on('request', watchWorkspace);
        await openSavedNote(device, noteId);
        const loaded = device.waitForResponse((response) => new URL(response.url()).pathname === '/api/ai-settings'
          && response.request().method() === 'GET');
        await device.getByRole('button', { name: 'API 模式' }).click();
        await expect(device.getByRole('textbox', { name: '服務網址' })).toHaveValue(service.url);
        await expect(device.getByLabel('API 金鑰', { exact: true })).toHaveValue(mockKey);
        await expect(device.getByRole('combobox', { name: '模型' })).toHaveValue(mockModel);
        const read = await loaded;
        expect(read.headers()['cache-control']).toBe('no-store');
        expect(await read.json()).toEqual({ version: 1, envelope });
        expect(service.received).toMatchObject([{ path: '/provider/v1/models' }]);
        expect((await other.request.get('/api/ai-settings')).status()).toBe(401);
        expect((await other.request.put('/api/ai-settings', { data: { baseVersion, envelope } })).status()).toBe(401);
        network = await Promise.all(requests.map(async (request) =>
          `${request.url()}\n${JSON.stringify(await request.allHeaders())}\n${request.postData() ?? ''}`));
      } finally {
        await other.close();
      }

      const dump = fixtureD1('SELECT * FROM ai_settings');
      const [{ results: [stored] }] = JSON.parse(dump);
      expect({ ...stored, envelope: JSON.parse(stored.envelope) }).toEqual({ singleton: 1, version: 1, envelope });
      const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
      const key = Buffer.from(await fixtureKey(page), 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64url'));
      decipher.setAAD(Buffer.from('UtoMind JSON v1\0ai-settings'));
      decipher.setAuthTag(ciphertext.subarray(-16));
      const clear = JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8'));
      expect(clear).toEqual({ baseUrl: service.url, model: mockModel, apiKey: mockKey });

      const readLog = () => stripVTControlCharacters(readFileSync(process.env.UTOMIND_FIXTURE_LOG!, 'utf8'));
      await expect.poll(() => ['GET /api/ai-settings 200', 'PUT /api/ai-settings 200']
        .every((line) => readLog().includes(line))).toBe(true);
      for (const surface of [network.join('\n'), dump, readLog()]) {
        for (const secret of [service.url, mockModel, mockKey, key.toString('base64')]) expect(surface).not.toContain(secret);
      }
    } finally {
      await service.close();
    }
  });

  test('另一台裝置已更新的 AI 設定不會被舊底稿覆蓋', async ({ page, browser, baseURL }) => {
    const service = await startAiService(new URL(baseURL!).origin, () => '不應自動送出產卡請求');
    try {
      const { noteId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await configureAi(page, service.url);
      const other = await secondDevice(browser, page);
      try {
        const device = await other.newPage();
        await openSavedNote(device, noteId);
        await device.getByRole('button', { name: 'API 模式' }).click();
        const model = device.getByRole('combobox', { name: '模型' });
        await expect(model).toHaveValue(mockModel);

        await page.getByRole('combobox', { name: '模型' }).selectOption('fixture-other-model');
        const updated = watchSettingsSave(page);
        await page.getByRole('button', { name: '儲存 AI 設定' }).click();
        expect(await (await updated).json()).toEqual({ version: 2 });

        const key = device.getByLabel('API 金鑰', { exact: true });
        await key.fill('sk-fixture-unsaved-draft');
        await device.getByRole('button', { name: '列出模型' }).click();
        await model.selectOption(mockModel);
        const conflicting = watchSettingsSave(device);
        await device.getByRole('button', { name: '儲存 AI 設定' }).click();
        expect((await conflicting).status()).toBe(409);
        await expect(device.getByRole('alert')).toContainText('另一台裝置已更新 AI 設定');
        await expect(key).toHaveValue('sk-fixture-unsaved-draft');
        await device.getByRole('button', { name: '重新讀取設定' }).click();
        await expect(model).toHaveValue('fixture-other-model');
        await expect(key).toHaveValue(mockKey);
      } finally {
        await other.close();
      }
    } finally {
      await service.close();
    }
  });

  test('瀏覽器拒絕跨來源列模型或產卡時，可改用手動模式', async ({ page, baseURL }) => {
    let blockedPath = '/provider/v1/models';
    const service = await startAiService(new URL(baseURL!).origin, () => '不應收到被 CORS 擋下的請求', {
      allowOrigin: (path) => path !== blockedPath,
    });
    try {
      const { rowId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await page.getByRole('textbox', { name: '服務網址' }).fill(service.url);
      await page.getByLabel('API 金鑰', { exact: true }).fill(mockKey);
      await page.getByRole('button', { name: '列出模型' }).click();
      await expect(page.getByRole('alert')).toContainText('跨來源請求（CORS）');
      expect(service.preflights).toContain(blockedPath);
      expect(service.received).toEqual([]);
      const diagnose = page.getByText('查看直連診斷', { exact: true });
      await expect(diagnose).toBeVisible({ timeout: 2_500 });
      await diagnose.click();
      const diagnostic = page.getByRole('group', { name: 'AI 直連診斷' });
      await expect(diagnostic).toContainText('GET /models');
      await expect(diagnostic).toContainText('瀏覽器未提供 HTTP 回應');
      await expect(diagnostic).not.toContainText(mockKey);

      blockedPath = '/provider/v1/chat/completions';
      await configureAi(page, service.url);
      await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
      await expect(page.getByRole('alert')).toContainText('跨來源請求（CORS）');
      await diagnose.click();
      await expect(diagnostic).toContainText('POST /chat/completions');
      await expect(diagnostic).toContainText('瀏覽器未提供 HTTP 回應');
      expect(service.preflights).toContain(blockedPath);
      expect(service.received).toMatchObject([{ path: '/provider/v1/models' }]);
      await expect(page.getByRole('article', { name: '候選卡片 1' })).toHaveCount(0);

      await page.getByRole('button', { name: '手動模式' }).click();
      await expect(page.getByLabel('API 金鑰', { exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: '產生純文字提示詞' }).click();
      await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/3 × 4 = 12/);
      await evaluateReply(page, cardReply(await promptRequestId(page), [rowId]));
      await expect(page.getByRole('article', { name: '候選卡片 1' })).toBeVisible();
    } finally {
      await service.close();
    }
  });

  test('直連診斷區分服務的 HTTP 拒絕與不合法回應，不記錄回覆或金鑰', async ({ page, baseURL }) => {
    const privateReply = 'fixture-provider-body-must-not-appear';
    let modelResponse = { status: 401, body: JSON.stringify({ error: { message: privateReply } }) };
    const service = await startAiService(new URL(baseURL!).origin, () => '', { modelsResponse: () => modelResponse });
    const clientLog: string[] = [];
    page.on('console', (message) => {
      if (message.text().startsWith('[UtoMind AI]')) clientLog.push(message.text());
    });
    try {
      await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await page.getByRole('textbox', { name: '服務網址' }).fill(service.url);
      await page.getByLabel('API 金鑰', { exact: true }).fill(mockKey);

      const alert = page.getByRole('alert');
      for (const testCase of [
        { status: 401, body: modelResponse.body, hint: '檢查 API 金鑰' },
        { status: 404, body: modelResponse.body, hint: 'API 基底網址' },
        { status: 200, body: `<html>${privateReply}</html>`, hint: '不是有效的 JSON' },
        { status: 200, body: JSON.stringify({ error: privateReply }), hint: 'data[].id' },
      ]) {
        modelResponse = testCase;
        await page.getByRole('button', { name: '列出模型' }).click();
        await expect(alert).toContainText(testCase.hint);
        await expect(alert).not.toContainText(privateReply);
        await page.getByText('查看直連診斷', { exact: true }).click();
        const diagnostic = page.getByRole('group', { name: 'AI 直連診斷' });
        await expect(diagnostic).toContainText('GET /models');
        await expect(diagnostic).toContainText(`HTTP ${testCase.status}`);
        await expect(diagnostic).not.toContainText(privateReply);
      }
      expect(clientLog).toHaveLength(4);
      for (const value of [privateReply, mockKey, service.url]) expect(clientLog.join('\n')).not.toContain(value);
    } finally {
      await service.close();
    }
  });

  test('本 App 及轉址的目的地不會收到服務金鑰或出題依據', async ({ page, baseURL }) => {
    const app = new URL(baseURL!);
    const target = await startAiService(app.origin, () => '不應收到轉址請求');
    const service = await startAiService(app.origin, () => '', { redirectCompletion: `${target.url}/chat/completions` });
    try {
      await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      const attemptedModels: string[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).pathname.endsWith('/models')) attemptedModels.push(request.url());
      });
      const url = page.getByRole('textbox', { name: '服務網址' });
      await page.getByLabel('API 金鑰', { exact: true }).fill(mockKey);
      for (const appUrl of [`${app.origin}/api`, `http://localhost.:${app.port}/api`]) {
        await url.fill(appUrl);
        await page.getByRole('button', { name: '列出模型' }).click();
        await expect(page.getByRole('alert')).toContainText('AI 服務網址不能指向本 App');
      }
      expect(attemptedModels).toEqual([]);

      await configureAi(page, service.url);
      await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
      await expect(page.getByRole('alert')).toContainText('要求轉址');
      expect(service.received).toMatchObject([{ method: 'GET' }, { method: 'POST' }]);
      expect(target.preflights).toEqual([]);
      expect(target.received).toEqual([]);
    } finally {
      await Promise.all([service.close(), target.close()]);
    }
  });
}
