import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { decryptJson, encryptJson, importContentKeys } from '../../web/src/lib/content-crypto';
import { newCornellNote, newCornellRow } from '../../web/src/lib/cornell';
import { getQuestionSource } from '../../web/src/lib/cornell-review';
import { createNoteRepository } from '../../web/src/lib/notes';
import type { ContentBlock, StructuredContent } from '../../web/src/lib/structured-content';
import fixture from '../harness/fixture.json' with { type: 'json' };
import { courseButton, createCourse, createOpaqueCourse, ownerHeaders } from './course-support';

test('筆記儲存拒絕非法結構，原密文與已存版本仍可讀取', async ({ baseURL, request }) => {
  const courseId = await createOpaqueCourse(request);
  const keys = await importContentKeys(randomBytes(32));
  const notes = createNoteRepository(keys, (path, init) => fetch(new URL(path, baseURL), {
    ...init,
    headers: { ...init.headers, ...ownerHeaders },
  }));
  const id = randomUUID();
  const path = `/api/notes/${id}`;
  const document = newCornellNote();
  const course = { courseId, courseVersion: 1 };
  await notes.save(id, document, course, 0);
  const original = await (await request.get(path, { headers: ownerHeaders })).json();

  await expect(notes.save(id, { ...document, rows: [] }, course, 1)).rejects.toThrow('Invalid Cornell note');
  const invalidRecalls: StructuredContent[] = [
    [{ id: 'table', type: 'table', rows: [
      [{ id: 'a', text: '先前資料' }],
      [{ id: 'b', text: '這一列' }, { id: 'c', text: '欄數不同' }],
    ] }],
    [{ id: 'list', type: 'list', items: [{ id: 'entry', text: '第一項' }, { id: 'entry', text: '重複 ID' }] }],
  ];
  for (const recall of invalidRecalls) {
    await expect(notes.save(id, { ...document, rows: [{ ...document.rows[0], recall }] }, course, 1))
      .rejects.toThrow('Invalid structured content');
  }

  expect(await (await request.get(path, { headers: ownerHeaders })).json()).toEqual(original);
  expect(await notes.load(id)).toEqual({ id, version: 1, ...course, courseStatus: 'active', document });
});

test('筆記儲存接受清單與表格互嵌，拒絕同一路徑重複出現同類區塊', async ({ baseURL, request }) => {
  const courseId = await createOpaqueCourse(request);
  const notes = createNoteRepository(await importContentKeys(randomBytes(32)), (path, init) => fetch(new URL(path, baseURL), {
    ...init, headers: { ...init?.headers, ...ownerHeaders },
  }));
  const id = randomUUID();
  const course = { courseId, courseVersion: 1 };
  const list = (id: string, block: ContentBlock): ContentBlock => ({
    id, type: 'list', items: [{ id: `${id}-item`, blocks: [block] }],
  });
  const table = (id: string, block: ContentBlock): ContentBlock => ({
    id, type: 'table', rows: [[{ id: `${id}-cell`, blocks: [block] }]],
  });
  const paragraph = (id: string): ContentBlock => ({ id, type: 'paragraph', text: '內容' });
  const document = {
    ...newCornellNote(), summary: [
      list('a', table('b', paragraph('c'))),
      list('d', table('e', paragraph('f'))),
      table('g', list('h', paragraph('i'))),
    ],
  };
  await notes.save(id, document, course, 0);

  for (const block of [
    list('a', list('b', paragraph('c'))),
    table('a', table('b', paragraph('c'))),
    list('a', table('b', list('c', paragraph('d')))),
    table('a', list('b', table('c', paragraph('d')))),
  ]) {
    await expect(notes.save(id, { ...document, summary: [block] }, course, 1)).rejects.toThrow('Invalid structured content nesting');
  }
  await expect(notes.save(id, { ...document, summary: [list('a', paragraph('a-item'))] }, course, 1))
    .rejects.toThrow('Invalid structured content ID');
  expect(await notes.load(id)).toMatchObject({ version: 1, document });
});

