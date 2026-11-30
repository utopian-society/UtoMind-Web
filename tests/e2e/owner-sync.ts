import { randomUUID } from 'node:crypto';
import { expect, type Page, type Route, type WebSocketRoute } from '@playwright/test';
import { encryptJson, sha256Json } from '../../web/src/lib/content-crypto';
import { courseButton, createCourse } from './course-support';

export const syncPath = '/api/workspace/sync';

export async function monitorSync(page: Page) {
  const messages: string[] = [];
  let dropping = false;
  let connections = 0;
  let browserSocket: WebSocketRoute;
  let serverSocket: WebSocketRoute;
  await page.routeWebSocket(`**${syncPath}`, (link) => {
    connections += 1;
    browserSocket = link;
    serverSocket = link.connectToServer();
    serverSocket.onMessage((message) => {
      messages.push(message.toString());
      if (!dropping) link.send(message);
    });
  });
  return {
    messages,
    get connections() { return connections; },
    dropMessages(drop: boolean) { dropping = drop; },
    async disconnect() {
      await serverSocket.close({ code: 1012 });
      await browserSocket.close({ code: 1012 });
    },
  };
}

export async function exerciseNoteSync(
  owner: Page, device: Page, id: string, courseId: string, title: string,
  sync: Awaited<ReturnType<typeof monitorSync>>, edgeD1: (sql: string) => string,
) {
  const path = `/api/notes/${id}`;
  const ownerTitle = owner.getByRole('textbox', { name: '筆記標題' });
  const deviceTitle = device.getByRole('textbox', { name: '筆記標題' });
  const updated = `${title} · 更新`;
  const draft = `${title} · 裝置草稿`;
  const failed = `${title} · 儲存失敗`;
  const recovered = `${title} · 漏訊`;
  const watchWrite = (page: Page) => page.waitForResponse((response) =>
    new URL(response.url()).pathname === path && response.request().method() === 'PUT');
  const frames = () => sync.messages.map((message) => JSON.parse(message)).filter((change) => change.id === id);
  const waitForVersion = (version: number) => expect.poll(frames).toContainEqual({ kind: 'note', id, courseId, version });

  const readLatest = device.waitForResponse((response) =>
    new URL(response.url()).pathname === path && response.request().method() === 'GET');
  await ownerTitle.fill(updated);
  expect((await readLatest).status()).toBe(200);
  await expect(deviceTitle).toHaveValue(updated);
  await waitForVersion(2);

  // Hold B's HTTP request until A has committed, while B keeps its own editing state.
  let releaseWrite!: () => void;
  const held = new Promise<void>((resolve) => { releaseWrite = resolve; });
  await device.route(`**${path}`, async (route) => {
    if (route.request().method() === 'PUT') await held;
    await route.continue();
  });
  try {
    const writing = device.waitForRequest((request) =>
      new URL(request.url()).pathname === path && request.method() === 'PUT');
    const rejected = watchWrite(device);
    await deviceTitle.fill(draft);
    expect((await writing).postDataJSON().baseVersion).toBe(2);
    await ownerTitle.fill(title);
    await waitForVersion(3);
    releaseWrite();
    expect((await rejected).status()).toBe(409);
    await expect(deviceTitle).toHaveValue(draft);
    await device.getByRole('button', { name: '查看已儲存版本' }).click();
    const preview = device.getByRole('region', { name: '已儲存版本' });
    await expect(preview.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(preview).not.toContainText(/版本\s*\d+/);
    await expect(deviceTitle).toHaveValue(draft);

    await device.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(device.url()).origin });
    await device.bringToFront();
    await device.getByRole('button', { name: '複製未儲存草稿' }).click();
    await expect(device.getByText('已複製未儲存草稿。')).toBeVisible();
    expect(JSON.parse(await device.evaluate(() => navigator.clipboard.readText()))).toMatchObject({ title: draft });

    device.once('dialog', (dialog) => dialog.accept());
    await device.getByRole('button', { name: '放棄草稿並載入已儲存版本' }).click();
    await expect(deviceTitle).toHaveValue(title);
  } finally {
    releaseWrite();
    await device.unroute(`**${path}`);
  }

  const trigger = `reject_sync_${id.replaceAll('-', '')}`;
  edgeD1(`CREATE TRIGGER ${trigger} AFTER UPDATE ON notes WHEN NEW.id = '${id}'
    BEGIN SELECT RAISE(ABORT, 'fixture rejects update'); END;`);
  try {
    const rejected = watchWrite(owner);
    await ownerTitle.fill(failed);
    expect((await rejected).status()).toBe(500);
    await expect(owner.getByRole('status')).toHaveText('無法儲存，未儲存草稿仍在這裡。');
    await expect(ownerTitle).toHaveValue(failed);
    expect(await (await owner.request.get(path)).json()).toMatchObject({ version: 3 });
  } finally {
    edgeD1(`DROP TRIGGER IF EXISTS ${trigger}`);
  }

  sync.dropMessages(true);
  await ownerTitle.fill(recovered);
  await waitForVersion(4);
  await expect(deviceTitle).toHaveValue(title);
  await device.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(deviceTitle).toHaveValue(recovered);

  await ownerTitle.fill(title);
  await waitForVersion(5);
  await expect(deviceTitle).toHaveValue(recovered);
  const previousConnections = sync.connections;
  sync.dropMessages(false);
  await sync.disconnect();
  await expect.poll(() => sync.connections).toBeGreaterThan(previousConnections);
  await expect(deviceTitle).toHaveValue(title);
  expect(frames().map(({ version }) => version).sort()).toEqual([2, 3, 4, 5]);

  // Capture v5 while the editor is opening; v6 commits and is announced before the old response arrives.
  await device.getByRole('button', { name: /返回筆記列表/ }).click();
  let hold!: (route: Route) => void;
  const heldOpening = new Promise<Route>((resolve) => { hold = resolve; });
  await device.route(`**${path}`, hold, { times: 1 });
  await device.getByRole('button', { name: `開啟 Cornell 筆記 ${title}` }).click();
  const opening = await heldOpening;
  const stale = await opening.fetch();
  expect(await stale.json()).toMatchObject({ version: 5 });
  const duringOpen = `${title} · 開啟期間更新`;
  await ownerTitle.fill(duringOpen);
  await waitForVersion(6);
  await expect(device.getByRole('button', { name: `開啟 Cornell 筆記 ${duringOpen}` })).toBeVisible();
  await opening.fulfill({ response: stale });
  await expect(deviceTitle).toHaveValue(duringOpen);
  await ownerTitle.fill(title);
  await expect(deviceTitle).toHaveValue(title);
  return [draft, failed, recovered, duringOpen];
}

