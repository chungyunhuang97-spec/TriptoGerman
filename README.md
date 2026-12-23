# 德國行程 2027

2027/1/11–1/23 德國・布拉格行程 Web App：法蘭克福（Heimtextil 1/12–15）→ 慕尼黑 → 布拉格。
手機以查看與現場導航為主，電腦方便排行程。同行的人可共同編輯。

## 功能

| 頁面 | 內容 |
|---|---|
| 總覽 | 倒數、城市夜數、待處理訂票（依截止日）、12 天時間軸（交通、景點、住宿一行看完） |
| 行程 | 電腦：左列表右地圖、拖曳排序。手機：全螢幕地圖 + 三段式底部抽屜 + 右下角新增按鈕 |
| 訂票 | 航班、交通、住宿、門票、出發準備；點狀態即可切換未訂 → 已訂 → 已付款 |
| 購物 | 各城市購物清單、退稅單據追蹤、逛街須知 |

- **地點搜尋**：Photon 即時聯想 + Nominatim 進階搜尋（Enter），範圍限德國、捷克，內建繁中別名（新天鵝堡 → Schloss Neuschwanstein）
- **選擇結果**：地圖飛過去，卡片自動帶入中文名、當地原名、地址、座標、類型
- **導航**：每張卡片有「在 Google Maps 開啟」與「導航」（大眾運輸），以「原名＋地址」查詢，會直接打開該地標頁面；設定中可改用 Apple 地圖
- **Google Maps 備案**：搜不到時可一鍵改到 Google Maps 查；在電腦把 Google Maps 網址貼進搜尋框即可直接加入行程（不使用 Google API，免費）
- **交通時間**：景點之間顯示步行・大眾運輸・開車各要多久（點一下展開逐步路線：哪站上車、往哪個方向、搭幾站；備援資料沒有逐步路線，點一下開啟地圖）。優先用 Google Routes API（含 U-Bahn／S-Bahn 路線名稱）；沒有金鑰或額度用完時，步行・開車用免費 OSRM，大眾運輸為估算
- **冬季規則**：戶外景點超出 11:00–15:00 會提示；德國週日排購物會提示；顯示日出日落、天氣（出發前 16 天內）
- **1/16 備案**：方案 A 新天鵝堡 / 方案 B Ingolstadt Village，可切換，地圖與交通跟著變
- **離線**：PWA，可加到主畫面；行程資料與看過的地圖會快取
- **雙時區**：台灣與德國・捷克目前時間

## 開發

```bash
npm install
npm run dev
```

## 共享編輯（Supabase）

已接上 Supabase 的 **wat-app** 專案（`.env.production`），行程用的資料表與函式都加了 `trip_` 前綴，和 wat-app 原本的資料互不影響。結構在 `supabase/schema.sql`。

1. 部署後打開網站 → 右上角設定 → 設定編輯 PIN →「建立共享旅程」
2. 把網址（含 `?t=...`）和 PIN 傳給同行的人；第一次編輯時輸入 PIN 即可
3. 之後都用這個網址開啟（可加到手機主畫面）

安全設計：表格不開放直接存取，所有讀寫都經過資料庫函式；讀取需要旅程連結，寫入需要 PIN（bcrypt 雜湊）。即時同步使用 Supabase Realtime broadcast。

## 部署

```bash
npx vercel --prod
```

`vercel.json` 已設定 SPA rewrite（`/api/*` 除外）。

### Google 交通時間（選用）

`api/directions.js` 是 Vercel serverless 函式，在伺服器端呼叫 Google Routes API，金鑰不會進前端。

1. 取得金鑰（擇一）：
   - **Maps Demo Key**：免綁帳單，每個 API 每天 100 次，僅供測試與原型
   - 一般金鑰：Google Cloud Console 建立專案、綁定帳單，啟用 **Routes API**，「API 限制」只勾 Routes API
2. Vercel 專案 → Settings → Environment Variables 新增 `GOOGLE_MAPS_API_KEY`（Production），重新部署

金鑰只放在 Vercel，不要加 `VITE_` 前綴（會被打包進前端），也不要寫進 repo。

以 Google 為優先；沒設定金鑰、額度用完或金鑰失效時，自動改用 OSRM 與估算值，之後（額度用完為 1 小時）再試 Google。每段路線用 2–3 次額度（步行超過 5 公里不查），Google 結果在瀏覽器快取 7 天、CDN 快取 1 天。

## 資料備註

- 預設景點座標為參考值，可重新搜尋覆蓋
- 回程：CI 068 1/22 10:30 布拉格 → 1/23 05:25 桃園；布拉格住宿 1/17–1/22 未訂
- 班次時間是建議值，實際以 DB Navigator、ČD 等訂票系統為準
