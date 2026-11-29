# UtoMind-Web

從桌面首頁進入知識學習，建立 Cornell 筆記。筆記在瀏覽器加密，經 `worker-rs` 儲存到 D1。

## 本機操作

需要 Node.js 24、Rust（含 `wasm32-unknown-unknown` target）及 `worker-build`。Wrangler 隨 npm 相依套件安裝。

```sh
npm ci
rustup target add wasm32-unknown-unknown
cargo install worker-build --version 0.8.7 --locked
npm run dev:fixture
```

開啟 [127.0.0.1:8787](http://127.0.0.1:8787)，選「知識學習」→「建立 Cornell 筆記」。填入一個或多個筆記列、小結；看到「已儲存 · 版本 N」後可回列表重開，或重新整理同一分頁後從首頁進入。測試入口只供本機合成資料使用；資料金鑰由分頁產生，以 `sessionStorage` 保留至分頁關閉。正式入口與測試入口使用各自的建置產物及本機 D1。

`npm run dev` 在 [127.0.0.1:8788](http://127.0.0.1:8788) 執行正式入口。正式身分驗證接上前，知識學習維持鎖定，筆記 API 回傳 `401`。兩個啟動指令都會套用本機 migrations。

## 驗證

```sh
npm run check
cargo fmt --all --check
cargo clippy --workspace --target wasm32-unknown-unknown --locked -- -D warnings
npm run test:install
npm test
```

`npm test` 用 Playwright 啟動兩個本機 Wrangler（需空出 `8787`、`8788`），使用獨立的測試 D1。瀏覽器往返測試會檢查實際的請求、D1 紀錄，以及 `.artifacts/e2e-*/fixture.log`。

## 筆記介面

| 路徑 | 介面 |
| --- | --- |
| [`web/src/lib/cornell.ts`](web/src/lib/cornell.ts)、[`web/src/NoteEditor.svelte`](web/src/NoteEditor.svelte) | 筆記列 ID 在編輯及儲存間維持不變；`schemaVersion: 1` 的提示題、回想作答與小結是純文字。內容結構更新時在 `readCornellNote` 處理既有筆記。 |
| [`web/src/lib/content-crypto.ts`](web/src/lib/content-crypto.ts)、[`web/src/lib/notes.ts`](web/src/lib/notes.ts) | `createNoteRepository` 接收已解鎖的 `CryptoKey`，提供 `list`、`load` 與 `save`。`App` 透過 `notes` prop 取得此介面。AES-GCM 的附加驗證資料綁定內容類別和筆記 ID。 |
| [`web/src/lib/autosave.ts`](web/src/lib/autosave.ts) | 停止輸入後自動寫入，每份開啟的筆記同時只有一筆儲存請求；成功才更新已存版本，失敗保留未儲存草稿。 |
| [`worker/src/auth.rs`](worker/src/auth.rs)、[`worker/core/src/notes/mod.rs`](worker/core/src/notes/mod.rs) | 正式驗證在 Worker 入口完成；筆記 API 先要求經驗證的擁有者，再讀取請求內容或存取 D1。測試入口位於 [`tests/harness/`](tests/harness/)。 |
| [`worker/core/src/notes/store.rs`](worker/core/src/notes/store.rs)、[`worker/migrations/`](worker/migrations/) | D1 的 `notes` 保留 `id`、目前版本與密文封套。`save` 在同一個 SQL 寫入中遞增版本並回傳結果；後續的底稿比對、單交易索引及來源版本檢查以此資料表為準。 |

經身分驗證後，`GET /api/notes` 列出 `{ notes: [{ id, version }] }`；`GET /api/notes/:id` 讀取 `{ id, version, envelope }`；`PUT /api/notes/:id` 接收 `{ format: 1, nonce, ciphertext }`，最多 256 KiB JSON，成功回傳 `{ id, version }`。版本從 1 起算；目前記錄最新版本，底稿比對在跨裝置同步工單加入。
