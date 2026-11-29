# UtoMind-Web

從桌面首頁進入知識學習，依課程整理 Cornell 筆記和卡片，並在「今日複習」複習到期卡片。課名、筆記和卡面在瀏覽器加密，經 `worker-rs` 儲存到 D1。

## 本機操作

需要 Node.js 24、Rust（含 `wasm32-unknown-unknown` target）、`worker-build` 和 `wasm-bindgen` 0.2.130。Wrangler 隨 npm 相依套件安裝。

```sh
npm ci
rustup target add wasm32-unknown-unknown
cargo install worker-build --version 0.8.7 --locked
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm run dev
```

`npm run build` 和 `npm run check` 會在 `web/src/generated/owner-kdf/` 產生瀏覽器用的 WASM、JavaScript 與 TypeScript 宣告。`WASM_BINDGEN_BIN` 可指定同版執行檔的路徑。

本機正式入口在 [127.0.0.1:8788](http://127.0.0.1:8788)，開啟即進入擁有者驗證。第一次啟動前，可在本機 `.dev.vars` 加入 `OWNER_BOOTSTRAP_SECRET`，值用 `openssl rand -hex 32` 產生。在驗證入口輸入該初始化憑證及一個長且獨立的主密語，按「初始化擁有者」。之後只需同一個主密語即可登入並解鎖，新瀏覽器也適用。登入並解鎖後才顯示四區首頁，從「知識學習」進入課程總覽；登出或登入失效時會回到驗證入口。

輸入課名並按「建立課程」，打開該課後選「建立 Cornell 筆記」。輸入筆記標題；若另填顯示名稱，列表優先顯示該名稱。看到「已儲存 · 版本 N」後可回列表重開。

先寫提示題並按「確認提示題」，進入整本雙欄筆記：左欄看提示題，右欄作答。按「確認作答」後核對，按「確認核對」才寫小結。可以點珊瑚粉引導欄上較早的步驟返回修改；每一步未確認也會自動儲存。各列可獨立刪除。

在要編輯的欄位放置游標，再用置頂工具列新增段落、LaTeX、清單或表格。按「插入 LaTeX」可直接選符號或範本；選到既有公式後，符號插入游標所在位置，旁邊會更新預覽。清單可調整項目，表格可調整列與欄。

核對時，在一個段落、清單項目或表格儲存格內選字後點「標記所選字詞」，公式則點「標記整個公式」。原作答與更正並存；遺漏的內容可直接用「新增補漏」記在該筆記列。寫完小結並核對後點「確認完成」。若原文已無法對應，請重新選取或移除該則勘誤，再確認完成。

在課程內用至少兩個字元搜尋已儲存的提示題、原作答、勘誤與小結。預設只搜尋本課程；選擇「全部課程」可搜尋他課並在結果查看課名。比對同一欄位內的連續文字，英文不分大小寫，中文保留繁簡差異。瀏覽器以獨立的搜尋金鑰建立 Bloom 索引與查詢位置；Worker 篩候選，瀏覽器解密確認命中。雲端可見重複查詢與候選規律。

課程畢業後仍可閱讀、搜尋與匯出，該課卡片會退出「今日複習」；恢復學習沿用原進度和到期時間。「匯出 Markdown」由瀏覽器下載單一明文檔案，收錄這門課已儲存的筆記及已認收卡片。若選「刪除課程」，請在確認視窗核對課名與筆記、卡片數量；可先匯出，確認後無法在 App 內還原。

兩台裝置登入後，App 以可休眠的 WebSocket 接收已提交的變更，再從 D1 讀取最新資料。若底稿過期，編輯頁會保留本機草稿並提供「查看已儲存版本」。重連或回到頁面時也會重新核對 D1。登入失效時，未儲存的筆記草稿只以密文保留在當前分頁的記憶體。留在同一分頁重新登入並解鎖後，可從課程總覽取回。

API 模式由 Worker 轉發。首次使用或更換基底網址時，須先同意才可列模型。課程總覽的「AI 連線設定」隨時可撤回草稿同意或已儲存的同意。如果列模型或送出失敗，可從「查看轉發診斷」取得時間、固定 API 端點、HTTP 狀態及錯誤類型，或切回手動模式。瀏覽器主控台的 `[UtoMind AI]` 記錄同樣只有這些診斷資料。

正式的 `AI_RELAY_ENABLED` 預設為 `false`；只有經授權的 Workers Free 部署通過工單 14 的公網出站驗收後才可設為 `true`。`AI_RELAY_APP_HOSTS` 填入該部署服務本 App 的所有主機名稱（含仍啟用的 `workers.dev` 網址及自訂網域，以逗號分隔，不加通訊協定、路徑或連接埠）；這些名稱不能用作 AI 目的地。保持 `global_fetch_strictly_public`、關閉預覽網址及會記錄轉發資料的日誌與追蹤。測試入口以受控供應商模擬回應，不代表正式出站通過驗收。

`npm run dev:fixture` 在 [127.0.0.1:8787](http://127.0.0.1:8787) 提供合成資料的測試入口；資料金鑰由分頁產生，以 `sessionStorage` 保留至分頁關閉。兩個入口都會套用本機 migrations，並使用各自的建置產物與本機 D1。

## Cloudflare Workers 部署

正式部署使用 Workers Free、獨立 D1 與傳遞更新通知的 SQLite-backed Durable Object。從 `wrangler.toml` 複製一份 `.env.production.wrangler.toml`，將 `DB` 綁定中的資料庫名稱及 ID 改成正式 D1，保留 `WORKSPACE_SYNC` 綁定與 Durable Object migration，並設定正式路由。使用自訂網域時，在頂層設定 `workers_dev = false`、`preview_urls = false` 及 `routes = [{ pattern = "app.example.net", custom_domain = true }]`。正式的 Worker Secrets 與設定檔不納入 Git。

```sh
npm run build:deploy
npx wrangler d1 migrations apply DB --remote --config .env.production.wrangler.toml
npx wrangler deploy --config .env.production.wrangler.toml
npx wrangler secret put OWNER_BOOTSTRAP_SECRET --config .env.production.wrangler.toml
```

`build:deploy` 固定開始時的 `HEAD` 提交，在隔離目錄從同一份 Git 原始碼封存建置瀏覽器和 Worker。產物放回 `.artifacts/web/` 和 `worker/build/`；部署版的頁尾可下載該版本的 AGPL 原始碼。

在最後一個指令輸入以 `openssl rand -hex 32` 獨立產生的初始化憑證，透過 HTTPS 在正式 App 初始化。每個 D1 只可初始化一位擁有者，成功後可移除 `OWNER_BOOTSTRAP_SECRET`。正式設定前仍需確認本方案符合 Workers Free 上限。

### 主密語與工作階段

- 瀏覽器以 Rust WASM Argon2id（19 MiB、2 次、1 lane）與每個擁有者獨立的 16-byte 公開 salt 衍生根，再以 HKDF-SHA-256 的不同用途分別衍生 32-byte 登入雜湊及 AES-GCM 封套金鑰。封套保護獨立隨機的 32-byte 資料金鑰。
- 同來源的 `GET /api/auth/session` 在登入前只提供初始化狀態或有版本的公開 KDF 參數；有效登入後才回傳加密封套。`POST /api/auth/login` 以登入雜湊驗證；D1 只保存在初始化時以獨立 salt 再雜湊的驗證值。登入雜湊是可重用的憑證，只經 HTTPS 傳輸（本機 loopback 測試除外）；資料庫外流時弱主密語仍可能被離線猜測。
- 登入使用 `HttpOnly`、`Secure`、`SameSite=Strict` 的 cookie，有效期固定 30 天。Worker 查 D1 確認尚未到期或撤銷；`DELETE /api/auth/session` 撤銷目前登入。若遺失主密語且沒有可用的解鎖狀態，伺服器無法復原資料。

解鎖時可勾選「信任此瀏覽器設定檔」。瀏覽器只在本機 IndexedDB 儲存由不可匯出的 AES 金鑰封裝的資料金鑰；重開先由 `getOwnerSession()` 確認同一工作階段仍有效。登出、頁首的「取消信任此設定檔」或無法確認登入會停用自動解鎖。能控制該瀏覽器設定檔的人仍可能讀到內容。

## 驗證

```sh
npm run check
cargo fmt --all --check
cargo clippy --workspace --target wasm32-unknown-unknown --locked -- -D warnings
npm run test:install
npm test -- --workers=1
```

`npm test` 用 Playwright 啟動兩個本機 Wrangler（預設 `8787`、`8788`），使用獨立的測試 D1。並行跑多個 worktree 時，可用 `UTOMIND_FIXTURE_PORT` 和 `UTOMIND_EDGE_PORT` 分配不同連接埠。瀏覽器往返測試會檢查實際的請求、D1 紀錄，以及 `.artifacts/e2e-*/fixture.log`。

實際雲端測試、用量及重現步驟見 [Workers Free 雙裝置驗收](docs/workers-free-acceptance.md)。

## 筆記介面

| 路徑 | 介面 |
| --- | --- |
| [`web/src/lib/cornell.ts`](web/src/lib/cornell.ts)、[`web/src/NoteEditor.svelte`](web/src/NoteEditor.svelte) | `schemaVersion: 4` 在密文內保存標題、顯示名稱、目前編輯步驟、勘誤與完成確認。第 1 至 3 版皆可讀取；舊已完成筆記載入小結，其他從提示題開始且保留已存資料。第 1 版純文字讀為單一段落。 |
| [`web/src/lib/cornell-review.ts`](web/src/lib/cornell-review.ts) | `getQuestionSource(savedNote)` 取用目前已完成的已存版本，回傳 `{ noteId, version, completionVersion, rows, summary }`；列包含可引用的 `id`、提示題 `cue`、更正後的 `recall` 和 `supplements`，小結可獨立引用。未完成時回傳 `null`。`getNoteSearchFields(document)` 取出可獨立比對的提示題、原作答、勘誤文字與小結。 |
| [`web/src/lib/structured-content.ts`](web/src/lib/structured-content.ts)、[`web/src/ContentField.svelte`](web/src/ContentField.svelte)、[`web/src/ContentToolbar.svelte`](web/src/ContentToolbar.svelte) | 共用格式支援段落、LaTeX 公式、清單與表格；`readStructuredContent` 驗證資料。`ContentField` 提供 `onedit` 時可編輯，省略時唯讀渲染。 |
| [`web/src/lib/content-crypto.ts`](web/src/lib/content-crypto.ts)、[`web/src/lib/notes.ts`](web/src/lib/notes.ts) | `importContentKeys(bytes)` 從已解鎖的資料金鑰匯入不可匯出的 AES-GCM 金鑰，並以 HKDF 衍生不可匯出的 HMAC 搜尋金鑰。`createNoteRepository(keys, request?)` 提供 `list`、`load`、`save` 與 `search(query)`；列表與搜尋結果的顯示名稱在瀏覽器解密後取得。`App` 透過 `notes` prop 取得此介面。AES-GCM 的附加驗證資料綁定內容類別和筆記 ID。 |
| [`web/src/lib/autosave.ts`](web/src/lib/autosave.ts) | 停止輸入後自動寫入，每份開啟的筆記同時只有一筆儲存請求；成功才更新已存版本，失敗保留未儲存草稿。 |
| [`worker/core/src/auth.rs`](worker/core/src/auth.rs)、[`worker/core/src/notes/mod.rs`](worker/core/src/notes/mod.rs) | 正式驗證在 Worker 入口完成；筆記 API 先要求經驗證的擁有者，再讀取請求內容或查詢筆記。測試入口位於 [`tests/harness/`](tests/harness/)。 |
| [`worker/core/src/notes/store.rs`](worker/core/src/notes/store.rs)、[`worker/migrations/`](worker/migrations/) | D1 的 `notes` 在同一次 SQL 寫入更新密文封套、Bloom 索引與版本。`0002` 加入可為 `NULL` 的搜尋索引；舊筆記在下次儲存前一律列為候選，由瀏覽器解密確認。 |

筆記以 `data-note-row-id` 和 `data-note-field` 限定定位範圍，再以 `data-content-block-id` 找到區塊。段落、清單項目、表格儲存格的文字元素有 `data-content-text-id`，公式以 `data-content-formula` 標示整個預覽。編輯文字與調整相鄰項目時，保留仍存在的 ID。

經身分驗證後，`GET /api/notes` 列出 `{ notes: [{ id, version, courseId }] }`；`GET /api/notes/:id` 也回傳 `envelope`、`courseVersion` 及 `courseStatus`。`PUT /api/notes/:id` 接收 `{ format: 1, nonce, ciphertext, searchIndex, courseId, courseVersion, baseVersion }`，`baseVersion` 新增時為 0，編修時為底稿版本。不符最新筆記或課程狀態會回 `409`。`searchIndex` 是可選的 4,096 位小寫十六進位 Bloom 位元集。成功回傳 `{ id, version, courseId }`，版本從 1 起算。

`GET /api/notes/snapshot` 回傳同一 D1 交易中的 `notebookGeneration` 及筆記密文，列表查詢可用 `courseId` 限定課程。產卡、AI 建議改寫與重驗使用整冊快照；瀏覽器解密並核對完成版本、課程版本與出題指紋，送出的卡片寫入包含同一快照的 `notebookGeneration`。真正的來源引用留在卡片密文中。

`POST /api/notes/search` 接收 `{ positions: number[], courseId?: string }` 並回傳密文候選。`positions` 是 1 至 128 個整數，每個介於 0 至 16,383，取自最多 32 組相異的連續雙字元。瀏覽器仍比對完整查詢；回傳筆數不等於 D1 掃描列數。
