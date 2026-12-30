const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { clearProfileCache } = require("../src/browser");

(async () => {
  const cwd = process.cwd();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "scc-cache-"));
  try {
    process.chdir(temp);
    for (const name of ["chrome-profile", "shopline-browser-profile", "other"]) {
      const profile = path.resolve("work", name);
      for (const dir of ["Default/Cache", "Default/Network", "Default/Code Cache", "BrowserMetrics"]) {
        fs.mkdirSync(path.join(profile, dir), { recursive: true });
        fs.writeFileSync(path.join(profile, dir, "sample"), "keep");
      }
      await clearProfileCache(profile);
      assert.ok(fs.existsSync(path.join(profile, "Default/Network/sample")));
      for (const dir of ["Default/Cache", "Default/Code Cache", "BrowserMetrics"]) {
        assert.equal(fs.existsSync(path.join(profile, dir)), name === "other");
      }
    }
    console.log("Cache checks passed.");
  } finally {
    process.chdir(cwd);
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
