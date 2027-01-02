import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { stdin as inputStream, stdout as outputStream } from 'node:process';
import { loadLocalEnvFile } from './env.js';
import { DEFAULT_CONFIG } from './config.js';
import { loadInputSource, loadOutreachHistory } from './sheets-io.js';
import { summarizeValidationReport, validateAndDedupeRows } from './validation.js';
import {
  loadGoogleSheet,
  syncResultsToGoogleSheet,
  syncSingleRowToGoogleSheet,
} from './gsheets-bridge.js';

export function parsePositiveInt(raw, flagName, min = 1) {
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min) {
    throw new Error(`Invalid value "${raw}" for ${flagName}: expected an integer >= ${min}`);
  }
  return num;
}

export function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {
    input: DEFAULT_CONFIG.defaultInputPath,
    sheet: null,
    sheetName: null,
    summaryOnly: false,
    requireApproval: DEFAULT_CONFIG.requireApproval,
    fallbackSendWithoutNote: DEFAULT_CONFIG.fallbackSendWithoutNote,
    useHistory: true,
    sync: true,
    switchAccount: false,
    browser: DEFAULT_CONFIG.browser,
    dryRun: true,
    maxPerRun: DEFAULT_CONFIG.maxPerRun,
    maxNoteLength: DEFAULT_CONFIG.maxNoteLength,
    minDelayMs: undefined,
    maxDelayMs: undefined,
    minActionDelayMs: DEFAULT_CONFIG.minActionDelayMs,
    maxActionDelayMs: DEFAULT_CONFIG.maxActionDelayMs,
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
    } else if (arg === '--require-approval' || arg === '--manual-approval') {
      flags.requireApproval = true;
    } else if (arg === '--no-fallback-without-note') {
      flags.fallbackSendWithoutNote = false;
    } else if (arg === '--no-history') {
      flags.useHistory = false;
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
      flags.maxPerRun = Math.min(
        DEFAULT_CONFIG.maxBatchLimit,
        parsePositiveInt(requireNext('--max'), '--max', 1),
      );
    } else if (arg === '--max-note-chars') {
      flags.maxNoteLength = parsePositiveInt(requireNext('--max-note-chars'), '--max-note-chars', 20);
    } else if (arg === '--min-delay') {
      flags.minDelayMs = parsePositiveInt(requireNext('--min-delay'), '--min-delay', 1) * 1000;
    } else if (arg === '--max-delay') {
      flags.maxDelayMs = parsePositiveInt(requireNext('--max-delay'), '--max-delay', 1) * 1000;
    } else if (arg === '--min-action-delay') {
      flags.minActionDelayMs = parsePositiveInt(requireNext('--min-action-delay'), '--min-action-delay', 0);
    } else if (arg === '--max-action-delay') {
      flags.maxActionDelayMs = parsePositiveInt(requireNext('--max-action-delay'), '--max-action-delay', 0);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (flags.minDelayMs === undefined) {
    flags.minDelayMs = flags.dryRun ? DEFAULT_CONFIG.dryRunMinDelayMs : DEFAULT_CONFIG.minDelayMs;
  }
  if (flags.maxDelayMs === undefined) {
    flags.maxDelayMs = flags.dryRun ? DEFAULT_CONFIG.dryRunMaxDelayMs : DEFAULT_CONFIG.maxDelayMs;
  }
  if (flags.maxDelayMs < flags.minDelayMs) {
    flags.maxDelayMs = flags.minDelayMs;
  }
  if (flags.maxActionDelayMs < flags.minActionDelayMs) {
    flags.maxActionDelayMs = flags.minActionDelayMs;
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
  --require-approval         Pause before each invite/preview and prompt for manual approval
  --no-fallback-without-note Halt instead of sending without a note when note quota is reached
  --no-history               Ignore runs/outreach-history.json during validate
  --max <n>               Max eligible profiles per batch (default: ${DEFAULT_CONFIG.maxPerRun}, max: ${DEFAULT_CONFIG.maxBatchLimit})
  --max-note-chars <n>    Max personalized note characters (default: ${DEFAULT_CONFIG.maxNoteLength})
  --min-delay <sec>       Min seconds between profiles (default: ${DEFAULT_CONFIG.minDelayMs / 1000} live, ${DEFAULT_CONFIG.dryRunMinDelayMs / 1000} dry-run)
  --max-delay <sec>       Max seconds between profiles (default: ${DEFAULT_CONFIG.maxDelayMs / 1000} live, ${DEFAULT_CONFIG.dryRunMaxDelayMs / 1000} dry-run)
  --min-action-delay <ms> Min ms between intra-workflow steps (default: ${DEFAULT_CONFIG.minActionDelayMs})
  --max-action-delay <ms> Max ms between intra-workflow steps (default: ${DEFAULT_CONFIG.maxActionDelayMs})
`);
}

export function createCliPrompters({
  input = inputStream,
  output = outputStream,
  allowNonTty = false,
} = {}) {
  const canPrompt = () => Boolean((input?.isTTY || allowNonTty) && !input?.readableEnded && !input?.destroyed);

  const askQuestionSafe = (rl, promptText) =>
    Promise.race([
      rl.question(promptText),
      new Promise((resolve) => {
        rl.once('close', () => resolve(''));
      }),
    ]);

  const promptCliApproval = async (proposal) => {
    if (!canPrompt()) return 'stop';
    const rl = readline.createInterface({ input, output });
    try {
      const stageLabel =
        proposal.actionStage === 'send_follow_up_message'
          ? 'Follow-up DM (post-acceptance)'
          : proposal.actionStage === 'connect_without_note'
            ? 'Connect without a note (note-quota fallback)'
            : 'Connect with personalized note';
      output.write('\n--- Manual Approval Required ---\n');
      output.write(`Stage: ${stageLabel}\n`);
      output.write(`Row #${proposal.rowNumber}: ${proposal.name} (${proposal.company || 'N/A'})\n`);
      output.write(`URL: ${proposal.profileUrl}\n`);
      output.write(
        `Note (${proposal.personalizedMessage.length} chars): ${proposal.personalizedMessage}\n`,
      );
      if (proposal.screenshotPath) output.write(`Preview: ${proposal.screenshotPath}\n`);
      const ans = (await askQuestionSafe(rl, 'Action: [a]pprove, [s]kip, [q]uit > '))
        .trim()
        .toLowerCase();
      if (ans === 'a' || ans === 'approve' || ans === 'y' || ans === 'yes') return 'approve';
      if (ans === 's' || ans === 'skip') return 'skip';
      return 'stop';
    } catch {
      return 'stop';
    } finally {
      rl.close();
    }
  };

  const promptCliSecurityReview = async (issue) => {
    if (!canPrompt()) return 'stop';
    const rl = readline.createInterface({ input, output });
    try {
      output.write('\n=== PAUSED: MANUAL REVIEW REQUIRED ===\n');
      output.write(`Reason: ${issue.reason}\n`);
      if (issue.screenshotPath) output.write(`Screenshot: ${issue.screenshotPath}\n`);
      const ans = (
        await askQuestionSafe(rl, 'Resolve in browser if safe, then enter [r]esume or [q]uit > ')
      )
        .trim()
        .toLowerCase();
      return ans === 'r' || ans === 'resume' ? 'resume' : 'stop';
    } catch {
      return 'stop';
    } finally {
      rl.close();
    }
  };

  return { promptCliApproval, promptCliSecurityReview };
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

