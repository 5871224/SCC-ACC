const path = require("path");
const { spawn } = require("child_process");
const { chromium } = require("playwright");

function getChromePath() {
  const envChromePath = process.env.CTBC_CHROME_PATH;
  if (envChromePath && require("fs").existsSync(envChromePath)) {
    return envChromePath;
  }

  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];

  return candidates.find((candidate) => require("fs").existsSync(candidate));
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCdp(port, timeoutMs = 15000) {
  const startedAt = Date.now();
  const endpoint = `http://127.0.0.1:${port}/json/version`;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(endpoint);
      if (response.ok) {
        const data = await response.json();
        if (data.webSocketDebuggerUrl) {
          return data.webSocketDebuggerUrl;
        }
      }
    } catch {
      // Keep polling until Chrome exposes CDP.
    }

    await sleep(300);
  }

  throw new Error(`Chrome CDP endpoint did not become ready on port ${port}.`);
}

async function launchPersistentContext({ profileDir, downloadDir }) {
  const chromePath = getChromePath();
  if (!chromePath) {
    throw new Error("Google Chrome executable was not found.");
  }

  const cdpPort = Number(process.env.CTBC_CHROME_CDP_PORT || 9222);
  const resolvedProfileDir = path.resolve(profileDir);


  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${resolvedProfileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-mode",
      "--start-maximized",
      "--new-window",
      "about:blank",
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    }
  );
  child.unref();

  const wsEndpoint = await waitForCdp(cdpPort);
  const browser = await chromium.connectOverCDP(wsEndpoint);
  const defaultContext = browser.contexts()[0];

  if (!defaultContext) {
    throw new Error("Connected to Chrome CDP, but no browser context was available.");
  }

  if (downloadDir) {
    const cdp = await defaultContext.newCDPSession(defaultContext.pages()[0] || (await defaultContext.newPage()));
    await cdp.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: path.resolve(downloadDir),
    });
  } else {
    // Parallel pages use Playwright's per-download saveAs instead of a shared destination.
    const session = await browser.newBrowserCDPSession();
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    if (!processInfo.some(p => p.type === "browser" && p.id === child.pid)) {
      await browser.close();
      throw new Error("Another Chrome instance is using the automation port");
    }
  }

  async function close() {
    try {
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      if (!processInfo.some(p => p.type === "browser" && p.id === child.pid)) {
        console.warn("Chrome was already running; skipping shutdown and cache cleanup.");
        return;
      }
      await Promise.all(defaultContext.pages().map(page => page.close().catch(() => {})));
      await session.send("Browser.close").catch(() => {});
      for (let i = 0; i < 100 && child.exitCode === null; i++) await sleep(100);
      if (child.exitCode === null) throw new Error("Chrome is still running");
      await clearProfileCache(resolvedProfileDir);
    } catch (error) {
      console.warn("Chrome cleanup:", error.message);
    } finally {
      await browser.close().catch(() => {});
    }
  }
  return { context: defaultContext, close };
}

async function clearProfileCache(profile) {
  const fs = require("node:fs/promises");
  const work = path.resolve("work");
  if (![path.join(work, "chrome-profile"), path.join(work, "shopline-browser-profile")].includes(profile)) return;
  if (await fs.realpath(profile) !== profile) return;
  for (const name of [
    "BrowserMetrics", "optimization_guide_model_store", "component_crx_cache", "extensions_crx_cache",
    "GrShaderCache", "ShaderCache", "GraphiteDawnCache", "Default/Cache", "Default/Code Cache",
    "Default/GPUCache", "Default/DawnGraphiteCache", "Default/DawnWebGPUCache",
  ]) {
    const dir = path.join(profile, name);
    try {
      if (await fs.realpath(dir) === dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("Cache cleanup:", error.message);
    }
  }
}

async function launchBrowser() {
  return chromium.launch({
    channel: "chrome",
    headless: false,
  });
}

async function newContextWithDownloads(browser, downloadDir) {
  return browser.newContext({
    acceptDownloads: true,
    downloadsPath: path.resolve(downloadDir),
    viewport: { width: 1440, height: 960 },
  });
}

async function saveReport(download, dir, extension) {
  if (!download) throw new Error("No download event received for " + extension);
  const name = path.basename(download.suggestedFilename());
  if (path.extname(name).toLowerCase() !== extension) throw new Error("Unexpected report type: " + name);
  const target = path.join(dir, name);
  await download.saveAs(target);
  return target;
}

module.exports = {
  saveReport,
  clearProfileCache,
  launchBrowser,
  launchPersistentContext,
  newContextWithDownloads,
};