test('解密後拒絕未定義的內容區塊類型', async ({ baseURL, request }) => {
  const courseId = await createOpaqueCourse(request);
  const keys = await importContentKeys(randomBytes(32));
  const notes = createNoteRepository(keys, (path, init) => fetch(new URL(path, baseURL), {
    ...init,
    headers: { ...init.headers, ...ownerHeaders },
  }));
  const id = randomUUID();
  const document = { ...newCornellNote(), summary: [{ id: 'markup', type: 'html', html: '<em>文字</em>' }] };
  const envelope = await encryptJson(keys.dataKey, `cornell-note:${id}`, document);
  expect((await request.put(`/api/notes/${id}`, { headers: ownerHeaders, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 0 } })).ok()).toBe(true);

  await expect(notes.load(id)).rejects.toThrow('Invalid structured content block');
});

test('第 2 版筆記保留結構與 ID，在新版讀取時仍須確認完成', async ({ baseURL, request }) => {
  const courseId = await createOpaqueCourse(request);
  const keys = await importContentKeys(randomBytes(32));
  const notes = createNoteRepository(keys, (path, init) => fetch(new URL(path, baseURL), {
    ...init,
    headers: { ...init.headers, ...ownerHeaders },
  }));
  const id = randomUUID();
  const legacyRow = {
    id: randomUUID(),
    cue: [{ id: 'cue-block', type: 'paragraph', text: '二的平方是多少？' }],
    recall: [{ id: 'recall-formula', type: 'formula', latex: '2^2=4' }],
  };
  const legacy = { schemaVersion: 2, rows: [legacyRow], summary: [{ id: 'summary-block', type: 'paragraph', text: '平方' }] };
  const envelope = await encryptJson(keys.dataKey, `cornell-note:${id}`, legacy);
  expect((await request.put(`/api/notes/${id}`, { headers: ownerHeaders, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 0 } })).ok()).toBe(true);

  const saved = await notes.load(id);
  expect(saved.document).toEqual({
    schemaVersion: 5, title: '', name: '', step: 'questions', confirmation: null,
    rows: [{ ...legacyRow, corrections: [] }], summary: legacy.summary,
  });
  expect(await getQuestionSource(saved)).toBeNull();
});

test('只有指紋的舊已完成筆記仍可出題，儲存空白列保留同一完成版本', async ({ baseURL, request }) => {
  const courseId = await createOpaqueCourse(request);
  const keys = await importContentKeys(randomBytes(32));
  const notes = createNoteRepository(keys, (path, init) => fetch(new URL(path, baseURL), {
    ...init,
    headers: { ...init.headers, ...ownerHeaders },
  }));
  const id = randomUUID();
  const rowId = randomUUID();
  const cue = [{ type: 'paragraph', text: '一加一是多少？' }] as const;
  const recall = [{ type: 'paragraph', text: '2' }] as const;
  const summary = [{ type: 'paragraph', text: '加法' }] as const;
  const evidence = { rows: [{ id: rowId, cue, recall, supplements: [] }], summary };
  const legacy = {
    schemaVersion: 3,
    rows: [{ id: rowId, cue: [{ id: 'cue', ...cue[0] }], recall: [{ id: 'recall', ...recall[0] }], corrections: [] }],
    summary: [{ id: 'summary', ...summary[0] }],
    confirmation: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),
  };
  const envelope = await encryptJson(keys.dataKey, `cornell-note:${id}`, legacy);
  expect((await request.put(`/api/notes/${id}`, { headers: ownerHeaders, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 0 } })).ok()).toBe(true);

  const saved = await notes.load(id);
  expect(saved.document.step).toBe('summary');
  const source = await getQuestionSource(saved);
  expect(source).toMatchObject({ ...evidence, completionVersion: expect.any(String) });
  await notes.save(id, { ...saved.document, rows: [...saved.document.rows, newCornellRow()] }, saved, saved.version);
  expect(await getQuestionSource(await notes.load(id))).toMatchObject({ ...evidence, completionVersion: source!.completionVersion });
});

