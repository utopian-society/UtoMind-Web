import { fixtureD1 } from '../harness/d1';
import { createDecipheriv, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, type Request, type Response } from '@playwright/test';
import fixture from '../harness/fixture.json' with { type: 'json' };
import { enterTestCourse } from './course-support';

test('公式、清單與表格可加密儲存、重開並再編輯，明文留在瀏覽器', async ({ page }) => {
  const requests: Request[] = [];
  const writes: Response[] = [];
  page.on('request', (request) => requests.push(request));
  page.on('response', (response) => {
    if (response.url().includes('/api/notes/') && response.request().method() === 'PUT' && response.ok()) {
      writes.push(response);
    }
  });

  await enterTestCourse(page);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();

  const marker = randomUUID();
  const title = `筆記標題 ${marker}-title`;
  const name = `顯示名稱 ${marker}-name`;
  const cue = `提示題 ${marker}-cue`;
  const recall = `回想作答 ${marker}-recall`;
  const summary = `全篇小結 ${marker}-summary`;
  const latex = String.raw`\frac{21}{34}`;
  const editedLatex = String.raw`\frac{34}{55}`;
  const listItem = `先做等量拆分 ${marker}-list`;
  const secondItem = '<em>逐項相加</em>';
  const editedItem = '拆分後逐項相加';
  const tableLabel = `比例 ${marker}-table`;
  const tableText = '部分與整體';
  const editedCell = '整體比：21／34';
  const saved = page.getByRole('status');
  await page.getByRole('textbox', { name: '筆記標題' }).fill(title);
  await page.getByRole('textbox', { name: '顯示名稱（選填）' }).fill(name);
  await page.getByRole('textbox', { name: '提示題' }).fill(cue);
  await page.getByRole('button', { name: '確認提示題' }).click();
  await page.getByRole('textbox', { name: '回想作答' }).fill(recall);
  const toolbar = page.getByRole('group', { name: '內容工具列' });
  await toolbar.getByRole('button', { name: '插入 LaTeX' }).click();
  await toolbar.getByRole('button', { name: '空白公式' }).click();
  const formula = page.getByRole('textbox', { name: '回想作答 · LaTeX', exact: true });
  const editFormula = page.getByRole('button', { name: '編輯公式', exact: true });
  const preview = page.locator('[data-content-formula]');
  const fraction = preview.locator('math mfrac');
  await expect(formula).toBeFocused();
  await formula.fill(String.raw`\htmlClass{fixture-formula-class}{x}`);
  await expect(preview).toContainText('\htmlClass');
  await expect(preview.locator('.fixture-formula-class')).toHaveCount(0);
  await formula.fill(latex);
  await expect(fraction).toHaveText('2134');
  const formulaId = await formula.getAttribute('data-content-latex-id');
  expect(formulaId).toBeTruthy();
  await page.getByRole('button', { name: '完成公式編輯' }).click();
  await page.getByRole('textbox', { name: '回想作答 · 文字段 2' }).focus();
  await toolbar.getByRole('button', { name: '插入清單' }).click();
  const list = page.getByRole('list', { name: '回想作答 · 清單 2' });
  const firstEntry = list.getByRole('textbox', { name: '清單項目 1' });
  const secondEntry = list.getByRole('textbox', { name: '清單項目 2' });
  await expect(firstEntry).toBeFocused();
  await firstEntry.fill(listItem);
  await page.getByRole('button', { name: '新增清單項目' }).click();
  await secondEntry.fill(secondItem);
  await toolbar.getByRole('button', { name: '新增段落' }).click();
  await toolbar.getByRole('button', { name: '插入表格' }).click();
  const table = page.getByRole('table', { name: '回想作答 · 表格 3' });
  const topCell = table.getByRole('textbox', { name: '第 1 列第 1 欄' });
  const bottomCell = table.getByRole('textbox', { name: '第 3 列第 3 欄' });
  await expect(topCell).toBeFocused();
  await topCell.fill(tableLabel);
  await page.getByRole('button', { name: '新增表格列' }).click();
  await page.getByRole('button', { name: '新增表格欄' }).click();
  await bottomCell.fill(tableText);
  const textIds = await Promise.all([secondEntry, bottomCell].map((entry) => entry.getAttribute('data-content-text-id')));
  expect(textIds.every(Boolean)).toBe(true);
  await page.getByRole('button', { name: '確認作答' }).click();
  await page.getByRole('button', { name: '確認核對' }).click();
  await page.getByRole('textbox', { name: '全篇小結' }).fill(summary);
  await page.getByRole('button', { name: '闔書回想', exact: true }).click();
  await expect(saved).toHaveText('已儲存');

  const first = await writes.at(-1)!.json();
  const back = page.getByRole('button', { name: /返回筆記列表/ });
  const open = page.getByRole('button', { name: `開啟 Cornell 筆記 ${name}` });
  await back.click();
  await open.click();
  await editFormula.click();
  await expect(formula).toHaveValue(latex);
  await expect(fraction).toHaveText('2134');
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(firstEntry).toHaveValue(listItem);
  await expect(secondEntry).toHaveValue(secondItem);
  await expect(list.locator('em')).toHaveCount(0);
  await expect(table.getByRole('row')).toHaveCount(3);
  await expect(table.getByRole('cell')).toHaveCount(9);
  await expect(topCell).toHaveValue(tableLabel);
  await expect(bottomCell).toHaveValue(tableText);
  await formula.fill(editedLatex);
  await secondEntry.fill(editedItem);
  await bottomCell.fill(editedCell);
  await expect(saved).toHaveText('已儲存');

  const write = writes.at(-1)!;
  const { id, version, courseId } = await write.json();
  expect(id).toBe(first.id);
  expect(version).toBeGreaterThan(first.version);
  const { searchIndex, courseId: writtenCourseId, courseVersion, baseVersion, ...envelope } = write.request().postDataJSON();
  expect(writtenCourseId).toBe(courseId);
  expect(courseVersion).toBe(1);
  expect(baseVersion).toBe(version - 1);
  expect(searchIndex).toMatch(/^[0-9a-f]{4096}$/);
  expect(Object.keys(envelope).sort()).toEqual(['ciphertext', 'format', 'nonce']);
  expect(envelope.format).toBe(1);

  const keyBase64 = await page.evaluate((slot) => sessionStorage.getItem(slot), fixture.keySlot);
  const key = Buffer.from(keyBase64 ?? '', 'base64');
  expect(key.length).toBe(32);

  // A separate implementation confirms these bytes really are AES-GCM, not encoded plaintext.
  const cipherBytes = Buffer.from(envelope.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64url'));
  decipher.setAAD(Buffer.from(`UtoMind JSON v1\0cornell-note:${id}`));
  decipher.setAuthTag(cipherBytes.subarray(-16));
  const document = JSON.parse(Buffer.concat([decipher.update(cipherBytes.subarray(0, -16)), decipher.final()]).toString('utf8'));
  expect(document).toMatchObject({
    schemaVersion: 5, title, name, step: 'recall',
    rows: [{
      cue: [{ type: 'paragraph', text: cue }],
      recall: [
        { type: 'paragraph', inlines: [
          { type: 'text', text: recall },
          { id: formulaId, type: 'formula', latex: editedLatex, display: 'inline' },
          { type: 'text', text: '' },
        ] },
        { type: 'list', items: [{ text: listItem }, { id: textIds[0], text: editedItem }] },
        { type: 'table', rows: [
          [{ text: tableLabel }, { text: '' }, { text: '' }],
          [{ text: '' }, { text: '' }, { text: '' }],
          [{ text: '' }, { text: '' }, { id: textIds[1], text: editedCell }],
        ] },
      ],
    }],
    summary: [{ type: 'paragraph', text: summary }],
  });

  await back.click();
  await open.click();
  await editFormula.click();
  await expect(formula).toHaveValue(editedLatex);
  await expect(fraction).toHaveText('3455');
  await expect(firstEntry).toHaveValue(listItem);
  await expect(secondEntry).toHaveValue(editedItem);
  await expect(secondEntry).toHaveAttribute('data-content-text-id', textIds[0]!);
  await expect(bottomCell).toHaveValue(editedCell);
  await expect(bottomCell).toHaveAttribute('data-content-text-id', textIds[1]!);
  await expect(page.getByRole('textbox', { name: '筆記標題' })).toHaveValue(title);

  await back.click();
  const query = marker.toUpperCase();
  const searched = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/notes/search');
  await page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' }).fill(query);
  await page.getByRole('button', { name: '搜尋', exact: true }).click();
  const searchResponse = await searched;
  expect(searchResponse.ok()).toBe(true);
  expect(searchResponse.headers()['cache-control']).toBe('no-store');
  const searchData = searchResponse.request().postDataJSON();
  expect(searchData).toEqual({ courseId, positions: expect.any(Array) });
  expect(searchData.positions.length).toBeGreaterThan(0);
  expect(searchData.positions.every(Number.isInteger)).toBe(true);
  expect((await searchResponse.json()).notes).toContainEqual({ id, version, courseId, courseVersion, courseStatus: 'active', envelope });
  await expect(open).toBeVisible();

  // D1 and log inspection verify a required privacy property of the live local Worker.
  const dump = fixtureD1('SELECT * FROM notes');
  const rows: { id: string; version: number; envelope: string; search_index: string }[] = JSON.parse(dump)[0].results;
  const stored = rows.find((row) => row.id === id);
  expect(stored?.version).toBe(version);
  expect(JSON.parse(stored!.envelope)).toEqual(envelope);
  expect(stored!.search_index).toBe(searchIndex);

  const readLog = () => stripVTControlCharacters(readFileSync(process.env.UTOMIND_FIXTURE_LOG!, 'utf8'));
  const path = `/api/notes/${id}`;
  await expect.poll(() => [`GET ${path} 200`, `PUT ${path} 200`, 'POST /api/notes/search 200']
    .every((line) => readLog().includes(line))).toBe(true);
  expect(readLog()).not.toContain(JSON.stringify(searchData));

  const network = await Promise.all(requests.map(async (request) => Buffer.concat([
    Buffer.from(`${request.url()}\n${JSON.stringify(await request.allHeaders())}\n`),
    request.postDataBuffer() ?? Buffer.alloc(0),
  ])));
  const needles = [marker, query, latex, editedLatex, key, key.toString('base64'), key.toString('base64url'), key.toString('hex'), JSON.stringify([...key])];
  for (const [surface, bytes] of Object.entries({ network: Buffer.concat(network), d1: Buffer.from(dump), logs: Buffer.from(readLog()) })) {
    const found = needles.some((needle) => bytes.includes(needle));
    expect(found, `${surface} 不應含筆記、搜尋詞或資料金鑰`).toBe(false);
  }
});
