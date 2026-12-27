'use strict';

const path       = require('path');
const { Worker } = require('worker_threads');
const multer     = require('multer');
const AppError   = require('./AppError');

const MAX_UPLOAD_BYTES       = 5 * 1024 * 1024;   // 5 MB compressed
const MAX_DECOMPRESSED_BYTES = 15 * 1024 * 1024;  // 15 MB max decompressed ZIP/XML payload (HI-10)
const MAX_IMPORT_ROWS        = 2000;              // Hard cap per bulk upload (HI-10)

/**
 * Inspect ZIP central directory entries inside an `.xlsx` buffer BEFORE
 * decompressing anything to block ZIP/XML bombs in O(entries) time (HI-10).
 */
const assertSafeZipArchive = (buf) => {
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    throw AppError.badRequest('Invalid .xlsx file signature (expected ZIP container).', 'INVALID_FILE_FORMAT');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 within last 65KB
  const minPos = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw AppError.badRequest('Corrupted .xlsx archive (missing central directory).', 'INVALID_FILE_FORMAT');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize       = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset     = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > 200 || cdOffset + cdSize > buf.length) {
    throw AppError.badRequest('Archive contains too many internal entries or invalid offsets.', 'INVALID_FILE_FORMAT');
  }

  let totalUncompressed = 0;
  let ptr = cdOffset;
  for (let e = 0; e < totalEntries && ptr + 46 <= buf.length; e++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const fileNameLen      = buf.readUInt16LE(ptr + 28);
    const extraLen         = buf.readUInt16LE(ptr + 30);
    const commentLen       = buf.readUInt16LE(ptr + 32);

    if (uncompressedSize === 0xffffffff) {
      throw AppError.badRequest('ZIP64 archives are not permitted for spreadsheet uploads.', 'INVALID_FILE_FORMAT');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_DECOMPRESSED_BYTES) {
      throw AppError.badRequest(
        `Decompressed spreadsheet exceeds the ${Math.round(MAX_DECOMPRESSED_BYTES / (1024 * 1024))} MB safety limit.`,
        'FILE_TOO_LARGE'
      );
    }
    ptr += 46 + fileNameLen + extraLen + commentLen;
  }
};

const assertSafeCsvBuffer = (buf) => {
  // Reject binary / null-byte polyglots masquerading as CSV
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0x00) {
      throw AppError.badRequest('Invalid CSV file: binary content detected.', 'INVALID_FILE_FORMAT');
    }
  }
};

/**
 * RFC-4180 compliant, bounded CSV parser returning null-prototype objects (HI-10, F-28).
 */
const parseCsvBuffer = (buf, maxRows = MAX_IMPORT_ROWS) => {
  assertSafeCsvBuffer(buf);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const rows = [];
  let curRow = [];
  let curCell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          curCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        curCell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',' || ch === ';') {
      // Auto-detect delimiter on header line if semicolon is used
      if (ch === ';' && rows.length === 0 && !curRow.length && text.indexOf(',') !== -1 && text.indexOf(',') < text.indexOf('\n')) {
        curCell += ch;
      } else {
        curRow.push(curCell.trim());
        curCell = '';
      }
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      curRow.push(curCell.trim());
      curCell = '';
      if (curRow.some((v) => v !== '')) {
        rows.push(curRow);
        if (rows.length > maxRows + 1) {
          throw AppError.badRequest(`Import exceeds maximum of ${maxRows} rows.`, 'TOO_MANY_ROWS');
        }
      }
      curRow = [];
    } else {
      curCell += ch;
    }
  }
  if (curCell.length > 0 || curRow.length > 0) {
    curRow.push(curCell.trim());
    if (curRow.some((v) => v !== '')) rows.push(curRow);
  }

  if (rows.length < 2) return [];
  if (rows.length - 1 > maxRows) {
    throw AppError.badRequest(`Import exceeds maximum of ${maxRows} rows.`, 'TOO_MANY_ROWS');
  }

  const headers = rows[0].map((h) => h.replace(/^["']|["']$/g, '').trim());
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const obj = Object.create(null);
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      obj[key] = rows[r][c] !== undefined ? rows[r][c] : '';
    }
    out.push(obj);
  }
  return out;
};

