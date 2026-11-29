import { execFileSync } from 'node:child_process';
import { argon2Sync, createDecipheriv, createHash, hkdfSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { expect, test, type Page, type Request, type Route } from '@playwright/test';
import { exportMarkdown } from './course-support';
import { exerciseNoteSync, exercisePanelSync, monitorSync, observeSocketClosure, syncPath } from './owner-sync';

const edgeOrigin = `http://127.0.0.1:${process.env.UTOMIND_EDGE_PORT ?? '8788'}`;
const bootstrapPath = '/api/auth/bootstrap';
const loginPath = '/api/auth/login';
const sessionPath = '/api/auth/session';
const sessionName = '__Host-utomind-session';
const thirtyDays = 30 * 24 * 60 * 60 * 1000;

test.use({ baseURL: edgeOrigin });

async function openKnowledge(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: /知識學習/ }).click();
}

function edgeD1(sql: string): string {
  const state = process.env.UTOMIND_EDGE_STATE;
  if (!state) throw new Error('Missing local edge D1 state');
  return execFileSync('wrangler', [
    'd1', 'execute', 'DB', '--local', '--persist-to', state, '--json', '--command', sql,
  ], { encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
}

function requestTo(page: Page, path: string, method: string) {
  return page.waitForResponse((response) =>
    new URL(response.url()).pathname === path && response.request().method() === method,
  );
}

function decrypt(key: Buffer, envelope: { nonce: string; ciphertext: string }, context: string) {
  const bytes = Buffer.from(envelope.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64url'));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]);
}

test('正式 App 只初始化一位擁有者，獨立裝置登入、解鎖並同步已儲存內容', async ({ page, browser, request }) => {
  test.setTimeout(60_000);
  const { OWNER_BOOTSTRAP_SECRET: bootstrap } = parseEnv(
    readFileSync(resolve(process.env.UTOMIND_E2E_DIR!, 'edge.env'), 'utf8'),
  );
  if (!bootstrap) throw new Error('Missing synthetic bootstrap credential');
  const requests: Request[] = [];
  const record = (candidate: Page) => candidate.on('request', (outbound) => requests.push(outbound));
  expect(await (await request.get(sessionPath)).json()).toEqual({ state: 'uninitialized' });
  expect((await request.get(syncPath, { headers: { Origin: edgeOrigin, Upgrade: 'websocket' } })).status()).toBe(401);
  expect((await request.post(bootstrapPath, { headers: { Origin: edgeOrigin }, data: {} })).status()).toBe(401);
  expect((await request.post(bootstrapPath, {
    headers: { Origin: 'https://unrelated.example', Authorization: `Bearer ${bootstrap}` }, data: {},
  })).status()).toBe(403);

  const otherContext = await browser.newContext({ baseURL: edgeOrigin });
  const freshContext = await browser.newContext({ baseURL: edgeOrigin });
  try {
    const other = await otherContext.newPage();
    const pages = [page, other];
    const phrases = pages.map(() => `主密語 ${randomUUID()}`);
    await Promise.all(pages.map(async (candidate, index) => {
      record(candidate);
      await openKnowledge(candidate);
      await candidate.getByLabel('初始化憑證', { exact: true }).fill(bootstrap);
      await candidate.getByLabel('主密語', { exact: true }).fill(phrases[index]);
    }));

    const replies = pages.map((candidate) => requestTo(candidate, bootstrapPath, 'POST'));
    await Promise.all(pages.map((candidate) => candidate.getByRole('button', { name: '初始化擁有者' }).click()));
    const results = await Promise.all(replies);
    expect(results.map((response) => response.status()).sort()).toEqual([201, 409]);
    const winner = results.findIndex((response) => response.status() === 201);
    const owner = pages[winner];
    const phrase = phrases[winner];
    const initialized = results[winner];
    await expect(owner.getByRole('region', { name: '學習中' })).toBeVisible();
    await expect(pages[1 - winner].getByRole('button', { name: '登入並解鎖' })).toBeVisible();
    const { parameters, envelope } = await initialized.json();
    expect(await initialized.headerValue('cache-control')).toBe('no-store');
    expect(await results[1 - winner].headerValue('set-cookie')).toBeNull();
    expect(await (await request.get(sessionPath)).json()).toEqual({ state: 'signedOut', parameters });

    const title = `跨裝置 Cornell ${randomUUID()}`;
    const course = `課程 ${randomUUID()}`;
    await owner.getByRole('textbox', { name: '課名', exact: true }).fill(course);
    await owner.getByRole('button', { name: '建立課程' }).click();
    await owner.getByRole('button', { name: `開啟課程 ${course}` }).click();
    await owner.getByRole('button', { name: '建立 Cornell 筆記' }).click();
    const pendingSave = owner.waitForResponse((response) =>
      new URL(response.url()).pathname.startsWith('/api/notes/') && response.request().method() === 'PUT' && response.ok(),
    );
    await owner.getByRole('textbox', { name: '筆記標題' }).fill(title);
    const saved = await pendingSave;
    const { id, courseId } = await saved.json();
    await expect(owner.getByRole('status')).toHaveText(/^已儲存 · 版本 \d+$/);

    expect(await freshContext.cookies()).toEqual([]);
    const fresh = await freshContext.newPage();
    const sync = await monitorSync(fresh);
    record(fresh);
    await openKnowledge(fresh);
    await expect(fresh.getByLabel('初始化憑證')).toHaveCount(0);
    const rejected = requestTo(fresh, loginPath, 'POST');
    const wrongPhrase = `錯誤主密語 ${randomUUID()}`;
    const signIn = fresh.getByRole('button', { name: '登入並解鎖' });
    await fresh.getByLabel('主密語').fill(wrongPhrase);
    await signIn.click();
    expect((await rejected).status()).toBe(401);
    await expect(fresh.getByRole('alert')).toHaveText('主密語錯誤，無法解鎖。');
    expect(await freshContext.cookies()).toEqual([]);

    const pendingLogin = requestTo(fresh, loginPath, 'POST');
    const loginStarted = Date.now();
    await fresh.getByLabel('主密語').fill(phrase);
    await signIn.click();
    const login = await pendingLogin;
    expect(login.status()).toBe(200);
    const signedIn = await login.json();
    expect(signedIn).toMatchObject({ state: 'signedIn', parameters, envelope });
    expect(signedIn.expiresAt).toBeGreaterThanOrEqual(loginStarted + thirtyDays);
    expect(signedIn.expiresAt).toBeLessThanOrEqual(Date.now() + thirtyDays);
    const openNote = async () => {
      await fresh.getByRole('button', { name: `開啟課程 ${course}` }).click();
      await fresh.getByRole('button', { name: `開啟 Cornell 筆記 ${title}` }).click();
      await expect(fresh.getByRole('textbox', { name: '筆記標題' })).toHaveValue(title);
    };
    await openNote();

    const notePath = `/api/notes/${id}`;
    const notePrivate = await exerciseNoteSync(owner, fresh, id, courseId, title, sync, edgeD1);

    await openKnowledge(fresh);
    const unlock = fresh.getByRole('button', { name: '解鎖', exact: true });
    await fresh.getByLabel('主密語').fill(wrongPhrase);
    await unlock.click();
    await expect(fresh.getByRole('alert')).toHaveText('主密語錯誤，無法解鎖。');
    await fresh.getByLabel('主密語').fill(phrase);
    await unlock.click();
    await openNote();
    expect(requests.filter((outbound) => new URL(outbound.url()).pathname === loginPath)).toHaveLength(2);

    // Verify the browser format and key boundaries with Node's independent crypto implementation.
    const salt = Buffer.from(parameters.salt, 'base64url');
    const root = argon2Sync('argon2id', {
      message: Buffer.from(phrase), nonce: salt, parallelism: 1, memory: 19 * 1024, passes: 2, tagLength: 32,
    });
    const derive = (context: string) => Buffer.from(hkdfSync('sha256', root, salt, context, 32));
    const hash = derive('UtoMind owner login hash v1');
    const wrappingKey = derive('UtoMind owner wrapping key v1');
    const dataKey = decrypt(wrappingKey, envelope, 'UtoMind owner data key envelope v1');
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(dataKey), 'AES-GCM', false, ['encrypt']);
    const panelPrivate = await exercisePanelSync(owner, fresh, key, id, courseId, course, edgeD1);
    const { markdown } = await exportMarkdown(fresh);
    expect(markdown).toContain(`# ${course}\n`);
    expect(markdown).toContain(`### ${title}\n`);

    const [freshCookie] = await freshContext.cookies(edgeOrigin);
    const [ownerCookie] = await owner.context().cookies(edgeOrigin);
    expect(freshCookie).toMatchObject({ name: sessionName, httpOnly: true, secure: true, sameSite: 'Strict' });
    expect(freshCookie.value === ownerCookie.value).toBe(false);
    const replay = { Cookie: `${sessionName}=${freshCookie.value}`, Origin: edgeOrigin };
    expect((await request.get(syncPath, {
      headers: { ...replay, Origin: 'https://unrelated.example', Upgrade: 'websocket' },
    })).status()).toBe(403);
    expect((await request.get(notePath, { headers: replay })).status()).toBe(200);
    expect((await request.put(notePath, {
      headers: { ...replay, Origin: 'https://unrelated.example' }, data: saved.request().postDataJSON(),
    })).status()).toBe(403);

    const observing = await observeSocketClosure(await freshContext.newPage());
    let hold!: (route: Route) => void;
    const held = new Promise<Route>((resolve) => { hold = resolve; });
    await fresh.route('**/api/courses/*/snapshot', hold, { times: 1 });
    const lateDownloads: string[] = [];
    fresh.on('download', (download) => lateDownloads.push(download.suggestedFilename()));
    await fresh.getByRole('button', { name: '匯出 Markdown', exact: true }).click();
    const pendingExport = await held;
    const pendingSnapshot = await pendingExport.fetch();
    expect(pendingSnapshot.status()).toBe(200);
    await fresh.getByRole('button', { name: '登出' }).click();
    expect(await observing.code).toBe(4001);
    await expect(signIn).toBeVisible();
    await pendingExport.fulfill({ response: pendingSnapshot });
    await expect.poll(() => pendingExport.request().failure()?.errorText).toBe('net::ERR_ABORTED');
    expect(lateDownloads).toEqual([]);
    expect(await freshContext.cookies()).toEqual([]);
    expect((await request.get(notePath, { headers: replay })).status()).toBe(401);
    expect((await request.put(notePath, { headers: replay, data: saved.request().postDataJSON() })).status()).toBe(401);
    expect((await request.get(syncPath, { headers: { ...replay, Upgrade: 'websocket' } })).status()).toBe(401);

    const expiring = { Cookie: `${sessionName}=${ownerCookie.value}`, Origin: edgeOrigin };
    expect((await request.get(notePath, { headers: expiring })).status()).toBe(200);
    // Keep the real cookie and exercise the Worker clock check independently of browser expiry.
    const digest = createHash('sha256').update(Buffer.from(ownerCookie.value, 'base64url')).digest('base64url');
    edgeD1(`UPDATE owner_sessions SET expires_at = ${Date.now() + 5_000} WHERE token_digest = '${digest}'`);
    const expiringSocket = await observeSocketClosure(await owner.context().newPage());
    expect(await expiringSocket.code).toBe(4001);
    expect((await request.get(notePath, { headers: expiring })).status()).toBe(401);
    expect((await request.put(notePath, { headers: expiring, data: saved.request().postDataJSON() })).status()).toBe(401);
    expect(await (await request.get(sessionPath, { headers: expiring })).json()).toEqual({ state: 'signedOut', parameters });
    await openKnowledge(owner);
    await expect(owner.getByRole('button', { name: '登入並解鎖' })).toBeVisible();

    expect(dataKey.length).toBe(32);
    expect(dataKey.equals(hash) || dataKey.equals(wrappingKey) || dataKey.equals(root)).toBe(false);
    const content = decrypt(dataKey, saved.request().postDataJSON(), `UtoMind JSON v1\0cornell-note:${id}`);
    expect(JSON.parse(content.toString()).title).toBe(title);
    expect(initialized.request().postDataJSON().loginHash === hash.toString('base64url')).toBe(true);
    expect(await login.request().headerValue('authorization') === `Bearer ${hash.toString('base64url')}`).toBe(true);

    const dump = edgeD1('SELECT * FROM owner_auth; SELECT * FROM owner_sessions; SELECT * FROM courses; SELECT * FROM notes; SELECT * FROM cards; SELECT * FROM ai_settings');
    const [{ results: [stored] }, { results: sessions }] = JSON.parse(dump);
    expect(sessions).toHaveLength(2);
    expect(stored.kdf_format).toBe(parameters.format);
    expect(stored.kdf_salt).toBe(parameters.salt);
    expect(stored.login_salt).not.toBe(parameters.salt);
    const verifier = createHash('sha256').update('UtoMind owner login verifier v1\0')
      .update(Buffer.from(stored.login_salt, 'base64url')).update(hash).digest('base64url');
    expect(stored.login_verifier === verifier).toBe(true);

    const network = Buffer.concat(await Promise.all(requests.map(async (outbound) => Buffer.concat([
      Buffer.from(`${outbound.url()}\n${JSON.stringify(await outbound.allHeaders())}\n`),
      outbound.postDataBuffer() ?? Buffer.alloc(0),
    ]))));
    const keyVariants = [root, wrappingKey, dataKey].flatMap((bytes) => [
      bytes, bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('hex'), JSON.stringify([...bytes]),
    ]);
    const privateContent = [...phrases, wrongPhrase, title, course, ...notePrivate, ...panelPrivate, ...keyVariants];
    const logs = readFileSync(process.env.UTOMIND_EDGE_LOG!);
    const socketFrames = Buffer.from(sync.messages.join('\n'));
    for (const [surface, bytes] of Object.entries({ network, d1: Buffer.from(dump), logs, socketFrames })) {
      expect(privateContent.some((secret) => bytes.includes(secret)), `${surface} 不應包含明文`).toBe(false);
    }
    const credentials = [bootstrap, hash.toString('base64url'), ownerCookie.value, freshCookie.value];
    expect(credentials.some((secret) => logs.includes(secret) || dump.includes(secret) || socketFrames.includes(secret))).toBe(false);
  } finally {
    await freshContext.close();
    await otherContext.close();
  }
});
