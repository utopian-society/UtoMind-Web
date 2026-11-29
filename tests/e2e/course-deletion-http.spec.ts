import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { fixtureD1 } from '../harness/d1';
import { ownerAt } from './cards/support';
import { createOpaqueCourse, opaqueEnvelope, ownerHeaders as headers } from './course-support';

async function saveNote(request: APIRequestContext, courseId: string, id = randomUUID()) {
  const response = await request.put(`/api/notes/${id}`, {
    headers,
    data: { ...opaqueEnvelope(3), courseId, courseVersion: 1, baseVersion: 0, searchIndex: 'f'.repeat(4096) },
  });
  expect(response.status()).toBe(200);
  return id;
}

async function readScope(request: APIRequestContext, courseId: string) {
  const response = await request.get(`/api/courses/${courseId}`, { headers });
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  return response.json();
}

test('筆記併發替換但數量未變時，舊確認不能刪除課程', async ({ request }) => {
  const courseId = await createOpaqueCourse(request);
  const path = `/api/courses/${courseId}`;
  const oldNoteId = await saveNote(request, courseId);
  expect((await request.get(path)).status()).toBe(401);
  const before = await readScope(request, courseId);
  expect(before).toMatchObject({ course: { id: courseId, version: 1 }, noteCount: 1, cardCount: 0 });

  expect((await request.delete(`/api/notes/${oldNoteId}`, {
    headers, data: { baseVersion: 1, courseVersion: 1 },
  })).status()).toBe(204);
  const replacement = await saveNote(request, courseId);
  expect((await request.delete(path, {
    headers, data: { baseVersion: 1, membershipVersion: before.membershipVersion },
  })).status()).toBe(409);
  expect((await request.get(`/api/notes/${replacement}`, { headers })).status()).toBe(200);

  const after = await readScope(request, courseId);
  expect(after).toMatchObject({ course: before.course, noteCount: 1, cardCount: 0 });
  expect(after.membershipVersion).not.toBe(before.membershipVersion);
  const confirmed = { baseVersion: 1, membershipVersion: after.membershipVersion };
  expect((await request.delete(path, { data: confirmed })).status()).toBe(401);
  expect((await request.patch(path, { headers, data: { baseVersion: 1, status: 'graduated' } })).status()).toBe(200);
  expect((await request.delete(path, { headers, data: confirmed })).status()).toBe(409);
  const latest = { headers, data: { ...confirmed, baseVersion: 2 } };
  const simultaneous = await Promise.all([request.delete(path, latest), request.delete(path, latest)]);
  expect(simultaneous.map((response) => response.status()).sort()).toEqual([204, 409]);
  expect((await request.get(path, { headers })).status()).toBe(404);
  expect((await request.get(`/api/notes/${replacement}`, { headers })).status()).toBe(404);
});

test('刪除確認後認收新卡，須重新確認新的卡片範圍', async ({ request }) => {
  const courseId = await createOpaqueCourse(request);
  const cardId = randomUUID();
  const path = `/api/courses/${courseId}`;
  await saveNote(request, courseId);
  const preview = await readScope(request, courseId);
  const { notebookGeneration } = await (await request.get('/api/notes/snapshot', { headers })).json();

  try {
    expect((await request.put(`/api/cards/${cardId}`, {
      headers, data: { courseId, courseVersion: 1, notebookGeneration, envelope: opaqueEnvelope(5) },
    })).status()).toBe(201);
    expect((await request.delete(path, {
      headers, data: { baseVersion: 1, membershipVersion: preview.membershipVersion },
    })).status()).toBe(409);

    const latest = await readScope(request, courseId);
    expect(latest).toMatchObject({ course: preview.course, noteCount: 1, cardCount: 1 });
    expect((await request.delete(path, {
      headers, data: { baseVersion: 1, membershipVersion: latest.membershipVersion },
    })).status()).toBe(204);
  } finally {
    fixtureD1(`DELETE FROM cards WHERE id = '${cardId}'`);
  }
});

