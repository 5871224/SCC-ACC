require("dotenv").config();

const fs = require("fs/promises");
const path = require("path");
const { launchPersistentContext } = require("./browser");
const { parseCtbcCsv } = require("./csv");
const { connectSql, fetchLastImportedDate, importTransactionsFromCsv } = require("./db");
const { downloadCtbcCsv } = require("./ctbc");

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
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

function buildCtbcJob(env, prefix, label) {
  const companyId = env[`${prefix}_COMPANY_ID`];
  const userId = env[`${prefix}_USER_ID`];
  const password = env[`${prefix}_PASSWORD`];
  const accountMatch = env[`${prefix}_ACCOUNT_MATCH`] || "";
  const accountSubject = env[`${prefix}_ACCOUNT_SUBJECT`] || "";

  if (!companyId || !userId || !password || !accountSubject) {
    return null;
  }

  return {
    label,
    credentials: {
      companyId,
      userId,
      password,
    },
    accountMatch,
    accountSubject,
  };
}

function getConfiguredCtbcJobs(env) {
  return [
    buildCtbcJob(env, "CTBC", "第一個網銀"),
    buildCtbcJob(env, "CTBC2", "第二個網銀"),
  ].filter(Boolean);
}

const LAST_DATE_TIMEOUT_MS = 15000;

// With SQL available, reach back to the last imported day so missed days are filled in.
// This only widens the query range, so any problem falls back to the default 4 days
// instead of holding up the download.
async function getLastImportedDateSafely(pool, job) {
  if (!pool) {
    return null;
  }

  console.log(`${job.label}：查詢資料庫最後匯入日期...`);
  let timer;
  try {
    return await Promise.race([
      fetchLastImportedDate(pool, job.accountSubject),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`超過 ${LAST_DATE_TIMEOUT_MS / 1000} 秒沒有回應`)),
          LAST_DATE_TIMEOUT_MS
        );
      }),
    ]);
  } catch (error) {
    console.warn(`${job.label}：查不到最後匯入日期（${error.message}），改查最近 4 天。`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function runCtbcJob(page, job, downloadDir, shouldImport, pool, { write, saveReport } = {}) {
  const lastImportedDate = await getLastImportedDateSafely(pool, job);
  const downloadedFile = await downloadCtbcCsv({
    page,
    saveReport,
    credentials: job.credentials,
    accountMatch: job.accountMatch,
    lastImportedDate,
    downloadDir,
  });

  if (!downloadedFile) {
    console.log(`${job.label}：無新資料`);
    return;
  }

  const transactions = await parseCtbcCsv(downloadedFile);
  console.log(
    JSON.stringify(
      {
        job: job.label,
        downloadedFile,
        rowCount: transactions.length,
        firstRow: transactions[0] || null,
      },
      null,
      2
    )
  );

  if (shouldImport) {
    const insert = () => importTransactionsFromCsv(pool, job.accountSubject, transactions);
    const result = await (write ? write(insert) : insert());
    console.log(JSON.stringify({ job: job.label, imported: result }, null, 2));
  }
}

async function runBoth(downloadDir) {
  const { saveReport } = require("./browser");
  const { main: shopline } = require("../scripts/shopline_payment_center_import");
  const profileDir = path.resolve(process.env.SHOPLINE_CHROME_PROFILE_DIR || "work/shopline-browser-profile");
  const { context, close } = await launchPersistentContext({ profileDir });
  let pool;
  try {
    pool = await connectSql();
    const bankPage = context.pages()[0] || await context.newPage();
    const shopPage = await context.newPage();
    await bankPage.bringToFront();
    // Only serialize inserts within this run: both flows may allocate IDs in the same table.
    let tail = Promise.resolve();
    function write(insert) {
      const result = tail.then(insert);
      tail = result.catch(() => {});
      return result;
    }
    async function bank() {
      const jobs = getConfiguredCtbcJobs(process.env);
      if (!jobs.length) throw new Error("No CTBC jobs configured");
      for (const job of jobs) await runCtbcJob(bankPage, job, downloadDir, true, pool, { write, saveReport });
    }
    const results = await Promise.allSettled([
      bank(), shopline({ page: shopPage, pool, write, saveReport }),
    ]);
    for (const [i, result] of results.entries()) {
      const failed = result.status === "rejected";
      if (failed) {
        console.error(result.reason);
        process.exitCode = 1;
      }
      console.error(new Date().toISOString(), i ? "SHOPLINE" : "CTBC", failed ? "exit=1" : "exit=0");
    }
  } finally {
    if (pool) await pool.close().catch(() => {});
    await close();
  }
}

async function main() {
  const csvPath = getArg("--csv");
  const shouldDownload = process.argv.includes("--download");
  const shouldImport = process.argv.includes("--import");
  const downloadDir = await resolveWritableDir(
    process.env.CTBC_DOWNLOAD_DIR,
    path.resolve(process.cwd(), "work", "downloads"),
    "Download"
  );
  if (process.argv.includes("--both")) {
    return runBoth(downloadDir);
  }
  const profileDir = await resolveWritableDir(
    process.env.CTBC_CHROME_PROFILE_DIR,
    path.resolve(process.cwd(), "work", "chrome-profile"),
    "Chrome profile"
  );

  if (shouldDownload) {
    const { context, close } = await launchPersistentContext({ profileDir, downloadDir });
    let pool = null;
    try {
      const existingPages = context.pages();
      const blankPage = existingPages.find((candidate) => candidate.url() === "about:blank");
      const page = blankPage || (await context.newPage());
      await page.bringToFront();

      for (const candidate of existingPages) {
        if (candidate !== page && candidate.url() === "about:blank") {
          await candidate.close().catch(() => {});
        }
      }

      const jobs = getConfiguredCtbcJobs(process.env);
      if (!jobs.length) {
        throw new Error("No CTBC jobs were configured. Fill CTBC_* and CTBC2_* in .env.");
      }

      if (shouldImport) {
        pool = await connectSql();
      }

      for (const job of jobs) {
        await runCtbcJob(page, job, downloadDir, shouldImport, pool);
      }
    } finally {
      if (pool) {
        await pool.close().catch(() => {});
      }
      await close();
    }

    return;
  }

  if (!csvPath) {
    console.log("Project skeleton is ready.");
    console.log(`Download directory: ${downloadDir}`);
    console.log("Next step: fill .env, then run `npm run download` for the Playwright flow.");
    return;
  }

  const transactions = await parseCtbcCsv(csvPath);
  if (shouldImport) {
    const pool = await connectSql();
    try {
      const result = await importTransactionsFromCsv(
        pool,
        process.env.CTBC_ACCOUNT_SUBJECT,
        transactions
      );
      console.log(JSON.stringify({ imported: result }, null, 2));
    } finally {
      await pool.close().catch(() => {});
    }
    return;
  }

  console.log(
    JSON.stringify(
      {
        file: csvPath,
        rowCount: transactions.length,
        firstRow: transactions[0] || null,
        lastRow: transactions[transactions.length - 1] || null,
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