/**
 * Parse `.xlsx` off the main event loop via `worker_threads` + `exceljs` (HI-10).
 */
const parseXlsxBuffer = (buf, maxRows = MAX_IMPORT_ROWS) => {
  assertSafeZipArchive(buf);

  return new Promise((resolve, reject) => {
    const workerCode = `
      const { parentPort, workerData } = require('worker_threads');
      (async () => {
        try {
          const ExcelJS = require('exceljs');
          const wb = new ExcelJS.Workbook();
          await wb.xlsx.load(Buffer.from(workerData.buf));
          const sheet = wb.worksheets[0];
          if (!sheet) return parentPort.postMessage({ ok: true, rows: [] });

          const headers = [];
          const out = [];
          let dataCount = 0;

          sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
            const vals = row.values; // 1-indexed in ExcelJS
            if (headers.length === 0) {
              for (let i = 1; i < vals.length; i++) {
                const raw = vals[i];
                const h = raw && typeof raw === 'object' ? String(raw.text ?? raw.result ?? '').trim() : String(raw ?? '').trim();
                headers[i] = h;
              }
              return;
            }
            dataCount++;
            if (dataCount > workerData.maxRows) {
              throw new Error('TOO_MANY_ROWS');
            }
            const item = Object.create(null);
            for (let i = 1; i < headers.length; i++) {
              const key = headers[i];
              if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
              const cellVal = vals[i];
              if (cellVal && typeof cellVal === 'object') {
                item[key] = cellVal.text !== undefined ? String(cellVal.text) : (cellVal.result !== undefined ? cellVal.result : '');
              } else {
                item[key] = cellVal !== undefined && cellVal !== null ? cellVal : '';
              }
            }
            out.push(item);
          });
          parentPort.postMessage({ ok: true, rows: out });
        } catch (err) {
          parentPort.postMessage({ ok: false, code: err.message === 'TOO_MANY_ROWS' ? 'TOO_MANY_ROWS' : 'PARSE_FAILED', msg: err.message });
        }
      })();
    `;

    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { buf, maxRows },
    });

    const timer = setTimeout(() => {
      worker.terminate();
      reject(AppError.badRequest('Spreadsheet parsing timed out.', 'UPLOAD_TIMEOUT'));
    }, 10_000);

    worker.once('message', (res) => {
      clearTimeout(timer);
      if (res.ok) return resolve(res.rows);
      if (res.code === 'TOO_MANY_ROWS') {
        return reject(AppError.badRequest(`Import exceeds maximum of ${maxRows} rows.`, 'TOO_MANY_ROWS'));
      }
      return reject(AppError.badRequest('Failed to parse .xlsx file. Ensure it is a valid Excel workbook.', 'INVALID_FILE_FORMAT'));
    });

    worker.once('error', (err) => {
      clearTimeout(timer);
      reject(AppError.badRequest(`Failed to read spreadsheet: ${err.message}`, 'INVALID_FILE_FORMAT'));
    });
  });
};

/**
 * Shared multer upload middleware permitting only `.csv` and `.xlsx` up to 5 MB (HI-10).
 */
const spreadsheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (['.xlsx', '.csv'].includes(ext)) {
      cb(null, true);
    } else {
      cb(AppError.badRequest('Only .xlsx and .csv files are permitted.', 'INVALID_FILE_TYPE'));
    }
  },
});

const parseUploadedSpreadsheet = async (file, maxRows = MAX_IMPORT_ROWS) => {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw AppError.badRequest('Please upload a non-empty .xlsx or .csv file.', 'MISSING_FILE');
  }
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ext === '.csv') return parseCsvBuffer(file.buffer, maxRows);
  if (ext === '.xlsx') return parseXlsxBuffer(file.buffer, maxRows);
  throw AppError.badRequest('Unsupported spreadsheet extension. Use .xlsx or .csv.', 'INVALID_FILE_TYPE');
};

module.exports = {
  MAX_UPLOAD_BYTES,
  MAX_IMPORT_ROWS,
  spreadsheetUpload,
  parseUploadedSpreadsheet,
};
