import { fixtureD1 } from '../harness/d1';
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import fixture from '../harness/fixture.json' with { type: 'json' };
import { enterTestCourse } from './course-support';

const searchPath = '/api/notes/search';
const searchBox = (page: Page) => page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' });
const submit = (page: Page) => page.getByRole('button', { name: '搜尋', exact: true });
const open = (page: Page, id: string) => page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` });

async function createSavedNote(page: Page, fields: Record<string, string>): Promise<string> {
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  const written = page.waitForResponse((response) => response.request().method() === 'PUT' && response.ok());
  await page.getByRole('textbox', { name: '提示題', exact: true }).fill(fields['提示題']);
  if (fields['回想作答'] !== undefined) {
    await page.getByRole('button', { name: '確認提示題' }).click();
    await page.getByRole('textbox', { name: '回想作答', exact: true }).fill(fields['回想作答']);
  }
  if (fields['全篇小結'] !== undefined) {
    await page.getByRole('button', { name: '確認作答' }).click();
    await page.getByRole('button', { name: '確認核對' }).click();
    await page.getByRole('textbox', { name: '全篇小結', exact: true }).fill(fields['全篇小結']);
  }
  const { id } = await (await written).json();
  await expect(page.getByRole('status')).toHaveText('已儲存');
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  return id;
}

async function search(page: Page, query: string) {
  await searchBox(page).fill(query);
  const searched = page.waitForResponse((response) => new URL(response.url()).pathname === searchPath);
  await submit(page).click();
  const response = await searched;
  expect(response.ok()).toBe(true);
  return response;
}

test('至少兩字才搜尋，光合可開啟含光合作用的已存 Cornell 筆記', async ({ page }) => {
  await enterTestCourse(page);
  const cue = '光合作用如何把光能轉為化學能？';
  const id = await createSavedNote(page, { 提示題: cue });

  await searchBox(page).fill('光');
  await expect(submit(page)).toBeDisabled();
  await searchBox(page).fill('🪴');
  await expect(submit(page)).toBeDisabled();

  await search(page, '光合');
  await expect(page.getByRole('status')).toHaveText('找到 1 份 Cornell 筆記。');
  await open(page, id).click();
  await expect(page.getByRole('textbox', { name: '提示題' })).toHaveValue(cue);
});

test('Worker 可排除索引不符的筆記，瀏覽器會排除不同欄位湊出的假命中', async ({ page }) => {
  await enterTestCourse(page);
  const match = await createSavedNote(page, { 提示題: '光合作用吸收光能。' });
  const falseHit = await createSavedNote(page, { 提示題: '光合', 回想作答: '合作', 全篇小結: '作用' });
  const excluded = await createSavedNote(page, { 提示題: '火' });

  const response = await search(page, '光合作用');
  const candidates: { id: string }[] = (await response.json()).notes;
  const ids = candidates.map(({ id }) => id);
  expect(ids).toEqual(expect.arrayContaining([match, falseHit]));
  expect(ids).not.toContain(excluded);
  await expect(page.getByRole('status')).toHaveText('找到 1 份 Cornell 筆記。');
  await expect(open(page, match)).toBeVisible();
  await expect(open(page, falseHit)).toHaveCount(0);
});

test('英文忽略大小寫，繁簡有別，且可搜尋原作答、勘誤與小結', async ({ page }) => {
  await enterTestCourse(page);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  const written = page.waitForResponse((response) => response.request().method() === 'PUT' && response.ok());
  await page.getByRole('textbox', { name: '提示題' }).fill('What does the RÉSUMÉ say?');
  await page.getByRole('button', { name: '確認提示題' }).click();
  const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
  await recall.fill('I used Fifteen units.');
  await page.getByRole('button', { name: '確認作答' }).click();
  await recall.focus();
  await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(7, 14));
  await page.getByRole('button', { name: '標記所選字詞' }).click();
  await page.getByRole('textbox', { name: '更正文字' }).fill('Twelve');
  await page.getByRole('button', { name: '確認核對' }).click();
  await page.getByRole('textbox', { name: '全篇小結' }).fill('請將正確值寫成繁體字。');
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  const { id } = await (await written).json();

  for (const phrase of ['résumé', 'USED FIFTEEN', 'tWeLvE', '繁體']) {
    await search(page, phrase);
    await expect(open(page, id)).toBeVisible();
  }
  await search(page, '繁体');
  await expect(page.getByRole('status')).toHaveText('找到 0 份 Cornell 筆記。');
});

test('D1 拒絕提交時不留下新筆記或新索引，重試成功才更新版本與搜尋', async ({ page, request }) => {
  await enterTestCourse(page);
  const original = '海洋貿易如何興起';
  const updated = '星圖';
  const id = await createSavedNote(page, { 提示題: original });
  const newQuery = (await search(page, updated)).request().postDataJSON();
  const oldQuery = (await search(page, original)).request().postDataJSON();
  await open(page, id).click();

  const headers = { Authorization: `Bearer ${fixture.token}` };
  const path = `/api/notes/${id}`;
  const stored = await (await request.get(path, { headers })).json();
  const { envelope, courseId, courseVersion } = stored;
  const candidates = async (positions: { positions: number[] }) => {
    const response = await request.post(searchPath, { headers, data: positions });
    expect(response.ok()).toBe(true);
    const notes: { id: string; version: number }[] = (await response.json()).notes;
    return notes;
  };

  const newId = randomUUID();
  const rejectUpdate = `reject_update_${id.replaceAll('-', '')}`;
  const rejectInsert = `reject_insert_${newId.replaceAll('-', '')}`;
  const cue = page.getByRole('textbox', { name: '提示題' });
  try {
    // Inject failures after SQLite writes, so the public APIs exercise rollback.
    fixtureD1(`CREATE TRIGGER ${rejectUpdate} AFTER UPDATE ON notes WHEN NEW.id = '${id}'
      BEGIN SELECT RAISE(ABORT, 'fixture rejects update'); END;`);
    fixtureD1(`CREATE TRIGGER ${rejectInsert} AFTER INSERT ON notes WHEN NEW.id = '${newId}'
      BEGIN SELECT RAISE(ABORT, 'fixture rejects insert'); END;`);

    const rejected = page.waitForResponse((response) =>
      new URL(response.url()).pathname === path && response.request().method() === 'PUT');
    await cue.fill(updated);
    expect((await rejected).status()).toBe(500);
    await expect(page.getByRole('status')).toHaveText('無法儲存，未儲存草稿仍在這裡。');
    await expect(cue).toHaveValue(updated);
    expect(await (await request.get(path, { headers })).json()).toMatchObject({ id, version: 1, envelope });
    expect(await candidates(oldQuery)).toContainEqual(stored);
    expect((await candidates(newQuery)).map((note) => note.id)).not.toContain(id);

    const failedCreate = await request.put(`/api/notes/${newId}`, {
      headers,
      data: { ...envelope, courseId, courseVersion, baseVersion: 0, searchIndex: 'f'.repeat(4096) },
    });
    expect(failedCreate.status()).toBe(500);
    expect((await request.get(`/api/notes/${newId}`, { headers })).status()).toBe(404);
    expect((await candidates(newQuery)).map((note) => note.id)).not.toContain(newId);
  } finally {
    fixtureD1(`DROP TRIGGER IF EXISTS ${rejectUpdate}; DROP TRIGGER IF EXISTS ${rejectInsert};`);
  }

  await page.getByRole('button', { name: '重試儲存' }).click();
  await expect(page.getByRole('status')).toHaveText('已儲存');
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await expect(page.getByRole('status')).toHaveText('找到 0 份 Cornell 筆記。');
  expect((await candidates(oldQuery)).map((note) => note.id)).not.toContain(id);
  const updatedResults = await search(page, updated);
  expect((await updatedResults.json()).notes).toContainEqual(expect.objectContaining({ id, version: 2 }));
  const result = open(page, id);
  await expect(result).toBeVisible();
  await expect(result).not.toContainText(/版本\s*\d+/);
  await result.click();
  await expect(cue).toHaveValue(updated);
});
