import fs from 'node:fs/promises';
import path from 'node:path';

const RECOGNIZED_HEADER_NAMES = new Set([
  'id',
  'person',
  'name',
  'company',
  'priority',
  'current title (apollo)',
  'previous list / outreach status',
  'linkedin url',
  'linkedin profile url',
  'profileurl',
  'url',
  'suggested linkedin opener',
  'personalized message',
  'message',
  'outreach status (editable)',
  'outreach status',
  'connection status',
  'connection request status',
  'request status',
  'follow-up status',
  'dm status',
  'status',
]);

/**
 * Parse a single CSV line respecting quoted fields and escaped double quotes (`""`).
 * @param {string} line
 * @returns {string[]}
 */
export function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }

  fields.push(current);
  return fields;
}

/**
 * Detect the real header row in a 2D sheet matrix or numbered row list (handling title banners
 * and blank leading columns) and return aligned `{ headerRowNumber, headers, rows }`.
 * Preserves 0-based column slots in `headers` so A1 write-back letters stay accurate.
 *
 * @param {Array<Array<unknown> | { rowNumber: number, cells: Array<unknown> }>} rowsOrMatrix
 */
export function extractTableRows(rowsOrMatrix) {
  if (!Array.isArray(rowsOrMatrix) || rowsOrMatrix.length === 0) {
    return { headerRowNumber: 1, headers: [], rows: [] };
  }

  const normalizedEntries = rowsOrMatrix.map((entry, idx) =>
    Array.isArray(entry)
      ? { rowNumber: idx + 1, cells: entry }
      : { rowNumber: entry.rowNumber, cells: Array.isArray(entry.cells) ? entry.cells : [] },
  );

  const scanLimit = Math.min(normalizedEntries.length, 30);
  let headerEntryIdx = -1;

  for (let i = 0; i < scanLimit; i += 1) {
    const cells = normalizedEntries[i].cells;
    let matchCount = 0;
    let hasUrlHeader = false;
    for (const rawCell of cells) {
      const lower = String(rawCell ?? '').trim().toLowerCase();
      if (!lower) continue;
      if (RECOGNIZED_HEADER_NAMES.has(lower)) {
        matchCount += 1;
      }
      if (lower === 'linkedin url' || lower === 'linkedin profile url' || lower === 'profileurl') {
        hasUrlHeader = true;
      }
    }
    if (matchCount >= 2 || hasUrlHeader) {
      headerEntryIdx = i;
      break;
    }
  }

  if (headerEntryIdx === -1) {
    headerEntryIdx = normalizedEntries.findIndex((entry) =>
      entry.cells.some((v) => String(v ?? '').trim() !== ''),
    );
  }

  if (headerEntryIdx === -1) {
    return { headerRowNumber: 1, headers: [], rows: [] };
  }

  const headerEntry = normalizedEntries[headerEntryIdx];
  const headers = headerEntry.cells.map((cell) => String(cell ?? '').trim());

  const rows = normalizedEntries
    .slice(headerEntryIdx + 1)
    .map((entry) => {
      const hasAnyValue = entry.cells.some((v) => String(v ?? '').trim() !== '');
      if (!hasAnyValue) return null;

      const record = { rowNumber: entry.rowNumber };
      headers.forEach((header, colIdx) => {
        if (!header) return;
        record[header] = entry.cells[colIdx] ?? '';
      });
      return record;
    })
    .filter(Boolean);

  return {
    headerRowNumber: headerEntry.rowNumber,
    headers,
    rows,
  };
}

/**
 * Parse CSV text into `{ headerRowNumber, headers, rows }`.
 * @param {string} csvText
 */
