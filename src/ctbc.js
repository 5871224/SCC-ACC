const fs = require("fs/promises");
const path = require("path");

const CTBC_BASE_URL = "https://ecash.ctbcbank.com/PCMS/index";
const ctbcStartedAt = Date.now();

function logStep(message) {
  const elapsed = String(Date.now() - ctbcStartedAt).padStart(6, " ");
  console.log(`[+${elapsed}ms] ${message}`);
}

function getCsvFallbackFilename() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const timestamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `CTBC_${timestamp}.csv`;
}

function formatCtbcDate(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}

const DEFAULT_QUERY_DAYS = 4;
const CTBC_MAX_HISTORY_MONTHS = 6; // e-Cash only offers the last six months

// Normally query the last 4 days, as before. If the newest transaction already in SQL is
// older than that (e.g. nobody ran this over a long holiday), start from that day instead so
// the missed days are filled in; duplicates are skipped by the import. CTBC only keeps six
// months, so never go back further than that.
function getCtbcQueryStartDate(lastImportedDate, today = new Date()) {
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());

  let start = new Date(startOfToday);
  start.setDate(start.getDate() - DEFAULT_QUERY_DAYS);

  if (lastImportedDate && lastImportedDate < start) {
    start = new Date(lastImportedDate.getFullYear(), lastImportedDate.getMonth(), lastImportedDate.getDate());
  }

  const earliest = new Date(startOfToday);
  earliest.setMonth(earliest.getMonth() - CTBC_MAX_HISTORY_MONTHS);
  earliest.setDate(earliest.getDate() + 1);
  const clamped = start < earliest;

  return { startDate: formatCtbcDate(clamped ? earliest : start), clamped };
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(filePath, timeoutMs = 10000) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (await fileExists(filePath)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  return false;
}

async function clickIfPresent(locator) {
  if (!(await locator.count())) {
    return false;
  }

  const visible = await locator.isVisible().catch(() => false);
  if (!visible) {
    return false;
  }

  const enabled = await locator.isEnabled().catch(() => true);
  if (!enabled) {
    return false;
  }

  await locator.click({ timeout: 1000 }).catch(() => {});
  return true;
}

async function closeCookieBanner(page) {
  const cookieButton = page.getByRole("button", { name: "我知道了" });
  await clickIfPresent(cookieButton);
}

async function confirmReLoginIfPresent(page) {
  const confirmLoginButton = page.getByRole("button", { name: "確認登入" });
  if (!(await confirmLoginButton.count())) {
    return false;
  }

  const visible = await confirmLoginButton.isVisible().catch(() => false);
  if (!visible) {
    return false;
  }

  logStep("Detected CTBC re-login confirmation modal. Confirming login.");
  await page.waitForTimeout(300);

  try {
    await confirmLoginButton.click({ timeout: 1200 });
  } catch (error) {
    // The modal often disappears because navigation has already started.
    if (!/detached|navigation|closed|Timeout/i.test(String(error && error.message))) {
      throw error;
    }
    logStep("CTBC re-login modal disappeared during navigation. Continuing.");
  }

  await page.waitForLoadState("domcontentloaded").catch(() => {});
  return true;
}

async function waitForLoginFormReady(page, timeoutMs = 20000) {
  const loginFormReady = (async () => {
    await page.waitForSelector("#cid", { state: "visible", timeout: timeoutMs });
    await page.waitForSelector("#userid", { state: "visible", timeout: timeoutMs });
    await page.waitForSelector("#password", { state: "visible", timeout: timeoutMs });
    return "login-form";
  })();

  const alreadyLoggedIn = (async () => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (/\/PCMS\/(showDashBoard|aq102001\/)/.test(page.url())) {
        return "already-logged-in";
      }
      await closeCookieBanner(page);
      await page.waitForTimeout(250);
    }
    throw new Error("CTBC login form did not become ready in time.");
  })();

  return Promise.race([loginFormReady, alreadyLoggedIn]);
}

