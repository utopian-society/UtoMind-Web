import { execFileSync } from 'node:child_process';
import { argon2Sync, createDecipheriv, createHash, hkdfSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { expect, test, type Page, type Request, type Route } from '@playwright/test';
import { exerciseCourseDeletionSync } from './course-deletion-sync';
import { exportMarkdown } from './course-support';
import { exerciseCourseWriteSync, exerciseNoteSync, exercisePanelSync, monitorSync, observeSocketClosure, syncPath } from './owner-sync';

const edgeOrigin = `http://127.0.0.1:${process.env.UTOMIND_EDGE_PORT ?? '8788'}`;
const bootstrapPath = '/api/auth/bootstrap';
const loginPath = '/api/auth/login';
const sessionPath = '/api/auth/session';
const sessionName = '__Host-utomind-session';
const thirtyDays = 30 * 24 * 60 * 60 * 1000;

test.use({ baseURL: edgeOrigin });

async function enterKnowledge(page: Page) {
  await expect(page.getByRole('heading', { name: '今天想做什麼？' })).toBeVisible();
  await page.getByRole('button', { name: /知識學習/ }).click();
}

async function openSavedNote(page: Page, course: string, title: string) {
  await page.getByRole('button', { name: `開啟課程 ${course}` }).click();
  await page.getByRole('button', { name: `開啟 Cornell 筆記 ${title}` }).click();
  await expect(page.getByRole('textbox', { name: '筆記標題' })).toHaveValue(title);
}

async function unlockAndTrust(page: Page, phrase: string, action: '解鎖' | '登入並解鎖') {
  await page.getByRole('checkbox', { name: '信任此瀏覽器設定檔' }).check();
  await page.getByLabel('主密語').fill(phrase);
  await page.getByRole('button', { name: action, exact: true }).click();
  await enterKnowledge(page);
}

async function inspectUnlockStorage(page: Page, secrets: string[]) {
  return page.evaluate(async (secrets) => {
    function result<T>(request: IDBRequest<T>): Promise<T> {
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    const records: unknown[] = [];
    for (const { name } of await indexedDB.databases()) {
      if (!name) continue;
      const database = await result(indexedDB.open(name));
      try {
        for (const store of database.objectStoreNames) {
          records.push(...await result(database.transaction(store).objectStore(store).getAll()));
        }
      } finally {
        database.close();
      }
    }
    const keys: CryptoKey[] = [];
    const serialized = JSON.stringify({ records, localStorage, sessionStorage }, (_key, value: unknown) => {
      if (value instanceof CryptoKey) keys.push(value);
      if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
      if (value instanceof Uint8Array) return Array.from(value);
      return value;
    });
    return {
      keys: await Promise.all(keys.map(async (key) => ({
        algorithm: key.algorithm.name,
        extractable: key.extractable,
        exportable: await crypto.subtle.exportKey('raw', key).then(() => true, () => false),
      }))),
      hasPlaintext: secrets.some((secret) => serialized.includes(secret)),
    };
  }, secrets);
}

function edgeD1(sql: string): string {
  const state = process.env.UTOMIND_EDGE_STATE;
  if (!state) throw new Error('Missing local edge D1 state');
  return execFileSync('wrangler', [
    'd1', 'execute', 'DB', '--local', '--persist-to', state, '--json', '--command', sql,
  ], { encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
}

function expireSession(cookie: string, expiresAt = 1) {
  const digest = createHash('sha256').update(Buffer.from(cookie, 'base64url')).digest('base64url');
  edgeD1(`UPDATE owner_sessions SET expires_at = ${expiresAt} WHERE token_digest = '${digest}'`);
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
  test.setTimeout(90_000);
  const { OWNER_BOOTSTRAP_SECRET: bootstrap } = parseEnv(
    readFileSync(resolve(process.env.UTOMIND_E2E_DIR!, 'edge.env'), 'utf8'),
  );
  if (!bootstrap) throw new Error('Missing synthetic bootstrap credential');
  const requests: Request[] = [];
  const traces: Promise<Buffer>[] = [];
  const browserDiagnostics: string[] = [];
  const record = (candidate: Page) => {
    candidate.on('request', (outbound) => {
      requests.push(outbound);
      traces.push(outbound.allHeaders().then((headers) => Buffer.concat([
        Buffer.from(`${outbound.url()}\n${JSON.stringify(headers)}\n`),
        outbound.postDataBuffer() ?? Buffer.alloc(0),
      ])));
    });
    candidate.on('console', (message) => browserDiagnostics.push(message.text()));
    candidate.on('pageerror', (failure) => browserDiagnostics.push(failure.message));
  };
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
      await candidate.goto('/');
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
    for (const area of ['語言學習', '悠閒寫作', '子彈筆記']) {
      await expect(owner.getByRole('button', { name: new RegExp(area) })).toBeDisabled();
    }
    await enterKnowledge(owner);
    await owner.getByRole('button', { name: /返回首頁/ }).click();
    await enterKnowledge(owner);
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
    await expect(owner.getByRole('status')).toHaveText('已儲存');

    expect(await freshContext.cookies()).toEqual([]);
    const fresh = await freshContext.newPage();
    const sync = await monitorSync(fresh);
    record(fresh);
    await fresh.goto('/');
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
    const openNote = () => openSavedNote(fresh, course, title);
    await enterKnowledge(fresh);
    await openNote();

    const notePath = `/api/notes/${id}`;
    const notePrivate = await exerciseNoteSync(owner, fresh, id, courseId, title, sync, edgeD1);

    await fresh.goto('/');
    const unlock = fresh.getByRole('button', { name: '解鎖', exact: true });
    await expect(unlock).toBeVisible();
    await expect(fresh.getByRole('button', { name: /知識學習/ })).toHaveCount(0);
    await fresh.getByLabel('主密語').fill(wrongPhrase);
    await unlock.click();
    await expect(fresh.getByRole('alert')).toHaveText('主密語錯誤，無法解鎖。');
    await fresh.getByLabel('主密語').fill(phrase);
    await unlock.click();
    await enterKnowledge(fresh);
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
    const deletionPrivate = await test.step('永久刪除只在提交後通知，仍可取回裝置上的草稿',
      () => exerciseCourseDeletionSync(owner, fresh, course, sync, edgeD1));
    const racing = await freshContext.newPage();
    const coursePrivate = await test.step('較晚抵達的更名回應不會覆蓋已同步的課程，也不會丟棄待處理的讀取', async () => {
      try {
        await racing.goto('/');
        await racing.getByLabel('主密語').fill(phrase);
        await racing.getByRole('button', { name: '解鎖', exact: true }).click();
        await enterKnowledge(racing);
        return await exerciseCourseWriteSync(owner, racing, key);
      } finally {
        await racing.close();
      }
    });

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
    await expect(fresh.getByRole('button', { name: /知識學習/ })).toHaveCount(0);
    await pendingExport.fulfill({ response: pendingSnapshot });
    await expect.poll(() => pendingExport.request().failure()?.errorText).toBe('net::ERR_ABORTED');
    expect(lateDownloads).toEqual([]);
    expect(await freshContext.cookies()).toEqual([]);
    expect((await request.get(notePath, { headers: replay })).status()).toBe(401);
    expect((await request.get('/api/review/due', { headers: replay })).status()).toBe(401);
    expect((await request.put(notePath, { headers: replay, data: saved.request().postDataJSON() })).status()).toBe(401);
    expect((await request.get(syncPath, { headers: { ...replay, Upgrade: 'websocket' } })).status()).toBe(401);

    const expiring = { Cookie: `${sessionName}=${ownerCookie.value}`, Origin: edgeOrigin };
    expect((await request.get(notePath, { headers: expiring })).status()).toBe(200);
    expect((await request.get('/api/review/due', { headers: expiring })).status()).toBe(200);
    expect((await request.post(`/api/review/cards/${randomUUID()}`, {
      headers: { ...expiring, Origin: 'https://unrelated.example' }, data: {},
    })).status()).toBe(403);
    // Keep the real cookie and exercise the Worker clock check independently of browser expiry.
    expireSession(ownerCookie.value, Date.now() + 5_000);
    const expiringSocket = await observeSocketClosure(await owner.context().newPage());
    expect(await expiringSocket.code).toBe(4001);
    expect((await request.get(notePath, { headers: expiring })).status()).toBe(401);
    expect((await request.get('/api/review/due', { headers: expiring })).status()).toBe(401);
    expect((await request.put(notePath, { headers: expiring, data: saved.request().postDataJSON() })).status()).toBe(401);
    expect(await (await request.get(sessionPath, { headers: expiring })).json()).toEqual({ state: 'signedOut', parameters });
    await owner.goto('/');
    await expect(owner.getByRole('button', { name: '登入並解鎖' })).toBeVisible();

    expect(dataKey.length).toBe(32);
    expect(dataKey.equals(hash) || dataKey.equals(wrappingKey) || dataKey.equals(root)).toBe(false);
    const content = decrypt(dataKey, saved.request().postDataJSON(), `UtoMind JSON v1\0cornell-note:${id}`);
    expect(JSON.parse(content.toString()).title).toBe(title);
    expect(initialized.request().postDataJSON().loginHash === hash.toString('base64url')).toBe(true);
    expect(await login.request().headerValue('authorization') === `Bearer ${hash.toString('base64url')}`).toBe(true);

    const [{ results: [stored] }, { results: sessions }] = JSON.parse(edgeD1('SELECT * FROM owner_auth; SELECT * FROM owner_sessions'));
    expect(sessions).toHaveLength(2);
    expect(stored.kdf_format).toBe(parameters.format);
    expect(stored.kdf_salt).toBe(parameters.salt);
    expect(stored.login_salt).not.toBe(parameters.salt);
    const verifier = createHash('sha256').update('UtoMind owner login verifier v1\0')
      .update(Buffer.from(stored.login_salt, 'base64url')).update(hash).digest('base64url');
    expect(stored.login_verifier === verifier).toBe(true);

    const keyVariants = [root, wrappingKey, dataKey].flatMap((bytes) => [
      bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('hex'), JSON.stringify([...bytes]),
    ]);
    const privateText = [...phrases, wrongPhrase, title, course, ...notePrivate, ...panelPrivate, ...deletionPrivate, ...coursePrivate, ...keyVariants];
    const emptyUnlockStorage = { keys: [], hasPlaintext: false };

    await test.step('只有主動信任的設定檔能重開並讀取筆記', async () => {
      const profile = mkdtempSync(resolve(process.env.UTOMIND_E2E_DIR!, 'trusted-profile-'));
      const reopen = () => browser.browserType().launchPersistentContext(profile, { baseURL: edgeOrigin });
      let trustedContext = await reopen();
      try {
        const trusted = trustedContext.pages()[0];
        record(trusted);
        await trusted.goto('/');
        const remember = trusted.getByRole('checkbox', { name: '信任此瀏覽器設定檔' });
        await expect(remember).not.toBeChecked();
        await expect(trusted.getByText(/能使用此設定檔的人可能讀到內容/)).toBeVisible();
        await unlockAndTrust(trusted, phrase, '登入並解鎖');
        await openSavedNote(trusted, course, title);
        expect(await inspectUnlockStorage(trusted, privateText)).toEqual({
          keys: [{ algorithm: 'AES-GCM', extractable: false, exportable: false }], hasPlaintext: false,
        });
        await trustedContext.close();

        trustedContext = await reopen();
        const reopened = trustedContext.pages()[0];
        record(reopened);
        let holdSession!: (route: Route) => void;
        const heldSession = new Promise<Route>((resolve) => { holdSession = resolve; });
        await reopened.route(sessionPath, holdSession, { times: 1 });
        const checked = requestTo(reopened, sessionPath, 'GET');
        await reopened.goto('/');
        const pendingSession = await heldSession;
        await expect(reopened.getByRole('status')).toHaveText('正在確認登入狀態…');
        await expect(reopened.getByRole('button', { name: /知識學習|語言學習|悠閒寫作|子彈筆記/ })).toHaveCount(0);
        await expect(reopened.getByRole('region', { name: '學習中' })).toHaveCount(0);
        await pendingSession.continue();
        expect(await (await checked).json()).toMatchObject({ state: 'signedIn' });
        await enterKnowledge(reopened);
        await openSavedNote(reopened, course, title);
        await expect(reopened.getByLabel('主密語')).toHaveCount(0);

        await fresh.goto('/');
        await expect(fresh.getByRole('button', { name: '登入並解鎖' })).toBeVisible();
        expect(await freshContext.cookies()).toEqual([]);

        await test.step('取消信任保留目前工作區，重開仍須主密語', async () => {
          const untrust = reopened.getByRole('button', { name: '取消信任此設定檔' });
          await expect(untrust).toBeVisible();
          await untrust.click();
          await expect(untrust).toHaveCount(0);
          await expect(reopened.getByRole('textbox', { name: '筆記標題' })).toHaveValue(title);
          expect(await inspectUnlockStorage(reopened, privateText)).toEqual(emptyUnlockStorage);
          await reopened.goto('/');
          await expect(reopened.getByRole('button', { name: '解鎖', exact: true })).toBeVisible();
        });

        await test.step('即使登出請求失敗，本機信任也不復活', async () => {
          await unlockAndTrust(reopened, phrase, '解鎖');
          await reopened.route(sessionPath, async (route) => {
            if (route.request().method() === 'DELETE') await route.abort();
            else await route.continue();
          });
          await reopened.getByRole('button', { name: '登出' }).click();
          await expect(reopened.getByRole('alert')).toHaveText('無法完成登出，請重試。');
          expect(await inspectUnlockStorage(reopened, privateText)).toEqual(emptyUnlockStorage);
          await reopened.unroute(sessionPath);
          await reopened.goto('/');
          await expect(reopened.getByRole('button', { name: '解鎖', exact: true })).toBeVisible();

          await unlockAndTrust(reopened, phrase, '解鎖');
          await reopened.getByRole('button', { name: '登出' }).click();
          await expect(reopened.getByRole('button', { name: '登入並解鎖' })).toBeVisible();
          expect(await inspectUnlockStorage(reopened, privateText)).toEqual(emptyUnlockStorage);
          expect(await trustedContext.cookies()).toEqual([]);
        });

        await test.step('無法確認登入時不開啟工作區，重試成功仍須手動解鎖', async () => {
          await unlockAndTrust(reopened, phrase, '登入並解鎖');
          const beforeFailure = requests.length;
          await reopened.route(sessionPath, (route) => route.abort(), { times: 1 });
          await reopened.goto('/');
          await expect(reopened.getByRole('alert')).toHaveText('無法確認登入狀態，請重試。');
          await expect(reopened.getByRole('region', { name: '學習中' })).toHaveCount(0);
          const attempted = requests.slice(beforeFailure).map((outbound) => new URL(outbound.url()).pathname);
          expect(attempted.filter((path) => path.startsWith('/api/'))).toEqual([sessionPath]);
          expect(await inspectUnlockStorage(reopened, privateText)).toEqual(emptyUnlockStorage);

          await reopened.getByRole('button', { name: '重試' }).click();
          await expect(reopened.getByRole('button', { name: '解鎖', exact: true })).toBeVisible();
          await reopened.goto('/');
          await expect(reopened.getByRole('button', { name: '解鎖', exact: true })).toBeVisible();
        });

        await test.step('只清除瀏覽器本機資料或讓登入到期，都不會自動解鎖', async () => {
          await unlockAndTrust(reopened, phrase, '解鎖');
          const storage = await trustedContext.newCDPSession(reopened);
          await storage.send('Storage.clearDataForOrigin', { origin: edgeOrigin, storageTypes: 'indexeddb,local_storage' });
          await storage.detach();
          await reopened.goto('/');
          await expect(reopened.getByRole('button', { name: '解鎖', exact: true })).toBeVisible();

          await unlockAndTrust(reopened, phrase, '解鎖');
          const [trustedCookie] = await trustedContext.cookies(edgeOrigin);
          expireSession(trustedCookie.value);
          await reopened.goto('/');
          await expect(reopened.getByRole('button', { name: '登入並解鎖' })).toBeVisible();
          expect(await inspectUnlockStorage(reopened, privateText)).toEqual(emptyUnlockStorage);
        });

        await test.step('Worker 拒絕到期登入的儲存時回到驗證入口，同一主密語可取回此分頁草稿', async () => {
          await unlockAndTrust(reopened, phrase, '登入並解鎖');
          await openSavedNote(reopened, course, title);
          const draft = `登入到期的未儲存草稿 ${randomUUID()}`;
          privateText.push(draft);
          const [currentCookie] = await trustedContext.cookies(edgeOrigin);
          expireSession(currentCookie.value);
          const editor = reopened.getByRole('textbox', { name: '筆記標題' });
          const rejected = requestTo(reopened, notePath, 'PUT');
          await editor.fill(draft);
          const reply = await rejected;
          expect(reply.status()).toBe(401);
          expect(reply.request().postData()).not.toContain(draft);

          const login = reopened.getByRole('button', { name: '登入並解鎖' });
          await expect(login).toBeVisible();
          await expect(editor).toHaveCount(0);
          await expect(reopened.getByText(draft, { exact: true })).toHaveCount(0);
          const recover = reopened.getByRole('button', { name: '取回未儲存草稿' });
          await expect(recover).toHaveCount(0);
          await expect.poll(() => inspectUnlockStorage(reopened, [draft])).toEqual(emptyUnlockStorage);

          await reopened.getByLabel('主密語').fill(wrongPhrase);
          await login.click();
          await expect(reopened.getByRole('alert')).toHaveText('主密語錯誤，無法解鎖。');
          await expect(recover).toHaveCount(0);
          await reopened.getByLabel('主密語').fill(phrase);
          await login.click();
          await enterKnowledge(reopened);
          const current = await (await reopened.request.get(notePath)).json();
          expect(current.version).toBe(reply.request().postDataJSON().baseVersion);

          await recover.click();
          await expect(editor).toHaveValue(draft);
          await expect(reopened.getByRole('button', { name: '重試儲存' })).toBeEnabled();
          // The recovery stays a draft until the owner chooses to save or discard it.
          expect(await (await reopened.request.get(notePath)).json()).toEqual(current);
          reopened.once('dialog', (dialog) => dialog.accept());
          await reopened.getByRole('button', { name: '放棄草稿並返回' }).click();
          await expect(recover).toHaveCount(0);
        });
      } finally {
        await trustedContext.close();
      }
    });

    const network = Buffer.concat(await Promise.all(traces));
    const privateContent = [...privateText, root, wrappingKey, dataKey];
    const dump = edgeD1(`SELECT * FROM owner_auth; SELECT * FROM owner_sessions; SELECT * FROM courses;
      SELECT * FROM notes; SELECT * FROM cards; SELECT * FROM ai_settings;
      SELECT * FROM deleted_course_ids; SELECT * FROM deleted_note_ids; SELECT * FROM deleted_card_ids`);
    const logs = readFileSync(process.env.UTOMIND_EDGE_LOG!);
    const socketFrames = Buffer.from(sync.messages.join('\n'));
    const browserLog = Buffer.from(browserDiagnostics.join('\n'));
    for (const [surface, bytes] of Object.entries({ network, d1: Buffer.from(dump), logs, browserLog, socketFrames })) {
      expect(privateContent.some((secret) => bytes.includes(secret)), `${surface} 不應包含明文`).toBe(false);
    }
    const credentials = [bootstrap, hash.toString('base64url'), ownerCookie.value, freshCookie.value];
    expect(credentials.some((secret) => logs.includes(secret) || dump.includes(secret) || socketFrames.includes(secret))).toBe(false);
    expect(socketFrames.includes(signedIn.sessionId)).toBe(false);
  } finally {
    await freshContext.close();
    await otherContext.close();
  }
});
