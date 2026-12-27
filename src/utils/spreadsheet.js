'use strict';

const xlsx = require('xlsx');
const AppError = require('./AppError');

const MAX_ROWS = 500;
const MAX_COLUMNS = 64;
const key = value => String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const aliases = {
  products: {
    Name: [], CategoryName: ['category'], Stock: ['stockquantity'], SellingPrice: [],
    RealPrice: [], LoyaltyPoints: [], Barcode: [], Commission: [],
  },
  customers: {
    phone: ['phonenumber', 'téléphone', 'رقمالهاتف'], firstname: ['prénom', 'الاسم'],
    lastname: ['nom', 'اللقب'], address: ['adresse', 'العنوان'], profession: ['المهنة'],
    notes: ['ملاحظات'], points: ['pointsbalance', 'availablepoints', 'النقاط'],
    cashier: ['createdby', 'créépar'],
  },
};

function invalid(message) {
  throw AppError.badRequest(message, 'INVALID_IMPORT');
}

function readSheet(file) {
  if (!file?.buffer?.length) invalid('Select a nonempty spreadsheet.');
  const csv = /\.csv$/i.test(file.originalname);
  let workbook;
  try {
    const input = csv ? new TextDecoder('utf-8', { fatal: true }).decode(file.buffer) : file.buffer;
    workbook = xlsx.read(input, { type: csv ? 'string' : 'buffer', raw: true, sheets: 0,
      sheetRows: MAX_ROWS + 2, cellFormula: true, cellHTML: false });
  } catch {
    invalid('Cannot read the first sheet. Use XLSX, XLS or UTF-8 CSV.');
  }
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet?.['!ref']) invalid('No data found on the first sheet.');
  const range = xlsx.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
  if (range.e.r > MAX_ROWS || range.e.c >= MAX_COLUMNS) {
    invalid('The first sheet allows a header, 500 data rows and 64 columns.');
  }
  if (range.s.r !== 0 || !range.e.r) invalid('Use row 1 for headers and include at least one data row.');
  return { sheet, range, csv };
}

// A rejected transaction commits zero rows, including otherwise valid rows.
function failure(error, total, skipped) {
  if (!error.isOperational && !['23505', '23514', '22001', '22003', '23502'].includes(error.code)) throw error;
  const problem = error.isOperational ? error :
    AppError.badRequest('A value conflicts with existing data or exceeds a field limit.', 'INVALID_IMPORT');
  throw problem.withDetails({ accepted: 0, skipped, rejected: total - skipped });
}

function readImport(file, kind) {
  const { sheet, range, csv } = readSheet(file);
  const fields = new Map();
  for (const [name, others] of Object.entries(aliases[kind])) {
    for (const alias of [name, ...others]) fields.set(key(alias), name);
  }
  const required = kind === 'products' ? ['Name'] : ['phone', 'firstname'];
  const headers = new Map();
  for (let c = 0; c <= range.e.c; c++) {
    const field = fields.get(key(sheet[xlsx.utils.encode_cell({ r: 0, c })]?.v));
    if (!field) continue;
    if (headers.has(field)) invalid('Duplicate column ' + field);
    headers.set(field, c);
  }
  for (const field of required) if (!headers.has(field)) invalid('Missing column ' + field);

  const rows = [];
  let skipped = 0;
  for (let r = 1; r <= range.e.r; r++) {
    const row = { line: r + 1 };
    for (const [name, c] of headers) {
      const cell = sheet[xlsx.utils.encode_cell({ r, c })];
      if (cell?.f || cell?.t === 'e') row.invalid = true;
      let value = String(cell?.v ?? '').trim();
      if (csv) value = value.replace(/^'(?=[=+\-@0-9])/, '');
      if (value) row[name] = value;
    }
    const missing = required.some(name => !row[name]);
    const financial = ['Stock', 'SellingPrice', 'RealPrice', 'Commission', 'LoyaltyPoints', 'points']
      .some(name => row[name] !== undefined);
    if (missing && !financial && !row.invalid) skipped++;
    else rows.push(row);
  }
  const total = range.e.r;
  try {
    const names = new Set();
    for (const row of rows) {
      const fail = message => invalid('Row ' + row.line + ' — ' + message);
      if (row.invalid) fail('Use literal values, without formulas or error cells.');
      if (required.some(name => !row[name])) fail('Missing required values on a financial row.');
      for (const name of ['Stock', 'LoyaltyPoints', 'points', 'RealPrice', 'SellingPrice', 'Commission']) {
        if (row[name] === undefined) continue;
        const whole = ['Stock', 'LoyaltyPoints'].includes(name);
        const syntax = whole ? /^\d+$/ : /^\d+(?:\.\d{1,2})?$/;
        if (!syntax.test(row[name]) || Number(row[name]) > 2147483647) fail('Invalid ' + name);
        row[name] = Number(row[name]);
      }
      if (kind === 'customers') {
        if (!/^\+?[\d ().-]+$/.test(row.phone)) fail('Invalid phone number.');
        row.phone = row.phone.replace(/[ ().-]/g, '');
        if (!/^\+?\d{6,20}$/.test(row.phone)) fail('Expected 6 to 20 phone digits.');
        for (const [field, limit] of Object.entries({firstname:100, lastname:100, address:500, profession:100, notes:1000})) {
          if (row[field]?.length > limit) fail('Field too long — ' + field);
        }
      }
      const id = kind === 'products' ? row.Name.toLowerCase() : row.phone;
      if (names.has(id)) fail('Duplicate product or customer in the file.');
      names.add(id);
    }
    if (!rows.length) invalid('No complete rows to import.');
  } catch (error) {
    failure(error, total, skipped);
  }
  return { rows, counts: { accepted: rows.length, skipped, rejected: 0 } };
}

async function applyImport(file, kind, transaction, write) {
  const { rows, counts } = readImport(file, kind);
  try {
    return await transaction(async client => (await write(client, rows, counts)) ?? counts);
  } catch (error) {
    failure(error, rows.length + counts.skipped, counts.skipped);
  }
}

function summary({ accepted, skipped, rejected, replayed }) {
  return (replayed ? 'Already processed. ' : '') +
    'Accepted ' + accepted + ', skipped ' + skipped + ', rejected ' + rejected + '.';
}

module.exports = { readImport, applyImport, summary };
