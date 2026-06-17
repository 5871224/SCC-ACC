require("dotenv").config();

const fs = require("fs/promises");
const path = require("path");
const { spawnSync } = require("child_process");
const { connectSql } = require("../src/db");
const { insertShoplineAccountDetailRows } = require("../src/shopline_account_detail_import");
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

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const filePath = getArg("--file");
  const downloadDir = await resolveWritableDir(
    process.env.SHOPLINE_DOWNLOAD_DIR,
    path.resolve(process.cwd(), "work", "shopline-downloads"),
    "SHOPLINE download"
  );

  let workbookPath = filePath ? path.resolve(filePath) : null;
  if (!workbookPath) {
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

  const pool = await connectSql();
  try {
    const insertedCount = await insertShoplineAccountDetailRows(pool, parsed.rows);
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
  } finally {
    await pool.close().catch(() => {});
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
