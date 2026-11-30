import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { importContentKeys } from '../../web/src/lib/content-crypto';
import { createNoteRepository } from '../../web/src/lib/notes';
import { cardReply, evaluateReply, fixtureKey, requestIdFromPrompt, rowAliasFromPrompt } from './cards/support';
import { courseButton, createCourse, enterTestCourse, exportMarkdown, ownerHeaders } from './course-support';

async function selectRange(input: Locator, start: number, end = start) {
  await input.focus();
  await input.evaluate((element: HTMLTextAreaElement, range) => element.setSelectionRange(range.start, range.end), { start, end });
}

async function insertFormula(page: Page, toolbar: Locator, input: Locator, offset: number, source: string) {
  await selectRange(input, offset);
  await toolbar.getByRole('button', { name: '插入 LaTeX' }).click();
  await toolbar.getByRole('button', { name: '空白公式' }).click();
  await page.getByRole('textbox', { name: '提示題 · LaTeX' }).fill(source);
  await page.getByRole('button', { name: '完成公式編輯' }).click();
}

test('從提示題的游標切段插入清單，兩側公式和相鄰區塊重開後仍在原順序', async ({ page }) => {
  await enterTestCourse(page, '游標清單課程');
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '筆記標題' }).fill('提示題的游標清單');
  const field = page.getByRole('region', { name: '提示題編輯' });
  const cue = field.getByRole('textbox', { name: '提示題', exact: true });
  const toolbar = page.getByRole('group', { name: '內容工具列' });
  await cue.fill('甲切點乙');
  await toolbar.getByRole('button', { name: '新增段落' }).click();
  await field.getByRole('textbox', { name: '提示題 · 段落 2' }).fill('原末段');

  await insertFormula(page, toolbar, cue, 1, 'x^2');
  const middle = field.getByRole('textbox', { name: '提示題 · 文字段 2' });
  await insertFormula(page, toolbar, middle, 2, String.raw`\frac{3}{5}`);
  const blocks = field.locator('[data-content-block-type]');
  const blockIds = await blocks.evaluateAll((entries) => entries.map((entry) => entry.getAttribute('data-content-block-id')));
  const formulas = field.locator('[data-content-formula-id]');
  const formulaIds = await formulas.evaluateAll((entries) => entries.map((entry) => entry.getAttribute('data-content-formula-id')));
  const suffix = field.getByRole('textbox', { name: '提示題 · 段落 3', exact: true });
  const item = field.getByRole('textbox', { name: '清單項目 1' });

  await selectRange(middle, 1);
  await toolbar.getByRole('button', { name: '插入清單' }).click();
  await expect(item).toBeFocused();
  await expect(middle).toHaveValue('切');
  await expect(suffix).toHaveValue('點');
  await item.fill('清單內容');

  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: '開啟 Cornell 筆記 提示題的游標清單' }).click();
  await expect(blocks).toHaveCount(4);
  await expect(blocks.nth(0)).toHaveAttribute('data-content-block-id', blockIds[0]!);
  await expect(blocks.nth(0).locator('[data-content-formula-id]')).toHaveAttribute('data-content-formula-id', formulaIds[0]!);
  await expect(blocks.nth(2).locator('[data-content-formula-id]')).toHaveAttribute('data-content-formula-id', formulaIds[1]!);
  await expect(blocks.nth(3)).toHaveAttribute('data-content-block-id', blockIds[1]!);
  await expect(cue).toHaveValue('甲');
  await expect(middle).toHaveValue('切');
  await expect(item).toHaveValue('清單內容');
  await expect(suffix).toHaveValue('點');
  await expect(field.getByRole('textbox', { name: '提示題 · 段落 3 · 文字段 2' })).toHaveValue('乙');
  await expect(field.getByRole('textbox', { name: '提示題 · 段落 4' })).toHaveValue('原末段');
});

test('切段碰巧留下相同字樣時，已失效的勘誤仍須重新選取或移除', async ({ page }) => {
  await enterTestCourse(page, '失效勘誤課程');
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '提示題' }).fill('哪裡有誤植？');
  await page.getByRole('button', { name: '確認提示題' }).click();
  const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
  const confirmRecall = page.getByRole('button', { name: '確認作答' });
  const editRecall = page.getByRole('button', { name: '闔書回想', exact: true });
  const reselect = page.getByRole('button', { name: '重新選取', exact: true });
  await recall.fill('錯字');
  await confirmRecall.click();
  await selectRange(recall, 0, 2);
  await page.getByRole('button', { name: '標記所選字詞' }).click();
  await page.getByRole('textbox', { name: '更正文字' }).fill('正字');

  await editRecall.click();
  await recall.fill('錯字後文');
  await confirmRecall.click();
  await expect(reselect).toBeVisible();

  await editRecall.click();
  await selectRange(recall, 2);
  await page.getByRole('button', { name: '插入清單' }).click();
  await expect(recall).toHaveValue('錯字');
  await confirmRecall.click();
  await expect(page.getByRole('button', { name: '確認核對' })).toBeDisabled();
  await expect(reselect).toBeVisible();
  await expect(page.getByRole('textbox', { name: '更正文字' })).toHaveValue('正字');
});

