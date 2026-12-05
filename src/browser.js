const path = require("path");
const { spawn } = require("child_process");
const { chromium } = require("playwright");

function getChromePath() {
  const envChromePath = process.env.CTBC_CHROME_PATH;
  if (envChromePath && require("fs").existsSync(envChromePath)) {
    return envChromePath;
  }

  // Prefer Chrome; fall back to Microsoft Edge, which ships with Windows 10/11,
  // so the portable package works without installing a browser.
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    localAppData && path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);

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
    throw new Error("Neither Google Chrome nor Microsoft Edge was found. Set CTBC_CHROME_PATH in .env.");
  }

  const cdpPort = Number(process.env.CTBC_CHROME_CDP_PORT || 9222);
  const resolvedProfileDir = path.resolve(profileDir);
  const resolvedDownloadDir = path.resolve(downloadDir);

  spawn(
    chromePath,
    [
      `--user-data-dir=${resolvedProfileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      "--start-maximized",
      "--new-window",
      "about:blank",
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    }
  ).unref();

  const wsEndpoint = await waitForCdp(cdpPort);
  const browser = await chromium.connectOverCDP(wsEndpoint);
  const defaultContext = browser.contexts()[0];

  if (!defaultContext) {
    throw new Error("Connected to Chrome CDP, but no browser context was available.");
  }

  const cdp = await defaultContext.newCDPSession(defaultContext.pages()[0] || (await defaultContext.newPage()));
  await cdp.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: resolvedDownloadDir,
  });

  return defaultContext;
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

module.exports = {
  launchBrowser,
  launchPersistentContext,
  newContextWithDownloads,
};
