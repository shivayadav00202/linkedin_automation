import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseCsv } from './sheets-io.js';

const execFileAsync = promisify(execFile);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Extract the spreadsheet ID from a Google Sheets URL or return a bare ID.
 * @param {string} input
 * @returns {string}
 */
export function extractSpreadsheetId(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('Please provide a Google Sheet URL or ID.');
  }
  const trimmed = input.trim();
  const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch) return urlMatch[1];

  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) {
    return trimmed;
  }

  throw new Error('Invalid Google Sheet URL. Expected https://docs.google.com/spreadsheets/d/<ID>/...');
}

/**
 * Parse `gsheets readonly read-all <ID> --json` stdout into sheet title, headers, and row objects.
 * @param {string} stdout
 */
export function parseGsheetsReadAllOutput(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) {
    throw new Error('Google Sheet returned empty output.');
  }

  let sheetTitle = 'Sheet1';
  let jsonText = trimmed;
  const titleMatch = trimmed.match(/^---\s*(.+?)\s*---\s*\r?\n([\s\S]+)$/);
  if (titleMatch) {
    sheetTitle = titleMatch[1].trim();
    jsonText = titleMatch[2].trim();
  }

  const matrix = JSON.parse(jsonText);
  if (!Array.isArray(matrix) || matrix.length === 0) {
    return { sheetTitle, headers: [], rows: [] };
  }

  const headers = matrix[0].map((cell) => String(cell ?? '').trim());
  const rows = matrix
    .slice(1)
    .map((cells, idx) => {
      const hasAnyValue = Array.isArray(cells) && cells.some((v) => String(v ?? '').trim() !== '');
      if (!hasAnyValue) return null;
      const obj = { rowNumber: idx + 2 };
      headers.forEach((header, colIdx) => {
        obj[header] = cells[colIdx] ?? '';
      });
      return obj;
    })
    .filter(Boolean);

  return { sheetTitle, headers, rows };
}

/**
 * Convert a 0-based column index to A1 column letters (0 -> A, 25 -> Z, 26 -> AA).
 */