export async function exercisePanelSync(
  owner: Page, device: Page, dataKey: CryptoKey, noteId: string, courseId: string, courseName: string,
  edgeD1: (sql: string) => string,
) {
  const headers = { Origin: new URL(owner.url()).origin };
  const cue = '設定同步測試的提示題';
  const recall = '設定同步測試的作答';
  await device.getByRole('textbox', { name: '提示題', exact: true }).fill(cue);
  await device.getByRole('button', { name: '確認提示題' }).click();
  await device.getByRole('textbox', { name: '回想作答', exact: true }).fill(recall);
  await device.getByRole('button', { name: '確認作答' }).click();
  await device.getByRole('button', { name: '確認核對' }).click();
  await device.getByRole('textbox', { name: '全篇小結', exact: true }).fill(recall);
  await device.getByRole('button', { name: '確認完成' }).click();
  await device.getByRole('button', { name: 'AI 連線設定' }).click();
  const settingsPanel = device.getByRole('group', { name: 'AI 連線設定', exact: true });
  const key = settingsPanel.getByLabel('API 金鑰');
  const baseUrl = 'https://study-provider.example/v1';
  const apiKey = 'synthetic-saved-api-key';
  const draft = 'synthetic-draft-api-key';
  const model = 'synthetic-saved-model';
  const relaySalt = 'd7'.repeat(32);
  const destination = await sha256Json([relaySalt, baseUrl]);
  // The formal build disables AI egress locally. Seed only the opaque proof of draft consent.
  edgeD1(`INSERT INTO ai_relay_draft (singleton, base_version, destination, scope) VALUES (1, 0, '${destination}', 1)`);
  const envelope = await encryptJson(dataKey, 'ai-settings', { baseUrl, apiKey, model, relaySalt });
  expect((await owner.request.put('/api/ai-settings', {
    headers, data: { baseVersion: 0, envelope, consent: { destination, scope: 1 } },
  })).ok()).toBe(true);
  await expect(key).toHaveValue(apiKey);
  const withdraw = settingsPanel.getByRole('button', { name: '撤回 AI 轉發同意' });
  await expect(withdraw).toBeVisible();
  await key.fill(draft);
  expect((await owner.request.delete('/api/ai-settings/consent', { headers, data: { baseVersion: 1 } })).ok()).toBe(true);
  await expect(withdraw).toHaveCount(0);
  await expect(key).toHaveValue(draft);

  await device.getByRole('button', { name: /返回筆記列表/ }).click();
  await device.getByRole('button', { name: '卡庫', exact: true }).click();
  await expect(device.getByText('卡庫還沒有已認收的卡片。')).toBeVisible();
  const cardId = randomUUID();
  const cardPath = `/api/cards/${cardId}`;
  const savedFront = '已認收的同步卡面';
  const cardDraft = '卡片本機草稿';
  const { notebookGeneration, notes } = await (await owner.request.get('/api/notes/snapshot')).json();
  const card = await encryptJson(dataKey, `card:${cardId}`, {
    schemaVersion: 1,
    front: [{ id: 'front', type: 'paragraph', text: savedFront }],
    back: [{ id: 'back', type: 'paragraph', text: recall }],
    source: { noteId, version: notes.find(({ id }: { id: string }) => id === noteId).version,
      references: [{ id: 'summary', fingerprint: '0'.repeat(64) }] },
  });
  expect((await owner.request.put(cardPath, { headers, data: { envelope: card, courseId, courseVersion: 1, notebookGeneration } })).status()).toBe(201);
  const opened = device.getByRole('article', { name: `卡片 ${cardId.slice(0, 8)}` });
  await expect(opened.getByText(savedFront, { exact: true })).toBeVisible();
  await expect(opened.getByText(`課程：${courseName}`)).toBeVisible();
  await opened.getByRole('button', { name: '手動改卡' }).click();
  await opened.getByRole('button', { name: '編輯雙面' }).click();
  const front = opened.getByRole('textbox', { name: '正面', exact: true });
  await front.fill(cardDraft);
  expect((await owner.request.patch(`/api/courses/${courseId}`, { headers, data: { baseVersion: 1, status: 'graduated' } })).ok()).toBe(true);
  await expect(opened.getByRole('button', { name: '儲存卡片' })).toBeDisabled();
  await expect(front).toHaveValue(cardDraft);
  await opened.getByRole('button', { name: '取消編輯' }).click();
  await expect(opened.getByText('已畢業 · 唯讀')).toBeVisible();
  await device.getByRole('button', { name: /返回筆記列表/ }).click();
  await expect(device.getByRole('button', { name: '恢復學習' })).toBeVisible();
  await device.getByRole('button', { name: '今日複習' }).click();
  await expect(device.getByRole('status')).toHaveText('目前沒有到期的卡片。');
  expect((await owner.request.patch(`/api/courses/${courseId}`, { headers, data: { baseVersion: 2, status: 'active' } })).ok()).toBe(true);
  await expect(device.getByText(savedFront, { exact: true })).toBeVisible();
  expect((await owner.request.post(`${cardPath}/review`, {
    headers, data: { contentVersion: 1, scheduleVersion: 0, courseVersion: 3, rating: 'good' },
  })).ok()).toBe(true);
  await expect(device.getByRole('status')).toHaveText('目前沒有到期的卡片。');

  const dueRead = (url: string) => new URL(url).pathname === '/api/review/due';
  const requests: string[] = [];
  const recordDueRead = (request: { url(): string }) => { if (dueRead(request.url())) requests.push(request.url()); };
  device.on('request', recordDueRead);
  const visibleRead = device.waitForResponse((response) => dueRead(response.url()));
  await device.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  expect((await visibleRead).ok()).toBe(true);
  await expect(device.getByRole('button', { name: '重新整理今日複習' })).toBeEnabled();
  device.off('request', recordDueRead);
  expect(requests).toHaveLength(1);

  await device.getByRole('button', { name: /返回筆記列表/ }).click();
  return [cue, recall, baseUrl, apiKey, draft, model, savedFront, cardDraft];
}

