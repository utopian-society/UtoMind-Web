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

在欄位中放置游標，再用置頂工具列新增段落、LaTeX、清單或表格。工具列會顯示插入的欄位。公式可一邊編輯一邊預覽，清單可調整項目，表格可調整列與欄。

核對時，在一個段落、清單項目或表格儲存格內選字後點「標記所選字詞」，公式則點「標記整個公式」。原作答與更正並存；遺漏的內容可直接用「新增補漏」記在該筆記列。寫完小結並核對後點「確認完成」。若原文已無法對應，請重新選取或移除該則勘誤，再確認完成。

在筆記列表用至少兩個字元搜尋已儲存的提示題、原作答、勘誤與小結。比對同一欄位內的連續文字，英文不分大小寫，中文保留繁簡差異。瀏覽器以獨立的搜尋金鑰建立 Bloom 索引與查詢位置；Worker 篩候選，瀏覽器解密確認命中。雲端可見重複查詢與候選規律。

`npm run dev` 在 [127.0.0.1:8788](http://127.0.0.1:8788) 執行正式入口。正式身分驗證接上前，知識學習維持鎖定，筆記 API 回傳 `401`。兩個啟動指令都會套用本機 migrations。

## 驗證

```sh
npm run check
cargo fmt --all --check
cargo clippy --workspace --target wasm32-unknown-unknown --locked -- -D warnings
npm run test:install
npm test
```

`npm test` 用 Playwright 啟動兩個本機 Wrangler（預設 `8787`、`8788`），使用獨立的測試 D1。並行跑多個 worktree 時，可用 `UTOMIND_FIXTURE_PORT` 和 `UTOMIND_EDGE_PORT` 分配不同連接埠。瀏覽器往返測試會檢查實際的請求、D1 紀錄，以及 `.artifacts/e2e-*/fixture.log`。

## 筆記介面

| 路徑 | 介面 |
| --- | --- |
| [`web/src/lib/cornell.ts`](web/src/lib/cornell.ts)、[`web/src/NoteEditor.svelte`](web/src/NoteEditor.svelte) | `schemaVersion: 3` 在密文內保存每列勘誤和完成確認。第 1、2 版仍可讀取，保留筆記列與既有區塊 ID，預設為未完成；第 1 版的純文字保留在各欄位的單一段落。下次儲存才寫入新版格式。 |
| [`web/src/lib/cornell-review.ts`](web/src/lib/cornell-review.ts) | `getQuestionSource(await notes.load(id))` 取用目前已完成的已存版本，回傳 `{ noteId, version, rows, summary }`；列包含可引用的 `id`、提示題 `cue`、更正後的 `recall` 和 `supplements`，小結可獨立引用。未完成時回傳 `null`。`getNoteSearchFields(document)` 取出可獨立比對的提示題、原作答、勘誤文字與小結。 |
| [`web/src/lib/structured-content.ts`](web/src/lib/structured-content.ts)、[`web/src/ContentField.svelte`](web/src/ContentField.svelte)、[`web/src/ContentToolbar.svelte`](web/src/ContentToolbar.svelte) | 共用格式支援段落、LaTeX 公式、清單與表格；`readStructuredContent` 驗證資料。`ContentField` 提供 `onedit` 時可編輯，省略時唯讀渲染。 |
| [`web/src/lib/content-crypto.ts`](web/src/lib/content-crypto.ts)、[`web/src/lib/notes.ts`](web/src/lib/notes.ts) | `importContentKeys(bytes)` 從已解鎖的資料金鑰匯入不可匯出的 AES-GCM 金鑰，並以 HKDF 衍生不可匯出的 HMAC 搜尋金鑰。`createNoteRepository(keys, request?)` 提供 `list`、`load`、`save` 與 `search(query)`（回傳命中筆記的 ID 和版本）。`App` 透過 `notes` prop 取得此介面。AES-GCM 的附加驗證資料綁定內容類別和筆記 ID。 |
| [`web/src/lib/autosave.ts`](web/src/lib/autosave.ts) | 停止輸入後自動寫入，每份開啟的筆記同時只有一筆儲存請求；成功才更新已存版本，失敗保留未儲存草稿。 |
| [`worker/src/auth.rs`](worker/src/auth.rs)、[`worker/core/src/notes/mod.rs`](worker/core/src/notes/mod.rs) | 正式驗證在 Worker 入口完成；筆記 API 先要求經驗證的擁有者，再讀取請求內容或存取 D1。測試入口位於 [`tests/harness/`](tests/harness/)。 |
| [`worker/core/src/notes/store.rs`](worker/core/src/notes/store.rs)、[`worker/migrations/`](worker/migrations/) | D1 的 `notes` 在同一次 SQL 寫入更新密文封套、Bloom 索引與版本。`0002` 加入可為 `NULL` 的搜尋索引；舊筆記在下次儲存前一律列為候選，由瀏覽器解密確認。 |

筆記以 `data-note-row-id` 和 `data-note-field` 限定定位範圍，再以 `data-content-block-id` 找到區塊。段落、清單項目、表格儲存格的文字元素有 `data-content-text-id`，公式以 `data-content-formula` 標示整個預覽。編輯文字與調整相鄰項目時，保留仍存在的 ID。

經身分驗證後，`GET /api/notes` 列出 `{ notes: [{ id, version }] }`；`GET /api/notes/:id` 讀取 `{ id, version, envelope }`。`PUT /api/notes/:id` 接收 `{ format: 1, nonce, ciphertext, searchIndex }`，其中 `searchIndex` 是 4,096 位小寫十六進位的 Bloom 位元集；舊格式省略索引時以無索引儲存。成功回傳 `{ id, version }`，版本從 1 起算。

`GET /api/notes/snapshot` 回傳同一 D1 交易中的 `{ notebookGeneration, notes: [{ id, version, envelope }] }`。`await notes.snapshot()` 取得整冊密文；其 `load(id)` 在瀏覽器解密單筆，回傳 `{ id, version, document, envelopeNonce }`，缺失回傳 `null`，無法解密則拋錯。重新驗證來源時，可比較新快照中該筆的 `version` 和 `envelopeNonce`，並取同一快照的 `notebookGeneration` 給寫入檢查。

`POST /api/notes/search` 接收 `{ positions: number[] }`（1 至 128 個整數，每個介於 0 至 16,383），回傳密文候選 `{ notes: [{ id, version, envelope }] }`。查詢位置取自最多 32 組相異的連續雙字元；瀏覽器仍比對完整查詢。搜尋掃描筆記列，回傳筆數不等於 D1 掃描列數。
