import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { fixtureD1 } from '../harness/d1';
import { ownerAt } from './cards/support';

test('Worker 依到期時間和卡片 ID 分批，限制卡片數與大小並排除大量畢業卡', async ({ request }) => {
  const now = Date.UTC(2000, 0, 1);
  const active = randomUUID();
  const graduated = randomUUID();
  const id = (index: number) => `${active.slice(0, -5)}${String(index).padStart(5, '0')}`;
  const envelope = JSON.stringify({ format: 1, nonce: 'A'.repeat(16), ciphertext: 'A'.repeat(22) });
  const largeCiphertext = 'A'.repeat(262_000);
  fixtureD1(`INSERT INTO courses (id, status, version, envelope) VALUES
    ('${active}', 'active', 1, '${envelope}'), ('${graduated}', 'graduated', 1, '${envelope}');
    WITH RECURSIVE sample(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM sample WHERE n < 9993)
    INSERT INTO cards (id, envelope, due_at, course_id)
    SELECT '${graduated.slice(0, -5)}' || printf('%05d', n), '${envelope}', ${now - 1}, '${graduated}' FROM sample;
    INSERT INTO cards (id, envelope, due_at, course_id) VALUES
    ${[6, 2, 7, 5, 4, 3, 1].map((index) => `('${id(index)}', '${envelope}', ${index === 7 ? now - 1 : now}, '${active}')`).join(', ')};
    UPDATE cards SET envelope = json_set(envelope, '$.ciphertext', replace(hex(zeroblob(131000)), '0', 'A'))
      WHERE id IN ('${id(7)}', '${id(1)}');`);

  try {
    async function readBatch() {
      const response = await request.get('/api/cards/due', { headers: ownerAt(now) });
      expect(response.status()).toBe(200);
      expect(response.headers()['cache-control']).toBe('no-store');
      expect((await response.body()).length).toBeLessThanOrEqual(384 * 1024);
      return response.json();
    }

    const first = await readBatch();
    expect(first.cards.map((card: { id: string }) => card.id)).toEqual([id(7)]);
    expect(first).toMatchObject({ serverNow: now, nextDueAt: null, hasMore: true });
    expect(first.cards[0].envelope).toEqual({ ...JSON.parse(envelope), ciphertext: largeCiphertext });

    const rate = async (index: number) => {
      const response = await request.post(`/api/cards/${id(index)}/review`, {
        headers: ownerAt(now), data: { contentVersion: 1, scheduleVersion: 0, courseVersion: 1, rating: 'again' },
      });
      expect(response.status()).toBe(200);
    };
    await rate(7);
    const second = await readBatch();
    expect(second).toMatchObject({ hasMore: true, nextDueAt: now + 60_000 });
    expect(second.cards.map((card: { id: string }) => card.id)).toEqual([id(1), id(2), id(3)]);
    for (const index of [1, 2, 3]) await rate(index);
    const last = await readBatch();
    expect(last.hasMore).toBe(false);
    expect(last.cards.map((card: { id: string }) => card.id)).toEqual([id(4), id(5), id(6)]);
  } finally {
    fixtureD1(`DELETE FROM cards WHERE course_id IN ('${active}', '${graduated}');
      DELETE FROM courses WHERE id IN ('${active}', '${graduated}');`);
  }
});
