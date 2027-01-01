import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createCliPrompters, parseArgs, runCli } from '../src/cli.js';
import { buildSampleProspectWorkbook } from './fixtures/sample-workbook.js';

const execFileAsync = promisify(execFile);

function createMockTty(answers = []) {
  const input = new PassThrough();
  input.isTTY = true;
  const outputChunks = [];
  const output = new PassThrough();
  output.on('data', (c) => outputChunks.push(c.toString('utf8')));

  const pushNext = () => {
    if (answers.length > 0) {
      input.write(`${answers.shift()}\n`);
    } else {
      input.end();
    }
  };

  return {
    input,
    output,
    pushNext,
    getOutput: () => outputChunks.join(''),
  };
}

test('CLI parseArgs caps batch size to maxBatchLimit and enables manual approval flag', () => {
  const { command, flags } = parseArgs([
    'run',
    '--require-approval',
    '--max',
    '50',
    '--min-delay',
    '15',
    '--max-delay',
    '45',
  ]);
  assert.equal(command, 'run');
  assert.equal(flags.requireApproval, true);
  assert.equal(flags.maxPerRun, 20);
  assert.equal(flags.minDelayMs, 15_000);
  assert.equal(flags.maxDelayMs, 45_000);

  const dryDefaults = parseArgs(['run']);
  assert.equal(dryDefaults.flags.dryRun, true);
  assert.equal(dryDefaults.flags.minDelayMs, 2_000);
  assert.equal(dryDefaults.flags.maxDelayMs, 7_000);
  assert.equal(dryDefaults.flags.minActionDelayMs, 500);
  assert.equal(dryDefaults.flags.maxActionDelayMs, 1_800);

  const liveDefaults = parseArgs([
    'run',
    '--live',
    '--min-action-delay',
    '700',
    '--max-action-delay',
    '1400',
  ]);
  assert.equal(liveDefaults.flags.dryRun, false);
  assert.equal(liveDefaults.flags.minDelayMs, 12_000);
  assert.equal(liveDefaults.flags.maxDelayMs, 40_000);
  assert.equal(liveDefaults.flags.minActionDelayMs, 700);
  assert.equal(liveDefaults.flags.maxActionDelayMs, 1400);
});

test('CLI interactive prompters handle approve, skip, quit, Ctrl+C/EOF, security resume, and non-TTY safety', async () => {
  // Non-TTY stream never hangs and fails safe to "stop"
  const nonTtyInput = new PassThrough();
  const nonTtyOut = new PassThrough();
  const safePrompters = createCliPrompters({ input: nonTtyInput, output: nonTtyOut });
  assert.equal(
    await safePrompters.promptCliApproval({
      rowNumber: 8,
      name: 'NonTTY User',
      profileUrl: 'https://www.linkedin.com/in/non-tty/',
      personalizedMessage: 'Hi!',
    }),
    'stop',
  );
  assert.equal(
    await safePrompters.promptCliSecurityReview({ reason: 'Test check' }),
    'stop',
  );

  // Interactive TTY approval flow: approve -> skip -> quit -> EOF
  const tty = createMockTty(['a', 's', 'q']);
  const { promptCliApproval, promptCliSecurityReview } = createCliPrompters({
    input: tty.input,
    output: tty.output,
  });

  const sampleProposal = {
    rowNumber: 8,
    name: 'Alex Rivera',
    company: 'Acme Corp',
    profileUrl: 'https://www.linkedin.com/in/alex-rivera-example/',
    personalizedMessage: 'Hi Alex, great work!',
  };

  const askWithAnswer = async (prompterFn, arg, triggerFn) => {
    const promise = prompterFn(arg);
    setTimeout(triggerFn, 10);
    return promise;
  };

  assert.equal(await askWithAnswer(promptCliApproval, sampleProposal, () => tty.pushNext()), 'approve');
  assert.equal(await askWithAnswer(promptCliApproval, sampleProposal, () => tty.pushNext()), 'skip');
  assert.equal(await askWithAnswer(promptCliApproval, sampleProposal, () => tty.pushNext()), 'stop');
  // Calling end() while waiting on question resolves safely as 'stop'
  assert.equal(await askWithAnswer(promptCliApproval, sampleProposal, () => tty.pushNext()), 'stop');

  // Security review prompt: 'r' resumes, anything else stops
  const reviewTty = createMockTty(['r', 'q']);
  const revPrompter = createCliPrompters({ input: reviewTty.input, output: reviewTty.output });
  assert.equal(
    await askWithAnswer(revPrompter.promptCliSecurityReview, { reason: 'CAPTCHA check' }, () =>
      reviewTty.pushNext(),
    ),
    'resume',
  );
  assert.equal(
    await askWithAnswer(revPrompter.promptCliSecurityReview, { reason: 'CAPTCHA check' }, () =>
      reviewTty.pushNext(),
    ),
    'stop',
  );

  const printed = tty.getOutput() + reviewTty.getOutput();
  assert.match(printed, /Manual Approval Required/);
  assert.match(printed, /PAUSED: MANUAL REVIEW REQUIRED/);
});

test('runCli wires --require-approval and security review callbacks through mocked run and validates real child process CLI', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'li-cli-test-'));
  const xlsxPath = path.join(tmpDir, 'prospects.xlsx');
  await fs.writeFile(xlsxPath, buildSampleProspectWorkbook());

  try {
    const cliTty = createMockTty(['a', 'r']);
    let capturedApprovalDecision = null;
    let capturedSecurityDecision = null;

    const result = await runCli(
      ['run', '--dry-run', '--require-approval', '--input', xlsxPath, '--max', '5'],
      {
        input: cliTty.input,
        output: cliTty.output,
        batchRunner: async (rows, opts) => {
          assert.equal(rows.length, 2);
          assert.equal(opts.writeBack, false);
          assert.equal(opts.dryRun, true);
          assert.equal(typeof opts.onApprovalRequired, 'function');
          assert.equal(typeof opts.onManualReviewRequired, 'function');

          const pApproval = opts.onApprovalRequired({
            rowNumber: 8,
            name: 'Alex Rivera',
            company: 'Acme Corp',
            profileUrl: 'https://www.linkedin.com/in/alex-rivera-example/',
            personalizedMessage: 'Hi Alex!',
          });
          setTimeout(() => cliTty.pushNext(), 10);
          capturedApprovalDecision = await pApproval;

          const pReview = opts.onManualReviewRequired({ reason: 'Mock check' });
          setTimeout(() => cliTty.pushNext(), 10);
          capturedSecurityDecision = await pReview;

          return { summary: { dryRun: true, processed: 1, haltedReason: null }, results: [] };
        },
      },
    );

    assert.equal(result.exitCode, 0);
    assert.equal(capturedApprovalDecision, 'approve');
    assert.equal(capturedSecurityDecision, 'resume');

    // Spawn actual CLI subprocess in validate --summary-only mode
    const { stdout } = await execFileAsync(
      process.execPath,
      ['src/cli.js', 'validate', '--input', xlsxPath, '--summary-only'],
      { windowsHide: true },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.total, 2);
    assert.equal(parsed.eligibleCount, 1);
    assert.equal(parsed.summary.skippedPriorExport, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

