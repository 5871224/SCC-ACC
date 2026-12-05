require("dotenv").config();

const fs = require("fs/promises");
const path = require("path");
const { spawnSync } = require("child_process");
const { launchPersistentContext } = require("../src/browser");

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

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 30000, intervalMs = 250) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const result = await Promise.resolve(predicate());
      if (result) {
        return result;
      }
    } catch {
      // Ignore transient readiness errors and keep polling until the target is ready.
    }
    await sleep(intervalMs);
  }

  throw new Error("Timed out waiting for the payment center to become ready.");
}

function getPaymentCenterUrl() {
  return (
    process.env.SHOPLINE_PAYMENT_CENTER_URL ||
    "https://admin.shoplineapp.com/admin/so1597533794/payment_center"
  );
}

function getDefaultChromeUserDataDir() {
  if (!process.env.LOCALAPPDATA) {
    return null;
  }

  return path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data");
}

function shouldUseExistingChromeProfile() {
  return String(process.env.SHOPLINE_USE_EXISTING_CHROME_PROFILE || "false").toLowerCase() === "true";
}

function getChromeProfileSourceDir() {
  return (
    process.env.SHOPLINE_CHROME_PROFILE_SOURCE_DIR ||
    getDefaultChromeUserDataDir()
  );
}

function getShoplineProfileMarkerPath(targetDir) {
  return path.join(targetDir, ".shopline_profile_seeded");
}

