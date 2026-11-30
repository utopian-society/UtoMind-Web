import { expect, test, type Locator } from '@playwright/test';
import { fixtureD1 } from '../harness/d1';
import {
  acceptCards, cardReply, decryptFixtureCard, evaluateReply, requestIdFromPrompt, rowAliasFromPrompt, startNote, watchAcceptance,
} from './cards/support';

async function selectRange(input: Locator, start: number, end = start) {
  await input.focus();
  await input.evaluate((element: HTMLTextAreaElement, range) => element.setSelectionRange(range.start, range.end), { start, end });
}

test('在清單項目的游標插入表格，前後文與新表格重開仍在同一項目', async ({ page }) => {
  await startNote(page, '項目內表格課程');
  await page.getByRole('textbox', { name: '筆記標題' }).fill('清單中的表格');
  const toolbar = page.getByRole('group', { name: '內容工具列' });
  const insertList = toolbar.getByRole('button', { name: '插入清單' });
  const insertTable = toolbar.getByRole('button', { name: '插入表格' });
  const cue = page.getByRole('textbox', { name: '提示題', exact: true });
  await cue.fill('如何比較兩組數據？');
  await insertList.click();

  const list = page.getByRole('list', { name: '提示題 · 清單 2' });
  await list.getByRole('textbox', { name: '清單項目 1', exact: true }).fill('原有第一項');
  await page.getByRole('button', { name: '新增清單項目' }).click();
  const item = list.getByRole('listitem').nth(1);
  const itemText = item.getByRole('textbox', { name: '清單項目 2', exact: true });
  const itemId = await itemText.getAttribute('data-content-text-id');
  await itemText.fill('比較前文比較後文');
  await selectRange(itemText, '比較前文'.length);
  await insertTable.click();

  const table = item.getByRole('table');
  const cell = table.getByRole('textbox', { name: '第 1 列第 1 欄', exact: true });
  const suffix = item.getByRole('textbox', { name: '清單項目 2 · 段落 3', exact: true });
  await expect(cell).toBeFocused();
  await expect(itemText).toHaveValue('比較前文');
  await expect(suffix).toHaveValue('比較後文');
  await cell.fill('原項目的數據');
  await selectRange(cell, 3);

  // The focused cell shares a path with both kinds, so neither can be inserted here.
  for (const [button, label] of [[insertList, '清單'], [insertTable, '表格']] as const) {
    await button.click();
    await expect(toolbar.getByRole('alert')).toHaveText(`同一路徑不能重複插入${label}。`);
    await expect(cell).toBeFocused();
    await expect(cell).toHaveJSProperty('selectionStart', 3);
    await expect(page.getByRole('table')).toHaveCount(1);
    await expect(list.getByRole('listitem')).toHaveCount(2);
  }

  await toolbar.getByRole('button', { name: '插入 LaTeX' }).click();
  await toolbar.getByRole('button', { name: '空白公式' }).click();
  await page.getByRole('textbox', { name: '提示題 · LaTeX', exact: true }).fill('x^2');
  await page.getByRole('button', { name: '完成公式編輯' }).click();

  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: '開啟 Cornell 筆記 清單中的表格' }).click();
  await expect(list.getByRole('textbox', { name: '清單項目 1', exact: true })).toHaveValue('原有第一項');
  await expect(item).toHaveAttribute('data-content-entry-id', itemId!);
  await expect(itemText).toHaveValue('比較前文');
  await expect(cell).toHaveValue('原項目');
  await expect(table.getByRole('textbox', { name: '第 1 列第 1 欄 · 文字段 2', exact: true })).toHaveValue('的數據');
  await expect(table.locator('math:not([display="block"])')).toHaveCount(1);
  await expect(suffix).toHaveValue('比較後文');
});

