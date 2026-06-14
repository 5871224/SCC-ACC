const fs = require("fs/promises");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const outputDir = path.join(rootDir, "outputs", "ctbc-portable");

const filesToCopy = [
  ".env.example",
  "package.json",
  "package-lock.json",
  "run_ctbc_download.bat",
];

const dirsToCopy = ["src", "node_modules"];

async function copyIfExists(source, destination) {
  try {
    await fs.access(source);
  } catch {
    return false;
  }

  await fs.cp(source, destination, { recursive: true, force: true });
  return true;
}

async function main() {
  await fs.rm(outputDir, { recursive: true, force: true });
  await fs.mkdir(outputDir, { recursive: true });

  for (const fileName of filesToCopy) {
    const source = path.join(rootDir, fileName);
    const destination = path.join(outputDir, fileName);
    await copyIfExists(source, destination);
  }

  for (const dirName of dirsToCopy) {
    const source = path.join(rootDir, dirName);
    const destination = path.join(outputDir, dirName);
    const copied = await copyIfExists(source, destination);
    if (!copied && dirName === "node_modules") {
      throw new Error("node_modules was not found. Run npm install before packaging.");
    }
  }

  const readme = [
    "# CTBC Portable Package",
    "",
    "## Requirements",
    "- Windows",
    "- Node.js installed on the target machine",
    "- Google Chrome installed on the target machine",
    "",
    "## Setup",
    "1. Copy your `.env` file into this folder.",
    "2. If Chrome is installed in a non-standard path, set `CTBC_CHROME_PATH` in `.env`.",
    "3. Double-click `run_ctbc_download.bat`.",
    "",
    "## Notes",
    "- The package includes `src/`, `node_modules/`, and the batch file used to start the flow.",
    "- Secrets are not copied automatically. Put them in `.env` manually.",
    "- If the other machine uses a different Chrome path, the `CTBC_CHROME_PATH` override avoids hard-coded paths.",
    "",
  ].join("\r\n");

  await fs.writeFile(path.join(outputDir, "README.md"), readme, "utf8");
  console.log(`Portable package created at ${outputDir}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
