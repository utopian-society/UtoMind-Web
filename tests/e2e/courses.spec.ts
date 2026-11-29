import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { decryptJson, importContentKeys } from '../../web/src/lib/content-crypto';
import { fixtureKey, secondDevice } from './cards/support';
import { enterTestCourse } from './course-support';

test('先選課程再建立筆記，可建立空課程並以密文儲存課名與更名', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  await expect(page.getByRole('heading', { name: '課程總覽' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '學習中' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '已畢業' })).toBeVisible();
  await expect(page.getByRole('button', { name: '建立 Cornell 筆記' })).toHaveCount(0);

  const name = `古典力學 ${randomUUID()}`;
  const creation = page.waitForResponse((response) => response.url().includes('/api/courses/') && response.status() === 201);
  await page.getByRole('textbox', { name: '課名', exact: true }).fill(name);
  await page.getByRole('button', { name: '建立課程' }).click();
  const created = await creation;
  const { id, envelope } = await created.json();
  expect(created.request().postData()).not.toContain(name);
  const { dataKey } = await importContentKeys(Buffer.from(await fixtureKey(page), 'base64'));
  expect(await decryptJson(dataKey, `course:${id}`, envelope)).toBe(name);

  await page.getByRole('button', { name: `開啟課程 ${name}` }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(page.getByText('還沒有筆記。', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '建立 Cornell 筆記' })).toBeVisible();

  const renamed = '力學導論';
  await page.getByRole('button', { name: '更改課名' }).click();
  await page.getByRole('textbox', { name: '課名', exact: true }).fill(renamed);
  await page.getByRole('button', { name: '儲存課名' }).click();
  await expect(page.getByRole('heading', { name: renamed, exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /知識學習/ }).click();
  await expect(page.getByRole('button', { name: `開啟課程 ${renamed}` })).toBeVisible();
  await expect(page.getByRole('button', { name: `開啟課程 ${name}` })).toHaveCount(0);
});

test('課程內預設搜尋本課，切換全部課程後才顯示他課命中及課名', async ({ page, browser }) => {
  async function saveNote(tab: Page, course: string, note: string) {
    await enterTestCourse(tab, course);
    await tab.getByRole('button', { name: '建立 Cornell 筆記' }).click();
    await tab.getByRole('textbox', { name: '筆記標題' }).fill(note);
    await tab.getByRole('textbox', { name: '提示題', exact: true }).fill('光合作用的條件？');
    await tab.getByRole('button', { name: /返回筆記列表/ }).click();
    await expect(tab.getByRole('button', { name: `開啟 Cornell 筆記 ${note}` })).toBeVisible();
  }

  await saveNote(page, '生態學', '生態課筆記');
  const other = await secondDevice(browser, page);
  try {
    await saveNote(await other.newPage(), '植物學', '植物課筆記');
  } finally {
    await other.close();
  }

  const botany = page.getByRole('button', { name: '開啟 Cornell 筆記 植物課筆記' });
  const ecology = page.getByRole('button', { name: '開啟 Cornell 筆記 生態課筆記' });
  await expect(botany).toHaveCount(0);
  const search = page.getByRole('button', { name: '搜尋', exact: true });
  await page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' }).fill('光合');
  await search.click();
  await expect(page.getByRole('status')).toHaveText('找到 1 份 Cornell 筆記。');
  await expect(botany).toHaveCount(0);

  await page.getByRole('combobox', { name: '搜尋範圍' }).selectOption({ label: '全部課程' });
  await search.click();
  await expect(page.getByRole('status')).toHaveText('找到 2 份 Cornell 筆記。');
  await expect(botany).toContainText('課程：植物學');
  await expect(ecology).toContainText('課程：生態學');
  await botany.click();
  await expect(page.getByRole('heading', { name: '植物課筆記' })).toBeVisible();
  await page.getByRole('textbox', { name: '顯示名稱（選填）' }).fill('已更新的植物課筆記');
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await expect(page.getByRole('button', { name: '開啟 Cornell 筆記 已更新的植物課筆記' })).toContainText('課程：植物學');
});
