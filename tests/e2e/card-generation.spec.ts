import { execFileSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { expect, test, type Browser, type Page, type Route } from '@playwright/test';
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

async function holdNextAcceptance(page: Page) {
  let hold!: (route: Route) => void;
  const held = new Promise<Route>((resolve) => { hold = resolve; });
  await page.route('**/api/cards/*', hold, { times: 1 });
  return { held };
}

function watchAcceptance(page: Page, status?: number) {
  return page.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith('/api/cards/') && response.request().method() === 'PUT'
    && (status === undefined || response.status() === status));
}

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
    const { held } = await holdNextAcceptance(page);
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

    const key = Buffer.from(await fixtureKey(page), 'base64');
    const ciphertext = Buffer.from(body.envelope.ciphertext, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(body.envelope.nonce, 'base64url'));
    decipher.setAAD(Buffer.from(`UtoMind JSON v1\0card:${metadata.id}`));
    decipher.setAuthTag(ciphertext.subarray(-16));
    const clear = JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8'));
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
    expect((await due.json()).cards).toContainEqual({ ...firstReview, envelope: body.envelope });
    const overdue = await other.request.get(duePath, { headers: ownerAt(dueAt + 86_400_000) });
    expect((await overdue.json()).cards).toContainEqual({ ...firstReview, envelope: body.envelope });

    const ratings = await Promise.all([
      page.request.post(reviewPath, { headers: ownerAt(dueAt), data: { scheduleVersion: 1, rating: 'hard' } }),
      other.request.post(reviewPath, { headers: ownerAt(dueAt), data: { scheduleVersion: 1, rating: 'easy' } }),
    ]);
    expect(ratings.map((response) => response.status()).sort()).toEqual([200, 409]);
    const accepted = await ratings.find((response) => response.ok())!.json();
    expect(accepted).toMatchObject({ id: metadata.id, scheduleVersion: 2, lastReviewedAt: dueAt });
    const reloaded = await other.request.get('/api/cards', { headers: ownerAt(dueAt) });
    expect((await reloaded.json()).cards).toContainEqual({ ...accepted, envelope: body.envelope });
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
      const { held } = await holdNextAcceptance(page);
      const write = watchAcceptance(page);
      await candidate.getByRole('button', { name: '認收' }).click();
      const route = await held;
      const cardId = new URL(route.request().url()).pathname.split('/').at(-1);

      if (change === '更新') {
        await completeNewVersion(changed, '其他裝置剛儲存的出題內容。');
      } else {
        // The fixture deletes through D1 until the app has a delete entry point.
        execFileSync('wrangler', [
          'd1', 'execute', 'DB', '--local', '--config', 'tests/harness/wrangler.toml',
          '--persist-to', process.env.UTOMIND_FIXTURE_STATE!, '--command', `DELETE FROM notes WHERE id = '${noteId}'`,
        ], { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
        await changed.getByRole('button', { name: /返回筆記列表/ }).click();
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