async function fillWhenAccepted(page, selector, value, timeoutMs = 15000) {
  const startedAt = Date.now();
  const locator = page.locator(selector);

  while (Date.now() - startedAt < timeoutMs) {
    const ready =
      (await locator.count()) > 0 &&
      (await locator.isVisible().catch(() => false)) &&
      (await locator.isEnabled().catch(() => false));

    if (!ready) {
      await page.waitForTimeout(250);
      continue;
    }

    await locator.fill(value).catch(() => {});
    const currentValue = await page.$eval(selector, (input) => input.value).catch(() => "");
    if (currentValue === value) {
      logStep(`CTBC input ${selector} accepted text after ${Date.now() - startedAt}ms.`);
      return;
    }

    await page.waitForTimeout(250);
  }

  throw new Error(`CTBC input did not accept value for ${selector}.`);
}

async function openLoginPage(page) {
  logStep("Opening CTBC login page...");
  await page.goto(CTBC_BASE_URL, { waitUntil: "commit", timeout: 20000 });
  logStep(`CTBC login page opened: ${page.url()}`);
  await closeCookieBanner(page);
}

async function waitForDashboardReady(page, timeoutMs = 20000) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const url = page.url();
    if (url.includes("/PCMS/sysExceptionHandler")) {
      throw new Error("CTBC redirected to sysExceptionHandler right after login.");
    }

    if (url.includes("/PCMS/showDashBoard") || url.includes("/PCMS/aq102001/")) {
      const logoutReady = (await page.locator("#logout").count()) > 0;
      const queryTreeReady = (await page.locator("#tree-AQ").count()) > 0;
      if (logoutReady || queryTreeReady || url.includes("/PCMS/aq102001/")) {
        return;
      }
    }

    await page.waitForTimeout(300);
  }

  throw new Error("CTBC dashboard did not become ready after login.");
}

async function openMenuPathToDepositDetail(page) {
  const accountTree = page.locator("#tree-AQ");
  const accountTreeCount = await accountTree.count();
  if (!accountTreeCount) {
    throw new Error("CTBC account query tree was not found on dashboard.");
  }

  const depositDetailLink = page.getByRole("link", { name: "存款明細查詢" });

  if ((await depositDetailLink.count()) === 0) {
    const accountTreeToggle = page.locator("#tree-AQ > a");
    if ((await accountTreeToggle.count()) > 0) {
      await accountTreeToggle.click();
      await page.waitForTimeout(500);
    }
  }

  const linkCount = await depositDetailLink.count();
  if (!linkCount) {
    throw new Error("CTBC deposit detail menu link was not found.");
  }

  await depositDetailLink.click();
}

async function waitForPostLoginState(page, timeoutMs) {
  const startedAt = Date.now();
  let reLoginConfirmed = false;

  while (Date.now() - startedAt < timeoutMs) {
    if (/\/PCMS\/(showDashBoard|aq102001\/)/.test(page.url())) {
      return;
    }

    if (new URL(page.url()).pathname === "/PCMS/login") {
      const status = await page.evaluate(() => performance.getEntriesByType("navigation")[0]?.responseStatus).catch(() => null);
      if (status >= 500) throw new Error(`CTBC login returned HTTP ${status}.`);
    }

    if (!reLoginConfirmed && (await confirmReLoginIfPresent(page))) {
      reLoginConfirmed = true;
      continue;
    }

    if ((await page.locator("#cid").count()) === 0) {
      await page.waitForTimeout(300);
      continue;
    }

    await page.waitForTimeout(500);
  }

  throw new Error("CTBC login appears to have stayed on the login page.");
}

function attachDialogHandler(page) {
  page.on("dialog", async (dialog) => {
    console.log(`[dialog] ${dialog.type()}: ${dialog.message()}`);
    await dialog.accept().catch(() => {});
  });
}

async function logoutIfNeeded(page) {
  await clickIfPresent(page.locator("#logout"));
  await clickIfPresent(page.getByRole("link", { name: "登出" }));
}

