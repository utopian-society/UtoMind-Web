import { expect, test, type Locator, type Page } from '@playwright/test';
import { importContentKeys } from '../../web/src/lib/content-crypto';
import { getNoteSearchFields, getQuestionSource } from '../../web/src/lib/cornell-review';
import { createNoteRepository } from '../../web/src/lib/notes';
import fixture from '../harness/fixture.json' with { type: 'json' };
import { enterTestCourse } from './course-support';

async function openBlankNote(page: Page) {
  await enterTestCourse(page);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
}

async function selectPhrase(field: Locator, phrase: string) {
  await field.focus();
  await field.evaluate((input: HTMLTextAreaElement, text) => {
    const index = input.value.indexOf(text);
    if (index < 0) throw new Error(`Missing selection: ${text}`);
    input.setSelectionRange(index, index + text.length);
  }, phrase);
}

async function loadSavedNote(page: Page, id: string) {
  const base64 = await page.evaluate((slot) => sessionStorage.getItem(slot), fixture.keySlot);
  const keys = await importContentKeys(Buffer.from(base64!, 'base64'));
  const notes = createNoteRepository(keys, (path, init) => fetch(new URL(path, page.url()), {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${fixture.token}` },
  }));
  return notes.load(id);
}

async function confirmAndSave(page: Page): Promise<string> {
  const completion = page.getByRole('region', { name: '完成筆記' });
  const confirmation = page.waitForResponse((response) =>
    response.url().includes('/api/notes/') && response.request().method() === 'PUT' && response.ok());
  await completion.getByRole('button', { name: '確認完成' }).click();
  const { id } = await (await confirmation).json();
  await expect(completion.getByText('已完成', { exact: true })).toBeVisible();
  return id;
}

test('核對無錯漏也須確認完成；已存的出題內容改動後須重新確認', async ({ page }) => {
  await openBlankNote(page);

  const completion = page.getByRole('region', { name: '完成筆記' });
  const confirm = completion.getByRole('button', { name: '確認完成' });
  const back = page.getByRole('button', { name: /返回筆記列表/ });
  const saved = page.getByRole('status');
  await expect(page.getByText('闔書回想', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '確認提示題' })).toBeDisabled();
  await page.getByRole('textbox', { name: '提示題' }).fill('3 × 4 等於多少？');
  await page.getByRole('button', { name: '新增筆記列' }).click();
  await page.getByRole('button', { name: '確認提示題' }).click();
  const confirmRecall = page.getByRole('button', { name: '確認作答' });
  await expect(page.getByText('筆記列 1 缺少回想作答。')).toBeVisible();
  await expect(confirmRecall).toBeDisabled();
  await page.getByRole('textbox', { name: '回想作答' }).fill('3 × 4 = 12');
  await confirmRecall.click();
  await page.getByRole('button', { name: '確認核對' }).click();
  await expect(confirm).toBeDisabled();
  await page.getByRole('textbox', { name: '全篇小結' }).fill('乘法表示等量相加。');
  await expect(confirm).toBeEnabled();
  await expect(completion.getByText('未完成', { exact: true })).toBeVisible();

  const id = await confirmAndSave(page);
  await back.click();
  const open = page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` });
  await open.click();
  await expect(completion.getByText('已完成', { exact: true })).toBeVisible();

  await page.getByRole('textbox', { name: '全篇小結' }).fill('三組四個合計十二個。');
  await expect(completion.getByText('出題內容已變更，請重新核對並確認完成。')).toBeVisible();
  await expect(saved).toHaveText('已儲存');
  await back.click();
  await open.click();
  await expect(completion.getByText('未完成', { exact: true })).toBeVisible();
  await expect(confirm).toBeEnabled();
  expect(await getQuestionSource(await loadSavedNote(page, id))).toBeNull();
});

