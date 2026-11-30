import { expect, test, type Route } from '@playwright/test';
import { enterTestCourse } from './course-support';

test('在桌面首頁只有知識學習開放', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByRole('button', { name: /知識學習/ })).toBeEnabled();
  for (const area of ['語言學習', '悠閒寫作', '子彈筆記']) {
    await expect(page.getByRole('button', { name: new RegExp(area) })).toBeDisabled();
  }
});

test('Cornell 筆記的顯示名稱優先，未設定時顯示筆記標題', async ({ page }) => {
  await enterTestCourse(page);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();

  const title = page.getByRole('textbox', { name: '筆記標題', exact: true });
  const name = page.getByRole('textbox', { name: '顯示名稱（選填）', exact: true });
  const back = page.getByRole('button', { name: /返回筆記列表/ });
  await expect(title).toBeVisible({ timeout: 2500 });
  await title.fill('植物如何取得能量？');
  await expect(page.getByRole('heading', { name: '植物如何取得能量？' })).toBeVisible();
  await back.click();
  await page.getByRole('button', { name: '開啟 Cornell 筆記 植物如何取得能量？' }).click();

  await name.fill('生物課隨想');
  await back.click();
  await enterTestCourse(page);
  const savedNote = page.getByRole('button', { name: '開啟 Cornell 筆記 生物課隨想' });
  await expect(savedNote).toBeVisible();
  await expect(savedNote).not.toContainText(/版本\s*\d+/);
  await savedNote.click();
  await expect(title).toHaveValue('植物如何取得能量？');
  await expect(name).toHaveValue('生物課隨想');
});

test('未確認作答也能儲存，依序開啟核對與小結', async ({ page }) => {
  await enterTestCourse(page);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();

  const row = (number: number) => page.getByRole('group', { name: `筆記列 ${number}` });
  const cue = '如何用手繪方式記錄星圖？';
  const recall = '先找一顆容易辨認的星。\n\n<em>以相對位置記下其餘星點。</em>';
  const secondCue = '雲層遮蔽時如何確認方位？';
  const summary = '先建立固定參照，再記下相對位置。';
  const notebook = page.getByRole('region', { name: 'Cornell 筆記本' });
  const summaryField = page.getByRole('textbox', { name: '全篇小結' });
  const mark = page.getByRole('button', { name: '標記所選字詞' });
  const back = page.getByRole('button', { name: /返回筆記列表/ });

  const firstSave = page.waitForResponse((response) =>
    response.url().includes('/api/notes/') && response.request().method() === 'PUT' && response.ok(),
  );
  await row(1).getByRole('textbox', { name: '提示題' }).fill(cue);
  await expect(page.getByRole('status')).toHaveText('已儲存');
  const { id } = await (await firstSave).json();

  await expect(page.getByRole('textbox', { name: '回想作答' })).toHaveCount(0);
  await page.getByRole('button', { name: '新增筆記列' }).click();
  await row(2).getByRole('textbox', { name: '提示題' }).fill(secondCue);
  await page.getByRole('button', { name: '確認提示題' }).click();
  await expect(notebook).toContainText(cue);
  await expect(notebook).toContainText(secondCue);
  await expect(notebook.getByRole('textbox', { name: '提示題' })).toHaveCount(0);
  await expect(mark).toHaveCount(0);
  await expect(summaryField).toHaveCount(0);
  await row(1).getByRole('textbox', { name: '回想作答' }).fill(recall);
  await expect(page.getByRole('button', { name: '確認作答' })).toBeDisabled();
  await expect(page.getByRole('status')).toHaveText('已儲存');
  await back.click();

  await enterTestCourse(page);
  const open = page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` });
  await open.click();
  await expect(notebook).toContainText(cue);
  await expect(row(1).getByRole('textbox', { name: '回想作答' })).toHaveValue(recall);
  await expect(row(2).getByRole('textbox', { name: '回想作答' })).toHaveValue('');
  await row(2).getByRole('textbox', { name: '回想作答' }).fill('使用指南針確認大致方位。');
  await page.getByRole('button', { name: '確認作答' }).click();
  await expect(row(1).getByRole('textbox', { name: '回想作答' })).not.toBeEditable();
  await expect(mark).toHaveCount(2);
  await expect(summaryField).toHaveCount(0);
  await page.getByRole('button', { name: '確認核對' }).click();
  await summaryField.fill(summary);
  await back.click();
  await open.click();
  await expect(summaryField).toHaveValue(summary);
  await expect(page.getByText('未完成', { exact: true })).toBeVisible();
});

test('從雙欄筆記本可刪除單一筆記列，輸入過的內容須確認才刪除', async ({ page }) => {
  await enterTestCourse(page);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  const first = page.getByRole('group', { name: '筆記列 1', exact: true });
  const second = page.getByRole('group', { name: '筆記列 2', exact: true });
  await first.getByRole('textbox', { name: '提示題' }).fill('保留第一題');
  await page.getByRole('button', { name: '新增筆記列' }).click();
  await second.getByRole('textbox', { name: '提示題' }).fill('刪除第二題');
  const saved = page.waitForResponse((response) => response.request().method() === 'PUT' && response.ok());
  await page.getByRole('button', { name: '確認提示題' }).click();
  const { id } = await (await saved).json();

  const remove = second.getByRole('button', { name: '刪除筆記列 2' });
  await expect(remove).toBeVisible({ timeout: 2500 });
  page.once('dialog', (dialog) => dialog.dismiss());
  await remove.click();
  await expect(second).toContainText('刪除第二題');
  page.once('dialog', (dialog) => dialog.accept());
  await remove.click();
  await expect(second).toHaveCount(0);
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` }).click();
  await expect(first).toContainText('保留第一題');
  await expect(second).toHaveCount(0);

  page.once('dialog', (dialog) => dialog.accept());
  await first.getByRole('button', { name: '刪除筆記列 1' }).click();
  await expect(first.getByRole('textbox', { name: '提示題' })).toHaveValue('');
  await expect(page.getByRole('button', { name: '確認提示題' })).toBeDisabled();
});

