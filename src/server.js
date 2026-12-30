import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from './config.js';
import { summarizeValidationReport, validateAndDedupeRows } from './validation.js';
import { parseCsvTable } from './sheets-io.js';
import { parseXlsxBuffer } from './xlsx-reader.js';
import {
  loadGoogleSheet,
  resolveTargetStatusForSheet,
  syncResultsToGoogleSheet,
  syncSingleRowToGoogleSheet,
} from './gsheets-bridge.js';
import {
  resolveBrowserLaunchConfig,
  runInteractiveAuth,
  runOutreachBatch,
} from './linkedin-bot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../dist');
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PORT = Number(process.env.PORT || 3456);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

async function tryServeStatic(pathname, res) {
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  for (const baseDir of [DIST_DIR, PUBLIC_DIR]) {
    const resolved = path.resolve(baseDir, relPath);
    if (!resolved.startsWith(baseDir + path.sep) && resolved !== path.join(baseDir, 'index.html')) {
      continue;
    }
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) continue;
      const ext = path.extname(resolved).toLowerCase();
      const content = await fs.readFile(resolved);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(content);
      return true;
    } catch {
      // Try next static dir
    }
  }
  return false;
}

const MAX_JSON_BODY_BYTES = 25 * 1024 * 1024;

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      const err = new Error('Request payload too large (max 25 MB).');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON request body.');
    err.statusCode = 400;
    throw err;
  }
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function hasSavedBraveSession() {
  const { profileDir } = resolveBrowserLaunchConfig();
  try {
    const metaRaw = await fs.readFile(path.join(profileDir, 'session-meta.json'), 'utf8');
    const meta = JSON.parse(metaRaw);
    if (typeof meta.signedIn === 'boolean') return meta.signedIn;
  } catch {
    // Fall back to checking cookie file presence
  }
  for (const rel of ['Default/Network/Cookies', 'Default/Cookies']) {
    try {
      const stat = await fs.stat(path.join(profileDir, rel));
      if (stat.isFile() && stat.size > 0) return true;
    } catch {
      // Check next cookie path
    }
  }
  return false;
}

function buildValidatedPreview(rows, maxNoteLength = 200) {
  const validated = validateAndDedupeRows(rows, { maxNoteLength });
  return {
    ...summarizeValidationReport(validated),
    rows: validated,
  };
}

function applyResultToSheetRows(sheetState, result) {
  if (!sheetState?.rawRows || !result) return;
  const target = sheetState.rawRows.find((r) => r.rowNumber === result.rowNumber);
  if (!target) return;
  const hasReqStatusCol = 'Connection Request Status' in target || 'connectionRequestStatus' in target;
  const effectiveStatus = resolveTargetStatusForSheet(result, { hasReqStatusCol });

  if (
    effectiveStatus &&
    effectiveStatus !== 'Error' &&
    effectiveStatus !== 'Needs Review' &&
    !result.deferred &&
    !result.skippedBeforeVisit
  ) {
    if ('Outreach status (editable)' in target) {
      target['Outreach status (editable)'] = effectiveStatus;
    } else if ('Connection Status' in target || !('status' in target)) {
      target['Connection Status'] = effectiveStatus;
    } else {
      target.status = effectiveStatus;
    }
  }
  if (
    result.requestStatus &&
    result.requestStatus !== 'Dry Run - Ready' &&
    result.requestStatus !== 'Needs Review' &&
    !result.deferred &&
    !result.skippedBeforeVisit
  ) {
    if ('Connection Request Status' in target) {
      target['Connection Request Status'] = result.requestStatus;
    }
  }
}

