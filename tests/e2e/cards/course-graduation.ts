import { expect, test, type Page } from '@playwright/test';
import { enterTestCourse } from '../course-support';
import {
  acceptCards, cardReply, completeNewVersion, evaluateReply, fixtureTime, holdNextCardWrite, ownerAt,
  promptRequestId, secondDevice, startCardGeneration, watchAcceptance, watchCardEdit,
} from './support';

async function graduate(page: Page) {
  await page.getByRole('button', { name: '標為已畢業' }).click();
  await expect(page.getByRole('button', { name: '恢復學習' })).toBeVisible();
}

async function resumeLearning(page: Page) {
  await page.getByRole('button', { name: '恢復學習' }).click();
  await expect(page.getByRole('button', { name: '標為已畢業' })).toBeVisible();
}

export function registerCourseGraduation() {
  test('今日複習只排入學習中的課程，恢復學習後原排程直接生效', async ({ page, browser }) => {
    const reviewedAt = Date.UTC(2002, 0, 1);
    const now = reviewedAt + 90_000;
    const alpha = '即將畢業的課程';
    const beta = '繼續複習的課程';
    const back = () => page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.context().setExtraHTTPHeaders(fixtureTime(reviewedAt));
    const { requestId } = await startCardGeneration(page, alpha);
    const [newId, overdueId, upcomingId] = await acceptCards(page, requestId, [
      { front: '畢業前的全新卡', sources: ['summary'] },
      { front: '畢業前的逾期卡', sources: ['summary'] },
      { front: '畢業前的未到期卡', sources: ['summary'] },
    ]);
    const rate = (id: string, time: number, courseVersion: number, scheduleVersion: number, rating: string) =>
      page.request.post(`/api/cards/${id}/review`, {
        headers: ownerAt(time), data: { contentVersion: 1, courseVersion, scheduleVersion, rating },
      });
    const short = await rate(overdueId, reviewedAt, 1, 0, 'again');
    const long = await rate(upcomingId, reviewedAt, 1, 0, 'good');
    expect(short.status()).toBe(200);
    expect(long.status()).toBe(200);
    const overdue = await short.json();
    const upcoming = await long.json();
    expect(overdue.dueAt).toBe(reviewedAt + 60_000);
    expect(upcoming.dueAt).toBeGreaterThan(now);
    await back();

    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const otherSource = await startCardGeneration(page, beta);
    const [otherId] = await acceptCards(page, otherSource.requestId, [{ front: '仍應複習的卡', sources: ['summary'] }]);
    await back();
    await enterTestCourse(page, alpha);

    const readDue = async (time = now) => (await page.request.get('/api/cards/due', { headers: ownerAt(time) })).json();
    const before = await readDue();
    expect(before.cards.map(({ id }: { id: string }) => id)).toEqual([newId, overdueId, otherId]);
    expect(before.nextDueAt).toBe(upcoming.dueAt);

    const other = await secondDevice(browser, page);
    try {
      await other.setExtraHTTPHeaders(fixtureTime(now));
      const device = await other.newPage();
      await enterTestCourse(device, alpha);
      await device.getByRole('button', { name: '今日複習' }).click();
      await expect(device.getByText('畢業前的全新卡', { exact: true })).toBeVisible();
      await device.getByRole('textbox', { name: /試答/ }).fill('畢業前的試答');
      await device.getByRole('button', { name: '翻面' }).click();

      await graduate(page);
      expect(await readDue()).toMatchObject({ cards: [{ id: otherId }], nextDueAt: null });
      expect(await readDue(upcoming.dueAt)).toMatchObject({ cards: [{ id: otherId }], nextDueAt: null });
      expect((await rate(overdueId, now, 1, 1, 'easy')).status()).toBe(409);
      expect((await rate(overdueId, now, 2, 1, 'easy')).status()).toBe(409);

      for (const library of ['課程卡片', '卡庫']) {
        await page.getByRole('button', { name: library, exact: true }).click();
        const article = page.getByRole('article', { name: `卡片 ${newId.slice(0, 8)}` });
        await expect(article).toContainText('畢業前的全新卡');
        await expect(article).toContainText('原卡答案');
        await expect(article.getByRole('button', { name: '手動改卡' })).toHaveCount(0);
        await back();
      }

      await resumeLearning(page);
      expect((await rate(overdueId, now, 1, 1, 'easy')).status()).toBe(409);
      const restored = await readDue();
      expect(restored.cards).toEqual(before.cards.map((card: { id: string }) =>
        card.id === otherId ? card : { ...card, courseVersion: 3 }));
      expect(restored.nextDueAt).toBe(upcoming.dueAt);
      expect(await readDue(upcoming.dueAt)).toMatchObject({ hasMore: true, nextDueAt: null });

      await device.getByRole('button', { name: '重新整理今日複習' }).click();
      await expect(device.getByRole('textbox', { name: /試答/ })).toHaveValue('');
      await expect(device.getByRole('group', { name: '複習評級' })).toHaveCount(0);
      expect((await rate(overdueId, now, 3, 1, 'easy')).status()).toBe(200);
      expect((await rate(newId, upcoming.dueAt, 3, 0, 'good')).status()).toBe(200);
      expect((await readDue(upcoming.dueAt)).cards).toContainEqual(expect.objectContaining({ ...upcoming, courseVersion: 3 }));
    } finally {
      await other.close();
    }
  });

  test('候選卡片的認收請求晚於畢業和恢復學習時，Worker 拒絕舊請求', async ({ page, browser }) => {
    const course = '候選卡片版本測試';
    const { noteId, requestId } = await startCardGeneration(page, course);
    await evaluateReply(page, cardReply(requestId, ['summary']));
    const candidate = page.getByRole('article', { name: '候選卡片 1' });
    const accept = candidate.getByRole('button', { name: '認收' });
    const other = await secondDevice(browser, page);
    try {
      const device = await other.newPage();
      await enterTestCourse(device, course);
      const { held } = await holdNextCardWrite(page);
      const attempt = watchAcceptance(page);
      await accept.click();
      const route = await held;
      try {
        await graduate(device);
        await resumeLearning(device);
      } finally {
        await route.continue();
      }

      const rejected = await attempt;
      expect(rejected.request().postDataJSON().courseVersion).toBe(1);
      expect(rejected.status()).toBe(409);
      expect(await rejected.json()).toEqual({ error: 'course_changed' });
      await expect(page.getByRole('alert')).toContainText('課程已變更');
      await expect(candidate).toBeVisible();
      await expect(accept).toBeDisabled();

      await page.getByRole('button', { name: /返回筆記列表/ }).click();
      await page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` }).click();
      await page.getByRole('button', { name: '產生純文字提示詞' }).click();
      const fresh = await promptRequestId(page);
      expect(fresh).not.toBe(requestId);
      await acceptCards(page, fresh, [{ front: '恢復後新認收的卡片', sources: ['summary'] }]);
    } finally {
      await other.close();
    }
  });

  test('畢業再恢復會讓先前的改寫回覆和採用請求失效', async ({ page, browser }) => {
    const course = '改寫建議版本測試';
    const { requestId } = await startCardGeneration(page, course);
    const originalFront = '保留的原卡題目';
    const [id] = await acceptCards(page, requestId, [{ front: originalFront, sources: ['summary'] }]);
    const summary = '改寫原卡時應採用的最新小結。';
    await completeNewVersion(page, summary);
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '卡庫' }).click();
    const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    const rewrite = card.getByRole('button', { name: '請 AI 建議改寫' });
    const suggestion = card.getByRole('article', { name: '改寫建議' });
    const reply = async () => cardReply(await promptRequestId(page), [{ id: 'summary', quote: summary }]);
    const other = await secondDevice(browser, page);
    try {
      const device = await other.newPage();
      await enterTestCourse(device, course);
      await rewrite.click();
      const oldReply = await reply();
      await graduate(device);
      await resumeLearning(device);
      await evaluateReply(page, oldReply);
      await expect(card.getByRole('alert')).toContainText('課程已變更');
      await expect(suggestion).toHaveCount(0);

      await card.getByRole('button', { name: '放棄改寫' }).click();
      await page.getByRole('button', { name: '重新整理卡庫' }).click();
      await rewrite.click();
      await evaluateReply(page, await reply());
      const path = `/api/cards/${id}`;
      const { held } = await holdNextCardWrite(page, `**${path}`);
      const attempt = watchCardEdit(page, id);
      const adopt = suggestion.getByRole('button', { name: '採用改寫' });
      await adopt.click();
      const route = await held;
      try {
        await graduate(device);
        await resumeLearning(device);
      } finally {
        await route.continue();
      }
      const rejected = await attempt;
      expect(rejected.request().postDataJSON().courseVersion).toBe(3);
      expect(rejected.status()).toBe(409);
      expect(await rejected.json()).toEqual({ error: 'course_changed' });
      await expect(card.getByRole('alert')).toContainText('課程已變更');
      await expect(adopt).toBeDisabled();
      await suggestion.getByRole('button', { name: '放棄改寫' }).click();
      await page.getByRole('button', { name: '重新整理卡庫' }).click();
      await expect(card).toContainText(originalFront);
    } finally {
      await other.close();
    }
  });
}
