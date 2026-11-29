# 2026-11-29：Workers Free 雲端實驗紀錄

**結論：首版採獨立登入憑證與瀏覽器本機主密語解鎖。** 最佳化 OPAQUE Worker 的冷 `POST /api/login/start`，正確主密語的 10 個不同版本、不同 isolate 全部超過 Workers Free 每請求 10 ms CPU 上限。逐筆 Tail 為 23–33 ms，同一批 GraphQL 單次請求為 23.269–33.803 ms。

## 部署及核對

- 基底 `bb876cb`、受限實驗入口 `b1a90d8`，`compatibility_date = "2026-11-01"`。Rust 1.99.1、Wrangler 4.168.0、worker-build 0.8.7、wasm-bindgen 0.2.130、Binaryen 132；Rust release `opt-level=3`、fat LTO，Worker WASM `wasm-opt -O3`。
- 受限版本的 Worker WASM 442,589 bytes，SHA-256 `f7786f06e9e140d31ae80ff8641ffb177b23b8b2fe14873ba37474c54f0deb01`。Wrangler 回報部署驗證的 Worker startup 1 ms；這不是登入請求的 CPU。
- 建立隔離 Worker 和同名 D1 `utomind-opaque-lab-df32007b`。同一帳戶中，獨立供應商測試 Worker 的一次性 `[limits] cpu_ms = 20` `versions upload` 於 UTC 11:22 被 Cloudflare API `100328` 拒絕：`CPU limits are not supported for the Free plan.` 該版本未上傳或啟用。Workers Free 也會回 `usageModel: standard`，不能用該欄位判帳戶方案。
- 專用 Custom Domain 使用全站 Basic Secret，`workers.dev` 和 Preview URLs 皆停用。正常 DNS 下，匿名頁面、JS、WASM 和四個 POST API 9/9 回入口 `401` 後才種入一筆合成資料。各組沿用同一測試註冊記錄、密文與伺服器設定。入口檢查 CPU 已計入。`npm run test:browser` 3/3 通過。

## 量測方法

- `workers.dev` 曾在 HKG 回 HTTP 500／Cloudflare `1101`；連只回 `401` 的純 JS、沒有 Assets/WASM/D1 的對照也重現（例：UTC 11:21，Ray `a621396c1ee39d7d-HKG`）。以下樣本皆經授權的 Custom Domain。`1101` 未納入 CPU 判定。
- Workers Observability REST Query 回 `403`；[Wrangler Tail](WORKERS-FREE.md#wrangler-oauth-無法查-workers-logs-時) 提供逐請求的 `cpuTime`／`wallTime`。Tail 遮蔽 URL 查詢值及 `Authorization`，按 Ray ID 並核對路徑及 isolate 與瀏覽器樣本配對。CPU 是整數毫秒；10 筆正確主密語冷啟動另以 Cloudflare GraphQL UTC 秒、版本、邊緣位置、狀態、`sum.requests=1`、`avg.sampleInterval=1` 比對微秒值，10/10 均超限。
- 冷請求必須是目標版本、不同 isolate、`first=1`。暖請求須在同一 isolate 已成功處理 `login/start` 後，且 `first=0`。錯誤主密語在瀏覽器驗 KE2 失敗，未送 KE3；無效 KE3 只計 Worker 記錄 `opaque-lab verify-ke3` 的 `401`。

## 初次結果

2026-11-29 11:30–11:31 UTC，HKG。[逐筆 CSV](WORKERS-FREE-SAMPLES.csv) 保留 10 個首 `login/start` 和同一流程的 `login/finish`。CPU 排序取 nearest rank；冷 `login/start`：n=10、p50 24 ms、p95/p99/最大值 33 ms、超過 10 ms 為 10/10。10 次都回 `200` 且成功解鎖，沒有 CPU 中止或缺值；HTTP 成功仍不能滿足規格的 10 ms 門檻。

較早的暖請求快速批次完成 330 個瀏覽器操作（各情境 110 次）和 550 筆 API；Tail 因取樣只有 150 筆可配對，149 筆符合暖樣本條件，CPU 最大 8 ms。其餘 400 筆沒有逐筆 CPU，不算通過。
