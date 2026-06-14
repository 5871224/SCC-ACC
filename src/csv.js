const fs = require("fs/promises");
const { parse } = require("csv-parse/sync");

function decodeCsvBuffer(buffer) {
  const utf8Text = buffer.toString("utf8");
  if (!utf8Text.includes("\uFFFD")) {
    return utf8Text;
  }

  const decoder = new TextDecoder("big5");
  return decoder.decode(buffer);
}

function cleanExcelWrappedValue(value) {
  if (value == null) return "";
  const text = String(value).trim();
  const excelWrapped = text.match(/^="([\s\S]*)"$/);
  return excelWrapped ? excelWrapped[1] : text;
}

function cleanAmount(value) {
  const cleaned = cleanExcelWrappedValue(value).replace(/,/g, "").trim();
  if (!cleaned) return 0;
  return Number(cleaned);
}

function cleanNullableText(value) {
  const cleaned = cleanExcelWrappedValue(value).replace(/\u3000/g, " ").trim();
  if (!cleaned || cleaned === "-") return null;
  return cleaned;
}

function mapTransaction(row) {
  return {
    txnDate: cleanExcelWrappedValue(row["日期"]),
    summary: cleanNullableText(row["摘要"]),
    currency: cleanNullableText(row["幣別"]),
    debitAmount: cleanAmount(row["支出金額"]),
    creditAmount: cleanAmount(row["存入金額"]),
    balance: cleanAmount(row["餘額"]),
    remark: cleanNullableText(row["備註"]),
    counterpartyAccount: cleanNullableText(row["轉出入帳號"]),
    note: cleanNullableText(row["註記"]),
    raw: row,
  };
}

function formatCtbcDateForComparison(value) {
  if (value == null) {
    return "";
  }

  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}/${month}/${day}`;
  }

  const text = String(value).trim();
  if (!text) {
    return "";
  }

  const matched = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (matched) {
    return `${matched[1]}/${String(matched[2]).padStart(2, "0")}/${String(matched[3]).padStart(2, "0")}`;
  }

  return text.replace(/-/g, "/");
}

function normalizeComparableValue(value) {
  if (value == null) {
    return "";
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }

  return String(value).trim().replace(/\s+/g, " ");
}

function buildCtbcComparisonKey(transaction) {
  return [
    formatCtbcDateForComparison(transaction.txnDate),
    transaction.summary,
    transaction.debitAmount,
    transaction.creditAmount,
    transaction.balance,
    transaction.remark,
    transaction.counterpartyAccount,
    transaction.note,
  ]
    .map(normalizeComparableValue)
    .join("|");
}

function normalizeDbRowForComparison(row) {
  return {
    txnDate: formatCtbcDateForComparison(row.日期 ?? row.txnDate),
    summary: cleanNullableText(row.摘要 ?? row.summary),
    debitAmount: cleanAmount(row.支出 ?? row.debitAmount),
    creditAmount: cleanAmount(row.存入 ?? row.creditAmount),
    balance: cleanAmount(row.餘額 ?? row.balance),
    remark: cleanNullableText(row.備註 ?? row.remark),
    counterpartyAccount: cleanNullableText(row.轉出入帳號 ?? row.counterpartyAccount),
    note: cleanNullableText(row.註記 ?? row.note),
  };
}

function findCtbcImportStartIndex(transactions, anchorTransactions) {
  if (!anchorTransactions.length) {
    return 0;
  }

  const anchorKeys = anchorTransactions.map(buildCtbcComparisonKey);
  const windowSize = anchorKeys.length;
  let matchedIndex = -1;

  for (let index = 0; index <= transactions.length - windowSize; index += 1) {
    let matched = true;

    for (let offset = 0; offset < windowSize; offset += 1) {
      if (buildCtbcComparisonKey(transactions[index + offset]) !== anchorKeys[offset]) {
        matched = false;
        break;
      }
    }

    if (matched) {
      matchedIndex = index;
    }
  }

  if (matchedIndex < 0) {
    return null;
  }

  return matchedIndex + windowSize;
}

async function parseCtbcCsv(filePath) {
  const buffer = await fs.readFile(filePath);
  const content = decodeCsvBuffer(buffer);
  const records = parse(content, {
    columns: true,
    skip_empty_lines: true,
    trim: false,
    relax_quotes: true,
  });

  return records.map(mapTransaction);
}

module.exports = {
  buildCtbcComparisonKey,
  findCtbcImportStartIndex,
  mapTransaction,
  normalizeDbRowForComparison,
  parseCtbcCsv,
};