export async function runCli(
  argv = process.argv.slice(2),
  {
    input = inputStream,
    output = outputStream,
    allowNonTty = false,
    batchRunner = null,
  } = {},
) {
  const { command, flags } = parseArgs(argv);

  if (command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return { exitCode: 0 };
  }

  if (command === 'auth') {
    const { runInteractiveAuth } = await import('./linkedin-bot.js');
    await runInteractiveAuth({ switchAccount: flags.switchAccount, browser: flags.browser });
    return { exitCode: 0 };
  }

  if (command === 'validate') {
    const { rows, sheetMeta, localMeta } = await loadSource(flags);
    const outreachHistory = flags.useHistory
      ? await loadOutreachHistory(path.join(DEFAULT_CONFIG.runsDir, 'outreach-history.json'))
      : {};
    const report = validateAndDedupeRows(rows, {
      maxNoteLength: flags.maxNoteLength,
      outreachHistory,
    });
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
    output.write(`${JSON.stringify(payload, null, 2)}\n`);
    return { exitCode: 0, payload };
  }

  if (command === 'run') {
    const runner = batchRunner || (await import('./linkedin-bot.js')).runOutreachBatch;
    const { rows, sheetMeta } = await loadSource(flags);
    const shouldAutoSync = Boolean(sheetMeta?.spreadsheetId && flags.sync && !flags.dryRun);
    const { promptCliApproval, promptCliSecurityReview } = createCliPrompters({
      input,
      output,
      allowNonTty,
    });

    const outcome = await runner(rows, {
      ...flags,
      writeBack: shouldAutoSync,
      onApprovalRequired: flags.requireApproval ? promptCliApproval : undefined,
      onManualReviewRequired: input?.isTTY || allowNonTty ? promptCliSecurityReview : undefined,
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
    output.write(`${JSON.stringify(outcome, null, 2)}\n`);
    return { exitCode: outcome.summary.haltedReason ? 2 : 0, outcome };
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
    let syncOutcome;
    try {
      syncOutcome = await syncResultsToGoogleSheet({
        spreadsheetId: sheetMeta.spreadsheetId,
        sheetTitle: sheetMeta.sheetTitle,
        headers: sheetMeta.headers,
        results: pendingSync,
      });
    } finally {
      await fs.writeFile(latestPath, JSON.stringify(latest, null, 2), 'utf8').catch(() => {});
    }
    output.write(`${JSON.stringify(syncOutcome, null, 2)}\n`);
    return { exitCode: 0, syncOutcome };
  }

  console.error(`Unknown command: ${command}`);
  printUsage();
  return { exitCode: 1 };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  loadLocalEnvFile();
  runCli(process.argv.slice(2))
    .then(({ exitCode }) => {
      if (exitCode) process.exitCode = exitCode;
    })
    .catch((err) => {
      console.error(err.message || err);
      process.exit(1);
    });
}