test('勘誤只替換單一段落、清單項目或儲存格中選取的字詞，搜尋仍可讀取原作答', async ({ page }) => {
  await openBlankNote(page);
  const cue = '乘法結果、顏色與人數分別是什麼？';
  const original = '🧮 3 × 4 = 15';
  const summary = '核對每一項結果。';
  const paragraph = page.getByRole('textbox', { name: '回想作答' });
  const mark = page.getByRole('button', { name: '標記所選字詞' });
  const corrections = page.getByRole('textbox', { name: '更正文字' });
  await page.getByRole('textbox', { name: '提示題' }).fill(cue);
  await page.getByRole('button', { name: '確認提示題' }).click();
  await paragraph.fill(original);

  const toolbar = page.getByRole('group', { name: '內容工具列' });
  await paragraph.press('End');
  await toolbar.getByRole('button', { name: '插入清單' }).click();
  const list = page.getByRole('list', { name: '回想作答 · 清單 2' });
  const listItem = list.getByRole('textbox', { name: '清單項目 1' });
  await listItem.fill('第一項：紫色');
  await page.getByRole('button', { name: '新增清單項目' }).click();
  await list.getByRole('textbox', { name: '清單項目 2' }).fill('第二項：紫色');

  await toolbar.getByRole('button', { name: '新增段落' }).click();
  await toolbar.getByRole('button', { name: '插入表格' }).click();
  const table = page.getByRole('table', { name: '回想作答 · 表格 3' });
  const targetCell = table.getByRole('textbox', { name: '第 1 列第 1 欄' });
  await targetCell.fill('甲組：7 人');
  await table.getByRole('textbox', { name: '第 1 列第 2 欄' }).fill('乙組：7 人');
  await page.getByRole('button', { name: '確認作答' }).click();
  const confirmReview = page.getByRole('button', { name: '確認核對' });
  await selectPhrase(paragraph, '15');
  await mark.click();
  await expect(confirmReview).toBeDisabled();
  await corrections.nth(0).fill('12');
  await selectPhrase(paragraph, '= 15');
  await mark.click();
  await expect(page.getByText(/選取.*重疊/)).toBeVisible();
  await expect(corrections).toHaveCount(1);

  await selectPhrase(listItem, '紫');
  await mark.click();
  await corrections.nth(1).fill('黃');
  await selectPhrase(targetCell, '7');
  await mark.click();
  await corrections.nth(2).fill('9');
  await confirmReview.click();
  await page.getByRole('textbox', { name: '全篇小結' }).fill(summary);

  const id = await confirmAndSave(page);
  const saved = await loadSavedNote(page, id);
  expect(await getQuestionSource(saved)).toEqual({
    completionVersion: expect.any(String),
    noteId: id,
    version: saved.version,
    rows: [{
      id: await page.getByRole('group', { name: '筆記列 1' }).getAttribute('data-note-row-id'),
      cue: [{ type: 'paragraph', text: cue }],
      recall: [
        { type: 'paragraph', text: '🧮 3 × 4 = 12' },
        { type: 'list', items: ['第一項：黃色', '第二項：紫色'] },
        { type: 'table', rows: [['甲組：9 人', '乙組：7 人'], ['', '']] },
      ],
      supplements: [],
    }],
    summary: [{ type: 'paragraph', text: summary }],
  });
  expect(getNoteSearchFields(saved.document)).toEqual([
    cue, original, '第一項：紫色', '第二項：紫色', '甲組：7 人', '乙組：7 人', '12', '黃', '9', summary,
  ]);

  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` }).click();
  await page.getByRole('button', { name: '核對', exact: true }).click();
  await expect(paragraph).toHaveValue(original);
  await expect(listItem).toHaveValue('第一項：紫色');
  await expect(targetCell).toHaveValue('甲組：7 人');
  await expect(corrections.nth(0)).toHaveValue('12');
});

test('整個 LaTeX 公式可標記，補漏不須選取而且會隨筆記列出題', async ({ page }) => {
  await openBlankNote(page);
  await page.getByRole('textbox', { name: '提示題' }).fill('三組四個如何寫成乘法？');
  await page.getByRole('button', { name: '確認提示題' }).click();
  const original = String.raw`3 \times 4 = 15`;
  const replacement = String.raw`3 \times 4 = 12`;
  const supplement = '也可寫成 4 + 4 + 4。';
  await page.getByRole('textbox', { name: '回想作答', exact: true }).focus();
  const toolbar = page.getByRole('group', { name: '內容工具列' });
  await toolbar.getByRole('button', { name: '插入 LaTeX' }).click();
  await toolbar.getByRole('button', { name: '空白公式' }).click();
  const formula = page.getByRole('textbox', { name: '回想作答 · LaTeX', exact: true });
  await formula.fill(original);
  await page.getByRole('button', { name: '確認作答' }).click();
  const markFormula = page.getByRole('button', { name: '標記整個公式' });
  await expect(markFormula).toBeVisible();
  await markFormula.click();
  await expect(page.getByRole('group', { name: '更正公式' })).toContainText(original);
  await page.getByRole('textbox', { name: '更正公式（LaTeX）' }).fill(replacement);
  await page.getByRole('button', { name: '新增補漏' }).click();
  await page.getByRole('textbox', { name: '補漏內容' }).fill(supplement);
  await page.getByRole('button', { name: '確認核對' }).click();
  await page.getByRole('textbox', { name: '全篇小結' }).fill('乘法是等量相加。');

  const id = await confirmAndSave(page);
  const saved = await loadSavedNote(page, id);
  expect((await getQuestionSource(saved))?.rows[0]).toMatchObject({
    recall: [{ type: 'paragraph', inlines: [{ type: 'formula', latex: replacement, display: 'inline' }] }],
    supplements: [supplement],
  });
  expect(getNoteSearchFields(saved.document)).toEqual(expect.arrayContaining([original, replacement, supplement]));
  await page.getByRole('button', { name: '闔書回想', exact: true }).click();
  await page.getByRole('button', { name: '編輯公式', exact: true }).click();
  await expect(formula).toHaveValue(original);
});

test('勘誤失去原文時封鎖完成，重開後仍須重新選取或移除', async ({ page }) => {
  await openBlankNote(page);
  await page.getByRole('textbox', { name: '提示題' }).fill('乘法結果是多少？');
  await page.getByRole('button', { name: '確認提示題' }).click();
  const paragraph = page.getByRole('textbox', { name: '回想作答', exact: true });
  const mark = page.getByRole('button', { name: '標記所選字詞' });
  const changes = page.getByRole('group', { name: '更正', exact: true });
  const confirm = page.getByRole('button', { name: '確認核對' });
  await paragraph.fill('答案：15。（題號 15）');
  await paragraph.focus();
  await page.getByRole('group', { name: '內容工具列' }).getByRole('button', { name: '新增段落' }).click();
  const second = page.getByRole('textbox', { name: '回想作答 · 段落 2' });
  await second.fill('舊筆記常有錯字。');
  const confirmRecall = page.getByRole('button', { name: '確認作答' });
  await confirmRecall.click();
  await selectPhrase(paragraph, '15');
  await mark.click();
  await changes.nth(0).getByRole('textbox', { name: '更正文字' }).fill('12');
  await selectPhrase(second, '錯字');
  await mark.click();
  await changes.nth(1).getByRole('textbox', { name: '更正文字' }).fill('誤植');
  await confirm.click();
  await page.getByRole('textbox', { name: '全篇小結' }).fill('依乘法定義核對答案。');
  const id = await confirmAndSave(page);

  await page.getByRole('button', { name: '闔書回想', exact: true }).click();
  await paragraph.fill('答案改寫：18。（題號 15）');
  await page.getByRole('button', { name: '移除區塊 2' }).click();
  await confirmRecall.click();
  await expect(confirm).toBeDisabled();
  const back = page.getByRole('button', { name: /返回筆記列表/ });
  const open = page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` });
  await back.click();
  await open.click();
  await expect(confirm).toBeDisabled();
  await expect(page.getByText('找不到勘誤對應的原文。請重新選取或移除。')).toHaveCount(2);
  const incomplete = await loadSavedNote(page, id);
  expect(await getQuestionSource(incomplete)).toBeNull();
  expect(getNoteSearchFields(incomplete.document)).not.toContain('舊筆記常有錯字。');

  await changes.nth(0).getByRole('button', { name: '重新選取', exact: true }).click();
  await expect(page.getByText(/正在重新選取/)).toBeVisible();
  await selectPhrase(paragraph, '18');
  await mark.click();
  await expect(changes.nth(0).getByText('18', { exact: true })).toBeVisible();
  await expect(changes.nth(0).getByRole('textbox', { name: '更正文字' })).toHaveValue('12');
  await expect(confirm).toBeDisabled();
  await changes.nth(1).getByRole('button', { name: '移除勘誤' }).click();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await confirmAndSave(page);
  expect((await getQuestionSource(await loadSavedNote(page, id)))?.rows[0].recall)
    .toEqual([{ type: 'paragraph', text: '答案改寫：12。（題號 15）' }]);
});
