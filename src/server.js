import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLocalEnvFile } from './env.js';
import { DEFAULT_CONFIG } from './config.js';
import { summarizeValidationReport, validateAndDedupeRows } from './validation.js';
import { parseCsvTable, loadOutreachHistory, serializeResultsToCsv } from './sheets-io.js';
import { parseXlsxBuffer } from './xlsx-reader.js';
import {
  getServiceAccountStatus,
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

async function buildValidatedPreview(rows, maxNoteLength = 200, runsDir = DEFAULT_CONFIG.runsDir) {
  const historyPath = path.join(runsDir, 'outreach-history.json');
  const outreachHistory = await loadOutreachHistory(historyPath);
  const validated = validateAndDedupeRows(rows, { maxNoteLength, outreachHistory });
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
    effectiveStatus !== 'Manual Review Required' &&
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
    !String(result.requestStatus).startsWith('Dry Run -') &&
    result.requestStatus !== 'Needs Review' &&
    result.requestStatus !== 'Manual Review Required' &&
    !result.deferred &&
    !result.skippedBeforeVisit
  ) {
    if ('Connection Request Status' in target) {
      target['Connection Request Status'] = result.requestStatus;
    }
  }
  if (result.followUpStatus && !String(result.followUpStatus).startsWith('Dry Run -')) {
    if ('Follow-up Status' in target) target['Follow-up Status'] = result.followUpStatus;
  }
}