export async function exerciseCourseWriteSync(owner: Page, device: Page, dataKey: CryptoKey) {
  const name = `併發更名的課程 ${randomUUID()}`;
  const first = `${name} · 此裝置更名`;
  const second = `${name} · 另一裝置更名`;
  const courseId = await createCourse(device, name);
  const path = `/api/courses/${courseId}`;
  const headers = { Origin: new URL(owner.url()).origin };
  await courseButton(device, name).click();
  const heading = (value: string) => device.getByRole('heading', { name: value, exact: true });
  await expect(heading(name)).toBeVisible();

  let holdWrite!: (route: Route) => void;
  let holdList!: (route: Route) => void;
  const heldWrite = new Promise<Route>((resolve) => { holdWrite = resolve; });
  const heldList = new Promise<Route>((resolve) => { holdList = resolve; });
  let holdNextList = false;
  await device.route((url) => url.pathname === path || url.pathname === '/api/courses', (route) => {
    if (route.request().method() === 'PUT') holdWrite(route);
    else if (holdNextList) {
      holdNextList = false;
      holdList(route);
    } else return route.continue();
  });
  await device.getByRole('button', { name: '更改課名' }).click();
  await device.getByRole('textbox', { name: '課名', exact: true }).fill(first);
  await device.getByRole('button', { name: '儲存課名' }).click();
  const writing = await heldWrite;
  const response = await writing.fetch();
  expect(await response.json()).toMatchObject({ version: 2 });
  const newer = await owner.request.put(path, { headers, data: {
    baseVersion: 2, envelope: await encryptJson(dataKey, `course:${courseId}`, second),
  } });
  expect(await newer.json()).toMatchObject({ version: 3 });
  await expect(heading(second)).toBeVisible();

  // The list read caused by v4's notification is still pending when the v2 write returns.
  holdNextList = true;
  const graduated = await owner.request.patch(path, { headers, data: { baseVersion: 3, status: 'graduated' } });
  expect(await graduated.json()).toMatchObject({ version: 4, status: 'graduated' });
  const reading = await heldList;
  const latest = await reading.fetch();
  expect(await latest.json()).toMatchObject({ courses: expect.arrayContaining([expect.objectContaining({ id: courseId, version: 4 })]) });

  await writing.fulfill({ response });
  await expect(device.getByRole('button', { name: '儲存課名' })).toHaveCount(0);
  await expect(heading(second)).toBeVisible();
  await reading.fulfill({ response: latest });
  await expect(device.getByRole('button', { name: '恢復學習' })).toBeVisible();
  return [name, first, second];
}

export async function observeSocketClosure(page: Page) {
  await page.goto('/');
  const handle = await page.evaluateHandle(async (path) => {
    const url = new URL(path, location.href);
    url.protocol = 'ws:';
    const socket = new WebSocket(url);
    const closed = new Promise<number>((resolve) => socket.addEventListener('close', (event) => resolve(event.code), { once: true }));
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('Socket failed')), { once: true });
    });
    return { closed };
  }, syncPath);
  return { code: handle.evaluate(({ closed }) => closed) };
}
