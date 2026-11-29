import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, type Request, type Route } from '@playwright/test';
import { fixtureD1 } from '../../harness/d1';
import fixture from '../../harness/fixture.json' with { type: 'json' };
import { configureAi, mockKey, mockModel, startAiService, watchSettingsSave } from './ai-service';
import {
  cardReply, evaluateReply, fixtureKey, openSavedNote, promptRequestId, secondDevice, startCardGeneration, watchAcceptance,
} from './support';

export function registerAiSettings() {
  test('沒有可用來源時仍可在課程總覽撤回 AI 草稿同意，舊授權不能再列模型或儲存', async ({ page }) => {
    const service = await startAiService(() => '未儲存設定不應送出產卡請求');
    const owner = { Authorization: `Bearer ${fixture.token}` };
    const consentPath = '/api/ai-settings/consent';
    try {
      await page.goto('/');
      await page.getByRole('button', { name: /知識學習/ }).click();
      const settings = page.getByRole('button', { name: 'AI 連線設定', exact: true });
      await settings.click();
      await page.getByRole('textbox', { name: '服務網址' }).fill(service.url);
      const approved = page.waitForResponse((response) => response.url().endsWith(consentPath)
        && response.request().method() === 'POST');
      await page.getByRole('button', { name: '同意 AI 轉發' }).click();
      const reply = await approved;
      expect(reply.status()).toBe(204);
      const { baseVersion, consent } = reply.request().postDataJSON();
      const grant = { ...owner, 'X-UtoMind-AI-Grant': `draft:${baseVersion}:${consent.destination}` };
      expect((await page.request.head('/api/ai-relay/models', { headers: grant })).status()).toBe(204);

      const back = page.getByRole('button', { name: /返回課程總覽/ });
      await back.click();
      await settings.click();
      const withdraw = page.getByRole('button', { name: '撤回草稿的 AI 轉發同意' });
      await expect(withdraw).toBeEnabled();
      const newerConsent = { ...consent, destination: 'a1'.repeat(32) };
      expect((await page.request.post(consentPath, { headers: owner, data: { baseVersion, consent: newerConsent } })).status()).toBe(204);
      const attempt = () => page.waitForResponse((response) => response.url().endsWith(consentPath)
        && response.request().method() === 'DELETE');
      const stale = attempt();
      await withdraw.click();
      expect((await stale).status()).toBe(409);
      const newestGrant = { ...owner, 'X-UtoMind-AI-Grant': `draft:${baseVersion}:${newerConsent.destination}` };
      expect((await page.request.head('/api/ai-relay/models', { headers: newestGrant })).status()).toBe(204);

      await page.getByRole('button', { name: '重新讀取設定' }).click();
      const withdrawn = attempt();
      await withdraw.click();
      expect((await withdrawn).status()).toBe(204);
      await expect(withdraw).toHaveCount(0);
      expect((await page.request.head('/api/ai-relay/models', { headers: newestGrant })).status()).toBe(403);
      const envelope = { format: 1, nonce: randomBytes(12).toString('base64url'), ciphertext: randomBytes(32).toString('base64url') };
      expect((await page.request.put('/api/ai-settings', { headers: owner, data: { baseVersion, envelope, consent: newerConsent } })).status()).toBe(409);
      expect(await (await page.request.get('/api/ai-settings', { headers: owner })).json()).toBeNull();
      expect(service.received).toEqual([]);
    } finally {
      await service.close();
    }
  });

  test('仍無可用來源時也能從課程總覽撤回已儲存的同意並保留設定', async ({ page }) => {
    const service = await startAiService(() => '設定頁不能要求產卡');
    try {
      await page.goto('/');
      await page.getByRole('button', { name: /知識學習/ }).click();
      const settings = page.getByRole('button', { name: 'AI 連線設定', exact: true });
      const withdraw = page.getByRole('button', { name: '撤回 AI 轉發同意', exact: true });
      await settings.click();
      const saved = await configureAi(page, service.url, '撤回 AI 轉發同意');
      expect(await saved.json()).toEqual({ version: 1 });
      await page.getByRole('button', { name: /返回課程總覽/ }).click();
      await settings.click();
      await withdraw.click();
      await expect(withdraw).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: '服務網址' })).toHaveValue(service.url);
      await expect(page.getByRole('combobox', { name: '模型' })).toHaveValue(mockModel);
      await expect(page.getByRole('button', { name: '列出模型' })).toBeDisabled();
      expect(service.received.map(({ method }) => method)).toEqual(['GET']);
    } finally {
      await service.close();
    }
  });

  test('AI 設定以密文寫入 D1，另一個已解鎖裝置可解密讀回', async ({ page, browser, baseURL }) => {
    const appOrigin = new URL(baseURL!).origin;
    const service = await startAiService(() => '不應自動送出產卡請求');
    const requests: Request[] = [];
    const watchWorkspace = (request: Request) => {
      if (new URL(request.url()).origin === appOrigin) requests.push(request);
    };
    page.on('request', watchWorkspace);
    try {
      const { noteId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await page.getByRole('textbox', { name: '服務網址' }).fill(service.url);
      await page.getByLabel('API 金鑰', { exact: true }).fill(mockKey);
      await expect(page.getByRole('button', { name: '列出模型' })).toBeDisabled();
      await expect(page.getByText(/Worker 在這次請求中可看見/)).toContainText(/API 金鑰.*連線資料.*提示詞.*回覆/);
      expect(service.received).toEqual([]);
      const write = await configureAi(page, service.url);
      expect(service.preflights).toEqual([]);
      expect(write.ok()).toBe(true);
      const listRequest = requests.find((request) => request.method() === 'POST' && request.url().endsWith('/api/ai-relay/models'));
      expect(listRequest?.postDataJSON()).toEqual({ baseUrl: service.url, apiKey: mockKey, salt: expect.stringMatching(/^[0-9a-f]{64}$/) });
      const { baseVersion, envelope, consent } = write.request().postDataJSON();
      expect(baseVersion).toBe(0);
      expect(Object.keys(envelope).sort()).toEqual(['ciphertext', 'format', 'nonce']);
      expect(envelope.format).toBe(1);
      expect(consent).toEqual({ scope: 1, destination: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(await write.json()).toEqual({ version: 1 });

      const other = await secondDevice(browser, page);
      let network: string[];
      try {
        const device = await other.newPage();
        device.on('request', watchWorkspace);
        const loaded = device.waitForResponse((response) => new URL(response.url()).pathname === '/api/ai-settings'
          && response.request().method() === 'GET');
        await openSavedNote(device, noteId);
        await expect(device.getByRole('button', { name: 'API 模式' })).toHaveAttribute('aria-pressed', 'true');
        await expect(device.getByRole('textbox', { name: '服務網址' })).toHaveValue(service.url);
        await expect(device.getByLabel('API 金鑰', { exact: true })).toHaveValue(mockKey);
        await expect(device.getByRole('combobox', { name: '模型' })).toHaveValue(mockModel);
        const read = await loaded;
        expect(read.headers()['cache-control']).toBe('no-store');
        expect(await read.json()).toEqual({ version: 1, envelope, consent });
        expect(service.received).toMatchObject([{ path: '/provider/v1/models' }]);
        expect((await other.request.get('/api/ai-settings')).status()).toBe(401);
        expect((await other.request.put('/api/ai-settings', { data: { baseVersion, envelope } })).status()).toBe(401);
        network = await Promise.all(requests.filter((request) => request !== listRequest).map(async (request) =>
          `${request.url()}\n${JSON.stringify(await request.allHeaders())}\n${request.postData() ?? ''}`));
      } finally {
        await other.close();
      }

      const dump = fixtureD1('SELECT * FROM ai_settings');
      const [{ results: [stored] }] = JSON.parse(dump);
      expect({ ...stored, envelope: JSON.parse(stored.envelope) }).toEqual({
        singleton: 1, version: 1, envelope, consent_destination: consent.destination, consent_scope: consent.scope,
      });
      const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
      const key = Buffer.from(await fixtureKey(page), 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64url'));
      decipher.setAAD(Buffer.from('UtoMind JSON v1\0ai-settings'));
      decipher.setAuthTag(ciphertext.subarray(-16));
      const clear = JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8'));
      expect(clear).toEqual({ baseUrl: service.url, model: mockModel, apiKey: mockKey, relaySalt: expect.stringMatching(/^[0-9a-f]{64}$/) });

      const readLog = () => stripVTControlCharacters(readFileSync(process.env.UTOMIND_FIXTURE_LOG!, 'utf8'));
      await expect.poll(() => ['GET /api/ai-settings 200', 'PUT /api/ai-settings 200']
        .every((line) => readLog().includes(line))).toBe(true);
      for (const surface of [network.join('\n'), dump, readLog()]) {
        for (const secret of [service.url, mockModel, mockKey, clear.relaySalt, key.toString('base64')]) expect(surface).not.toContain(secret);
      }
    } finally {
      await service.close();
    }
  });

  test('另一台裝置已更新的 AI 設定不會被舊底稿覆蓋', async ({ page, browser }) => {
    const service = await startAiService(() => '不應自動送出產卡請求');
    try {
      const { noteId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await configureAi(page, service.url);
      const other = await secondDevice(browser, page);
      try {
        const device = await other.newPage();
        await openSavedNote(device, noteId);
        const model = device.getByRole('combobox', { name: '模型' });
        await expect(model).toHaveValue(mockModel);

        await page.getByLabel('API 金鑰', { exact: true }).fill('sk-fixture-replaced-key');
        await page.getByRole('combobox', { name: '模型' }).selectOption('fixture-other-model');
        await expect(page.getByRole('button', { name: '同意 AI 轉發' })).toHaveCount(0);
        const updated = watchSettingsSave(page);
        await page.getByRole('button', { name: '儲存 AI 設定' }).click();
        expect(await (await updated).json()).toEqual({ version: 2 });

        const key = device.getByLabel('API 金鑰', { exact: true });
        await key.fill('sk-fixture-unsaved-draft');
        await expect(device.getByRole('button', { name: '同意 AI 轉發' })).toHaveCount(0);
        const conflicting = watchSettingsSave(device);
        await device.getByRole('button', { name: '儲存 AI 設定' }).click();
        expect((await conflicting).status()).toBe(409);
        await expect(device.getByRole('alert')).toContainText('另一台裝置已更新 AI 設定');
        await expect(key).toHaveValue('sk-fixture-unsaved-draft');
        device.once('dialog', (dialog) => dialog.accept());
        await device.getByRole('button', { name: '重新讀取設定' }).click();
        await expect(model).toHaveValue('fixture-other-model');
        await expect(key).toHaveValue('sk-fixture-replaced-key');
      } finally {
        await other.close();
      }
    } finally {
      await service.close();
    }
  });

  test('換網址需再次同意，提交後舊裝置不能繼續使用原服務', async ({ page, browser }) => {
    const first = await startAiService(() => '不應收到舊設定的請求');
    const next = await startAiService(() => '不應自動轉發');
    try {
      const { noteId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await configureAi(page, first.url);
      const other = await secondDevice(browser, page);
      try {
        const device = await other.newPage();
        await openSavedNote(device, noteId);
        const listModels = device.getByRole('button', { name: '列出模型' });
        await expect(listModels).toBeEnabled();

        const url = page.getByRole('textbox', { name: '服務網址' });
        await url.fill(`${first.url}/`);
        await expect(page.getByRole('button', { name: '列出模型' })).toBeEnabled();
        await url.fill(next.url);
        await expect(page.getByRole('button', { name: '列出模型' })).toBeDisabled();
        expect(next.received).toEqual([]);
        expect(await (await configureAi(page, next.url)).json()).toEqual({ version: 2 });

        await listModels.click();
        await expect(device.getByRole('alert')).toContainText('AI 轉發同意或設定已變更');
        expect(first.received.map(({ method }) => method)).toEqual(['GET']);
        expect(next.received.map(({ method }) => method)).toEqual(['GET']);
      } finally {
        await other.close();
      }
    } finally {
      await Promise.all([first.close(), next.close()]);
    }
  });

  test('同意撤回保留加密設定，舊裝置不再上傳明文或啟用舊同意', async ({ page, browser }) => {
    const service = await startAiService(() => '最初的列模型之外，不應再次收到請求');
    try {
      const { noteId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      const saved = await configureAi(page, service.url);
      const original = saved.request().postDataJSON();
      const other = await secondDevice(browser, page);
      try {
        const device = await other.newPage();
        await openSavedNote(device, noteId);
        const send = device.getByRole('button', { name: '送出出題依據並產卡' });
        await expect(send).toBeEnabled();
        const relayPath = '**/api/ai-relay/completions';
        let hold!: (route: Route) => void;
        const held = new Promise<Route>((resolve) => { hold = resolve; });
        await device.route(relayPath, (route) => {
          if (route.request().method() === 'POST') hold(route);
          else return route.continue();
        });
        const posting = device.waitForResponse((response) => response.url().endsWith('/api/ai-relay/completions')
          && response.request().method() === 'POST');
        await send.click();
        const readyToSend = await held;

        const withdraw = page.waitForResponse((response) => response.request().method() === 'DELETE'
          && new URL(response.url()).pathname === '/api/ai-settings/consent');
        await page.getByRole('button', { name: '撤回 AI 轉發同意' }).click();
        expect(await (await withdraw).json()).toEqual({ version: 2 });
        await readyToSend.continue();
        expect((await posting).status()).toBe(403);
        await device.unroute(relayPath);

        const staleRequests: Request[] = [];
        device.on('request', (request) => {
          if (new URL(request.url()).pathname.startsWith('/api/ai-relay/')) staleRequests.push(request);
        });
        await expect(send).toBeEnabled();
        await send.click();
        await expect(device.getByRole('alert')).toContainText('AI 轉發同意或設定已變更');
        await device.getByText('查看轉發診斷', { exact: true }).click();
        const diagnostic = device.getByRole('group', { name: 'AI 轉發診斷' });
        await expect(diagnostic).toContainText('POST /chat/completions');
        await expect(diagnostic).toContainText('HTTP 403');
        await expect(diagnostic).toContainText('服務回傳錯誤狀態');
        await expect(diagnostic.locator('time')).toHaveText(/^\d{4}-\d{2}-\d{2}T.*Z$/);
        expect(staleRequests.map((request) => [request.method(), request.postData()])).toEqual([['HEAD', null]]);

        const headers = { Authorization: `Bearer ${fixture.token}` };
        const read = await other.request.get('/api/ai-settings', { headers });
        expect(await read.json()).toEqual({ version: 2, envelope: original.envelope, consent: null });
        const staleGrant = { ...headers, 'X-UtoMind-AI-Grant': `saved:1:${original.consent.destination}` };
        const blocked = await other.request.post('/api/ai-relay/completions', { headers: staleGrant, data: 'not read' });
        expect(blocked.status()).toBe(403);
        expect(await blocked.json()).toEqual({ error: 'ai_consent_required' });
        expect((await other.request.put('/api/ai-settings', { headers, data: { ...original, baseVersion: 1 } })).status()).toBe(409);
        expect((await other.request.put('/api/ai-settings', { headers, data: { ...original, baseVersion: 2 } })).status()).toBe(409);
        expect(service.received).toMatchObject([{ method: 'GET', path: '/provider/v1/models' }]);

        await openSavedNote(device, noteId);
        await expect(device.getByRole('button', { name: '手動模式' })).toHaveAttribute('aria-pressed', 'true');
        await device.getByRole('button', { name: 'API 模式' }).click();
        await expect(device.getByLabel('API 金鑰', { exact: true })).toHaveValue(mockKey);
        await expect(device.getByRole('combobox', { name: '模型' })).toHaveValue(mockModel);
        await expect(device.getByRole('button', { name: '列出模型' })).toBeDisabled();
        await device.getByRole('button', { name: '同意 AI 轉發' }).click();
        const renewed = watchSettingsSave(device);
        await device.getByRole('button', { name: '儲存 AI 設定' }).click();
        expect(await (await renewed).json()).toEqual({ version: 3 });
        await expect(send).toBeEnabled();
      } finally {
        await other.close();
      }
    } finally {
      await service.close();
    }
  });

  test('舊密文設定會讀回，但第一次啟用仍需同意', async ({ page }) => {
    const service = await startAiService(() => '不應自動出站');
    try {
      const { noteId } = await startCardGeneration(page);
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', Buffer.from(await fixtureKey(page), 'base64'), nonce);
      cipher.setAAD(Buffer.from('UtoMind JSON v1\0ai-settings'));
      const oldSettings = { baseUrl: service.url, apiKey: mockKey, model: mockModel };
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(oldSettings)), cipher.final(), cipher.getAuthTag()]);
      const headers = { Authorization: `Bearer ${fixture.token}` };
      const write = await page.request.put('/api/ai-settings', {
        headers, data: { baseVersion: 0, envelope: { format: 1, nonce: nonce.toString('base64url'), ciphertext: ciphertext.toString('base64url') } },
      });
      expect(write.ok()).toBe(true);
      await openSavedNote(page, noteId);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await expect(page.getByLabel('API 金鑰', { exact: true })).toHaveValue(mockKey);
      await expect(page.getByRole('button', { name: '列出模型' })).toBeDisabled();
      await expect(page.getByRole('button', { name: '同意 AI 轉發' })).toBeVisible();
      expect(service.received).toEqual([]);
    } finally {
      await service.close();
    }
  });

  test('告知範圍更新後，即使設定版本相同，舊同意仍須重問', async ({ page, browser }) => {
    const service = await startAiService(() => '不應使用舊告知範圍');
    try {
      const { noteId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await configureAi(page, service.url);
      // Seed the authority as if the saved grant came from a different disclosure revision.
      fixtureD1('UPDATE ai_settings SET consent_scope = 2');
      await page.getByRole('button', { name: '列出模型' }).click();
      await expect(page.getByRole('alert')).toContainText('AI 轉發同意或設定已變更');

      const other = await secondDevice(browser, page);
      try {
        const device = await other.newPage();
        await openSavedNote(device, noteId);
        await expect(device.getByRole('button', { name: '手動模式' })).toHaveAttribute('aria-pressed', 'true');
        await device.getByRole('button', { name: 'API 模式' }).click();
        await expect(device.getByRole('button', { name: '列出模型' })).toBeDisabled();
        await expect(device.getByRole('button', { name: '同意 AI 轉發' })).toBeVisible();
        expect(service.received.map(({ method }) => method)).toEqual(['GET']);
      } finally {
        await other.close();
      }
    } finally {
      await service.close();
    }
  });

  test('Worker 只接受合法的已同意網址，草稿許可僅限列模型', async ({ request }) => {
    const service = await startAiService(() => '草稿不能產卡');
    const owner = { Authorization: `Bearer ${fixture.token}` };
    const salt = randomBytes(32).toString('hex');
    const approve = async (baseUrl: string) => {
      const destination = createHash('sha256').update(JSON.stringify([salt, baseUrl])).digest('hex');
      const draft = await request.post('/api/ai-settings/consent', {
        headers: owner, data: { baseVersion: 0, consent: { destination, scope: 1 } },
      });
      expect(draft.status()).toBe(204);
      return { ...owner, 'X-UtoMind-AI-Grant': `draft:0:${destination}` };
    };
    try {
      const unconsented = await request.post('/api/ai-relay/models', { headers: owner, data: 'not read' });
      expect(unconsented.status()).toBe(403);
      expect((await request.get('/api/ai-relay/models', { headers: owner })).status()).toBe(405);

      for (const [baseUrl, error] of [
        ['https://app-fixture.example:8443/api', 'ai_destination_is_app'],
        ['https://127.0.0.2/v1', 'invalid_ai_destination'],
        ['https://[::1]/v1', 'invalid_ai_destination'],
        ['http://provider-fixture.example/v1', 'invalid_ai_destination'],
      ]) {
        const headers = await approve(baseUrl);
        const rejected = await request.post('/api/ai-relay/models', { headers, data: { baseUrl, apiKey: mockKey, salt } });
        expect(rejected.status()).toBe(400);
        expect(await rejected.json()).toEqual({ error });
      }

      const headers = await approve(service.url);
      const wrongUrl = await request.post('/api/ai-relay/models', { headers, data: { baseUrl: `${service.url}/different`, apiKey: mockKey, salt } });
      expect(wrongUrl.status()).toBe(403);
      expect((await request.head('/api/ai-relay/completions', { headers })).status()).toBe(403);
      expect(service.received).toEqual([]);
      const listed = await request.post('/api/ai-relay/models', { headers, data: { baseUrl: service.url, apiKey: mockKey, salt } });
      expect(await listed.json()).toEqual({ models: ['fixture-other-model', mockModel] });
      expect(listed.headers()['cache-control']).toBe('no-store');
      expect(service.received.map(({ method }) => method)).toEqual(['GET']);
    } finally {
      await service.close();
    }
  });

  test('上游連線中斷不會自動重送，擁有者可切回手動模式', async ({ page }) => {
    let disconnect = false;
    const service = await startAiService(() => '', {
      modelsResponse: () => disconnect ? null : { status: 200, body: JSON.stringify({ data: [{ id: mockModel }] }) },
    });
    try {
      await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await configureAi(page, service.url);
      disconnect = true;
      const failed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/ai-relay/models'
        && response.request().method() === 'POST');
      await page.getByRole('button', { name: '列出模型' }).click();
      expect((await failed).status()).toBe(502);
      await expect(page.getByRole('alert')).toBeVisible();
      expect(service.received.map(({ method }) => method)).toEqual(['GET', 'GET']);
      await expect(page.getByRole('article', { name: '候選卡片 1' })).toHaveCount(0);

      await page.getByRole('button', { name: '手動模式' }).click();
      await expect(page.getByLabel('API 金鑰', { exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: '產生純文字提示詞' }).click();
      await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/3 × 4 = 12/);
      await evaluateReply(page, cardReply(await promptRequestId(page), ['summary']));
      const accepted = watchAcceptance(page, 201);
      await page.getByRole('article', { name: '候選卡片 1' }).getByRole('button', { name: '認收' }).click();
      expect((await accepted).ok()).toBe(true);
    } finally {
      await service.close();
    }
  });

  test('轉發診斷區分 HTTP 拒絕與格式錯誤，不記錄回覆或金鑰', async ({ page }) => {
    const privateReply = 'fixture-provider-body-must-not-appear';
    let modelResponse = { status: 401, body: JSON.stringify({ error: { message: privateReply } }) };
    const service = await startAiService(() => '', { modelsResponse: () => modelResponse });
    const clientLog: string[] = [];
    page.on('console', (message) => {
      if (message.text().startsWith('[UtoMind AI]')) clientLog.push(message.text());
    });
    try {
      await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await page.getByRole('textbox', { name: '服務網址' }).fill(service.url);
      await page.getByLabel('API 金鑰', { exact: true }).fill(mockKey);
      await page.getByRole('button', { name: '同意 AI 轉發' }).click();

      const alert = page.getByRole('alert');
      for (const testCase of [
        { status: 401, body: modelResponse.body, hint: '檢查 API 金鑰' },
        { status: 404, body: modelResponse.body, hint: 'API 基底網址' },
        { status: 200, body: `<html>${privateReply}</html>`, hint: '不是有效的 JSON' },
        { status: 200, body: JSON.stringify({ error: privateReply }), hint: 'data[].id' },
      ]) {
        modelResponse = testCase;
        const relayed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/ai-relay/models'
          && response.request().method() === 'POST');
        await page.getByRole('button', { name: '列出模型' }).click();
        const failed = await relayed;
        expect(failed.status()).toBe(502);
        expect(failed.headers()['cache-control']).toBe('no-store');
        expect(await failed.text()).not.toContain(privateReply);
        await expect(alert).toContainText(testCase.hint);
        await expect(alert).not.toContainText(privateReply);
        await page.getByText('查看轉發診斷', { exact: true }).click();
        const diagnostic = page.getByRole('group', { name: 'AI 轉發診斷' });
        await expect(diagnostic).toContainText('GET /models');
        await expect(diagnostic).toContainText(`HTTP ${testCase.status}`);
        await expect(diagnostic).not.toContainText(privateReply);
      }
      expect(clientLog).toHaveLength(4);
      const workerLog = readFileSync(process.env.UTOMIND_FIXTURE_LOG!, 'utf8');
      for (const value of [privateReply, mockKey, service.url]) {
        expect(clientLog.join('\n')).not.toContain(value);
        expect(workerLog).not.toContain(value);
      }
    } finally {
      await service.close();
    }
  });

  test('本 App 及轉址的目的地不會收到服務金鑰或出題依據', async ({ page, baseURL }) => {
    const app = new URL(baseURL!);
    const target = await startAiService(() => '不應收到轉址請求');
    const service = await startAiService(() => '', { redirectCompletion: `${target.url}/chat/completions` });
    try {
      await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      const attemptedModels: string[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).pathname.endsWith('/models')) attemptedModels.push(request.url());
      });
      const url = page.getByRole('textbox', { name: '服務網址' });
      await page.getByLabel('API 金鑰', { exact: true }).fill(mockKey);
      await url.fill(`https://${app.hostname}/api`);
      await page.getByRole('button', { name: '同意 AI 轉發' }).click();
      await expect(page.getByRole('alert')).toContainText('AI 服務網址不能指向本 App');
      expect(attemptedModels).toEqual([]);

      await configureAi(page, service.url);
      const response = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/ai-relay/completions'
        && response.request().method() === 'POST');
      await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
      await expect(page.getByRole('alert')).toContainText('拒絕服務要求的轉址');
      const failed = await response;
      expect(failed.headers().location).toBeUndefined();
      expect(await failed.json()).toEqual({ error: 'ai_upstream_http', upstreamStatus: 307 });
      expect(service.received).toMatchObject([{ method: 'GET' }, { method: 'POST' }]);
      expect(target.preflights).toEqual([]);
      expect(target.received).toEqual([]);
    } finally {
      await Promise.all([service.close(), target.close()]);
    }
  });
}
