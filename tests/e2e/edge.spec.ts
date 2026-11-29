import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import fixture from '../harness/fixture.json' with { type: 'json' };

test.use({ baseURL: `http://127.0.0.1:${process.env.UTOMIND_EDGE_PORT ?? '8788'}` });

test('正式入口未登入時鎖住筆記，測試憑證也不能讀寫', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  await expect(page.getByText('登入並解鎖後才能讀寫筆記。')).toBeVisible();
  await expect(page.getByRole('button', { name: '建立 Cornell 筆記' })).toHaveCount(0);
  await expect(page.getByRole('searchbox', { name: '搜尋 Cornell 筆記' })).toHaveCount(0);
  expect(await page.evaluate((slot) => sessionStorage.getItem(slot), fixture.keySlot)).toBeNull();
  await expect(page.getByRole('button', { name: '卡庫' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '今日複習' })).toHaveCount(0);

  const headers = { Authorization: `Bearer ${fixture.token}` };
  const path = `/api/notes/${randomUUID()}`;
  expect((await request.get('/api/courses', { headers })).status()).toBe(401);
  expect((await request.post('/api/courses/migrate', { headers, data: {} })).status()).toBe(401);
  expect((await request.put(`/api/courses/${randomUUID()}`, { headers, data: {} })).status()).toBe(401);
  expect((await request.get('/api/notes', { headers })).status()).toBe(401);
  expect((await request.get('/api/notes/snapshot', { headers })).status()).toBe(401);
  expect((await request.get(path, { headers })).status()).toBe(401);
  expect((await request.put(path, { headers, data: {} })).status()).toBe(401);
  expect((await request.delete(path, { headers, data: { baseVersion: 1 } })).status()).toBe(401);
  expect((await request.post('/api/notes/search', { headers, data: { positions: [1] } })).status()).toBe(401);
  expect((await request.get('/api/cards', { headers })).status()).toBe(401);
  expect((await request.put(`/api/cards/${randomUUID()}`, { headers, data: {} })).status()).toBe(401);
  expect((await request.patch(`/api/cards/${randomUUID()}`, { headers, data: {} })).status()).toBe(401);
  expect((await request.get('/api/cards/due', { headers })).status()).toBe(401);
  expect((await request.head('/api/ai-relay/models', { headers })).status()).toBe(401);
  expect((await request.post('/api/ai-relay/completions', { headers, data: {} })).status()).toBe(401);
  expect((await request.post('/api/ai-settings/consent', { headers, data: {} })).status()).toBe(401);
  expect((await request.post(`/api/cards/${randomUUID()}/review`, {
    headers, data: { contentVersion: 1, scheduleVersion: 0, rating: 'again' },
  })).status()).toBe(401);
});
