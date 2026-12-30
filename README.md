# SCC-ACC 帳務匯入

在 Windows x64 使用 Google Chrome 下載報表並匯入 SQL Server。執行前請確認電腦能連到資料庫。

## 第一次使用

1. 免安裝版請完整解壓縮 ZIP，進入 SCC-ACC-portable 資料夾。內含 Node.js 和套件。若從 GitHub 下載原始碼，請先安裝 Node.js LTS，並在專案根目錄執行 `npm ci`。
2. 複製 `.env.example` 為 `.env`，填入 SQL Server、帳戶科目和所需的網銀或 SHOPLINE 設定。已有設定檔可直接放在批次檔旁。Chrome 若裝在其他位置，請將 `CTBC_CHROME_PATH` 設為 chrome.exe 的完整路徑。
3. 每次執行一個批次檔。三個入口都會寫入資料庫，請勿同時執行。

| 批次檔 | 功能 |
| --- | --- |
| 一鍵匯入.bat | 使用 SHOPLINE 專用 Chrome 設定檔，以兩個分頁同時下載中信和 SHOPLINE 報表，依完成順序寫入資料庫。單邊失敗時會等另一邊完成。雙擊啟動後，完成時自動關閉專用瀏覽器和命令視窗。可在 `work/import.log` 查看時間、警告及結果（exit=0 為成功）。 |
| 中信網銀.bat | 下載存款明細 CSV 並匯入。預設從 4 天前開始查，必要時回查到該帳戶最後交易日，最多回查約 6 個月。 |
| 已結算餘額明細.bat | 下載 SHOPLINE 已結算餘額收支明細並匯入。首次使用或登入失效時，請在開啟的視窗登入。 |

SHOPLINE 會跳過符合重複條件的交易。若報表最早交易日晚於資料庫最後交易日，程式會提醒可能有缺口。確認有漏單時，請手動匯出該期間報表，在免安裝版根目錄用 PowerShell 執行以下指令，將路徑換成實際檔案。原始碼版請把 `.\runtime\node.exe` 換成 `node`。

```powershell
.\runtime\node.exe scripts\shopline_payment_center_import.js --file "C:\報表\補匯.xlsx"
```

預設下載位置為 `work\downloads` 和 `work\shopline-downloads`。請勿分享含帳密的 `.env` 或含報表和瀏覽器登入資料的 `work`。

## 從原始碼製作免安裝版

在 Windows x64 安裝 Node.js 後，於專案根目錄依序執行以下指令。

```powershell
npm ci
npm run package:portable
```

產物為 `outputs\SCC-ACC-portable.zip`。每次打包會更新 ZIP，不含專案的 `.env` 和 `work`。解壓後可執行 `.\runtime\node.exe scripts\check-date-gap.js` 離線檢查日期與缺口判斷。
