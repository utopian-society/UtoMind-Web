import { readFileSync } from 'node:fs';
import { expect, test, type Page, type Request } from '@playwright/test';
import { fixtureD1 } from '../harness/d1';
import fixture from '../harness/fixture.json' with { type: 'json' };
import { configureAi, mockKey, mockModel, startAiService } from './cards/ai-service';
import { registerAiSettings } from './cards/ai-settings';
import { registerCardLibrary } from './cards/card-library';
import { registerApiCardRewrites, registerCardRewrites } from './cards/card-rewrite';
import { registerCourseGraduation } from './cards/course-graduation';
import {
  acceptCards, cardReply, completeNewVersion, decryptFixtureCard, deleteOpenNote, evaluateReply,
  holdNextCardWrite, openSavedNote, ownerAt, promptRequestId, promptRowAlias, requestIdFromPrompt, rowAliasFromPrompt, secondDevice,
  startCardGeneration, startNote, watchAcceptance,
} from './cards/support';
import { registerTodayReview } from './cards/today-review';
import { exportMarkdown, ownerHeaders } from './course-support';

// The card library and AI settings share one fixture owner; keep their tests sequential in this spec.
test.describe.configure({ mode: 'default' });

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

registerCardLibrary();
registerCardRewrites();
registerTodayReview();
registerCourseGraduation();

