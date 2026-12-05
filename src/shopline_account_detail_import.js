const sql = require("mssql");

function quoteSqlIdentifier(name) {
  return `[${String(name).replace(/]/g, "]]")}]`;
}

function normalizeText(value) {
  if (value == null) {
    return "";
  }

  return String(value).trim();
}

function toDateTimeString(value) {
  if (value == null) {
    return null;
  }

  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    const hour = String(value.getHours()).padStart(2, "0");
    const minute = String(value.getMinutes()).padStart(2, "0");
    const second = String(value.getSeconds()).padStart(2, "0");
    return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
  }

  const text = String(value).trim();
  if (!text) {
    return null;
  }

  const matched = text.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/
  );
  if (!matched) {
    return text.replace(/\//g, "-");
  }

  const year = matched[1];
  const month = String(matched[2]).padStart(2, "0");
  const day = String(matched[3]).padStart(2, "0");
  const hour = String(matched[4] || "0").padStart(2, "0");
  const minute = String(matched[5] || "0").padStart(2, "0");
  const second = String(matched[6] || "0").padStart(2, "0");
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

function splitAmount(amount, fee) {
  const amountNumber = Number(amount ?? 0);
  const feeNumber = Number(fee ?? 0);
  const net = amountNumber + feeNumber;

  if (!Number.isFinite(net)) {
    return { debitAmount: 0, creditAmount: 0 };
  }

  if (net < 0) {
    return { debitAmount: Math.abs(net), creditAmount: 0 };
  }

  return { debitAmount: 0, creditAmount: net };
}

function getShoplineAccountDetailConfig(env = process.env) {
  return {
    schema: env.SHOPLINE_SQL_TABLE_SCHEMA || "dbo",
    table: env.SHOPLINE_SQL_TABLE_NAME || "\u5e33\u6236\u660e\u7d30",
    accountSubject: env.SHOPLINE_ACCOUNT_SUBJECT || "1121-03",
  };
}

function formatTableName(config) {
  return `${quoteSqlIdentifier(config.schema)}.${quoteSqlIdentifier(config.table)}`;
}

async function getIdentityInfo(pool, config) {
  const objectName = `${config.schema}.${config.table}`.replace(/'/g, "''");
  const result = await pool.request().query(`
    SELECT
      CAST(COLUMNPROPERTY(OBJECT_ID(N'${objectName}'), N'\u8b58\u5225\u78bc', 'IsIdentity') AS bit) AS isIdentity,
      ISNULL((SELECT MAX(\u8b58\u5225\u78bc) FROM ${formatTableName(config)}), 0) AS maxId
  `);

  const row = result.recordset[0] || {};
  return {
    isIdentity: Boolean(row.isIdentity),
    maxId: Number(row.maxId || 0),
  };
}

function buildInsertStatement(tableName, isIdentity) {
  const columns = [];
  const values = [];

  if (!isIdentity) {
    columns.push("\u8b58\u5225\u78bc");
    values.push("@rowId");
  }

  columns.push(
    "\u5e33\u6236\u79d1\u76ee",
    "\u65e5\u671f",
    "\u6458\u8981",
    "\u652f\u51fa",
    "\u5b58\u5165",
    "\u9918\u984d",
    "\u5099\u8a3b",
    "\u8f49\u51fa\u5165\u5e33\u865f",
    "\u8a3c\u8a18",
    "\u50b3\u7968\u55ae\u865f",
    "\u8a02\u55ae\u7de8\u865f",
    "\u5efa\u7acb\u6642\u9593"
  );

  values.push(
    "@accountSubject",
    "CONVERT(datetime2(0), NULLIF(@entryDate, ''), 120)",
    "@summary",
    "@debitAmount",
    "@creditAmount",
    "NULL",
    "@remark",
    "NULL",
    "NULL",
    "NULL",
    "@orderNumber",
    "CONVERT(datetime2(0), SYSDATETIME())"
  );

  return {
    columns,
    values,
    sql: `
      IF NOT EXISTS (
        SELECT 1
        FROM ${tableName}
        WHERE \u5e33\u6236\u79d1\u76ee = @accountSubject
          AND \u65e5\u671f = CONVERT(datetime2(0), NULLIF(@entryDate, ''), 120)
          AND ISNULL(\u6458\u8981, N'') = ISNULL(@summary, N'')
          AND ISNULL(\u5099\u8a3b, N'') = ISNULL(@remark, N'')
          AND ISNULL(\u8a02\u55ae\u7de8\u865f, N'') = ISNULL(@orderNumber, N'')
          AND ISNULL(\u652f\u51fa, 0) = @debitAmount
          AND ISNULL(\u5b58\u5165, 0) = @creditAmount
      )
      BEGIN
        INSERT INTO ${tableName} (${columns.map(quoteSqlIdentifier).join(", ")})
        VALUES (${values.join(", ")})
      END
    `,
  };
}

async function insertShoplineAccountDetailRows(pool, rows, env = process.env) {
  if (!rows.length) {
    return 0;
  }

  const config = getShoplineAccountDetailConfig(env);
  const tableName = formatTableName(config);
  const identityInfo = await getIdentityInfo(pool, config);
  let insertedCount = 0;

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const netAmount = Number(row.amount ?? 0) + Number(row.fee ?? 0);
    const debitAmount = netAmount < 0 ? Math.abs(netAmount) : 0;
    const creditAmount = netAmount < 0 ? 0 : netAmount;
    const entryDate = toDateTimeString(row.transactionTime);
    const nextId = identityInfo.isIdentity ? null : identityInfo.maxId + index + 1;
    const insert = buildInsertStatement(tableName, identityInfo.isIdentity);

    const request = pool.request();
    if (!identityInfo.isIdentity) {
      request.input("rowId", sql.BigInt, nextId);
    }

    request
      .input("accountSubject", sql.NVarChar(20), normalizeText(config.accountSubject))
      .input("entryDate", sql.NVarChar(19), entryDate)
      .input("summary", sql.NVarChar(100), normalizeText(row.paymentTag))
      .input("debitAmount", sql.Decimal(18, 2), debitAmount)
      .input("creditAmount", sql.Decimal(18, 2), creditAmount)
      .input("remark", sql.NVarChar(100), normalizeText(row.transactionStatus))
      .input("orderNumber", sql.NVarChar(255), normalizeText(row.orderNumber));

    const result = await request.query(insert.sql);
    insertedCount += result.rowsAffected.reduce((sum, value) => sum + value, 0);
  }

  return insertedCount;
}

function toLocalDay(dateTimeText) {
  const matched = String(dateTimeText || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return matched ? new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3])) : null;
}

function formatDay(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}

// The export always covers only the last week. If the newest SHOPLINE row already in SQL is
// older than the earliest row in this report, the days in between were never downloaded
// (e.g. nobody ran this for over a week). Returns that range, or null when the data connects.
function findShoplineGap(lastImportedDate, rows) {
  if (!lastImportedDate || !rows.length) {
    return null;
  }

  const days = rows.map((row) => toLocalDay(row.transactionTime)).filter(Boolean);
  if (!days.length) {
    return null;
  }

  const earliestInReport = new Date(Math.min(...days.map((day) => day.getTime())));
  if (earliestInReport <= lastImportedDate) {
    return null;
  }

  return { from: formatDay(lastImportedDate), to: formatDay(earliestInReport) };
}

module.exports = {
  findShoplineGap,
  formatTableName,
  getShoplineAccountDetailConfig,
  insertShoplineAccountDetailRows,
  splitAmount,
  toDateTimeString,
};
