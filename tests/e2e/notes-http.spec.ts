import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createOpaqueCourse, opaqueEnvelope, ownerHeaders } from './course-support';

test('已驗證的擁有者可儲存並讀取獨立筆記的最新版', async ({ request }) => {
  const courseId = await createOpaqueCourse(request);
  const id = randomUUID();
  const url = `/api/notes/${id}`;

  const initial = await request.put(url, { headers: ownerHeaders, data: { ...opaqueEnvelope(1), courseId, courseVersion: 1, baseVersion: 0 } });
  expect(initial.status()).toBe(200);
  expect(await initial.json()).toEqual({ id, version: 1, courseId });

  const envelope = opaqueEnvelope(2);
  const updated = await request.put(url, { headers: ownerHeaders, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 1 } });
  expect(updated.status()).toBe(200);
  expect(await updated.json()).toEqual({ id, version: 2, courseId });

  const reopened = await request.get(url, { headers: ownerHeaders });
  expect(reopened.status()).toBe(200);
  expect(await reopened.json()).toEqual({ id, version: 2, courseId, courseVersion: 1, courseStatus: 'active', envelope });

  const list = await request.get('/api/notes', { headers: ownerHeaders });
  expect(list.status()).toBe(200);
  expect((await list.json()).notes).toContainEqual({ id, version: 2, courseId });
});

test('同一底稿的併發寫入只提交一次；舊課程版本和不存在的底稿都不能儲存', async ({ request }) => {
  const courseId = await createOpaqueCourse(request);
  const id = randomUUID();
  const write = (target: string, baseVersion: number, envelope: ReturnType<typeof opaqueEnvelope>) =>
    request.put(`/api/notes/${target}`, { headers: ownerHeaders, data: { ...envelope, courseId, courseVersion: 1, baseVersion } });
  expect((await write(randomUUID(), 1, opaqueEnvelope(1))).status()).toBe(409);
  expect((await write(id, 0, opaqueEnvelope(1))).status()).toBe(200);
  expect((await write(id, 0, opaqueEnvelope(2))).status()).toBe(409);

  const edits = [opaqueEnvelope(3), opaqueEnvelope(4)];
  const responses = await Promise.all(edits.map((envelope) => write(id, 1, envelope)));
  expect(responses.map((response) => response.status()).sort()).toEqual([200, 409]);
  const winner = edits[responses.findIndex((response) => response.ok())];
  expect((await request.put(`/api/courses/${courseId}`, {
    headers: ownerHeaders, data: { envelope: opaqueEnvelope(2), baseVersion: 1 },
  })).status()).toBe(200);
  expect((await write(id, 2, opaqueEnvelope(5))).status()).toBe(409);
  expect(await (await request.get(`/api/notes/${id}`, { headers: ownerHeaders })).json())
    .toMatchObject({ id, version: 2, envelope: winner, courseVersion: 2 });
});

test('整冊快照包含密文及版本守衛，筆記更新和刪除後反映最新狀態', async ({ request }) => {
  const courseId = await createOpaqueCourse(request);
  const first = randomUUID();
  const second = randomUUID();
  const firstEnvelope = opaqueEnvelope(1);
  const secondEnvelope = opaqueEnvelope(2);
  const course = { courseId, courseVersion: 1 };
  expect((await request.put(`/api/notes/${first}`, { headers: ownerHeaders, data: { ...firstEnvelope, ...course, baseVersion: 0 } })).ok()).toBe(true);
  expect((await request.put(`/api/notes/${second}`, { headers: ownerHeaders, data: { ...secondEnvelope, ...course, baseVersion: 0 } })).ok()).toBe(true);

  const path = '/api/notes/snapshot';
  const initial = await request.get(path, { headers: ownerHeaders });
  expect(initial.status()).toBe(200);
  expect(initial.headers()['cache-control']).toBe('no-store');
  const before = await initial.json();
  expect(before).toEqual({ notebookGeneration: expect.any(Number), notes: expect.arrayContaining([
    { id: first, version: 1, ...course, courseStatus: 'active', envelope: firstEnvelope },
    { id: second, version: 1, ...course, courseStatus: 'active', envelope: secondEnvelope },
  ]) });

  const updatedEnvelope = opaqueEnvelope(3);
  expect((await request.put(`/api/notes/${first}`, { headers: ownerHeaders, data: { ...updatedEnvelope, ...course, baseVersion: 1 } })).ok()).toBe(true);
  expect((await request.delete(`/api/notes/${second}`, { headers: ownerHeaders, data: { baseVersion: 1, courseVersion: 1 } })).status()).toBe(204);
  const latest = await request.get(path, { headers: ownerHeaders });
  expect(latest.status()).toBe(200);
  const after = await latest.json();
  expect(after.notebookGeneration).toBeGreaterThanOrEqual(before.notebookGeneration + 2);
  expect(after.notes).toContainEqual({ id: first, version: 2, ...course, courseStatus: 'active', envelope: updatedEnvelope });
  expect(after.notes).not.toContainEqual(expect.objectContaining({ id: second }));
});

test('沒有有效擁有者身分時不能列出、搜尋、讀取或覆寫已存筆記', async ({ request }) => {
  const courseId = await createOpaqueCourse(request);
  const id = randomUUID();
  const path = `/api/notes/${id}`;
  const original = opaqueEnvelope(1);
  expect((await request.put(path, { headers: ownerHeaders, data: { ...original, courseId, courseVersion: 1, baseVersion: 0 } })).status()).toBe(200);

  const invalidHeaders: Record<string, string>[] = [{}, { Authorization: 'Bearer invalid-fixture-token' }];
  for (const headers of invalidHeaders) {
    expect((await request.get('/api/notes', { headers })).status()).toBe(401);
    expect((await request.get('/api/notes/snapshot', { headers })).status()).toBe(401);
    expect((await request.post('/api/notes/search', { headers, data: { positions: [1] } })).status()).toBe(401);
    expect((await request.get(path, { headers })).status()).toBe(401);
    expect((await request.put(path, { headers, data: { ...opaqueEnvelope(2), courseId, courseVersion: 1, baseVersion: 1 } })).status()).toBe(401);
  }

  const stored = await request.get(path, { headers: ownerHeaders });
  expect(await stored.json()).toEqual({ id, version: 1, courseId, courseVersion: 1, courseStatus: 'active', envelope: original });
});

test('Worker 拒絕含非密文欄位的寫入，已存版本保持原樣', async ({ request }) => {
  const courseId = await createOpaqueCourse(request);
  const id = randomUUID();
  const path = `/api/notes/${id}`;
  const original = opaqueEnvelope(1);
  expect((await request.put(path, { headers: ownerHeaders, data: { ...original, courseId, courseVersion: 1, baseVersion: 0 } })).status()).toBe(200);

  const invalidWrite = await request.put(path, {
    headers: ownerHeaders,
    data: { ...opaqueEnvelope(2), courseId, courseVersion: 1, baseVersion: 1, summary: 'fixture-only plaintext' },
  });
  expect(invalidWrite.status()).toBe(400);
  expect(await invalidWrite.json()).toEqual({ error: 'invalid_envelope' });

  const stored = await request.get(path, { headers: ownerHeaders });
  expect(await stored.json()).toEqual({ id, version: 1, courseId, courseVersion: 1, courseStatus: 'active', envelope: original });
});