function getChromeProfileName(sourceDir) {
  try {
    const localStatePath = path.join(sourceDir, "Local State");
    const raw = require("fs").readFileSync(localStatePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed?.profile?.last_used || "Default";
  } catch {
    return "Default";
  }
}

function isRobocopySuccess(code) {
  return code >= 0 && code < 8;
}

function buildChromeProfileSyncError(sourceProfileDir, targetProfileDir, result) {
  const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
  const lower = output.toLowerCase();

  if (
    result.status === 16 ||
    lower.includes("access is denied") ||
    lower.includes("used by another process") ||
    lower.includes("使用中") ||
    lower.includes("被另一個程序使用")
  ) {
    return new Error(
      [
        "Chrome profile sync failed because Chrome is still using the source profile files.",
        `Source: "${sourceProfileDir}"`,
        `Target: "${targetProfileDir}"`,
        "Please close all Chrome windows and rerun this script, or set SHOPLINE_USE_EXISTING_CHROME_PROFILE=false to use a fresh isolated profile.",
      ].join(" ")
    );
  }

  return new Error(
    `Failed to sync Chrome profile from "${sourceProfileDir}" to "${targetProfileDir}" ` +
      `(exit code ${result.status ?? "unknown"}). ${output}`.trim()
  );
}

async function syncChromeProfile(sourceDir, targetDir) {
  if (!sourceDir) {
    return false;
  }

  const profileName = getChromeProfileName(sourceDir);
  const sourceProfileDir = path.join(sourceDir, profileName);
  const targetProfileDir = path.join(targetDir, profileName);

  await ensureDir(targetDir);
  if (await fs.stat(sourceProfileDir).then(() => true).catch(() => false)) {
    await ensureDir(targetProfileDir);
  }

  const localStateSource = path.join(sourceDir, "Local State");
  const localStateTarget = path.join(targetDir, "Local State");
  if (await fs.stat(localStateSource).then(() => true).catch(() => false)) {
    await fs.copyFile(localStateSource, localStateTarget).catch(() => {});
  }

  const robocopyArgs = [
    sourceProfileDir,
    targetProfileDir,
    "/MIR",
    "/B",
    "/R:1",
    "/W:1",
    "/NFL",
    "/NDL",
    "/NJH",
    "/NJS",
    "/NP",
    "/XD",
    "Cache",
    "Code Cache",
    "GPUCache",
    "GrShaderCache",
    "GraphiteDawnCache",
    "Media Cache",
    "Service Worker\\CacheStorage",
    "Service Worker\\Database",
    "Session Storage",
    "Shared Dictionary",
    "ShaderCache",
    "Storage",
    "DawnCache",
    "component_crx_cache",
  ];

  const result = spawnSync("robocopy", robocopyArgs, {
    stdio: "pipe",
    encoding: "utf8",
    windowsHide: true,
  });

  if (!isRobocopySuccess(result.status ?? 16)) {
    throw buildChromeProfileSyncError(sourceProfileDir, targetProfileDir, result);
  }

  return true;
}

async function isProfileSeeded(targetDir) {
  const markerPath = getShoplineProfileMarkerPath(targetDir);
  return fs
    .access(markerPath)
    .then(() => true)
    .catch(() => false);
}

async function markProfileSeeded(targetDir, sourceDir) {
  const markerPath = getShoplineProfileMarkerPath(targetDir);
  const payload = JSON.stringify(
    {
      seededFrom: sourceDir,
      seededAt: new Date().toISOString(),
    },
    null,
    2
  );
  await fs.writeFile(markerPath, payload, "utf8");
}

async function getPaymentFrame(page, timeoutMs = 30000) {
  await page.waitForSelector('iframe[title="Shopline Payment Center"]', {
    timeout: timeoutMs,
  });

  return waitFor(() => {
    const frame = page
      .frames()
      .find((candidate) => /payments\.shoplineapp\.com/i.test(candidate.url() || ""));
    return frame || false;
  }, timeoutMs);
}

async function waitForShoplineLogin(page, timeoutMs = 300000) {
  const startedAt = Date.now();
  const needsLogin = async () =>
    /sso\.shoplineapp\.com\/users\/sign_in/i.test(page.url()) ||
    /登入後台/i.test(await page.title().catch(() => ""));

  if (!(await needsLogin())) {
    return;
  }

  console.log(
    "SHOPLINE login is required in this dedicated profile. Please sign in in the opened browser window, then the script will continue automatically."
  );

  while (Date.now() - startedAt < timeoutMs) {
    const currentUrl = page.url();
    if (!/sso\.shoplineapp\.com\/users\/sign_in/i.test(currentUrl)) {
      return;
    }
    await sleep(1000);
  }

  throw new Error("Timed out waiting for SHOPLINE login in the dedicated browser profile.");
}

function isOnPaymentCenter(currentUrl, paymentCenterUrl) {
  try {
    const current = new URL(currentUrl);
    const target = new URL(paymentCenterUrl);
    return current.host === target.host && current.pathname.startsWith(target.pathname);
  } catch {
    return false;
  }
}

// SHOPLINE often lands on another admin page (e.g. /overview/online) instead of the payment
// center, especially on the first visit of the day while it re-checks the login. Keep
// returning to the payment center until its iframe shows up and the page stays there.
async function openPaymentCenter(page, paymentCenterUrl, maxAttempts = 4) {
  const iframeSelector = 'iframe[title="Shopline Payment Center"]';
  const onPaymentCenter = () => isOnPaymentCenter(page.url(), paymentCenterUrl);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (!onPaymentCenter()) {
      if (attempt === 1) {
        console.log(`Opening SHOPLINE payment center: ${paymentCenterUrl}`);
      } else {
        console.log(
          `SHOPLINE went to ${page.url()} instead of the payment center; ` +
            `opening it again (attempt ${attempt}/${maxAttempts})...`
        );
      }
      await page.goto(paymentCenterUrl, { waitUntil: "domcontentloaded" });
    }

    await waitForShoplineLogin(page);
    if (!onPaymentCenter()) {
      continue; // e.g. login finished on the overview page
    }

    // Wait for the payment center iframe, or for SHOPLINE to redirect away first.
    const outcome = await Promise.race(
      [
        page.waitForSelector(iframeSelector, { timeout: 30000 }).then(() => "ready"),
        page
          .waitForURL((url) => !isOnPaymentCenter(url.href, paymentCenterUrl), { timeout: 30000 })
          .then(() => "redirected"),
      ].map((waiter) => waiter.catch(() => "timeout"))
    );

    if (outcome === "ready") {
      // The redirect can also come right after the page renders; make sure we stayed.
      await sleep(1500);
      if (onPaymentCenter() && (await page.locator(iframeSelector).count()) > 0) {
        return;
      }
    }
  }

  throw new Error(
    `Could not stay on the SHOPLINE payment center after ${maxAttempts} attempts (last page: ${page.url()}).`
  );
}