export function parseCsvTable(csvText) {
  const cleanText = String(csvText ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let currentLine = '';
  let inQuotes = false;
  let lineNumber = 0;

  for (let i = 0; i < cleanText.length; i += 1) {
    const ch = cleanText[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      currentLine += ch;
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && cleanText[i + 1] === '\n') i += 1;
      lineNumber += 1;
      if (currentLine.trim()) {
        rows.push({ rowNumber: lineNumber, cells: parseCsvLine(currentLine) });
      }
      currentLine = '';
    } else {
      currentLine += ch;
    }
  }

  if (currentLine.trim()) {
    lineNumber += 1;
    rows.push({ rowNumber: lineNumber, cells: parseCsvLine(currentLine) });
  }
  if (rows.length < 2) {
    return { headerRowNumber: 1, headers: [], rows: [] };
  }

  return extractTableRows(rows);
}

/**
 * Parse CSV text (including quoted multi-line messages) into row objects.
 * @param {string} csvText
 * @returns {Array<Record<string, string | number>>}
 */
export function parseCsv(csvText) {
  return parseCsvTable(csvText).rows;
}

/**
 * Load rows and sheet metadata from a JSON, CSV, or local `.xlsx` file.
 * Reads strictly read-only without modifying the source file.
 * @param {string} filePath
 * @param {{ sheetName?: string }} [options]
 */
export async function loadInputSource(filePath, options = {}) {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();

  if (ext === '.xlsx') {
    const { loadXlsxFile } = await import('./xlsx-reader.js');
    const parsed = await loadXlsxFile(resolved, options);
    return {
      source: 'local-xlsx',
      filePath: resolved,
      spreadsheetId: null,
      sheetTitle: parsed.sheetTitle,
      availableSheets: parsed.availableSheets,
      headerRowNumber: parsed.headerRowNumber,
      headers: parsed.headers,
      rows: parsed.rows,
    };
  }

  const raw = (await fs.readFile(resolved, 'utf8')).replace(/^\uFEFF/, '');
  if (ext === '.csv') {
    const parsed = parseCsvTable(raw);
    return {
      source: 'local-csv',
      filePath: resolved,
      spreadsheetId: null,
      sheetTitle: path.basename(resolved),
      availableSheets: [],
      headerRowNumber: parsed.headerRowNumber,
      headers: parsed.headers,
      rows: parsed.rows,
    };
  }

  const parsed = JSON.parse(raw);
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.rows)
      ? parsed.rows
      : null;

  if (!rows) {
    throw new Error(`Expected an array or { rows: [...] } in ${resolved}`);
  }

  const headers = rows.length > 0 ? Object.keys(rows[0]).filter((k) => k !== 'rowNumber') : [];
  return {
    source: 'local-json',
    filePath: resolved,
    spreadsheetId: null,
    sheetTitle: path.basename(resolved),
    availableSheets: [],
    headerRowNumber: 1,
    headers,
    rows,
  };
}

/**
 * Load rows from a JSON array (or `{ rows: [...] }`), CSV, or local `.xlsx` file.
 * @param {string} filePath
 * @param {{ sheetName?: string }} [options]
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function loadInputRows(filePath, options = {}) {
  const loaded = await loadInputSource(filePath, options);
  return loaded.rows;
}

/**
 * Persist structured run results for audit and optional future Sheets write-back.
 * Writes only inside `runsDir`, never modifying input spreadsheets.
 * @param {string} runsDir
 * @param {string} runId
 * @param {Array<Record<string, unknown>>} results
 * @param {Record<string, unknown>} summary
 */
export async function writeRunArtifacts(runsDir, runId, results, summary) {
  await fs.mkdir(runsDir, { recursive: true });
  const jsonlPath = path.join(runsDir, `run-${runId}.jsonl`);
  const latestPath = path.join(runsDir, 'latest-results.json');

  const lines = results.map((item) => JSON.stringify(item)).join('\n');
  await fs.writeFile(jsonlPath, lines ? `${lines}\n` : '', 'utf8');
  await fs.writeFile(
    latestPath,
    JSON.stringify({ runId, ...summary, results }, null, 2),
    'utf8',
  );

  return { jsonlPath, latestPath };
}

