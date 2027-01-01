import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extractTableRows, parseCsvTable } from './sheets-io.js';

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
 * Split `gsheets readonly read-all --json` stdout into `{ sheetTitle, matrix }` tab sections.
 * Supports both single-tab output and multi-tab output cleanly.
 */
export function parseGsheetsSections(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) {
    throw new Error('Google Sheet returned empty output.');
  }

  const headerRegex = /^---\s*(.+?)\s*---\s*$/gm;
  const markers = [...trimmed.matchAll(headerRegex)];
  if (markers.length === 0) {
    return [{ sheetTitle: 'Sheet1', matrix: JSON.parse(trimmed) }];
  }

  const sections = [];
  for (let i = 0; i < markers.length; i += 1) {
    const sheetTitle = markers[i][1].trim();
    const bodyStart = markers[i].index + markers[i][0].length;
    const bodyEnd = i + 1 < markers.length ? markers[i + 1].index : trimmed.length;
    const jsonText = trimmed.slice(bodyStart, bodyEnd).trim();
    if (!jsonText) continue;
    sections.push({
      sheetTitle,
      matrix: JSON.parse(jsonText),
    });
  }

  if (sections.length === 0) {
    throw new Error('Google Sheet returned empty sheet section data.');
  }
  return sections;
}

/**
 * Parse `gsheets readonly read-all <ID> --json` stdout into sheet title, headers, and row objects.
 * Supports multi-tab workbooks cleanly by preferring `preferredTitle`, else `Prospects`, else first sheet.
 * @param {string} stdout
 * @param {{ preferredTitle?: string | null }} [options]
 */
export function parseGsheetsReadAllOutput(stdout, options = {}) {
  const sections = parseGsheetsSections(stdout);

  let selected = null;
  if (options.preferredTitle) {
    const wanted = String(options.preferredTitle).trim().toLowerCase();
    selected = sections.find((s) => s.sheetTitle.trim().toLowerCase() === wanted);
  }
  if (!selected && sections.length > 1) {
    selected = sections.find((s) => s.sheetTitle.trim().toLowerCase() === 'prospects');
  }
  if (!selected) {
    selected = sections[0];
  }

  const { sheetTitle, matrix } = selected;
  if (!Array.isArray(matrix) || matrix.length === 0) {
    return { sheetTitle, headerRowNumber: 1, headers: [], rows: [] };
  }

  const extracted = extractTableRows(matrix);
  return {
    sheetTitle,
    availableSheets: sections.map((s) => s.sheetTitle),
    headerRowNumber: extracted.headerRowNumber,
    headers: extracted.headers,
    rows: extracted.rows,
  };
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
    statusColIdx: findIdx(
      'connection status',
      'outreach status (editable)',
      'outreach status',
      'status',
    ),
    reqStatusColIdx: findIdx('connection request status', 'request status'),
    followUpColIdx: findIdx('follow-up status', 'dm status'),
    notesColIdx: findIdx('notes', 'note', 'error reason', 'notes / error reason'),
    updatedColIdx: findIdx('last updated', 'updated at'),
  };
}

function isRateLimitError(err) {
  const text = `${err?.message || ''} ${err?.stderr || ''}`.toLowerCase();
  return (
    text.includes('429') ||
    text.includes('ratelimitexceeded') ||
    text.includes('rate_limit') ||
    text.includes('quota exceeded') ||
    text.includes('too many requests') ||
    text.includes('503') ||
    text.includes('service unavailable')
  );
}

export function formatGsheetsError(err) {
  if (isRateLimitError(err)) {
    return 'Google Sheets API rate limit reached (429). Wait ~30-60 seconds and try again, or upload the local .xlsx / .csv file.';
  }
  const raw = String(err?.stderr || err?.message || err || '').trim();
  const stripped = raw.replace(/\r?\nUsage:\s*[\s\S]*$/i, '').trim();
  return stripped || 'Unknown Google Sheets CLI error';
}