async function clickFirstVisible(locator, label, options = {}) {
  const count = await locator.count();
  if (!count) {
    throw new Error(`Could not find ${label}.`);
  }

  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    const visible = await candidate.isVisible().catch(() => false);
    if (!visible) {
      continue;
    }
    await candidate.click(options);
    return;
  }

  throw new Error(`Found ${label}, but none were visible.`);
}

async function clickByText(frame, text, label = text) {
  const candidates = [
    frame.getByRole("button", { name: text, exact: true }),
    frame.getByRole("menuitem", { name: text, exact: true }),
    frame.getByText(text, { exact: true }),
    frame.locator("button").filter({ hasText: text }),
    frame.locator("li").filter({ hasText: text }),
  ];

  for (const locator of candidates) {
    const count = await locator.count().catch(() => 0);
    if (!count) {
      continue;
    }

    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      const visible = await candidate.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }
      await candidate.click({ force: true });
      return;
    }
  }

  throw new Error(`Could not find ${label}.`);
}

async function openReportManagement(frame) {
  await clickByText(frame, "報表管理");
}

async function openSettlementReportExport(frame) {
  await waitFor(async () => (await frame.getByRole("button", { name: "匯出" }).count()) > 0);
  const exportButtons = frame.getByRole("button", { name: "匯出" });
  const count = await exportButtons.count();
  if (!count) {
    throw new Error("Could not find any export buttons on the report management page.");
  }

  await exportButtons.nth(count - 1).click({ force: true });
}

async function chooseRecentWeek(frame) {
  const startDate = frame.getByPlaceholder("開始日期");
  const recentWeek = frame.getByRole("button", { name: "最近一週" });
  const confirm = frame.getByRole("button", { name: "確認" });

  await waitFor(async () => (await startDate.count()) > 0);
  await startDate.first().click({ force: true });
  await waitFor(async () => (await recentWeek.count()) > 0);
  await recentWeek.first().evaluate((element) => element.click());
  await waitFor(async () => (await confirm.count()) > 0);
  await confirm.first().evaluate((element) => element.click());
}

async function openDownloadCenter(page, frame) {
  const candidates = [
    frame.getByRole("button", { name: "查看進度" }),
    frame.getByRole("button", { name: "進入下載中心" }),
    frame.getByText("查看進度", { exact: true }),
    frame.getByText("進入下載中心", { exact: true }),
  ];

  const target = await waitFor(async () => {
    for (const locator of candidates) {
      const count = await locator.count().catch(() => 0);
      if (!count) {
        continue;
      }

      for (let index = 0; index < count; index += 1) {
        const candidate = locator.nth(index);
        const visible = await candidate.isVisible().catch(() => false);
        if (visible) {
          return candidate;
        }
      }
    }

    return false;
  }, 15000).catch(() => null);

  if (target) {
    await target.evaluate((element) => element.click());
    return;
  }

  await page.mouse.click(1400, 30);
}

async function downloadTopItem(frame, downloadDir, page) {
  await waitFor(async () => (await frame.getByRole("button", { name: "下載" }).count()) > 0);
  const downloadButtons = frame.getByRole("button", { name: "下載" });
  const count = await downloadButtons.count();
  if (!count) {
    throw new Error("No download buttons were found in the download center.");
  }

  const filesBefore = new Set(await fs.readdir(downloadDir).catch(() => []));
  const downloadPromise = page.waitForEvent("download", { timeout: 15000 }).catch(() => null);
  let targetPath = null;

  await downloadButtons.first().click({ force: true });

  const download = await downloadPromise;
  if (download) {
    const suggested = download.suggestedFilename() || `shopline_payment_center_${Date.now()}`;
    targetPath = path.join(downloadDir, suggested);
    await fs.unlink(targetPath).catch(() => {});
    await download.saveAs(targetPath).catch(async () => {
      // Chrome may already save to the configured download folder.
    });
    console.log(`Downloaded file: ${targetPath}`);
  }

  await waitFor(async () => {
    const filesAfter = await fs.readdir(downloadDir).catch(() => []);
    return filesAfter.some((file) => !filesBefore.has(file)) ? true : false;
  }, 15000).catch(() => {});

  if (!targetPath) {
    const filesAfter = await fs.readdir(downloadDir).catch(() => []);
    const newestCandidate = filesAfter
      .filter((file) => !filesBefore.has(file))
      .map((file) => path.join(downloadDir, file))
      .filter((filePath) => /\.xlsx?$/i.test(filePath))
      .sort((left, right) => {
        const leftStat = require("fs").statSync(left);
        const rightStat = require("fs").statSync(right);
        return rightStat.mtimeMs - leftStat.mtimeMs;
      })[0];
    targetPath = newestCandidate || null;
  }

  return targetPath;
}

