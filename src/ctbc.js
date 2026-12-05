const fs = require("fs/promises");
const path = require("path");

const CTBC_BASE_URL = "https://ecash.ctbcbank.com/PCMS/index";
const LOGGED_IN_URL = /\/PCMS\/(showDashBoard|aq102001\/)/;
const ctbcStartedAt = Date.now();
const pagesWithHandlers = new WeakSet();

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

// Registers page-level handlers once per page (the same page is reused for every job).
async function setupPageHandlers(page) {
  if (pagesWithHandlers.has(page)) {
    return;
  }
  pagesWithHandlers.add(page);

  page.on("dialog", async (dialog) => {
    console.log(`[dialog] ${dialog.type()}: ${dialog.message()}`);
    await dialog.accept().catch(() => {});
  });

  // Playwright clicks the cookie banner away whenever it shows up before an action,
  // so the flow no longer has to call a "close banner" helper at every step.
  await page.addLocatorHandler(
    page.getByRole("button", { name: "我知道了" }),
    async (button) => {
      await button.click({ timeout: 1000 }).catch(() => {});
    },
    { noWaitAfter: true }
  );
}

async function confirmReLogin(page, confirmLoginButton) {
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
}

async function waitForDashboardReady(page, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  const notReady = new Error("CTBC dashboard did not become ready after login.");

  const reachedKnownPage = await page
    .waitForURL(/\/PCMS\/(showDashBoard|aq102001\/|sysExceptionHandler)/, {
      waitUntil: "commit",
      timeout: timeoutMs,
    })
    .then(
      () => true,
      () => false
    );
  if (!reachedKnownPage) {
    throw notReady;
  }

  const url = page.url();
  if (url.includes("/PCMS/sysExceptionHandler")) {
    throw new Error("CTBC redirected to sysExceptionHandler right after login.");
  }
  if (url.includes("/PCMS/aq102001/")) {
    return;
  }

  // On the dashboard, wait until either the logout button or the account query tree exists.
  const dashboardReady = await page
    .locator("#logout")
    .or(page.locator("#tree-AQ"))
    .first()
    .waitFor({ state: "attached", timeout: Math.max(deadline - Date.now(), 1) })
    .then(
      () => true,
      () => false
    );
  if (!dashboardReady) {
    throw notReady;
  }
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

// After submitting the login form, wait for whichever comes first: the logged-in URL,
// or CTBC's "already logged in elsewhere" modal (confirmed at most once).
async function waitForPostLoginState(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const confirmLoginButton = page.getByRole("button", { name: "確認登入" });
  let reLoginConfirmed = false;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const waiters = [
      page.waitForURL(LOGGED_IN_URL, { waitUntil: "commit", timeout: remaining }).then(() => "logged-in"),
    ];
    if (!reLoginConfirmed) {
      waiters.push(
        confirmLoginButton.waitFor({ state: "visible", timeout: remaining }).then(() => "re-login")
      );
    }

    const outcome = await Promise.race(waiters.map((waiter) => waiter.catch(() => "timeout")));
    if (outcome === "logged-in") {
      return;
    }
    if (outcome !== "re-login") {
      break;
    }

    reLoginConfirmed = true;
    await confirmReLogin(page, confirmLoginButton);
  }

  throw new Error("CTBC login appears to have stayed on the login page.");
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
  if (LOGGED_IN_URL.test(page.url())) {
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

  logStep("Waiting for post-login navigation...");
  await waitForPostLoginState(page, timeoutMs);
  logStep("Waiting for CTBC dashboard/session readiness...");
  await waitForDashboardReady(page, 20000);
}

async function ensureLoggedIn(page, credentials, timeoutMs = 300000) {
  await setupPageHandlers(page);

  const currentUrl = page.url();
  if (LOGGED_IN_URL.test(currentUrl)) {
    return;
  }

  await login(page, credentials, timeoutMs);
}

async function gotoDepositDetailQuery(page) {
  logStep("Opening CTBC deposit detail query page from dashboard menu...");
  await openMenuPathToDepositDetail(page);
  await page.waitForLoadState("domcontentloaded").catch(() => {});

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
  if (lastImportedDate) {
    logStep(`Last transaction already in SQL: ${formatCtbcDate(lastImportedDate)}.`);
  }
  if (clamped) {
    console.warn(
      `注意：資料庫最後一筆中信交易已超過 ${CTBC_MAX_HISTORY_MONTHS} 個月，` +
        `中信只能查到 ${startDate} 之後的資料，更早的部分需要人工補登。`
    );
  }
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
  const downloadButton = page.locator("button.ibtn-download");
  const noDataMessage = page.getByText("此日期無資料");

  // Wait for whichever result appears first: the download button or the "no data" message.
  const appeared = await downloadButton
    .or(noDataMessage)
    .first()
    .waitFor({ state: "visible", timeout: timeoutMs })
    .then(
      () => true,
      () => false
    );

  if (appeared) {
    if (await isNoDataPage(page)) {
      return "no-data";
    }
    if (await downloadButton.isVisible().catch(() => false)) {
      return "has-data";
    }
  }

  throw new Error("CTBC search result did not become ready in time.");
}

async function runSearch(page) {
  // The search submits a form, and click() waits for that navigation to finish.
  // CTBC can be slow to answer, so allow longer than Playwright's 30s default.
  const searchTimeoutMs = Number(process.env.CTBC_SEARCH_TIMEOUT_MS || 90000);
  logStep(`Running CTBC search (waiting up to ${searchTimeoutMs / 1000}s for the bank to respond)...`);
  try {
    await page.locator("#searchButton").click({ timeout: searchTimeoutMs });
  } catch (error) {
    if (error && error.name === "TimeoutError") {
      throw new Error(
        `CTBC did not respond to the search within ${searchTimeoutMs / 1000}s ` +
          "(the query request was sent but no page came back). Try again later, " +
          "or raise CTBC_SEARCH_TIMEOUT_MS in .env."
      );
    }
    throw error;
  }
  await page.waitForLoadState("domcontentloaded");

  if (await isErrCacheMiss(page)) {
    throw new Error("CTBC returned ERR_CACHE_MISS right after search.");
  }

  return waitForSearchResult(page);
}

async function downloadCsv(page, downloadDir) {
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

  const suggestedFilename = download.suggestedFilename();
  const filename =
    suggestedFilename && path.extname(suggestedFilename)
      ? suggestedFilename
      : getCsvFallbackFilename();
  const targetPath = path.join(downloadDir, filename);

  // browser.js points Chrome's own downloads at downloadDir (Browser.setDownloadBehavior),
  // so the file usually lands at targetPath by itself.
  if (await waitForFile(targetPath, 5000)) {
    logStep(`Downloaded CSV already exists: ${targetPath}`);
    return targetPath;
  }

  // Otherwise let Playwright copy it out, then remove its temporary copy.
  try {
    await download.saveAs(targetPath);
  } catch (error) {
    if (!(await fileExists(targetPath))) {
      throw error;
    }
  }
  await download.delete().catch(() => {});
  logStep(`Downloaded CSV: ${targetPath}`);
  return targetPath;
}

async function isErrCacheMiss(page) {
  const bodyText = await page.locator("body").innerText().catch(() => "");
  return bodyText.includes("ERR_CACHE_MISS") || bodyText.includes("確認重新提交表單");
}

function getFailureArtifactPath(traceDir, label, extension) {
  const stamp = path.basename(getCsvFallbackFilename(), ".csv").replace(/^CTBC_/, "");
  return path.join(traceDir, `ctbc-${stamp}-${label}.${extension}`);
}

async function saveFailureScreenshot(page, traceDir, label) {
  if (!traceDir) {
    return;
  }
  const screenshotPath = getFailureArtifactPath(traceDir, label, "png");
  await fs.mkdir(traceDir, { recursive: true });
  const saved = await page
    .screenshot({ path: screenshotPath, fullPage: true })
    .then(
      () => true,
      () => false
    );
  if (saved) {
    console.error(`CTBC failure screenshot saved: ${screenshotPath}`);
  }
}

// Tracing starts only after login, so the trace never contains the typed credentials.
// It is saved only when a step fails; on success it is discarded.
async function startTracing(page, traceDir) {
  if (!traceDir) {
    return null;
  }
  const tracing = page.context().tracing;
  try {
    await tracing.start({ screenshots: true, snapshots: true });
    return tracing;
  } catch (error) {
    logStep(`CTBC tracing could not start (${error.message}); continuing without it.`);
    return null;
  }
}

async function stopTracing(tracing, traceDir, failed) {
  if (!tracing) {
    return;
  }
  if (!failed) {
    await tracing.stop().catch(() => {});
    return;
  }
  const tracePath = getFailureArtifactPath(traceDir, "trace", "zip");
  await fs.mkdir(traceDir, { recursive: true });
  try {
    await tracing.stop({ path: tracePath });
    console.error(`CTBC failure trace saved: ${tracePath}`);
    console.error(`Open it with: npx playwright show-trace "${tracePath}"`);
  } catch (error) {
    console.error(`CTBC failure trace could not be saved: ${error.message}`);
  }
}

async function downloadCtbcCsv({
  page,
  credentials,
  accountMatch,
  lastImportedDate,
  downloadDir,
  traceDir,
}) {
  try {
    await ensureLoggedIn(page, credentials);
  } catch (error) {
    await saveFailureScreenshot(page, traceDir, "login");
    throw error;
  }

  const tracing = await startTracing(page, traceDir);
  let failed = false;
  try {
    await gotoDepositDetailQuery(page);
    await chooseAccount(page, accountMatch);
    await fillDateRange(page, lastImportedDate);

    const searchResult = await runSearch(page);
    if (searchResult === "no-data") {
      logStep("CTBC returned no new data.");
      return null;
    }

    return await downloadCsv(page, downloadDir);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await stopTracing(tracing, traceDir, failed);
    await logoutIfNeeded(page).catch(() => {});
  }
}

module.exports = {
  downloadCtbcCsv,
  getCtbcQueryStartDate,
};