test('小結段首、段尾與空段落可插入表格，保留原段和相鄰表格', async ({ page }) => {
  await enterTestCourse(page, '小結表格課程');
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '筆記標題' }).fill('小結的相鄰表格');
  await page.getByRole('textbox', { name: '提示題' }).fill('如何比較量測資料？');
  await page.getByRole('button', { name: '確認提示題' }).click();
  await page.getByRole('textbox', { name: '回想作答', exact: true }).fill('用相同單位比較。');
  await page.getByRole('button', { name: '確認作答' }).click();
  await page.getByRole('button', { name: '確認核對' }).click();

  const toolbar = page.getByRole('group', { name: '內容工具列' });
  const insert = toolbar.getByRole('button', { name: '插入表格' });
  const completion = page.getByRole('region', { name: '完成筆記' });
  const cell = (ordinal: number) => completion.getByRole('table', { name: `全篇小結 · 表格 ${ordinal}` })
    .getByRole('textbox', { name: '第 1 列第 1 欄' });
  const original = completion.getByRole('textbox', { name: '全篇小結', exact: true });
  const text = '整理量測資料';
  await original.fill(text);
  const id = await original.getAttribute('data-content-text-id');
  await selectRange(original, 0);
  await insert.click();
  await expect(cell(1)).toBeFocused();
  await cell(1).fill('段首表格');
  await insert.click();
  await expect(toolbar.getByRole('alert')).toContainText('同一路徑不能重複插入表格');
  await expect(completion.getByRole('table')).toHaveCount(1);

  const summary = completion.getByRole('textbox', { name: '全篇小結 · 段落 2' });
  await selectRange(summary, text.length);
  await insert.click();
  await expect(toolbar.getByRole('alert')).toHaveCount(0);
  await expect(cell(3)).toBeFocused();
  await cell(3).fill('段尾表格');
  await toolbar.getByRole('button', { name: '新增段落' }).click();
  await insert.click();
  await expect(cell(4)).toBeFocused();
  await cell(4).fill('相鄰表格');

  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: '開啟 Cornell 筆記 小結的相鄰表格' }).click();
  await expect(summary).toHaveValue(text);
  await expect(summary).toHaveAttribute('data-content-text-id', id!);
  await expect(completion.getByRole('textbox', { name: /全篇小結/ })).toHaveCount(1);
  await expect(completion.getByRole('table')).toHaveCount(3);
  await expect(cell(1)).toHaveValue('段首表格');
  await expect(cell(3)).toHaveValue('段尾表格');
  await expect(cell(4)).toHaveValue('相鄰表格');
});

