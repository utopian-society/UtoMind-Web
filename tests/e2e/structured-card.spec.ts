import { expect, test } from '@playwright/test';
import { fixtureD1 } from '../harness/d1';
import {
  cardReply, completeNewVersion, decryptFixtureCard, evaluateReply, fixtureTime, ownerAt, promptRequestId,
  secondDevice, startCardGeneration, watchAcceptance, watchCardEdit,
} from './cards/support';
import { exportMarkdown } from './course-support';

test('認收雙面的公式與巢狀卡面後，可跨畫面閱讀及匯出', async ({ page }) => {
  const { noteId, requestId } = await startCardGeneration(page, '新版卡面課程');
  await evaluateReply(page, cardReply(requestId, ['summary'], '計算$x$留作文字', '驗算步驟'));
  const candidate = page.getByRole('article', { name: '候選卡片 1' });
  await candidate.getByRole('button', { name: '編輯雙面' }).click();
  const toolbar = candidate.getByRole('group', { name: '內容工具列' });
  const palette = toolbar.getByRole('button', { name: '插入 LaTeX' });
  const blankFormula = toolbar.getByRole('button', { name: '空白公式' });
  const finishFormula = candidate.getByRole('button', { name: '完成公式編輯' });
  const inline = String.raw`\frac{12}{3}`;
  const display = String.raw`\text{<\&>}`;
  const front = candidate.getByRole('textbox', { name: '正面', exact: true });
  await front.focus();
  await front.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(2, 2));
  await palette.click();
  await blankFormula.click();
  await candidate.getByRole('textbox', { name: '正面 · LaTeX', exact: true }).fill(inline);
  await finishFormula.click();

  const answer = candidate.getByRole('textbox', { name: '背面', exact: true });
  await answer.focus();
  await answer.press('End');
  await toolbar.getByRole('button', { name: '插入表格' }).click();
  const table = candidate.getByRole('table', { name: '背面 · 表格 2' });
  const cell = table.getByRole('textbox', { name: '第 1 列第 1 欄', exact: true });
  await cell.fill('核對前後');
  await cell.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(2, 2));
  await toolbar.getByRole('button', { name: '插入清單' }).click();
  const item = table.getByRole('textbox', { name: '清單項目 1', exact: true });
  await item.fill('用 <em>乘法</em> & 核對');
  await toolbar.getByRole('button', { name: '插入表格' }).click();
  await expect(toolbar.getByRole('alert')).toHaveText('同一路徑不能重複插入表格。');
  await expect(item).toBeFocused();
  await palette.click();
  await blankFormula.click();
  await candidate.getByRole('textbox', { name: '背面 · LaTeX', exact: true }).fill(display);
  const appearance = candidate.getByRole('combobox', { name: '公式顯示方式' });
  await expect(appearance).toHaveValue('inline');
  await appearance.selectOption('display');
  await finishFormula.click();
  await candidate.getByRole('button', { name: '預覽雙面' }).click();

  const accepting = watchAcceptance(page);
  await candidate.getByRole('button', { name: '認收' }).click();
  await expect(candidate).toHaveCount(0);
  const accepted = await accepting;
  expect(accepted.status()).toBe(201);
  const { id }: { id: string } = await accepted.json();
  try {
    const { envelope } = accepted.request().postDataJSON();
    expect(envelope.format).toBe(1);
    expect(await decryptFixtureCard(page, id, envelope)).toMatchObject({
      schemaVersion: 2,
      front: [{ type: 'paragraph', inlines: [
        { type: 'text', text: '計算' },
        { id: expect.any(String), type: 'formula', latex: inline, display: 'inline' },
        { type: 'text', text: '$x$留作文字' },
      ] }],
      source: { noteId, references: [{ id: 'summary', fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }] },
    });

    const close = page.getByRole('button', { name: /返回筆記列表/ });
    const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    await close.click();
    for (const label of ['卡庫', '課程卡片']) {
      await page.getByRole('button', { name: label, exact: true }).click();
      await expect(card.getByText('$x$留作文字', { exact: true })).toBeVisible();
      await expect(card.locator('math mfrac')).toHaveText('123');
      const savedCell = card.getByRole('cell').filter({ has: page.getByText('前後', { exact: true }) });
      await expect(savedCell.getByText('核對', { exact: true })).toBeVisible();
      await expect(savedCell.getByRole('list')).toContainText('用 <em>乘法</em> & 核對');
      await expect(savedCell.getByRole('list').locator('[data-content-formula]')).toHaveCSS('display', 'block');
      await close.click();
    }

    const { filename, markdown } = await exportMarkdown(page);
    const exported = markdown.split('## 卡片\n')[1];
    expect(filename).toBe('新版卡面課程.md');
    expect(exported).toContain(`**正面**\n\n計算\` ${inline} \`\\$x\\$留作文字`);
    expect(exported).toContain('**背面**\n\n驗算步驟\n\n<table>');
    expect(exported).toMatch(/<table>.*核對<\/div><ul><li>.*&lt;em&gt;乘法&lt;\/em&gt; &amp; 核對.*<\/li><\/ul>.*前後.*<\/table>/);
    expect(exported).toContain(String.raw`<pre><code class="language-latex">\text{&lt;\&amp;&gt;}</code></pre>`);

    await page.getByRole('button', { name: '今日複習', exact: true }).click();
    const review = page.getByRole('article', { name: '待複習卡片' });
    await expect(review.locator('math mfrac')).toHaveText('123');
    await expect(review.getByRole('table')).toHaveCount(0);
    await review.getByRole('button', { name: '翻面' }).click();
    await expect(review.getByRole('table').getByRole('list').locator('math')).toBeAttached();
  } finally {
    fixtureD1(`DELETE FROM cards WHERE id = '${id}'`);
  }
});

