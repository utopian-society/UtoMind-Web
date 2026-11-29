import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { decryptJson, importContentKeys } from '../../web/src/lib/content-crypto';
import { fixtureKey, secondDevice } from './cards/support';
import { courseButton, enterTestCourse } from './course-support';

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
    const device = await other.newPage();
    await saveNote(device, '植物學', '植物課筆記');
    await device.getByRole('button', { name: '標為已畢業' }).click();
    await expect(device.getByRole('button', { name: '恢復學習' })).toBeVisible();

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
    await expect(page.getByText('已畢業 · 唯讀', { exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: '顯示名稱（選填）' })).toHaveCount(0);
    const back = page.getByRole('button', { name: /返回筆記列表/ });
    await back.click();

    await page.getByRole('button', { name: '標為已畢業' }).click();
    await expect(page.getByRole('button', { name: '恢復學習' })).toBeVisible();
    await device.getByRole('button', { name: '恢復學習' }).click();
    await expect(device.getByRole('button', { name: '標為已畢業' })).toBeVisible();
    await botany.click();
    await page.getByRole('textbox', { name: '顯示名稱（選填）' }).fill('已更新的植物課筆記');
    await back.click();
    await expect(page.getByRole('button', { name: '開啟 Cornell 筆記 已更新的植物課筆記' })).toContainText('課程：植物學');
  } finally {
    await other.close();
  }
});

test('畢業前可取消、儲存或明確放棄草稿；已畢業的未完成筆記仍可讀取', async ({ page }) => {
  const course = '草稿處理課程';
  await enterTestCourse(page, course);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));

  const title = page.getByRole('textbox', { name: '筆記標題' });
  const graduate = page.getByRole('button', { name: '標為已畢業' });
  const choices = page.getByRole('group', { name: '畢業前處理未儲存草稿' });
  await title.fill('仍未完成的筆記');
  await page.getByRole('textbox', { name: '提示題', exact: true }).fill('畢業後仍要看得到的提示題');
  await graduate.click();
  await choices.getByRole('button', { name: '取消' }).click();
  await expect(title).toHaveValue('仍未完成的筆記');
  await expect(graduate).toBeEnabled();

  await graduate.click();
  await choices.getByRole('button', { name: '儲存並畢業' }).click();
  const open = page.getByRole('button', { name: '開啟 Cornell 筆記 仍未完成的筆記' });
  await expect(open).toBeVisible();
  await expect(page.getByRole('button', { name: '建立 Cornell 筆記' })).toHaveCount(0);
  await page.getByRole('button', { name: /返回課程總覽/ }).click();
  await expect(page.getByRole('region', { name: '已畢業', exact: true }).getByRole('button', { name: `開啟課程 ${course}` })).toBeVisible();
  await courseButton(page, course).click();

  await open.click();
  await expect(page.getByText('已畢業 · 唯讀', { exact: true })).toBeVisible();
  await expect(page.getByText('畢業後仍要看得到的提示題', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '刪除筆記' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '確認提示題' })).toHaveCount(0);
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: '恢復學習' }).click();
  await expect(page.getByRole('button', { name: '建立 Cornell 筆記' })).toBeVisible();

  await open.click();
  await title.fill('這個草稿將放棄');
  await graduate.click();
  await choices.getByRole('button', { name: '放棄草稿並畢業' }).click();
  await expect(open).toBeVisible();
  await expect(page.getByRole('button', { name: /這個草稿將放棄/ })).toHaveCount(0);
});

test('另一台裝置畢業又恢復後，舊筆記仍不可儲存且可以取回未儲存草稿', async ({ page, browser }) => {
  const course = '兩台裝置的課程';
  const title = '已儲存的筆記標題';
  const draft = '只存在另一台裝置的草稿';
  const open = (tab: Page) => tab.getByRole('button', { name: `開啟 Cornell 筆記 ${title}` });
  await enterTestCourse(page, course);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '筆記標題' }).fill(title);
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await expect(open(page)).toBeVisible();

  const other = await secondDevice(browser, page);
  try {
    await other.grantPermissions(['clipboard-read', 'clipboard-write']);
    const device = await other.newPage();
    await enterTestCourse(device, course);
    await open(device).click();
    const editor = device.getByRole('textbox', { name: '筆記標題' });
    await expect(editor).toHaveValue(title);

    await page.getByRole('button', { name: '標為已畢業' }).click();
    await page.getByRole('button', { name: '恢復學習' }).click();
    await expect(page.getByRole('button', { name: '標為已畢業' })).toBeVisible();
    const write = device.waitForResponse((response) =>
      new URL(response.url()).pathname.startsWith('/api/notes/') && response.request().method() === 'PUT');
    await editor.fill(draft);
    const rejected = await write;
    expect(rejected.request().postDataJSON().courseVersion).toBe(1);
    expect(rejected.status()).toBe(409);
    await expect(editor).toHaveValue(draft);
    await device.getByRole('button', { name: '複製未儲存草稿' }).click();
    await expect(device.getByText('已複製未儲存草稿。')).toBeVisible();
    expect(JSON.parse(await device.evaluate(() => navigator.clipboard.readText()))).toMatchObject({ title: draft });

    device.once('dialog', (dialog) => dialog.accept());
    await device.getByRole('button', { name: '放棄草稿並返回' }).click();
    await open(device).click();
    await expect(editor).toHaveValue(title);
  } finally {
    await other.close();
  }
});