test('舊筆記可搜尋、保留筆記列與回想作答，續編後可搜尋新版', async ({ page, request }) => {
  await page.goto('/');
  const keyBase64 = await page.evaluate((slot) => sessionStorage.getItem(slot), fixture.keySlot);
  expect(keyBase64).toBeTruthy();
  const key = await crypto.subtle.importKey('raw', Buffer.from(keyBase64!, 'base64'), 'AES-GCM', false, ['encrypt', 'decrypt']);
  await page.getByRole('button', { name: /知識學習/ }).click();
  const courseName = '地球科學';
  const courseId = await createCourse(page, courseName);

  const id = randomUUID();
  const rowId = randomUUID();
  const cue = '為何每年會有季節變化？';
  const recall = '地軸有傾角。\n\n有時把原因和距離搞混。';
  const summary = '地軸與公轉';
  const path = `/api/notes/${id}`;
  const scope = `cornell-note:${id}`;
  const legacy = { schemaVersion: 1, rows: [{ id: rowId, cue, recall }], summary };
  const envelope = await encryptJson(key, scope, legacy);
  expect((await request.put(path, { headers: ownerHeaders, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 0 } })).ok()).toBe(true);

  await courseButton(page, courseName).click();
  const open = page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` });
  const searchBox = page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' });
  const search = page.getByRole('button', { name: '搜尋', exact: true });
  await searchBox.fill('地軸');
  await search.click();
  await expect(page.getByRole('status')).toHaveText('找到 1 份 Cornell 筆記。');
  await open.click();
  const firstParagraph = page.getByRole('textbox', { name: '回想作答', exact: true });
  const back = page.getByRole('button', { name: /返回筆記列表/ });
  await expect(page.getByRole('textbox', { name: '提示題' })).toHaveValue(cue);

  await back.click();
  expect(await (await request.get(path, { headers: ownerHeaders })).json()).toMatchObject({ version: 1 });
  await open.click();
  await page.getByRole('button', { name: '確認提示題' }).click();
  await expect(firstParagraph).toHaveValue(recall);
  const blockId = () => firstParagraph.evaluate((input) => input.closest('[data-content-block-id]')?.getAttribute('data-content-block-id'));
  const before = await blockId();

  await firstParagraph.focus();
  const toolbar = page.getByRole('group', { name: '內容工具列' });
  await toolbar.getByRole('button', { name: '新增段落' }).click();
  const secondParagraph = page.getByRole('textbox', { name: '回想作答 · 段落 2' });
  await expect(secondParagraph).toBeFocused();
  await expect(firstParagraph).toHaveValue(recall);
  expect(before).toBeTruthy();
  expect(await blockId()).toBe(before);
  const addition = '南北半球的季節相反。';
  await secondParagraph.fill(addition);
  await back.click();

  await expect(open).toBeVisible();
  const saved = await (await request.get(path, { headers: ownerHeaders })).json();
  expect(saved.version).toBeGreaterThan(1);
  expect(await decryptJson(key, scope, saved.envelope)).toMatchObject({
    schemaVersion: 5,
    rows: [{
      id: rowId,
      cue: [{ type: 'paragraph', text: cue }],
      recall: [{ id: before, type: 'paragraph', text: recall }, { type: 'paragraph', text: addition }],
    }],
    summary: [{ type: 'paragraph', text: summary }],
  });
  await searchBox.fill('南北半球');
  await search.click();
  await open.click();
  await expect(firstParagraph).toHaveValue(recall);
  await expect(secondParagraph).toHaveValue(addition);
  expect(await blockId()).toBe(before);
});
