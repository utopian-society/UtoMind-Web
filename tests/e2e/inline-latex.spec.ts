import { createHash, randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { changedCardReferences } from '../../web/src/lib/card-source-check';
import { createCardRepository } from '../../web/src/lib/cards';
import { encryptJson, importContentKeys } from '../../web/src/lib/content-crypto';
import { newCornellNote } from '../../web/src/lib/cornell';
import { getComparableQuestionContent } from '../../web/src/lib/cornell-review';
import { createNoteRepository } from '../../web/src/lib/notes';
import { fixtureD1 } from '../harness/d1';
import { cardReply, evaluateReply, fixtureKey, promptRequestId, promptRowAlias } from './cards/support';
import { courseButton, createCourse, enterTestCourse, exportMarkdown, ownerHeaders } from './course-support';

function oldFingerprint(content: unknown): string {
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

async function insertAt(page: Page, input: Locator, offset: number, source: string) {
  await input.focus();
  await input.evaluate((element: HTMLTextAreaElement, position) => element.setSelectionRange(position, position), offset);
  const toolbar = page.getByRole('group', { name: '內容工具列' });
  await toolbar.getByRole('button', { name: '插入 LaTeX' }).click();
  await toolbar.getByRole('button', { name: '空白公式' }).click();
  const latex = page.getByRole('textbox', { name: /· LaTeX/ }).filter({ visible: true });
  await expect(latex).toBeFocused();
  await latex.fill(source);
  await page.getByRole('button', { name: '完成公式編輯' }).click();
}

test('Cornell 段落在字前、字中及字後插入公式，重開仍保留原式與段落順序', async ({ page }) => {
  await enterTestCourse(page, '行內公式課程');
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '筆記標題' }).fill('游標公式');
  const cue = page.getByRole('textbox', { name: '提示題', exact: true });
  const ending = '<em>後文</em>';
  await cue.fill(`前文$普通文字$${ending}`);
  await insertAt(page, cue, 0, 'a^2');
  await expect(cue).toHaveValue('');
  const remainder = page.getByRole('textbox', { name: '提示題 · 文字段 2', exact: true });
  await insertAt(page, remainder, '前文$普通文字$'.length, String.raw`\frac{21}{34}`);
  const end = page.getByRole('textbox', { name: '提示題 · 文字段 3', exact: true });
  await insertAt(page, end, ending.length, 'c^2');

  const formulas = page.getByRole('button', { name: '編輯公式', exact: true });
  const paragraph = page.locator('[data-content-block-type="paragraph"]');
  await expect(paragraph).toHaveCount(1);
  await expect(paragraph.getByRole('button', { name: '編輯公式' })).toHaveCount(3);
  await formulas.nth(1).click();
  await page.getByRole('combobox', { name: '公式顯示方式' }).selectOption({ label: '獨佔一行' });
  await page.getByRole('button', { name: '完成公式編輯' }).click();
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  const search = page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' });
  await search.fill(String.raw`\frac{21}{34}`);
  await page.getByRole('button', { name: '搜尋', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('找到 1 份 Cornell 筆記。');
  const open = page.getByRole('button', { name: '開啟 Cornell 筆記 游標公式' });
  await expect(open).toBeVisible();
  const { markdown } = await exportMarkdown(page);
  expect(markdown).toContain(String.raw`<code class="language-latex">a^2</code>前文$普通文字$<pre><code class="language-latex">\frac{21}{34}</code></pre>&lt;em&gt;後文&lt;/em&gt;<code class="language-latex">c^2</code>`);
  await open.click();
  await expect(formulas).toHaveCount(3);
  await expect(remainder).toHaveValue('前文$普通文字$');
  await expect(end).toHaveValue(ending);
  await expect(page.locator('math[display="block"] mfrac')).toHaveText('2134');
  await expect(page.locator('math:not([display="block"])')).toHaveCount(2);
  await expect(paragraph.locator('.katex-html')).toHaveCount(3);
  await formulas.nth(1).click();
  await expect(page.getByRole('textbox', { name: /· LaTeX/ })).toHaveValue(String.raw`\frac{21}{34}`);
});

test('公式留在原清單項目及儲存格內，匯出保留兩種顯示方式', async ({ page }) => {
  await enterTestCourse(page, '容器公式課程');
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  await page.getByRole('textbox', { name: '筆記標題' }).fill('項目與儲存格');
  const cue = page.getByRole('textbox', { name: '提示題', exact: true });
  await cue.fill('公式在什麼位置？');
  const toolbar = page.getByRole('group', { name: '內容工具列' });
  await toolbar.getByRole('button', { name: '插入清單' }).click();
  await cue.focus();
  await toolbar.getByRole('button', { name: '插入表格' }).click();
  const item = page.getByRole('list', { name: /提示題 · 清單/ }).getByRole('listitem');
  const cell = page.getByRole('table', { name: /提示題 · 表格/ }).getByRole('cell').first();
  const itemText = item.getByRole('textbox', { name: '清單項目 1', exact: true });
  const cellText = cell.getByRole('textbox', { name: '第 1 列第 1 欄', exact: true });
  await itemText.fill('甲乙');
  await insertAt(page, itemText, 1, 'x^2');
  await cellText.fill('天地');
  await insertAt(page, cellText, 1, 'y^2');
  await cell.getByRole('button', { name: '編輯公式' }).click();
  await page.getByRole('combobox', { name: '公式顯示方式' }).selectOption({ label: '獨佔一行' });
  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  const { markdown } = await exportMarkdown(page);
  expect(markdown).toMatch(/[-*] 甲`\s*x\^2\s*`乙/);
  expect(markdown).toContain('天<pre><code class="language-latex">y^2</code></pre>地');

  await page.getByRole('button', { name: '開啟 Cornell 筆記 項目與儲存格' }).click();
  await expect(item.locator('math:not([display="block"])')).toHaveCount(1);
  await expect(cell.locator('math[display="block"]')).toHaveCount(1);
  await expect(itemText).toHaveValue('甲');
  await expect(cellText).toHaveValue('天');
  await expect(cell.getByRole('textbox', { name: '第 1 列第 1 欄 · 文字段 2' })).toHaveValue('地');
});

test('等值轉換保留舊筆記確認及來源指紋；切換公式顯示只提醒引用該列的卡', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  const courseName = '舊公式相容課程';
  const courseId = await createCourse(page, courseName);
  try {
    const course = { courseId, courseVersion: 1 };
    const keys = await importContentKeys(Buffer.from(await fixtureKey(page), 'base64'));
    const request = (path: string, init?: RequestInit) => fetch(new URL(path, page.url()), {
      ...init, headers: { ...init?.headers, ...ownerHeaders },
    });
    const notes = createNoteRepository(keys, request);
    const cards = createCardRepository(keys.dataKey, request);
    const noteId = randomUUID();
    const rowId = randomUUID();
    const original = String.raw`\sqrt{16}=5`;
    const replacement = String.raw`\sqrt{16}=4`;
    const formula = { id: 'root-formula', type: 'formula', latex: original } as const;
    const cue = { type: 'paragraph', text: '十六的平方根是多少？' } as const;
    const summary = [{ type: 'paragraph', text: '平方根小結' }] as const;
    const evidence = { id: rowId, cue: [cue], recall: [{ type: 'formula', latex: replacement }], supplements: [] };
    const confirmation = `${randomUUID()}:${oldFingerprint({ rows: [evidence], summary })}`;
    const record = {
      schemaVersion: 4, title: '舊公式筆記', name: '', step: 'summary', confirmation,
      rows: [{ id: rowId, cue: [{ id: 'cue', ...cue }], recall: [formula], corrections: [{
        id: randomUUID(), selection: { id: formula.id, type: 'formula', source: original }, text: replacement,
      }] }],
      summary: [{ id: 'summary', ...summary[0] }],
    };
    const envelope = await encryptJson(keys.dataKey, `cornell-note:${noteId}`, record);
    const saved = await page.request.put(`/api/notes/${noteId}`, { headers: ownerHeaders, data: { ...envelope, ...course, baseVersion: 0 } });
    expect(saved.ok()).toBe(true);

    const { notebookGeneration } = await notes.snapshot();
    const rowCardId = randomUUID();
    const summaryCardId = randomUUID();
    for (const [id, referenceId, reference] of [[rowCardId, rowId, evidence], [summaryCardId, 'summary', summary]] as const) {
      const { scheduleVersion } = await cards.create(id, {
        schemaVersion: 1,
        front: [{ id: 'front', type: 'paragraph', text: '原卡題目' }],
        back: [{ id: 'back', type: 'paragraph', text: '原卡答案' }],
        source: { noteId, version: 1, references: [{ id: referenceId, fingerprint: oldFingerprint(reference) }] },
      }, notebookGeneration, course);
      const reviewed = await page.request.post(`/api/cards/${id}/review`, {
        headers: ownerHeaders,
        data: { contentVersion: 1, scheduleVersion, courseVersion: course.courseVersion, rating: 'good' },
      });
      expect(reviewed.ok()).toBe(true);
    }
    const originalCards = await cards.list(courseId);

    await courseButton(page, courseName).click();
    const open = page.getByRole('button', { name: '開啟 Cornell 筆記 舊公式筆記' });
    const back = page.getByRole('button', { name: /返回筆記列表/ });
    await open.click();
    await expect(page.getByText('已完成', { exact: true })).toBeVisible();
    await expect(page.locator('math[display="block"]').first()).toContainText('5');
    await back.click();

    const legacy = await notes.load(noteId);
    expect(legacy.document.confirmation).toBe(confirmation);
    expect(legacy.document.rows).toEqual(record.rows);
    const row = legacy.document.rows[0];
    await notes.save(noteId, { ...legacy.document, rows: [{ ...row, recall: [{
      id: 'paragraph', type: 'paragraph', inlines: [{ ...formula, display: 'display' }],
    }] }] }, legacy, legacy.version);
    expect((await notes.load(noteId)).document.confirmation).toBe(confirmation);

    const courseCards = page.getByRole('button', { name: '課程卡片', exact: true });
    const card = (id: string) => page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    const reminder = (id: string) => card(id).getByText('卡片更新提醒', { exact: true });
    await courseCards.click();
    await expect(card(rowCardId)).toContainText('原卡答案');
    await expect(card(summaryCardId)).toContainText('原卡答案');
    await expect(reminder(rowCardId)).toHaveCount(0);
    await expect(reminder(summaryCardId)).toHaveCount(0);
    await back.click();

    await open.click();
    await page.getByRole('button', { name: '闔書回想', exact: true }).click();
    await page.getByRole('button', { name: '編輯公式', exact: true }).click();
    await page.getByRole('combobox', { name: '公式顯示方式' }).selectOption({ label: '行內' });
    await page.getByRole('button', { name: '確認作答' }).click();
    await expect(page.getByRole('textbox', { name: '更正公式（LaTeX）' })).toHaveValue(replacement);
    await page.getByRole('button', { name: '確認核對' }).click();
    await expect(page.getByText('未完成', { exact: true })).toBeVisible();
    await back.click();

    const changed = await notes.load(noteId);
    expect(changed.document.confirmation).toBeNull();
    expect(changed.document.rows[0]).toMatchObject({
      recall: [{ inlines: [{ ...formula, display: 'inline' }] }], corrections: record.rows[0].corrections,
    });
    await courseCards.click();
    await expect(reminder(rowCardId)).toBeVisible();
    await expect(reminder(summaryCardId)).toHaveCount(0);
    const rewrite = card(rowCardId).getByRole('button', { name: '請 AI 建議改寫' });
    await expect(rewrite).toHaveCount(0);
    expect(await cards.list(courseId)).toEqual(originalCards);
    await back.click();

    await open.click();
    await page.getByRole('button', { name: '確認完成' }).click();
    await expect(page.getByText('已完成', { exact: true })).toBeVisible();
    await back.click();
    await courseCards.click();
    await rewrite.click();
    await page.getByRole('button', { name: '產生純文字提示詞' }).click();
    const prompt = await page.getByRole('textbox', { name: '純文字提示詞' }).inputValue();
    expect(JSON.parse(prompt.split('\n出題依據：\n')[1]).rows[0].recall).toEqual([
      { type: 'paragraph', inlines: [{ type: 'formula', latex: replacement, display: 'inline' }] },
    ]);
    const requestId = await promptRequestId(page);
    const alias = await promptRowAlias(page);
    await evaluateReply(page, cardReply(requestId, [{ id: alias, quote: original }]));
    await expect(page.getByText(/AI 回覆的格式或來源引用不符合要求/)).toBeVisible();
    await evaluateReply(page, cardReply(requestId, [{ id: alias, quote: replacement }]));
    await expect(page.getByRole('button', { name: '採用改寫', exact: true })).toBeVisible();
  } finally {
    // The course deletion trigger also removes its cards and their review queue entries.
    fixtureD1(`DELETE FROM courses WHERE id = '${courseId}'`);
  }
});

test('等值轉換不重新提醒已保留原卡但仍有失效勘誤的來源', async () => {
  const formula = { id: 'formula', type: 'formula', latex: 'x^2' } as const;
  const note = newCornellNote();
  const legacyRow = {
    ...note.rows[0], recall: [formula],
    corrections: [{ id: randomUUID(), selection: { id: formula.id, type: 'formula', source: 'x' }, text: 'x^3' }],
  } as const;
  const reference = { id: legacyRow.id, fingerprint: oldFingerprint({ id: legacyRow.id, unresolved: legacyRow }) };
  const converted = { ...note, rows: [{ ...legacyRow, recall: [{
    id: 'paragraph', type: 'paragraph', inlines: [{ ...formula, display: 'display' }],
  }] }] } as const;
  await expect(changedCardReferences(getComparableQuestionContent(converted), [reference])).resolves.toBeNull();
});