test('儲存格內的相鄰清單保留公式與勘誤，搜尋和出題可讀到巢狀內容', async ({ page }) => {
  await startNote(page, '儲存格內清單課程');
  const title = '表格中的清單';
  await page.getByRole('textbox', { name: '筆記標題' }).fill(title);
  await page.getByRole('textbox', { name: '提示題', exact: true }).fill('如何核對矩陣？');
  await page.getByRole('button', { name: '確認提示題' }).click();
  const toolbar = page.getByRole('group', { name: '內容工具列' });
  await page.getByRole('textbox', { name: '回想作答', exact: true }).focus();
  await toolbar.getByRole('button', { name: '插入表格' }).click();

  const table = page.getByRole('table', { name: '回想作答 · 表格 1', exact: true });
  const cell = table.getByRole('cell').nth(3);
  const cellText = cell.getByRole('textbox', { name: /第 2 列第 2 欄/ });
  const original = '錯誤資料甲乙';
  const cellId = await cellText.getAttribute('data-content-text-id');
  await cellText.fill(original);
  const confirmRecall = page.getByRole('button', { name: '確認作答' });
  const markText = page.getByRole('button', { name: '標記所選字詞' });
  await confirmRecall.click();
  await selectRange(cellText, 0, 4);
  await markText.click();
  const correction = page.getByRole('group', { name: '更正', exact: true });
  const correctionId = await correction.getAttribute('data-correction-id');
  await correction.getByRole('textbox').fill('核對資料');

  await page.getByRole('button', { name: '闔書回想', exact: true }).click();
  const insertList = toolbar.getByRole('button', { name: '插入清單' });
  const lists = cell.getByRole('list');
  await selectRange(cellText, 0);
  await insertList.click();
  const first = lists.nth(0).getByRole('textbox', { name: '清單項目 1', exact: true });
  await expect(first).toBeFocused();
  await first.fill('矩陣係數乙丙');
  await expect(cell).toHaveAttribute('data-content-entry-id', cellId!);
  expect(await cellText.getAttribute('data-content-text-id')).not.toBe(cellId);

  await selectRange(cellText, 0);
  await insertList.click();
  await lists.nth(1).getByRole('textbox').fill('第二份清單');
  await selectRange(cellText, original.length);
  await insertList.click();
  await lists.nth(2).getByRole('textbox').fill('末尾清單');
  await expect(lists).toHaveCount(3);
  await expect(cellText).toHaveCount(1);
  await expect(cellText).toHaveValue(original);

  const originalLatex = String.raw`\det(A)=0`;
  const correctedLatex = String.raw`\det(A)=1`;
  await selectRange(first, '矩陣係數乙丙'.length);
  await toolbar.getByRole('button', { name: '插入 LaTeX' }).click();
  await toolbar.getByRole('button', { name: '空白公式' }).click();
  const latex = page.getByRole('textbox', { name: '回想作答 · LaTeX', exact: true });
  await expect(latex).toBeFocused();
  await latex.fill(originalLatex);
  await page.getByRole('combobox', { name: '公式顯示方式' }).selectOption('display');
  await page.getByRole('button', { name: '完成公式編輯' }).click();
  const math = lists.nth(0).locator('[data-content-formula-id]');
  const formulaId = await math.getAttribute('data-content-formula-id');

  await confirmRecall.click();
  await expect(correction).toHaveAttribute('data-correction-id', correctionId!);
  await expect(page.getByRole('button', { name: '重新選取' })).toHaveCount(0);
  await lists.nth(0).getByRole('button', { name: '標記整個公式' }).click();
  await page.getByRole('textbox', { name: '更正公式（LaTeX）' }).fill(correctedLatex);
  await page.getByRole('button', { name: '確認核對' }).click();
  await page.getByRole('textbox', { name: '全篇小結', exact: true }).fill('以行列式核對。');
  await page.getByRole('button', { name: '確認完成' }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
  const back = page.getByRole('button', { name: /返回筆記列表/ });
  await back.click();

  const open = page.getByRole('button', { name: `開啟 Cornell 筆記 ${title}` });
  const searchBox = page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' });
  for (const query of ['矩陣係數', '核對資料', originalLatex, correctedLatex, '甲乙丙']) {
    await searchBox.fill(query);
    const indexed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/notes/search');
    await page.getByRole('button', { name: '搜尋', exact: true }).click();
    const { notes } = await (await indexed).json();
    expect(notes).toHaveLength(1);
    const count = query === '甲乙丙' ? 0 : 1;
    await expect(page.getByRole('status')).toHaveText(`找到 ${count} 份 Cornell 筆記。`);
    await expect(open).toHaveCount(count);
  }
  await searchBox.fill('矩陣係數');
  await page.getByRole('button', { name: '搜尋', exact: true }).click();
  await open.click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
  await expect(math).toHaveAttribute('data-content-formula-id', formulaId!);
  await expect(math.locator('math[display="block"]')).toHaveCount(1);

  await page.getByRole('button', { name: '手動模式' }).click();
  await page.getByRole('button', { name: '產生純文字提示詞' }).click();
  const prompt = await page.getByRole('textbox', { name: '純文字提示詞' }).inputValue();
  const evidence = JSON.parse(prompt.split('\n出題依據：\n')[1]);
  expect(evidence.rows[0].recall[0].rows[1][1]).toEqual({ blocks: [
    { type: 'list', items: [{ inlines: [
      { type: 'text', text: '矩陣係數乙丙' }, { type: 'formula', latex: correctedLatex, display: 'display' },
    ] }] },
    { type: 'list', items: ['第二份清單'] },
    { type: 'paragraph', text: '核對資料甲乙' },
    { type: 'list', items: ['末尾清單'] },
  ] });
  const requestId = requestIdFromPrompt(prompt);
  const id = rowAliasFromPrompt(prompt);
  for (const quote of ['錯誤資料', originalLatex, '甲乙末尾']) {
    await evaluateReply(page, cardReply(requestId, [{ id, quote }]));
    await expect(page.getByText(/AI 回覆的格式或來源引用不符合要求/)).toBeVisible();
  }
  const formula = { type: 'formula', latex: correctedLatex, display: 'display' };
  const rowDraft = {
    front: [{ type: 'paragraph', inlines: [
      { type: 'text', text: '核對後的行列式是多少？' },
      { type: 'formula', latex: String.raw`\det(A)`, display: 'inline' },
    ] }],
    back: [{ type: 'table', rows: [['核對方式', { blocks: [
      { type: 'list', items: [{ inlines: [{ type: 'text', text: '核對結果' }, formula] }] },
    ] }]] }],
    sources: [{ id, quote: correctedLatex }],
  };
  await evaluateReply(page, JSON.stringify({ requestId, cards: [rowDraft] }));
  const candidate = page.getByRole('article', { name: '候選卡片 1' });
  await expect(candidate.getByRole('table').getByRole('list')).toContainText('核對結果');
  await expect(candidate.locator('math:not([display="block"])')).toHaveCount(1);
  await expect(candidate.getByRole('list').locator('math[display="block"]')).toHaveCount(1);
  expect(prompt).toContain('"display":"inline"');
  expect(prompt).toContain('清單項目可含表格，表格儲存格可含清單');

  const savedCards: string[] = [];
  try {
    const accepting = watchAcceptance(page, 201);
    await candidate.getByRole('button', { name: '認收', exact: true }).click();
    const accepted = await accepting;
    const { id: rowCardId } = await accepted.json();
    savedCards.push(rowCardId);
    const saved = await decryptFixtureCard(page, rowCardId, accepted.request().postDataJSON().envelope);
    expect(saved).toMatchObject({ schemaVersion: 2, front: rowDraft.front });
    expect(saved.back[0].rows[0][1].blocks[0].items[0].inlines[1]).toMatchObject({ ...formula, id: expect.any(String) });

    const [summaryCardId] = await acceptCards(page, requestId, [
      { front: '如何核對矩陣？', sources: [{ id: 'summary', quote: '以行列式核對。' }] },
    ]);
    savedCards.push(summaryCardId);
    await page.getByRole('button', { name: '闔書回想', exact: true }).click();
    await math.getByRole('button', { name: '編輯公式' }).click();
    await page.getByRole('combobox', { name: '公式顯示方式' }).selectOption('inline');
    await confirmRecall.click();
    await expect(page.getByRole('textbox', { name: '更正公式（LaTeX）' })).toHaveValue(correctedLatex);
    await page.getByRole('button', { name: '確認核對' }).click();
    await expect(page.getByText('出題內容已變更，請重新核對並確認完成。')).toBeVisible();
    await back.click();

    await page.getByRole('button', { name: '課程卡片', exact: true }).click();
    const card = (cardId: string) => page.getByRole('article', { name: `卡片 ${cardId.slice(0, 8)}` });
    await expect(card(rowCardId).getByText('卡片更新提醒', { exact: true })).toBeVisible();
    await expect(card(summaryCardId)).toContainText('如何核對矩陣？');
    await expect(card(summaryCardId).getByText('卡片更新提醒', { exact: true })).toHaveCount(0);
  } finally {
    for (const savedId of savedCards) fixtureD1(`DELETE FROM cards WHERE id = '${savedId}'`);
  }
});
