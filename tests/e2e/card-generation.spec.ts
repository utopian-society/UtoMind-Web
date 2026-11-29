import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, type Browser, type Page, type Request, type Route } from '@playwright/test';
import fixture from '../harness/fixture.json' with { type: 'json' };

function fixtureTime(now: number) {
  return { 'X-UtoMind-Fixture-Now': String(now) };
}

function ownerAt(now: number) {
  return { Authorization: `Bearer ${fixture.token}`, ...fixtureTime(now) };
}

async function startNote(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
}

async function startCardGeneration(page: Page) {
  await startNote(page);
  await page.getByRole('textbox', { name: '提示題' }).fill('倍數怎麼算？');
  await page.getByRole('textbox', { name: '回想作答', exact: true }).fill('3 × 4 = 12');
  await page.getByRole('textbox', { name: '全篇小結' }).fill('乘法表示等量相加。');
  const rowId = (await page.locator('[data-note-row-id]').getAttribute('data-note-row-id'))!;
  await page.getByRole('button', { name: '確認完成' }).click();
  const loaded = page.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith('/api/notes/') && response.request().method() === 'GET' && response.ok());
  await page.getByRole('button', { name: '產生純文字提示詞' }).click();
  await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/3 × 4 = 12/);
  const { id } = await (await loaded).json();
  return { noteId: String(id), rowId, requestId: await promptRequestId(page) };
}

async function promptRequestId(page: Page) {
  const prompt = await page.getByRole('textbox', { name: '純文字提示詞' }).inputValue();
  return requestIdFromPrompt(prompt);
}

function requestIdFromPrompt(prompt: string) {
  const match = /"requestId":"([0-9a-f-]{36})"/.exec(prompt);
  expect(match, '提示詞應要求 AI 回覆本次產卡的識別碼').not.toBeNull();
  return match![1];
}

function cardReply(requestId: string, sources: string[], front = '三乘四是多少？', back = '12') {
  return JSON.stringify({ requestId, cards: [{
    front: [{ type: 'paragraph', text: front }],
    back: [{ type: 'paragraph', text: back }],
    sources,
  }] });
}

async function evaluateReply(page: Page, reply: string) {
  await page.getByRole('textbox', { name: 'AI 回覆' }).fill(reply);
  await page.getByRole('button', { name: '驗證 AI 回覆' }).click();
}

function fixtureKey(page: Page) {
  return page.evaluate((slot) => sessionStorage.getItem(slot)!, fixture.keySlot);
}

async function secondDevice(browser: Browser, page: Page) {
  const origin = new URL(page.url()).origin;
  const context = await browser.newContext({ baseURL: origin });
  await context.addInitScript(({ slot, key }) => sessionStorage.setItem(slot, key),
    { slot: fixture.keySlot, key: await fixtureKey(page) });
  return context;
}

async function openSavedNote(page: Page, id: string) {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
}

async function completeNewVersion(page: Page, summary: string) {
  await page.getByRole('textbox', { name: '全篇小結' }).fill(summary);
  await page.getByRole('button', { name: '確認完成' }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
}

async function deleteOpenNote(page: Page) {
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '刪除筆記' }).click();
}

async function holdNextCardWrite(page: Page, path = '**/api/cards/*') {
  let hold!: (route: Route) => void;
  const held = new Promise<Route>((resolve) => { hold = resolve; });
  await page.route(path, hold, { times: 1 });
  return { held };
}

function watchAcceptance(page: Page, status?: number) {
  return page.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith('/api/cards/') && response.request().method() === 'PUT'
    && (status === undefined || response.status() === status));
}

function watchCardEdit(page: Page, id: string) {
  return page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/cards/${id}` && response.request().method() === 'PATCH');
}

async function decryptFixtureCard(page: Page, id: string, envelope: { nonce: string; ciphertext: string }) {
  const key = Buffer.from(await fixtureKey(page), 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64url'));
  decipher.setAAD(Buffer.from(`UtoMind JSON v1\0card:${id}`));
  decipher.setAuthTag(ciphertext.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8'));
}

const mockModel = 'fixture-multiplication';
const mockKey = 'sk-fixture-ai-only';

async function startAiService(
  appOrigin: string,
  complete: (prompt: string) => unknown,
  options: { allowOrigin?: (path: string) => boolean; redirectCompletion?: string } = {},
) {
  const received: { method: string; path: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const preflights: string[] = [];
  const server = createServer(async (request, response) => {
    const path = request.url!;
    if (options.allowOrigin?.(path) !== false) {
      response.setHeader('Access-Control-Allow-Origin', appOrigin);
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      response.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    }
    if (request.method === 'OPTIONS') {
      preflights.push(path);
      response.writeHead(204).end();
      return;
    }
    let body = '';
    for await (const chunk of request.setEncoding('utf8')) body += chunk;
    received.push({ method: request.method!, path, headers: request.headers, body });
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'GET' && path === '/provider/v1/models') {
      response.end(JSON.stringify({ data: [{ id: 'fixture-other-model' }, { id: mockModel }] }));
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
    url: `http://127.0.0.1:${address.port}/provider/v1`,
    received,
    preflights,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function watchSettingsSave(page: Page) {
  return page.waitForResponse((response) => new URL(response.url()).pathname === '/api/ai-settings'
    && response.request().method() === 'PUT');
}

async function configureAi(page: Page, url: string, submitLabel = '送出出題依據並產卡') {
  await page.getByRole('textbox', { name: '服務網址' }).fill(`${url}/`);
  await page.getByLabel('API 金鑰', { exact: true }).fill(mockKey);
  await page.getByRole('button', { name: '列出模型' }).click();
  await page.getByRole('combobox', { name: '模型' }).selectOption(mockModel);
  const saved = watchSettingsSave(page);
  await page.getByRole('button', { name: '儲存 AI 設定' }).click();
  await expect(page.getByRole('button', { name: submitLabel })).toBeEnabled();
  return saved;
}

function fixtureD1(command: string) {
  return execFileSync('wrangler', [
    'd1', 'execute', 'DB', '--local', '--config', 'tests/harness/wrangler.toml',
    '--persist-to', process.env.UTOMIND_FIXTURE_STATE!, '--json', '--command', command,
  ], { encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
}

// Each test starts with a new data key. Remove only its own cards from the shared D1 fixture.
const fixtureCards = new WeakMap<Page, Set<string>>();
test.beforeEach(({ page }) => {
  const ids = new Set<string>();
  fixtureCards.set(page, ids);
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    const match = /^\/api\/cards\/([0-9a-f-]{36})$/.exec(path);
    if (match && response.request().method() === 'PUT' && response.status() === 201) ids.add(match[1]);
  });
});
test.afterEach(({ page }) => {
  const ids = fixtureCards.get(page);
  if (ids?.size) fixtureD1(`DELETE FROM cards WHERE id IN (${[...ids].map((id) => `'${id}'`).join(', ')})`);
});

async function acceptCards(page: Page, requestId: string, drafts: { front: string; sources: string[] }[]) {
  await evaluateReply(page, JSON.stringify({ requestId, cards: drafts.map(({ front, sources }) => ({
    front: [{ type: 'paragraph', text: front }],
    back: [{ type: 'paragraph', text: '原卡答案' }],
    sources,
  })) }));
  const ids: string[] = [];
  for (const { front } of drafts) {
    const candidate = page.getByRole('article', { name: /候選卡片/ }).filter({ hasText: front });
    const saved = watchAcceptance(page, 201);
    await candidate.getByRole('button', { name: '認收' }).click();
    const { id } = await (await saved).json();
    ids.push(id);
    await expect(candidate).toHaveCount(0);
  }
  return ids;
}

test('未完成筆記只提醒引用已改動筆記列的卡，小結及多處引用也獨立比較', async ({ page }) => {
  await startNote(page);
  const first = page.getByRole('group', { name: '筆記列 1' });
  await first.getByRole('textbox', { name: '提示題' }).fill('第一列提示');
  await first.getByRole('textbox', { name: '回想作答', exact: true }).fill('第一列答案');
  await page.getByRole('button', { name: '新增筆記列' }).click();
  const second = page.getByRole('group', { name: '筆記列 2' });
  await second.getByRole('textbox', { name: '提示題' }).fill('第二列提示');
  const secondRecall = second.getByRole('textbox', { name: '回想作答', exact: true });
  await secondRecall.fill('第二列答案');
  await page.getByRole('textbox', { name: '全篇小結' }).fill('本篇小結');
  const note = page.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith('/api/notes/') && response.request().method() === 'GET' && response.ok());
  await page.getByRole('button', { name: '確認完成' }).click();
  await page.getByRole('button', { name: '產生純文字提示詞' }).click();
  await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/第二列答案/);
  const { id: noteId } = await (await note).json();
  const firstId = (await first.getAttribute('data-note-row-id'))!;
  const secondId = (await second.getAttribute('data-note-row-id'))!;
  const fronts = ['只引用第一列', '只引用第二列', '引用第二列和小結', '只引用小結'];
  await acceptCards(page, await promptRequestId(page), [
    { front: fronts[0], sources: [firstId] },
    { front: fronts[1], sources: [secondId] },
    { front: fronts[2], sources: [secondId, 'summary'] },
    { front: fronts[3], sources: ['summary'] },
  ]);

  const back = page.getByRole('button', { name: /返回筆記列表/ });
  const openLibrary = page.getByRole('button', { name: '卡庫' });
  const reminder = (front: string) => page.getByRole('article', { name: /卡片/ })
    .filter({ hasText: front }).getByText('卡片更新提醒', { exact: true });
  await secondRecall.fill('');
  await expect(page.getByText('未完成', { exact: true })).toBeVisible();
  await back.click();
  await openLibrary.click();
  await expect(reminder(fronts[1])).toBeVisible();
  await expect(reminder(fronts[2])).toBeVisible();
  await expect(reminder(fronts[0])).toHaveCount(0);
  await expect(reminder(fronts[3])).toHaveCount(0);

  await back.click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` }).click();
  await secondRecall.fill('第二列答案');
  await page.getByRole('textbox', { name: '全篇小結' }).fill('本篇小結變更');
  await back.click();
  await openLibrary.click();
  await expect(reminder(fronts[2])).toBeVisible();
  await expect(reminder(fronts[3])).toBeVisible();
  await expect(reminder(fronts[0])).toHaveCount(0);
  await expect(reminder(fronts[1])).toHaveCount(0);
});

test('開啟卡庫及逐張保留不同來源的卡，只讀取整冊密文快照', async ({ page }) => {
  const first = await startCardGeneration(page);
  const [firstId] = await acceptCards(page, first.requestId, [{ front: '第一份筆記的卡', sources: [first.rowId] }]);
  const second = await startCardGeneration(page);
  const [secondId] = await acceptCards(page, second.requestId, [{ front: '第二份筆記的卡', sources: ['summary'] }]);
  expect(first.noteId).not.toBe(second.noteId);

  const back = page.getByRole('button', { name: /返回筆記列表/ });
  await completeNewVersion(page, '第二份筆記的小結已變動');
  await back.click();
  await openSavedNote(page, first.noteId);
  await page.getByRole('textbox', { name: '回想作答', exact: true }).fill('第一份筆記的作答已變動');
  await back.click();

  const requests: string[] = [];
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith('/api/notes/') || pathname.startsWith('/api/cards')) {
      requests.push(`${request.method()} ${pathname}${search}`);
    }
  });
  await page.getByRole('button', { name: '卡庫' }).click();
  const keepButtons = [firstId, secondId].map((id) => page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` })
    .getByRole('button', { name: '保留原卡' }));
  for (const keep of keepButtons) await expect(keep).toBeVisible();
  for (const keep of keepButtons) {
    await keep.click();
    await expect(keep).toHaveCount(0);
  }
  expect(requests).toEqual([
    'GET /api/cards',
    'GET /api/notes/snapshot',
    `PATCH /api/cards/${firstId}`,
    'GET /api/notes/snapshot',
    `PATCH /api/cards/${secondId}`,
    'GET /api/notes/snapshot',
  ]);
});

