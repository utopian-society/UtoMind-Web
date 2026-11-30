import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { encryptJson, importContentKeys } from '../../../web/src/lib/content-crypto';
import { fixtureD1 } from '../../harness/d1';
import { createOpaqueCourse, enterTestCourse } from '../course-support';
import {
  acceptCards, cardReply, completeNewVersion, decryptFixtureCard, deleteOpenNote, evaluateReply,
  fixtureKey, fixtureTime, openSavedNote, ownerAt, promptRequestId, promptRowAlias, secondDevice, startCardGeneration,
  startNote, watchAcceptance, watchCardEdit,
} from './support';

export function registerCardLibrary() {
  test('卡片歸入來源筆記的課程，刪除來源後仍能在原課程及全域卡庫讀取', async ({ page }) => {
    const firstCourse = '數學';
    const secondCourse = '統計';
    const now = Date.UTC(2000, 0, 2, 12);
    const headers = ownerAt(now);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));

    const first = await startCardGeneration(page, firstCourse);
    const [firstId] = await acceptCards(page, first.requestId, [{ front: '數學卡片內容', sources: [first.rowAlias] }]);
    const { courseId } = await (await page.request.get(`/api/notes/${first.noteId}`, { headers })).json();
    const rated = await page.request.post(`/api/cards/${firstId}/review`, {
      headers, data: { contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'good' },
    });
    expect(rated.status()).toBe(200);
    const schedule = await rated.json();
    await deleteOpenNote(page);
    await expect(page.getByRole('heading', { name: firstCourse, exact: true })).toBeVisible();

    const second = await startCardGeneration(page, secondCourse);
    const [secondId] = await acceptCards(page, second.requestId, [{ front: '統計卡片內容', sources: [second.rowAlias] }]);
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '課程卡片', exact: true }).click();
    const card = (id: string) => page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    await expect(card(secondId)).toContainText('統計卡片內容');
    await expect(card(firstId)).toHaveCount(0);

    await enterTestCourse(page, firstCourse);
    await page.getByRole('button', { name: '課程卡片', exact: true }).click();
    await expect(card(firstId)).toContainText('來源筆記已刪除');
    await expect(card(secondId)).toHaveCount(0);
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '卡庫', exact: true }).click();
    await expect(card(firstId)).toContainText(`課程：${firstCourse}`);
    await expect(card(secondId)).toContainText(`課程：${secondCourse}`);

    const saved = await page.request.get(`/api/cards?courseId=${courseId}`, { headers });
    expect((await saved.json()).cards).toEqual([expect.objectContaining({ ...schedule, courseId, contentVersion: 1 })]);
  });

  test('未完成筆記只提醒引用已改動筆記列的卡，小結及多處引用也獨立比較', async ({ page }) => {
    await startNote(page);
    const first = page.getByRole('group', { name: '筆記列 1' });
    await first.getByRole('textbox', { name: '提示題' }).fill('第一列提示');
    await page.getByRole('button', { name: '新增筆記列' }).click();
    const second = page.getByRole('group', { name: '筆記列 2' });
    await second.getByRole('textbox', { name: '提示題' }).fill('第二列提示');
    await page.getByRole('button', { name: '確認提示題' }).click();
    await first.getByRole('textbox', { name: '回想作答', exact: true }).fill('第一列答案');
    const secondRecall = second.getByRole('textbox', { name: '回想作答', exact: true });
    await secondRecall.fill('第二列答案');
    await page.getByRole('button', { name: '確認作答' }).click();
    await page.getByRole('button', { name: '確認核對' }).click();
    await page.getByRole('textbox', { name: '全篇小結' }).fill('本篇小結');
    const note = page.waitForResponse((response) =>
      new URL(response.url()).pathname.startsWith('/api/notes/') && response.request().method() === 'PUT' && response.ok());
    await page.getByRole('button', { name: '確認完成' }).click();
    await page.getByRole('button', { name: '產生純文字提示詞' }).click();
    await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/第二列答案/);
    const { id: noteId } = await (await note).json();
    const firstSource = { id: await promptRowAlias(page, 0), quote: '第一列答案' };
    const secondSource = { id: await promptRowAlias(page, 1), quote: '第二列答案' };
    const summarySource = { id: 'summary', quote: '本篇小結' };
    const fronts = ['只引用第一列', '只引用第二列', '引用第二列和小結', '只引用小結'];
    await acceptCards(page, await promptRequestId(page), [
      { front: fronts[0], sources: [firstSource] },
      { front: fronts[1], sources: [secondSource] },
      { front: fronts[2], sources: [secondSource, summarySource] },
      { front: fronts[3], sources: [summarySource] },
    ]);

    const back = page.getByRole('button', { name: /返回筆記列表/ });
    const openLibrary = page.getByRole('button', { name: '卡庫' });
    const reminder = (front: string) => page.getByRole('article', { name: /卡片/ })
      .filter({ hasText: front }).getByText('卡片更新提醒', { exact: true });
    await page.getByRole('button', { name: '闔書回想', exact: true }).click();
    await secondRecall.fill('');
    await expect(page.getByRole('button', { name: '確認作答' })).toBeDisabled();
    await back.click();
    await openLibrary.click();
    await expect(reminder(fronts[1])).toBeVisible();
    await expect(reminder(fronts[2])).toBeVisible();
    await expect(reminder(fronts[0])).toHaveCount(0);
    await expect(reminder(fronts[3])).toHaveCount(0);

    await back.click();
    await page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` }).click();
    await secondRecall.fill('第二列答案');
    await page.getByRole('button', { name: '確認作答' }).click();
    await page.getByRole('button', { name: '確認核對' }).click();
    await page.getByRole('textbox', { name: '全篇小結' }).fill('本篇小結變更');
    await back.click();
    await openLibrary.click();
    await expect(reminder(fronts[2])).toBeVisible();
    await expect(reminder(fronts[3])).toBeVisible();
    await expect(reminder(fronts[0])).toHaveCount(0);
    await expect(reminder(fronts[1])).toHaveCount(0);
  });

  test('開啟卡庫及逐張保留不同來源的卡，只讀取整冊密文快照', async ({ page }) => {
    const first = await startCardGeneration(page);
    const [firstId] = await acceptCards(page, first.requestId, [{ front: '第一份筆記的卡', sources: [first.rowAlias] }]);
    const second = await startCardGeneration(page);
    const [secondId] = await acceptCards(page, second.requestId, [{ front: '第二份筆記的卡', sources: ['summary'] }]);
    expect(first.noteId).not.toBe(second.noteId);

    const back = page.getByRole('button', { name: /返回筆記列表/ });
    await completeNewVersion(page, '第二份筆記的小結已變動');
    await back.click();
    await openSavedNote(page, first.noteId);
    await page.getByRole('button', { name: '闔書回想', exact: true }).click();
    await page.getByRole('textbox', { name: '回想作答', exact: true }).fill('第一份筆記的作答已變動');
    await back.click();
    await expect(page.getByRole('button', { name: `開啟 Cornell 筆記 ${first.noteId.slice(0, 8)}` })).toBeVisible();

    const requests: string[] = [];
    page.on('request', (request) => {
      const { pathname, search } = new URL(request.url());
      if (pathname.startsWith('/api/notes/') || pathname.startsWith('/api/cards')) {
        requests.push(`${request.method()} ${pathname}${search}`);
      }
    });
    await page.getByRole('button', { name: '卡庫' }).click();
    const keepButtons = [firstId, secondId].map((id) => page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` })
      .getByRole('button', { name: '保留原卡' }));
    for (const keep of keepButtons) await expect(keep).toBeVisible();
    for (const keep of keepButtons) {
      await keep.click();
      await expect(keep).toHaveCount(0);
    }
    expect(requests).toEqual([
      'GET /api/cards',
      'GET /api/notes/snapshot',
      `PATCH /api/cards/${firstId}`,
      'GET /api/notes/snapshot',
      `PATCH /api/cards/${secondId}`,
      'GET /api/notes/snapshot',
    ]);
  });

  test('保留原卡只確認這次勘誤變動且不改進度，來源再變仍提醒', async ({ page }) => {
    const { noteId, rowId, rowAlias, requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const front = '保留這張私密卡片';
    const [id] = await acceptCards(page, requestId, [{ front, sources: [rowAlias] }]);
    const path = `/api/cards/${id}`;
    const headers = ownerAt(now);
    const rated = await page.request.post(`${path}/review`, { headers, data: { contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'good' } });
    expect(rated.ok()).toBe(true);
    const schedule = await rated.json();
    const before = await page.request.get('/api/cards', { headers });
    const original = (await before.json()).cards.find((card: { id: string }) => card.id === id);
    const originalDocument = await decryptFixtureCard(page, id, original.envelope);

    await page.getByRole('button', { name: '核對', exact: true }).click();
    const recall = page.getByRole('textbox', { name: '回想作答', exact: true });
    await recall.focus();
    await recall.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(8, 10));
    await page.getByRole('button', { name: '標記所選字詞' }).click();
    await page.getByRole('textbox', { name: '更正文字' }).fill('十二');
    await page.getByRole('button', { name: '闔書回想', exact: true }).click();
    await recall.fill('這是第一次無法定位的原作答');
    await page.getByRole('button', { name: '確認作答' }).click();
    await expect(page.getByText('找不到勘誤對應的原文。請重新選取或移除。')).toBeVisible();

    const back = page.getByRole('button', { name: /返回筆記列表/ });
    const openLibrary = page.getByRole('button', { name: '卡庫' });
    const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    const reminder = card.getByText('卡片更新提醒', { exact: true });
    await back.click();
    await openLibrary.click();
    await expect(reminder).toBeVisible();
    const keep = card.getByRole('button', { name: '保留原卡' });
    await expect(keep).toBeVisible();
    const kept = watchCardEdit(page, id);
    await keep.click();
    const response = await kept;
    expect(response.ok()).toBe(true);
    expect(await response.json()).toMatchObject({ ...schedule, contentVersion: 2 });
    await expect(reminder).toHaveCount(0);
    await expect(card).toContainText(front);

    const body = response.request().postDataJSON();
    expect(body).toEqual({ baseVersion: 1, courseVersion: 1, envelope: {
      format: 1, nonce: expect.any(String), ciphertext: expect.any(String),
    } });
    const checked = await decryptFixtureCard(page, id, body.envelope);
    expect(checked).toEqual({ ...originalDocument, source: { ...originalDocument.source, references: [{
      id: rowId, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    }] } });
    expect(checked.source.references[0].fingerprint).not.toBe(originalDocument.source.references[0].fingerprint);
    const dump = fixtureD1(`SELECT * FROM cards WHERE id = '${id}'`);
    const stored = JSON.parse(dump)[0].results[0];
    expect(JSON.parse(stored.envelope)).toEqual(body.envelope);
    const publicData = response.request().url() + response.request().postData() + dump;
    for (const value of [noteId, rowId, front, checked.source.references[0].fingerprint]) {
      expect(publicData).not.toContain(value);
    }

    await back.click();
    await openLibrary.click();
    await expect(card).toContainText(front);
    await expect(reminder).toHaveCount(0);
    await back.click();
    await page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` }).click();
    await page.getByRole('button', { name: '闔書回想', exact: true }).click();
    await recall.fill('第二次變動，勘誤仍然無法定位');
    await back.click();
    await openLibrary.click();
    await expect(reminder).toBeVisible();
  });

  test('接近 256 KiB 的原卡可反覆保留，來源引用與雙面及進度維持原樣', async ({ page }) => {
    const { noteId, requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const front = '近上限卡片';
    await evaluateReply(page, cardReply(requestId, ['summary'], front, 'a'.repeat(196_132)));
    const accepted = watchAcceptance(page);
    await page.getByRole('article', { name: '候選卡片 1' }).getByRole('button', { name: '認收' }).click();
    const creation = await accepted;
    expect(creation.status()).toBe(201);
    const { id } = await creation.json();
    const { courseId, courseVersion, ...acceptance } = creation.request().postDataJSON();
    const creationBytes = Buffer.byteLength(JSON.stringify(acceptance));
    expect(creationBytes).toBeGreaterThan(262_130);
    expect(creationBytes).toBeLessThanOrEqual(262_144);
    const originalEnvelope = acceptance.envelope;
    const original = await decryptFixtureCard(page, id, originalEnvelope);
    await expect(page.getByRole('article', { name: '候選卡片 1' })).toHaveCount(0);
    const rated = await page.request.post(`/api/cards/${id}/review`, {
      headers: ownerAt(now), data: { contentVersion: 1, scheduleVersion: 0, courseVersion, rating: 'good' },
    });
    expect(rated.ok()).toBe(true);
    const schedule = await rated.json();

    const back = page.getByRole('button', { name: /返回筆記列表/ });
    const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    const openNote = page.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` });
    for (const [index, summary] of ['改過的小結', '', '乘法表示等量相加。'].entries()) {
      if (index > 0) await openNote.click();
      await page.getByRole('textbox', { name: '全篇小結' }).fill(summary);
      await back.click();
      await page.getByRole('button', { name: '卡庫' }).click();
      const keep = card.getByRole('button', { name: '保留原卡' });
      const kept = watchCardEdit(page, id);
      await keep.click();
      const response = await kept;
      const editBytes = Buffer.byteLength(response.request().postData()!);
      expect(response.status(), `認收 ${creationBytes} 位元組，保留 ${editBytes} 位元組`).toBe(200);
      expect(await response.json()).toEqual({ ...schedule, courseId, courseVersion, courseStatus: 'active', contentVersion: index + 2 });
      const { envelope } = response.request().postDataJSON();
      expect(envelope.ciphertext.length).toBeLessThanOrEqual(originalEnvelope.ciphertext.length);
      const updated = await decryptFixtureCard(page, id, envelope);
      expect(updated).toEqual({ ...original, source: { ...original.source, references: [
        { id: 'summary', fingerprint: updated.source.references[0].fingerprint },
      ] } });
      await expect(keep).toHaveCount(0);
      await back.click();
    }
  });

  test('舊卡片讀取已確認的指紋與缺失引用，下次儲存只寫入單一指紋', async ({ page }) => {
    const { rowId, rowAlias, requestId } = await startCardGeneration(page);
    const front = '已有舊格式確認記錄的卡片';
    const accepted = watchAcceptance(page, 201);
    const [id] = await acceptCards(page, requestId, [{ front, sources: [rowAlias, 'summary'] }]);
    const original = await decryptFixtureCard(page, id, (await accepted).request().postDataJSON().envelope);
    const [row, summary] = original.source.references;
    const oldFingerprint = `${row.fingerprint[0] === '0' ? '1' : '0'}${row.fingerprint.slice(1)}`;
    const legacy = { ...original, source: { ...original.source, references: [
      { id: rowId, fingerprint: oldFingerprint, checkedFingerprint: row.fingerprint },
      { ...summary, checkedFingerprint: null },
    ] } };
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(await fixtureKey(page), 'base64'), nonce);
    cipher.setAAD(Buffer.from(`UtoMind JSON v1\0card:${id}`));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(legacy), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    const seeded = await page.request.patch(`/api/cards/${id}`, {
      headers: ownerAt(Date.UTC(2000, 0, 2, 12)),
      data: { baseVersion: 1, courseVersion: 1, envelope: { format: 1, nonce: nonce.toString('base64url'), ciphertext: ciphertext.toString('base64url') } },
    });
    expect(seeded.status()).toBe(200);

    await page.getByRole('textbox', { name: '全篇小結' }).fill('');
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '卡庫' }).click();
    const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    await expect(card.getByText(front, { exact: true })).toBeVisible();
    await expect(card.getByText('卡片更新提醒', { exact: true })).toHaveCount(0);
    await expect(card.getByText(/暫時無法核對來源/)).toHaveCount(0);

    await card.getByRole('button', { name: '手動改卡' }).click();
    const saving = watchCardEdit(page, id);
    await card.getByRole('button', { name: '儲存卡片' }).click();
    const saved = await saving;
    expect(saved.status()).toBe(200);
    const updated = await decryptFixtureCard(page, id, saved.request().postDataJSON().envelope);
    expect(updated).toEqual({ ...original, source: { ...original.source, references: [
      row, { id: 'summary', fingerprint: expect.any(String) },
    ] } });
    await expect(card.getByRole('button', { name: '手動改卡' })).toBeEnabled();
  });

  test('認收到上限的舊卡仍有空間回寫版本及進度重設欄位', async ({ request }) => {
    const id = randomUUID();
    const now = Date.UTC(2000, 0, 2, 12);
    const headers = ownerAt(now);
    const path = `/api/cards/${id}`;
    const { dataKey } = await importContentKeys(randomBytes(32));
    const legacy = {
      schemaVersion: 1,
      front: [{ id: 'front', type: 'paragraph', text: '編輯大小上限' }],
      back: [{ id: 'back', type: 'paragraph', text: '' }],
      source: { noteId: randomUUID(), version: 1, references: [{ id: 'summary', fingerprint: 'a'.repeat(64) }] },
    };
    const ciphertextLimit = 262_068;
    // Unpadded base64url of the UTF-8 JSON and the 16-byte GCM tag.
    legacy.back[0].text = 'a'.repeat(ciphertextLimit * 3 / 4 - 16 - Buffer.byteLength(JSON.stringify(legacy)));
    const envelope = await encryptJson(dataKey, `card:${id}`, legacy);
    expect(envelope.ciphertext).toHaveLength(ciphertextLimit);
    expect(Buffer.byteLength(JSON.stringify({ baseVersion: 1, envelope }))).toBe(256 * 1024 + 8);

    const courseId = await createOpaqueCourse(request);
    try {
      const snapshot = await request.get(`/api/notes/snapshot?courseId=${courseId}`, { headers });
      expect(snapshot.status()).toBe(200);
      const { notebookGeneration } = await snapshot.json();
      // The shared fixture may already have a multi-digit clock. Use the compact
      // legacy acceptance metadata only for the PUT, then restore the clock.
      fixtureD1('UPDATE notebook_clock SET generation = 0 WHERE singleton = 1');
      try {
        const accepted = await request.put(path, { headers, data: { envelope, notebookGeneration: 0, courseId, courseVersion: 1 } });
        expect(accepted.status()).toBe(201);
      } finally {
        fixtureD1(`UPDATE notebook_clock SET generation = ${notebookGeneration} WHERE singleton = 1`);
      }

      for (let baseVersion = 1; baseVersion <= 10; baseVersion += 1) {
        const response = await request.patch(path, { headers, data: { baseVersion, courseVersion: 1, envelope } });
        expect(response.status(), `內容底稿版本 ${baseVersion}`).toBe(200);
      }

      const reset = await request.patch(path, { headers, data: { baseVersion: 11, courseVersion: 1, envelope, resetScheduleVersion: 0 } });
      expect(reset.status()).toBe(200);
      expect(await reset.json()).toMatchObject({ id, contentVersion: 12, scheduleVersion: 1, lastReviewedAt: null, dueAt: now });

      // Maximum-width metadata still reaches the version checks.
      const maxVersions = {
        baseVersion: Number.MAX_SAFE_INTEGER - 1, courseVersion: Number.MAX_SAFE_INTEGER, envelope,
        notebookGeneration: Number.MAX_SAFE_INTEGER, resetScheduleVersion: Number.MAX_SAFE_INTEGER - 1,
      };
      const stale = await request.patch(path, { headers, data: maxVersions });
      expect(stale.status()).toBe(409);
      expect(await stale.json()).toEqual({ error: 'notebook_changed' });
      const padded = await request.patch(path, {
        headers: { ...headers, 'Content-Type': 'application/json' }, data: `${JSON.stringify(maxVersions)} `,
      });
      expect(padded.status()).toBe(413);

      legacy.back[0].text += 'a';
      const tooLarge = await encryptJson(dataKey, `card:${id}`, legacy);
      expect(tooLarge.ciphertext).toHaveLength(ciphertextLimit + 2);
      const rejected = await request.patch(path, { headers, data: { baseVersion: 12, courseVersion: 1, envelope: tooLarge } });
      expect(rejected.status()).toBe(413);
    } finally {
      fixtureD1(`DELETE FROM cards WHERE id = '${id}'; DELETE FROM courses WHERE id = '${courseId}'`);
    }
  });

  test('手動改卡可保留併發複習或重設，同張卡的舊底稿不會覆蓋新版', async ({ page }) => {
    const { requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const [id] = await acceptCards(page, requestId, [{ front: '請手動改寫這張卡片', sources: ['summary'] }]);
    const path = `/api/cards/${id}`;
    const rate = (reviewedAt: number, versions: { contentVersion: number; scheduleVersion: number }) => page.request.post(`${path}/review`, {
      headers: ownerAt(reviewedAt), data: { ...versions, courseVersion: 1, rating: 'again' },
    });
    await page.getByRole('textbox', { name: '全篇小結' }).fill('變更後仍未確認完成的小結');
    await expect(page.getByText('未完成', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /返回筆記列表/ }).click();
    await page.getByRole('button', { name: '卡庫' }).click();
    const card = page.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
    const reminder = card.getByText('卡片更新提醒', { exact: true });
    const answer = card.getByRole('textbox', { name: '背面', exact: true });
    const edit = async (text: string) => {
      await card.getByRole('button', { name: '手動改卡' }).click();
      await card.getByRole('button', { name: '編輯雙面' }).click();
      await answer.fill(text);
    };
    const submit = async () => {
      const writing = watchCardEdit(page, id);
      await card.getByRole('button', { name: '儲存卡片' }).click();
      return writing;
    };

    await expect(reminder).toBeVisible();
    await expect(card.getByRole('button', { name: '手動改卡' })).toBeEnabled();
    await edit('手動修過的答案');
    await expect(card.getByRole('radio', { name: '保留複習進度' })).toBeChecked();
    const firstRating = await rate(now, { contentVersion: 1, scheduleVersion: 0 });
    expect(firstRating.ok()).toBe(true);
    const firstSchedule = await firstRating.json();
    const saved = await submit();
    expect(await saved.json()).toMatchObject({ ...firstSchedule, contentVersion: 2 });
    await expect(card.getByText('手動修過的答案', { exact: true })).toBeVisible();
    await expect(reminder).toHaveCount(0);

    const obsolete = await page.request.patch(path, { headers: ownerAt(now), data: saved.request().postDataJSON() });
    expect(obsolete.status()).toBe(409);
    expect(await obsolete.json()).toEqual({ error: 'card_changed' });

    await edit('重設後要複習的答案');
    const reset = card.getByRole('radio', { name: '重設複習進度' });
    await reset.check();
    const anotherRating = await rate(firstSchedule.dueAt, { contentVersion: 2, scheduleVersion: 1 });
    expect(anotherRating.ok()).toBe(true);
    const latestSchedule = await anotherRating.json();
    const resetAt = firstSchedule.dueAt + 123;
    await page.context().setExtraHTTPHeaders(fixtureTime(resetAt));
    const conflictingReset = await submit();
    expect(conflictingReset.status()).toBe(409);
    await expect(answer).toHaveValue('重設後要複習的答案');
    const stored = await page.request.get('/api/cards', { headers: ownerAt(resetAt) });
    expect((await stored.json()).cards).toContainEqual(expect.objectContaining({
      ...latestSchedule, contentVersion: 2, envelope: saved.request().postDataJSON().envelope,
    }));

    await card.getByRole('button', { name: '取消編輯' }).click();
    await page.getByRole('button', { name: '重新整理卡庫' }).click();
    await edit('重設後要複習的答案');
    await reset.check();
    const restarted = await submit();
    expect(await restarted.json()).toMatchObject({
      id, contentVersion: 3, scheduleVersion: 3, lastReviewedAt: null, dueAt: resetAt,
    });
    await expect(card.getByText('可首次複習')).toBeVisible();
    await expect(card.getByText('重設後要複習的答案', { exact: true })).toBeVisible();
    expect((await rate(resetAt, { contentVersion: 3, scheduleVersion: 2 })).status()).toBe(409);
    const firstAfterReset = await rate(resetAt, { contentVersion: 3, scheduleVersion: 3 });
    expect(await firstAfterReset.json()).toEqual({ id, scheduleVersion: 4, lastReviewedAt: resetAt, dueAt: resetAt + 60_000 });
  });

  test('比對版本後刪除筆記會阻擋舊來源與舊草稿，已認收的卡片和進度仍在', async ({ page, browser }) => {
    const { noteId, rowAlias, requestId } = await startCardGeneration(page);
    const now = Date.UTC(2000, 0, 2, 12);
    await page.context().setExtraHTTPHeaders(fixtureTime(now));
    const headers = ownerAt(now);
    const [id] = await acceptCards(page, requestId, [{ front: '來源刪除後仍可複習', sources: [rowAlias] }]);
    const rated = await page.request.post(`/api/cards/${id}/review`, { headers, data: { contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'good' } });
    expect(rated.ok()).toBe(true);
    const schedule = await rated.json();

    const notePath = `/api/notes/${noteId}`;
    const other = await secondDevice(browser, page);
    try {
      const device = await other.newPage();
      await openSavedNote(device, noteId);
      const remove = device.getByRole('button', { name: '刪除筆記', exact: true });
      await expect(remove).toBeEnabled();
      device.once('dialog', (dialog) => dialog.dismiss());
      await remove.click();
      await expect(device.getByText('已完成', { exact: true })).toBeVisible();

      await completeNewVersion(page, '刪除前最後完成的版本');
      const watchDeletion = () => device.waitForResponse((response) =>
        new URL(response.url()).pathname === notePath && response.request().method() === 'DELETE');
      const stale = watchDeletion();
      await deleteOpenNote(device);
      expect((await stale).status()).toBe(409);
      await expect(device.getByRole('alert')).toContainText('筆記已變更');

      await device.getByRole('button', { name: /返回筆記列表/ }).click();
      const open = device.getByRole('button', { name: `開啟 Cornell 筆記 ${noteId.slice(0, 8)}` });
      await open.click();
      await expect(device.getByRole('textbox', { name: '全篇小結' })).toHaveValue('刪除前最後完成的版本');
      await page.getByRole('button', { name: '產生純文字提示詞' }).click();
      await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/刪除前最後完成的版本/);
      const oldReply = cardReply(await promptRequestId(page), [await promptRowAlias(page)]);

      const deleting = watchDeletion();
      await deleteOpenNote(device);
      expect((await deleting).status()).toBe(204);
      await expect(device.getByRole('button', { name: '建立 Cornell 筆記' })).toBeVisible();
      await expect(open).toHaveCount(0);
      await evaluateReply(page, oldReply);
      await expect(page.getByRole('alert')).toContainText('來源筆記已變更、刪除或不再是已完成版本');
      await page.getByRole('textbox', { name: '全篇小結' }).fill('另一裝置還沒送出的草稿');
      await expect(page.getByRole('status')).toContainText('未儲存草稿仍在這裡');
      expect((await page.request.get(notePath, { headers })).status()).toBe(404);

      await device.route('**/api/notes/snapshot', (route) => route.fulfill({ status: 503 }), { times: 1 });
      await device.getByRole('button', { name: '卡庫' }).click();
      const card = device.getByRole('article', { name: `卡片 ${id.slice(0, 8)}` });
      await expect(card.getByText(/暫時無法核對來源/)).toBeVisible();
      await expect(card.getByRole('button', { name: '保留原卡' })).toHaveCount(0);
      await device.getByRole('button', { name: '重新整理卡庫' }).click();
      await expect(card.getByText(/來源筆記已刪除/)).toBeVisible();
      await expect(card.getByText('來源刪除後仍可複習')).toBeVisible();
      const stored = await device.request.get('/api/cards', { headers });
      expect((await stored.json()).cards).toContainEqual(expect.objectContaining({ ...schedule, contentVersion: 1 }));
      await card.getByRole('button', { name: '保留原卡' }).click();
      await expect(card.getByText('卡片更新提醒', { exact: true })).toHaveCount(0);
    } finally {
      await other.close();
    }
  });
}
