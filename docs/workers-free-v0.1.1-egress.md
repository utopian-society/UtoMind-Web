# v0.1.1：Workers Free 公網出站驗收

**2026-11-30｜隔離 Workers Free 依現行門檻通過。** 已重驗公開 HTTPS 轉發、撤回、拒絕轉址和明文邊界，API 模式設定已合入 v0.1.1 候選分支。現行正式 v0.1.0 部署維持 `AI_RELAY_ENABLED="false"`。

## 現行驗收門檻

2026-11-30，擁有者確認 **API 模式是 v0.1.1 必要發版條件**，選擇採 Cloudflare 託管 Workers 的[出站代理安全模型](https://developers.cloudflare.com/workers/reference/security-model/#api-design)及 [`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public) 的文件承諾作為平台信任邊界。工單 01 以同一轉發程式、出站路徑和相容性設定在隔離 Workers Free 重驗受控公開 HTTPS、撤回、轉址和明文邊界；隔離驗收通過才解除工單 02 的阻擋。

IPv4／IPv6 在 DNS 解析結果變動時的實際連線前判定仍未獨立驗證。本次使用受控公開 HTTPS 供應商，IP 案例只驗證 App 的網址字串判斷；DNS 預查、逾時和本機執行結果均未充當託管出站證據。

## 2026-11-30 隔離 Workers Free 驗收

- **部署來源：** Git 快照 `63ba690a240e5b4f9f4aa7a0b60d3b972c3891db` 執行 `npm run build:deploy`，以 Wrangler `4.168.0` 部署；透過 HTTPS 下載的 App 原始碼封存已核對為同一提交。帳戶訂閱查詢沒有 Workers 付費訂閱；Cloudflare 預設使用 [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/)。
- **隔離資源：** App `utomind-v011-api-acceptance`（Worker 版本 `ed22e7d4-4819-41a9-967e-e64066b005f0`）、專用 D1 `utomind-v011-api-acceptance`（migrations 至 `0012_review_queue.sql`）、無 D1 的合成供應商 `utomind-v011-api-acceptance-provider`（Worker 版本 `898929b4-157d-460b-85af-ba4e2b07d55a`）。兩者只有各自一個、同帳戶同 zone 的公開 HTTPS Custom Domain；`workers.dev` 與預覽網址均關閉。
- **部署設定：** Cloudflare 版本資料確認 `compatibility_date = 2026-11-23`、`global_fetch_strictly_public` 和 `cache_option_overrides_cache_control`。隔離 App `AI_RELAY_ENABLED="true"`，`AI_RELAY_APP_HOSTS` 為唯一的隔離 App 主機，`DB` 只綁專用 D1。轉發走全域 `fetch()`、`redirect: manual`、`cache: no-store`。部署配置停用持久 Workers Logs 和 Traces；驗收採即時 Tail。

通過批次：2026-11-30 UTC 03:38:53–03:39:11。以兩個獨立 Chromium 設定檔登入並解鎖合成擁有者。

| 驗收條件 | 雲端實測結果 |
| --- | --- |
| 自填網址、同意、列模型 | 擁有者填入同 zone 公開 HTTPS 供應商基底網址並同意，兩次列模型均成功。同一供應商路徑收到兩筆 `GET /models`（`200`）；另直接核對供應商回應沒有 CORS 允許標頭，瀏覽器操作 App 時沒有跨來源請求。 |
| 有效 chat | 合成供應商收到一筆 `POST /chat/completions`（`200`），核對當次請求識別碼、模型與合成小結；瀏覽器接受回覆和來源引用，顯示並認收一張候選卡（`201`）。 |
| 撤回與設定密文 | 第二個瀏覽器解密讀回已儲存設定，以同一授權送 `HEAD`：撤回前 `204`，第一個瀏覽器撤回後 `403`；持舊授權的 `POST` 也回 `403 ai_consent_required`，供應商無新增命中。D1 保留原設定密文且清除同意；草稿撤回回 `204`，D1 無殘留草稿。 |
| App 自身主機與 IP 網址 | 瀏覽器拒絕自身主機及 IPv4／IPv6 字面值，未送同意或轉發。Worker 也對三個字串回 `400`：自身主機 `ai_destination_is_app`、IP 字串 `invalid_ai_destination`。測例持有的授權只綁公開合成供應商，沒有授權或連線至 IP 字面值。 |
| 轉址、失敗與快取 | 供應商 `307`、`422` 及 `200` 非 JSON 各一筆，App 均回 `502`、固定錯誤碼及上游狀態；轉址目的路徑無命中，App 不回上游正文、`Location`、`Set-Cookie` 或合成上游標頭。16 筆受檢 App 回應均有 `Cache-Control: no-store`；供應商收到的六筆轉發均有 `no-store` 或 `no-cache`，未收到 App Cookie、`X-UtoMind-AI-Grant` 或測試用 App 私有標頭。 |
| 明文與脫敏 | 比對八張 D1 表、33 筆 App [即時 Tail](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/) 事件及三筆瀏覽器轉發診斷，未找到測試金鑰、服務網址、模型、提示詞、AI 回覆或上游錯誤標記。供應商 Tail 同版本、同批次合計七筆（六筆轉發、一筆直接 CORS 核對），正常與異常路徑均有紀錄。未直接檢視平台內部快取或持久觀測後端。 |

App 回應 Ray ID：列模型 `a626d28709d809d4-HKG`、chat `a626d29f7a8f09d4-HKG`、撤回後 `HEAD` `a626d2b2cbed1093-HKG`、轉址拒絕 `a626d2bf4a3509d4-HKG`。脫敏樣本及可供後續隔離驗收沿用的腳本已保存至本機工作區 `.artifacts/v011-resume/api/`。

## 新版卡面的隔離驗收

以 `1fccb41` 建置的候選在隔離 Workers Free 經同 zone 公開 HTTPS 合成供應商，兩輪完成新版產卡、認收及改寫。兩輪撤回後，持舊授權的 `HEAD` 與 `POST` 均回 `403`。成功的 `completions` 以 HTTP 狀態、Ray ID 及供應商 Tail 核對；App Tail 未取得這些成功樣本。脫敏紀錄存於本機 `.artifacts/v011-resume/api/structured-replies-evidence.json`。

## 歷史調查：改採平台文件承諾前

以下保留原工單門檻、證據與設計複查。當時要求獨立證明平台連線前的位址判定，所記阻擋結論適用於當時的門檻。

**2026-11-30｜工單 01 首次驗收未通過。** 當時的證據不足以確認託管 Workers 會在實際連線前拒絕非公網 IPv4／IPv6，且在 DNS 解析結果改變後仍會執行這項檢查。因此工單 02 當時仍受阻，正式環境保留 `AI_RELAY_ENABLED="false"` 與手動模式。

### 隔離部署與既有證據

[首版雲端驗收](workers-free-acceptance.md#ai-出站與明文邊界)於 2026-11-29 使用單一隔離 Workers Free App（應用程式 `12c6d52`、Worker 版本 `850cda37`、Wrangler `4.168.0`）、獨立 D1 和合成擁有者。同 zone 的受控 OpenAI-compatible 合成供應商掛公開 HTTPS Custom Domain。只有隔離部署覆寫 `AI_RELAY_ENABLED="true"`，`AI_RELAY_APP_HOSTS` 只列隔離 App 的主機。

該版與工單基底 `4b2f581` 的[出站程式](../worker/core/src/ai_relay.rs)及[相容性設定](../wrangler.toml)一致：`compatibility_date = 2026-11-23`、`global_fetch_strictly_public`、`cache_option_overrides_cache_control`，走全域 `fetch()`，排除 App 自身主機，使用 `redirect: manual` 和 `cache: no-store`。

| 驗收條件 | 結果與範圍 |
| --- | --- |
| 自填網址、同意、列模型 | 既有流程由擁有者填入基底網址並同意，經 App 的 `/api/ai-relay/models` 成功列模型；供應商 Tail 有 `GET /models` 的 `200`（相對於基底路徑），證實同 zone 的公開 Custom Domain 有命中。 |
| 撤回與轉址 | 既有流程中，撤回後尚未更新的裝置發出前置 `HEAD`，App 回 `403`，供應商沒有新增命中；供應商回 `307` 時也沒有命中轉址目的地。這是 `850cda37` 的行為；後續的草稿撤回流程未在本次重驗。 |
| 明文與脫敏 | 既有驗收在 D1 與即時 Tail 樣本未發現合成明文標記，AI 設定仍為密文。正常與失敗回應均有 `Cache-Control: no-store`；上游失敗時 App 回 `502`、固定錯誤碼（適用時附上游狀態碼），不回上游正文或 `Location`。隔離版只開 invocation logs，Traces 關閉；持久 Observability 查詢回 `403`，Cloudflare 內部快取也未獨立查驗。 |

本次複核本機留存的 `.artifacts/workers-free-acceptance/provider-tail.jsonl` 和 `app-tail.jsonl`：2026-11-29 UTC 12:56、12:58、13:00 各有 7 筆供應商事件，方法與狀態分布相同；App 樣本可見列模型前置 `HEAD` 的 `403` 與轉發失敗的 `502`。留存的 Tail 只有部分請求的中繼資料，無法重建完整流程或連線決策。本次沿用既有正向驗收，未向隔離部署重送請求。

### Cloudflare 證據與判定

- [相容性旗標](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)說明全域 `fetch()` 依公開路由處理，同 zone 請求回到 Cloudflare 公開入口。[安全模型](https://developers.cloudflare.com/workers/reference/security-model/#api-design)說明託管 Workers 的出站 HTTP 代理限制對內部服務的存取。兩份文件均未說明代理或後續連線層是否在連線前檢查實際選用的 IPv4／IPv6 位址，以及 DNS 重解析或切換位址時是否重做檢查。
- [Fetch 文件](https://developers.cloudflare.com/workers/runtime-apis/fetch/#fetch-a-hostname-in-a-partial-cname-zone)明示旗標在本機 `workerd` 不生效；[開源旗標原始碼](https://github.com/cloudflare/workerd/blob/8035f89db59cc678e73b83fb547b8294e4cc204d/src/workerd/io/compatibility-date.capnp#L507-L512)所述的預設私有 IP 過濾屬於開源執行環境，不能作為託管 Workers Free 的證據。
- 首版對 DNS 指向文件位址的樣本，記錄 IPv4（`A`）上游 [`522`](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-522/) 逾時、IPv6（`AAAA`）上游 [`403`](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-403/) 原因未獲歸因，App 均回 `502`。樣本沒有實際選用的目的 IP、連線前拒絕原因或 DNS 解析變動的紀錄；一次 DNS 預查也無法證明後續連線採用同一結果。

依當時門檻，解除阻擋須有適用於同一路徑及設定的 Cloudflare 官方說明或平台證據，證明實際連線前會拒絕非公網 IPv4／IPv6，且 DNS 解析結果改變時仍會執行這項檢查。

### Cloudflare 支援機制的限制

單一 Workers Free 部署須讓擁有者自填公開 HTTPS 的 OpenAI-compatible 供應商網址，無須部署者預先登錄供應商。當時複查的條件包括保留原網域的 SNI 與 TLS 憑證主機名驗證，以及獨立證明在實際連線前拒絕非公網 IPv4／IPv6，包括 DNS 解析結果變動時。當時的證據未顯示下列機制能同時滿足這些條件：

- **全域 `fetch()` 與 Node HTTP。** [Workers 不支援直接對 IP 發出 HTTP 子請求](https://developers.cloudflare.com/workers/platform/known-issues/#fetch-to-ip-addresses)；[`resolveOverride`](https://developers.cloudflare.com/workers/runtime-apis/request/#the-cf-property-requestinitcfproperties)只能在兩個主機名均位於自己的 zone 時改用另一個名稱解析，無法鎖定實際目的 IP。[Node HTTP](https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/#request)沿用全域 `fetch()`，不支援 `lookup` 或 `createConnection`。
- **TCP sockets。** [出站 TCP sockets 封鎖 Cloudflare IP](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations)，無法涵蓋使用 Cloudflare [代理 DNS 記錄](https://developers.cloudflare.com/dns/proxy-status/#proxied-records)的公開供應商。
- **代管轉發。** [VPC Service](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/) 和 [AI Gateway 自訂供應商](https://developers.cloudflare.com/ai-gateway/configuration/custom-providers/#create-a-custom-provider)須預先註冊目的地；[Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/usage/egress-control/#intercept-outbound-requests) 和 [Outbound Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/) 可攔截請求，仍未提供可鎖定實際目的 IP 的 HTTP 路徑。
- **Workers VPC Network + Gateway。** [此路徑支援公網出站](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/#egress-to-the-public-internet)，但一般 Gateway Network／HTTP 封鎖在[初次 TCP SYN 送出之後](https://developers.cloudflare.com/cloudflare-one/traffic-controls/order-of-enforcement/#filter-tcp-syn-packets-with-cloudflare-network-firewall)才生效；封包層阻擋僅限 [Enterprise](https://developers.cloudflare.com/cloudflare-network-firewall/)，[Gateway Forward](https://developers.cloudflare.com/cloudflare-one/traffic-controls/integrate-workers/forward-traffic/#known-limitations) 會丟棄符合轉發政策的 Workers VPC 流量。DNS 的 [`Resolved IP`](https://developers.cloudflare.com/cloudflare-one/traffic-controls/dns-policies/#resolved-ip)比對解析回覆，文件未保證允許的位址就是每次實際連線所用的位址。

**API 模式是 v0.1.1 的必要發版條件。** 依當時門檻，工單 02 曾受阻、v0.1.1 當時不具發版資格；手動模式不能替代這項發版條件。