test('手動改寫只開放給已重新完成來源的提醒卡，可放棄或修改後採用並保留進度', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { noteId, rowId, requestId } = await startCardGeneration(page);
  const now = Date.UTC(2000, 0, 2, 12);
  await page.context().setExtraHTTPHeaders(fixtureTime(now));
  const originalFront = '原卡題目含有舊事實';
  const accepted = watchAcceptance(page, 201);
  const [id, unchangedId] = await acceptCards(page, requestId, [
    { front: originalFront, sources: ['summary'] },
    { front: '未受小結變動影響的卡', sources: [rowId] },
  ]);
  const originalEnvelope = (await accepted).request().postDataJSON().envelope;
  const path = `/api/cards/${id}`;
  const headers = ownerAt(now);
  const rated = await page.request.post(`${path}/review`, { headers, data: { scheduleVersion: 0, rating: 'good' } });
  expect(rated.ok()).toBe(true);
  const schedule = await rated.json();

  const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
  await recall.fill('3 × 4 = 15');
  await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
  await page.getByRole('button', { name: '標記所選字詞' }).click();
  await page.getByRole('textbox', { name: '更正文字' }).fill('12');
  await page.getByRole('textbox', { name: '全篇小結' }).fill('三組各四個，一起是十二。');
  const close = page.getByRole('button', { name: /返回筆記列表/ });
  const library = page.getByRole('button', { name: '卡庫' });
  const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
  const reminder = card.getByText('卡片更新提醒', { exact: true });
  const openRewrite = card.getByRole('button', { name: '請 AI 建議改寫' });
  const suggestion = card.getByRole('article', { name: '改寫建議' });
  await close.click();
  await library.click();
  await expect(reminder).toBeVisible();
  await expect(openRewrite).toHaveCount(0);
  await expect(card.getByRole('button', { name: '手動改卡' })).toBeEnabled();
  await expect(card.getByRole('button', { name: '保留原卡' })).toBeEnabled();
  await close.click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` }).click();
  await page.getByRole('button', { name: '確認完成' }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
  await close.click();

  const notePaths: string[] = [];
  const cardWrites: string[] = [];
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith('/api/notes/')) notePaths.push(`${request.method()} ${pathname}${search}`);
    if (pathname.startsWith('/api/cards/') && request.method() !== 'GET') cardWrites.push(`${request.method()} ${pathname}`);
  });
  await library.click();
  await openRewrite.click();
  const prompt = page.getByRole('textbox', { name: '純文字提示詞' });
  await expect(prompt).toHaveValue(/3 × 4 = 12/);
  for (const excluded of ['3 × 4 = 15', originalFront, '原卡答案']) await expect(prompt).not.toHaveValue(new RegExp(excluded));
  await card.getByRole('button', { name: '複製提示詞' }).click();
  await expect(card.getByText('已複製提示詞。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await prompt.inputValue());
  const firstRequest = await promptRequestId(page);
  await evaluateReply(page, cardReply(firstRequest, [noteId]));
  await expect(card.getByRole('alert')).toContainText('AI 回覆的格式或來源引用不符合要求');
  await expect(suggestion).toHaveCount(0);
  await evaluateReply(page, `\`\`\`json\n${cardReply(firstRequest, [rowId])}\n\`\`\``);
  await expect(suggestion).toContainText('三乘四是多少？');
  await suggestion.getByRole('radio', { name: '重設複習進度' }).check();
  await suggestion.getByRole('button', { name: '放棄改寫' }).click();
  await expect(reminder).toBeVisible();
  await expect(suggestion).toHaveCount(0);
  expect(cardWrites).toEqual([]);
  const stored = await page.request.get('/api/cards', { headers });
  expect((await stored.json()).cards).toContainEqual({ ...schedule, contentVersion: 1, envelope: originalEnvelope });

  await openRewrite.click();
  const nextRequest = await promptRequestId(page);
  expect(nextRequest).not.toBe(firstRequest);
  await expect(suggestion).toHaveCount(0);
  await expect(page.getByRole('article', { name: `卡片 ${unchangedId.slice(0, 8)}` })
    .getByRole('button', { name: '請 AI 建議改寫' })).toHaveCount(0);
  await evaluateReply(page, cardReply(nextRequest, [rowId]));
  await suggestion.getByRole('button', { name: '編輯雙面' }).click();
  await suggestion.getByRole('textbox', { name: '背面', exact: true }).fill('十二，因為是三組四個。');
  await expect(suggestion.getByRole('radio', { name: '保留複習進度' })).toBeChecked();
  const adopting = watchCardEdit(page, id);
  await suggestion.getByRole('button', { name: '採用改寫' }).click();
  const result = await adopting;
  expect(await result.json()).toEqual({ ...schedule, contentVersion: 2 });
  await expect(card.getByText('十二，因為是三組四個。', { exact: true })).toBeVisible();
  await expect(reminder).toHaveCount(0);
  const body = result.request().postDataJSON();
  expect(body).toEqual({ baseVersion: 1, notebookGeneration: expect.any(Number), envelope: {
    format: 1, nonce: expect.any(String), ciphertext: expect.any(String),
  } });
  const clear = await decryptFixtureCard(page, id, body.envelope);
  expect(clear).toMatchObject({ source: { noteId, references: [{ id: rowId, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }] } });
  expect(cardWrites).toEqual([`PATCH ${path}`]);
  expect(new Set(notePaths)).toEqual(new Set(['GET /api/notes/snapshot']));
});

