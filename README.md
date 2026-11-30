# UtoMind-Web

UtoMind-Web v0.1.0 是為單一擁有者設計的桌面網頁工作台。首版開放「知識學習」：依課程整理 Cornell 筆記，把核對過的內容製成卡片，再依 FSRS 複習到期卡片。

[v0.1.0 開發交接](docs/releases/v0.1.0.md) · [Workers Free 驗收](docs/workers-free-acceptance.md) · [AGPL-3.0 授權](LICENSE)

## 使用方式

1. **解鎖工作台。** 部署者首次設定擁有者；日後在各桌面裝置都用同一個主密語登入及解鎖。解鎖後才顯示四區首頁，可從「知識學習」進入課程總覽。
2. **建立課程與 Cornell 筆記。** 依序寫提示題、闔書回想、核對並寫小結。勘誤保留原作答；筆記支援 LaTeX、清單和表格。儲存後可在本課程或全部課程搜尋已存的筆記文字。
3. **產卡與複習。** 確認完成筆記後可用 AI 產卡或建議改寫。手動模式下，將 App 產生的提示詞送到自己選的 AI 服務，再貼回 JSON 或單一 JSON 程式碼區塊。核對候選卡片後可先編輯，逐張認收才會進卡庫。今日複習混合各門學習中課程的到期卡片，翻面後由擁有者評級。
4. **管理課程。** 已畢業課程唯讀，仍可搜尋及匯出；恢復學習會沿用原排程。瀏覽器可將課程已存的筆記和已認收的卡片下載成一份明文 Markdown。刪除課程會一併移除該課的筆記、卡片及複習進度，App 不提供還原。

現行正式站 v0.1.0 使用手動模式。v0.1.1 候選版完成下方的[部署設定](#部署到-cloudflare-workers)後，擁有者可在「AI 連線設定」填入自選的公開 HTTPS OpenAI-compatible API 基底網址和金鑰，就該網址及告知的資料範圍同意轉發，列出並選擇模型，再儲存設定。之後可用 API 模式產卡或請 AI 建議改寫，隨時也可切回手動模式。網址或告知範圍變更時須重新同意；撤回後 Worker 會拒絕新轉發。

課名與學習內容在瀏覽器加密。跨裝置只同步已儲存的變更；底稿過期時，可在原裝置取回草稿並核對已儲存版本。資料保密範圍見[架構決策](docs/adr/0002-consented-ai-relay-and-course-metadata.md)。

## 本機開發

需要 Node.js 24、支援 Rust 2024 edition 的工具鏈及 `wasm32-unknown-unknown` target。Wrangler 隨 npm 相依套件安裝。在倉庫根目錄執行：

```sh
npm ci
rustup target add wasm32-unknown-unknown
cargo install worker-build --version 0.8.7 --locked
cargo install wasm-bindgen-cli --version 0.2.130 --locked
```

| 指令 | 入口 | 用途 |
| --- | --- | --- |
| `npm run dev` | [127.0.0.1:8788](http://127.0.0.1:8788) | 本機正式流程：擁有者初始化、登入、解鎖及同步。 |
| `npm run dev:fixture` | [127.0.0.1:8787](http://127.0.0.1:8787) | 合成資料測試入口：略過擁有者初始化，可直接操作知識學習。 |

第一次用 `npm run dev` 初始化本機 D1 時，先用 `openssl rand -hex 32` 產生初始化憑證，在根目錄 `.dev.vars` 填入 `OWNER_BOOTSTRAP_SECRET=<產生的值>`，然後啟動並在瀏覽器完成初始化。兩個入口會各自套用本機 migrations 並使用獨立的 D1 狀態。`npm run build` 與 `npm run check` 均會產生瀏覽器 KDF；如工具不在 `PATH`，用 `WASM_BINDGEN_BIN` 指向同版本的執行檔。

## 驗證

```sh
npm run check
cargo fmt --all --check
cargo test --workspace --locked
cargo clippy --workspace --target wasm32-unknown-unknown --locked -- -D warnings
npm run test:install
npm test -- --workers=1
```

Playwright 會啟動兩個本機入口並建立暫存 D1，紀錄在 `.artifacts/e2e-*/`。先讓預設連接埠可用；並行使用多個 worktree 時，可用 `UTOMIND_FIXTURE_PORT` 和 `UTOMIND_EDGE_PORT` 區隔連接埠。`--workers=1` 讓同一次測試的共用 D1 避免受到不同測例併發寫入的干擾。

## 部署到 Cloudflare Workers

以下為 v0.1.1 候選版的部署步驟。API 模式採用 Cloudflare 託管 Workers 的出站代理安全模型與 `global_fetch_strictly_public` 作為平台信任邊界；[公網出站驗收](docs/workers-free-v0.1.1-egress.md)記錄平台文件、隔離實測與驗證範圍。

1. 以 `npx wrangler login` 登入，建立該部署的 D1 資料庫。複製 [`wrangler.toml`](wrangler.toml) 為 `.env.production.wrangler.toml`，把 `DB` 綁定的資料庫名稱與占位 ID 換成新資料庫的值。保留 `WORKSPACE_SYNC`、SQLite Durable Object migration，以及 `/api/*` 由 Worker 優先處理的資產設定。
2. 設定 Worker 名稱與 HTTPS 路由。使用自訂網域時，在設定檔頂層配置 `workers_dev = false`、`preview_urls = false` 和 `routes = [{ pattern = "app.example.net", custom_domain = true }]`。保留範本的相容性日期、旗標及停用 Workers Logs／Traces 的設定。

   在 `[vars]` 保持 `AI_RELAY_ENABLED = "true"`，並填入 `AI_RELAY_APP_HOSTS`。以逗號分隔列出 **App 的所有主機名**，包含自訂網域、別名及任何仍啟用的 `workers.dev` 或預覽網址的主機名；不含協定、路徑、連接埠或萬用字元。這些主機會被排除為轉發目的地，請勿填入 AI 供應商主機名。留空時只提供手動模式，未列出的 App 入口也無法使用 API 模式。填完再建置、遷移與部署：

   ```sh
   npm run build:deploy
   npx wrangler d1 migrations apply DB --remote --config .env.production.wrangler.toml
   npx wrangler deploy --config .env.production.wrangler.toml
   ```

   `build:deploy` 從開始時的 `HEAD` 建置 Web、Worker 與同一提交的原始碼封存。部署版的頁尾提供 AGPL 原始碼下載。

3. 首次部署後，以 `openssl rand -hex 32` 產生初始化憑證，執行 `npx wrangler secret put OWNER_BOOTSTRAP_SECRET --config .env.production.wrangler.toml` 並輸入憑證。開啟部署網址，在「初始化擁有者」填入憑證並設定主密語。每個 D1 只可初始化一位擁有者，成功後可從 Worker Secrets 移除初始化憑證。

## 後續開發

依 [AGENTS.md](AGENTS.md) 進入專案，從 [v0.1.0 開發交接](docs/releases/v0.1.0.md) 查正式版本基準、相容性約束、對應測試及尚待驗證的項目。名稱與狀態定義見[術語表](GLOSSARY.md)。
