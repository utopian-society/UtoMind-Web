import { randomUUID } from 'node:crypto';
import { expect, test, type Request } from '@playwright/test';
import { encryptJson, importContentKeys } from '../../web/src/lib/content-crypto';
import { newCornellNote, type CornellNote } from '../../web/src/lib/cornell';
import { fixtureKey, secondDevice } from './cards/support';
import { courseButton, createCourse, enterTestCourse, exportMarkdown, opaqueEnvelope, ownerHeaders } from './course-support';

test('學習中與已畢業的空課程都能下載同一份 Markdown，且維持原狀態', async ({ page }) => {
  const name = '空課程匯出';
  await enterTestCourse(page, name);
  const active = await exportMarkdown(page);
  expect(active.filename).toBe(`${name}.md`);
  expect(active.markdown).toMatch(/^# 空課程匯出\n\n## Cornell 筆記[\s\S]*\n## 卡片\n/);

  await page.getByRole('button', { name: '標為已畢業' }).click();
  await expect(page.getByRole('button', { name: '恢復學習' })).toBeVisible();
  expect(await exportMarkdown(page)).toEqual(active);
  await expect(page.getByRole('button', { name: '恢復學習' })).toBeVisible();
});

test('下載課程最新已存的完整筆記，保留各種區塊並將輸入視為文字', async ({ page, browser }) => {
  const previousName = '顯示中的乘法課';
  const name = '最新課名';
  const title = '乘法筆記 ###';
  const displayName = '核對紀錄';
  const recall = '3 × 4 = 15\n1. 這是文字\n![教材](https://example.invalid/book.png)\n<em>字面內容</em>';
  const latex = '\\frac{21}{34}\n```\n下行原式';
  const correctedLatex = '\\frac{21}{35} = \\frac{3}{5}';
  const note: Omit<CornellNote, 'schemaVersion'> & { schemaVersion: 4 } = {
    schemaVersion: 4, title, name: displayName, step: 'summary', confirmation: null,
    rows: [{
      id: randomUUID(), cue: [{ id: 'cue', type: 'paragraph', text: '三組四個有幾個？' }],
      recall: [
        { id: 'recall', type: 'paragraph', text: recall },
        { id: 'formula', type: 'formula', latex },
        { id: 'list', type: 'list', items: [{ id: 'first', text: '先拆分\n再相加' }, { id: 'second', text: '- 核對' }] },
        { id: 'table', type: 'table', rows: [
          [{ id: 'name', text: '題目' }, { id: 'result', text: '解答' }],
          [{ id: 'data', text: 'A|B\n第二行' }, { id: 'answer', text: '12' }],
        ] },
      ],
      corrections: [
        { id: randomUUID(), selection: { id: 'recall', type: 'text', source: recall, start: 8, end: 10 }, text: '應為 12' },
        { id: randomUUID(), selection: { id: 'formula', type: 'formula', source: latex }, text: correctedLatex },
        { id: randomUUID(), selection: null, text: '也可以用 4 + 4 + 4 核對。' },
      ],
    }, {
      id: randomUUID(), cue: [{ id: 'cue', type: 'paragraph', text: '尚未回答的第二題' }],
      recall: [{ id: 'recall', type: 'paragraph', text: '' }], corrections: [],
    }],
    summary: [{ id: 'summary', type: 'paragraph', text: '乘法表示等量相加。' }],
  };

  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  const courseId = await createCourse(page, previousName);
  const otherId = await createCourse(page, '乘法匯出他課');
  const { dataKey } = await importContentKeys(Buffer.from(await fixtureKey(page), 'base64'));
  const saveNote = async (courseId: string, document: unknown) => {
    const id = randomUUID();
    const envelope = await encryptJson(dataKey, `cornell-note:${id}`, document);
    const saved = await page.request.put(`/api/notes/${id}`, {
      headers: ownerHeaders, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 0 },
    });
    expect(saved.status()).toBe(200);
  };
  const legacyNote = {
    schemaVersion: 1, rows: [{ id: randomUUID(), cue: '早期已存文字', recall: '早期版本的作答' }], summary: '早期小結',
  };
  await saveNote(courseId, note);
  await saveNote(courseId, legacyNote);
  await saveNote(otherId, { ...legacyNote, summary: '另一門課的私密小結' });
  await courseButton(page, previousName).click();
  await expect(page.getByRole('heading', { name: previousName })).toBeVisible();

  const other = await secondDevice(browser, page);
  try {
    const device = await other.newPage();
    await enterTestCourse(device, previousName);
    await device.getByRole('button', { name: `開啟 Cornell 筆記 ${displayName}` }).click();
    await device.clock.install();
    await device.clock.pauseAt(new Date(Date.now() + 1000));
    await device.getByRole('textbox', { name: '筆記標題' }).fill('只在另一台裝置的未儲存草稿');
    const renamed = await page.request.put(`/api/courses/${courseId}`, {
      headers: ownerHeaders, data: { baseVersion: 1, envelope: await encryptJson(dataKey, `course:${courseId}`, name) },
    });
    expect(renamed.status()).toBe(200);

    const requests: Request[] = [];
    page.on('request', (request) => { if (!request.url().startsWith('blob:')) requests.push(request); });
    const { filename, markdown } = await exportMarkdown(page);
    expect(filename).toBe('最新課名.md');
    expect(markdown).toMatch(/^# 最新課名\n/);
    expect(markdown).toContain('### 乘法筆記 \\#\\#\\#\n\n顯示名稱：核對紀錄');
    expect(markdown).toContain('**提示題**\n\n三組四個有幾個？');
    expect(markdown).toContain('**原作答**\n\n3 × 4 = 15  \n1\\. 這是文字');
    expect(markdown).toContain('!\\[教材\\](https&#58;//example.invalid/book.png)');
    expect(markdown).toContain('\\<em\\>字面內容\\</em\\>');
    expect(markdown).toContain(`\`\`\`\`latex\n${latex}\n\`\`\`\``);
    expect(markdown).toContain('- 先拆分<br>再相加\n- \\- 核對');
    expect(markdown).toContain('| 題目 | 解答 |\n| --- | --- |\n| A&#124;B<br>第二行 | 12 |');
    expect(markdown).toContain('**勘誤**\n\n選取原文：\n\n15\n\n更正：\n\n應為 12');
    expect(markdown).toContain(`更正：\n\n\`\`\`latex\n${correctedLatex}\n\`\`\``);
    expect(markdown).toContain('**補漏**\n\n也可以用 4 + 4 + 4 核對。');
    expect(markdown).toContain('尚未回答的第二題');
    expect(markdown).toContain('#### 全篇小結\n\n乘法表示等量相加。');
    expect(markdown).toContain('早期已存文字');
    expect(markdown).not.toMatch(/未儲存草稿|另一門課的私密小結/);
    expect(requests.map((request) => [request.method(), request.url(), request.postData()])).toEqual([
      ['GET', new URL(`/api/courses/${courseId}/snapshot`, page.url()).href, null],
    ]);
    const response = await requests[0].response();
    expect(response?.headers()['cache-control']).toBe('no-store');
    expect(await response?.text()).not.toMatch(/最新課名|核對紀錄|核對。/);
  } finally {
    await other.close();
  }
});

test('巢狀課程匯出同時保留 Markdown 清單內表格與靜態 HTML 儲存格內清單', async ({ page }) => {
  const name = '巢狀匯出課程';
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  const courseId = await createCourse(page, name);
  const { dataKey } = await importContentKeys(Buffer.from(await fixtureKey(page), 'base64'));
  const id = randomUUID();
  const latex = String.raw`\text{<&>}`;
  const document: CornellNote = { ...newCornellNote(), title: '巢狀匯出', summary: [
    { id: 'outer-list', type: 'list', items: [{ id: 'outer-item', blocks: [
      { id: 'list-prefix', type: 'paragraph', text: '清單前文' },
      { id: 'inner-table', type: 'table', rows: [[{ id: 'inner-cell', text: '表中資料' }], [{ id: 'inner-row', text: '另一列' }]] },
      { id: 'list-suffix', type: 'paragraph', text: '清單後文' },
    ] }] },
    { id: 'outer-table', type: 'table', rows: [[{ id: 'header', text: '表頭' }], [{ id: 'outer-cell', blocks: [
      { id: 'table-prefix', type: 'paragraph', text: '<em>表中前文 & 字面標籤</em>\n\n另一行' },
      { id: 'inner-list', type: 'list', items: [{ id: 'inner-item', inlines: [
        { id: 'inner-text', type: 'text', text: '<b>項目</b>' }, { id: 'latex', type: 'formula', latex, display: 'display' },
      ] }] },
      { id: 'table-suffix', type: 'paragraph', text: '表中後文' },
    ] }]] },
    { id: 'final', type: 'paragraph', text: '表格之外的文字' },
  ] };
  const envelope = await encryptJson(dataKey, `cornell-note:${id}`, document);
  expect((await page.request.put(`/api/notes/${id}`, {
    headers: ownerHeaders, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 0 },
  })).ok()).toBe(true);
  await courseButton(page, name).click();

  const { filename, markdown } = await exportMarkdown(page);
  expect(filename).toBe(`${name}.md`);
  expect(markdown).toContain('- 清單前文\n\n  | 表中資料 |\n  | --- |\n  | 另一列 |\n\n  清單後文');
  expect(markdown).toMatch(/<table>.*<td>.*&lt;em&gt;表中前文 &amp; 字面標籤&lt;\/em&gt;&#10;&#10;另一行.*<ul><li>.*&lt;b&gt;項目&lt;\/b&gt;.*<pre><code class="language-latex">\\text\{&lt;&amp;&gt;\}<\/code><\/pre>.*<\/li><\/ul>.*表中後文.*<\/td>.*<\/table>\n\n表格之外的文字\n\n## 卡片/);
  expect(markdown).not.toMatch(/<em>|<b>|<script|<iframe|src=|href=/);
});

test('讀取、解密或組檔失敗都不下載部分檔案，問題排除後可重試', async ({ page }) => {
  const course = '匯出重試課程';
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  const courseId = await createCourse(page, course);
  await courseButton(page, course).click();
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '筆記標題' }).fill('可讀的已存筆記');
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  const open = page.getByRole('button', { name: '開啟 Cornell 筆記 可讀的已存筆記' });
  await expect(open).toBeVisible();

  let downloads = 0;
  page.on('download', () => { downloads += 1; });
  const button = page.getByRole('button', { name: '匯出 Markdown', exact: true });
  const alert = page.getByRole('alert').filter({ hasText: '無法匯出完整的課程 Markdown' });
  const expectFailedExport = async () => {
    await button.click();
    await expect(alert).toBeVisible();
    await expect(button).toBeEnabled();
    expect(downloads).toBe(0);
  };

  await page.route(`**/api/courses/${courseId}/snapshot`, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await expectFailedExport();

  const unreadable = `/api/notes/${randomUUID()}`;
  const stored = await page.request.put(unreadable, {
    headers: ownerHeaders, data: { ...opaqueEnvelope(1), courseId, courseVersion: 1, baseVersion: 0 },
  });
  expect(stored.status()).toBe(200);
  await expectFailedExport();
  const removed = await page.request.delete(unreadable, { headers: ownerHeaders, data: { baseVersion: 1, courseVersion: 1 } });
  expect(removed.status()).toBe(204);

  await page.evaluate(() => {
    const createObjectURL = URL.createObjectURL;
    URL.createObjectURL = () => {
      URL.createObjectURL = createObjectURL;
      throw new Error('fixture failed to create a download');
    };
  });
  await expectFailedExport();

  const { markdown } = await exportMarkdown(page);
  expect(markdown).toContain('### 可讀的已存筆記');
  expect(downloads).toBe(1);
  await expect(alert).toHaveCount(0);
  await expect(open).toBeVisible();
  await expect(page.getByRole('button', { name: '標為已畢業' })).toBeVisible();
});
