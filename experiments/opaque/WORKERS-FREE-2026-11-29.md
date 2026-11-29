# 2026-11-29：Workers Free 雲端實驗紀錄

**結論：首版由瀏覽器將一個主密語衍生為用途分離的登入雜湊及資料解鎖金鑰。** 最佳化 OPAQUE Worker 的冷 `POST /api/login/start`，正確主密語的 10 個不同版本、不同 isolate 全部超過 Workers Free 每請求 10 ms CPU 上限。逐筆 Tail 為 23–33 ms，同一批 GraphQL 單次請求為 23.269–33.803 ms。首版 Worker 只接收登入雜湊，D1 保存再加鹽雜湊的登入驗證值；資料解鎖金鑰留在瀏覽器，用來解開獨立的資料金鑰封套。

## 部署及核對

- 基底 `bb876cb`、受限實驗入口 `b1a90d8`，`compatibility_date = "2026-11-01"`。Rust 1.99.1、Wrangler 4.168.0、worker-build 0.8.7、wasm-bindgen 0.2.130、Binaryen 132；Rust release `opt-level=3`、fat LTO，Worker WASM `wasm-opt -O3`。
- 受限版本的 Worker WASM 442,589 bytes，SHA-256 `f7786f06e9e140d31ae80ff8641ffb177b23b8b2fe14873ba37474c54f0deb01`。Wrangler 回報版本上傳驗證的 Worker startup 1–3 ms；這不是登入請求的 CPU。
- 建立隔離 Worker 和同名 D1 `utomind-opaque-lab-df32007b`。同一帳戶中，獨立供應商測試 Worker 的一次性 `[limits] cpu_ms = 20` `versions upload` 於 UTC 11:22 被 Cloudflare API `100328` 拒絕：`CPU limits are not supported for the Free plan.` 該版本未上傳或啟用。Workers Free 也會回 `usageModel: standard`，不能用該欄位判帳戶方案。
- 專用 Custom Domain 使用全站 Basic Secret，`workers.dev` 和 Preview URLs 皆停用。正常 DNS 下，匿名頁面、JS、WASM 和四個 POST API 9/9 回入口 `401` 後才種入一筆合成資料。各組沿用同一測試註冊記錄、密文與伺服器設定。入口檢查 CPU 已計入。`npm run test:browser` 3/3 通過。

## 量測方法

- `workers.dev` 曾在 HKG 回 HTTP 500／Cloudflare `1101`；連只回 `401` 的純 JS、沒有 Assets/WASM/D1 的對照也重現（例：UTC 11:21，Ray `a621396c1ee39d7d-HKG`）。以下樣本皆經授權的 Custom Domain。`1101` 未納入 CPU 判定。
- Workers Observability REST Query 回 `403`；[Wrangler Tail](WORKERS-FREE.md#wrangler-oauth-無法查-workers-logs-時) 提供逐請求的 `cpuTime`／`wallTime`。Tail 遮蔽 URL 查詢值及 `Authorization`，按 Ray ID 並核對路徑及 isolate 與瀏覽器樣本配對。CPU 是整數毫秒；10 筆正確主密語冷啟動另以 Cloudflare GraphQL UTC 秒、版本、邊緣位置、狀態、`sum.requests=1`、`avg.sampleInterval=1` 比對微秒值，10/10 均超限。這 10 筆的 GraphQL `startupCpuTimeUs` 為 9,090–17,139 μs，平台另列，未加到每請求 CPU。
- 冷請求必須是目標版本、不同 isolate、`first=1`。暖請求須在同一 isolate 已成功處理 `login/start` 後，且 `first=0`。錯誤主密語在瀏覽器驗 KE2 失敗，未送 KE3；無效 KE3 只計 Worker 記錄 `opaque-lab verify-ke3` 的 `401`。

## 冷請求：HKG，UTC 11:30–11:38

[逐筆 CSV](WORKERS-FREE-SAMPLES.csv) 保留目標請求及其同一流程的另一請求。CPU 統計為整數毫秒、百分位取 nearest rank。10 次正確主密語的冷 `login/start` 全回 `200` 並成功解鎖；10/10 的 CPU 耗用仍超過門檻。

| 路徑 | 情境 | n | p50 | p95 | p99 | 最大 | >10 ms | CPU 中止 | 異常 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `login/start` | 正確主密語 | 10 | 24 | 33 | 33 | 33 | 10 | 0 | 0 |
| `login/start` | 錯誤主密語 | 9 | 19 | 34 | 34 | 34 | 6 | 0 | 0 |
| `login/start` | 無效 KE3 的前一請求 | 9 | 27 | 33 | 33 | 33 | 9 | 0 | 0 |
| `login/finish` | 正確主密語 | 9 | 17 | 23 | 23 | 23 | 8 | 0 | 0 |
| `login/finish` | 無效 KE3，Worker 回 `401` | 3 | 17 | 18 | 18 | 18 | 3 | 0 | 0 |

40 筆符合冷樣本條件，36 筆超過 10 ms。GraphQL 的 39 筆唯一配對與 Tail 無毫秒差異（微秒值無條件捨去至毫秒）。另有三筆 API 雖為 `first=1`，仍落在非目標版本，保留在 CSV 但未計入。無效 KE3 的第 4 次切換版本時 Wrangler 停在部署錯誤，未當成登入失敗或 CPU 中止。符合冷樣本條件的資料無 CPU 缺值。

## 暖請求：HKG，UTC 11:25–11:47

兩批各完成 330 個瀏覽器操作（各情境 110 次）和 550 筆 API。第一批快速送出，Tail 配對 150 筆；第二批在 API 請求間加 550 ms，配對 426 筆。合計 570 筆符合暖樣本條件，最高 9 ms；另有 6 筆雖配對但不符合暖樣本條件、524 筆沒有逐筆 CPU，[CSV](WORKERS-FREE-SAMPLES.csv) 保留其缺值。所有百分位均依實際配對的資料計算。

| 路徑 | 情境 | n | p50 | p95 | p99 | 最大 | >10 ms | CPU 中止 | 異常 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `login/start` | 正確主密語 | 55 | 3 | 5 | 7 | 7 | 0 | 0 | 0 |
| `login/start` | 錯誤主密語 | 129 | 3 | 5 | 8 | 9 | 0 | 0 | 0 |
| `login/start` | 無效 KE3 的前一請求 | 141 | 3 | 5 | 7 | 8 | 0 | 0 | 0 |
| `login/finish` | 正確主密語 | 116 | 2 | 3 | 5 | 5 | 0 | 0 | 0 |
| `login/finish` | 無效 KE3，Worker 回 `401` | 129 | 1 | 1 | 2 | 2 | 0 | 0 | 0 |

部分組的樣本數低於 runbook 建議。正確主密語的冷 `login/start` 已在 10 個獨立 isolate 反覆超限，足以選定首版備援登入。
