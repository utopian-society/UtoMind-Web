import { execFileSync } from 'node:child_process';
import { createDecipheriv, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, type Request } from '@playwright/test';
import fixture from '../harness/fixture.json' with { type: 'json' };

test('加密往返的 Worker 請求、D1 與日誌沒有筆記或資料金鑰明文', async ({ page }) => {
  const requests: Request[] = [];
  page.on('request', (request) => requests.push(request));

  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();

  const marker = randomUUID();
  const cue = `提示題 ${marker}-cue`;
  const recall = `回想作答 ${marker}-recall`;
  const summary = `全篇小結 ${marker}-summary`;
  const saving = page.waitForResponse((response) =>
    response.url().includes('/api/notes/') && response.request().method() === 'PUT' && response.ok(),
  );
  await page.getByRole('textbox', { name: '提示題' }).fill(cue);
  await page.getByRole('textbox', { name: '回想作答' }).fill(recall);
  await page.getByRole('textbox', { name: '全篇小結' }).fill(summary);
  await expect(page.getByRole('status')).toHaveText('已儲存 · 版本 1');

  const write = await saving;
  const { id, version } = await write.json();
  const envelope = write.request().postDataJSON();
  expect(Object.keys(envelope).sort()).toEqual(['ciphertext', 'format', 'nonce']);
  expect(envelope.format).toBe(1);

  const keyBase64 = await page.evaluate((slot) => sessionStorage.getItem(slot), fixture.keySlot);
  const key = Buffer.from(keyBase64 ?? '', 'base64');
  expect(key.length).toBe(32);

  // A separate implementation confirms these bytes really are AES-GCM, not encoded plaintext.
  const cipherBytes = Buffer.from(envelope.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64url'));
  decipher.setAAD(Buffer.from(`UtoMind JSON v1\0cornell-note:${id}`));
  decipher.setAuthTag(cipherBytes.subarray(-16));
  const document = JSON.parse(Buffer.concat([decipher.update(cipherBytes.subarray(0, -16)), decipher.final()]).toString('utf8'));
  expect(document).toMatchObject({ schemaVersion: 1, rows: [{ cue, recall }], summary });

  await page.getByRole('button', { name: /返回筆記列表/ }).click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` }).click();
  await expect(page.getByRole('textbox', { name: '全篇小結' })).toHaveValue(summary);

  // D1 and log inspection verify a required privacy property of the live local Worker.
  const dump = execFileSync('wrangler', [
    'd1', 'execute', 'DB', '--local', '--config', 'tests/harness/wrangler.toml',
    '--persist-to', process.env.UTOMIND_FIXTURE_STATE!, '--json', '--command', 'SELECT * FROM notes',
  ], { encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  const rows: { id: string; version: number; envelope: string }[] = JSON.parse(dump)[0].results;
  const stored = rows.find((row) => row.id === id);
  expect(stored?.version).toBe(version);
  expect(JSON.parse(stored!.envelope)).toEqual(envelope);

  const readLog = () => stripVTControlCharacters(readFileSync(process.env.UTOMIND_FIXTURE_LOG!, 'utf8'));
  const path = `/api/notes/${id}`;
  await expect.poll(() => ['GET', 'PUT'].every((method) => readLog().includes(`${method} ${path} 200`))).toBe(true);

  const network = await Promise.all(requests.map(async (request) => Buffer.concat([
    Buffer.from(`${request.url()}\n${JSON.stringify(await request.allHeaders())}\n`),
    request.postDataBuffer() ?? Buffer.alloc(0),
  ])));
  const needles = [marker, key, key.toString('base64'), key.toString('base64url'), key.toString('hex'), JSON.stringify([...key])];
  for (const [surface, bytes] of Object.entries({ network: Buffer.concat(network), d1: Buffer.from(dump), logs: Buffer.from(readLog()) })) {
    const found = needles.some((needle) => bytes.includes(needle));
    expect(found, `${surface} 不應含筆記或資料金鑰`).toBe(false);
  }
});