export function columnIndexToLetter(index) {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * Map relevant header names (case-insensitive) to 0-based column indices.
 * @param {string[]} headers
 */
export function buildColumnMap(headers = []) {
  const findIdx = (...names) =>
    headers.findIndex((h) => names.includes(String(h ?? '').trim().toLowerCase()));

  return {
    statusColIdx: findIdx('connection status', 'status'),
    reqStatusColIdx: findIdx('connection request status', 'request status'),
    notesColIdx: findIdx('notes', 'note', 'error reason', 'notes / error reason'),
    updatedColIdx: findIdx('last updated', 'updated at'),
  };
}

function isRateLimitError(err) {
  const text = `${err?.message || ''} ${err?.stderr || ''}`.toLowerCase();
  return text.includes('429') || text.includes('ratelimitexceeded') || text.includes('rate_limit');
}

async function runGsheetsCli(args, { maxRetries = 3 } = {}) {
  let attempt = 0;
  while (true) {
    try {
      const { stdout } = await execFileAsync('gsheets', args, {
        timeout: 20_000,
        windowsHide: true,
      });
      return stdout;
    } catch (err) {
      attempt += 1;
      if (attempt <= maxRetries && isRateLimitError(err)) {
        await sleep(1500 * attempt);
        continue;
      }
      throw err;
    }
  }
}

export function extractSheetGid(input) {
  if (typeof input !== 'string') return null;
  const match = input.match(/[?&#]gid=([0-9]+)/);
  return match ? match[1] : null;
}

/**
 * Load a Google Sheet via the `gsheets` CLI, falling back to public CSV export if link-shared.
 * @param {string} urlOrId
 */
export async function loadGoogleSheet(urlOrId) {
  const spreadsheetId = extractSpreadsheetId(urlOrId);
  const gid = extractSheetGid(urlOrId);

  try {
    const rawRead = await runGsheetsCli(['readonly', 'read-all', spreadsheetId, '--json']);
    const parsed = parseGsheetsReadAllOutput(rawRead);
    return {
      source: 'gsheets-cli',
      spreadsheetId,
      ...parsed,
    };
  } catch (cliErr) {
    // Fallback for publicly link-shared sheets when gsheets CLI isn't on PATH
    const csvUrl = gid
      ? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`
      : `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv`;
    try {
      const res = await fetch(csvUrl, { redirect: 'follow' });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || contentType.includes('text/html')) {
        throw new Error('Sheet is not publicly readable as CSV');
      }
      const csvText = await res.text();
      const rows = parseCsv(csvText);
      const headers = rows.length > 0 ? Object.keys(rows[0]).filter((k) => k !== 'rowNumber') : [];
      return {
        source: 'public-csv-export',
        spreadsheetId,
        sheetTitle: null,
        headers,
        rows,
      };
    } catch {
      const msg = cliErr.stderr || cliErr.message || String(cliErr);
      throw new Error(
        `Could not read Google Sheet via gsheets CLI (${msg.trim()}). Make sure gsheets is signed in or the sheet is link-shared.`,
      );
    }
  }
}

export function escapeCellValue(value) {
  return String(value ?? '')
    .replace(/,/g, '\\,')
    .replace(/\|/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

/**
 * Determine the exact cell writes required for a processed row result.
 * Skips deferred rows and avoids writing unchanged pre-existing rows.
 */
export function planRowCellUpdates({ sheetTitle, headers, item, allowDryRunWrite = false }) {
  if (!item || !Number.isInteger(item.rowNumber)) return [];
  if (item.deferred || String(item.note || '').startsWith('Deferred:')) return [];
  if (item.skippedBeforeVisit) return [];
  if (item.sheetSynced === true) return [];
  if (!allowDryRunWrite && item.requestStatus === 'Dry Run - Ready') return [];

  const { statusColIdx, reqStatusColIdx, notesColIdx, updatedColIdx } = buildColumnMap(headers);
  if (statusColIdx === -1 && reqStatusColIdx === -1) {
    throw new Error(
      'Could not find "Connection Status" or "Connection Request Status" column in sheet headers.',
    );
  }

  const writes = [];
  const escapedTab = sheetTitle ? `'${String(sheetTitle).replace(/'/g, "''")}'` : null;
  const pushCell = (colIdx, value) => {
    if (colIdx === -1 || value == null || value === '') return;
    const col = columnIndexToLetter(colIdx);
    const cellRef = `${col}${item.rowNumber}`;
    writes.push({
      rowNumber: item.rowNumber,
      range: escapedTab ? `${escapedTab}!${cellRef}` : cellRef,
      value: String(value),
    });
  };

  const effectiveStatus =
    reqStatusColIdx === -1 && item.requestStatus === 'Skipped' && item.newStatus === 'Not Connected'
      ? 'Skipped'
      : item.newStatus;

  if (effectiveStatus && effectiveStatus !== 'Error') {
    pushCell(statusColIdx, effectiveStatus);
  }
  if (item.requestStatus && item.requestStatus !== 'Dry Run - Ready') {
    pushCell(reqStatusColIdx, item.requestStatus);
  }
  pushCell(notesColIdx, item.note);
  pushCell(updatedColIdx, item.updatedAt);
  return writes;
}

/**
 * Write updated status cells for a single processed row back to Google Sheets.
 */
export async function syncSingleRowToGoogleSheet({
  spreadsheetId,
  sheetTitle,
  headers,
  item,
  cliRunner = runGsheetsCli,
}) {
  const writes = planRowCellUpdates({ sheetTitle, headers, item });
  for (const cell of writes) {
    await cliRunner(['mutate', 'write', spreadsheetId, cell.range, escapeCellValue(cell.value)]);
  }
  return { updatedCells: writes.length, updates: writes };
}

/**
 * Write updated Connection Status and Connection Request Status cells back to Google Sheets.
 * Only touches changed/processed rows and avoids overwriting message columns.
 */
export async function syncResultsToGoogleSheet({
  spreadsheetId,
  sheetTitle,
  headers,
  results,
  cliRunner = runGsheetsCli,
}) {
  const updates = [];
  for (const item of results) {
    const res = await syncSingleRowToGoogleSheet({
      spreadsheetId,
      sheetTitle,
      headers,
      item,
      cliRunner,
    });
    updates.push(...res.updates);
  }

  return { updatedCells: updates.length, updates };
}
