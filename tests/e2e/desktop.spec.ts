import { expect, test } from '@playwright/test';

test('在桌面首頁只有知識學習開放', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByRole('button', { name: /知識學習/ })).toBeEnabled();
  for (const area of ['語言學習', '悠閒寫作', '子彈筆記']) {
    await expect(page.getByRole('button', { name: new RegExp(area) })).toBeDisabled();
  }
});

test('擁有者可自動儲存未完整的 Cornell 筆記，增加筆記列與小結後重開', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();

  const row = (number: number) => page.getByRole('group', { name: `筆記列 ${number}` });
  const cue = '如何用手繪方式記錄星圖？';
  const recall = '先找一顆容易辨認的星。\n\n<em>以相對位置記下其餘星點。</em>';
  const secondCue = '雲層遮蔽時如何確認方位？';
  const summary = '先建立固定參照，再記下相對位置。';

  const firstSave = page.waitForResponse((response) =>
    response.url().includes('/api/notes/') && response.request().method() === 'PUT' && response.ok(),
  );
  await row(1).getByRole('textbox', { name: '提示題' }).fill(cue);
  await expect(page.getByRole('status')).toHaveText('已儲存 · 版本 1');
  const { id } = await (await firstSave).json();

  await row(1).getByRole('textbox', { name: '回想作答' }).fill(recall);
  await page.getByRole('button', { name: '新增筆記列' }).click();
  await row(2).getByRole('textbox', { name: '提示題' }).fill(secondCue);
  await page.getByRole('textbox', { name: '全篇小結' }).fill(summary);
  await expect(page.getByRole('status')).toHaveText(/^已儲存 · 版本 [2-9]\d*$/);
  const savedStatus = await page.getByRole('status').textContent();
  await page.getByRole('button', { name: /返回筆記列表/ }).click();

  await page.reload();
  await page.getByRole('button', { name: /知識學習/ }).click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` }).click();
  await expect(row(1).getByRole('textbox', { name: '提示題' })).toHaveValue(cue);
  await expect(row(1).getByRole('textbox', { name: '回想作答' })).toHaveValue(recall);
  await expect(row(2).getByRole('textbox', { name: '提示題' })).toHaveValue(secondCue);
  await expect(row(2).getByRole('textbox', { name: '回想作答' })).toHaveValue('');
  await expect(page.getByRole('textbox', { name: '全篇小結' })).toHaveValue(summary);
  await expect(page.getByRole('status')).toHaveText(savedStatus!);
});

test('儲存失敗時保留未儲存草稿，重試成功才標示已儲存', async ({ page }) => {
  await page.route('**/api/notes/*', (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();

  const cue = page.getByRole('textbox', { name: '提示題' });
  await cue.fill('觀察前要準備什麼？');
  await expect(page.getByRole('status')).toContainText('未儲存草稿仍在這裡');
  await expect(cue).toHaveValue('觀察前要準備什麼？');
  await page.getByRole('button', { name: '重試儲存' }).click();
  await expect(page.getByRole('status')).toHaveText('已儲存 · 版本 1');
});
