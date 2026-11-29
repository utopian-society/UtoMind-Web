import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { fixtureD1 } from '../harness/d1';
import { acceptCards, deleteOpenNote, secondDevice, startCardGeneration } from './cards/support';
import { courseButton, enterTestCourse, exportMarkdown } from './course-support';

async function createSavedNote(page: Page, title: string) {
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '筆記標題' }).fill(title);
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await expect(page.getByRole('button', { name: `開啟 Cornell 筆記 ${title}` })).toBeVisible();
}

test('已畢業課程可先匯出、取消，或明確確認永久刪除', async ({ page }) => {
  const name = '可刪除的畢業課程';
  const note = '畢業後仍可匯出的筆記';
  await enterTestCourse(page, name);
  await createSavedNote(page, note);
  await page.getByRole('button', { name: '標為已畢業' }).click();
  await expect(page.getByRole('button', { name: '恢復學習' })).toBeVisible();
  const originalExport = await exportMarkdown(page);

  const opener = page.getByRole('button', { name: '刪除課程', exact: true });
  const dialog = page.getByRole('dialog', { name: '永久刪除課程' });
  const confirm = dialog.getByRole('button', { name: '確認永久刪除' });
  const exportButton = dialog.getByRole('button', { name: '匯出 Markdown' });
  await opener.click();
  await expect(dialog).toContainText(name);
  await expect(dialog).toContainText('1 份 Cornell 筆記');
  await expect(dialog).toContainText('0 張卡片');
  await expect(dialog).toContainText('無法復原');

  await page.route('**/api/courses/*/snapshot', (route) => route.fulfill({ status: 503 }), { times: 1 });
  await exportButton.click();
  await expect(dialog.getByRole('alert')).toContainText('無法匯出完整的課程 Markdown');
  await expect(confirm).toBeEnabled();
  const download = page.waitForEvent('download');
  await exportButton.click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(originalExport.filename);
  expect(await readFile(await file.path(), 'utf8')).toBe(originalExport.markdown);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: '恢復學習' })).toBeVisible();
  await expect(page.getByRole('button', { name: `開啟 Cornell 筆記 ${note}` })).toBeVisible();

  await opener.click();
  await confirm.click();
  await expect(page.getByRole('heading', { name: '課程總覽' })).toBeVisible();
  await expect(courseButton(page, name)).toHaveCount(0);
});

test('學習中課程重新確認併發新增的筆記，也會刪除來源已刪的卡片', async ({ page, browser }) => {
  const name = '併發變更中的課程';
  const { requestId } = await startCardGeneration(page, name);
  const [cardId] = await acceptCards(page, requestId, [{ front: '來源已刪仍保留的卡面', sources: ['summary'] }]);
  const other = await secondDevice(browser, page);
  try {
    await deleteOpenNote(page);
    await page.getByRole('button', { name: '刪除課程', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '永久刪除課程' });
    const confirm = dialog.getByRole('button', { name: '確認永久刪除' });
    await expect(dialog).toContainText('0 份 Cornell 筆記和 1 張卡片');

    const device = await other.newPage();
    await enterTestCourse(device, name);
    await createSavedNote(device, '另一台裝置剛儲存的筆記');

    await confirm.click();
    await expect(dialog.getByRole('alert')).toContainText('刪除範圍已變更，請重新確認');
    await expect(dialog).toContainText('1 份 Cornell 筆記和 1 張卡片');
    await confirm.click();
    await expect(page.getByRole('heading', { name: '課程總覽' })).toBeVisible();
    await expect(courseButton(page, name)).toHaveCount(0);
    await page.getByRole('button', { name: '卡庫', exact: true }).click();
    await expect(page.getByText('卡庫還沒有已認收的卡片。')).toBeVisible();
    await page.getByRole('button', { name: /返回課程總覽/ }).click();
    await page.getByRole('button', { name: '今日複習', exact: true }).click();
    await expect(page.getByRole('status')).toHaveText('目前沒有到期的卡片。');
  } finally {
    await other.close();
    fixtureD1(`DELETE FROM cards WHERE id = '${cardId}'`);
  }
});
