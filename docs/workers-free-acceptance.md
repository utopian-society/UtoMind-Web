# 知識學習首版：雙裝置與 Workers Free 驗收

**正式環境維持手動模式。** 2026-11-29，隔離 Workers Free 部署證實 API 模式可走同 zone 的公開 HTTPS 路由，且不跟隨轉址。IPv4 文件位址的 DNS 測試只得到連線逾時，無法確認平台一律在連線前拒絕非公網目的地；目前證據不足以開放正式自填網址。雙裝置與個人資料量實測的日用量遠低於免費額度，但有少數 Worker 呼叫超過文件的 10 ms CPU 上限，不能保證所有請求均在界線內。

## 環境

- 雲端實驗使用 `12c6d52` 的應用程式、Workers 版本 `850cda37`，以及 `8bd5be5` 整合版的說明更新。Wrangler 4.168.0。Free 方案事前由同帳戶的合成供應商上傳測得：設定 CPU 限額被平台以 `100328`、`CPU limits are not supported for the Free plan` 拒絕，未建立該版本。
- 獨立驗收 Worker、同 zone 無 CORS 的 HTTPS 合成供應商、獨立 APAC D1，套用至 `0011_course_deletion.sql`。專屬合成擁有者，兩個獨立 Chromium 設定檔。用量基準有 8 門課、96 份加密 Cornell 筆記（每份原文約 2–3 KiB）、96 張已認收卡片；流程另外建立少量合成課程，刪課使用獨立樣本。
- 部署版本已確認 `compatibility_date = 2026-11-23`、`global_fetch_strictly_public`、`cache_option_overrides_cache_control`、`/api/*` 由 Worker 處理，`WorkspaceSync` 使用 SQLite-backed Durable Object 與可休眠 WebSocket。使用既有 Svelte 5、瀏覽器 Rust WASM 與 `worker-rs`；部署產物有 AGPL-3.0 原始碼下載，不使用 R2 或付費備援。

## 功能驗收

| 情境 | 已取得的證據 |
| --- | --- |
| 登入與信任裝置 | 雲端兩個獨立設定檔用同一主密語登入並解密同一份筆記；錯誤主密語回 `401`，換裝置不需要舊機。以本機正式入口重開實體設定檔、模擬伺服器到期、取消信任及登出；確認登入有效才自動解鎖，取消信任或登入到期後須手動解鎖。 |
| 課程與 Cornell 筆記 | 雲端 A 建立、更名課程並完成含勘誤及補漏的筆記，B 不重載即可看到新版；課內與全部課程搜尋結果不同，跨課結果有課名，能開啟並解密已存筆記。出站提示詞不採被勘誤的舊答案。 |
| 同步與失敗儲存 | 雲端 WSS 收到已提交版號；B 舊寫入實收 `409`，已存版本與本機未儲存草稿可分別查看；刻意漏掉通知再重連，讀回 D1 最新版。本機使用 D1 觸發器強制交易失敗，畫面保留草稿且不宣稱已儲存、不發新版通知。 |
| 認收、改寫與同意 | 雲端手動模式的候選只在 A，在 A 逐張認收後 B 能讀到卡片。API 模式同意後列模型、產卡、認收；已儲存設定可在 B 沿用，修改出題依據後能請 AI 改寫並採用。更換基底網址須再次同意，A 撤回後 B 即使漏掉通知也被拒絕，設定密文仍保留。遲到回覆、認收與採用版本守衛、試答與評級互不相干，另由本機回歸覆蓋。 |
| 畢業、複習及恢復 | 雲端兩門學習中課程同時入列；畢業後只移除該課，B 的舊評級回 `409`。恢復後保留到期時間與原排程，舊評級仍被拒，讀取新版後兩個獨立設定檔同時評同一卡只提交一次（`200`／`409`）。本機覆蓋畢業前未存草稿、畢業或恢復後拒絕舊的筆記／認收／改寫請求。 |
| 匯出及刪課 | 雲端確認視窗顯示 1 份筆記、1 張來源已獨立刪除的卡片。先下載完整 Markdown（保留公式、勘誤、補漏、清單與表格，排除草稿、候選、設定與複習進度），再明確確認刪除。`DELETE` 回 `204`；B 收到刪除通知，舊寫入與評級被拒，草稿可複製。該課快照、原筆記、卡庫、搜尋及排程一併移除，另一課的筆記、搜尋與卡片保持原狀。重測於 UTC 13:04:04–13:04:37 通過（刪除 Ray `a621d1928e13e2f9-HKG`）。本機還覆蓋兩種課程狀態、匯出失敗、併發後重新確認及 D1 交易回滾。 |

