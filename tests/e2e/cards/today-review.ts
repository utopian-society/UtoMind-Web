import { expect, test, type Page } from '@playwright/test';
import { fixtureD1 } from '../../harness/d1';
import {
  acceptCards, cardReply, decryptFixtureCard, evaluateReply, fixtureTime, holdNextCardWrite,
  ownerAt, secondDevice, startCardGeneration, startNote, watchAcceptance, watchCardEdit,
} from './support';

async function freezeReviewClock(page: Page, serverNow: number) {
  const deviceNow = serverNow + 86_400_000;
  await page.clock.install({ time: deviceNow });
  await page.clock.pauseAt(deviceNow + 1_000);
}

export function registerTodayReview() {
  test('今日複習只讀取當前卡面，用完一批才讀下一批，評級失敗時保留試答', async ({ page }) => {
    const { requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const drafts = Array.from({ length: 7 }, (_, index) => ({ front: `分批複習第 ${index + 1} 張`, sources: ['summary'] }));
    const ids = await acceptCards(page, requestId, drafts);
    const ordered = drafts.map((draft, index) => ({ ...draft, id: ids[index] })).sort((a, b) => a.id < b.id ? -1 : 1);
    const reads: URL[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && /^\/api\/(cards|review)(\/|$)/.test(url.pathname)) reads.push(url);
    });
    await freezeReviewClock(page, now);
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '今日複習' }).click();
    const trial = page.getByRole('textbox', { name: /試答/ });
    const flip = page.getByRole('button', { name: '翻面' });
    const rate = page.getByRole('button', { name: '尚可' });
    const card = page.getByRole('article', { name: '待複習卡片' });
    await expect(card).toContainText(ordered[0].front);
    expect(reads.map(({ pathname }) => pathname)).toEqual(['/api/review/due', `/api/review/cards/${ordered[0].id}`]);
    await trial.fill('暫存試答直到成功評級');
    await flip.click();
    await page.route(`**/api/review/cards/${ordered[0].id}`, (route) => route.abort(), { times: 1 });
    await rate.click();
    await expect(page.getByRole('alert')).toHaveText('無法儲存複習評級，請重試。');
    await expect(card).toContainText('暫存試答直到成功評級');

    for (const [index, { front }] of ordered.entries()) {
      await expect(card).toContainText(front);
      await expect(page.getByRole('status')).toContainText(index < ordered.length - 1
        ? '還有其他到期卡片。' : '這是目前最後一張到期卡片。');
      expect(reads.filter(({ pathname }) => pathname === '/api/review/due')).toHaveLength(Math.floor(index / 3) + 1);
      expect(reads.filter(({ pathname }) => pathname !== '/api/review/due').map(({ pathname, search }) => pathname + search))
        .toEqual(ordered.slice(0, index + 1).map(({ id }) => `/api/review/cards/${id}?current=${id}.1.0.1`));
      if (index > 0) {
        await expect(trial).toHaveValue('');
        await flip.click();
      }
      await rate.click();
    }
    await expect(page.getByRole('status')).toHaveText('目前沒有到期的卡片。');
    expect(reads.filter(({ pathname }) => pathname === '/api/review/due')).toHaveLength(3);
  });

  test('卡面開啟前已被評級時，核對到期排程後繼續下一張', async ({ page }) => {
    const { requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const drafts = ['開卡前可能被評級的第一個卡面', '開卡前可能被評級的第二個卡面'];
    const ids = await acceptCards(page, requestId, drafts.map((front) => ({ front, sources: ['summary'] })));
    const [stale, next] = [...ids].sort();
    const facePath = `/api/review/cards/${stale}`;
    await page.route((url) => url.pathname === facePath, async (route) => {
      const reviewed = await page.request.post(`/api/cards/${stale}/review`, {
        headers: ownerAt(now), data: { contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'good' },
      });
      expect(reviewed.status()).toBe(200);
      await route.fallback();
    }, { times: 1 });
    const face = page.waitForResponse((response) => new URL(response.url()).pathname === facePath);
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '今日複習' }).click();
    expect((await face).status()).toBe(409);
    await expect(page.getByRole('article', { name: '待複習卡片' })).toContainText(drafts[ids.indexOf(next)]);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('重新連線補入較早到期的一批卡片，保留目前有效的試答', async ({ page, browser }) => {
    const { requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const front = '有效試答正在填寫的卡片';
    await acceptCards(page, requestId, [{ front, sources: ['summary'] }]);
    await freezeReviewClock(page, now);
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '今日複習' }).click();
    const trial = page.getByRole('textbox', { name: /試答/ });
    const card = page.getByRole('article', { name: '待複習卡片' });
    await expect(card).toContainText(front);
    await trial.fill('同步後仍有效的試答');

    const other = await secondDevice(browser, page);
    const created: string[] = [];
    try {
      const device = await other.newPage();
      device.on('response', (response) => {
        const match = /^\/api\/cards\/([0-9a-f-]{36})$/.exec(new URL(response.url()).pathname);
        if (match && response.request().method() === 'PUT' && response.status() === 201) created.push(match[1]);
      });
      const source = await startCardGeneration(device);
      await other.setExtraHTTPHeaders(fixtureTime(now - 1));
      const earlier = Array.from({ length: 4 }, (_, index) => ({ front: `較早到期的新卡 ${index + 1}`, sources: ['summary'] }));
      const ids = await acceptCards(device, source.requestId, earlier);
      const firstDue = earlier[ids.indexOf([...ids].sort()[0])].front;

      const rechecked = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/review/due');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      expect((await rechecked).ok()).toBe(true);
      await expect(page.getByRole('status')).toContainText('還有其他到期卡片。');
      await expect(card).toContainText(front);
      await expect(trial).toHaveValue('同步後仍有效的試答');
      await page.getByRole('button', { name: '翻面' }).click();
      await page.getByRole('button', { name: '尚可' }).click();
      await expect(card).toContainText(firstDue);
      await expect(trial).toHaveValue('');
    } finally {
      await other.close();
      if (created.length) fixtureD1(`DELETE FROM cards WHERE id IN (${created.map((id) => `'${id}'`).join(', ')})`);
    }
  });

  test('逐張認收的密文可跨裝置複習，評級只更新一次且可同日再到期', async ({ page, browser }) => {
    const { noteId, rowId, rowAlias, requestId } = await startCardGeneration(page);
    const reply = JSON.parse(cardReply(requestId, [rowAlias, 'summary'], '乘法認收範例'));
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
      await expect(device.getByRole('status')).toHaveText('已儲存');
      await route.continue();
      expect((await conflict).status()).toBe(409);
      const response = await saved;
      const metadata = await response.json();
      expect(metadata.id).not.toBe(noteId);
      expect(metadata).toMatchObject({ dueAt: reviewedAt, lastReviewedAt: null, scheduleVersion: 0 });
      await expect(page.getByText('此候選仍留在原分頁', { exact: true })).toBeVisible();

      const body = response.request().postDataJSON();
      expect(Object.keys(body).sort()).toEqual(['courseId', 'courseVersion', 'envelope', 'notebookGeneration']);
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

      const duePath = '/api/review/due';
      const reviewPath = `/api/review/cards/${metadata.id}`;
      const submittedReview = (tab: Page) => tab.waitForResponse((response) =>
        new URL(response.url()).pathname === reviewPath && response.request().method() === 'POST');
      await other.setExtraHTTPHeaders(fixtureTime(reviewedAt));
      for (const tab of [page, device]) {
        await freezeReviewClock(tab, reviewedAt);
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

      const firstRatedAt = reviewedAt + 5_000;
      await page.context().setExtraHTTPHeaders(fixtureTime(firstRatedAt));
      await page.clock.fastForward(5_000);
      const rating = submittedReview(page);
      await page.getByRole('button', { name: '無法作答' }).click();
      const rated = await rating;
      expect(rated.status()).toBe(200);
      const dueAt = firstRatedAt + 60_000;
      const firstRating = rated.request().postDataJSON();
      const firstMemory = { stability: expect.closeTo(0.1104, 6), difficulty: expect.closeTo(6.1686, 6), stabilityFast: expect.closeTo(0.08832, 6) };
      expect(firstRating).toEqual({
        contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'again', reviewedAt: firstRatedAt, dueAt,
        memory: firstMemory,
      });
      const firstReview = { id: metadata.id, lastReviewedAt: firstRatedAt, dueAt, scheduleVersion: 1 };
      expect(await rated.json()).toEqual(firstReview);
      await expect(page.getByText('目前沒有到期的卡片。')).toBeVisible();

      const early = await other.request.get(duePath, { headers: ownerAt(dueAt - 1) });
      expect(await early.json()).toMatchObject({ cards: [], serverNow: dueAt - 1, nextDueAt: dueAt });
      const earlyRating = await other.request.post(reviewPath, {
        headers: ownerAt(dueAt - 1), data: { ...firstRating, scheduleVersion: 1, reviewedAt: dueAt - 1, dueAt: dueAt + 59_999 },
      });
      expect(earlyRating.status()).toBe(409);

      await page.context().setExtraHTTPHeaders(fixtureTime(dueAt));
      await page.clock.fastForward(60_000);
      await expect(page.getByText('乘法認收範例', { exact: true })).toBeVisible();
      await expect(trialBox(page)).toHaveValue('');
      await expect(page.getByText(answer, { exact: true })).toHaveCount(0);

      const stale = await other.request.post(reviewPath, {
        headers: ownerAt(dueAt), data: firstRating,
      });
      expect(stale.status()).toBe(409);
      const metadataFields = { courseId: body.courseId, courseVersion: 1, courseStatus: 'active', contentVersion: 1 };
      for (const now of [dueAt, dueAt + 86_400_000]) {
        const due = await other.request.get(duePath, { headers: ownerAt(now) });
        expect((await due.json()).cards).toContainEqual({ ...firstReview, ...metadataFields, memory: firstMemory });
      }

      await other.setExtraHTTPHeaders(fixtureTime(dueAt));
      const refreshDevice = device.getByRole('button', { name: '重新整理今日複習' });
      await refreshDevice.click();
      await expect(refreshDevice).toBeEnabled();
      for (const tab of [page, device]) await tab.getByRole('button', { name: '翻面' }).click();
      const concurrent = Promise.all([submittedReview(page), submittedReview(device)]);
      await Promise.all([
        page.getByRole('button', { name: '困難' }).click(),
        device.getByRole('button', { name: '簡單' }).click(),
      ]);
      const ratings = await concurrent;
      expect(ratings.map((response) => response.status()).sort()).toEqual([200, 409]);
      const accepted = await ratings.find((response) => response.ok())!.json();
      expect(accepted).toMatchObject({ id: metadata.id, scheduleVersion: 2, lastReviewedAt: dueAt });
      const reloaded = await other.request.get('/api/cards', { headers: ownerAt(dueAt) });
      expect((await reloaded.json()).cards).toContainEqual({ ...accepted, ...metadataFields, envelope: body.envelope });
    } finally {
      await other.close();
    }
  });

  for (const action of ['重新整理今日複習', '尚可', '切回分頁'] as const) {
    const actionLabel = action === '尚可' ? '送出舊卡面的評級' : action;
    test(`另一台裝置保留進度改卡後，${actionLabel}會更新卡面並清除舊試答`, async ({ page, browser }) => {
      const { requestId } = await startCardGeneration(page);
      const now = Date.UTC(2000, 0, 2, 12);
      await page.context().setExtraHTTPHeaders(fixtureTime(now));
      const [id] = await acceptCards(page, requestId, [{ front: '這是舊卡正面', sources: ['summary'] }]);
      await freezeReviewClock(page, now);
      const back = (tab: Page) => tab.getByRole('button', { name: /返回筆記列表/ });
      await back(page).click();
      await page.getByRole('button', { name: '今日複習' }).click();
      const trial = page.getByRole('textbox', { name: /試答/ });
      const flip = page.getByRole('button', { name: '翻面' });
      await trial.fill('舊卡的試答');
      await flip.click();
      await expect(page.getByText('原卡答案', { exact: true })).toBeVisible();

      const other = await secondDevice(browser, page);
      try {
        const device = await other.newPage();
        await device.goto('/');
        await device.getByRole('button', { name: /知識學習/ }).click();
        await device.getByRole('button', { name: '卡庫' }).click();
        const card = device.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
        await card.getByRole('button', { name: '手動改卡' }).click();
        await card.getByRole('button', { name: '編輯雙面' }).click();
        await card.getByRole('textbox', { name: '正面', exact: true }).fill('這是新卡正面');
        await card.getByRole('textbox', { name: '背面', exact: true }).fill('這是新卡背面');
        const writing = watchCardEdit(device, id);
        await card.getByRole('button', { name: '儲存卡片' }).click();
        expect(await (await writing).json()).toMatchObject({ contentVersion: 2, scheduleVersion: 0 });

        const rating = action === '尚可' ? page.waitForResponse((response) =>
          new URL(response.url()).pathname === `/api/review/cards/${id}` && response.request().method() === 'POST') : null;
        if (action === '切回分頁') await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        else await page.getByRole('button', { name: action }).click();
        if (rating) {
          const rejected = await rating;
          expect(rejected.request().postDataJSON()).toMatchObject({
            contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'good', reviewedAt: now,
          });
          expect(rejected.status()).toBe(409);
        }
        await expect(page.getByText('這是新卡正面', { exact: true })).toBeVisible();
        await expect(trial).toHaveValue('');
        await expect(page.getByText('這是新卡背面', { exact: true })).toHaveCount(0);
        await flip.click();
        await expect(page.getByText('這是新卡背面', { exact: true })).toBeVisible();
        const due = await page.request.get('/api/review/due', { headers: ownerAt(now) });
        expect((await due.json()).cards).toContainEqual(expect.objectContaining({
          id, contentVersion: 2, scheduleVersion: 0, lastReviewedAt: null,
        }));
      } finally {
        await other.close();
      }
    });
  }
}