test('手動改卡與採用改寫的新版卡面保留併發評級，明選重設時才核對排程版號', async ({ page, browser }) => {
  const now = Date.UTC(2000, 0, 2, 12);
  await page.context().setExtraHTTPHeaders(fixtureTime(now));
  const { noteId, requestId } = await startCardGeneration(page);
  const formula = '2^2 = 4';
  await evaluateReply(page, JSON.stringify({ requestId, cards: [{
    front: [{ type: 'formula', latex: formula }], back: [{ type: 'paragraph', text: '原卡答案' }],
    sources: [{ id: 'summary', quote: '乘法表示等量相加。' }],
  }] }));
  const accepting = watchAcceptance(page, 201);
  await page.getByRole('article', { name: '候選卡片 1' }).getByRole('button', { name: '認收' }).click();
  const accepted = await accepting;
  const { id }: { id: string } = await accepted.json();
  const other = await secondDevice(browser, page);
  try {
    const { courseId, courseVersion, envelope } = accepted.request().postDataJSON();
    const original = await decryptFixtureCard(page, id, envelope);
    expect(original).toMatchObject({ schemaVersion: 1, front: [{ type: 'formula', latex: formula }] });
    const path = `/api/cards/${id}`;
    const rateFromOtherDevice = async (reviewedAt: number, contentVersion: number, scheduleVersion: number) => {
      const rated = await other.request.post(`${path}/review`, {
        headers: ownerAt(reviewedAt), data: { contentVersion, scheduleVersion, courseVersion, rating: 'again' },
      });
      expect(rated.status()).toBe(200);
      return rated.json();
    };

    const close = page.getByRole('button', { name: /返回筆記列表/ });
    const library = page.getByRole('button', { name: '卡庫', exact: true });
    const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    const manual = card.getByRole('button', { name: '手動改卡' });
    const save = card.getByRole('button', { name: '儲存卡片' });
    const reset = card.getByRole('radio', { name: '重設複習進度' });
    const editManually = async () => {
      await manual.click();
      await card.getByRole('button', { name: '編輯雙面' }).click();
      await expect(card.getByRole('radio', { name: '保留複習進度' })).toBeChecked();
    };
    await close.click();
    await library.click();
    await expect(card.locator('math')).toBeAttached();
    await editManually();
    await card.getByRole('button', { name: '編輯公式' }).click();
    await expect(card.getByRole('textbox', { name: '正面 · LaTeX', exact: true })).toHaveValue(formula);
    const appearance = card.getByRole('combobox', { name: '公式顯示方式' });
    await expect(appearance).toHaveValue('display');
    await appearance.selectOption('inline');
    await card.getByRole('button', { name: '完成公式編輯' }).click();
    const firstRating = await rateFromOtherDevice(now, 1, 0);
    const saving = watchCardEdit(page, id);
    await save.click();
    await expect(manual).toBeVisible();
    const saved = await saving;
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toMatchObject({ ...firstRating, contentVersion: 2 });
    const manualWrite = saved.request().postDataJSON();
    expect(manualWrite).not.toHaveProperty('resetScheduleVersion');
    expect(await decryptFixtureCard(page, id, manualWrite.envelope)).toMatchObject({
      schemaVersion: 2, source: original.source, back: original.back,
      front: [{ type: 'paragraph', inlines: [
        { type: 'text' }, { id: original.front[0].id, type: 'formula', latex: formula, display: 'inline' }, { type: 'text' },
      ] }],
    });
    const staleContent = await other.request.patch(path, { headers: ownerAt(now), data: manualWrite });
    expect(staleContent.status()).toBe(409);

    await close.click();
    await page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` }).click();
    const summary = '等量相加也能用乘法反推。';
    await completeNewVersion(page, summary);
    await close.click();
    await library.click();
    await card.getByRole('button', { name: '請 AI 建議改寫' }).click();
    await evaluateReply(page, cardReply(await promptRequestId(page), [{ id: 'summary', quote: summary }]));
    const suggestion = card.getByRole('article', { name: '改寫建議' });
    await suggestion.getByRole('button', { name: '編輯雙面' }).click();
    await suggestion.getByRole('textbox', { name: '背面', exact: true }).press('End');
    await suggestion.getByRole('button', { name: '插入 LaTeX' }).click();
    await suggestion.getByRole('button', { name: '空白公式' }).click();
    await suggestion.getByRole('textbox', { name: '背面 · LaTeX', exact: true }).fill(String.raw`3 \cdot 4 = 12`);
    await expect(suggestion.getByRole('radio', { name: '保留複習進度' })).toBeChecked();
    const secondRating = await rateFromOtherDevice(firstRating.dueAt, 2, 1);
    const adopting = watchCardEdit(page, id);
    await suggestion.getByRole('button', { name: '採用改寫' }).click();
    const adopted = await adopting;
    expect(adopted.status()).toBe(200);
    expect(await adopted.json()).toMatchObject({ ...secondRating, contentVersion: 3 });
    expect(adopted.request().postDataJSON()).not.toHaveProperty('resetScheduleVersion');
    await expect(card.locator('math')).toBeAttached();

    await editManually();
    const draft = card.getByRole('textbox', { name: '正面', exact: true });
    await draft.fill('準備重設的題目');
    await reset.check();
    const thirdRating = await rateFromOtherDevice(secondRating.dueAt, 3, 2);
    const rejecting = watchCardEdit(page, id);
    await save.click();
    const rejected = await rejecting;
    expect(rejected.status()).toBe(409);
    expect(await rejected.json()).toEqual({ error: 'card_changed' });
    await expect(draft).toHaveValue('準備重設的題目');
    const stored = await other.request.get(`/api/cards?courseId=${courseId}`, { headers: ownerAt(now) });
    expect((await stored.json()).cards).toEqual([expect.objectContaining({
      ...thirdRating, contentVersion: 3, envelope: adopted.request().postDataJSON().envelope,
    })]);

    await card.getByRole('button', { name: '取消編輯' }).click();
    await page.getByRole('button', { name: '重新整理卡庫' }).click();
    await editManually();
    await draft.fill('準備重設的題目');
    await reset.check();
    const resetAt = thirdRating.lastReviewedAt + 1;
    await page.context().setExtraHTTPHeaders(fixtureTime(resetAt));
    const resetting = watchCardEdit(page, id);
    await save.click();
    const restarted = await resetting;
    expect(restarted.status()).toBe(200);
    expect(await restarted.json()).toMatchObject({ id, contentVersion: 4, scheduleVersion: 4, lastReviewedAt: null, dueAt: resetAt });
    await expect(card.getByText('可首次複習')).toBeVisible();
    await expect(card.locator('math')).toBeAttached();
  } finally {
    await other.close();
    fixtureD1(`DELETE FROM cards WHERE id = '${id}'`);
  }
});
