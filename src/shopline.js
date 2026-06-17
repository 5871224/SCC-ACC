const crypto = require("crypto");
const path = require("path");
const ExcelJS = require("exceljs");

const FILTERED_STATUSES = new Set([
  "\u9000\u6b3e\u51cd\u7d50",
  "\u9000\u6b3e\u89e3\u51cd",
  "\u5faa\u74b0\u4fdd\u8b49\u91d1\u91cb\u653e",
]);

const FIELD_LABELS = {
  transactionTime: "\u4ea4\u6613\u6642\u9593",
  transactionStatus: "\u4ea4\u6613\u72c0\u614b",
  orderNumber: "\u8a02\u55ae\u865f\u78bc",
  transactionSerial: "\u4ea4\u6613\u5e8f\u865f",
  paymentTag: "\u652f\u4ed8\u6a19\u7c64",
  accountType: "\u5e33\u6236\u985e\u578b",
  type: "\u985e\u578b",
  amount: "\u91d1\u984d",
  fee: "\u624b\u7e8c\u8cbb",
  reserveAmount: "\u5faa\u74b0\u4fdd\u8b49\u91d1",
  actualReceiptAmount: "\u5be6\u969b\u6536\u6b3e\u91d1\u984d",
  availableBalanceAfter: "\u8b8a\u52d5\u5f8c\u53ef\u7528\u9918\u984d",
  frozenBalanceAfter: "\u8b8a\u52d5\u5f8c\u51cd\u7d50\u9918\u984d",
  settledBalanceAfter: "\u8b8a\u52d5\u5f8c\u5df2\u7d50\u7b97\u9918\u984d",
  settlementTime: "\u7d50\u5e33\u6642\u9593",
  settlementSerial: "\u7d50\u5e33\u5e8f\u865f",
  summary: "\u6982\u8981",
};

const METADATA_LABELS = {
  merchantName: "\u5546\u6236\u540d",
  merchantId: "\u5546\u6236ID",
  accountName: "\u5e33\u6236\u540d\u7a31\uff08\u5e63\u5225\uff09",
  timezone: "\u6642\u5340",
  settlementStartDate: "\u7d50\u5e33\u958b\u59cb\u65e5\u671f",
  settlementEndDate: "\u7d50\u5e33\u7d50\u675f\u65e5\u671f",
};

const KNOWN_HEADER_LABELS = new Set([
  ...Object.values(FIELD_LABELS),
  ...Object.values(METADATA_LABELS),
]);

function getText(value) {
  if (value == null) {
    return "";
  }

  if (typeof value === "object") {
    if (value.text != null) {
      return String(value.text).trim();
    }

    if (Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text).join("").trim();
    }

    if (value.formula != null && value.result != null) {
      return String(value.result).trim();
    }
  }

  return String(value).trim();
}

