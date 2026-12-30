const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("Build on Windows x64 with 64-bit Node.js.");
}

const root = path.resolve(__dirname, "..");
const outputs = path.join(root, "outputs");
const name = "SCC-ACC-portable";
const files = [
  ".env.example", "README.md", "package.json", "package-lock.json",
  "一鍵匯入.bat", "中信網銀.bat", "已結算餘額明細.bat",
  "scripts/shopline_payment_center_export.js",
  "scripts/shopline_payment_center_import.js",
  "scripts/check-date-gap.js",
  ...fs.readdirSync(path.join(root, "src")).filter(file => file.endsWith(".js")).map(file => "src/" + file),
  "node_modules",
];

fs.mkdirSync(outputs, { recursive: true });
const stage = fs.mkdtempSync(path.join(outputs, "build-"));
try {
  const folder = path.join(stage, name);
  for (const file of files) {
    fs.cpSync(path.join(root, file), path.join(folder, file), { recursive: true });
  }
  const node = path.join(folder, "runtime", "node.exe");
  fs.mkdirSync(path.dirname(node));
  fs.copyFileSync(process.execPath, node);
  const options = { cwd: folder, stdio: "inherit", windowsHide: true };
  execFileSync(node, ["scripts/check-date-gap.js"], options);
  execFileSync(node, ["-e", "require('./src/browser'); require('./scripts/shopline_payment_center_import')"], options);

  const zip = name + ".zip";
  // Force UTF-8 so Chinese launcher names survive extraction on other systems.
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory('${name}', '${zip}', 'Fastest', $true, [Text.Encoding]::UTF8)
  `], { ...options, cwd: stage });
  fs.renameSync(path.join(stage, zip), path.join(outputs, zip));
  console.log(path.join(outputs, zip));
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