for (const changedNote of ['來源筆記', '其他筆記'] as const) {
  test(`採用改寫遇到另一台裝置儲存${changedNote}時重新核對來源`, async ({ page, browser }) => {
    const { noteId, requestId } = await startCardGeneration(page);
    const original = '尚未採用建議的原卡';
    const [id] = await acceptCards(page, requestId, [{ front: original, sources: ['summary'] }]);
    await completeNewVersion(page, '已確認的新小結，提示擁有者改寫卡片。');
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '卡庫' }).click();
    const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    await card.getByRole('button', { name: '請 AI 建議改寫' }).click();
    await evaluateReply(page, cardReply(await promptRequestId(page), ['summary']));
    const suggestion = card.getByRole('article', { name: '改寫建議' });
    await suggestion.getByRole('button', { name: '編輯雙面' }).click();
    const answer = suggestion.getByRole('textbox', { name: '背面', exact: true });
    await answer.fill('採用前編輯的草稿。');

    const other = await secondDevice(browser, page);
    try {
      const device = await other.newPage();
      const sourceChanged = changedNote === '來源筆記';
      if (sourceChanged) await openSavedNote(device, noteId);
      else await startCardGeneration(device);
      const path = `/api/cards/${id}`;
      const { held } = await holdNextCardWrite(page, `**${path}`);
      const attempt = watchCardEdit(page, id);
      const retry = sourceChanged ? null : page.waitForResponse((response) =>
        new URL(response.url()).pathname === path && response.request().method() === 'PATCH' && response.ok());
      const adopt = suggestion.getByRole('button', { name: '採用改寫' });
      await adopt.click();
      const route = await held;
      try {
        await completeNewVersion(device, '另一台裝置剛重新完成的小結。');
      } finally {
        await route.continue();
      }
      const conflict = await attempt;
      expect(conflict.status()).toBe(409);
      expect(await conflict.json()).toEqual({ error: 'notebook_changed' });

      if (retry) {
        const updated = await retry;
        expect(updated.request().postDataJSON().notebookGeneration)
          .toBeGreaterThan(conflict.request().postDataJSON().notebookGeneration);
        expect(await updated.json()).toMatchObject({ id, contentVersion: 2 });
        await expect(card.getByText('採用前編輯的草稿。', { exact: true })).toBeVisible();
      } else {
        await expect(card.getByRole('alert')).toContainText('請使用最新完成版本重新取得改寫建議');
        await expect(answer).toHaveValue('採用前編輯的草稿。');
        await expect(adopt).toBeDisabled();
        const stored = await other.request.get('/api/cards', { headers: { Authorization: `Bearer ${fixture.token}` } });
        expect((await stored.json()).cards).toContainEqual(expect.objectContaining({ id, contentVersion: 1 }));
        await card.getByRole('button', { name: '產生純文字提示詞' }).click();
        await expect(card.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/另一台裝置剛重新完成的小結/);
        await expect(suggestion).toHaveCount(0);
      }
    } finally {
      await other.close();
    }
  });
}

test('保留原卡只確認這次勘誤變動且不改進度，來源再變仍提醒', async ({ page }) => {
  const { noteId, rowId, requestId } = await startCardGeneration(page);
  const now = Date.UTC(2000, 0, 2, 12);
  await page.context().setExtraHTTPHeaders(fixtureTime(now));
  const front = '保留這張私密卡片';
  const [id] = await acceptCards(page, requestId, [{ front, sources: [rowId] }]);
  const path = `/api/cards/${id}`;
  const headers = ownerAt(now);
  const rated = await page.request.post(`${path}/review`, { headers, data: { scheduleVersion: 0, rating: 'good' } });
  expect(rated.ok()).toBe(true);
  const schedule = await rated.json();
  const before = await page.request.get('/api/cards', { headers });
  const original = (await before.json()).cards.find((card: { id: string }) => card.id === id);
  const originalDocument = await decryptFixtureCard(page, id, original.envelope);

  const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
  await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
  await page.getByRole('button', { name: '標記所選字詞' }).click();
  await page.getByRole('textbox', { name: '更正文字' }).fill('十二');
  await recall.fill('這是第一次無法定位的原作答');
  await expect(page.getByText(/重新選取或移除.*失效的勘誤/)).toBeVisible();

  const back = page.getByRole('button', { name: /返回筆記列表/ });
  const openLibrary = page.getByRole('button', { name: '卡庫' });
  const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
  const reminder = card.getByText('卡片更新提醒', { exact: true });
  await back.click();
  await openLibrary.click();
  await expect(reminder).toBeVisible();
  const keep = card.getByRole('button', { name: '保留原卡' });
  await expect(keep).toBeVisible();
  const kept = watchCardEdit(page, id);
  await keep.click();
  const response = await kept;
  expect(response.ok()).toBe(true);
  expect(await response.json()).toEqual({ ...schedule, contentVersion: 2 });
  await expect(reminder).toHaveCount(0);
  await expect(card).toContainText(front);

  const body = response.request().postDataJSON();
  expect(body).toEqual({ baseVersion: 1, envelope: {
    format: 1, nonce: expect.any(String), ciphertext: expect.any(String),
  } });
  const checked = await decryptFixtureCard(page, id, body.envelope);
  expect(checked).toEqual({ ...originalDocument, source: { ...originalDocument.source, references: [{
    id: rowId, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  }] } });
  expect(checked.source.references[0].fingerprint).not.toBe(originalDocument.source.references[0].fingerprint);
  const dump = fixtureD1(`SELECT * FROM cards WHERE id = '${id}'`);
  const stored = JSON.parse(dump)[0].results[0];
  expect(JSON.parse(stored.envelope)).toEqual(body.envelope);
  const publicData = response.request().url() + response.request().postData() + dump;
  for (const value of [noteId, rowId, front, checked.source.references[0].fingerprint]) {
    expect(publicData).not.toContain(value);
  }

  await back.click();
  await openLibrary.click();
  await expect(card).toContainText(front);
  await expect(reminder).toHaveCount(0);
  await back.click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` }).click();
  await recall.fill('第二次變動，勘誤仍然無法定位');
  await back.click();
  await openLibrary.click();
  await expect(reminder).toBeVisible();
});

test('接近 256 KiB 的原卡可反覆保留，來源引用與雙面及進度維持原樣', async ({ page }) => {
  const { noteId, requestId } = await startCardGeneration(page);
  const now = Date.UTC(2000, 0, 2, 12);
  await page.context().setExtraHTTPHeaders(fixtureTime(now));
  const front = '近上限卡片';
  await evaluateReply(page, cardReply(requestId, ['summary'], front, 'a'.repeat(196_132)));
  const accepted = watchAcceptance(page);
  await page.getByRole('article', { name: '候選卡片 1' }).getByRole('button', { name: '認收' }).click();
  const creation = await accepted;
  expect(creation.status()).toBe(201);
  const { id } = await creation.json();
  const creationBytes = Buffer.byteLength(creation.request().postData()!);
  expect(creationBytes).toBeGreaterThan(262_130);
  expect(creationBytes).toBeLessThanOrEqual(262_144);
  const originalEnvelope = creation.request().postDataJSON().envelope;
  const original = await decryptFixtureCard(page, id, originalEnvelope);
  await expect(page.getByRole('article', { name: '候選卡片 1' })).toHaveCount(0);
  const rated = await page.request.post(`/api/cards/${id}/review`, {
    headers: ownerAt(now), data: { scheduleVersion: 0, rating: 'good' },
  });
  expect(rated.ok()).toBe(true);
  const schedule = await rated.json();

  const back = page.getByRole('button', { name: /返回筆記列表/ });
  const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
  const openNote = page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` });
  for (const [index, summary] of ['改過的小結', '', '乘法表示等量相加。'].entries()) {
    if (index > 0) await openNote.click();
    await page.getByRole('textbox', { name: '全篇小結' }).fill(summary);
    await back.click();
    await page.getByRole('button', { name: '卡庫' }).click();
    const keep = card.getByRole('button', { name: '保留原卡' });
    const kept = watchCardEdit(page, id);
    await keep.click();
    const response = await kept;
    const editBytes = Buffer.byteLength(response.request().postData()!);
    expect(response.status(), `認收 ${creationBytes} 位元組，保留 ${editBytes} 位元組`).toBe(200);
    expect(await response.json()).toEqual({ ...schedule, contentVersion: index + 2 });
    const { envelope } = response.request().postDataJSON();
    expect(envelope.ciphertext.length).toBeLessThanOrEqual(originalEnvelope.ciphertext.length);
    const updated = await decryptFixtureCard(page, id, envelope);
    expect(updated).toEqual({ ...original, source: { ...original.source, references: [
      { id: 'summary', fingerprint: updated.source.references[0].fingerprint },
    ] } });
    await expect(keep).toHaveCount(0);
    await back.click();
  }
});

