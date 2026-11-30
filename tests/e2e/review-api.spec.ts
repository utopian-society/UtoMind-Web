import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { fixtureD1 } from '../harness/d1';
import { ownerAt } from './cards/support';

const now = Date.UTC(2000, 0, 1);
const duePath = '/api/review/due';
const envelope = { format: 1, nonce: 'A'.repeat(16), ciphertext: 'A'.repeat(22) };

function seedCard() {
  const courseId = randomUUID();
  const id = randomUUID();
  const ciphertext = JSON.stringify(envelope);
  fixtureD1(`INSERT INTO courses (id, status, version, envelope) VALUES ('${courseId}', 'active', 1, '${ciphertext}');
    INSERT INTO cards (id, envelope, due_at, course_id) VALUES ('${id}', '${ciphertext}', ${now}, '${courseId}');`);
  return {
    id, courseId,
    cleanup() {
      fixtureD1(`DELETE FROM cards WHERE id = '${id}'; DELETE FROM courses WHERE id = '${courseId}';`);
    },
  };
}

test('今日複習分批傳回到期排程，在其他到期卡之中保留有效的開卡', async ({ request }) => {
  const active = randomUUID();
  const graduated = randomUUID();
  const id = (index: number) => `${active.slice(0, -1)}${index}`;
  const ciphertext = JSON.stringify(envelope);
  const cards = [[4, now - 1], [3, now], [1, now], [5, now + 1000], [2, now], [6, now - 2]];
  fixtureD1(`INSERT INTO courses (id, status, version, envelope) VALUES
    ('${active}', 'active', 1, '${ciphertext}'), ('${graduated}', 'graduated', 1, '${ciphertext}');
    INSERT INTO cards (id, envelope, due_at, course_id) VALUES
    ${cards.map(([index, dueAt]) => `('${id(index)}', '${ciphertext}', ${dueAt}, '${index === 6 ? graduated : active}')`).join(', ')};
    UPDATE cards SET last_reviewed_at = ${now - 60_000}, schedule_version = 1,
      fsrs_stability = 0.5, fsrs_difficulty = 5, fsrs_stability_fast = 0.125 WHERE id = '${id(4)}';`);

  try {
    async function batch(query?: string) {
      const response = await request.get(query ? `${duePath}?current=${query}` : duePath, { headers: ownerAt(now) });
      expect(response.status()).toBe(200);
      expect(response.headers()['cache-control']).toBe('no-store');
      return response.json();
    }

    const metadata = (index: number) => ({
      id: id(index), dueAt: now, lastReviewedAt: null, scheduleVersion: 0,
      contentVersion: 1, courseId: active, courseVersion: 1, courseStatus: 'active', memory: null,
    });
    const first = await batch();
    expect(first).toEqual({
      cards: [{
        ...metadata(4), dueAt: now - 1, lastReviewedAt: now - 60_000, scheduleVersion: 1,
        memory: { stability: 0.5, difficulty: 5, stabilityFast: 0.125 },
      }, metadata(1), metadata(2)],
      serverNow: now, nextDueAt: now + 1000, hasMore: true, keepCurrent: false,
    });
    expect(await batch(`${id(4)}.1.1.1`)).toEqual({
      cards: [metadata(1), metadata(2), metadata(3)],
      serverNow: now, nextDueAt: now + 1000, hasMore: false, keepCurrent: true,
    });
    expect(await batch(`${id(4)}.1.0.1`)).toEqual(first);
  } finally {
    fixtureD1(`DELETE FROM cards WHERE course_id IN ('${active}', '${graduated}');
      DELETE FROM courses WHERE id IN ('${active}', '${graduated}');`);
  }
});