async function runGsheetsCli(args, { maxRetries = 3 } = {}) {
  let attempt = 0;
  while (true) {
    try {
      const { stdout } = await execFileAsync('gsheets', args, {
        timeout: 60_000,
        maxBuffer: 50 * 1024 * 1024,
        windowsHide: true,
      });
      return stdout;
    } catch (err) {
      attempt += 1;
      if (attempt <= maxRetries && isRateLimitError(err)) {
        await sleep(2_000 * attempt);
        continue;
      }
      const enriched = new Error(formatGsheetsError(err));
      enriched.stderr = err?.stderr;
      enriched.cause = err;
      throw enriched;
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
export async function loadGoogleSheet(urlOrId, { cliRunner = runGsheetsCli } = {}) {
  const spreadsheetId = extractSpreadsheetId(urlOrId);
  const gid = extractSheetGid(urlOrId);

  try {
    const rawRead = await cliRunner(['readonly', 'read-all', spreadsheetId, '--json']);
    const sections = parseGsheetsSections(rawRead);
    let preferredTitle = null;

    if (gid && sections.length > 1) {
      try {
        const sheetsRaw = await cliRunner(['readonly', 'list-sheets', spreadsheetId, '--json']);
        const sheetList = JSON.parse(sheetsRaw);
        const match = Array.isArray(sheetList)
          ? sheetList.find((s) => String(s.id) === String(gid))
          : null;
        if (match?.title) preferredTitle = match.title;
      } catch {
        // Fall back cleanly if list-sheets lookup fails
      }
    }

    const parsed = parseGsheetsReadAllOutput(rawRead, { preferredTitle });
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
      const parsedTable = parseCsvTable(csvText);
      return {
        source: 'public-csv-export',
        spreadsheetId,
        sheetTitle: null,
        headerRowNumber: parsedTable.headerRowNumber,
        headers: parsedTable.headers,
        rows: parsedTable.rows,
      };
    } catch {
      const cleanMsg = formatGsheetsError(cliErr);
      throw new Error(
        `Could not read Google Sheet (${cleanMsg}). Make sure gsheets is signed in or the sheet is link-shared.`,
      );
    }
  }
}

export function escapeCellValue(value) {
  const cleaned = String(value ?? '')
    .replace(/,/g, '\\,')
    .replace(/\|/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return /^[=+\-@]/.test(cleaned) ? `'${cleaned}` : cleaned;
}

/**
 * Resolve the target status value to write into `Connection Status` / `Outreach status (editable)`.
 * Handles Pending, Accepted, Skipped - Prior Export, Failed, and Skipped cleanly.
 */
export function resolveTargetStatusForSheet(item, { hasReqStatusCol }) {
  if (!item) return null;
  if (item.newStatus === 'Failed' || (!hasReqStatusCol && item.requestStatus === 'Failed')) {
    return 'Failed';
  }
  if (item.newStatus === 'Skipped - Prior Export' || item.requestStatus === 'Skipped - Prior Export') {
    return 'Skipped - Prior Export';
  }
  if (!hasReqStatusCol && item.requestStatus === 'Error') {
    return 'Failed';
  }
  if (!hasReqStatusCol && item.requestStatus === 'Skipped' && item.newStatus === 'Not Connected') {
    return 'Skipped';
  }
  return item.newStatus;
}

/**
 * Determine the exact cell writes required for a processed row result.
 * Skips deferred rows and avoids writing unchanged pre-existing rows unless explicitly requested.
 */
export function planRowCellUpdates({
  sheetTitle,
  headers,
  item,
  allowDryRunWrite = false,
  allowPriorExportWrite = false,
}) {
  if (!item || !Number.isInteger(item.rowNumber)) return [];
  if (item.deferred || String(item.note || '').startsWith('Deferred:')) return [];
  if (item.skippedBeforeVisit && !(allowPriorExportWrite && item.priorExportMatch)) return [];
  if (item.sheetSynced === true) return [];
  if (!allowDryRunWrite && String(item.requestStatus || '').startsWith('Dry Run -')) return [];

  const { statusColIdx, reqStatusColIdx, followUpColIdx, notesColIdx, updatedColIdx } =
    buildColumnMap(headers);
  if (statusColIdx === -1 && reqStatusColIdx === -1 && followUpColIdx === -1) {
    throw new Error(
      'Could not find "Connection Status", "Outreach status (editable)", or "Connection Request Status" column in sheet headers.',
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

  const effectiveStatus = resolveTargetStatusForSheet(item, {
    hasReqStatusCol: reqStatusColIdx !== -1,
  });

  if (
    effectiveStatus &&
    effectiveStatus !== 'Error' &&
    effectiveStatus !== 'Needs Review' &&
    effectiveStatus !== 'Manual Review Required'
  ) {
    pushCell(statusColIdx, effectiveStatus);
  }
  if (item.requestStatus && !String(item.requestStatus).startsWith('Dry Run -')) {
    pushCell(reqStatusColIdx, item.requestStatus);
  }
  if (item.followUpStatus && !String(item.followUpStatus).startsWith('Dry Run -')) {
    pushCell(followUpColIdx, item.followUpStatus);
  }
  pushCell(notesColIdx, item.note);
  pushCell(updatedColIdx, item.updatedAt);
  return writes;
}

/**
 * Write updated status cells for a single processed row back to Google Sheets.
 * Respects `writeBack === false` so local/testing workflows never mutate sheets unintentionally.
 */
export async function syncSingleRowToGoogleSheet({
  spreadsheetId,
  sheetTitle,
  headers,
  item,
  writeBack = true,
  allowPriorExportWrite = false,
  cliRunner = runGsheetsCli,
}) {
  if (writeBack === false || !spreadsheetId) {
    return { updatedCells: 0, updates: [], skippedWriteBack: true };
  }
  const writes = planRowCellUpdates({ sheetTitle, headers, item, allowPriorExportWrite });
  for (const cell of writes) {
    await cliRunner(['mutate', 'write', spreadsheetId, cell.range, escapeCellValue(cell.value)]);
  }
  return { updatedCells: writes.length, updates: writes };
}

/**
 * Write updated status cells back to Google Sheets.
 * Only touches changed/processed rows and avoids overwriting message columns.
 */
export async function syncResultsToGoogleSheet({
  spreadsheetId,
  sheetTitle,
  headers,
  results,
  writeBack = true,
  allowPriorExportWrite = false,
  cliRunner = runGsheetsCli,
}) {
  if (writeBack === false || !spreadsheetId) {
    return { updatedCells: 0, updates: [], skippedWriteBack: true };
  }
  const updates = [];
  for (const item of results) {
    const res = await syncSingleRowToGoogleSheet({
      spreadsheetId,
      sheetTitle,
      headers,
      item,
      writeBack,
      allowPriorExportWrite,
      cliRunner,
    });
    if (res.updates.length > 0) {
      item.sheetSynced = true;
      item.syncedCells = res.updatedCells;
      delete item.sheetSyncError;
    }
    updates.push(...res.updates);
  }

  return { updatedCells: updates.length, updates };
}