function clampNumber(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

export function createAppServer({
  port = PORT,
  batchRunner = runOutreachBatch,
  authRunner = runInteractiveAuth,
  authChecker = hasSavedBraveSession,
  googleSheetLoader = loadGoogleSheet,
  googleRowSyncer = syncSingleRowToGoogleSheet,
  googleSheetSyncer = syncResultsToGoogleSheet,
  sheetSyncStatus = () => getServiceAccountStatus(),
  dashboardPassword = process.env.DASHBOARD_PASSWORD || '',
  runsDir = DEFAULT_CONFIG.runsDir,
} = {}) {
  const state = {
    sheet: null,
    running: false,
    runStatus: 'idle',
    paused: false,
    pauseReason: null,
    pendingApproval: null,
    manualReview: null,
    authOpening: false,
    stopRequested: false,
    activeRowNumber: null,
    waitMessage: null,
    lastRun: null,
  };

  let pauseWaiter = null;
  let approvalWaiter = null;
  let manualReviewWaiter = null;

  const resolveWaiters = (pauseOutcome = 'stop', approvalOutcome = 'stop') => {
    if (pauseWaiter) {
      const fn = pauseWaiter;
      pauseWaiter = null;
      fn(pauseOutcome);
    }
    if (manualReviewWaiter) {
      const fn = manualReviewWaiter;
      manualReviewWaiter = null;
      fn(pauseOutcome);
    }
    if (approvalWaiter) {
      const fn = approvalWaiter;
      approvalWaiter = null;
      fn(approvalOutcome);
    }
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

  const isAuthorized = (req) => {
    if (!dashboardPassword) return true;
    const auth = String(req.headers?.authorization || '');
    if (!auth.startsWith('Basic ')) return false;
    let decoded = '';
    try {
      decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
    } catch {
      return false;
    }
    const colonIdx = decoded.indexOf(':');
    if (colonIdx === -1) return false;
    const actual = Buffer.from(decoded.slice(colonIdx + 1), 'utf8');
    const expected = Buffer.from(dashboardPassword, 'utf8');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const pathname = reqUrl.pathname;

  try {
    if (!isAuthorized(req)) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="LinkedIn Connection Manager"',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Authentication required');
      return;
    }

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
      const authReady = await authChecker();
      const { browserName } = resolveBrowserLaunchConfig();
      sendJson(res, 200, {
        authReady,
        browserName,
        authOpening: state.authOpening,
        running: state.running,
        runStatus: state.runStatus,
        paused: state.paused,
        pauseReason: state.pauseReason,
        pendingApproval: state.pendingApproval,
        manualReview: state.manualReview,
        activeRowNumber: state.activeRowNumber,
        waitMessage: state.waitMessage,
        sheet: state.sheet,
        sheetSync: sheetSyncStatus(),
        lastRun: state.lastRun,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/results/export-csv') {
      let rowsToExport = state.lastRun?.results || [];
      if (!rowsToExport.length) {
        try {
          const diskRaw = await fs.readFile(path.join(runsDir, 'latest-results.json'), 'utf8');
          const parsed = JSON.parse(diskRaw);
          if (Array.isArray(parsed?.results)) rowsToExport = parsed.results;
        } catch {
          // No saved run on disk yet
        }
      }
      if (!rowsToExport.length) {
        sendJson(res, 404, { error: 'No run results available to export yet.' });
        return;
      }
      const csvBody = serializeResultsToCsv(rowsToExport);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="linkedin-outreach-results.csv"',
      });
      res.end(csvBody);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/screenshot') {
      const target = reqUrl.searchParams.get('path') || '';
      const resolved = path.resolve(target);
      const runsRoot = path.resolve(runsDir);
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
      if (typeof body.url !== 'string' || !body.url.trim()) {
        sendJson(res, 400, { error: 'Please provide a Google Sheet URL or ID.' });
        return;
      }
      const maxNoteLength = Number(body.maxNoteLength || 200);
      let loaded;
      try {
        loaded = await googleSheetLoader(body.url);
      } catch (err) {
        if (/Invalid Google Sheet URL|Please provide a Google Sheet/i.test(err.message)) {
          err.statusCode = 400;
        }
        throw err;
      }
      const preview = await buildValidatedPreview(loaded.rows, maxNoteLength, runsDir);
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
      if (!parsedTable.rows.length) {
        sendJson(res, 400, { error: 'No prospect rows found in CSV file.' });
        return;
      }
      const preview = await buildValidatedPreview(parsedTable.rows, maxNoteLength, runsDir);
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
      let parsed;
      try {
        parsed = parseXlsxBuffer(buffer, { sheetName: body.sheetName || undefined });
      } catch (err) {
        err.statusCode = 400;
        throw err;
      }
      if (!parsed.rows.length) {
        sendJson(res, 400, { error: 'No prospect rows found in Excel file.' });
        return;
      }
      const preview = await buildValidatedPreview(parsed.rows, maxNoteLength, runsDir);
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
        typeof body.switchAccount === 'boolean' ? body.switchAccount : await authChecker();

      state.authOpening = true;
      const { browserName } = resolveBrowserLaunchConfig();
      sendJson(res, 202, {
        ok: true,
        switchAccount,
        browserName,
        message: switchAccount
          ? `Previous LinkedIn session cleared. Sign into your new account in ${browserName}.`
          : `${browserName} opened for manual LinkedIn login.`,
      });
      broadcast('auth_started', { switchAccount });
      authRunner({ switchAccount })
        .then(async (result) => {
          state.authOpening = false;
          const authReady = typeof result?.signedIn === 'boolean' ? result.signedIn : await authChecker();
          broadcast('auth_done', { authReady });
        })
        .catch((err) => {
          state.authOpening = false;
          broadcast('auth_error', { error: err.message });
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
      const requestedAutoSync = body.autoSync !== undefined ? Boolean(body.autoSync) : !dryRun;
      const autoSync =
        requestedAutoSync && Boolean(state.sheet.spreadsheetId) && !state.sheet.readOnly;
      const maxPerRun = clampNumber(body.maxPerRun, DEFAULT_CONFIG.maxPerRun, 1, DEFAULT_CONFIG.maxBatchLimit);
      const maxNoteLength = clampNumber(body.maxNoteLength, 200, 50, 300);
      const minDelayFloor = dryRun ? 2 : 10;
      const minDelayMs =
        clampNumber(body.minDelaySec, dryRun ? 2 : 12, minDelayFloor, 300) * 1000;
      const maxDelayMs = Math.max(
        minDelayMs,
        clampNumber(body.maxDelaySec, dryRun ? 7 : 40, minDelayFloor, 300) * 1000,
      );
      const minActionDelayMs = clampNumber(
        body.minActionDelayMs,
        DEFAULT_CONFIG.minActionDelayMs,
        0,
        10_000,
      );
      const maxActionDelayMs = Math.max(
        minActionDelayMs,
        clampNumber(body.maxActionDelayMs, DEFAULT_CONFIG.maxActionDelayMs, 0, 10_000),
      );
      const requireApproval = Boolean(body.requireApproval);
      const fallbackSendWithoutNote = body.fallbackSendWithoutNote !== false;

      state.running = true;
      state.runStatus = 'running';
      state.paused = false;
      state.pauseReason = null;
      state.pendingApproval = null;
      state.manualReview = null;
      state.stopRequested = false;
      state.activeRowNumber = null;
      state.waitMessage = null;
      const runConfig = {
        dryRun,
        autoSync: requestedAutoSync,
        maxPerRun,
        maxNoteLength,
        minDelaySec: Math.round(minDelayMs / 1000),
        maxDelaySec: Math.round(maxDelayMs / 1000),
        minActionDelayMs,
        maxActionDelayMs,
        requireApproval,
        fallbackSendWithoutNote,
      };
      state.lastRun = { dryRun, runConfig, results: [], summary: null };

      // Re-validate preview with chosen maxNoteLength and preserve outreachHistory during live progress updates
      const runOutreachHistory = await loadOutreachHistory(path.join(runsDir, 'outreach-history.json'));
      const activePreview = validateAndDedupeRows(state.sheet.rawRows, {
        maxNoteLength,
        outreachHistory: runOutreachHistory,
      });
      state.sheet.preview = {
        ...summarizeValidationReport(activePreview),
        rows: activePreview,
      };

      const sheetMeta = state.sheet;
      batchRunner(state.sheet.rawRows, {
        dryRun,
        writeBack: autoSync,
        maxPerRun,
        maxNoteLength,
        minDelayMs,
        maxDelayMs,
        minActionDelayMs,
        maxActionDelayMs,
        requireApproval,
        fallbackSendWithoutNote,
        runsDir,
        ...(body.headless !== undefined ? { headless: Boolean(body.headless) } : {}),
        ...(body.runsDir ? { runsDir: String(body.runsDir) } : {}),
        ...(typeof body.onContextCreated === 'function'
          ? { onContextCreated: body.onContextCreated }
          : {}),
        shouldStop: () => state.stopRequested,
        waitWhilePaused: async () => {
          if (state.stopRequested) return 'stop';
          if (!state.paused) return 'resume';
          return new Promise((resolve) => {
            pauseWaiter = resolve;
          });
        },
        onApprovalRequired: requireApproval
          ? (proposal) => {
              if (state.stopRequested) return Promise.resolve('stop');
              state.runStatus = 'awaiting_approval';
              state.pendingApproval = proposal;
              return new Promise((resolve) => {
                approvalWaiter = resolve;
              });
            }
          : undefined,
        onManualReviewRequired: (issue) => {
          if (state.stopRequested) return Promise.resolve('stop');
          state.runStatus = 'manual_review';
          state.paused = true;
          state.pauseReason = issue.reason;
          state.manualReview = issue;
          return new Promise((resolve) => {
            manualReviewWaiter = resolve;
          });
        },
        onRowProcessed: autoSync
          ? (item) =>
              googleRowSyncer({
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
            if (
              !dryRun ||
              evt.result.newStatus === 'Accepted' ||
              evt.result.newStatus === 'Accepted - Follow-up Needed' ||
              evt.result.newStatus === 'Pending' ||
              evt.result.newStatus === 'Pending - No Note' ||
              evt.result.newStatus === 'Message Sent'
            ) {
              applyResultToSheetRows(state.sheet, evt.result);
              if (!dryRun && !evt.result.skippedBeforeVisit && !evt.result.isDuplicate) {
                const canon = evt.result.profileUrl?.toLowerCase();
                if (canon) {
                  runOutreachHistory[canon] = {
                    status: evt.result.newStatus,
                    requestStatus: evt.result.requestStatus,
                    followUpStatus: evt.result.followUpStatus || '',
                    sentWithoutNote: Boolean(evt.result.sentWithoutNote),
                    messageSent:
                      evt.result.newStatus === 'Message Sent' || Boolean(evt.result.messageSent),
                  };
                }
              }
              const syncPreview = validateAndDedupeRows(state.sheet.rawRows, {
                maxNoteLength,
                outreachHistory: runOutreachHistory,
              });
              state.sheet.preview = {
                ...summarizeValidationReport(syncPreview),
                rows: syncPreview,
              };
              evt.preview = state.sheet.preview;
            }
          } else if (evt.type === 'waiting') {
            state.activeRowNumber = null;
            state.waitMessage = `Waiting ${Math.round(evt.waitMs / 1000)}s before row ${evt.nextRowNumber}...`;
          } else if (evt.type === 'paused') {
            state.runStatus = 'paused';
            state.paused = true;
            state.pauseReason = evt.reason || 'Paused by user';
          } else if (evt.type === 'resumed') {
            state.runStatus = 'running';
            state.paused = false;
            state.pauseReason = null;
            state.manualReview = null;
            if (typeof evt.signedIn === 'boolean') {
              broadcast('auth_state', { authReady: evt.signedIn });
            }
          } else if (evt.type === 'run_finished') {
            state.activeRowNumber = null;
            state.waitMessage = null;
            state.running = false;
            state.runStatus = 'idle';
            state.paused = false;
            state.pauseReason = null;
            state.pendingApproval = null;
            state.manualReview = null;
            state.lastRun = {
              dryRun,
              runConfig: state.lastRun?.runConfig || null,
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
          state.runStatus = 'idle';
          state.paused = false;
          state.pendingApproval = null;
          state.manualReview = null;
          resolveWaiters('stop', 'stop');
        })
        .catch(async (err) => {
          state.running = false;
          state.runStatus = 'idle';
          state.paused = false;
          state.pauseReason = null;
          state.pendingApproval = null;
          state.manualReview = null;
          state.activeRowNumber = null;
          state.waitMessage = null;
          resolveWaiters('stop', 'stop');
          const authReady = await authChecker();
          broadcast('auth_state', { authReady });
          broadcast('run_error', { error: err.message });
        });

      sendJson(res, 202, { ok: true, dryRun, maxPerRun, maxNoteLength, requireApproval });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/pause') {
      if (!state.running) {
        sendJson(res, 409, { error: 'No active automation run to pause.' });
        return;
      }
      if (state.pendingApproval || state.manualReview) {
        sendJson(res, 409, { error: 'Automation is already waiting for approval or manual review.' });
        return;
      }
      state.paused = true;
      state.runStatus = 'paused';
      state.pauseReason = 'Paused by user';
      broadcast('progress', { type: 'paused', reason: state.pauseReason });
      sendJson(res, 200, { ok: true, runStatus: state.runStatus, paused: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/resume') {
      if (!state.running) {
        sendJson(res, 409, { error: 'No active automation run to resume.' });
        return;
      }
      state.paused = false;
      state.pauseReason = null;
      state.manualReview = null;
      state.runStatus = 'running';
      if (manualReviewWaiter) {
        const fn = manualReviewWaiter;
        manualReviewWaiter = null;
        fn('resume');
      } else if (pauseWaiter) {
        const fn = pauseWaiter;
        pauseWaiter = null;
        fn('resume');
      }
      broadcast('progress', { type: 'resumed', reason: 'Resumed by user' });
      sendJson(res, 200, { ok: true, runStatus: state.runStatus, paused: false });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/approve') {
      if (!state.running || !approvalWaiter) {
        sendJson(res, 409, { error: 'No prospect action is waiting for approval.' });
        return;
      }
      const body = await readJsonBody(req);
      const decision = String(body.decision || '').trim().toLowerCase();
      if (!['approve', 'skip', 'stop'].includes(decision)) {
        sendJson(res, 400, { error: 'Decision must be "approve", "skip", or "stop".' });
        return;
      }
      state.pendingApproval = null;
      state.runStatus = 'running';
      if (decision === 'stop') state.stopRequested = true;
      const fn = approvalWaiter;
      approvalWaiter = null;
      fn(decision);
      broadcast('progress', { type: 'approval_resolved', decision });
      sendJson(res, 200, { ok: true, decision });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/stop') {
      state.stopRequested = true;
      state.paused = false;
      state.pendingApproval = null;
      state.manualReview = null;
      resolveWaiters('stop', 'stop');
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
      if (state.lastRun.dryRun) {
        sendJson(res, 400, {
          error:
            'Preview runs do not update Google Sheets. Switch Mode to "Send invites (Live)" to send and sync.',
        });
        return;
      }
      const syncOutcome = await googleSheetSyncer({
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
  loadLocalEnvFile();
  const listenPort = Number(process.env.PORT || PORT);
  const listenHost = String(process.env.HOST || '127.0.0.1').trim() || '127.0.0.1';
  const server = createAppServer({
    port: listenPort,
    dashboardPassword: process.env.DASHBOARD_PASSWORD || '',
  });
  server.listen(listenPort, listenHost, () => {
    console.log(`\nLinkedIn Outreach UI running at http://${listenHost}:${listenPort}\n`);
  });
}

