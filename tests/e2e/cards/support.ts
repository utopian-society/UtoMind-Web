import { createDecipheriv } from 'node:crypto';
import { expect, type Browser, type Page, type Route } from '@playwright/test';
import fixture from '../../harness/fixture.json' with { type: 'json' };
import { enterTestCourse } from '../course-support';

export function fixtureTime(now: number) {
  return { 'X-UtoMind-Fixture-Now': String(now) };
}

export function ownerAt(now: number) {
  return { Authorization: `Bearer ${fixture.token}`, ...fixtureTime(now) };
}

export async function startNote(page: Page, courseName?: string) {
  await enterTestCourse(page, courseName);
  await page.getByRole('button', { name: '建立 Cornell 筆記' }).click();
}

export async function startCardGeneration(page: Page, courseName?: string) {
  await startNote(page, courseName);
  await page.getByRole('textbox', { name: '提示題' }).fill('倍數怎麼算？');
  await page.getByRole('button', { name: '確認提示題' }).click();
  await page.getByRole('textbox', { name: '回想作答', exact: true }).fill('3 × 4 = 12');
  await page.getByRole('button', { name: '確認作答' }).click();
  await page.getByRole('button', { name: '確認核對' }).click();
  await page.getByRole('textbox', { name: '全篇小結' }).fill('乘法表示等量相加。');
  const rowId = (await page.locator('[data-note-row-id]').getAttribute('data-note-row-id'))!;
  const saved = page.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith('/api/notes/') && response.request().method() === 'PUT' && response.ok());
  await page.getByRole('button', { name: '確認完成' }).click();
  await page.getByRole('button', { name: '產生純文字提示詞' }).click();
  await expect(page.getByRole('textbox', { name: '純文字提示詞' })).toHaveValue(/3 × 4 = 12/);
  const { id } = await (await saved).json();
  return { noteId: String(id), rowId, rowAlias: await promptRowAlias(page), requestId: await promptRequestId(page) };
}

export async function promptRequestId(page: Page) {
  const prompt = await page.getByRole('textbox', { name: '純文字提示詞' }).inputValue();
  return requestIdFromPrompt(prompt);
}

export function requestIdFromPrompt(prompt: string) {
  const match = /"requestId":"([0-9a-f-]{36})"/.exec(prompt);
  expect(match, '提示詞應要求 AI 回覆本次產卡的識別碼').not.toBeNull();
  return match![1];
}

export function rowAliasFromPrompt(prompt: string, index = 0): string {
  const evidence = JSON.parse(prompt.split('\n出題依據：\n')[1]);
  return evidence.rows[index].id;
}

export async function promptRowAlias(page: Page, index = 0) {
  return rowAliasFromPrompt(await page.getByRole('textbox', { name: '純文字提示詞' }).inputValue(), index);
}

type ReplySource = string | { id: string; quote: string };

function quotedSources(sources: ReplySource[]) {
  return sources.map((source) => typeof source === 'string'
    ? { id: source, quote: source === 'summary' ? '乘法表示等量相加。' : '3 × 4 = 12' }
    : source);
}

export function cardReply(requestId: string, sources: ReplySource[], front = '三乘四是多少？', back = '12') {
  return JSON.stringify({ requestId, cards: [{
    front: [{ type: 'paragraph', text: front }],
    back: [{ type: 'paragraph', text: back }],
    sources: quotedSources(sources),
  }] });
}

export async function evaluateReply(page: Page, reply: string) {
  await page.getByRole('textbox', { name: 'AI 回覆' }).fill(reply);
  await page.getByRole('button', { name: '驗證 AI 回覆' }).click();
}

export function fixtureKey(page: Page) {
  return page.evaluate((slot) => sessionStorage.getItem(slot)!, fixture.keySlot);
}

export async function secondDevice(browser: Browser, page: Page) {
  const origin = new URL(page.url()).origin;
  const context = await browser.newContext({ baseURL: origin });
  await context.addInitScript(({ slot, key }) => sessionStorage.setItem(slot, key),
    { slot: fixture.keySlot, key: await fixtureKey(page) });
  return context;
}

export async function openSavedNote(page: Page, id: string) {
  await enterTestCourse(page);
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${id.slice(0, 8)}` }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
}

export async function completeNewVersion(page: Page, summary: string) {
  await page.getByRole('textbox', { name: '全篇小結' }).fill(summary);
  await page.getByRole('button', { name: '確認完成' }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
}

export async function deleteOpenNote(page: Page) {
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '刪除筆記', exact: true }).click();
}

export async function holdNextCardWrite(page: Page, path = '**/api/cards/*') {
  let hold!: (route: Route) => void;
  const held = new Promise<Route>((resolve) => { hold = resolve; });
  await page.route(path, hold, { times: 1 });
  return { held };
}

export function watchAcceptance(page: Page, status?: number) {
  return page.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith('/api/cards/') && response.request().method() === 'PUT'
    && (status === undefined || response.status() === status));
}

export function watchCardEdit(page: Page, id: string) {
  return page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/cards/${id}` && response.request().method() === 'PATCH');
}

export async function decryptFixtureCard(page: Page, id: string, envelope: { nonce: string; ciphertext: string }) {
  const key = Buffer.from(await fixtureKey(page), 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64url'));
  decipher.setAAD(Buffer.from(`UtoMind JSON v1\0card:${id}`));
  decipher.setAuthTag(ciphertext.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8'));
}

export async function acceptCards(page: Page, requestId: string, drafts: { front: string; sources: ReplySource[] }[]) {
  await evaluateReply(page, JSON.stringify({ requestId, cards: drafts.map(({ front, sources }) => ({
    front: [{ type: 'paragraph', text: front }],
    back: [{ type: 'paragraph', text: '原卡答案' }],
    sources: quotedSources(sources),
  })) }));
  const ids: string[] = [];
  for (const { front } of drafts) {
    const candidate = page.getByRole('article', { name: /候選卡片/ }).filter({ hasText: front });
    const saved = watchAcceptance(page, 201);
    await candidate.getByRole('button', { name: '認收' }).click();
    const { id } = await (await saved).json();
    ids.push(id);
    await expect(candidate).toHaveCount(0);
  }
  return ids;
}
