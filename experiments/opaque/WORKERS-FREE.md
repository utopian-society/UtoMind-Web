# Workers Free：OPAQUE CPU 量測

**2026-11-29 結論：冷 `login/start` 無法穩定符合 Workers Free 的 10 ms CPU 上限。** 首版採獨立登入憑證及本機主密語解鎖。見 [平台量測紀錄](WORKERS-FREE-2026-11-29.md)。

## 1. 確認環境與建置

- 確認測試帳戶使用 **Workers Free**，並具獨立測試 Worker、D1 和受限 HTTPS 主機名稱。採 [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-a-specific-hostname-custom-domain-or-path) 時，先在測試主機配置只限測試人員的 Allow 政策，再綁定 Worker，停用 `workers.dev` 和 Preview URLs。也可使用另經授權的下述全站 Secret 驗證。種入資料前用無憑證的乾淨設定檔確認頁面、靜態資產和 API 都被擋。只使用合成資料及專用測試主密語和伺服器設定。
- 依 [README](README.md) 安裝鎖定的工具，跑 `npm run test:browser`、`npm run build:browser`。`wrangler.toml` 用 `worker-build --release` 建置 Worker，Cargo 使用 `opt-level=3`、fat LTO、單一 codegen unit；Binaryen 再用 `wasm-opt -O3`。瀏覽器和 Worker 產物各自編譯；Argon2id 只在瀏覽器執行，Worker 在第一次需要時才解碼伺服器設定並在該 isolate 內重用。計時包含實驗的 Worker handler、D1 請求相關的 JS/WASM 處理及量測標記。
- 先做離線封裝檢查：`npx wrangler deploy --dry-run --outdir .wrangler/bundle`。記錄 commit、Rust/Wrangler/wasm-bindgen/Binaryen 版本、`compatibility_date`、Worker WASM 大小與 SHA-256。日後比較不同版本時保留相同的密碼學設定、D1 資料、量測標記和請求情境。

## 2. 取得授權後，準備平台上的測試資料

