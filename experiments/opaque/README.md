# OPAQUE 本機實驗（工單 01）

以一筆合成測試資料驗證瀏覽器與 `worker-rs` 之間的註冊、登入和解鎖。Workers Free 實測的冷 `login/start` 超過每次請求 10 ms CPU 上限，首版採獨立登入憑證及本機主密語解鎖。見 [量測 runbook](WORKERS-FREE.md) 與 [2026-11-29 平台結果](WORKERS-FREE-2026-11-29.md)。

## 重做自動驗證

以下指令在 `experiments/opaque/` 執行。需要 Linux 或 macOS、Node.js ≥ 22.12、Rust（使用 1.99.1 驗證）與 `wasm32-unknown-unknown`。若 OpenCode 終端的 Rust proxy 回報 `unknown proxy name: 'opencode'`，先在該終端執行 `unset ARGV0 APPIMAGE APPDIR`。

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked worker-build --version 0.8.7
cargo install --locked wasm-bindgen-cli --version 0.2.130
npm ci
PLAYWRIGHT_BROWSERS_PATH=0 npx playwright install --only-shell chromium
npm run test:browser
```

`worker-build` 首次建置會取得 Binaryen `wasm-opt`；已有對應版本的執行檔時，可用 `WASM_BINDGEN_BIN`、`WASM_OPT_BIN` 指定路徑。Playwright 的 Chromium 若缺系統函式庫，依 [Playwright 安裝說明](https://playwright.dev/docs/browsers) 補齊。

`npm run test:browser` 每次建置 release WASM，產生新的合成測試環境，套用本機 D1 migration，並在 loopback 啟動 Wrangler。Chromium 的 A、B、C、D 是各自新建的設定檔。測試驗證：

1. A 註冊並上傳 OPAQUE 訊息、封裝的資料金鑰與測試密文。A 關閉後，B 只輸入同一主密語一次，就能登入並解開同一份資料。
2. C 的錯誤主密語無法解鎖，且不會送出最後的登入確認（KE3）。
3. D 能暫停在 KE3 前；送出格式正確但驗證失敗的 KE3 時，Worker 回 `401`，不回傳測試密文。

這些是本機功能驗證。Wrangler 或瀏覽器顯示的耗時不能判定 Workers Free 的 CPU 用量。

## 用瀏覽器互動驗證

```sh
npm run build:browser
cargo run --locked --example setup -- .dev.vars
WRANGLER_SEND_METRICS=false npx wrangler d1 migrations apply LAB_DB --local --persist-to .wrangler/manual-state
WRANGLER_SEND_METRICS=false npx wrangler dev --local --ip 127.0.0.1 --port 8791 --persist-to .wrangler/manual-state
```

1. 開啟 `http://127.0.0.1:8791/`（也可用 OpenCode 內建瀏覽器）。輸入自選的合成主密語和一小段測試資料（1–512 UTF-8 bytes），按「註冊測試資料」。
2. 關閉 A，另用乾淨的瀏覽器設定檔或無痕視窗開啟同一網址，不匯入任何舊設定。輸入一次同一主密語，按「登入並解鎖」，核對顯示內容。另一個分頁不足以證明跨設定檔；也可直接用上面的 Playwright 測試。
3. 改用不同的主密語，確認「未通過主密語驗證，未解鎖」，畫面沒有解鎖內容，量測區只有這次的 `/api/login/start`。另可用正確測試主密語按「量測無效登入確認」，確認 `/api/login/finish` 回 `401`。

保留 `.dev.vars` 和 `.wrangler/manual-state` 便可在重新啟動 Worker 後繼續解鎖；生成指令不覆寫既有檔案。需要新的實驗時，改用新的 `--persist-to` 目錄與 `.dev.vars.*` 檔案，並用 `wrangler dev --env-file` 指定新檔。

## 資料如何流動

- [`src/browser.rs`](src/browser.rs) 與 [`assets/client.mjs`](assets/client.mjs)：OPAQUE 使用 `opaque-ke` 4.0.1、Ristretto255、SHA-512 與 3DH。Argon2id（鎖定版本的預設值：19 MiB、2 次、並行度 1）只在客戶端註冊及登入的完成步驟執行。`export_key` 經 HKDF-SHA-256 衍生包裝金鑰；Web Crypto 用它以 AES-256-GCM 包裝獨立隨機資料金鑰。不同的隨機 IV 和用途標記分別保護封裝與測試資料。雙方會話金鑰不拿來包裝或解密。
- [`src/edge.rs`](src/edge.rs) 與 [`migrations/0001_fixture.sql`](migrations/0001_fixture.sql)：Worker 讀取固定的 OPAQUE 伺服器設定；D1 儲存一筆不可覆寫的註冊記錄和封裝資料。登入中間狀態存在 D1，5 分鐘到期，最後一個請求以單一 `DELETE … RETURNING` 消耗狀態。Worker 通過 KE3 驗證才回傳封裝資料。主密語、`export_key`、資料金鑰明文與測試內容明文只在瀏覽器；應用程式不記錄這些值或 OPAQUE 訊息。瀏覽器也不把解鎖資料寫入本機儲存。

此實驗驗證一筆測試資料的登入和解鎖；它不簽發應用程式登入階段，也不處理信任裝置或正式擁有者初始化。