test('仍匯出來源已刪的已認收卡片雙面，排除候選且保留複習狀態', async ({ page, browser }) => {
  const course = '卡片匯出測試課程';
  const { noteId, requestId } = await startCardGeneration(page, course);
  const source = await page.request.get(`/api/notes/${noteId}`, { headers: ownerHeaders });
  const { courseId } = await source.json();
  const latex = String.raw`3 \cdot 4 = 12`;
  await evaluateReply(page, JSON.stringify({ requestId, cards: [{
    front: [{ type: 'paragraph', text: '原卡的題目' }],
    back: [{ type: 'formula', latex }, { type: 'list', items: ['先乘再驗算', '或相加三次'] }],
    sources: [{ id: 'summary', quote: '乘法表示等量相加。' }],
  }] }));
  const saved = watchAcceptance(page, 201);
  await page.getByRole('article', { name: '候選卡片 1' }).getByRole('button', { name: '認收' }).click();
  const { id } = await (await saved).json();
  const reviewed = await page.request.post(`/api/cards/${id}/review`, {
    headers: ownerAt(Date.now()), data: { courseVersion: 1, contentVersion: 1, scheduleVersion: 0, rating: 'good' },
  });
  expect(reviewed.status()).toBe(200);
  await deleteOpenNote(page);
  await expect(page.getByRole('heading', { name: course })).toBeVisible();
  expect((await page.request.get(`/api/notes/${noteId}`, { headers: ownerHeaders })).status()).toBe(404);

  const other = await secondDevice(browser, page);
  try {
    const device = await other.newPage();
    const pending = await startCardGeneration(device, course);
    await evaluateReply(device, cardReply(pending.requestId, ['summary'], '尚未認收的候選卡片'));
    await expect(device.getByRole('article', { name: '候選卡片 1' })).toContainText('尚未認收的候選卡片');

    const readCards = async () => (await page.request.get(`/api/cards?courseId=${courseId}`, { headers: ownerHeaders })).json();
    const before = await readCards();
    const { markdown } = await exportMarkdown(page);
    expect(markdown).toContain('## 卡片\n\n### 卡片 1\n\n**正面**\n\n原卡的題目\n\n**背面**');
    expect(markdown).toContain(`\`\`\`latex\n${latex}\n\`\`\``);
    expect(markdown).toContain('先乘再驗算');
    expect(markdown).toContain('或相加三次');
    expect(markdown).not.toContain('尚未認收的候選卡片');
    expect(markdown).not.toContain(noteId);
    expect(markdown).not.toContain(id);
    expect(await readCards()).toEqual(before);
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
  await page.getByRole('button', { name: '確認提示題' }).click();
  const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
  await recall.fill('3 × 4 = 15');
  await page.getByRole('button', { name: '確認作答' }).click();
  await recall.focus();
  await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
  await page.getByRole('button', { name: '標記所選字詞' }).click();
  await page.getByRole('textbox', { name: '更正文字' }).fill('12');
  await page.getByRole('button', { name: '新增補漏' }).click();
  await page.getByRole('textbox', { name: '補漏內容' }).fill('也可以用 4 + 4 + 4 核對。');
  await page.getByRole('button', { name: '確認核對' }).click();
  await page.getByRole('textbox', { name: '全篇小結' }).fill('乘法表示等量相加。');
  await expect(generate).toHaveCount(0);

  await page.getByRole('button', { name: '確認完成' }).click();
  await generate.click();
  const prompt = page.getByRole('textbox', { name: '純文字提示詞' });
  await expect(prompt).toHaveValue(/3 × 4 = 12/);
  const text = await prompt.inputValue();
  const sourceId = await page.locator('[data-note-row-id]').getAttribute('data-note-row-id');
  expect(text).not.toContain(sourceId);
  expect(text).toContain('三組四個共有幾個？');
  expect(text).toContain('也可以用 4 + 4 + 4 核對。');
  expect(text).toContain('乘法表示等量相加。');
  expect(text).toContain('不得用外部知識補答');
  expect(text).toContain('JSON');
  expect(text).not.toContain('3 × 4 = 15');
  await page.getByRole('button', { name: '複製提示詞' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
});

test('產卡取材、評估及認收都只讀取整冊密文快照', async ({ page }) => {
  const reads: string[] = [];
  page.on('request', (request) => {
    const { pathname, search, searchParams } = new URL(request.url());
    const courseList = pathname === '/api/notes/snapshot' && searchParams.has('courseId');
    if (request.method() === 'GET' && pathname.startsWith('/api/notes/') && !courseList) reads.push(pathname + search);
  });
  const { rowAlias, requestId } = await startCardGeneration(page);
  await acceptCards(page, requestId, [{ front: '只從整冊快照取材', sources: [rowAlias] }]);
  expect(reads.length).toBeGreaterThanOrEqual(3);
  expect([...new Set(reads)]).toEqual(['/api/notes/snapshot']);
});

test('來源引用須含該處經更正的原文，擁有者可在認收前修正取材處', async ({ page }) => {
  await startNote(page);
  await page.getByRole('textbox', { name: '提示題' }).fill('三組四個有幾個？');
  await page.getByRole('button', { name: '確認提示題' }).click();
  const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
  await recall.fill('3 × 4 = 15');
  await page.getByRole('button', { name: '確認作答' }).click();
  await recall.focus();
  await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
  await page.getByRole('button', { name: '標記所選字詞' }).click();
  await page.getByRole('textbox', { name: '更正文字' }).fill('12');
  await page.getByRole('button', { name: '新增補漏' }).click();
  await page.getByRole('textbox', { name: '補漏內容' }).fill('4 + 4 + 4');
  await page.getByRole('button', { name: '確認核對' }).click();
  await completeNewVersion(page, '乘法表示等量相加。');
  await page.getByRole('button', { name: '產生純文字提示詞' }).click();
  const requestId = await promptRequestId(page);
  const rowId = (await page.locator('[data-note-row-id]').getAttribute('data-note-row-id'))!;
  const rowAlias = await promptRowAlias(page);
  const reply = JSON.parse(cardReply(requestId, ['summary']));
  const replyWith = (sources: unknown[]) => JSON.stringify({ ...reply, cards: [{ ...reply.cards[0], sources }] });
  const candidate = page.getByRole('article', { name: '候選卡片 1' });
  for (const sources of [
    ['summary'],
    [{ id: 'summary', quote: '3 × 4 = 12' }],
    [{ id: rowId, quote: '3 × 4 = 12' }],
    [{ id: rowAlias, quote: '3 × 4 = 15' }],
    [{ id: rowAlias, quote: '三組四個有幾個？' }],
    [{ id: rowAlias, quote: '3 × 4 = 124 + 4 + 4' }],
  ]) {
    await evaluateReply(page, replyWith(sources));
    await expect(page.getByRole('alert')).toContainText('AI 回覆的格式或來源引用不符合要求');
    await expect(candidate).toHaveCount(0);
  }

  const references = candidate.getByRole('group', { name: '來源引用' });
  await evaluateReply(page, replyWith([{ id: rowAlias, quote: '4 + 4 + 4' }]));
  await expect(references.getByText('4 + 4 + 4', { exact: true })).toBeVisible();
  await evaluateReply(page, replyWith([{ id: 'summary', quote: '乘法表示等量相加。' }]));
  await expect(references.getByText('乘法表示等量相加。', { exact: true })).toBeVisible();
  await references.getByRole('checkbox', { name: '小結' }).uncheck();
  const accept = candidate.getByRole('button', { name: '認收' });
  await expect(accept).toBeDisabled();
  await references.getByRole('checkbox', { name: /筆記列.*三組四個/ }).check();
  await expect(references.getByText('3 × 4 = 12', { exact: true })).toBeVisible();
  const accepting = watchAcceptance(page, 201);
  await accept.click();
  const accepted = await accepting;
  const { id } = await accepted.json();
  const card = await decryptFixtureCard(page, id, accepted.request().postDataJSON().envelope);
  expect(card.source.references).toEqual([{ id: rowId, fingerprint: expect.any(String) }]);
});

test('驗證裸 JSON 或單一 JSON 區塊，在頁內預覽、編輯及略過候選', async ({ page }) => {
  const { rowAlias, requestId } = await startCardGeneration(page);
  const candidate = page.getByRole('article', { name: '候選卡片 1' });
  const reply = cardReply(requestId, [rowAlias, 'summary'], '<strong>三乘四是多少？</strong>');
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
    cardReply(requestId, [rowAlias], '   '),
    JSON.stringify({ requestId, cards: [{ front: [], back: '答案', sources: [rowAlias] }] }),
  ]) {
    await evaluateReply(page, invalid);
    await expect(page.getByRole('alert')).toContainText('AI 回覆的格式或來源引用不符合要求');
    await expect(candidate).toHaveCount(0);
  }

  const [validDraft] = JSON.parse(reply).cards;
  const paragraph = { type: 'paragraph', text: '原有段落' };
  const listBlock = (items: unknown[]) => ({ type: 'list', items });
  const tableBlock = (cell: unknown) => ({ type: 'table', rows: [[cell]] });
  for (const block of [
    listBlock([{ blocks: [tableBlock({ blocks: [listBlock(['重複清單'])] })] }]),
    tableBlock({ blocks: [listBlock([{ blocks: [tableBlock('重複表格')] }])] }),
    { ...paragraph, inlines: [{ type: 'text', text: '混用兩種段落欄位' }] },
    { type: 'paragraph', inlines: [{ id: 'model-id', type: 'text', text: '不能自訂 ID' }] },
    { type: 'paragraph', inlines: [{ type: 'formula', latex: '3^2', display: 'block' }] },
    { type: 'table', rows: [['欄數'], ['欄數', '不一致']] },
  ]) {
    const invalid = JSON.stringify({ requestId, cards: [validDraft, { ...validDraft, back: [block] }] });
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
  const front = candidate.getByRole('textbox', { name: '正面', exact: true });
  await front.fill('乘法結果是多少？');
  await front.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(4, 4));
  await toolbar.getByRole('button', { name: '插入 LaTeX' }).click();
  await toolbar.getByRole('button', { name: '空白公式' }).click();
  await candidate.getByRole('textbox', { name: '正面 · LaTeX', exact: true }).fill(String.raw`\frac{12}{3}`);
  const answer = candidate.getByRole('textbox', { name: '背面', exact: true });
  await answer.fill('可用等量相加驗算。');
  await answer.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(2, 2));
  await toolbar.getByRole('button', { name: '插入清單' }).click();
  const item = candidate.getByRole('textbox', { name: '清單項目 1', exact: true });
  await item.fill('4 + 4 + 4');
  await item.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(5, 5));
  await toolbar.getByRole('button', { name: '插入表格' }).click();
  await candidate.getByRole('textbox', { name: '第 1 列第 1 欄' }).fill('12');
  await candidate.getByRole('button', { name: '預覽雙面' }).click();
  await expect(candidate.getByText('乘法結果', { exact: true })).toBeVisible();
  await expect(candidate.locator('math mfrac')).toHaveText('123');
  await expect(candidate.getByText('是多少？', { exact: true })).toBeVisible();
  await expect(candidate.getByText('可用', { exact: true })).toBeVisible();
  await expect(candidate.getByText('等量相加驗算。', { exact: true })).toBeVisible();
  const list = candidate.getByRole('list', { name: '背面 · 清單 2' });
  await expect(list.getByText('4 + 4', { exact: true })).toBeVisible();
  await expect(list.getByText('+ 4', { exact: true })).toBeVisible();
  await expect(list.getByRole('table')).toContainText('12');

  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await expect(candidate).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('空白筆記列儲存後仍可評估與認收同一完成版本的回覆', async ({ page, browser }) => {
  const { noteId, rowAlias, requestId } = await startCardGeneration(page);
  const other = await secondDevice(browser, page);
  try {
    const device = await other.newPage();
    const addBlankRow = async (tab: Page) => {
      await tab.getByRole('button', { name: '寫提示題', exact: true }).click();
      await tab.getByRole('button', { name: '新增筆記列' }).click();
      await tab.getByRole('button', { name: '確認提示題' }).click();
      await tab.getByRole('button', { name: '確認作答' }).click();
      await tab.getByRole('button', { name: '確認核對' }).click();
      await expect(tab.getByRole('status')).toHaveText('已儲存');
      await expect(tab.getByText('已完成', { exact: true })).toBeVisible();
    };
    await addBlankRow(page);
    await openSavedNote(device, noteId);
    await addBlankRow(device);
    await evaluateReply(page, cardReply(requestId, [rowAlias]));
    const candidate = page.getByRole('article', { name: '候選卡片 1' });
    await expect(candidate).toBeVisible();
    const accepted = watchAcceptance(page, 201);
    await candidate.getByRole('button', { name: '認收' }).click();
    await accepted;
    await expect(candidate).toHaveCount(0);
  } finally {
    await other.close();
  }
});

test('評估及認收都拒絕來源已重新完成的舊版本，即使出題內容改回原樣', async ({ page, browser }) => {
  const { noteId, rowAlias, requestId } = await startCardGeneration(page);
  const other = await secondDevice(browser, page);
  try {
    const changed = await other.newPage();
    await openSavedNote(changed, noteId);
    await completeNewVersion(changed, '十二相當於三組各四個。');
    await completeNewVersion(changed, '乘法表示等量相加。');

    const candidate = page.getByRole('article', { name: '候選卡片 1' });
    const stale = page.getByRole('alert');
    const reply = cardReply(requestId, [rowAlias]);
    await evaluateReply(page, reply);
    await expect(stale).toContainText('請使用最新完成版本重新產生提示詞');
    await expect(candidate).toHaveCount(0);

    await page.getByRole('button', { name: '產生純文字提示詞' }).click();
    await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/乘法表示等量相加/);
    await evaluateReply(page, reply);
    await expect(stale).toContainText('AI 回覆的格式或來源引用不符合要求');
    await expect(candidate).toHaveCount(0);
    const nextAlias = await promptRowAlias(page);
    expect(nextAlias).not.toBe(rowAlias);
    await evaluateReply(page, cardReply(await promptRequestId(page), [nextAlias]));
    await expect(candidate).toBeVisible();
    await candidate.getByRole('button', { name: '編輯雙面' }).click();
    const candidateDraft = candidate.getByRole('textbox', { name: '正面', exact: true });
    await candidateDraft.fill('尚未儲存的候選卡片草稿');
    await completeNewVersion(changed, '交換因數順序也得到十二。');
    await completeNewVersion(changed, '乘法表示等量相加。');

    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/cards/') && request.method() === 'PUT') writes.push(request.url());
    });
    await candidate.getByRole('button', { name: '認收' }).click();
    await expect(stale).toContainText('請使用最新完成版本重新產生提示詞');
    await expect(candidateDraft).toHaveValue('尚未儲存的候選卡片草稿');
    await expect(candidate.getByRole('button', { name: '認收' })).toBeDisabled();
    expect(writes).toEqual([]);
  } finally {
    await other.close();
  }
});

