const fsp = require("fs/promises");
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

// Chrome/Edge write "<profile>/DevToolsActivePort" (port on line 1, browser websocket path
// on line 2) when started with --remote-debugging-port. The websocket path is unique per
// browser instance, so it tells us which browser on that port belongs to this profile.
async function readDevToolsActivePort(profileDir) {
  try {
    const text = await fsp.readFile(path.join(profileDir, "DevToolsActivePort"), "utf8");
    const [portLine, wsPath] = text.split(/\r?\n/);
    const port = Number(portLine);
    return port && wsPath ? { port, wsPath: wsPath.trim() } : null;
  } catch {
    return null;
  }
}

// Returns the websocket URL of the browser running this profile, or null. A different
// browser listening on the same port (e.g. the CTBC one) does not match and is ignored.
async function getOwnBrowserEndpoint(profileDir) {
  const active = await readDevToolsActivePort(profileDir);
  if (!active) {
    return null;
  }

  try {
    const response = await fetch(`http://127.0.0.1:${active.port}/json/version`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      return null;
    }
    const data = await response.json();
    const wsUrl = data.webSocketDebuggerUrl || "";
    return wsUrl.endsWith(active.wsPath) ? wsUrl : null;
  } catch {
    return null;
  }
}

async function waitForOwnBrowser(profileDir, cdpPort, timeoutMs = 15000) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const wsUrl = await getOwnBrowserEndpoint(profileDir);
    if (wsUrl) {
      return wsUrl;
    }
    await sleep(300);
  }

  const portHint = cdpPort
    ? `Port ${cdpPort} may be in use by another program; clear the port setting in .env to pick a free port automatically, or close that program.`
    : "Close any browser window still using this profile and try again.";
  throw new Error(`The automation browser for "${profileDir}" did not become ready. ${portHint}`);
}

// Folders Chrome fills with downloaded components and caches. None of them hold logins
// (cookies, Local Storage, IndexedDB and saved sessions stay), so the automation profiles
// can be trimmed before every launch to keep work\ small.
const PROFILE_ROOT_TRIM_DIRS = [
  "OptGuideOnDeviceModel", // Chrome's on-device AI model, about 4 GB
  "OptGuideOnDeviceClassifierModel",
  "optimization_guide_model_store",
  "component_crx_cache",
  "extensions_crx_cache",
  "WasmTtsEngine",
  "GrShaderCache",
  "GraphiteDawnCache",
  "ShaderCache",
  "BrowserMetrics", // usage-statistics scratch files
  "BrowserMetrics-spare.pma",
];
const PROFILE_SUBDIR_TRIM_DIRS = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  path.join("Service Worker", "CacheStorage"),
  "Extensions", // auto-installed extensions (e.g. Adobe Acrobat); unused with --disable-extensions
];

async function trimProfile(profileDir) {
  const targets = PROFILE_ROOT_TRIM_DIRS.map((name) => path.join(profileDir, name));
  const entries = await fsp.readdir(profileDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && (entry.name === "Default" || /^Profile \d+$/.test(entry.name))) {
      for (const sub of PROFILE_SUBDIR_TRIM_DIRS) {
        targets.push(path.join(profileDir, entry.name, sub));
      }
    }
  }

  // The certificate revocation list (CRLSet, ~9 MB) is kept in numbered version folders.
  // Chrome normally removes the old one after updating, but component updates are off,
  // so keep only the newest version.
  const crlDir = path.join(profileDir, "CertificateRevocation");
  const crlVersions = (await fsp.readdir(crlDir, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map((entry) => Number(entry.name))
    .sort((a, b) => b - a);
  for (const oldVersion of crlVersions.slice(1)) {
    targets.push(path.join(crlDir, String(oldVersion)));
  }

  for (const target of targets) {
    // Best effort: a locked file only means that folder is trimmed next time.
    await fsp.rm(target, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
}

// cdpPort 0 (the default) lets the browser pick a free port, so CTBC and SHOPLINE never collide.
async function launchPersistentContext({ profileDir, downloadDir, cdpPort = 0 }) {
  const chromePath = getChromePath();
  if (!chromePath) {
    throw new Error("Neither Google Chrome nor Microsoft Edge was found. Set CTBC_CHROME_PATH in .env.");
  }

  const resolvedProfileDir = path.resolve(profileDir);
  const resolvedDownloadDir = path.resolve(downloadDir);

  // Reuse this profile's browser if it is still open from an earlier run; otherwise clear a
  // stale DevToolsActivePort so we only accept the one the new browser writes.
  const runningEndpoint = await getOwnBrowserEndpoint(resolvedProfileDir);
  if (!runningEndpoint) {
    await fsp.rm(path.join(resolvedProfileDir, "DevToolsActivePort"), { force: true });
    // Files are only free to delete while this profile's browser is closed.
    await trimProfile(resolvedProfileDir);
  }

  // When the profile is already open, this just opens a new blank window in that browser.
  spawn(
    chromePath,
    [
      `--user-data-dir=${resolvedProfileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      // Stop Chrome downloading components such as its ~4 GB on-device AI model into the
      // profile. Playwright adds the same flag when it launches browsers itself.
      "--disable-component-update",
      // Also skip the optimization-guide models (~40 MB, re-fetched after every trim).
      "--disable-features=OptimizationHints,OptimizationGuideModelDownloading",
      // No extensions: neither site needs one, and auto-installed ones (Adobe Acrobat, ~20 MB)
      // only add size and run scripts on every page.
      "--disable-extensions",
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

  const wsEndpoint = runningEndpoint || (await waitForOwnBrowser(resolvedProfileDir, cdpPort));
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
  trimProfile,
};
