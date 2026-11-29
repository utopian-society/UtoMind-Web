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

test('筆記的課程歸屬不可省略或搬移，密文搜尋候選依課程篩選', async ({ request }) => {
  const [courseId, otherId] = await Promise.all([createOpaqueCourse(request), createOpaqueCourse(request)]);
  const id = randomUUID();
  const path = `/api/notes/${id}`;
  const envelope = opaqueEnvelope(3);
  expect((await request.put(path, { headers, data: envelope })).status()).toBe(400);
  expect((await request.put(path, { headers, data: { ...envelope, courseId: randomUUID() } })).status()).toBe(409);
  const written = await request.put(path, { headers, data: { ...envelope, courseId, searchIndex: 'f'.repeat(4096) } });
  expect(written.status()).toBe(200);
  expect(await written.json()).toEqual({ id, courseId, version: 1 });
  expect((await request.put(path, { headers, data: { ...opaqueEnvelope(4), courseId: otherId } })).status()).toBe(409);

  const expected = { id, courseId, version: 1, envelope };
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