test('舊卡片讀取已確認的指紋與缺失引用，下次儲存只寫入單一指紋', async ({ page }) => {
  const { rowId, requestId } = await startCardGeneration(page);
  const front = '已有舊格式確認記錄的卡片';
  const accepted = watchAcceptance(page, 201);
  const [id] = await acceptCards(page, requestId, [{ front, sources: [rowId, 'summary'] }]);
  const original = await decryptFixtureCard(page, id, (await accepted).request().postDataJSON().envelope);
  const [row, summary] = original.source.references;
  const oldFingerprint = `${row.fingerprint[0] === '0' ? '1' : '0'}${row.fingerprint.slice(1)}`;
  const legacy = { ...original, source: { ...original.source, references: [
    { id: rowId, fingerprint: oldFingerprint, checkedFingerprint: row.fingerprint },
    { ...summary, checkedFingerprint: null },
  ] } };
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(await fixtureKey(page), 'base64'), nonce);
  cipher.setAAD(Buffer.from(`UtoMind JSON v1\0card:${id}`));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(legacy), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  const seeded = await page.request.patch(`/api/cards/${id}`, {
    headers: ownerAt(Date.UTC(2000, 0, 2, 12)),
    data: { baseVersion: 1, envelope: { format: 1, nonce: nonce.toString('base64url'), ciphertext: ciphertext.toString('base64url') } },
  });
  expect(seeded.status()).toBe(200);

  await page.getByRole('textbox', { name: '全篇小結' }).fill('');
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: '卡庫' }).click();
  const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
  await expect(card.getByText(front, { exact: true })).toBeVisible();
  await expect(card.getByText('卡片更新提醒', { exact: true })).toHaveCount(0);
  await expect(card.getByText(/暫時無法核對來源/)).toHaveCount(0);

  await card.getByRole('button', { name: '手動改卡' }).click();
  const saving = watchCardEdit(page, id);
  await card.getByRole('button', { name: '儲存卡片' }).click();
  const saved = await saving;
  expect(saved.status()).toBe(200);
  const updated = await decryptFixtureCard(page, id, saved.request().postDataJSON().envelope);
  expect(updated).toEqual({ ...original, source: { ...original.source, references: [
    row, { id: 'summary', fingerprint: expect.any(String) },
  ] } });
  await expect(card.getByRole('button', { name: '手動改卡' })).toBeEnabled();
});

test('卡片編輯的版本位數與進度重設欄位不會擠掉既有密文額度', async ({ page }) => {
  const { requestId } = await startCardGeneration(page);
  const [id] = await acceptCards(page, requestId, [{ front: '編輯大小上限', sources: ['summary'] }]);
  const now = Date.UTC(2000, 0, 2, 12);
  const headers = ownerAt(now);
  const path = `/api/cards/${id}`;
  // The exact 256 KiB legacy PATCH leaves this much room for opaque ciphertext.
  const envelope = { format: 1, nonce: 'A'.repeat(16), ciphertext: 'A'.repeat(262_060) };
  expect(Buffer.byteLength(JSON.stringify({ baseVersion: 1, envelope }))).toBe(262_144);
  for (let baseVersion = 1; baseVersion <= 10; baseVersion += 1) {
    const response = await page.request.patch(path, { headers, data: { baseVersion, envelope } });
    expect(response.status(), `內容底稿版本 ${baseVersion}`).toBe(200);
  }

  const reset = await page.request.patch(path, { headers, data: { baseVersion: 11, envelope, resetScheduleVersion: 0 } });
  expect(reset.status()).toBe(200);
  expect(await reset.json()).toEqual({ id, contentVersion: 12, scheduleVersion: 1, lastReviewedAt: null, dueAt: now });

  // All three version fields can use their maximum width without rejecting the legacy ciphertext as too large.
  const maxVersions = await page.request.patch(path, { headers, data: {
    baseVersion: Number.MAX_SAFE_INTEGER - 1, envelope,
    notebookGeneration: Number.MAX_SAFE_INTEGER, resetScheduleVersion: Number.MAX_SAFE_INTEGER - 1,
  } });
  expect(maxVersions.status()).toBe(409);
  expect(await maxVersions.json()).toEqual({ error: 'notebook_changed' });

  const tooLarge = { ...envelope, ciphertext: `${envelope.ciphertext}AA` };
  const rejected = await page.request.patch(path, { headers, data: { baseVersion: 12, envelope: tooLarge } });
  expect(rejected.status()).toBe(413);
});

test('改寫儲存須同時符合筆記世代、卡片內容及選擇重設時的排程版本', async ({ page }) => {
  const { requestId } = await startCardGeneration(page);
  const now = Date.UTC(2000, 0, 2, 12);
  const headers = ownerAt(now);
  await page.context().setExtraHTTPHeaders(fixtureTime(now));
  const accepted = watchAcceptance(page, 201);
  const [id] = await acceptCards(page, requestId, [{ front: '需要比對版本的卡片', sources: ['summary'] }]);
  const { notebookGeneration: previousGeneration, envelope } = (await accepted).request().postDataJSON();
  const path = `/api/cards/${id}`;
  const readCard = async () => {
    const response = await page.request.get('/api/cards', { headers });
    return (await response.json()).cards.find((card: { id: string }) => card.id === id);
  };

  await completeNewVersion(page, '其他裝置也能完成的新版本。');
  const snapshot = await page.request.get('/api/notes/snapshot', { headers });
  const { notebookGeneration } = await snapshot.json();
  expect(notebookGeneration).toBeGreaterThan(previousGeneration);
  const review = await page.request.post(`${path}/review`, { headers, data: { scheduleVersion: 0, rating: 'good' } });
  expect(review.ok()).toBe(true);
  const schedule = await review.json();
  const edit = { baseVersion: 1, envelope, notebookGeneration };

  for (const options of [{}, { resetScheduleVersion: 1 }]) {
    const staleSource = await page.request.patch(path, { headers, data: { ...edit, ...options, notebookGeneration: previousGeneration } });
    expect(staleSource.status()).toBe(409);
    expect(await staleSource.json()).toEqual({ error: 'notebook_changed' });
  }
  const staleReview = await page.request.patch(path, { headers, data: { ...edit, resetScheduleVersion: 0 } });
  expect(staleReview.status()).toBe(409);
  expect(await staleReview.json()).toEqual({ error: 'card_changed' });
  expect(await readCard()).toEqual({ ...schedule, contentVersion: 1, envelope });

  const kept = await page.request.patch(path, { headers, data: edit });
  expect(kept.status()).toBe(200);
  expect(await kept.json()).toEqual({ ...schedule, contentVersion: 2 });
  const staleCard = await page.request.patch(path, { headers, data: { ...edit, resetScheduleVersion: 1 } });
  expect(staleCard.status()).toBe(409);
  expect(await staleCard.json()).toEqual({ error: 'card_changed' });
  const reset = await page.request.patch(path, { headers, data: { ...edit, baseVersion: 2, resetScheduleVersion: 1 } });
  expect(reset.status()).toBe(200);
  expect(await readCard()).toEqual({ id, contentVersion: 3, scheduleVersion: 2, lastReviewedAt: null, dueAt: now, envelope });
});