test('回想作答切段後保留可定位的勘誤，重選跨點勘誤後可用於出題及匯出', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  const courseName = '切段勘誤課程';
  const courseId = await createCourse(page, courseName);
  const keys = await importContentKeys(Buffer.from(await fixtureKey(page), 'base64'));
  const notes = createNoteRepository(keys, (path, init) => fetch(new URL(path, page.url()), {
    ...init, headers: { ...init?.headers, ...ownerHeaders },
  }));
  const noteId = randomUUID();
  const title = '表格兩側的勘誤';
  const textId = 'answer-text';
  const source = '🧮錯左\n跨界🧪錯右，原序';
  const latex = String.raw`\sqrt{9}=4`;
  const correctedLatex = String.raw`\sqrt{9}=3`;
  const formula = { id: 'answer-formula', type: 'formula', latex, display: 'inline' } as const;
  const corrections = [
    { id: randomUUID(), selection: { id: textId, type: 'text', source, start: 2, end: 4 }, text: '正左' },
    { id: randomUUID(), selection: { id: textId, type: 'text', source, start: 9, end: 11 }, text: '正右' },
    { id: randomUUID(), selection: { id: textId, type: 'text', source, start: 5, end: 7 }, text: '分界' },
    { id: randomUUID(), selection: { id: formula.id, type: 'formula', source: latex }, text: correctedLatex },
  ] as const;
  await notes.save(noteId, {
    schemaVersion: 5, title, name: '', step: 'summary', confirmation: null,
    rows: [{
      id: randomUUID(), cue: [{ id: 'cue', type: 'paragraph', text: '核對量測與算式後的答案是什麼？' }], corrections,
      recall: [{ id: 'answer', type: 'paragraph', inlines: [
        { id: textId, type: 'text', text: '🧮錯左\r\n跨界🧪錯右，原序' }, formula, { id: 'tail', type: 'text', text: '' },
      ] }],
    }],
    summary: [{ id: 'summary', type: 'paragraph', text: '逐項核對作答。' }],
  }, { courseId, courseVersion: 1 }, 0);

  await courseButton(page, courseName).click();
  const open = page.getByRole('button', { name: `開啟 Cornell 筆記 ${title}` });
  const back = page.getByRole('button', { name: /返回筆記列表/ });
  const finish = page.getByRole('button', { name: '確認完成', exact: true });
  const completed = page.getByText('已完成', { exact: true });
  const confirmReview = page.getByRole('button', { name: '確認核對' });
  await open.click();
  await finish.click();
  await expect(completed).toBeVisible();
  await page.getByRole('button', { name: '闔書回想', exact: true }).click();

  const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
  const right = page.getByRole('textbox', { name: '回想作答 · 段落 3', exact: true });
  await selectRange(recall, 6);
  await page.getByRole('button', { name: '插入表格' }).click();
  const cell = page.getByRole('textbox', { name: '第 1 列第 1 欄' });
  await expect(cell).toBeFocused();
  await cell.fill('對照資料');
  const rightId = await right.getAttribute('data-content-text-id');
  expect(rightId).toBeTruthy();
  expect(rightId).not.toBe(textId);
  await page.getByRole('button', { name: '確認作答' }).click();
  await expect(confirmReview).toBeDisabled();
  await back.click();
  await expect(open).toBeVisible();

  const { document } = await notes.load(noteId);
  expect(document.confirmation).toBeNull();
  expect(document.rows[0].recall).toMatchObject([
    { id: 'answer', type: 'paragraph', inlines: [{ id: textId, type: 'text', text: '🧮錯左\r\n跨' }] },
    { type: 'table', rows: [[{ text: '對照資料' }, { text: '' }], [{ text: '' }, { text: '' }]] },
    { type: 'paragraph', inlines: [
      { id: rightId, type: 'text', text: '界🧪錯右，原序' }, formula, { id: 'tail', type: 'text', text: '' },
    ] },
  ]);
  expect(document.rows[0].corrections).toEqual([
    { ...corrections[0], selection: { id: textId, type: 'text', source: '🧮錯左\n跨', start: 2, end: 4 } },
    { ...corrections[1], selection: { id: rightId, type: 'text', source: '界🧪錯右，原序', start: 3, end: 5 } },
    corrections[2], corrections[3],
  ]);

  for (const query of ['錯左', '錯右', '對照資料', latex]) {
    await page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' }).fill(query);
    await page.getByRole('button', { name: '搜尋', exact: true }).click();
    await expect(page.getByRole('status')).toHaveText('找到 1 份 Cornell 筆記。');
  }
  await open.click();
  await expect(confirmReview).toBeDisabled();
  const reselect = page.getByRole('button', { name: '重新選取', exact: true });
  await expect(reselect).toHaveCount(1);
  await reselect.click();
  await expect(page.getByText(/正在重新選取「跨界」/)).toBeVisible();
  await selectRange(right, 0, 1);
  await page.getByRole('button', { name: '標記所選字詞' }).click();
  await confirmReview.click();
  await finish.click();
  await expect(completed).toBeVisible();

  await page.getByRole('button', { name: '手動模式' }).click();
  await page.getByRole('button', { name: '產生純文字提示詞' }).click();
  const prompt = await page.getByRole('textbox', { name: '純文字提示詞' }).inputValue();
  expect(JSON.parse(prompt.split('\n出題依據：\n')[1]).rows[0].recall).toEqual([
    { type: 'paragraph', text: '🧮正左\n跨' },
    { type: 'table', rows: [['對照資料', ''], ['', '']] },
    { type: 'paragraph', inlines: [
      { type: 'text', text: '分界🧪正右，原序' }, { type: 'formula', latex: correctedLatex, display: 'inline' },
    ] },
  ]);
  const requestId = requestIdFromPrompt(prompt);
  const alias = rowAliasFromPrompt(prompt);
  await evaluateReply(page, cardReply(requestId, [{ id: alias, quote: latex }]));
  await expect(page.getByText(/AI 回覆的格式或來源引用不符合要求/)).toBeVisible();
  await evaluateReply(page, cardReply(requestId, [{ id: alias, quote: correctedLatex }], '九的平方根是多少？', '3'));
  await expect(page.getByRole('article', { name: /候選卡片/ })).toBeVisible();

  await back.click();
  const { markdown } = await exportMarkdown(page);
  expect(markdown).toContain([
    '**原作答**', '', '🧮錯左<br>跨', '', '| 對照資料 |  |', '| --- | --- |', '|  |  |', '', `界🧪錯右，原序\` ${latex} \``,
  ].join('\n'));
  expect(markdown).toContain('選取原文：\n\n界\n\n更正：\n\n分界');
  expect(markdown).toContain(`更正：\n\n\`\`\`latex\n${correctedLatex}\n\`\`\``);
});
