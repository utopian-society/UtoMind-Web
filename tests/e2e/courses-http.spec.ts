import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createOpaqueCourse, opaqueEnvelope, ownerHeaders as headers } from './course-support';

test('可建立空課程與更名，Worker 只接受密文及有效的課程底稿版本', async ({ request }) => {
  const id = randomUUID();
  const path = `/api/courses/${id}`;
  const envelope = opaqueEnvelope(1);

  expect((await request.get('/api/courses')).status()).toBe(401);
  expect((await request.put(path, { headers, data: { baseVersion: 0, envelope, name: '明文課名' } })).status()).toBe(400);
  const created = await request.put(path, { headers, data: { baseVersion: 0, envelope } });
  expect(created.status()).toBe(201);
  expect(await created.json()).toEqual({ id, version: 1, status: 'active', envelope });

  const renamedEnvelope = opaqueEnvelope(2);
  const renamed = await request.put(path, { headers, data: { baseVersion: 1, envelope: renamedEnvelope } });
  expect(renamed.status()).toBe(200);
  const latest = { id, version: 2, status: 'active', envelope: renamedEnvelope };
  expect(await renamed.json()).toEqual(latest);
  const stale = await request.put(path, { headers, data: { baseVersion: 1, envelope } });
  expect(stale.status()).toBe(409);

  const list = await request.get('/api/courses', { headers });
  expect(list.status()).toBe(200);
  expect(list.headers()['cache-control']).toBe('no-store');
  expect((await list.json()).courses).toContainEqual(latest);
});

test('畢業與恢復學習各推進一次課程版本，舊版本不能再次提交', async ({ request }) => {
  const id = await createOpaqueCourse(request);
  const path = `/api/courses/${id}`;
  const graduate = { baseVersion: 1, status: 'graduated' };
  expect((await request.patch(path, { data: graduate })).status()).toBe(401);
  const graduated = await request.patch(path, { headers, data: graduate });
  expect(graduated.status()).toBe(200);
  expect(await graduated.json()).toEqual({ id, version: 2, status: 'graduated', envelope: opaqueEnvelope(1) });
  expect((await request.patch(path, { headers, data: graduate })).status()).toBe(409);
  expect((await request.patch(path, { headers, data: { ...graduate, baseVersion: 2 } })).status()).toBe(409);
  expect((await request.put(path, { headers, data: { baseVersion: 2, envelope: opaqueEnvelope(2) } })).status()).toBe(409);

  const restored = await request.patch(path, { headers, data: { baseVersion: 2, status: 'active' } });
  expect(restored.status()).toBe(200);
  expect(await restored.json()).toEqual({ id, version: 3, status: 'active', envelope: opaqueEnvelope(1) });
});

test('筆記仍可讀取及搜尋，但畢業或恢復前的草稿及刪除請求一律拒絕', async ({ request }) => {
  const courseId = await createOpaqueCourse(request);
  const coursePath = `/api/courses/${courseId}`;
  const id = randomUUID();
  const notePath = `/api/notes/${id}`;
  const envelope = opaqueEnvelope(1);
  const draft = { ...opaqueEnvelope(2), courseId, searchIndex: '0'.repeat(4096) };
  const putNote = (path: string, courseVersion: number) => request.put(path, {
    headers, data: { ...draft, courseVersion, baseVersion: path === notePath ? 1 : 0 },
  });
  const deleteNote = (courseVersion: number) => request.delete(notePath, {
    headers, data: { baseVersion: 1, courseVersion },
  });

  const saved = await request.put(notePath, {
    headers, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 0, searchIndex: 'f'.repeat(4096) },
  });
  expect(saved.status()).toBe(200);
  const graduate = await request.patch(coursePath, { headers, data: { baseVersion: 1, status: 'graduated' } });
  expect(graduate.status()).toBe(200);
  const expected = { id, version: 1, courseId, courseVersion: 2, courseStatus: 'graduated', envelope };
  expect(await (await request.get(notePath, { headers })).json()).toEqual(expected);

  const newPath = `/api/notes/${randomUUID()}`;
  for (const version of [1, 2]) {
    expect((await putNote(notePath, version)).status()).toBe(409);
    expect((await putNote(newPath, version)).status()).toBe(409);
    expect((await deleteNote(version)).status()).toBe(409);
  }
  const search = await request.post('/api/notes/search', { headers, data: { positions: [1], courseId } });
  expect((await search.json()).notes).toEqual([expected]);

  const restored = await request.patch(coursePath, { headers, data: { baseVersion: 2, status: 'active' } });
  expect(restored.status()).toBe(200);
  expect((await putNote(notePath, 1)).status()).toBe(409);
  expect((await putNote(newPath, 1)).status()).toBe(409);
  expect((await deleteNote(1)).status()).toBe(409);
  expect((await request.get(newPath, { headers })).status()).toBe(404);
  expect(await (await request.get(notePath, { headers })).json()).toEqual({
    ...expected, courseVersion: 3, courseStatus: 'active',
  });
  expect(await (await putNote(notePath, 3)).json()).toEqual({ id, version: 2, courseId });
});

test('筆記的課程歸屬不可省略或搬移，密文搜尋候選依課程篩選', async ({ request }) => {
  const [courseId, otherId] = await Promise.all([createOpaqueCourse(request), createOpaqueCourse(request)]);
  const id = randomUUID();
  const path = `/api/notes/${id}`;
  const envelope = opaqueEnvelope(3);
  expect((await request.put(path, { headers, data: envelope })).status()).toBe(400);
  expect((await request.put(path, { headers, data: { ...envelope, courseId: randomUUID(), courseVersion: 1, baseVersion: 0 } })).status()).toBe(409);
  const written = await request.put(path, { headers, data: { ...envelope, courseId, courseVersion: 1, baseVersion: 0, searchIndex: 'f'.repeat(4096) } });
  expect(written.status()).toBe(200);
  expect(await written.json()).toEqual({ id, courseId, version: 1 });
  expect((await request.put(path, { headers, data: { ...opaqueEnvelope(4), courseId: otherId, courseVersion: 1, baseVersion: 1 } })).status()).toBe(409);

  const expected = { id, courseId, version: 1, courseVersion: 1, courseStatus: 'active', envelope };
  expect(await (await request.get(path, { headers })).json()).toEqual(expected);
  const otherSnapshot = await request.get(`/api/notes/snapshot?courseId=${otherId}`, { headers });
  expect((await otherSnapshot.json()).notes).toEqual([]);
  for (const scope of [courseId, otherId, undefined]) {
    const search = await request.post('/api/notes/search', { headers, data: { positions: [1], courseId: scope } });
    expect(search.status()).toBe(200);
    const { notes } = await search.json();
    if (scope === otherId) expect(notes).toEqual([]);
    else expect(notes).toContainEqual(expected);
  }
});

test('沒有舊資料時，遷移請求不建立未分類課程', async ({ request }) => {
  const id = randomUUID();
  const migration = await request.post('/api/courses/migrate', { headers, data: { id, envelope: opaqueEnvelope(1) } });
  expect(migration.status()).toBe(204);
  const list = await request.get('/api/courses', { headers });
  expect(await list.json()).toMatchObject({ hasLegacyContent: false });
  expect((await list.json()).courses).not.toContainEqual(expect.objectContaining({ id }));
});