test('手動改卡可保留併發複習或重設，同張卡的舊底稿不會覆蓋新版', async ({ page }) => {
  const { requestId } = await startCardGeneration(page);
  const now = Date.UTC(2000, 0, 2, 12);
  await page.context().setExtraHTTPHeaders(fixtureTime(now));
  const [id] = await acceptCards(page, requestId, [{ front: '請手動改寫這張卡片', sources: ['summary'] }]);
  const path = `/api/cards/${id}`;
  const rate = (reviewedAt: number, scheduleVersion: number) => page.request.post(`${path}/review`, {
    headers: ownerAt(reviewedAt), data: { scheduleVersion, rating: 'again' },
  });
  await page.getByRole('textbox', { name: '全篇小結' }).fill('變更後仍未確認完成的小結');
  await expect(page.getByText('未完成', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: '卡庫' }).click();
  const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
  const reminder = card.getByText('卡片更新提醒', { exact: true });
  const answer = card.getByRole('textbox', { name: '背面', exact: true });
  const edit = async (text: string) => {
    await card.getByRole('button', { name: '手動改卡' }).click();
    await card.getByRole('button', { name: '編輯雙面' }).click();
    await answer.fill(text);
  };
  const submit = async () => {
    const writing = watchCardEdit(page, id);
    await card.getByRole('button', { name: '儲存卡片' }).click();
    return writing;
  };

  await expect(reminder).toBeVisible();
  await expect(card.getByRole('button', { name: '手動改卡' })).toBeEnabled();
  await edit('手動修過的答案');
  await expect(card.getByRole('radio', { name: '保留複習進度' })).toBeChecked();
  const firstRating = await rate(now, 0);
  expect(firstRating.ok()).toBe(true);
  const firstSchedule = await firstRating.json();
  const saved = await submit();
  expect(await saved.json()).toEqual({ ...firstSchedule, contentVersion: 2 });
  await expect(card.getByText('手動修過的答案', { exact: true })).toBeVisible();
  await expect(reminder).toHaveCount(0);

  const obsolete = await page.request.patch(path, { headers: ownerAt(now), data: saved.request().postDataJSON() });
  expect(obsolete.status()).toBe(409);
  expect(await obsolete.json()).toEqual({ error: 'card_changed' });

  await edit('重設後要複習的答案');
  const reset = card.getByRole('radio', { name: '重設複習進度' });
  await reset.check();
  const anotherRating = await rate(firstSchedule.dueAt, 1);
  expect(anotherRating.ok()).toBe(true);
  const latestSchedule = await anotherRating.json();
  const resetAt = firstSchedule.dueAt + 123;
  await page.context().setExtraHTTPHeaders(fixtureTime(resetAt));
  const conflictingReset = await submit();
  expect(conflictingReset.status()).toBe(409);
  await expect(answer).toHaveValue('重設後要複習的答案');
  const stored = await page.request.get('/api/cards', { headers: ownerAt(resetAt) });
  expect((await stored.json()).cards).toContainEqual({
    ...latestSchedule, contentVersion: 2, envelope: saved.request().postDataJSON().envelope,
  });

  await card.getByRole('button', { name: '取消編輯' }).click();
  await page.getByRole('button', { name: '重新整理卡庫' }).click();
  await edit('重設後要複習的答案');
  await reset.check();
  const restarted = await submit();
  expect(await restarted.json()).toEqual({
    id, contentVersion: 3, scheduleVersion: 3, lastReviewedAt: null, dueAt: resetAt,
  });
  await expect(card.getByText('可首次複習')).toBeVisible();
  await expect(card.getByText('重設後要複習的答案', { exact: true })).toBeVisible();
  expect((await rate(resetAt, 2)).status()).toBe(409);
  const firstAfterReset = await rate(resetAt, 3);
  expect(await firstAfterReset.json()).toEqual({ id, scheduleVersion: 4, lastReviewedAt: resetAt, dueAt: resetAt + 60_000 });
});

