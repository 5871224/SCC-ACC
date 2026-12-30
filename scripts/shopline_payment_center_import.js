require("dotenv").config();

const fs = require("fs/promises");
const path = require("path");
const { spawnSync } = require("child_process");
const { connectSql, fetchLastImportedDate } = require("../src/db");
const { findShoplineGap, formatTableName, getShoplineAccountDetailConfig, insertShoplineAccountDetailRows } = require("../src/shopline_account_detail_import");
const { parseShoplineWorkbook } = require("../src/shopline");

function getArg(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

async function resolveWritableDir(preferredPath, fallbackPath, label) {
  const resolvedPreferred = path.resolve(preferredPath || fallbackPath);

  try {
    await ensureDir(resolvedPreferred);
    return resolvedPreferred;
  } catch (error) {
    const canFallback = !preferredPath || path.resolve(preferredPath) !== path.resolve(fallbackPath);
    if (!canFallback) {
      throw error;
    }

    const resolvedFallback = path.resolve(fallbackPath);
    await ensureDir(resolvedFallback);
    console.warn(
      `${label} directory "${resolvedPreferred}" could not be used (${error.code || error.message}); ` +
        `falling back to "${resolvedFallback}".`
    );
    return resolvedFallback;
  }
}

async function findNewestXlsxFile(dirPath, notBeforeMs = 0) {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  const candidates = [];

  for (const entry of entries) {
    if (!entry.isFile() || !/\.xlsx$/i.test(entry.name)) {
      continue;
    }

    const fullPath = path.join(dirPath, entry.name);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (stat && stat.mtimeMs >= notBeforeMs) {
      candidates.push({ fullPath, mtimeMs: stat.mtimeMs });
    }
  }

  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return candidates[0]?.fullPath || null;
}

function runDownloadScript() {
  const scriptPath = path.resolve(process.cwd(), "scripts", "shopline_payment_center_export.js");
  const result = spawnSync(process.execPath, [scriptPath], {
    stdio: "inherit",
    windowsHide: true,
  });

  if (result.status !== 0) {
    throw new Error(`SHOPLINE download flow failed with exit code ${result.status ?? "unknown"}.`);
  }
}

async function main({ page, pool: sharedPool, write, saveReport } = {}) {
  const dryRun = process.argv.includes("--dry-run");
  const filePath = getArg("--file");
  const downloadDir = await resolveWritableDir(
    process.env.SHOPLINE_DOWNLOAD_DIR,
    path.resolve(process.cwd(), "work", "shopline-downloads"),
    "SHOPLINE download"
  );

  let workbookPath = filePath ? path.resolve(filePath) : null;
  if (page) {
    const { exportReport } = require("./shopline_payment_center_export");
    workbookPath = await exportReport(page, downloadDir, saveReport);
  } else if (!workbookPath) {
    console.log("Running SHOPLINE download flow first...");
    const downloadStartedAt = Date.now();
    runDownloadScript();
    workbookPath = await findNewestXlsxFile(downloadDir, downloadStartedAt - 1000);
    if (!workbookPath) {
      throw new Error(`No SHOPLINE xlsx file was found in "${downloadDir}".`);
    }
  }

  console.log(`Parsing workbook: ${workbookPath}`);
  const parsed = await parseShoplineWorkbook(workbookPath);
  console.log(
    JSON.stringify(
      {
        workbookPath,
        worksheetName: parsed.worksheetName,
        headerRowNumber: parsed.headerRowNumber,
        rowCount: parsed.rows.length,
        metadata: parsed.metadata,
        firstRow: parsed.rows[0] || null,
        lastRow: parsed.rows[parsed.rows.length - 1] || null,
      },
      null,
      2
    )
  );

  if (dryRun) {
    return;
  }

  const pool = sharedPool || await connectSql();
  try {
    // Check before inserting, so the comparison uses what was in SQL before this run.
    const config = getShoplineAccountDetailConfig();
    // Only used for the gap warning, so a failed lookup must not stop the import.
    const lastImportedDate = await fetchLastImportedDate(pool, config.accountSubject, formatTableName(config)).catch(
      (error) => {
        console.warn(`查不到資料庫最後匯入日期（${error.message}），這次不檢查資料缺口。`);
        return null;
      }
    );
    const gap = findShoplineGap(lastImportedDate, parsed.rows);

    const insert = () => insertShoplineAccountDetailRows(pool, parsed.rows);
    const insertedCount = await (write ? write(insert) : insert());
    console.log(
      JSON.stringify(
        {
          workbookPath,
          importedCount: insertedCount,
          totalRows: parsed.rows.length,
        },
        null,
        2
      )
    );
    if (gap) {
      console.warn(
        [
          "",
          "==================================================================",
          "注意：SHOPLINE 資料可能有缺口",
          `資料庫最後一筆是 ${gap.from}，這次下載的報表最早只到 ${gap.to}。`,
          `${gap.from} 到 ${gap.to} 之間的交易可能沒有匯入（報表只涵蓋最近一週）。`,
          "請到 SHOPLINE 手動匯出這段期間的「已結算餘額收支明細」，再執行：",
          '  runtime\\node.exe scripts\\shopline_payment_center_import.js --file "下載的檔案路徑"',
          "（不是免安裝版的話，把 runtime\\node.exe 換成 node；重複的資料會自動跳過）",
          "若這段期間本來就沒有交易，可以忽略這則提醒。",
          "==================================================================",
        ].join("\n")
      );
    }
  } finally {
    if (!sharedPool) await pool.close().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
};