for (const change of ['更新', '刪除'] as const) {
  test(`認收提交期間另一台裝置${change}來源，D1 拒絕舊候選`, async ({ page, browser }) => {
    const { noteId, rowAlias, requestId } = await startCardGeneration(page);
    const other = await secondDevice(browser, page);
    try {
      const changed = await other.newPage();
      await openSavedNote(changed, noteId);
      await evaluateReply(page, cardReply(requestId, [rowAlias]));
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
      await expect(candidate.getByRole('button', { name: '認收' })).toBeDisabled();

      const stored = await other.request.get('/api/cards', { headers: { Authorization: `Bearer ${fixture.token}` } });
      expect(stored.ok()).toBeTruthy();
      expect((await stored.json()).cards).not.toContainEqual(expect.objectContaining({ id: cardId }));
    } finally {
      await other.close();
    }
  });
}

test.describe('API 模式', () => {
  // The fixture is one owner in one D1; each test has a fresh browser data key.
  test.afterEach(() => { fixtureD1('DELETE FROM ai_relay_draft; DELETE FROM ai_settings'); });

  registerApiCardRewrites();

  test('Worker 只在擁有者送出後轉發給無 CORS 的供應商，認收仍加密實際來源', async ({ page, context, baseURL }) => {
    const appOrigin = new URL(baseURL!).origin;
    await context.addCookies([{ url: appOrigin, name: 'fixture-ambient-cookie', value: 'never-send-to-ai' }]);
    await context.setExtraHTTPHeaders({ 'X-Fixture-Private': 'never-forward-this-header' });
    const service = await startAiService((prompt) => cardReply(requestIdFromPrompt(prompt), [rowAliasFromPrompt(prompt)]));
    const external: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).origin !== appOrigin) external.push(request.url());
    });
    try {
      await startNote(page);
      await expect(page.getByRole('button', { name: 'API 模式' })).toHaveCount(0);
      await page.getByRole('textbox', { name: '提示題' }).fill('三組四個共有幾個？');
      await page.getByRole('button', { name: '確認提示題' }).click();
      const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
      await recall.fill('3 × 4 = 15');
      await page.getByRole('button', { name: '確認作答' }).click();
      await recall.focus();
      await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
      await page.getByRole('button', { name: '標記所選字詞' }).click();
      await page.getByRole('textbox', { name: '更正文字' }).fill('12');
      await page.getByRole('button', { name: '確認核對' }).click();
      const rowId = await page.locator('[data-note-row-id]').getAttribute('data-note-row-id');
      const noteSave = page.waitForResponse((response) => new URL(response.url()).pathname.startsWith('/api/notes/')
        && response.request().method() === 'PUT' && response.ok());
      await completeNewVersion(page, '乘法表示等量相加。');
      const { id: noteId } = await (await noteSave).json();
      await page.getByRole('button', { name: 'API 模式' }).click();
      expect(service.received).toEqual([]);
      await configureAi(page, service.url);
      expect(service.received).toMatchObject([{ method: 'GET', path: '/provider/v1/models' }]);

      const workspaceRequests: Request[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).origin === appOrigin) workspaceRequests.push(request);
      });
      const relayResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/ai-relay/completions'
        && response.request().method() === 'POST');
      await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
      const relayed = await relayResponse;
      expect(relayed.headers()['cache-control']).toBe('no-store');
      expect(relayed.headers()['set-cookie']).toBeUndefined();
      const candidate = page.getByRole('article', { name: '候選卡片 1' });
      await expect(candidate).toContainText('三乘四是多少？');
      await candidate.getByRole('button', { name: '編輯雙面' }).click();
      await candidate.getByRole('textbox', { name: '背面', exact: true }).fill('答案是十二。');
      await candidate.getByRole('button', { name: '預覽雙面' }).click();
      await expect(candidate).toContainText('答案是十二。');
      await expect(candidate.getByRole('button', { name: '認收' })).toBeEnabled();
      const accepting = watchAcceptance(page, 201);
      await candidate.getByRole('button', { name: '認收' }).click();
      const accepted = await accepting;
      const { id } = await accepted.json();
      const card = await decryptFixtureCard(page, id, accepted.request().postDataJSON().envelope);
      expect(card.source).toMatchObject({ noteId, references: [{ id: rowId }] });
      await expect(candidate).toHaveCount(0);
      const workspaceNetwork = await Promise.all(workspaceRequests.filter((request) => request !== relayed.request()).map(async (request) =>
        `${request.url()}\n${JSON.stringify(await request.allHeaders())}\n${request.postData() ?? ''}`));
      const log = readFileSync(process.env.UTOMIND_FIXTURE_LOG!, 'utf8');
      const stored = fixtureD1(`SELECT envelope FROM cards WHERE id = '${id}'; SELECT * FROM ai_settings; SELECT * FROM ai_relay_draft`);
      for (const surface of [workspaceNetwork.join('\n'), log, stored]) {
        for (const value of [service.url, mockKey, mockModel, '3 × 4 = 12', '答案是十二。', '三乘四是多少？']) {
          expect(surface).not.toContain(value);
        }
      }
      expect(external).toEqual([]);
      expect(service.preflights).toEqual([]);
      expect(service.received).toMatchObject([
        { method: 'GET', path: '/provider/v1/models', body: '' },
        { method: 'POST', path: '/provider/v1/chat/completions' },
      ]);
      for (const { headers } of service.received) {
        expect(headers.origin).toBeUndefined();
        expect(headers.authorization).toBe(`Bearer ${mockKey}`);
        expect(headers.cookie).toBeUndefined();
        expect(headers.referer).toBeUndefined();
        expect(headers['x-fixture-private']).toBeUndefined();
        expect(headers['x-utomind-ai-grant']).toBeUndefined();
      }
      const { model, messages } = JSON.parse(service.received[1].body);
      expect(model).toBe(mockModel);
      expect(messages).toMatchObject([{ role: 'user', content: expect.stringContaining('3 × 4 = 12') }]);
      expect(messages[0].content).toContain('乘法表示等量相加。');
      expect(messages[0].content).not.toContain('3 × 4 = 15');
      for (const internalId of [noteId, rowId, id]) {
        expect(service.received[1].body).not.toContain(internalId);
        expect(relayed.request().postData()).not.toContain(internalId);
      }
    } finally {
      await service.close();
    }
  });

  registerAiSettings();

  test('API 回覆格式錯誤、提示詞識別碼或來源引用不符時不建立候選', async ({ page }) => {
    const replies = [
      () => null,
      () => '不是卡片 JSON',
      () => cardReply('舊提示詞識別碼', ['summary']),
      (prompt: string) => cardReply(requestIdFromPrompt(prompt), ['不存在的來源']),
      (prompt: string) => cardReply(requestIdFromPrompt(prompt), [{ id: 'summary', quote: '3 × 4 = 12' }]),
    ];
    let nextReply = 0;
    const service = await startAiService((prompt) => replies[nextReply++](prompt));
    try {
      await startCardGeneration(page);
      await page.getByRole('button', { name: 'API 模式' }).click();
      await configureAi(page, service.url);
      for (const [index] of replies.entries()) {
        await page.getByRole('button', { name: '送出出題依據並產卡' }).click();
        if (index === 0) {
          await expect(page.getByRole('alert')).toContainText('choices[0].message.content');
          await page.getByText('查看轉發診斷', { exact: true }).click();
          const diagnostic = page.getByRole('group', { name: 'AI 轉發診斷' });
          await expect(diagnostic).toContainText('POST /chat/completions');
          await expect(diagnostic).toContainText('HTTP 200');
        } else {
          await expect(page.getByRole('alert')).toContainText('AI 回覆的格式或來源引用不符合要求');
          await expect(page.getByText('查看轉發診斷', { exact: true })).toHaveCount(0);
        }
        await expect(page.getByRole('article', { name: '候選卡片 1' })).toHaveCount(0);
        expect(nextReply).toBe(index + 1);
      }
    } finally {
      await service.close();
    }
  });

  test('另一台裝置重新完成來源後，拒絕舊版本遲到的 API 回覆', async ({ page, browser }) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const service = await startAiService(async (prompt) => {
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
