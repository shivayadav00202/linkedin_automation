import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extractTableRows, parseCsvTable } from './sheets-io.js';

const execFileAsync = promisify(execFile);
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const serviceAccountTokenCache = new Map();

export function clearServiceAccountTokenCache() {
  serviceAccountTokenCache.clear();
}

export function sanitizeSheetCellValue(value) {
  const cleaned = String(value ?? '')
    .replace(/\|/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return /^[=+\-@]/.test(cleaned) ? `'${cleaned}` : cleaned;
}

function parseServiceAccountJsonString(raw, sourceLabel = 'Google Service Account JSON') {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;

  let jsonText = trimmed;
  if (!trimmed.startsWith('{')) {
    try {
      jsonText = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    } catch {
      // Keep original text for JSON parse error reporting
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Invalid ${sourceLabel}: ${err.message}`);
  }

  const clientEmail = String(parsed?.client_email || '').trim();
  const privateKey = String(parsed?.private_key || '').replace(/\\n/g, '\n').trim();
  if (!clientEmail || !privateKey) {
    throw new Error(
      `Invalid ${sourceLabel}: missing required "client_email" or "private_key" fields.`,
    );
  }
  return {
    client_email: clientEmail,
    private_key: privateKey,
    token_uri: String(parsed?.token_uri || 'https://oauth2.googleapis.com/token').trim(),
  };
}

/**
 * Resolve Google Service Account credentials from explicit options, env vars
 * (`GOOGLE_SERVICE_ACCOUNT_JSON` / `GOOGLE_SERVICE_ACCOUNT_FILE` / `GOOGLE_APPLICATION_CREDENTIALS`),
 * or a local `service-account.json` file in the working directory.
 */
export function resolveServiceAccountCredentials(options = {}) {
  const { serviceAccount, env = process.env, cwd = process.cwd(), autoDiscover = true } = options;

  if (serviceAccount === null) return null;
  if (serviceAccount !== undefined) {
    if (typeof serviceAccount === 'string') {
      return parseServiceAccountJsonString(serviceAccount, 'serviceAccount option');
    }
    return parseServiceAccountJsonString(JSON.stringify(serviceAccount), 'serviceAccount option');
  }

  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    return parseServiceAccountJsonString(
      env.GOOGLE_SERVICE_ACCOUNT_JSON,
      'GOOGLE_SERVICE_ACCOUNT_JSON',
    );
  }

  const explicitFile =
    env.GOOGLE_SERVICE_ACCOUNT_FILE || env.GOOGLE_APPLICATION_CREDENTIALS || '';
  if (explicitFile) {
    const resolved = path.isAbsolute(explicitFile) ? explicitFile : path.resolve(cwd, explicitFile);
    if (!fsSync.existsSync(resolved)) {
      throw new Error(`Google Service Account file not found: ${resolved}`);
    }
    return parseServiceAccountJsonString(
      fsSync.readFileSync(resolved, 'utf8'),
      explicitFile,
    );
  }

  if (autoDiscover) {
    const defaultPath = path.resolve(cwd, 'service-account.json');
    if (fsSync.existsSync(defaultPath)) {
      return parseServiceAccountJsonString(
        fsSync.readFileSync(defaultPath, 'utf8'),
        'service-account.json',
      );
    }
  }

  return null;
}

/**
 * Safe status summary (exposes only `clientEmail`, never private key material).
 */
export function getServiceAccountStatus(options = {}) {
  try {
    const creds = resolveServiceAccountCredentials(options);
    if (!creds) {
      return {
        configured: false,
        mode: 'gsheets-cli',
        clientEmail: null,
        error: null,
      };
    }
    return {
      configured: true,
      mode: 'service-account',
      clientEmail: creds.client_email,
      error: null,
    };
  } catch (err) {
    return {
      configured: false,
      mode: 'gsheets-cli',
      clientEmail: null,
      error: err.message,
    };
  }
}

export function createServiceAccountJwt(
  creds,
  { scope = SHEETS_SCOPE, nowSec = Math.floor(Date.now() / 1000) } = {},
) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: creds.client_email,
      scope,
      aud: creds.token_uri || 'https://oauth2.googleapis.com/token',
      exp: nowSec + 3600,
      iat: nowSec,
    }),
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(creds.private_key, 'base64url');
  return `${signingInput}.${signature}`;
}

export async function getServiceAccountAccessToken(
  creds,
  { fetchImpl = fetch, maxRetries = 2, retryBaseMs = 2_000, bypassCache = false } = {},
) {
  const keyHash = crypto
    .createHash('sha256')
    .update(creds.private_key)
    .digest('hex')
    .slice(0, 12);
  const cacheKey = `${creds.client_email}::${creds.token_uri || ''}::${keyHash}`;
  const cached = serviceAccountTokenCache.get(cacheKey);
  if (!bypassCache && cached && Date.now() < cached.expiresAtMs - 60_000) {
    return cached.accessToken;
  }

  const tokenUrl = creds.token_uri || 'https://oauth2.googleapis.com/token';
  let attempt = 0;
  while (true) {
    const assertion = createServiceAccountJwt(creds);
    const res = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const text = await res.text();
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }

    if (res.ok && payload?.access_token) {
      const expiresIn = Number(payload.expires_in) || 3600;
      if (!bypassCache) {
        serviceAccountTokenCache.set(cacheKey, {
          accessToken: payload.access_token,
          expiresAtMs: Date.now() + expiresIn * 1000,
        });
      }
      return payload.access_token;
    }

    attempt += 1;
    if (attempt <= maxRetries && (res.status === 429 || res.status >= 500)) {
      await sleep(retryBaseMs * attempt);
      continue;
    }

    const detail = payload?.error_description || payload?.error || text || `HTTP ${res.status}`;
    throw new Error(`Google Service Account authentication failed: ${detail}`);
  }
}

async function fetchGoogleSheetsApi(
  url,
  init = {},
  { creds, fetchImpl = fetch, maxRetries = 3, retryBaseMs = 2_000, spreadsheetId = '' } = {},
) {
  let attempt = 0;
  while (true) {
    const token = await getServiceAccountAccessToken(creds, {
      fetchImpl,
      maxRetries: 2,
      retryBaseMs,
    });
    const res = await fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }

    if (res.ok) {
      return payload;
    }

    const apiMsg = payload?.error?.message || text || `HTTP ${res.status}`;
    attempt += 1;
    if (attempt <= maxRetries && (res.status === 429 || res.status === 503)) {
      await sleep(retryBaseMs * attempt);
      continue;
    }

    if (res.status === 401 && attempt <= 1) {
      await getServiceAccountAccessToken(creds, { fetchImpl, bypassCache: true });
      continue;
    }

    if (res.status === 403) {
      throw new Error(
        `Google Sheet permission denied for ${creds.client_email}. Open your Google Sheet, click Share, and add ${creds.client_email} as Editor (${apiMsg}).`,
      );
    }
    if (res.status === 404) {
      throw new Error(
        `Google Sheet not found (${spreadsheetId}). Check the link and make sure it is shared with ${creds.client_email}.`,
      );
    }
    if (res.status === 429 || res.status === 503) {
      throw new Error(
        'Google Sheets API rate limit reached (429). Wait ~30-60 seconds and try again, or download the CSV results.',
      );
    }
    throw new Error(`Google Sheets API error (${res.status}): ${apiMsg}`);
  }
}

async function readGoogleSheetViaServiceAccount(spreadsheetId, gid, creds, options = {}) {
  const metaUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId,
  )}?fields=properties.title,sheets.properties(sheetId,title)`;
  const meta = await fetchGoogleSheetsApi(metaUrl, { method: 'GET' }, { ...options, creds, spreadsheetId });
  const sheetProps = (meta?.sheets || []).map((s) => s.properties).filter(Boolean);
  const availableSheets = sheetProps.map((s) => s.title);

  let selected = null;
  if (gid) {
    selected = sheetProps.find((s) => String(s.sheetId) === String(gid));
  }
  if (!selected && sheetProps.length > 1) {
    selected = sheetProps.find((s) => String(s.title || '').trim().toLowerCase() === 'prospects');
  }
  if (!selected) {
    selected = sheetProps[0] || { title: 'Sheet1' };
  }

  const sheetTitle = String(selected.title || 'Sheet1');
  const escapedTab = `'${sheetTitle.replace(/'/g, "''")}'`;
  const valuesUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId,
  )}/values/${encodeURIComponent(escapedTab)}?majorDimension=ROWS`;
  const valuesPayload = await fetchGoogleSheetsApi(
    valuesUrl,
    { method: 'GET' },
    { ...options, creds, spreadsheetId },
  );

  const matrix = Array.isArray(valuesPayload?.values) ? valuesPayload.values : [];
  if (matrix.length === 0) {
    return {
      source: 'service-account',
      spreadsheetId,
      sheetTitle,
      availableSheets,
      headerRowNumber: 1,
      headers: [],
      rows: [],
    };
  }

  const extracted = extractTableRows(matrix);
  return {
    source: 'service-account',
    spreadsheetId,
    sheetTitle,
    availableSheets,
    headerRowNumber: extracted.headerRowNumber,
    headers: extracted.headers,
    rows: extracted.rows,
  };
}

async function writeCellsViaServiceAccount(spreadsheetId, writes, creds, options = {}) {
  if (!Array.isArray(writes) || writes.length === 0) {
    return { updatedCells: 0, updates: [] };
  }
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId,
  )}/values:batchUpdate`;
  const data = writes.map((cell) => ({
    range: cell.range,
    values: [[sanitizeSheetCellValue(cell.value)]],
  }));
  await fetchGoogleSheetsApi(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data,
      }),
    },
    { ...options, creds, spreadsheetId },
  );
  return { updatedCells: writes.length, updates: writes };
}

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
  if (/no credentials found|not logged in|gsheets auth login/i.test(stripped)) {
    return "Google Sheets write login is missing on this server, so the sheet was not updated (LinkedIn actions were still saved locally). Add a Google Service Account key as service-account.json (see .env.example) and share the sheet with its email for permanent automatic sync, or click Download CSV below.";
  }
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
export async function loadGoogleSheet(
  urlOrId,
  { cliRunner, serviceAccount, fetchImpl = fetch, retryBaseMs } = {},
) {
  const spreadsheetId = extractSpreadsheetId(urlOrId);
  const gid = extractSheetGid(urlOrId);

  const creds =
    serviceAccount !== undefined
      ? resolveServiceAccountCredentials({ serviceAccount })
      : !cliRunner
        ? resolveServiceAccountCredentials()
        : null;
  if (creds) {
    return readGoogleSheetViaServiceAccount(spreadsheetId, gid, creds, {
      fetchImpl,
      ...(retryBaseMs !== undefined ? { retryBaseMs } : {}),
    });
  }

  const effectiveCliRunner = cliRunner || runGsheetsCli;
  try {
    const rawRead = await effectiveCliRunner(['readonly', 'read-all', spreadsheetId, '--json']);
    const sections = parseGsheetsSections(rawRead);
    let preferredTitle = null;

    if (gid && sections.length > 1) {
      try {
        const sheetsRaw = await effectiveCliRunner(['readonly', 'list-sheets', spreadsheetId, '--json']);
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
      const res = await fetchImpl(csvUrl, { redirect: 'follow' });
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
        `Could not read Google Sheet (${cleanMsg}). Make sure a Service Account or gsheets sign-in is configured, or the sheet is link-shared.`,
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
  cliRunner,
  serviceAccount,
  fetchImpl = fetch,
  retryBaseMs,
}) {
  if (writeBack === false || !spreadsheetId) {
    return { updatedCells: 0, updates: [], skippedWriteBack: true };
  }
  const writes = planRowCellUpdates({ sheetTitle, headers, item, allowPriorExportWrite });
  if (writes.length === 0) {
    return { updatedCells: 0, updates: [] };
  }

  const creds =
    serviceAccount !== undefined
      ? resolveServiceAccountCredentials({ serviceAccount })
      : !cliRunner
        ? resolveServiceAccountCredentials()
        : null;
  if (creds) {
    return writeCellsViaServiceAccount(spreadsheetId, writes, creds, {
      fetchImpl,
      ...(retryBaseMs !== undefined ? { retryBaseMs } : {}),
    });
  }

  const effectiveCliRunner = cliRunner || runGsheetsCli;
  for (const cell of writes) {
    await effectiveCliRunner(['mutate', 'write', spreadsheetId, cell.range, escapeCellValue(cell.value)]);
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
  cliRunner,
  serviceAccount,
  fetchImpl = fetch,
  retryBaseMs,
}) {
  if (writeBack === false || !spreadsheetId) {
    return { updatedCells: 0, updates: [], skippedWriteBack: true };
  }

  const creds =
    serviceAccount !== undefined
      ? resolveServiceAccountCredentials({ serviceAccount })
      : !cliRunner
        ? resolveServiceAccountCredentials()
        : null;
  if (creds) {
    const batchWrites = [];
    const syncedItems = [];
    for (const item of results) {
      const rowWrites = planRowCellUpdates({ sheetTitle, headers, item, allowPriorExportWrite });
      if (rowWrites.length > 0) {
        batchWrites.push(...rowWrites);
        syncedItems.push({ item, count: rowWrites.length });
      }
    }
    const outcome = await writeCellsViaServiceAccount(spreadsheetId, batchWrites, creds, {
      fetchImpl,
      ...(retryBaseMs !== undefined ? { retryBaseMs } : {}),
    });
    for (const { item, count } of syncedItems) {
      item.sheetSynced = true;
      item.syncedCells = count;
      delete item.sheetSyncError;
    }
    return outcome;
  }

  const effectiveCliRunner = cliRunner || runGsheetsCli;
  const updates = [];
  for (const item of results) {
    const res = await syncSingleRowToGoogleSheet({
      spreadsheetId,
      sheetTitle,
      headers,
      item,
      writeBack,
      allowPriorExportWrite,
      cliRunner: effectiveCliRunner,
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
