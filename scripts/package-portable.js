// Builds a no-install portable package: bundled node.exe + node_modules + launchers.
// Output: outputs/SCC-ACC-portable/ and outputs/SCC-ACC-portable.zip
// Usage:  npm run package:portable
const fs = require("fs/promises");
const path = require("path");
const { spawnSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const outputsDir = path.join(rootDir, "outputs");
const packageName = "SCC-ACC-portable";
const outputDir = path.join(outputsDir, packageName);
const zipPath = path.join(outputsDir, `${packageName}.zip`);

// The user's .env (passwords) and work/ (profiles, downloads, traces) are never copied.
const filesToCopy = [
  ".env.example",
  "package.json",
  "package-lock.json",
  "中信網銀.bat",
  "已結算餘額明細.bat",
  "run_shopline_payment_center_export.bat",
];

const dirsToCopy = ["src", "node_modules"];

// Only the runtime scripts; the packaging script itself is not needed on the target machine.
const scriptsToCopy = ["shopline_payment_center_export.js", "shopline_payment_center_import.js"];

async function exists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function copyRequired(relativePath) {
  const source = path.join(rootDir, relativePath);
  if (!(await exists(source))) {
    throw new Error(`Missing ${relativePath}. Run npm install (for node_modules) and try again.`);
  }
  await fs.cp(source, path.join(outputDir, relativePath), { recursive: true, force: true });
}

const readme = `# SCC-ACC 免安裝版

這個資料夾已內建 Node.js 與所有套件，不需要安裝 Node.js，也不需要執行 npm install。

## 需求
- Windows 10 / 11（64 位元）
- Google Chrome 或 Microsoft Edge（Windows 內建 Edge 即可；有 Chrome 會優先使用 Chrome）

## 第一次使用
1. 把整個資料夾放到要執行的電腦上（路徑可以有中文或空白）。
2. 把 \`.env.example\` 複製一份改名為 \`.env\`，填入中信網銀帳密、SQL Server 等設定。
   若已有設定好的 \`.env\`，直接複製過來即可。
3. 雙擊要執行的批次檔：
   - \`中信網銀.bat\`：下載中信存款明細並匯入 SQL
   - \`已結算餘額明細.bat\`：下載 SHOPLINE 已結算餘額明細並匯入 SQL
   - \`run_shopline_payment_center_export.bat\`：只下載 SHOPLINE 報表

## 執行時產生的檔案
- \`work\\downloads\`：下載的中信 CSV
- \`work\\traces\`：中信流程失敗時的截圖與 trace.zip（可用 \`runtime\\node.exe node_modules\\playwright\\cli.js show-trace 檔名\` 開啟）
- \`work\\chrome-profile\` 等：自動化用的瀏覽器設定檔

## 注意
- \`.env\` 內有密碼，不要分享或上傳這個資料夾裡的 \`.env\`。
- 若瀏覽器裝在非預設位置，在 \`.env\` 設定 \`CTBC_CHROME_PATH\`。
`;

async function main() {
  const nodeExe = process.execPath;
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error(`Build the package on 64-bit Windows (current: ${process.platform}/${process.arch}).`);
  }

  console.log(`Cleaning ${outputDir}`);
  await fs.rm(outputDir, { recursive: true, force: true });
  await fs.rm(zipPath, { force: true });
  await fs.mkdir(path.join(outputDir, "scripts"), { recursive: true });

  for (const file of filesToCopy) {
    await copyRequired(file);
  }
  for (const dir of dirsToCopy) {
    console.log(`Copying ${dir}/`);
    await copyRequired(dir);
  }
  for (const script of scriptsToCopy) {
    await copyRequired(path.join("scripts", script));
  }

  console.log(`Bundling Node.js ${process.version} from ${nodeExe}`);
  await fs.mkdir(path.join(outputDir, "runtime"), { recursive: true });
  await fs.copyFile(nodeExe, path.join(outputDir, "runtime", "node.exe"));

  await fs.writeFile(path.join(outputDir, "README.txt"), "﻿" + readme.replace(/\n/g, "\r\n"), "utf8");

  // Windows 10/11 ship bsdtar, which can write zip files. Call it by full path:
  // a "tar" from Git for Windows on PATH is GNU tar, which cannot write zips.
  const windowsTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  console.log(`Creating ${zipPath}`);
  const result = spawnSync(windowsTar, ["-a", "-c", "-f", zipPath, "-C", outputsDir, packageName], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`Creating the zip failed (tar exit code ${result.status}). The folder is still at ${outputDir}.`);
  }

  const { size } = await fs.stat(zipPath);
  console.log("");
  console.log(`Portable folder: ${outputDir}`);
  console.log(`Portable zip:    ${zipPath} (${(size / 1024 / 1024).toFixed(1)} MB)`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