async function hasVisibleText(scope, text) {
  const candidates = [
    scope.getByRole("button", { name: text, exact: true }),
    scope.getByRole("menuitem", { name: text, exact: true }),
    scope.getByText(text, { exact: true }),
    scope.locator("button").filter({ hasText: text }),
    scope.locator("li").filter({ hasText: text }),
  ];

  for (const locator of candidates) {
    const count = await locator.count().catch(() => 0);
    if (!count) {
      continue;
    }

    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      const visible = await candidate.isVisible().catch(() => false);
      if (visible) {
        return true;
      }
    }
  }

  return false;
}

async function chooseInteractionScope(page, frame, timeoutMs = 30000) {
  return waitFor(async () => {
    for (const scope of [page, frame]) {
      if (
        (await hasVisibleText(scope, "報表管理")) ||
        (await hasVisibleText(scope, "匯出")) ||
        (await hasVisibleText(scope, "下載中心"))
      ) {
        return scope;
      }
    }

    return false;
  }, timeoutMs);
}

async function main() {
  const paymentCenterUrl = getPaymentCenterUrl();
  const downloadDir = await resolveWritableDir(
    process.env.SHOPLINE_DOWNLOAD_DIR,
    path.resolve(process.cwd(), "work", "shopline-downloads"),
    "SHOPLINE download"
  );
  const profileDir = await resolveWritableDir(
    process.env.SHOPLINE_CHROME_PROFILE_DIR,
    path.resolve(process.cwd(), "work", "shopline-browser-profile"),
    "SHOPLINE Chrome profile"
  );
  const profileSourceDir = shouldUseExistingChromeProfile() ? getChromeProfileSourceDir() : null;
  const refreshProfile = String(process.env.SHOPLINE_REFRESH_PROFILE || "false").toLowerCase() === "true";
  const profileSeeded = await isProfileSeeded(profileDir);

  if (process.argv.includes("--dry-run")) {
    console.log(
      JSON.stringify(
        {
          script: "shopline_payment_center_export",
          paymentCenterUrl,
          downloadDir,
          profileDir,
          profileSourceDir,
          useExistingChromeProfile: shouldUseExistingChromeProfile(),
          refreshProfile,
          profileSeeded,
          status: "dry-run",
        },
        null,
        2
      )
    );
    return;
  }

  if (profileSourceDir && (!profileSeeded || refreshProfile)) {
    console.log(`Syncing Chrome profile from: ${profileSourceDir}`);
    await syncChromeProfile(profileSourceDir, profileDir);
    await markProfileSeeded(profileDir, profileSourceDir);
  }

  const context = await launchPersistentContext({
    profileDir,
    downloadDir,
    cdpPort: Number(process.env.SHOPLINE_CHROME_CDP_PORT || 0),
  });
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

    await openPaymentCenter(page, paymentCenterUrl);
    const frame = await getPaymentFrame(page);
    const scope = await chooseInteractionScope(page, frame);

    console.log("Opening report management...");
    await openReportManagement(scope);

    await waitFor(async () => (await scope.getByRole("button", { name: "匯出" }).count()) > 0);
    console.log("Opening 已結算餘額收支明細 export dialog...");
    await openSettlementReportExport(scope);

    console.log("Choosing 最近一週...");
    await chooseRecentWeek(scope);

    console.log("Opening download center...");
    await openDownloadCenter(page, scope);

    await waitFor(async () => (await scope.getByRole("button", { name: "下載" }).count()) > 0);
    console.log("Downloading top-most item...");
    const downloadedFile = await downloadTopItem(scope, downloadDir, page);
    if (downloadedFile) {
      console.log(`Downloaded file ready: ${downloadedFile}`);
    }

    console.log("SHOPLINE payment center export flow finished.");
  } finally {
    await context.close().catch(() => {});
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