1. 在 `experiments/opaque/` 複製 `wrangler.toml` 為忽略追蹤的 `.cloud.toml`，填入專用 Worker `name` 與測試 `account_id`，把 `routes = []` 改成受 Access 保護的 [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#set-up-a-custom-domain-in-your-wrangler-configuration-file)，格式如 `routes = [{ pattern = "opaque-lab.example.net", custom_domain = true }]`。用 `npx wrangler d1 create <測試資料庫名> -c .cloud.toml` 建立獨立的 D1，將名稱及 ID 填到 `LAB_DB` binding。保留 `[observability]` 的 100% 取樣與 invocation logs。
2. 在授權的測試帳戶執行以下指令。`--secrets-file` 匯入剛生成的測試伺服器設定；不把值寫入設定檔的 `[vars]` 或終端紀錄。

   ```sh
   npx wrangler d1 migrations apply LAB_DB --remote -c .cloud.toml
   cargo run --locked --example setup -- .dev.vars.free
   npx wrangler deploy -c .cloud.toml --secrets-file .dev.vars.free
   ```

3. 核對部署路由、版本及 Access 保護後，從實驗頁註冊一筆合成資料。之後所有樣本沿用同一 D1 註冊記錄、伺服器設定與密文。輸入測試主密語在頁面操作；不要留存請求內容、HAR、Cookie、Access header 或伺服器設定值。

### 經授權使用專用 Worker Secret 限制入口

適用於無法設定 Cloudflare Access 的隔離測試。用一個新 `utomind-opaque-lab-…` Worker 和獨立 D1，從 `wrangler.toml` 複製 `.cloud.toml`，設定專用 Worker 名稱、帳戶及 `LAB_DB`。設定 `main = "scripts/restricted-worker.mjs"`，並在 `[assets]` 設定 `binding = "ASSETS"` 和 `run_worker_first = true`，保留 release 自訂建置。這會先檢查所有頁面、靜態資產與 API；通過後才交給原 WASM handler 或 Assets binding。入口檢查的 CPU 計入每個登入請求。

- 只開一個經授權的測試主機。使用專用 Custom Domain 時保留 `workers_dev = false`，只設一條 `routes = [{ pattern = "opaque-lab.example.net", custom_domain = true }]`；若使用專用 Worker 的 `workers.dev`，設 `workers_dev = true`、`routes = []`。兩者都保持 `preview_urls = false`，不要設定版本預覽別名。Cloudflare Access 路線另用原 `main` 和原 `run_worker_first` 設定。
- 依上節套用 migration 並產生 `.dev.vars.free`。在同一份不追蹤的 `0600` 檔案中加入獨立隨機的 `OPAQUE_LAB_GATE`，再用 `--secrets-file .dev.vars.free` 部署。這是 HTTPS Basic 驗證（使用者名稱 `opaque-lab`），只有測試人員持有它。入口在 Secret 缺少或格式錯誤時拒絕請求。

  ```sh
  node --input-type=module -e 'import { appendFileSync } from "node:fs"; import { randomBytes } from "node:crypto"; appendFileSync(".dev.vars.free", `OPAQUE_LAB_GATE=${randomBytes(32).toString("hex")}\n`);'
  npx wrangler deploy -c .cloud.toml --secrets-file .dev.vars.free
  ```

- 指定已核對的 `LAB_ORIGIN`（例如 `https://opaque-lab.example.net`，末尾不加 `/`）。先執行 `check` 確認匿名頁面、資產和四個 API 全回入口的 `401`；`seed` 會再查一次，通過才從乾淨瀏覽器設定檔種一份合成資料。將同一份 `.wrangler/browser-fixture.json` 保留在測試機上，後續使用不同的設定檔登入；它只儲存這次合成實驗的主密語和測試明文，權限 `0600`。請求輸出只有中繼資料。

  ```sh
  export PLAYWRIGHT_BROWSERS_PATH=0
  node scripts/sample-browser.mjs check "$LAB_ORIGIN"
  node scripts/sample-browser.mjs seed "$LAB_ORIGIN" > .wrangler/seed.jsonl
  node scripts/sample-browser.mjs warm "$LAB_ORIGIN" 100 > .wrangler/warm.jsonl
  ```

  在執行有憑證的 `seed` 前，先依第 4 節開始收集平台紀錄。`warm` 的次數是每種情境的嘗試次數；可在次數後加 `success`、`wrong-passphrase` 或 `invalid-ke3` 補單一情境。依實際 isolate 判斷是否為暖樣本。

## 3. 依各 HTTP 請求取樣

從「請求中繼資料」抄錄路徑、狀態、`sample`、UTC、isolate、首次標記及 Ray ID；另記操作情境與測試地區。`sample` 是隨機 UUID，不含憑證。建議至少在兩個不同時間或可用的邊緣位置量測，每個適用的「路徑 × 情境」蒐集至少 100 個暖樣本、10 個不同 isolate 的首請求樣本。順序執行一般操作，使用 Workers Logs 確認實際落在哪一組。

| 情境 | `/api/login/start` | `/api/login/finish` |
| --- | --- | --- |
| 正確主密語，按「登入並解鎖」 | `200` | `200`，瀏覽器解鎖 |
| 錯誤主密語，同一顆登入按鈕 | `200`，Worker 看不出主密語正誤 | 無請求，瀏覽器驗證 KE2 失敗 |
| 正確測試主密語，按「量測無效登入確認」 | `200` | `401` 且有 `opaque-lab verify-ke3`，表示走到 MAC 驗證；過期或未找到 challenge 的 `401` 另記 |

可另記錄首次註冊的 `/api/registration/start`（`200`）和 `/api/registration/finish`（`201`）；它們不是每次登入的請求。

- **暖樣本：** 同一版本、同一 isolate 上的後續請求（`first=0`）。量 `login/start` 的暖路徑前，確認同一 isolate 已成功跑過一次 `login/start`。如果 isolate 改變，依標記重新分類。
- **首請求樣本：** `X-Opaque-Lab-First: 1` 或同一 invocation 的 `opaque-lab … first=1` 日誌，代表該 WASM 實例收到的第一個 `/api/` POST。記下 `X-Opaque-Lab-Isolate`，不可重複計同一實例。單靠第一次開分頁、等候或重新部署不足以判定。此標記不聲稱量到平台的 WASM 載入或全域啟動時間；從部署輸出另記 `startup_time_ms`（平台有提供時）。
- **讓 `login/start` 成為首請求：** 合成資料註冊後，選一個尚無 API 流量的邊緣位置或啟用新的同配置版本。載入頁面後直接送目標登入操作，檢查版本與首請求標記。不要以 API 健康檢查預熱。
- **讓 `login/finish` 成為首請求：** 事先用 `npx wrangler versions upload -c .cloud.toml --tag <唯一標籤>` 上傳相同程式、D1 binding 與 secret 的新版本，保留相同主機與靜態資產。操作時勾選「暫停在送出登入確認前」，等舊版本完成 `login/start`、畫面顯示「已準備登入確認」，然後用 `npx wrangler versions deploy '<新版本 ID>@100' -c .cloud.toml` 切換。不要重整頁面；在原 challenge 的 5 分鐘有效期內按「送出登入確認」。只把 Logs 確認為新版本且 `first=1` 的 `login/finish` 歸入首請求組；若切換未生效、challenge 過期或未得到足夠首請求樣本，另外記錄並重做。驗證成功、無效證明都用這個方法測。
- 使用專用 Secret 的自動採樣時，以上傳命令帶 `--secrets-file .dev.vars.free`。以 `node scripts/sample-browser.mjs cold-start "$LAB_ORIGIN" success <新版本ID>...` 在載入頁面後切換版本，再開始登入；用 `cold-finish` 在暫停的 KE3 前切換版本。可指定 `success`、`wrong-passphrase`、`invalid-ke3` 情境；`cold-finish` 適用於 `success` 與 `invalid-ke3`。每次給一組尚未接過 API 流量的版本 ID；以平台回報的版本及 `first` 判定該列能否納入首請求樣本。

## 4. 從 Workers Logs 取得 CPU 與執行結果

在 **Workers & Pages → 測試 Worker → Observability → Invocations** 選擇量測時間。用 `/api/login/` 路徑和 invocation request URL 上的 `sample`（或 UTC／Ray ID）比對瀏覽器紀錄，展開同一筆 invocation：

- 記錄 `$workers.cpuTimeMs`、`$workers.wallTimeMs`、Worker 版本、HTTP 狀態及 invocation outcome。可先用 [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/) 篩選 `$workers.event.request.path`，查詢 `$workers.cpuTimeMs`。用 invocation log 的 CPU 欄位判定 10 ms；瀏覽器、Wrangler 本機耗時和 Worker 的 wall time 都不能代替。
- 即使沒有收到應用程式的回應 header，也依 `sample` 找平台 invocation；保留 `exceededCpu`、Cloudflare 錯誤代碼 `1102`、例外、缺失的 CPU 或無法分類的首請求。`1102` 也可能是記憶體限制，查平台 outcome 再歸因。`401` 且進入 KE3 驗證是預期的驗證拒絕，仍須量它的 CPU。
- 每筆只保留下列欄位，把資料匯出到測試紀錄；不要輸出整筆 log 或 network trace。逐組計算樣本數、p50、p95、p99、最大 CPU、超過 10 ms 的數量、超限中止和其他錯誤的數量。百分位可從低到高排序後取第 `ceil(p × n)` 筆。CPU 缺值單列，不當成 0。

  ```csv
  utc,sample,edge_location,version,path,scenario,isolate,first,reached_ke3,http,ray,outcome,cpu_ms,wall_ms
  ```

### Wrangler OAuth 無法查 Workers Logs 時

使用 Wrangler 即時 Tail。以下腳本只保留固定中繼資料欄位，包含逐次 invocation 的 `cpuTime`／`wallTime`（毫秒）、`opaque-lab verify-ke3` 是否出現與 `Authorization` 是否已遮蔽。Tail 會遮蔽 URL 的 `sample` 值，可用 Ray ID 比對瀏覽器與平台事件：Tail 不附 Ray ID 的邊緣位置後綴。若 Tail 對流量取樣導致配對率不足，放慢發送速度，例如設定 `OPAQUE_LAB_SPACING_MS=1100` 後重測。

```sh
mkdir -p .wrangler
node scripts/capture-tail.mjs .cloud.toml > .wrangler/tail.jsonl
```

採樣完成後輸出逐筆 CSV 與分組百分位。腳本比對請求路徑與 isolate；冷樣本須符合目標版本及不同 isolate 的 `first=1`，暖樣本須確認該 isolate 已執行一次成功的 `login/start`。缺值與未能分類的樣本保留在 CSV。Tail 的 CPU 欄位是整數毫秒；如遇 10 ms 邊界，須向 Workers Logs 或 GraphQL 核對精度再判定。

```sh
node scripts/report-cpu.mjs .wrangler/tail.jsonl .wrangler/warm.jsonl > .wrangler/worker-cpu.csv
```

可用 [GraphQL Analytics](https://developers.cloudflare.com/analytics/graphql-api/) 的 `workersInvocationsAdaptive` 交叉核對；`max.cpuTime` 與 `max.wallTime` 是微秒。用相同 UTC 秒、版本、邊緣位置、HTTP 狀態及 outcome 比對，只有 `sum.requests=1` 且 `avg.sampleInterval=1` 的唯一分組可對到單次請求。保留白名單欄位即可。

Cloudflare `1101` 是執行例外。若連不執行 OPAQUE 的受限入口或極小測試 Worker 都回 `1101`，先查入口與部署；沒有 invocation CPU 證據時，維持待驗。

## 5. 結論與再測

Workers Free 的 [CPU 上限](https://developers.cloudflare.com/workers/platform/limits/#cpu-time) 是**每次 HTTP 請求 10 ms**；不把兩個登入請求的 CPU 相加，也不以單次成功或平台偶爾容許超限判定通過。量測充分、各組穩定符合上限且沒有 CPU 中止，才支持後續正式登入工單採用 OPAQUE。建議預留給正式驗證及工作負載的 CPU 餘裕，接近上限時再測，並在建立正式擁有者前核對正式登入實作。

如果 CPU 接近上限，先用 [Wrangler 本機 CPU profiler](https://developers.cloudflare.com/workers/observability/dev-tools/cpu-usage/) 比對 `login/start` 的曲線運算與 setup 解析，以及 `login/finish` 的 D1/JS 序列化成本。一次只改一項，例如比較 `wasm-opt -O3` 與 `-Oz` 的穩定 CPU 和啟動成本；縮小序列化、保持有期限且一次性的登入狀態。再建置、跑全套本機測試並重做同一平台取樣矩陣；不縮減 KSF、MAC 驗證或解鎖條件。最佳化後仍無法穩定使用免費方案，後續採獨立登入憑證和瀏覽器本機主密語解鎖。無授權或關鍵樣本缺失時保持待驗，不選路線。
