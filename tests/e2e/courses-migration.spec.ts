import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { expect, test, type Route } from '@playwright/test';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { decryptJson, encryptJson, importContentKeys, type EncryptedEnvelope } from '../../web/src/lib/content-crypto';
import { newCornellNote } from '../../web/src/lib/cornell';
import { buildNoteIndex } from '../../web/src/lib/note-search';
import fixture from '../harness/fixture.json' with { type: 'json' };
import { fixtureKey, ownerAt, secondDevice } from './cards/support';
import { courseButton, ownerHeaders } from './course-support';

test('升級舊 D1 後遷移可重試，兩台裝置共用一門未分類課程且保留已存資料', async ({ page, browser }) => {
  // This fixture starts with the real pre-course schema in its own database.
  const server = createTestHarness({
    workers: [{ configPath: 'tests/harness/wrangler.toml', vars: { UTOMIND_FIXTURE_TOKEN: fixture.token } }],
  });
  try {
    const { url } = await server.listen();
    const { DB } = await server.getWorker().getEnv();
    const migrations = new URL('../../worker/migrations/', import.meta.url);
    async function applyMigration(name: string) {
      const sql = await readFile(new URL(name, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map((statement) => DB.prepare(statement)));
    }
    const migrationNames = (await readdir(migrations)).sort();
    for (const name of migrationNames.filter((name) => /^000[1-6]_/.test(name))) {
      await applyMigration(name);
    }

    await page.goto(url.href);
    const keys = await importContentKeys(Buffer.from(await fixtureKey(page), 'base64'));
    const noteId = randomUUID();
    const note = newCornellNote();
    const legacyNote = {
      ...note, title: '紙本複寫紀錄', name: '昨天的筆記', rows: [{
        ...note.rows[0], cue: [{ id: randomUUID(), type: 'paragraph' as const, text: '光合作用產生什麼？' }],
      }],
    };
    const originalNote = await encryptJson(keys.dataKey, `cornell-note:${noteId}`, legacyNote);
    const index = await buildNoteIndex(keys.searchKey, legacyNote);
    const cardId = randomUUID();
    const legacyCard = {
      schemaVersion: 1,
      front: [{ id: randomUUID(), type: 'paragraph', text: '已刪來源的卡片' }],
      back: [{ id: randomUUID(), type: 'paragraph', text: '仍須保留' }],
      source: { noteId: randomUUID(), version: 4, references: [{ id: 'summary', fingerprint: 'ac'.repeat(32) }] },
    };
    const originalCard = await encryptJson(keys.dataKey, `card:${cardId}`, legacyCard);
    const lastReviewedAt = Date.UTC(2000, 0, 1);
    const dueAt = Date.UTC(2000, 0, 6);
    await DB.batch([
      DB.prepare('INSERT INTO notes (id, version, envelope, search_index) VALUES (?, 7, ?, ?)')
        .bind(noteId, JSON.stringify(originalNote), index),
      DB.prepare(`INSERT INTO cards (id, envelope, due_at, last_reviewed_at, schedule_version,
        fsrs_stability, fsrs_difficulty, fsrs_stability_fast, content_version) VALUES (?, ?, ?, ?, 3, 5.5, 4.2, 0.7, 2)`)
        .bind(cardId, JSON.stringify(originalCard), dueAt, lastReviewedAt),
    ]);
    for (const name of migrationNames.filter((name) => !/^000[1-6]_/.test(name))) {
      await applyMigration(name);
    }
    await DB.prepare(`CREATE TRIGGER reject_legacy_assignment AFTER UPDATE OF course_id ON cards
      BEGIN SELECT RAISE(ABORT, 'fixture rejects assignment'); END`).run();

    const readCourses = async () => (await fetch(new URL('/api/courses', url), { headers: ownerHeaders })).json();
    expect(await readCourses()).toEqual({ courses: [], hasLegacyContent: true });
    const readDue = async () => (await fetch(new URL('/api/cards/due', url), { headers: ownerAt(dueAt) })).json();
    expect(await readDue()).toMatchObject({ cards: [], hasMore: false });
    await page.getByRole('button', { name: /知識學習/ }).click();
    await expect(page.getByRole('alert')).toContainText('無法讀取課程');
    expect(await readCourses()).toEqual({ courses: [], hasLegacyContent: true });
    await DB.prepare('DROP TRIGGER reject_legacy_assignment').run();

    const other = await secondDevice(browser, page);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    try {
      const device = await other.newPage();
      await device.goto(url.href);
      let arriving = 0;
      const raceMigration = async (route: Route) => {
        expect(route.request().postData()).not.toContain('未分類');
        if (++arriving === 2) release();
        await pending;
        await route.continue();
      };
      for (const tab of [page, device]) await tab.route('**/api/courses/migrate', raceMigration, { times: 1 });
      await Promise.all([
        page.getByRole('button', { name: '重新整理課程' }).click(),
        device.getByRole('button', { name: /知識學習/ }).click(),
      ]);
      for (const tab of [page, device]) await expect(courseButton(tab, '未分類')).toBeVisible();
    } finally {
      release();
      await other.close();
    }

    const migrated: { courses: { id: string; envelope: EncryptedEnvelope }[]; hasLegacyContent: boolean } = await readCourses();
    expect(migrated.hasLegacyContent).toBe(false);
    expect(migrated.courses).toEqual([{ id: expect.any(String), status: 'active', version: 1, envelope: expect.any(Object) }]);
    const { id: courseId, envelope } = migrated.courses[0];
    expect(await decryptJson(keys.dataKey, `course:${courseId}`, envelope)).toBe('未分類');
    const savedNote = await fetch(new URL(`/api/notes/${noteId}`, url), { headers: ownerHeaders });
    expect(await savedNote.json()).toEqual({ id: noteId, version: 7, courseId, courseVersion: 1, courseStatus: 'active', envelope: originalNote });
    expect(await readDue()).toEqual({ serverNow: dueAt, nextDueAt: null, hasMore: false, keepCurrent: false, cards: [
      { id: cardId, courseId, courseVersion: 1, courseStatus: 'active', envelope: originalCard, contentVersion: 2, scheduleVersion: 3, dueAt, lastReviewedAt },
    ] });

    await courseButton(page, '未分類').click();
    await page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' }).fill('光合');
    await page.getByRole('button', { name: '搜尋', exact: true }).click();
    await expect(page.getByRole('button', { name: '開啟 Cornell 筆記 昨天的筆記' })).toContainText('版本 7');
    await page.getByRole('button', { name: '課程卡片', exact: true }).click();
    await expect(page.getByRole('article', { name: `卡片 ${cardId.slice(0, 8)}` })).toContainText('已刪來源的卡片');
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '更改課名' }).click();
    await page.getByRole('textbox', { name: '課名', exact: true }).fill('早期課程紀錄');
    await page.getByRole('button', { name: '儲存課名' }).click();
    await expect(page.getByRole('heading', { name: '早期課程紀錄' })).toBeVisible();
    const retry = await fetch(new URL('/api/courses/migrate', url), {
      method: 'POST', headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: courseId, envelope }),
    });
    expect(retry.status).toBe(204);
    expect(await readCourses()).toEqual({ hasLegacyContent: false, courses: [
      { id: courseId, status: 'active', version: 2, envelope: expect.not.objectContaining(envelope) },
    ] });
  } finally {
    await server.close();
  }
});
