import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import fixture from '../harness/fixture.json' with { type: 'json' };

export const ownerHeaders = { Authorization: `Bearer ${fixture.token}` };

export function opaqueEnvelope(byte: number) {
  return {
    format: 1,
    nonce: Buffer.alloc(12, byte).toString('base64url'),
    ciphertext: Buffer.alloc(32, byte + 1).toString('base64url'),
  };
}

export async function createOpaqueCourse(request: APIRequestContext) {
  const id = randomUUID();
  const response = await request.put(`/api/courses/${id}`, {
    headers: ownerHeaders, data: { baseVersion: 0, envelope: opaqueEnvelope(1) },
  });
  expect(response.status()).toBe(201);
  return id;
}

export async function createCourse(page: Page, name: string) {
  const creation = page.waitForResponse((response) => response.url().includes('/api/courses/') && response.status() === 201);
  await page.getByRole('textbox', { name: '課名', exact: true }).fill(name);
  await page.getByRole('button', { name: '建立課程' }).click();
  const { id } = await (await creation).json();
  return String(id);
}

export function courseButton(page: Page, name: string) {
  return page.getByRole('button', { name: `開啟課程 ${name}`, exact: true });
}

export async function enterTestCourse(page: Page, name = '測試課程') {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
  await expect(page.getByRole('region', { name: '學習中', exact: true })).toBeVisible();
  const open = courseButton(page, name);
  if (await open.count() === 0) await createCourse(page, name);
  await open.click();
}

export async function exportMarkdown(page: Page) {
  const button = page.getByRole('button', { name: '匯出 Markdown', exact: true });
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  return { filename: download.suggestedFilename(), markdown: await readFile(await download.path(), 'utf8') };
}