test('可從 LaTeX 符號下拉表建立公式，並在原公式的游標位置插入符號', async ({ page }) => {
  await enterTestCourse(page);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '提示題' }).fill('如何表示角度？');
  await page.getByRole('button', { name: '確認提示題' }).click();
  const tools = page.getByRole('group', { name: '內容工具列' });
  const toggle = tools.getByRole('button', { name: '插入 LaTeX', exact: true });
  const palette = tools.getByRole('group', { name: 'LaTeX 符號表' });
  await toggle.click();
  await expect(palette).toBeVisible({ timeout: 2500 });
  await palette.getByRole('button', { name: 'α（阿爾法）' }).click();
  const formula = page.getByRole('textbox', { name: '回想作答 · LaTeX 2', exact: true });
  await expect(formula).toBeFocused();
  await expect(page.locator('math')).toContainText('α');

  await formula.press('Home');
  await toggle.click();
  await palette.getByRole('button', { name: 'θ（西塔）' }).click();
  await expect(formula).toBeFocused();
  await expect(page.locator('math')).toHaveCount(1);
  await expect(page.locator('math mi')).toHaveText(['θ', 'α']);
});

test('顯示儲存中及失敗狀態，重試與再次儲存成功時皆顯示已儲存', async ({ page }) => {
  let holdWrite!: (route: Route) => void;
  const writing = new Promise<Route>((resolve) => { holdWrite = resolve; });
  await page.route(/\/api\/notes\/[0-9a-f-]{36}$/, holdWrite, { times: 1 });
  await enterTestCourse(page);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();

  const cue = page.getByRole('textbox', { name: '提示題' });
  const status = page.getByRole('status');
  await cue.fill('觀察前要準備什麼？');
  const pending = await writing;
  await expect(status).toHaveText('儲存中…');
  await pending.fulfill({ status: 503 });
  await expect(status).toHaveText('無法儲存，未儲存草稿仍在這裡。');
  await expect(cue).toHaveValue('觀察前要準備什麼？');
  await page.getByRole('button', { name: '重試儲存' }).click();
  await expect(status).toHaveText('已儲存');

  await cue.fill('如何記錄觀察結果？');
  await expect(status).toHaveText('已儲存');
});