## AI 出站與明文邊界

1. 使用正式入口相同的 relay 程式及相容性旗標，僅隔離驗收部署設 `AI_RELAY_ENABLED=true`，App hostname 只列隔離驗收網域。App 只接 `/api/ai-relay/models`、`/api/ai-relay/completions`，無同意時不讀轉發正文；已同意的單次操作用 `GET /models` 或 `POST /chat/completions`，採全域 `fetch()`、`redirect: manual`、`cache: no-store`。同 zone 合成供應商掛公開 Custom Domain；瀏覽器只連 App，從供應商 Tail 確認程式真的進入公開路由。
2. 一次完整流程供應商收到 7 筆：2 筆成功列模型、1 筆產卡、1 筆改寫、3 筆異常列模型（`307`、`422`、非 JSON）。手動模式、舊同意、撤回、重送及轉址 sentinel 都沒有額外命中。App 將上游失敗回為 `502` 及固定錯誤代碼，無轉址 `Location` 或上游正文。正常與異常 relay 回應均有 `Cache-Control: no-store`。
3. 同一正式 relay 路徑實測公開 DNS 的 `AAAA → 2001:db8::60` 回上游 `403`，`A → 192.0.2.60` 回上游 `522`，App 都回 `502`。兩者皆為 IANA 文件位址。[Workers 安全模型](https://developers.cloudflare.com/workers/reference/security-model/#api-design)說明出站代理隔離內部服務；[相容性旗標](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)要求全域 `fetch()` 從公網入口處理同 zone 請求，並避免直抵 origin 的預設捷徑。這與一正一反的實測相符；其中 [522](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-522/) 只代表連線逾時。測試未覆蓋可接通的非公網 DNS 目的地，也未證實每一種解析結果由平台拒絕。直接 IP 或網址字串的拒絕不補足這項證據。
4. 一般登入與儲存請求只有用途各異的登入雜湊、資料金鑰封套、內容密文及規格明列中繼資料。D1 驗收比對合成主密語、課名、筆記、卡面、服務網址、模型、API 金鑰、提示內容及錯誤標記；DO 的訂閱附加值只用不透明工作階段 ID、到期時間，通知只含不透明 ID、種類及版號。轉發提示詞只攜當次來源代號，實際來源引用仍在卡片密文內。
5. Tail 即時事件以合成標記比對，只保留方法、路徑模板、HTTP、CPU、時間、事件結果等中繼資料；正式設定關閉持久 Workers Logs／Traces，驗收版只開 invocation logs，traces 關閉。OAuth 對持久 Observability Telemetry 查詢回 `403`，因此持久日誌後端未獨立查驗；快取依 App 兩端 `no-store`、出站相容設定及實際供應商命中數核對，沒有檢視 Cloudflare 內部快取內容。

## Workers、D1 與 Durable Object 用量

- [Workers Free](https://developers.cloudflare.com/workers/platform/limits/)：每日 100,000 請求、每 HTTP 請求 10 ms CPU、外部子請求 50／次、內部子請求 1,000／次、同時等待出站回應標頭的連線 6／次。GraphQL `cpuTime` 是微秒，Tail CPU 是整數毫秒。CPU 不含 I/O 等待；`522` 的逾時不可當成 CPU。
- [D1 Free](https://developers.cloudflare.com/d1/platform/pricing/)：每日 5,000,000 讀列、100,000 寫列。以 D1 GraphQL `rowsRead`／`rowsWritten` 及 Query Insights 的 SQL 實測，比對 UI 命中數而不以它推估掃描列數。
- [Durable Objects Free](https://developers.cloudflare.com/durable-objects/platform/pricing/)：每日 100,000 請求、13,000 GB·s；WebSocket 建立計入請求，休眠只減少閒置 duration。App 的 WSS 只接收服務端的變更提示，不靠用戶端應用訊息或輪詢傳送草稿。每個 DO 的 [32,768 個休眠 WebSocket](https://developers.cloudflare.com/durable-objects/api/state/#acceptwebsocket) 是平台上限，此次是雙連線／重連功能測試，未以壓測推估可支援的最大連線數。

### 隔離環境實測

GraphQL 在 UTC 12:59:37 擷取代表性用量與雙裝置測試批次：

| 項目 | 結果 |
| --- | --- |
| Worker | 538 筆成功、17 筆用戶端中斷、0 筆平台錯誤；平台共計 98 個子請求（含平台內部呼叫）。成功請求的 CPU 中位為 2.492 ms，p99 16.929 ms，最大 32.569 ms。用戶端中斷另列，最大 34.861 ms。 |
| D1 | 776 次讀查詢，實際讀 14,535 列；59 次寫查詢，實際寫 153 列。用相同 Worker 查詢及合成查詢索引重做 `光合作用` 搜尋，本課程實際讀 26 列、回 1 份候選；全部課程實際讀 218 列、回 8 份候選；兩次均寫 0 列。到期卡計數查詢實際讀 187 列（93 張到期卡、SQL 0.2611 ms）。 |
| WorkspaceSync | 平台有 71 次成功與 19 次用戶端中斷；active time 2.165 秒、CPU 72.789 ms、duration 0.2772 GB·s。另一份 UTC 12:55:49–12:57:17 的部分即時樣本包含 5 次訂閱、29 次變更推送、2 次撤銷。兩個瀏覽器驗證了實際 WSS、漏訊重連與清除；未把收不到的 Tail 事件當作零用量。 |

「今日複習」的瓶頸是大量卡片反覆跨 Worker 邊界解碼再組裝 JSON。同一組約 93 張到期卡的窄量測，基底 10 筆中位 10 ms、最大 25 ms；D1 組成逐列 JSON 並在 Worker 直接序列化後，9 筆中位 3 ms、最大 9 ms。最終整合部署用量樣本的 11 次窄量測均為 3 ms；混合功能樣本的 23 次中位 3 ms、最大 11 ms。回歸保留原排序、原到期時間、已畢業排除及版本守衛。少數其他路徑仍有 CPU 超過 10 ms 的樣本，測試中未觀測到 CPU 中止；不能把成功回應當作用量上限保證。

UTC 13:04 的完整刪課流程後，檢查實際 D1 的 26 門課、114 份筆記及 109 張卡片均為密文封套，撤回後仍有 AI 設定密文；阻止舊寫入的墓碑只保留不透明 ID。檢查未找到測試主密語、課名、卡面、提示詞、供應商金鑰／網址／模型等合成明文標記。未以此取代平台未開放的持久 Logs 查詢。

## 重現方式

1. 準備有權使用的 **隔離 Workers Free** Worker、獨立 D1、同 zone 的公開 Custom Domain 合成供應商。供應商不回 CORS 標頭；`GET /v1/models` 回固定模型，`POST /v1/chat/completions` 回當次 `requestId`、小結引用代號及逐字摘錄。再準備同 host 不同基底路徑、回 `307` 至 sentinel、回 `422` 和回非 JSON 的路徑。以本機忽略且權限 `0600` 的檔案放合成憑證，用部署設定碼初始化獨立的擁有者。
2. 在該版本執行 `npm ci`、`npm run build:deploy`。從 `wrangler.toml` 複製驗收設定到 `.env.acceptance.wrangler.json`，指定隔離名稱、Custom Domain 與 `DB` 綁定的驗收庫名／ID；保留 flags、assets、migrations 與 `WORKSPACE_SYNC`。先核對綁定，再執行：

   ```sh
   export WRANGLER_SEND_METRICS=false
   npx --no-install wrangler d1 migrations apply DB --remote -c .env.acceptance.wrangler.json
   npx --no-install wrangler deploy -c .env.acceptance.wrangler.json \
     --secrets-file .dev.vars.acceptance.owner.json \
     --var AI_RELAY_ENABLED:true --var "AI_RELAY_APP_HOSTS:$ACCEPTANCE_HOST"
   npx --no-install wrangler versions view "$ACCEPTANCE_VERSION" -c .env.acceptance.wrangler.json
   ```

3. 對同一驗收網址用兩個獨立瀏覽器設定檔登入。A 建課並更名、完成一份含 LaTeX／清單／表格及勘誤的 Cornell 筆記；B 同步後按課及跨課搜尋。在 A 走手動提示詞和合成供應商兩條路徑，核對每張卡認收前後 B 的卡庫。B 保持舊稿，讓 A 先儲存或刪課；B 的舊請求回 `409` 且草稿可取回。用 Playwright `routeWebSocket` 只扣住 B 收到的通知，關閉連線並恢復傳送，檢查重連後可讀取 D1 新版。測延遲寫入時用請求攔截扣住 B 的 `PUT`，收到 A 的提交結果後才放行，不變動版本欄位。
4. 用兩門獨立合成課驗證混排、畢業、B 舊評級拒絕及恢復排程。對其中一門保留已存的可搜尋筆記及一張來源已單獨刪除的卡，開啟刪除確認、先匯出，在本機讀取單一 `.md`，檢查草稿、候選卡、設定及 FSRS 進度均不在檔案中。再明確確認刪課，重查課程快照、課內筆記、跨課搜尋、今日複習及卡庫，確認資料移除、另一課不受影響。
5. A 同意並儲存供應商設定，B 解鎖讀取；A 更換網址後重做同意、再撤回，扣住 B 的 WSS 通知以保留舊同意，觀察只有無正文的 `HEAD` 被拒。使用受控 HTTPS 供應商重演成功、拒絕轉址、錯誤回覆；DNS 反例只用無目標主機的文件位址，記錄 A／AAAA 結果和 relay 的實際上游狀態。逐次核對供應商 Tail 的請求數及 sentinel。
6. 另建 8 課 × 12 筆記／卡片的合成用量基準。重做課內及跨課搜尋、同卡併發評級、反覆讀到期清單。用 `wrangler tail <驗收 Worker> --format json` 按 UTC、版本及路徑擷取 CPU、wall time 和結果，原始事件只在記憶體比對合成標記；同時保留 `https://sync.internal` 的 DO 路徑計數。用 D1 Query Insights 查看搜尋／刪除 SQL 的實際讀寫列數：

   ```sh
   npx --no-install wrangler d1 insights "$ACCEPTANCE_DB" \
     -c .env.acceptance.wrangler.json --time-period 1h --sort-by reads --limit 100 --json
   ```

   Cloudflare GraphQL 用 `scriptName`、`scriptVersion`、D1 `databaseId`、DO `namespaceId` 及 UTC 時段篩選：`workersInvocationsAdaptive` 取 `requests`、`subrequests`、`errors`、CPU 中位／p99／最大；`d1AnalyticsAdaptiveGroups` 取讀寫查詢與實際列數；`durableObjectsInvocationsAdaptiveGroups` 取請求及狀態，`durableObjectsPeriodicGroups` 取 CPU、active time 及 duration。先關閉測試 Socket，再等平台資料入庫；空結果不是 0。
7. 同驗收環境已有輔助工具時，可從 worktree 根目錄執行 `cloud-login-smoke.mjs`、`cloud-sync-smoke.mjs`、`cloud-relay-smoke.mjs --public-boundary` 和 `cloud-volume-seed.mjs --measure`／`--due-only`，並使用 `filter-worker-tail.py`、`cloud-metrics.py`。本機正式入口、失敗交易、兩種匯出狀態與草稿回歸：

   ```sh
   npm run test:install
   UTOMIND_FIXTURE_PORT=18890 UTOMIND_EDGE_PORT=18891 npm test -- \
     tests/e2e/owner-auth.spec.ts tests/e2e/course-deletion-http.spec.ts \
     tests/e2e/course-export.spec.ts tests/e2e/courses.spec.ts \
     tests/e2e/note-search.spec.ts --workers=1
   ```
