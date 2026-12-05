# SCC-ACC

每日帳務自動化：下載中信網銀存款明細與 SHOPLINE 已結算餘額明細，匯入 SQL Server。

## 執行
雙擊批次檔：

- `中信網銀.bat`：登入中信 e-Cash，下載存款明細 CSV 並匯入 SQL
- `已結算餘額明細.bat`：下載 SHOPLINE 已結算餘額收支明細並匯入 SQL
- `run_shopline_payment_center_export.bat`：只下載 SHOPLINE 報表

第一次使用前，把 `.env.example` 複製成 `.env` 並填入帳密與 SQL 設定。

## 檔案位置（`work\`，不進 Git）
- `downloads\`：中信 CSV
- `shopline-downloads\`：SHOPLINE xlsx
- `traces\`：中信流程失敗時的截圖與 trace.zip
- `chrome-profile\`、`shopline-browser-profile\`：自動化用的瀏覽器設定檔（保存登入狀態）

## 免安裝版
`npm run package:portable` 會產生 `outputs\SCC-ACC-portable.zip`（內建 Node.js），
解壓縮、放入 `.env` 即可在其他電腦執行，不需安裝 Node.js。