test('比對版本後刪除筆記會阻擋舊來源與舊草稿，已認收的卡片和進度仍在', async ({ page, browser }) => {
  const { noteId, rowId, requestId } = await startCardGeneration(page);
  const now = Date.UTC(2000, 0, 2, 12);
  await page.context().setExtraHTTPHeaders(fixtureTime(now));
  const headers = ownerAt(now);
  const [id] = await acceptCards(page, requestId, [{ front: '來源刪除後仍可複習', sources: [rowId] }]);
  const rated = await page.request.post(`/api/cards/${id}/review`, { headers, data: { scheduleVersion: 0, rating: 'good' } });
  expect(rated.ok()).toBe(true);
  const schedule = await rated.json();

  const notePath = `/api/notes/${noteId}`;
  const other = await secondDevice(browser, page);
  try {
    const device = await other.newPage();
    await openSavedNote(device, noteId);
    const remove = device.getByRole('button', { name: '刪除筆記' });
    await expect(remove).toBeEnabled();
    device.once('dialog', (dialog) => dialog.dismiss());
    await remove.click();
    await expect(device.getByText('已完成', { exact: true })).toBeVisible();

    await completeNewVersion(page, '刪除前最後完成的版本');
    const watchDeletion = () => device.waitForResponse((response) =>
      new URL(response.url()).pathname === notePath && response.request().method() === 'DELETE');
    const stale = watchDeletion();
    await deleteOpenNote(device);
    expect((await stale).status()).toBe(409);
    await expect(device.getByRole('alert')).toContainText('筆記已變更');

    await device.getByRole('button', { name: /返回筆記列表/ }).click();
    const open = device.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` });
    await open.click();
    await expect(device.getByRole('textbox', { name: '全篇小結' })).toHaveValue('刪除前最後完成的版本');
    await page.getByRole('button', { name: '產生純文字提示詞' }).click();
    await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/刪除前最後完成的版本/);
    const oldReply = cardReply(await promptRequestId(page), [rowId]);

    const deleting = watchDeletion();
    await deleteOpenNote(device);
    expect((await deleting).status()).toBe(204);
    await expect(device.getByRole('button', { name: '建立 Cornell 筆記' })).toBeVisible();
    await expect(open).toHaveCount(0);
    await evaluateReply(page, oldReply);
    await expect(page.getByRole('alert')).toContainText('來源筆記已變更、刪除或不再是已完成版本');
    await page.getByRole('textbox', { name: '全篇小結' }).fill('另一裝置還沒送出的草稿');
    await expect(page.getByRole('status')).toContainText('未儲存草稿仍在這裡');
    expect((await page.request.get(notePath, { headers })).status()).toBe(404);

    await device.route('**/api/notes/snapshot', (route) => route.fulfill({ status: 503 }), { times: 1 });
    await device.getByRole('button', { name: '卡庫' }).click();
    const card = device.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    await expect(card.getByText(/暫時無法核對來源/)).toBeVisible();
    await expect(card.getByRole('button', { name: '保留原卡' })).toHaveCount(0);
    await device.getByRole('button', { name: '重新整理卡庫' }).click();
    await expect(card.getByText(/來源筆記已刪除/)).toBeVisible();
    await expect(card.getByText('來源刪除後仍可複習')).toBeVisible();
    const stored = await device.request.get('/api/cards', { headers });
    expect((await stored.json()).cards).toContainEqual(expect.objectContaining({ ...schedule, contentVersion: 1 }));
    await card.getByRole('button', { name: '保留原卡' }).click();
    await expect(card.getByText('卡片更新提醒', { exact: true })).toHaveCount(0);
  } finally {
    await other.close();
  }
});

test('只從已儲存的完成版本複製更正後的出題依據', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await startNote(page);

  const generate = page.getByRole('button', { name: '產生純文字提示詞' });
  await expect(generate).toHaveCount(0);
  await page.getByRole('textbox', { name: '提示題' }).fill('三組四個共有幾個？');
  const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
  await recall.fill('3 × 4 = 15');
  await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
  await page.getByRole('button', { name: '標記所選字詞' }).click();
  await page.getByRole('textbox', { name: '更正文字' }).fill('12');
  await page.getByRole('button', { name: '新增補漏' }).click();
  await page.getByRole('textbox', { name: '補漏內容' }).fill('也可以用 4 + 4 + 4 核對。');
  await page.getByRole('textbox', { name: '全篇小結' }).fill('乘法表示等量相加。');
  await expect(generate).toHaveCount(0);

  await page.getByRole('button', { name: '確認完成' }).click();
  await generate.click();
  const prompt = page.getByRole('textbox', { name: '純文字提示詞' });
  await expect(prompt).toHaveValue(/3 × 4 = 12/);
  const text = await prompt.inputValue();
  expect(text).toContain('三組四個共有幾個？');
  expect(text).toContain('也可以用 4 + 4 + 4 核對。');
  expect(text).toContain('乘法表示等量相加。');
  expect(text).toContain('不得用外部知識補答');
  expect(text).toContain('JSON');
  expect(text).not.toContain('3 × 4 = 15');
  await page.getByRole('button', { name: '複製提示詞' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
});

test('驗證裸 JSON 或單一 JSON 區塊，在頁內預覽、編輯及略過候選', async ({ page }) => {
  const { rowId, requestId } = await startCardGeneration(page);
  const candidate = page.getByRole('article', { name: '候選卡片 1' });
  const reply = cardReply(requestId, [rowId, 'summary'], '<strong>三乘四是多少？</strong>');
  const fenced = `\`\`\`json\n${reply}\n\`\`\``;
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/cards') && request.method() !== 'GET') writes.push(request.url());
  });

  for (const invalid of [
    '無法產卡',
    `${fenced}\n${fenced}`,
    cardReply(requestId, ['nonexistent-row']),
    cardReply(requestId, ['nonexistent-summary']),
    cardReply(requestId, [rowId], '   '),
    JSON.stringify({ requestId, cards: [{ front: [], back: '答案', sources: [rowId] }] }),
  ]) {
    await evaluateReply(page, invalid);
    await expect(page.getByRole('alert')).toContainText('AI 回覆的格式或來源引用不符合要求');
    await expect(candidate).toHaveCount(0);
  }

  await evaluateReply(page, reply);
  await expect(candidate.getByText('<strong>三乘四是多少？</strong>', { exact: true })).toBeVisible();
  await expect(candidate.locator('strong').filter({ hasText: '三乘四是多少？' })).toHaveCount(0);
  await candidate.getByRole('button', { name: '略過' }).click();
  await expect(candidate).toHaveCount(0);

  await evaluateReply(page, fenced);
  await candidate.getByRole('button', { name: '編輯雙面' }).click();
  const toolbar = candidate.getByRole('group', { name: '內容工具列' });
  await candidate.getByRole('textbox', { name: '正面', exact: true }).fill('乘法結果是多少？');
  await toolbar.getByRole('button', { name: '插入 LaTeX' }).click();
  await candidate.getByRole('textbox', { name: '正面 · LaTeX 2' }).fill(String.raw`\frac{12}{3}`);
  await candidate.getByRole('textbox', { name: '背面', exact: true }).fill('可用等量相加驗算。');
  await toolbar.getByRole('button', { name: '插入清單' }).click();
  await candidate.getByRole('textbox', { name: '清單項目 1' }).fill('4 + 4 + 4');
  await toolbar.getByRole('button', { name: '插入表格' }).click();
  await candidate.getByRole('textbox', { name: '第 1 列第 1 欄' }).fill('12');
  await candidate.getByRole('button', { name: '預覽雙面' }).click();
  await expect(candidate.getByText('乘法結果是多少？')).toBeVisible();
  await expect(candidate.locator('math mfrac')).toHaveText('123');
  await expect(candidate.getByRole('list', { name: '背面 · 清單 2' })).toContainText('4 + 4 + 4');
  await expect(candidate.getByRole('table', { name: '背面 · 表格 3' })).toContainText('12');

  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await expect(candidate).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('逐張認收的密文可跨裝置複習，評級只更新一次且可同日再到期', async ({ page, browser }) => {
  const { noteId, rowId, requestId } = await startCardGeneration(page);
  const reply = JSON.parse(cardReply(requestId, [rowId, 'summary'], '乘法認收範例'));
  const skipped = { ...reply.cards[0], back: [{ type: 'paragraph', text: '此候選仍留在原分頁' }] };
  await evaluateReply(page, JSON.stringify({ ...reply, cards: [...reply.cards, skipped] }));
  const first = page.getByRole('article', { name: '候選卡片 1' });
  await first.getByRole('button', { name: '編輯雙面' }).click();
  const answer = '三組四個，答案為十二。';
  await first.getByRole('textbox', { name: '背面', exact: true }).fill(answer);

  const reviewedAt = Date.UTC(2000, 0, 2, 12);
  await page.context().setExtraHTTPHeaders(fixtureTime(reviewedAt));
  const other = await secondDevice(browser, page);
  try {
    const device = await other.newPage();
    const { held } = await holdNextCardWrite(page);
    const conflict = watchAcceptance(page);
    const saved = watchAcceptance(page, 201);
    await first.getByRole('button', { name: '認收' }).click();
    const route = await held;
    await startNote(device);
    await device.getByRole('textbox', { name: '提示題' }).fill('另一份筆記');
    await expect(device.getByRole('status')).toHaveText(/^已儲存 · 版本 \d+$/);
    await route.continue();
    expect((await conflict).status()).toBe(409);
    const response = await saved;
    const metadata = await response.json();
    expect(metadata.id).not.toBe(noteId);
    expect(metadata).toMatchObject({ dueAt: reviewedAt, lastReviewedAt: null, scheduleVersion: 0 });
    await expect(page.getByText('此候選仍留在原分頁', { exact: true })).toBeVisible();

    const body = response.request().postDataJSON();
    expect(Object.keys(body).sort()).toEqual(['envelope', 'notebookGeneration']);
    expect(Object.keys(body.envelope).sort()).toEqual(['ciphertext', 'format', 'nonce']);
    const write = response.request().url() + response.request().postData();
    for (const privateValue of [noteId, rowId, answer, 'summary', requestId]) expect(write).not.toContain(privateValue);

    const clear = await decryptFixtureCard(page, metadata.id, body.envelope);
    expect(clear).toMatchObject({
      schemaVersion: 1,
      back: [{ type: 'paragraph', text: answer }],
      source: { noteId, references: [{ id: rowId }, { id: 'summary' }] },
    });

    await device.getByRole('button', { name: /返回筆記列表/ }).click();
    await device.getByRole('button', { name: '卡庫' }).click();
    const card = device.getByRole('article', { name: `卡片 ${metadata.id.slice(0, 8)}` });
    await expect(card).toContainText(answer);
    await expect(card).toContainText('可首次複習');
    await expect(device.getByText('此候選仍留在原分頁', { exact: true })).toHaveCount(0);

    const duePath = '/api/cards/due';
    const reviewPath = `/api/cards/${metadata.id}/review`;
    await page.clock.install({ time: reviewedAt });
    await other.setExtraHTTPHeaders(fixtureTime(reviewedAt));
    for (const tab of [page, device]) {
      await tab.getByRole('button', { name: /返回筆記列表/ }).click();
      await tab.getByRole('button', { name: '今日複習' }).click();
      await expect(tab.getByText('乘法認收範例', { exact: true })).toBeVisible();
      await expect(tab.getByText(answer, { exact: true })).toHaveCount(0);
      await expect(tab.getByRole('button', { name: '無法作答' })).toHaveCount(0);
    }
    const trial = '這段試答只留在本台裝置';
    const trialBox = (tab: Page) => tab.getByRole('textbox', { name: /試答/ });
    await trialBox(page).fill(trial);
    await expect(trialBox(device)).toHaveValue('');
    await page.getByRole('button', { name: '翻面' }).click();
    await expect(page.getByText(trial, { exact: true })).toBeVisible();
    await expect(page.getByText(answer, { exact: true })).toBeVisible();
    await expect(page.getByText(/答得出但費力/)).toBeVisible();
    await expect(page.getByRole('group', { name: '複習評級' }).getByRole('button')).toHaveText(
      ['無法作答', '困難', '尚可', '簡單'],
    );

    const rating = page.waitForResponse((response) =>
      new URL(response.url()).pathname === reviewPath && response.request().method() === 'POST');
    await page.getByRole('button', { name: '無法作答' }).click();
    const rated = await rating;
    expect(rated.status()).toBe(200);
    const firstRating = { scheduleVersion: 0, rating: 'again' };
    expect(rated.request().postDataJSON()).toEqual(firstRating);
    const dueAt = reviewedAt + 60_000;
    const firstReview = { id: metadata.id, lastReviewedAt: reviewedAt, dueAt, scheduleVersion: 1 };
    expect(await rated.json()).toEqual(firstReview);
    await expect(page.getByText('目前沒有到期的卡片。')).toBeVisible();

    const early = await other.request.get(duePath, { headers: ownerAt(dueAt - 1) });
    expect(await early.json()).toMatchObject({ cards: [], serverNow: dueAt - 1, nextDueAt: dueAt });
    const earlyRating = await other.request.post(reviewPath, {
      headers: ownerAt(dueAt - 1), data: { scheduleVersion: 1, rating: 'easy' },
    });
    expect(earlyRating.status()).toBe(409);

    await page.context().setExtraHTTPHeaders(fixtureTime(dueAt));
    await page.clock.fastForward(60_000);
    await expect(page.getByText('乘法認收範例', { exact: true })).toBeVisible();
    await expect(trialBox(page)).toHaveValue('');
    await expect(page.getByText(answer, { exact: true })).toHaveCount(0);

    const stale = await other.request.post(reviewPath, {
      headers: ownerAt(dueAt), data: { ...firstRating, rating: 'easy' },
    });
    expect(stale.status()).toBe(409);
    const due = await other.request.get(duePath, { headers: ownerAt(dueAt) });
    expect((await due.json()).cards).toContainEqual({ ...firstReview, contentVersion: 1, envelope: body.envelope });
    const overdue = await other.request.get(duePath, { headers: ownerAt(dueAt + 86_400_000) });
    expect((await overdue.json()).cards).toContainEqual({ ...firstReview, contentVersion: 1, envelope: body.envelope });

    const ratings = await Promise.all([
      page.request.post(reviewPath, { headers: ownerAt(dueAt), data: { scheduleVersion: 1, rating: 'hard' } }),
      other.request.post(reviewPath, { headers: ownerAt(dueAt), data: { scheduleVersion: 1, rating: 'easy' } }),
    ]);
    expect(ratings.map((response) => response.status()).sort()).toEqual([200, 409]);
    const accepted = await ratings.find((response) => response.ok())!.json();
    expect(accepted).toMatchObject({ id: metadata.id, scheduleVersion: 2, lastReviewedAt: dueAt });
    const reloaded = await other.request.get('/api/cards', { headers: ownerAt(dueAt) });
    expect((await reloaded.json()).cards).toContainEqual({ ...accepted, contentVersion: 1, envelope: body.envelope });
  } finally {
    await other.close();
  }
});

test('評估及認收都拒絕來源已重新完成的舊版本', async ({ page, browser }) => {
  const { noteId, rowId, requestId } = await startCardGeneration(page);
  const other = await secondDevice(browser, page);
  try {
    const changed = await other.newPage();
    await openSavedNote(changed, noteId);
    await completeNewVersion(changed, '十二相當於三組各四個。');

    const candidate = page.getByRole('article', { name: '候選卡片 1' });
    const stale = page.getByRole('alert');
    const reply = cardReply(requestId, [rowId]);
    await evaluateReply(page, reply);
    await expect(stale).toContainText('請使用最新完成版本重新產生提示詞');
    await expect(candidate).toHaveCount(0);

    await page.getByRole('button', { name: '產生純文字提示詞' }).click();
    await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/十二相當於三組各四個/);
    await evaluateReply(page, reply);
    await expect(stale).toContainText('AI 回覆的格式或來源引用不符合要求');
    await expect(candidate).toHaveCount(0);
    await evaluateReply(page, cardReply(await promptRequestId(page), [rowId]));
    await expect(candidate).toBeVisible();
    await completeNewVersion(changed, '交換因數順序也得到十二。');

    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/cards/') && request.method() === 'PUT') writes.push(request.url());
    });
    await candidate.getByRole('button', { name: '認收' }).click();
    await expect(stale).toContainText('請使用最新完成版本重新產生提示詞');
    await expect(candidate).toHaveCount(0);
    expect(writes).toEqual([]);
  } finally {
    await other.close();
  }
});