async function login(page, credentials, timeoutMs = 60000) {
  if (!credentials.companyId || !credentials.userId || !credentials.password) {
    throw new Error("CTBC login settings are incomplete. Fill CTBC_COMPANY_ID, CTBC_USER_ID, CTBC_PASSWORD.");
  }

  await openLoginPage(page);
  await logoutIfNeeded(page);
  if (/\/PCMS\/(showDashBoard|aq102001\/)/.test(page.url())) {
    logStep("CTBC session is already logged in.");
    return;
  }

  const formSettleMs = Number(process.env.CTBC_LOGIN_FORM_SETTLE_MS || 0);
  if (formSettleMs > 0) {
    logStep(`Waiting ${formSettleMs}ms for CTBC login form to settle...`);
    await page.waitForTimeout(formSettleMs);
  }

  logStep("Waiting for CTBC company id input...");
  await fillWhenAccepted(page, "#cid", credentials.companyId);
  logStep("Filling user id...");
  await fillWhenAccepted(page, "#userid", credentials.userId);
  logStep("Filling password...");
  await fillWhenAccepted(page, "#password", credentials.password);

  const loginButton =
    (await page.locator("#__demoConfirm").count()) > 0
      ? page.locator("#__demoConfirm")
      : page.getByRole("button", { name: "登入" });

  const clickDelayMs = Number(process.env.CTBC_LOGIN_CLICK_DELAY_MS || 1000);
  if (clickDelayMs > 0) {
    logStep(`Waiting ${clickDelayMs}ms before submitting CTBC login...`);
    await page.waitForTimeout(clickDelayMs);
  }
  logStep("Submitting CTBC login...");
  await loginButton.click();
  await closeCookieBanner(page);

  logStep("Waiting for post-login navigation...");
  await waitForPostLoginState(page, timeoutMs);
  logStep("Waiting for CTBC dashboard/session readiness...");
  await waitForDashboardReady(page, 20000);
}

async function ensureLoggedIn(page, credentials, timeoutMs = 300000) {
  attachDialogHandler(page);

  const currentUrl = page.url();
  if (/\/PCMS\/(showDashBoard|aq102001\/)/.test(currentUrl)) {
    return;
  }

  await login(page, credentials, timeoutMs);
}

async function gotoDepositDetailQuery(page) {
  logStep("Opening CTBC deposit detail query page from dashboard menu...");
  await openMenuPathToDepositDetail(page);
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await closeCookieBanner(page);

  if (page.url().includes("/PCMS/sysExceptionHandler")) {
    throw new Error("CTBC redirected to sysExceptionHandler while opening deposit detail from menu.");
  }

  if (await isErrCacheMiss(page)) {
    throw new Error("CTBC returned ERR_CACHE_MISS while opening the deposit detail page.");
  }

  await page.waitForSelector("#acct_num_id");
  await page.waitForSelector("#searchButton");
  logStep(`CTBC deposit detail page opened: ${page.url()}`);
}

async function chooseAccount(page, accountMatch) {
  const select = page.locator("#acct_num_id");
  const optionValues = await select.evaluate((element) =>
    Array.from(element.options)
      .map((option) => ({ value: option.value, label: option.textContent || "" }))
      .filter((option) => option.value !== "")
  );

  if (!optionValues.length) {
    throw new Error("CTBC account selection options were not found.");
  }

  let selectedOption = null;

  if (accountMatch) {
    logStep(`Selecting account matching: ${accountMatch}`);
    selectedOption = optionValues.find((option) => option.label.includes(accountMatch)) || null;
    if (!selectedOption) {
      throw new Error(`No account option matched: ${accountMatch}`);
    }
  } else if (optionValues.length === 1) {
    selectedOption = optionValues[0];
    logStep(`Selecting the only available account: ${selectedOption.label}`);
  } else {
    throw new Error("Multiple CTBC account options were found. Set CTBC_ACCOUNT_MATCH.");
  }

  await select.selectOption(selectedOption.value);
}

async function fillDateRange(page, lastImportedDate) {
  const { startDate, clamped } = getCtbcQueryStartDate(lastImportedDate);
  if (lastImportedDate) logStep(`Last transaction already in SQL: ${formatCtbcDate(lastImportedDate)}.`);
  if (clamped) console.warn(`注意：資料庫最後一筆中信交易已超過 ${CTBC_MAX_HISTORY_MONTHS} 個月，中信只能查到 ${startDate} 之後的資料，更早的部分需要人工補登。`);
  logStep(`Setting CTBC start date to ${startDate}.`);
  await page.locator("#query_date_start_id").waitFor({ state: "visible", timeout: 5000 });
  await page.$eval(
    "#query_date_start_id",
    (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.dispatchEvent(new Event("blur", { bubbles: true }));
    },
    startDate
  );
}