function toNullableNumber(value) {
  const text = getText(value).replace(/,/g, "");
  if (!text || text === "-") {
    return null;
  }

  const wrappedNegative = text.match(/^\((.+)\)$/);
  if (wrappedNegative) {
    const parsed = Number(wrappedNegative[1]);
    return Number.isFinite(parsed) ? -parsed : null;
  }

  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeDateOnly(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  const text = getText(value);
  if (!text || text === "-") {
    return null;
  }

  const matched = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (!matched) {
    return text.replace(/\//g, "-");
  }

  return `${matched[1]}-${String(matched[2]).padStart(2, "0")}-${String(matched[3]).padStart(2, "0")}`;
}

function normalizeDateTime(value) {
  const text = getText(value);
  if (!text || text === "-") {
    return null;
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    const hour = String(value.getHours()).padStart(2, "0");
    const minute = String(value.getMinutes()).padStart(2, "0");
    const second = String(value.getSeconds()).padStart(2, "0");
    return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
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

function findHeaderRow(worksheet) {
  for (let rowIndex = 1; rowIndex <= worksheet.rowCount; rowIndex += 1) {
    const row = worksheet.getRow(rowIndex);
    let matched = false;

    row.eachCell({ includeEmpty: false }, (cell) => {
      const label = getText(cell.value);
      if (label === FIELD_LABELS.transactionTime || label === FIELD_LABELS.transactionStatus) {
        matched = true;
      }
    });

    if (matched) {
      return rowIndex;
    }
  }

  return null;
}

function buildColumnMap(worksheet, headerRowNumber) {
  const map = new Map();
  const row = worksheet.getRow(headerRowNumber);

  row.eachCell({ includeEmpty: false }, (cell, columnNumber) => {
    const label = getText(cell.value);
    if (label) {
      map.set(label, columnNumber);
    }
  });

  return map;
}

function readRowText(row, columnMap, label) {
  const column = columnMap.get(label);
  if (!column) {
    return "";
  }

  return getText(row.getCell(column).value);
}

function readRowValue(row, columnMap, label) {
  const column = columnMap.get(label);
  if (!column) {
    return null;
  }

  return row.getCell(column).value;
}

function hashImportKey(payload) {
  return crypto.createHash("sha1").update(JSON.stringify(payload)).digest("hex");
}

function readMetadata(worksheet) {
  const metadata = {};
  for (let rowIndex = 1; rowIndex <= 6; rowIndex += 1) {
    const row = worksheet.getRow(rowIndex);
    const label = getText(row.getCell(1).value);
    const value = row.getCell(2).value;

    for (const [key, expectedLabel] of Object.entries(METADATA_LABELS)) {
      if (label === expectedLabel) {
        metadata[key] = key === "settlementStartDate" || key === "settlementEndDate"
          ? normalizeDateOnly(value)
          : getText(value);
      }
    }
  }

  for (const key of Object.keys(METADATA_LABELS)) {
    if (!Object.prototype.hasOwnProperty.call(metadata, key)) {
      metadata[key] = "";
    }
  }

  return metadata;
}

function normalizeShoplineRow(rawRow, context) {
  const {
    worksheetName,
    sourceFileName,
    merchantName,
    merchantId,
    accountName,
    timezone,
    settlementStartDate,
    settlementEndDate,
    rowNumber,
    columnMap,
  } = context;

  const transactionStatus = readRowText(rawRow, columnMap, FIELD_LABELS.transactionStatus);
  const transactionTime = normalizeDateTime(readRowValue(rawRow, columnMap, FIELD_LABELS.transactionTime));
  const settlementTime = normalizeDateTime(readRowValue(rawRow, columnMap, FIELD_LABELS.settlementTime));
  const orderNumber = readRowText(rawRow, columnMap, FIELD_LABELS.orderNumber);
  const transactionSerial = readRowText(rawRow, columnMap, FIELD_LABELS.transactionSerial);
  const paymentTag = readRowText(rawRow, columnMap, FIELD_LABELS.paymentTag);
  const accountType = readRowText(rawRow, columnMap, FIELD_LABELS.accountType);
  const type = readRowText(rawRow, columnMap, FIELD_LABELS.type);
  const amount = toNullableNumber(readRowValue(rawRow, columnMap, FIELD_LABELS.amount));
  const fee = toNullableNumber(readRowValue(rawRow, columnMap, FIELD_LABELS.fee));
  const reserveAmount = toNullableNumber(readRowValue(rawRow, columnMap, FIELD_LABELS.reserveAmount));
  const actualReceiptAmount = toNullableNumber(
    readRowValue(rawRow, columnMap, FIELD_LABELS.actualReceiptAmount)
  );
  const availableBalanceAfter = toNullableNumber(
    readRowValue(rawRow, columnMap, FIELD_LABELS.availableBalanceAfter)
  );
  const frozenBalanceAfter = toNullableNumber(
    readRowValue(rawRow, columnMap, FIELD_LABELS.frozenBalanceAfter)
  );
  const settledBalanceAfter = toNullableNumber(
    readRowValue(rawRow, columnMap, FIELD_LABELS.settledBalanceAfter)
  );
  const settlementSerial = readRowText(rawRow, columnMap, FIELD_LABELS.settlementSerial);
  const summary = readRowText(rawRow, columnMap, FIELD_LABELS.summary);

  const rawColumns = {};
  for (const [label, column] of columnMap.entries()) {
    rawColumns[label] = getText(rawRow.getCell(column).value);
  }

  const extraColumns = {};
  for (const [label, value] of Object.entries(rawColumns)) {
    if (!KNOWN_HEADER_LABELS.has(label)) {
      extraColumns[label] = value;
    }
  }

  const importKey = hashImportKey({
    merchantId: merchantId || "",
    settlementStartDate: settlementStartDate || "",
    settlementEndDate: settlementEndDate || "",
    transactionTime: transactionTime || "",
    transactionStatus: transactionStatus || "",
    orderNumber: orderNumber || "",
    transactionSerial: transactionSerial || "",
    paymentTag: paymentTag || "",
    accountType: accountType || "",
    type: type || "",
    amount: amount ?? null,
    fee: fee ?? null,
    reserveAmount: reserveAmount ?? null,
    actualReceiptAmount: actualReceiptAmount ?? null,
    availableBalanceAfter: availableBalanceAfter ?? null,
    frozenBalanceAfter: frozenBalanceAfter ?? null,
    settledBalanceAfter: settledBalanceAfter ?? null,
    settlementTime: settlementTime || "",
    settlementSerial: settlementSerial || "",
    summary: summary || "",
  });

  return {
    importKey,
    sourceFileName,
    worksheetName,
    sourceRowNumber: rowNumber,
    merchantName,
    merchantId,
    accountName,
    timezone,
    settlementStartDate,
    settlementEndDate,
    transactionTime,
    transactionStatus,
    orderNumber,
    transactionSerial,
    paymentTag,
    accountType,
    type,
    amount,
    fee,
    reserveAmount,
    actualReceiptAmount,
    availableBalanceAfter,
    frozenBalanceAfter,
    settledBalanceAfter,
    settlementTime,
    settlementSerial,
    summary,
    rawColumnsJson: JSON.stringify(rawColumns),
    extraColumnsJson: JSON.stringify(extraColumns),
  };
}

async function parseShoplineWorkbook(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);

  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw new Error("SHOPLINE workbook has no worksheets.");
  }

  const headerRowNumber = findHeaderRow(worksheet);
  if (!headerRowNumber) {
    throw new Error("Could not find the SHOPLINE header row.");
  }

  const columnMap = buildColumnMap(worksheet, headerRowNumber);
  const metadata = readMetadata(worksheet);
  const sourceFileName = path.basename(filePath);

  const rows = [];
  for (let rowNumber = headerRowNumber + 1; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const rawRow = worksheet.getRow(rowNumber);
    const transactionStatus = readRowText(rawRow, columnMap, FIELD_LABELS.transactionStatus);
    const transactionTime = normalizeDateTime(readRowValue(rawRow, columnMap, FIELD_LABELS.transactionTime));

    if (!transactionStatus && !transactionTime) {
      continue;
    }

    if (FILTERED_STATUSES.has(transactionStatus)) {
      continue;
    }

    rows.push(
      normalizeShoplineRow(rawRow, {
        worksheetName: worksheet.name,
        sourceFileName,
        merchantName: metadata.merchantName || "",
        merchantId: metadata.merchantId || "",
        accountName: metadata.accountName || "",
        timezone: metadata.timezone || "",
        settlementStartDate: metadata.settlementStartDate || "",
        settlementEndDate: metadata.settlementEndDate || "",
        rowNumber,
        columnMap,
      })
    );
  }

  rows.sort((left, right) => {
    const leftKey = left.transactionTime || left.settlementTime || "";
    const rightKey = right.transactionTime || right.settlementTime || "";
    if (leftKey === rightKey) {
      return left.sourceRowNumber - right.sourceRowNumber;
    }

    return leftKey.localeCompare(rightKey);
  });

  return {
    sourceFileName,
    worksheetName: worksheet.name,
    headerRowNumber,
    metadata,
    rows,
  };
}

module.exports = {
  FILTERED_STATUSES,
  FIELD_LABELS,
  METADATA_LABELS,
  KNOWN_HEADER_LABELS,
  buildColumnMap,
  findHeaderRow,
  getText,
  normalizeDateOnly,
  normalizeDateTime,
  parseShoplineWorkbook,
  readMetadata,
  toNullableNumber,
};
