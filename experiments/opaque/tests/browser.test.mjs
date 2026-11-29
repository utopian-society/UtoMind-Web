import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright";

const origin = `http://127.0.0.1:${Number(process.env.OPAQUE_LAB_PORT)}`;
const profiles = process.env.OPAQUE_LAB_PROFILE_ROOT;
const passphrase = `fixture-${randomUUID()}`;
const note = `光合作用（測試） ${randomUUID()}`;

async function useProfile(directory, run) {
  // Separate on-disk profiles, not two tabs sharing storage or permissions.
  const context = await chromium.launchPersistentContext(directory);
  try {
    const page = context.pages()[0];
    await page.goto(origin);
    await page.getByText("就緒", { exact: true }).waitFor();
    return await run(page);
  } finally {
    await context.close();
  }
}

async function fill(page, id, value) {
  // Do not include fixture inputs in Playwright call logs on failure.
  await page.locator(id).evaluate((input, text) => { input.value = text; }, value);
}

before(async () => {
  await useProfile(`${profiles}/a`, async (page) => {
    await fill(page, "#passphrase", passphrase);
    await fill(page, "#note-plaintext", note);
    const [upload] = await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).pathname === "/api/registration/finish"),
      page.getByRole("button", { name: "註冊測試資料" }).click(),
    ]);
    await page.getByText("已註冊測試資料", { exact: true }).waitFor();
    const body = upload.postDataJSON();
    assert.ok(Object.keys(body).sort().join() === "message,sealed", "只應上傳 OPAQUE 訊息與封裝資料");
    const { sealed } = body;
    assert.ok(Object.keys(sealed).sort().join() === "ciphertext,content_iv,wrap_iv,wrapped_key", "封裝只應包含密文和 IV");
    assert.ok(/^[0-9a-f]{96}$/.test(sealed.wrapped_key), "應送出 32-byte 金鑰的 GCM 密文和標籤，而非原始金鑰");
    assert.ok(/^[0-9a-f]+$/.test(sealed.ciphertext) && sealed.ciphertext.length === (Buffer.byteLength(note) + 16) * 2,
      "應送出測試資料的 GCM 密文和標籤");
  });
});

test("註冊後，未複製金鑰的瀏覽器設定檔輸入一次主密語即可解開同一份資料", async () => {
  await useProfile(`${profiles}/b`, async (page) => {
    const output = page.locator("#unlocked-content");
    assert.ok((await output.textContent()) === "", "新設定檔一開始應鎖定");
    await fill(page, "#passphrase", passphrase);
    await page.getByRole("button", { name: "登入並解鎖" }).click();
    await page.getByText("已登入並解鎖", { exact: true }).waitFor();
    assert.ok((await output.textContent()) === note, "解鎖內容應與 A 的測試資料相同");
  });
});

test("錯誤主密語無法解鎖，新設定檔也不會送出登入確認", async () => {
  await useProfile(`${profiles}/c`, async (page) => {
    const posts = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    await fill(page, "#passphrase", `wrong-${randomUUID()}`);
    await page.getByRole("button", { name: "登入並解鎖" }).click();
    await page.getByText("未通過主密語驗證，未解鎖", { exact: true }).waitFor();
    assert.deepEqual(posts, ["/api/login/start"]);
    assert.ok((await page.locator("#unlocked-content").textContent()) === "", "錯誤主密語不得顯示測試資料");
  });
});

test("可暫停最後一個量測請求，Worker 拒絕無效登入確認且不回傳密文", async () => {
  await useProfile(`${profiles}/d`, async (page) => {
    await fill(page, "#passphrase", passphrase);
    await page.getByLabel("暫停在送出登入確認前", { exact: true }).check();
    const posts = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    await page.getByRole("button", { name: "量測無效登入確認" }).click();
    await page.getByText("已準備登入確認", { exact: true }).waitFor();
    assert.deepEqual(posts, ["/api/login/start"]);

    const [reply] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/login/finish"),
      page.getByRole("button", { name: "送出登入確認" }).click(),
    ]);
    assert.equal(reply.status(), 401);
    await page.getByText("已拒絕無效登入確認，未解鎖", { exact: true }).waitFor();
    const body = await Promise.race([reply.text(), setTimeout(5_000, null, { ref: false })]);
    assert.ok(body === "authentication failed", "應僅回驗證失敗，不回測試密文");
    assert.ok((await page.locator("#unlocked-content").textContent()) === "", "無效證明不得解鎖");
  });
});
