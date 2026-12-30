import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG } from './config.js';
import { loadInputSource } from './sheets-io.js';
import { summarizeValidationReport, validateAndDedupeRows } from './validation.js';
import {
  loadGoogleSheet,
  syncResultsToGoogleSheet,
  syncSingleRowToGoogleSheet,
} from './gsheets-bridge.js';

function parsePositiveInt(raw, flagName, min = 1) {
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min) {
    throw new Error(`Invalid value "${raw}" for ${flagName}: expected an integer >= ${min}`);
  }
  return num;
}

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {
    input: DEFAULT_CONFIG.defaultInputPath,
    sheet: null,
    sheetName: null,
    summaryOnly: false,
    sync: true,
    switchAccount: false,
    browser: DEFAULT_CONFIG.browser,
    dryRun: true,
    maxPerRun: DEFAULT_CONFIG.maxPerRun,
    maxNoteLength: DEFAULT_CONFIG.maxNoteLength,
    minDelayMs: DEFAULT_CONFIG.minDelayMs,
    maxDelayMs: DEFAULT_CONFIG.maxDelayMs,
  };

  const requireNext = (flag) => {
    if (i + 1 >= rest.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    i += 1;
    return rest[i];
  };

  for (var i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--input') {
      flags.input = requireNext('--input');
    } else if (arg === '--sheet') {
      flags.sheet = requireNext('--sheet');
    } else if (arg === '--sheet-name') {
      flags.sheetName = requireNext('--sheet-name');
    } else if (arg === '--summary-only') {
      flags.summaryOnly = true;
    } else if (arg === '--browser') {
      flags.browser = requireNext('--browser');
    } else if (arg === '--switch') {
      flags.switchAccount = true;
    } else if (arg === '--no-sync') {
      flags.sync = false;
    } else if (arg === '--sync') {
      flags.sync = true;
    } else if (arg === '--live') {
      flags.dryRun = false;
    } else if (arg === '--dry-run') {
      flags.dryRun = true;
    } else if (arg === '--max') {
      flags.maxPerRun = parsePositiveInt(requireNext('--max'), '--max', 1);
    } else if (arg === '--max-note-chars') {
      flags.maxNoteLength = parsePositiveInt(requireNext('--max-note-chars'), '--max-note-chars', 20);
    } else if (arg === '--min-delay') {
      flags.minDelayMs = parsePositiveInt(requireNext('--min-delay'), '--min-delay', 1) * 1000;
    } else if (arg === '--max-delay') {
      flags.maxDelayMs = parsePositiveInt(requireNext('--max-delay'), '--max-delay', 1) * 1000;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (flags.maxDelayMs < flags.minDelayMs) {
    flags.maxDelayMs = flags.minDelayMs;
  }

  return { command, flags };
}

function printUsage() {
  console.log(`
LinkedIn Personalized Connection Runner (Hybrid Sheets + Playwright)

Commands:
  auth       Open Brave with a persistent profile to log into LinkedIn once
  validate   Validate a Google Sheet (--sheet) or JSON/CSV file (--input) locally
  run        Process eligible rows (defaults to --dry-run; pass --live to send)
  sync       Sync runs/latest-results.json back to Google Sheets (--sheet)

Options:
  --sheet <url|id>        Load rows directly from Google Sheets (auto-syncs on --live)
  --input <path>          Input JSON, CSV, or local .xlsx file (read-only; never mutated)
  --sheet-name <tab>      Worksheet tab name inside .xlsx (defaults to Prospects or first sheet)
  --summary-only          Output summary & flagged review rows only in validate mode
  --browser <mode>        Browser to use: auto (Brave then Chrome), chrome, or brave
  --dry-run               Prepare note and screenshot, cancel before Send (default)
  --live                  Actually click Send on eligible profiles
  --no-sync               Disable automatic per-row Google Sheet updates during --live --sheet
  --max <n>               Max eligible profiles per run (default: ${DEFAULT_CONFIG.maxPerRun})
  --max-note-chars <n>    Max personalized note characters (default: ${DEFAULT_CONFIG.maxNoteLength})
  --min-delay <sec>       Min seconds between profiles (default: ${DEFAULT_CONFIG.minDelayMs / 1000})
  --max-delay <sec>       Max seconds between profiles (default: ${DEFAULT_CONFIG.maxDelayMs / 1000})
`);
}

async function loadSource(flags) {
  if (flags.sheet) {
    const loaded = await loadGoogleSheet(flags.sheet);
    return {
      rows: loaded.rows,
      sheetMeta: loaded,
    };
  }
  const loaded = await loadInputSource(flags.input, { sheetName: flags.sheetName });
  return {
    rows: loaded.rows,
    sheetMeta: null,
    localMeta: loaded,
  };
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  if (command === 'auth') {
    const { runInteractiveAuth } = await import('./linkedin-bot.js');
    await runInteractiveAuth({ switchAccount: flags.switchAccount, browser: flags.browser });
    return;
  }

  if (command === 'validate') {
    const { rows, sheetMeta, localMeta } = await loadSource(flags);
    const report = validateAndDedupeRows(rows, { maxNoteLength: flags.maxNoteLength });
    const summary = summarizeValidationReport(report);
    const payload = {
      source: sheetMeta
        ? `${sheetMeta.source} (${sheetMeta.sheetTitle})`
        : `${localMeta?.source || 'local'} (${localMeta?.sheetTitle || flags.input})`,
      total: summary.total,
      eligibleCount: summary.eligible,
      summary,
      ...(flags.summaryOnly
        ? {
            flaggedForReview: report.filter((r) => r.needsReview),
            skippedPriorExport: report.filter((r) => r.priorExportMatch),
            duplicates: report.filter((r) => r.isDuplicate),
          }
        : { report }),
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  if (command === 'run') {
    const { runOutreachBatch } = await import('./linkedin-bot.js');
    const { rows, sheetMeta } = await loadSource(flags);
    const shouldAutoSync = Boolean(sheetMeta?.spreadsheetId && flags.sync && !flags.dryRun);

    const outcome = await runOutreachBatch(rows, {
      ...flags,
      writeBack: shouldAutoSync,
      onRowProcessed: shouldAutoSync
        ? (item) =>
            syncSingleRowToGoogleSheet({
              spreadsheetId: sheetMeta.spreadsheetId,
              sheetTitle: sheetMeta.sheetTitle,
              headers: sheetMeta.headers,
              item,
            })
        : null,
    });
    console.log(JSON.stringify(outcome, null, 2));
    if (outcome.summary.haltedReason) {
      process.exitCode = 2;
    }
    return;
  }

  if (command === 'sync') {
    if (!flags.sheet) {
      throw new Error('Please pass --sheet <url-or-id> to sync results.');
    }
    const latestPath = path.join(DEFAULT_CONFIG.runsDir, 'latest-results.json');
    const latest = JSON.parse(await fs.readFile(latestPath, 'utf8'));
    if (latest.dryRun) {
      throw new Error('Refusing to sync a dry-run output to Google Sheets. Run --live first.');
    }
    const sheetMeta = await loadGoogleSheet(flags.sheet);
    const pendingSync = (latest.results || []).filter((r) => r.sheetSynced !== true);
    const syncOutcome = await syncResultsToGoogleSheet({
      spreadsheetId: sheetMeta.spreadsheetId,
      sheetTitle: sheetMeta.sheetTitle,
      headers: sheetMeta.headers,
      results: pendingSync,
    });
    console.log(JSON.stringify(syncOutcome, null, 2));
    return;
  }

  console.error(`Unknown command: ${command}`);
  printUsage();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
