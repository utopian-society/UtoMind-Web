import { expect, test, type Request } from '@playwright/test';
import fixture from '../../harness/fixture.json' with { type: 'json' };
import { configureAi, mockKey, startAiService } from './ai-service';
import {
  acceptCards, cardReply, completeNewVersion, decryptFixtureCard, evaluateReply, fixtureTime,
  holdNextCardWrite, openSavedNote, ownerAt, promptRequestId, promptRowAlias, requestIdFromPrompt,
  secondDevice, startCardGeneration, watchAcceptance, watchCardEdit,
} from './support';

export function registerCardRewrites() {
  test('有卡片更新提醒且來源已重新完成時，可在手動模式請 AI 建議改寫並保留進度', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const { noteId, rowId, rowAlias, requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const originalFront = '原卡題目含有舊事實';
    const accepted = watchAcceptance(page, 201);
    const [id, unchangedId] = await acceptCards(page, requestId, [
      { front: originalFront, sources: ['summary'] },
      { front: '未受小結變動影響的卡', sources: [rowAlias] },
    ]);
    const { courseId, envelope: originalEnvelope } = (await accepted).request().postDataJSON();
    const path = `/api/cards/${id}`;
    const headers = ownerAt(now);
    const rated = await page.request.post(`${path}/review`, { headers, data: { contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'good' } });
    expect(rated.ok()).toBe(true);
    const schedule = await rated.json();

    await page.getByRole('button', { name: '闔書回想', exact: true }).click();
    const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
    await recall.fill('3 × 4 = 15');
    await page.getByRole('button', { name: '確認作答' }).click();
    await recall.focus();
    await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
    await page.getByRole('button', { name: '標記所選字詞' }).click();
    await page.getByRole('textbox', { name: '更正文字' }).fill('12');
    await page.getByRole('button', { name: '確認核對' }).click();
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
    await evaluateReply(page, `\`\`\`json\n${cardReply(firstRequest, [await promptRowAlias(page)])}\n\`\`\``);
    await expect(suggestion).toContainText('三乘四是多少？');
    await expect(suggestion.getByRole('group', { name: '來源引用' })).toContainText('3 × 4 = 12');
    await suggestion.getByRole('radio', { name: '重設複習進度' }).check();
    await suggestion.getByRole('button', { name: '放棄改寫' }).click();
    await expect(reminder).toBeVisible();
    await expect(suggestion).toHaveCount(0);
    expect(cardWrites).toEqual([]);
    const stored = await page.request.get('/api/cards', { headers });
    const course = { courseId, courseVersion: 1, courseStatus: 'active' };
    expect((await stored.json()).cards).toContainEqual({ ...schedule, ...course, contentVersion: 1, envelope: originalEnvelope });

    await openRewrite.click();
    const nextRequest = await promptRequestId(page);
    expect(nextRequest).not.toBe(firstRequest);
    await expect(suggestion).toHaveCount(0);
    await expect(page.getByRole('article', { name: `卡片 ${unchangedId.slice(0, 8)}` })
      .getByRole('button', { name: '請 AI 建議改寫' })).toHaveCount(0);
    await evaluateReply(page, cardReply(nextRequest, [{ id: 'summary', quote: '三組各四個，一起是十二。' }]));
    const references = suggestion.getByRole('group', { name: '來源引用' });
    await expect(suggestion).toContainText('三乘四是多少？');
    await expect(references.getByRole('checkbox', { name: '小結' })).toBeChecked();
    await evaluateReply(page, cardReply(nextRequest, [await promptRowAlias(page)], '第二次改寫的題目', '第二次改寫的答案'));
    await expect(suggestion).toContainText('第二次改寫的題目');
    await expect(suggestion).toContainText('第二次改寫的答案');
    await expect(references.getByRole('checkbox', { name: '小結' })).not.toBeChecked();
    await expect(references.getByRole('checkbox', { name: /筆記列.*倍數怎麼算/ })).toBeChecked();
    // Editing the citations for this preview must preserve edits to its card faces.
    await suggestion.getByRole('button', { name: '編輯雙面' }).click();
    await suggestion.getByRole('textbox', { name: '背面', exact: true }).fill('十二，因為是三組四個。');
    await references.getByRole('checkbox', { name: '小結' }).check();
    await references.getByRole('checkbox', { name: '小結' }).uncheck();
    await expect(suggestion.getByRole('radio', { name: '保留複習進度' })).toBeChecked();
    const adopting = watchCardEdit(page, id);
    await suggestion.getByRole('button', { name: '採用改寫' }).click();
    const result = await adopting;
    expect(await result.json()).toEqual({ ...schedule, ...course, contentVersion: 2 });
    await expect(card.getByText('十二，因為是三組四個。', { exact: true })).toBeVisible();
    await expect(reminder).toHaveCount(0);
    const body = result.request().postDataJSON();
    expect(body).toEqual({ baseVersion: 1, courseVersion: 1, notebookGeneration: expect.any(Number), envelope: {
      format: 1, nonce: expect.any(String), ciphertext: expect.any(String),
    } });
    const clear = await decryptFixtureCard(page, id, body.envelope);
    expect(clear).toMatchObject({
      front: [{ type: 'paragraph', text: '第二次改寫的題目' }],
      back: [{ type: 'paragraph', text: '十二，因為是三組四個。' }],
      source: { noteId, references: [{ id: rowId, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }] },
    });
    expect(cardWrites).toEqual([`PATCH ${path}`]);
    expect(new Set(notePaths)).toEqual(new Set(['GET /api/notes/snapshot']));
  });

  for (const changedNote of ['來源筆記的新出題內容', '來源筆記的空白列', '其他筆記'] as const) {
    test(`採用改寫遇到另一台裝置儲存${changedNote}時重新核對來源`, async ({ page, browser }) => {
      const { noteId, requestId } = await startCardGeneration(page);
      const original = '尚未採用建議的原卡';
      const [id] = await acceptCards(page, requestId, [{ front: original, sources: ['summary'] }]);
      const summary = '已確認的新小結，提示擁有者改寫卡片。';
      await completeNewVersion(page, summary);
      await page.getByRole('button', { name: /返回筆記列表/ }).click();
      await page.getByRole('button', { name: '卡庫' }).click();
      const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
      await card.getByRole('button', { name: '請 AI 建議改寫' }).click();
      await evaluateReply(page, cardReply(await promptRequestId(page), [{ id: 'summary', quote: summary }]));
      const suggestion = card.getByRole('article', { name: '改寫建議' });
      await suggestion.getByRole('button', { name: '編輯雙面' }).click();
      const answer = suggestion.getByRole('textbox', { name: '背面', exact: true });
      await answer.fill('採用前編輯的草稿。');

      const other = await secondDevice(browser, page);
      try {
        const device = await other.newPage();
        const sourceChanged = changedNote === '來源筆記的新出題內容';
        if (changedNote === '其他筆記') await startCardGeneration(device);
        else await openSavedNote(device, noteId);
        const path = `/api/cards/${id}`;
        const { held } = await holdNextCardWrite(page, `**${path}`);
        const attempt = watchCardEdit(page, id);
        const retry = sourceChanged ? null : page.waitForResponse((response) =>
          new URL(response.url()).pathname === path && response.request().method() === 'PATCH' && response.ok());
        const adopt = suggestion.getByRole('button', { name: '採用改寫' });
        await adopt.click();
        const route = await held;
        try {
          if (changedNote === '來源筆記的空白列') {
            await device.getByRole('button', { name: '寫提示題', exact: true }).click();
            await device.getByRole('button', { name: '新增筆記列' }).click();
            await expect(device.getByRole('status')).toHaveText('已儲存');
          } else {
            await completeNewVersion(device, '另一台裝置剛重新完成的小結。');
          }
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

  test('改寫儲存須同時符合筆記世代、卡片內容及選擇重設時的排程版本', async ({ page }) => {
    const { requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    const headers = ownerAt(now);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const accepted = watchAcceptance(page, 201);
    const [id] = await acceptCards(page, requestId, [{ front: '需要比對版本的卡片', sources: ['summary'] }]);
    const { notebookGeneration: previousGeneration, envelope, courseId, courseVersion } = (await accepted).request().postDataJSON();
    const course = { courseId, courseVersion, courseStatus: 'active' };
    const path = `/api/cards/${id}`;
    const readCard = async () => {
      const response = await page.request.get('/api/cards', { headers });
      return (await response.json()).cards.find((card: { id: string }) => card.id === id);
    };

    await completeNewVersion(page, '其他裝置也能完成的新版本。');
    const snapshot = await page.request.get('/api/notes/snapshot', { headers });
    const { notebookGeneration } = await snapshot.json();
    expect(notebookGeneration).toBeGreaterThan(previousGeneration);
    const review = await page.request.post(`${path}/review`, { headers, data: { contentVersion: 1, scheduleVersion: 0, courseVersion, rating: 'good' } });
    expect(review.ok()).toBe(true);
    const schedule = await review.json();
    const edit = { baseVersion: 1, courseVersion, envelope, notebookGeneration };

    for (const options of [{}, { resetScheduleVersion: 1 }]) {
      const staleSource = await page.request.patch(path, { headers, data: { ...edit, ...options, notebookGeneration: previousGeneration } });
      expect(staleSource.status()).toBe(409);
      expect(await staleSource.json()).toEqual({ error: 'notebook_changed' });
    }
    const staleReview = await page.request.patch(path, { headers, data: { ...edit, resetScheduleVersion: 0 } });
    expect(staleReview.status()).toBe(409);
    expect(await staleReview.json()).toEqual({ error: 'card_changed' });
    expect(await readCard()).toEqual({ ...schedule, ...course, contentVersion: 1, envelope });

    const kept = await page.request.patch(path, { headers, data: edit });
    expect(kept.status()).toBe(200);
    expect(await kept.json()).toEqual({ ...schedule, ...course, contentVersion: 2 });
    const staleCard = await page.request.patch(path, { headers, data: { ...edit, resetScheduleVersion: 1 } });
    expect(staleCard.status()).toBe(409);
    expect(await staleCard.json()).toEqual({ error: 'card_changed' });
    const reset = await page.request.patch(path, { headers, data: { ...edit, baseVersion: 2, resetScheduleVersion: 1 } });
    expect(reset.status()).toBe(200);
    expect(await readCard()).toEqual({ id, ...course, contentVersion: 3, scheduleVersion: 2, lastReviewedAt: null, dueAt: now, envelope });
  });
}

export function registerApiCardRewrites() {
  test('API 改寫拒絕舊版本的新版回覆，重新請求後可採用巢狀卡面並重設進度', async ({ page, browser, baseURL }) => {
    const { noteId, rowId, rowAlias, requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const [id] = await acceptCards(page, requestId, [{ front: '等候改寫的原卡', sources: [rowAlias, 'summary'] }]);
    const path = `/api/cards/${id}`;
    const rated = await page.request.post(`${path}/review`, { headers: ownerAt(now), data: { contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'good' } });
    expect(rated.ok()).toBe(true);
    await page.context().setExtraHTTPHeaders({});
    const initialSummary = '本次改寫之前完成的小結。';
    const latestSummary = '另一裝置重新完成的最新小結。';
    await completeNewVersion(page, initialSummary);
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '卡庫' }).click();

    let signalPrompt!: (prompt: string) => void;
    const firstPrompt = new Promise<string>((resolve) => { signalPrompt = resolve; });
    let releaseReply!: () => void;
    const delayed = new Promise<void>((resolve) => { releaseReply = resolve; });
    const appOrigin = new URL(baseURL!).origin;
    const service = await startAiService(async (prompt) => {
      signalPrompt(prompt);
      await delayed;
      const quote = prompt.includes(latestSummary) ? latestSummary : initialSummary;
      return JSON.stringify({ requestId: requestIdFromPrompt(prompt), cards: [{
        front: [{ type: 'paragraph', inlines: [
          { type: 'text', text: '轉發改寫建議' },
          { type: 'formula', latex: String.raw`\frac{12}{3}`, display: 'inline' },
        ] }],
        back: [{ type: 'list', items: [{ blocks: [
          { type: 'table', rows: [['從最新小結改寫的答案']] },
        ] }] }],
        sources: [{ id: 'summary', quote }],
      }] });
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
      await card.getByRole('button', { name: '放棄改寫' }).click();
      await card.getByRole('button', { name: '請 AI 建議改寫' }).click();
      await expect(apiMode).toHaveAttribute('aria-pressed', 'true');
      expect(service.received.map(({ path }) => path)).toEqual(['/provider/v1/models']);

      const workspace: Request[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).origin === appOrigin) workspace.push(request);
      });
      const send = card.getByRole('button', { name: submitLabel });
      await send.click();
      const stalePrompt = await firstPrompt;
      expect(stalePrompt).toContain(initialSummary);
      expect(stalePrompt).not.toContain('等候改寫的原卡');
      for (const internalId of [noteId, id, rowId, rowAlias]) expect(stalePrompt).not.toContain(internalId);
      await completeNewVersion(device, latestSummary);
      releaseReply();
      const suggestion = card.getByRole('article', { name: '改寫建議' });
      await expect(card.getByRole('alert')).toContainText('請使用最新完成版本重新取得改寫建議');
      await expect(suggestion).toHaveCount(0);
      expect(workspace.every((request) => request.method() === 'GET' || new URL(request.url()).pathname === '/api/ai-relay/completions')).toBe(true);

      await send.click();
      await expect(suggestion.getByRole('list').getByRole('table')).toContainText('從最新小結改寫的答案');
      await expect(suggestion.locator('math:not([display="block"]) mfrac')).toHaveText('123');
      await expect(suggestion.getByRole('group', { name: '來源引用' })).toContainText(latestSummary);
      const completion = service.received.at(-1)!;
      expect(completion).toMatchObject({ method: 'POST', path: '/provider/v1/chat/completions', headers: {
        authorization: `Bearer ${mockKey}`,
      } });
      expect(completion.headers.origin).toBeUndefined();
      const { messages } = JSON.parse(completion.body);
      expect(messages[0].content).toContain(latestSummary);
      expect(requestIdFromPrompt(messages[0].content)).not.toBe(requestIdFromPrompt(stalePrompt));
      await page.context().setExtraHTTPHeaders(fixtureTime(now));
      await suggestion.getByRole('radio', { name: '重設複習進度' }).check();
      const adopting = watchCardEdit(page, id);
      await suggestion.getByRole('button', { name: '採用改寫' }).click();
      const updated = await adopting;
      expect(await updated.json()).toMatchObject({ id, contentVersion: 2, scheduleVersion: 2, lastReviewedAt: null, dueAt: now });
      await expect(card.getByText('可首次複習')).toBeVisible();
      await expect(card.getByText('卡片更新提醒', { exact: true })).toHaveCount(0);
      await expect(card.getByRole('list').getByRole('table')).toContainText('從最新小結改寫的答案');
      const exposed = workspace.filter((request) => new URL(request.url()).pathname !== '/api/ai-relay/completions')
        .map((request) => `${request.url()}\n${request.postData() ?? ''}`).join('\n');
      for (const privateValue of [noteId, rowId, mockKey, latestSummary, '轉發改寫建議']) {
        expect(exposed).not.toContain(privateValue);
      }
    } finally {
      releaseReply();
      await other.close();
      await service.close();
    }
  });
}