async function isNoDataPage(page) {
  const bodyText = await page.locator("body").innerText().catch(() => "");
  return bodyText.includes("H12-9201") && bodyText.includes("此日期無資料");
}

async function waitForSearchResult(page, timeoutMs = 10000) {
  const startedAt = Date.now();
  const downloadButton = page.locator("button.ibtn-download");

  while (Date.now() - startedAt < timeoutMs) {
    if (await isNoDataPage(page)) {
      return "no-data";
    }

    const buttonVisible = await downloadButton.isVisible().catch(() => false);
    if (buttonVisible) {
      return "has-data";
    }

    await page.waitForTimeout(250);
  }

  throw new Error("CTBC search result did not become ready in time.");
}

async function runSearch(page) {
  logStep("Running CTBC search...");
  await page.locator("#searchButton").click();
  await page.waitForLoadState("domcontentloaded");

  if (await isErrCacheMiss(page)) {
    throw new Error("CTBC returned ERR_CACHE_MISS right after search.");
  }

  return waitForSearchResult(page);
}

async function downloadCsv(page, downloadDir, saveReport) {
  logStep("Clicking CTBC download button...");
  const downloadButton = page.locator("button.ibtn-download");
  const downloadPromise = page.waitForEvent("download", { timeout: 20000 }).catch(() => null);

  await downloadButton.click();

  const download = await downloadPromise;
  if (!download) {
    if (await isErrCacheMiss(page)) {
      throw new Error("CTBC jumped to ERR_CACHE_MISS after clicking download.");
    }
    throw new Error("No download event was captured after clicking download.");
  }

  if (saveReport) return saveReport(download, downloadDir, ".csv");
  const suggestedFilename = download.suggestedFilename();
  const filename =
    suggestedFilename && path.extname(suggestedFilename)
      ? suggestedFilename
      : getCsvFallbackFilename();
  const targetPath = path.join(downloadDir, filename);

  if (await waitForFile(targetPath, 5000)) {
    logStep(`Downloaded CSV already exists: ${targetPath}`);
    return targetPath;
  }

  const sourcePath = await download.path().catch(() => null);

  if (sourcePath && sourcePath !== targetPath) {
    try {
      await fs.rename(sourcePath, targetPath);
    } catch {
      if (!(await fileExists(targetPath))) {
        try {
          await download.saveAs(targetPath);
        } catch (error) {
          if (!(await fileExists(targetPath))) {
            throw error;
          }
        }
      }
      if (await fileExists(sourcePath)) {
        await fs.unlink(sourcePath).catch(() => {});
      }
    }
  } else {
    try {
      await download.saveAs(targetPath);
    } catch (error) {
      if (!(await fileExists(targetPath))) {
        throw error;
      }
    }
  }
  logStep(`Downloaded CSV: ${targetPath}`);
  return targetPath;
}

async function isErrCacheMiss(page) {
  const bodyText = await page.locator("body").innerText().catch(() => "");
  return bodyText.includes("ERR_CACHE_MISS") || bodyText.includes("確認重新提交表單");
}

async function downloadCtbcCsv({
  page,
  credentials,
  accountMatch,
  lastImportedDate,
  saveReport,
  downloadDir,
}) {
  await ensureLoggedIn(page, credentials);
  try {
    await gotoDepositDetailQuery(page);
    await chooseAccount(page, accountMatch);
    await fillDateRange(page, lastImportedDate);

    const searchResult = await runSearch(page);
    if (searchResult === "no-data") {
      logStep("CTBC returned no new data.");
      return null;
    }

    return await downloadCsv(page, downloadDir, saveReport);
  } finally {
    await logoutIfNeeded(page).catch(() => {});
  }
}

module.exports = {
  getCtbcQueryStartDate,
  downloadCtbcCsv,
};