export function createAppServer({ port = PORT } = {}) {
  const state = {
    sheet: null,
    running: false,
    authOpening: false,
    stopRequested: false,
    activeRowNumber: null,
    waitMessage: null,
    lastRun: null,
  };

  const sseClients = new Set();

  function broadcast(event, payload) {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  const pathname = reqUrl.pathname;

  try {
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      if (await tryServeStatic(pathname, res)) return;
      if (await tryServeStatic('/index.html', res)) return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const authReady = await hasSavedBraveSession();
      const { browserName } = resolveBrowserLaunchConfig();
      sendJson(res, 200, {
        authReady,
        browserName,
        authOpening: state.authOpening,
        running: state.running,
        activeRowNumber: state.activeRowNumber,
        waitMessage: state.waitMessage,
        sheet: state.sheet,
        lastRun: state.lastRun,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/screenshot') {
      const target = reqUrl.searchParams.get('path') || '';
      const resolved = path.resolve(target);
      const runsRoot = path.resolve(DEFAULT_CONFIG.runsDir);
      const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      if (!norm(resolved).startsWith(norm(runsRoot + path.sep))) {
        sendJson(res, 403, { error: 'Forbidden screenshot path' });
        return;
      }
      try {
        const bytes = await fs.readFile(resolved);
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(bytes);
      } catch {
        sendJson(res, 404, { error: 'Screenshot not found' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sheets/load') {
      if (state.running) {
        sendJson(res, 409, { error: 'Stop the active run before loading another sheet.' });
        return;
      }
      const body = await readJsonBody(req);
      const maxNoteLength = Number(body.maxNoteLength || 200);
      const loaded = await loadGoogleSheet(body.url);
      const preview = buildValidatedPreview(loaded.rows, maxNoteLength);
      state.sheet = {
        url: body.url,
        source: loaded.source,
        spreadsheetId: loaded.spreadsheetId,
        sheetTitle: loaded.sheetTitle,
        headers: loaded.headers,
        rawRows: loaded.rows,
        preview,
      };
      state.lastRun = null;
      sendJson(res, 200, state.sheet);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sheets/import-csv') {
      if (state.running) {
        sendJson(res, 409, { error: 'Stop the active run before loading another sheet.' });
        return;
      }
      const body = await readJsonBody(req);
      const maxNoteLength = Number(body.maxNoteLength || 200);
      const parsedTable = parseCsvTable(String(body.csvText || ''));
      const preview = buildValidatedPreview(parsedTable.rows, maxNoteLength);
      state.sheet = {
        url: '',
        source: 'local-csv',
        readOnly: true,
        spreadsheetId: null,
        sheetTitle: body.fileName ? String(body.fileName) : 'CSV Import',
        headers: parsedTable.headers,
        rawRows: parsedTable.rows,
        preview,
      };
      state.lastRun = null;
      sendJson(res, 200, state.sheet);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sheets/import-xlsx') {
      if (state.running) {
        sendJson(res, 409, { error: 'Stop the active run before loading another sheet.' });
        return;
      }
      const body = await readJsonBody(req);
      if (!body.base64 || typeof body.base64 !== 'string') {
        sendJson(res, 400, { error: 'Missing base64 .xlsx payload.' });
        return;
      }
      const maxNoteLength = Number(body.maxNoteLength || 200);
      const buffer = Buffer.from(body.base64, 'base64');
      const parsed = parseXlsxBuffer(buffer, { sheetName: body.sheetName || undefined });
      const preview = buildValidatedPreview(parsed.rows, maxNoteLength);
      state.sheet = {
        url: '',
        source: 'local-xlsx',
        fileName: body.fileName ? String(body.fileName) : 'Workbook.xlsx',
        readOnly: true,
        spreadsheetId: null,
        sheetTitle: parsed.sheetTitle,
        availableSheets: parsed.availableSheets,
        headers: parsed.headers,
        rawRows: parsed.rows,
        preview,
      };
      state.lastRun = null;
      sendJson(res, 200, state.sheet);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth') {
      if (state.running || state.authOpening) {
        sendJson(res, 409, { error: 'Browser session is already open.' });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const switchAccount =
        typeof body.switchAccount === 'boolean' ? body.switchAccount : await hasSavedBraveSession();

      state.authOpening = true;
      broadcast('auth_started', { switchAccount });
      runInteractiveAuth({ switchAccount })
        .then(async (result) => {
          state.authOpening = false;
          const authReady = typeof result?.signedIn === 'boolean' ? result.signedIn : await hasSavedBraveSession();
          broadcast('auth_done', { authReady });
        })
        .catch((err) => {
          state.authOpening = false;
          broadcast('auth_error', { error: err.message });
        });
      const { browserName } = resolveBrowserLaunchConfig();
      sendJson(res, 202, {
        ok: true,
        switchAccount,
        browserName,
        message: switchAccount
          ? `Previous LinkedIn session cleared. Sign into your new account in ${browserName}.`
          : `${browserName} opened for manual LinkedIn login.`,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/run') {
      if (state.authOpening) {
        sendJson(res, 409, {
          error: 'Finish signing into LinkedIn (or close the login window) before starting a run.',
        });
        return;
      }
      if (state.running) {
        sendJson(res, 409, { error: 'An automation run is already in progress.' });
        return;
      }
      if (!state.sheet || !Array.isArray(state.sheet.rawRows) || state.sheet.rawRows.length === 0) {
        sendJson(res, 400, { error: 'Load a Google Sheet first.' });
        return;
      }

      const body = await readJsonBody(req);
      const dryRun = body.dryRun !== false;
      const autoSync =
        Boolean(body.autoSync ?? !dryRun) && Boolean(state.sheet.spreadsheetId) && !state.sheet.readOnly;
      const maxPerRun = Math.max(1, Math.min(25, Number(body.maxPerRun || 5)));
      const maxNoteLength = Math.max(50, Math.min(300, Number(body.maxNoteLength || 200)));
      const minDelayMs = Math.max(2, Number(body.minDelaySec || (dryRun ? 8 : 45))) * 1000;
      const maxDelayMs = Math.max(minDelayMs, Number(body.maxDelaySec || (dryRun ? 15 : 120)) * 1000);

      state.running = true;
      state.stopRequested = false;
      state.activeRowNumber = null;
      state.waitMessage = null;
      state.lastRun = { dryRun, results: [], summary: null };

      // Re-validate preview with chosen maxNoteLength
      state.sheet.preview = buildValidatedPreview(state.sheet.rawRows, maxNoteLength);

      const sheetMeta = state.sheet;
      runOutreachBatch(state.sheet.rawRows, {
        dryRun,
        writeBack: autoSync,
        maxPerRun,
        maxNoteLength,
        minDelayMs,
        maxDelayMs,
        shouldStop: () => state.stopRequested,
        onRowProcessed: autoSync
          ? (item) =>
              syncSingleRowToGoogleSheet({
                spreadsheetId: sheetMeta.spreadsheetId,
                sheetTitle: sheetMeta.sheetTitle,
                headers: sheetMeta.headers,
                item,
              })
          : null,
        onProgress: (evt) => {
          if (evt.type === 'row_start') {
            state.activeRowNumber = evt.rowNumber;
            state.waitMessage = null;
          } else if (evt.type === 'row_done') {
            if (!state.lastRun) state.lastRun = { dryRun, results: [], summary: null };
            const idx = state.lastRun.results.findIndex((r) => r.rowNumber === evt.result.rowNumber);
            if (idx >= 0) state.lastRun.results[idx] = evt.result;
            else state.lastRun.results.push(evt.result);
            if (!dryRun || evt.result.newStatus === 'Accepted' || evt.result.newStatus === 'Pending') {
              applyResultToSheetRows(state.sheet, evt.result);
              state.sheet.preview = buildValidatedPreview(state.sheet.rawRows, maxNoteLength);
              evt.preview = state.sheet.preview;
            }
          } else if (evt.type === 'waiting') {
            state.activeRowNumber = null;
            state.waitMessage = `Waiting ${Math.round(evt.waitMs / 1000)}s before row ${evt.nextRowNumber}...`;
          } else if (evt.type === 'run_finished') {
            state.activeRowNumber = null;
            state.waitMessage = null;
            state.lastRun = {
              dryRun,
              summary: evt.summary,
              results: evt.results,
              artifacts: evt.artifacts,
            };
          }
          broadcast('progress', evt);
        },
      })
        .then(() => {
          state.running = false;
        })
        .catch(async (err) => {
          state.running = false;
          state.activeRowNumber = null;
          state.waitMessage = null;
          const authReady = await hasSavedBraveSession();
          broadcast('auth_done', { authReady });
          broadcast('run_error', { error: err.message });
        });

      sendJson(res, 202, { ok: true, dryRun, maxPerRun, maxNoteLength });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/stop') {
      state.stopRequested = true;
      sendJson(res, 200, { ok: true, message: 'Stop requested; halting after current action.' });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sheets/sync') {
      if (!state.sheet?.spreadsheetId) {
        sendJson(res, 400, { error: 'No Google Sheet ID loaded to sync.' });
        return;
      }
      if (!state.lastRun?.results?.length) {
        sendJson(res, 400, { error: 'No run results available to sync yet.' });
        return;
      }
      const syncOutcome = await syncResultsToGoogleSheet({
        spreadsheetId: state.sheet.spreadsheetId,
        sheetTitle: state.sheet.sheetTitle,
        headers: state.sheet.headers,
        results: state.lastRun.results,
      });
      const syncedRows = new Set((syncOutcome.updates || []).map((u) => u.rowNumber));
      for (const r of state.lastRun.results) {
        if (syncedRows.has(r.rowNumber)) {
          r.sheetSynced = true;
          delete r.sheetSyncError;
        }
      }
      sendJson(res, 200, { ...syncOutcome, results: state.lastRun.results });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, err.statusCode || 500, { error: err.message || 'Internal server error' });
  }
  });

  return server;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const server = createAppServer({ port: PORT });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\nLinkedIn Outreach UI running at http://127.0.0.1:${PORT}\n`);
  });
}

