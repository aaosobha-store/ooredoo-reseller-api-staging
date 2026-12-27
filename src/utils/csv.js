'use strict';

// Mark digit-led names, dates and signed text separately from computed amounts.
function csvText(value) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  return /^[\p{C}\s]*[=+\-@＝＋－＠0-9]/u.test(text) ? "'" + text : text;
}

// Keep user text literal when a semicolon-delimited report is opened in Excel.
// Leave computed signed amounts numeric. Protect identifiers and phone numbers.
function csvCell(value) {
  let s = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (typeof value === 'string' && !/^-?\d+\.\d{2}$/.test(s) &&
      /^[\p{C}\s]*[=+\-@＝＋－＠]|^0\d/u.test(s)) s = "'" + s;
  return /[";,]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

const csvRow = cells => cells.map(csvCell).join(';');
module.exports = { csvRow, csvText };