test('課程刪除交易失敗時保留筆記索引與複習進度，成功後拒絕舊寫入且保留另一門課', async ({ request }) => {
  const [courseId, otherId] = await Promise.all([createOpaqueCourse(request), createOpaqueCourse(request)]);
  const path = `/api/courses/${courseId}`;
  const noteId = await saveNote(request, courseId);
  const sourceId = await saveNote(request, courseId);
  const otherNoteId = await saveNote(request, otherId);
  const cardId = randomUUID();
  const otherCardId = randomUUID();
  const reviewedAt = Date.UTC(2001, 0, 1);
  const now = reviewedAt + 60_000;
  const envelope = opaqueEnvelope(5);
  const notebook = async () => (await request.get('/api/notes/snapshot', { headers })).json();
  const listCards = async (id: string) => (await request.get(`/api/cards?courseId=${id}`, { headers })).json();
  const review = (id: string, time: number, scheduleVersion: number) => request.post(`/api/cards/${id}/review`, {
    headers: ownerAt(time), data: { contentVersion: 1, scheduleVersion, courseVersion: 1, rating: 'again' },
  });
  const search = async () => (await request.post('/api/notes/search', { headers, data: { positions: [1] } })).json();
  const accept = (id: string, course: string, notebookGeneration: number) => request.put(`/api/cards/${id}`, {
    headers: ownerAt(reviewedAt), data: { courseId: course, courseVersion: 1, notebookGeneration, envelope },
  });

  try {
    const { notebookGeneration } = await notebook();
    expect((await accept(cardId, courseId, notebookGeneration)).status()).toBe(201);
    expect((await accept(otherCardId, otherId, notebookGeneration)).status()).toBe(201);
    for (const id of [cardId, otherCardId]) expect((await review(id, reviewedAt, 0)).status()).toBe(200);

    // The card has its own course membership after its source is gone.
    expect((await request.delete(`/api/notes/${sourceId}`, {
      headers, data: { baseVersion: 1, courseVersion: 1 },
    })).status()).toBe(204);
    const savedCard = await listCards(courseId);
    expect(savedCard.cards).toEqual([expect.objectContaining({ id: cardId, scheduleVersion: 1, lastReviewedAt: reviewedAt })]);
    const otherCard = await listCards(otherId);
    const before = await notebook();
    const scope = await readScope(request, courseId);
    expect(scope).toMatchObject({ noteCount: 1, cardCount: 1 });
    const deletion = { baseVersion: scope.course.version, membershipVersion: scope.membershipVersion };
    const remove = () => request.delete(path, { headers, data: deletion });
    const searchIds = async () => (await search()).notes.map(({ id }: { id: string }) => id);

    const trigger = `reject_course_deletion_${cardId.replaceAll('-', '')}`;
    fixtureD1(`CREATE TRIGGER ${trigger} AFTER DELETE ON cards WHEN OLD.id = '${cardId}'
      BEGIN SELECT RAISE(ABORT, 'fixture rejects card removal'); END;`);
    try {
      expect((await remove()).status()).toBe(500);
      expect(await readScope(request, courseId)).toEqual(scope);
      expect(await notebook()).toEqual(before);
      expect(await searchIds()).toContain(noteId);
      expect(await listCards(courseId)).toEqual(savedCard);
    } finally {
      fixtureD1(`DROP TRIGGER ${trigger}`);
    }

    expect((await remove()).status()).toBe(204);
    expect((await remove()).status()).toBe(409);
    expect((await request.get(`${path}/snapshot`, { headers })).status()).toBe(404);
    expect((await (await request.get('/api/courses', { headers })).json()).courses).not.toContainEqual(expect.objectContaining({ id: courseId }));
    expect((await request.get(`/api/notes/${noteId}`, { headers })).status()).toBe(404);
    const hits = await searchIds();
    expect(hits).not.toContain(noteId);
    expect(hits).toContain(otherNoteId);
    expect(await listCards(courseId)).toEqual({ cards: [] });
    expect(await listCards(otherId)).toEqual(otherCard);
    const due = await (await request.get('/api/cards/due', { headers: ownerAt(now) })).json();
    expect(due.cards).not.toContainEqual(expect.objectContaining({ id: cardId }));
    expect(due.cards).toContainEqual(otherCard.cards[0]);

    expect((await review(cardId, now, 1)).status()).toBe(409);
    expect((await request.patch(`/api/cards/${cardId}`, {
      headers, data: { envelope, baseVersion: 1, courseVersion: 1, notebookGeneration: before.notebookGeneration },
    })).status()).toBe(409);
    expect((await accept(randomUUID(), courseId, before.notebookGeneration)).status()).toBe(409);
    const latestGeneration = (await notebook()).notebookGeneration;
    expect((await accept(randomUUID(), courseId, latestGeneration)).status()).toBe(409);
    expect((await accept(cardId, otherId, latestGeneration)).status()).toBe(409);
    for (const [rejectedCourse, baseVersion] of [[courseId, 1], [otherId, 0]] as const) {
      expect((await request.put(`/api/notes/${noteId}`, {
        headers, data: { ...envelope, courseId: rejectedCourse, courseVersion: 1, baseVersion, searchIndex: 'f'.repeat(4096) },
      })).status()).toBe(409);
    }
    expect((await request.put(path, { headers, data: { baseVersion: 0, envelope } })).status()).toBe(409);
    expect((await review(otherCardId, now, 1)).status()).toBe(200);
  } finally {
    fixtureD1(`DELETE FROM cards WHERE id IN ('${cardId}', '${otherCardId}')`);
  }
});
