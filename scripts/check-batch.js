const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// Run the real batch and Chrome with local downloads and no live SQL or login.
const cwd = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "SCC 測試-"));
try {
  for (const dir of ["src", "scripts", "node_modules/dotenv"]) fs.mkdirSync(path.join(cwd, dir), { recursive: true });
  for (const file of ["一鍵匯入.bat", "中信網銀.bat", "src/index.js", "src/browser.js",
    "scripts/shopline_payment_center_import.js"]) {
    fs.copyFileSync(path.join(__dirname, "..", file), path.join(cwd, file));
  }
  const put = (name, data) => fs.writeFileSync(path.join(cwd, name), data);
  put(".env", "");
  put("node_modules/dotenv/package.json", "{}");
  put("node_modules/dotenv/index.js", "exports.config=()=>{}");
  put("src/db.js", `
    exports.connectSql = async () => ({close:async()=>{}});
    exports.fetchLastImportedDate = async () => null;
    let writing = false;
    exports.importTransactionsFromCsv = async () => {
      if (writing) throw Error("overlapping writes");
      writing = true;
      await new Promise(r => setTimeout(r, 200));
      writing = false;
      return 1;
    };
  `);
  put("src/shopline_account_detail_import.js", `
    exports.getShoplineAccountDetailConfig=()=>({});
    exports.formatTableName=exports.findShoplineGap=()=>null;
    exports.insertShoplineAccountDetailRows=require("./db").importTransactionsFromCsv;
  `);
  put("src/csv.js", "exports.parseCtbcCsv=()=>[{}]");
  put("src/shopline.js", "exports.parseShoplineWorkbook=()=>({rows:[{}]})");
  put("src/ctbc.js", `
    let ready;
    const both = new Promise(resolve => { ready = resolve });
    let first;
    exports.report = async (page, dir, save, ext) => {
      if (!first) first=page;
      else if (first !== page && first.context() === page.context()) ready();
      await both;
      await page.setContent('<a download="sample'+ext+'" href="data:text/plain,'+ext+'">download</a>');
      const [download] = await Promise.all([page.waitForEvent("download"), page.click("a")]);
      const file = await save(download,dir,ext);
      if (process.env.FAIL === ext) throw Error("test failure");
      return file;
    };
    exports.downloadCtbcCsv = ({page,downloadDir,saveReport}) => exports.report(page,downloadDir,saveReport,".csv");
  `);
  put("scripts/shopline_payment_center_export.js", 'exports.exportReport=(p,d,s)=>require("../src/ctbc").report(p,d,s,".xlsx")');
  for (const FAIL of ["", ".csv", ".xlsx"]) {
    const run = spawnSync("cmd.exe", ["/d", "/c", "一鍵匯入.bat"], {
      cwd, encoding: "utf8", timeout: 30000, windowsHide: true,
      env: { ...process.env, FAIL, NODE_PATH: path.resolve(__dirname, "../node_modules"),
        CTBC_COMPANY_ID:"test", CTBC_USER_ID:"test", CTBC_PASSWORD:"test", CTBC_ACCOUNT_SUBJECT:"test",
        CTBC2_COMPANY_ID:"", CTBC_DOWNLOAD_DIR:"", SHOPLINE_DOWNLOAD_DIR:"", SHOPLINE_CHROME_PROFILE_DIR:"" },
    });
    const read = name => fs.readFileSync(path.join(cwd,"work",name),"utf8");
    const log = read("import.log");
    assert.equal(run.status, FAIL ? 1 : 0, run.stdout + run.stderr + log);
    assert.ok(log.includes("CTBC exit=" + Number(FAIL === ".csv")), log);
    assert.ok(log.includes("SHOPLINE exit=" + Number(FAIL === ".xlsx")), log);
    assert.equal(read("downloads/sample.csv"), ".csv");
    assert.equal(read("shopline-downloads/sample.xlsx"), ".xlsx");
    put("work/import.log", "");
  }
  console.log("Parallel batch checks passed.");
} finally {
  fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
}