/**
 * Load the local outreach ledger (`runs/outreach-history.json`) mapping canonical profile URLs
 * to prior live Pending/Accepted states so read-only inputs never cause duplicate invitations.
 * @param {string} historyPath
 * @returns {Promise<Record<string, { status: string, requestStatus?: string, name?: string, updatedAt?: string }>>}
 */
export async function loadOutreachHistory(historyPath) {
  try {
    const raw = await fs.readFile(historyPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Persist newly verified live outreach outcomes (`Pending` / `Accepted`) into local history.
 * Never records dry-run results so safe preview runs stay repeatable.
 * @param {string} historyPath
 * @param {Array<{ canonicalUrl?: string, profileUrl?: string, newStatus?: string, requestStatus?: string, name?: string, updatedAt?: string }>} entries
 */
const TRACKED_HISTORY_STATUSES = new Set([
  'Pending',
  'Pending - No Note',
  'Accepted',
  'Accepted - Follow-up Needed',
  'Message Sent',
]);

export async function recordOutreachHistory(historyPath, entries = []) {
  if (!entries.length) return {};
  await fs.mkdir(path.dirname(historyPath), { recursive: true });
  const history = await loadOutreachHistory(historyPath);
  let changed = false;

  for (const entry of entries) {
    const status = entry?.newStatus;
    const key = String(entry.canonicalUrl || entry.profileUrl || '').trim().toLowerCase();
    if (!key) continue;

    const existing = history[key] || {};
    if (status === 'Skipped' && existing.sentWithoutNote && !existing.messageSent) {
      history[key] = {
        ...existing,
        status: 'Skipped',
        sentWithoutNote: false,
        followUpStatus: entry.followUpStatus || 'Skipped',
        updatedAt: entry.updatedAt || new Date().toISOString(),
      };
      changed = true;
      continue;
    }
    if (!TRACKED_HISTORY_STATUSES.has(status)) continue;
    const messageSent =
      status === 'Message Sent' || Boolean(entry.messageSent) || Boolean(existing.messageSent);
    const sentWithoutNote =
      status === 'Pending - No Note' ||
      status === 'Accepted - Follow-up Needed' ||
      Boolean(entry.sentWithoutNote) ||
      Boolean(existing.sentWithoutNote);

    history[key] = {
      status: messageSent ? 'Message Sent' : status,
      requestStatus: entry.requestStatus || existing.requestStatus || status,
      followUpStatus: entry.followUpStatus || existing.followUpStatus || '',
      sentWithoutNote,
      messageSent,
      messageSentAt: entry.messageSentAt || existing.messageSentAt || null,
      name: entry.name || existing.name || '',
      updatedAt: entry.updatedAt || new Date().toISOString(),
    };
    changed = true;
  }

  if (changed) {
    await fs.writeFile(historyPath, JSON.stringify(history, null, 2), 'utf8');
  }
  return history;
}

function escapeCsvCell(value) {
  let str = String(value ?? '').replace(/\r?\n/g, ' ');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize processed run results to a formula-safe RFC-4180 CSV string for one-click download.
 * @param {Array<Record<string, unknown>>} results
 */
export function serializeResultsToCsv(results = []) {
  const headers = [
    'Row',
    'Name',
    'Company',
    'Title',
    'Profile URL',
    'Connection Status',
    'Request Status',
    'Follow-Up Status',
    'Note',
    'Updated At',
  ];
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const r of results) {
    const row = [
      r?.rowNumber ?? '',
      r?.name ?? '',
      r?.company ?? '',
      r?.title ?? '',
      r?.profileUrl ?? '',
      r?.newStatus ?? '',
      r?.requestStatus ?? '',
      r?.followUpStatus ?? '',
      r?.note ?? '',
      r?.updatedAt ?? '',
    ];
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