test('讀取開卡密文時核對卡面、排程和課程版本，恢復學習後保留原到期時間', async ({ request }) => {
  const { id, courseId, cleanup } = seedCard();
  const path = `/api/review/cards/${id}`;
  const headers = ownerAt(now);
  const read = (content: number, schedule: number, course: number) => request.get(
    `${path}?current=${id}.${content}.${schedule}.${course}`, { headers },
  );
  try {
    fixtureD1(`UPDATE cards SET envelope = json_set(envelope, '$.ciphertext', replace(hex(zeroblob(131000)), '0', 'A'))
      WHERE id = '${id}';`);
    const response = await read(1, 0, 1);
    expect(response.status()).toBe(200);
    expect(response.headers()['cache-control']).toBe('no-store');
    const face = await response.json();
    expect(face.envelope).toEqual({ ...envelope, ciphertext: 'A'.repeat(262_000) });
    const legacy = await request.get(`/api/cards?courseId=${courseId}`, { headers });
    expect(await legacy.json()).toEqual({ cards: [face] });
    for (const [content, schedule, course] of [[2, 0, 1], [1, 1, 1], [1, 0, 2]]) {
      const stale = await read(content, schedule, course);
      expect(stale.status()).toBe(409);
      expect(stale.headers()['cache-control']).toBe('no-store');
      expect(await stale.json()).toEqual({ error: 'review_unavailable' });
    }
    const wrongId = await request.get(`${path}?current=${randomUUID()}.1.0.1`, { headers });
    expect(wrongId.status()).toBe(400);

    const coursePath = `/api/courses/${courseId}`;
    const graduated = await request.patch(coursePath, { headers, data: { baseVersion: 1, status: 'graduated' } });
    expect(graduated.status()).toBe(200);
    expect((await read(1, 0, 2)).status()).toBe(409);
    const resumed = await request.patch(coursePath, { headers, data: { baseVersion: 2, status: 'active' } });
    expect(resumed.status()).toBe(200);
    expect((await read(1, 0, 2)).status()).toBe(409);
    expect(await (await read(1, 0, 3)).json()).toEqual({ ...face, courseVersion: 3, dueAt: now });
  } finally {
    cleanup();
  }
});

test('兩次複習評級只寫入一次，並以提交的時間與記憶狀態接續排程', async ({ request }) => {
  const { id, cleanup } = seedCard();
  const path = `/api/review/cards/${id}`;
  const memory = { stability: 0.5, difficulty: 5, stabilityFast: 0.125 };
  const submission = {
    contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'again',
    reviewedAt: now, dueAt: now + 60_000, memory,
  };
  const post = (data = submission) => request.post(path, { headers: ownerAt(now), data });
  try {
    const early = await post({ ...submission, reviewedAt: now - 1 });
    expect(early.status()).toBe(409);
    for (const invalid of [
      { reviewedAt: now + 1 }, { dueAt: now + 59_999 }, { scheduleVersion: 0.5 }, { rating: 'unknown' },
      { memory: { ...memory, stabilityFast: Infinity } },
    ]) {
      const response = await post({ ...submission, ...invalid });
      expect(response.status()).toBe(400);
      expect(response.headers()['cache-control']).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'invalid_review' });
    }

    const responses = await Promise.all([post(), post()]);
    expect(responses.map((response) => response.status()).sort()).toEqual([200, 409]);
    const saved = responses.find((response) => response.ok())!;
    expect(saved.headers()['cache-control']).toBe('no-store');
    expect(await saved.json()).toEqual({ id, dueAt: submission.dueAt, lastReviewedAt: now, scheduleVersion: 1 });
    expect(await responses.find((response) => response.status() === 409)!.json()).toEqual({ error: 'review_unavailable' });

    const next = await request.get(duePath, { headers: ownerAt(submission.dueAt) });
    expect(await next.json()).toMatchObject({ cards: expect.arrayContaining([
      expect.objectContaining({ id, dueAt: submission.dueAt, lastReviewedAt: now, scheduleVersion: 1, memory }),
    ]) });
    const legacy = await request.post(`/api/cards/${id}/review`, {
      headers: ownerAt(submission.dueAt), data: { contentVersion: 1, scheduleVersion: 1, courseVersion: 1, rating: 'good' },
    });
    expect(legacy.status()).toBe(200);
    expect(await legacy.json()).toMatchObject({ id, lastReviewedAt: submission.dueAt, scheduleVersion: 2 });
  } finally {
    cleanup();
  }
});
