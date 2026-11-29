import { expect, type Page, type Route } from '@playwright/test';
import { courseButton, createCourse } from './course-support';

export async function exerciseCourseDeletionSync(
  owner: Page, device: Page, originalCourse: string, sync: { messages: string[] }, edgeD1: (sql: string) => string,
) {
  const name = '遠端刪除的課程';
  const title = '遠端刪除前的已儲存筆記';
  const previousEdit = '收到刪除通知前已提交的內容';
  const draft = '只在原裝置的刪除後草稿';
  const backToOverview = (page: Page) => page.getByRole('button', { name: /返回課程總覽/ }).click();
  const backToNotes = (page: Page) => page.getByRole('button', { name: /返回筆記列表/ }).click();
  await backToNotes(owner);
  await backToOverview(owner);
  const courseId = await createCourse(owner, name);
  const coursePath = `/api/courses/${courseId}`;
  await courseButton(owner, name).click();
  await owner.getByRole('button', { name: '建立 Cornell 筆記' }).click();
  const saved = owner.waitForResponse((response) => new URL(response.url()).pathname.startsWith('/api/notes/')
    && response.request().method() === 'PUT' && response.ok());
  await owner.getByRole('textbox', { name: '筆記標題' }).fill(title);
  await backToNotes(owner);
  const { id } = await (await saved).json();
  const notePath = `/api/notes/${id}`;

  await backToOverview(device);
  await courseButton(device, name).click();
  await device.getByRole('button', { name: `開啟 Cornell 筆記 ${title}` }).click();
  const deviceTitle = device.getByRole('textbox', { name: '筆記標題' });
  let hold!: (route: Route) => void;
  const held = new Promise<Route>((resolve) => { hold = resolve; });
  let writeCount = 0;
  let deleted = false;
  await device.route(`**${notePath}`, (route) => {
    const method = route.request().method();
    if (method === 'GET' && deleted) return route.abort();
    if (method === 'PUT') {
      writeCount += 1;
      if (writeCount === 1) return hold(route);
    }
    return route.continue();
  });
  await deviceTitle.fill(previousEdit);
  const inFlight = await held;
  const savedEdit = await inFlight.fetch();
  expect(savedEdit.status()).toBe(200);
  // Keep the successful reply in flight while another edit waits behind it.
  await deviceTitle.fill(draft);
  const deletions = () => sync.messages.map((message) => JSON.parse(message))
    .filter((change) => change.kind === 'courseDeleted' && change.id === courseId);

  await owner.getByRole('button', { name: '刪除課程', exact: true }).click();
  const dialog = owner.getByRole('dialog', { name: '永久刪除課程' });
  const confirm = dialog.getByRole('button', { name: '確認永久刪除' });
  await expect(dialog).toContainText('1 份 Cornell 筆記和 0 張卡片');
  const trigger = `reject_course_sync_${courseId.replaceAll('-', '')}`;
  edgeD1(`CREATE TRIGGER ${trigger} AFTER DELETE ON notes WHEN OLD.id = '${id}'
    BEGIN SELECT RAISE(ABORT, 'fixture rejects course removal'); END;`);
  try {
    const failed = owner.waitForResponse((response) => new URL(response.url()).pathname === coursePath
      && response.request().method() === 'DELETE');
    await confirm.click();
    expect((await failed).status()).toBe(500);
    await expect(dialog.getByRole('alert')).toContainText('無法確認是否已刪除課程');
    expect(deletions()).toEqual([]);
    expect((await device.request.get(notePath)).status()).toBe(200);
  } finally {
    edgeD1(`DROP TRIGGER ${trigger}`);
  }

  await confirm.click();
  await expect(owner.getByRole('heading', { name: '課程總覽' })).toBeVisible();
  await expect.poll(deletions).toEqual([{ kind: 'courseDeleted', id: courseId }]);
  expect((await device.request.get(notePath)).status()).toBe(404);
  // The committed invalidation is enough even when the individual note read fails.
  deleted = true;
  await inFlight.fulfill({ response: savedEdit });

  expect((await device.request.put(notePath, {
    headers: { Origin: new URL(device.url()).origin }, data: inFlight.request().postDataJSON(),
  })).status()).toBe(409);
  await expect(deviceTitle).toHaveValue(draft);
  await device.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(device.url()).origin });
  await expect(device.getByRole('button', { name: '複製未儲存草稿' })).toBeVisible();
  await device.bringToFront();
  await device.getByRole('button', { name: '複製未儲存草稿' }).click();
  await expect.poll(() => device.evaluate(() => navigator.clipboard.readText())).toContain(draft);
  await expect(device.getByRole('button', { name: '重試儲存' })).toHaveCount(0);
  expect(writeCount).toBe(1);
  await device.unroute(`**${notePath}`);
  device.once('dialog', (dialog) => dialog.accept());
  await device.getByRole('button', { name: '放棄草稿並返回' }).click();
  await backToOverview(device);
  await expect(courseButton(device, name)).toHaveCount(0);
  await courseButton(device, originalCourse).click();
  return [name, title, previousEdit, draft];
}
