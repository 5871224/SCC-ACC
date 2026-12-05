const sql = require("mssql");
const { findCtbcImportStartIndex, normalizeDbRowForComparison } = require("./csv");

function getSqlConfigFromEnv(env) {
  return {
    server: env.SQL_SERVER_HOST,
    port: Number(env.SQL_SERVER_PORT || 1433),
    database: env.SQL_SERVER_DATABASE,
    user: env.SQL_SERVER_USER,
    password: env.SQL_SERVER_PASSWORD,
    options: {
      encrypt: String(env.SQL_SERVER_ENCRYPT || "true").toLowerCase() === "true",
      trustServerCertificate:
        String(env.SQL_SERVER_TRUST_SERVER_CERTIFICATE || "true").toLowerCase() === "true",
    },
  };
}

async function connectSql(env = process.env) {
  const config = getSqlConfigFromEnv(env);
  if (!config.server || !config.database || !config.user || !config.password) {
    throw new Error("SQL Server settings are incomplete. Fill .env first.");
  }

  return sql.connect(config);
}

function normalizeDbText(value) {
  if (value == null) {
    return "";
  }

  return String(value).trim();
}

function normalizeDbNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function toSqlDateString(value) {
  if (value == null) {
    return null;
  }

  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  const text = String(value).trim();
  if (!text) {
    return null;
  }

  const matched = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (matched) {
    return `${matched[1]}-${String(matched[2]).padStart(2, "0")}-${String(matched[3]).padStart(2, "0")}`;
  }

  return text.replace(/\//g, "-");
}

async function fetchRecentAccountRows(pool, accountSubject, limit = 3) {
  const result = await pool
    .request()
    .input("accountSubject", sql.NVarChar(20), accountSubject)
    .input("limit", sql.Int, limit)
    .query(`
      SELECT TOP (@limit)
        帳戶科目,
        日期,
        摘要,
        支出,
        存入,
        餘額,
        備註,
        轉出入帳號,
        註記
      FROM dbo.帳戶明細
      WHERE 帳戶科目 = @accountSubject
      ORDER BY 識別碼 DESC
    `);

  return result.recordset.reverse().map((row) => normalizeDbRowForComparison(row));
}

async function resolveImportStartIndex(pool, accountSubject, transactions, anchorLimit = 3) {
  const recentRows = await fetchRecentAccountRows(pool, accountSubject, anchorLimit);
  if (!recentRows.length) {
    return 0;
  }

  for (let count = Math.min(anchorLimit, recentRows.length); count >= 1; count -= 1) {
    const anchorRows = recentRows.slice(recentRows.length - count);
    const startIndex = findCtbcImportStartIndex(transactions, anchorRows);
    if (startIndex != null) {
      return startIndex;
    }
  }

  return 0;
}

async function insertTransactions(pool, accountSubject, transactions) {
  if (!transactions.length) {
    return 0;
  }

  let insertedCount = 0;

  for (const txn of transactions) {
    const result = await pool
      .request()
      .input("accountSubject", sql.NVarChar(20), accountSubject)
      .input("txnDate", sql.Date, toSqlDateString(txn.txnDate))
      .input("summary", sql.NVarChar(100), normalizeDbText(txn.summary))
      .input("debitAmount", sql.Decimal(18, 2), normalizeDbNumber(txn.debitAmount))
      .input("creditAmount", sql.Decimal(18, 2), normalizeDbNumber(txn.creditAmount))
      .input("balance", sql.Decimal(18, 2), normalizeDbNumber(txn.balance))
      .input("remark", sql.NVarChar(100), normalizeDbText(txn.remark))
      .input("counterpartyAccount", sql.NVarChar(100), normalizeDbText(txn.counterpartyAccount))
      .input("note", sql.NVarChar(100), normalizeDbText(txn.note))
      .query(`
        IF NOT EXISTS (
          SELECT 1
          FROM dbo.帳戶明細
          WHERE 帳戶科目 = @accountSubject
            AND 日期 = @txnDate
            AND 摘要 = @summary
            AND 支出 = @debitAmount
            AND 存入 = @creditAmount
            AND 餘額 = @balance
            AND 備註 = @remark
            AND 轉出入帳號 = @counterpartyAccount
            AND 註記 = @note
        )
        BEGIN
          INSERT INTO dbo.帳戶明細 (
            帳戶科目,
            日期,
            摘要,
            支出,
            存入,
            餘額,
            備註,
            轉出入帳號,
            註記
          )
          VALUES (
            @accountSubject,
            @txnDate,
            @summary,
            @debitAmount,
            @creditAmount,
            @balance,
            @remark,
            @counterpartyAccount,
            @note
          )
        END
      `);

    insertedCount += result.rowsAffected.reduce((sum, value) => sum + value, 0);
  }

  return insertedCount;
}

// Date (local midnight) of the newest transaction already imported for this account subject,
// or null when there is none. Used to decide how far back the next download must reach.
async function fetchLastImportedDate(pool, accountSubject, tableName = "dbo.帳戶明細") {
  const result = await pool
    .request()
    .input("accountSubject", sql.NVarChar(20), accountSubject)
    .query(`
      SELECT CONVERT(char(10), MAX(日期), 23) AS lastDate
      FROM ${tableName} WITH (NOLOCK)
      WHERE 帳戶科目 = @accountSubject
    `);

  const matched = String(result.recordset[0]?.lastDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return matched ? new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3])) : null;
}

async function importTransactionsFromCsv(pool, accountSubject, transactions) {
  if (!accountSubject) {
    throw new Error("CTBC account subject is required for importing.");
  }

  const startIndex = await resolveImportStartIndex(pool, accountSubject, transactions, 3);
  const newTransactions = transactions.slice(startIndex);
  const insertedCount = await insertTransactions(pool, accountSubject, newTransactions);

  return {
    anchorStartIndex: startIndex,
    candidateCount: newTransactions.length,
    importedCount: insertedCount,
    skippedCount: startIndex,
    totalCount: transactions.length,
  };
}

module.exports = {
  connectSql,
  fetchLastImportedDate,
  fetchRecentAccountRows,
  importTransactionsFromCsv,
  insertTransactions,
  resolveImportStartIndex,
};