for (const change of ['更新', '刪除'] as const) {
  test(`認收提交期間另一台裝置${change}來源，D1 拒絕舊候選`, async ({ page, browser }) => {
    const { noteId, rowId, requestId } = await startCardGeneration(page);
    const other = await secondDevice(browser, page);
    try {
      const changed = await other.newPage();
      await openSavedNote(changed, noteId);
      await evaluateReply(page, cardReply(requestId, [rowId]));
      const candidate = page.getByRole('article', { name: '候選卡片 1' });
      const { held } = await holdNextCardWrite(page);
      const write = watchAcceptance(page);
      await candidate.getByRole('button', { name: '認收' }).click();
      const route = await held;
      const cardId = new URL(route.request().url()).pathname.split('/').at(-1);

      if (change === '更新') {
        await completeNewVersion(changed, '其他裝置剛儲存的出題內容。');
      } else {
        await deleteOpenNote(changed);
        await expect(changed.getByRole('button', { name: '建立 Cornell 筆記' })).toBeVisible();
        await expect(changed.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` })).toHaveCount(0);
      }

      await route.continue();
      const rejected = await write;
      expect(rejected.status()).toBe(409);
      expect(await rejected.json()).toEqual({ error: 'notebook_changed' });
      await expect(page.getByRole('alert')).toContainText('請使用最新完成版本重新產生提示詞');
      await expect(candidate).toHaveCount(0);

      const stored = await other.request.get('/api/cards', { headers: { Authorization: `Bearer ${fixture.token}` } });
      expect(stored.ok()).toBeTruthy();
      expect((await stored.json()).cards).not.toContainEqual(expect.objectContaining({ id: cardId }));
    } finally {
      await other.close();
    }
  });
}

test.describe('API 模式', () => {
  test.describe.configure({ mode: 'default' });
  // The fixture is one owner in one D1; each test has a fresh browser data key.
  test.afterEach(() => { fixtureD1('DELETE FROM ai_settings'); });

  test('直連改寫拒絕舊版本的遲到回覆，重新請求後可採用並重設同一張卡的進度', async ({ page, browser, baseURL }) => {
    const { noteId, requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const [id] = await acceptCards(page, requestId, [{ front: '等候改寫的原卡', sources: ['summary'] }]);
    const path = `/api/cards/${id}`;
    const rated = await page.request.post(`${path}/review`, { headers: ownerAt(now), data: { scheduleVersion: 0, rating: 'good' } });
    expect(rated.ok()).toBe(true);
    await page.context().setExtraHTTPHeaders({});
    await completeNewVersion(page, '本次改寫之前完成的小結。');
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '卡庫' }).click();

    let signalPrompt!: (prompt: string) => void;
    const firstPrompt = new Promise<string>((resolve) => { signalPrompt = resolve; });
    let releaseReply!: () => void;
    const delayed = new Promise<void>((resolve) => { releaseReply = resolve; });
    const appOrigin = new URL(baseURL!).origin;
    const service = await startAiService(appOrigin, async (prompt) => {
      signalPrompt(prompt);
      await delayed;
      return cardReply(requestIdFromPrompt(prompt), ['summary'], '直連改寫建議', '從最新小結改寫的答案');
    });
    const other = await secondDevice(browser, page);
    try {
      const device = await other.newPage();
      await openSavedNote(device, noteId);
      const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
      await card.getByRole('button', { name: '請 AI 建議改寫' }).click();
      const apiMode = card.getByRole('button', { name: 'API 模式' });
      await expect(apiMode).toBeVisible();
      await apiMode.click();
      const submitLabel = '送出出題依據並請 AI 改寫';
      await configureAi(page, service.url, submitLabel);
      expect(service.received.map(({ path }) => path)).toEqual(['/provider/v1/models']);

      const workspace: Request[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).origin === appOrigin) workspace.push(request);
      });
      const send = card.getByRole('button', { name: submitLabel });
      await send.click();
      const stalePrompt = await firstPrompt;
      expect(stalePrompt).toContain('本次改寫之前完成的小結。');
      expect(stalePrompt).not.toContain('等候改寫的原卡');
      await completeNewVersion(device, '另一裝置重新完成的最新小結。');
      releaseReply();
      const suggestion = card.getByRole('article', { name: '改寫建議' });
      await expect(card.getByRole('alert')).toContainText('請使用最新完成版本重新取得改寫建議');
      await expect(suggestion).toHaveCount(0);
      expect(workspace.every((request) => request.method() === 'GET')).toBe(true);

      await send.click();
      await expect(suggestion).toContainText('從最新小結改寫的答案');
      const completion = service.received.at(-1)!;
      expect(completion).toMatchObject({ method: 'POST', path: '/provider/v1/chat/completions', headers: {
        origin: appOrigin, authorization: `Bearer ${mockKey}`,
      } });
      const { messages } = JSON.parse(completion.body);
      expect(messages[0].content).toContain('另一裝置重新完成的最新小結。');
      expect(requestIdFromPrompt(messages[0].content)).not.toBe(requestIdFromPrompt(stalePrompt));
      await page.context().setExtraHTTPHeaders(fixtureTime(now));
      await suggestion.getByRole('radio', { name: '重設複習進度' }).check();
      const adopting = watchCardEdit(page, id);
      await suggestion.getByRole('button', { name: '採用改寫' }).click();
      const updated = await adopting;
      expect(await updated.json()).toEqual({ id, contentVersion: 2, scheduleVersion: 2, lastReviewedAt: null, dueAt: now });
      await expect(card.getByText('可首次複習')).toBeVisible();
      await expect(card.getByText('卡片更新提醒', { exact: true })).toHaveCount(0);
      const exposed = workspace.map((request) => `${request.url()}\n${request.postData() ?? ''}`).join('\n');
      for (const privateValue of [noteId, mockKey, '另一裝置重新完成的最新小結。', '直連改寫建議']) {
        expect(exposed).not.toContain(privateValue);
      }
    } finally {
      releaseReply();
      await other.close();
      await service.close();
    }
  });

  test('直連所選服務，擁有者送出後共用候選預覽和編輯', async ({ page, context, baseURL }) => {
    const appOrigin = new URL(baseURL!).origin;
    await context.addCookies([{ url: appOrigin, name: 'fixture-ambient-cookie', value: 'never-send-to-ai' }]);
    const service = await startAiService(appOrigin, (prompt) => cardReply(requestIdFromPrompt(prompt), ['summary']));
    try {
      await startNote(page);
      await expect(page.getByRole('button', { name: 'API 模式' })).toHaveCount(0);
      await page.getByRole('textbox', { name: '提示題' }).fill('三組四個共有幾個？');
      const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
      await recall.fill('3 × 4 = 15');
      await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
      await page.getByRole('button', { name: '標記所選字詞' }).click();
      await page.getByRole('textbox', { name: '更正文字' }).fill('12');
      await completeNewVersion(page, '乘法表示等量相加。');
      await page.getByRole('button', { name: 'API 模式' }).click();
      expect(service.received).toEqual([]);
      await configureAi(page, service.url);
      expect(service.received).toMatchObject([{ method: 'GET', path: '/provider/v1/models' }]);

      const workspaceRequests: Request[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).origin === appOrigin) workspaceRequests.push(request);
      });
      await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
      const candidate = page.getByRole('article', { name: '候選卡片 1' });
      await expect(candidate).toContainText('三乘四是多少？');
      await candidate.getByRole('button', { name: '編輯雙面' }).click();
      await candidate.getByRole('textbox', { name: '背面', exact: true }).fill('答案是十二。');
      await candidate.getByRole('button', { name: '預覽雙面' }).click();
      await expect(candidate).toContainText('答案是十二。');
      await expect(candidate.getByRole('button', { name: '認收' })).toBeEnabled();
      await candidate.getByRole('button', { name: '略過' }).click();
      await expect(candidate).toHaveCount(0);
      const workspaceNetwork = await Promise.all(workspaceRequests.map(async (request) =>
        `${request.url()}\n${JSON.stringify(await request.allHeaders())}\n${request.postData() ?? ''}`));
      for (const value of [mockKey, mockModel, '3 × 4 = 12', '答案是十二。', '三乘四是多少？']) {
        expect(workspaceNetwork.join('\n')).not.toContain(value);
      }
      expect(workspaceRequests.every((request) => request.method() === 'GET')).toBe(true);

      expect(service.received).toMatchObject([
        { method: 'GET', path: '/provider/v1/models', body: '' },
        { method: 'POST', path: '/provider/v1/chat/completions' },
      ]);
      for (const { headers } of service.received) {
        expect(headers.origin).toBe(appOrigin);
        expect(headers.authorization).toBe(`Bearer ${mockKey}`);
        expect(headers.cookie).toBeUndefined();
        expect(headers.referer).toBeUndefined();
      }
      const { model, messages } = JSON.parse(service.received[1].body);
      expect(model).toBe(mockModel);
      expect(messages).toMatchObject([{ role: 'user', content: expect.stringContaining('3 × 4 = 12') }]);
      expect(messages[0].content).toContain('乘法表示等量相加。');
      expect(messages[0].content).not.toContain('3 × 4 = 15');
    } finally {
      await service.close();
    }
  });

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

      blockedPath = '/provider/v1/chat/completions';
      await configureAi(page, service.url);
      await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
      await expect(page.getByRole('alert')).toContainText('跨來源請求（CORS）');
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

  test('API 回覆格式錯誤、提示詞識別碼或來源引用不符時不建立候選', async ({ page, baseURL }) => {
    const replies = [
      () => null,
      () => '不是卡片 JSON',
      () => cardReply('舊提示詞識別碼', ['summary']),
      (prompt: string) => cardReply(requestIdFromPrompt(prompt), ['不存在的來源']),
    ];
    let nextReply = 0;
    const service = await startAiService(new URL(baseURL!).origin, (prompt) => replies[nextReply++](prompt));
    try {
      await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await configureAi(page, service.url);
      for (const [index] of replies.entries()) {
        await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
        await expect(page.getByRole('alert')).toContainText('AI 回覆的格式或來源引用不符合要求');
        await expect(page.getByRole('article', { name: '候選卡片 1' })).toHaveCount(0);
        expect(nextReply).toBe(index + 1);
      }
    } finally {
      await service.close();
    }
  });

  test('另一台裝置重新完成來源後，拒絕舊版本遲到的 API 回覆', async ({ page, browser, baseURL }) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const service = await startAiService(new URL(baseURL!).origin, async (prompt) => {
      await pending;
      return cardReply(requestIdFromPrompt(prompt), ['summary']);
    });
    try {
      const { noteId } = await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await configureAi(page, service.url);
      const other = await secondDevice(browser, page);
      try {
        const device = await other.newPage();
        await openSavedNote(device, noteId);
        await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
        await expect.poll(() => service.received.some(({ method }) => method === 'POST')).toBe(true);
        await completeNewVersion(device, '另一台裝置已修訂小結。');
        release();
        await expect(page.getByRole('alert')).toContainText('請使用最新完成版本重新送出 API 產卡');
        await expect(page.getByRole('article', { name: '候選卡片 1' })).toHaveCount(0);
      } finally {
        await other.close();
      }
    } finally {
      release();
      await service.close();
    }
  });
});
