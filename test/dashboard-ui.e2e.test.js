import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createAppServer } from '../src/server.js';
import { resolveBrowserLaunchConfig } from '../src/linkedin-bot.js';
import { buildSampleProspectWorkbook } from './fixtures/sample-workbook.js';

function getHeadlessLaunchOptions() {
  const resolved = resolveBrowserLaunchConfig();
  const options = { headless: true };
  if (resolved.executablePath) {
    options.executablePath = resolved.executablePath;
  } else if (resolved.channel) {
    options.channel = resolved.channel;
  }
  return options;
}

test('Interactive React dashboard supports file upload, delay/batch config, manual approval, pause, resume, security review resume, and stop in live browser DOM (mocked)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'li-ui-e2e-'));
  const xlsxPath = path.join(tmpDir, 'prospects-ui.xlsx');
  await fs.writeFile(xlsxPath, buildSampleProspectWorkbook());

  let runCounter = 0;
  let capturedFirstRunOpts = null;
  let releasePauseGate = null;
  const pauseObservedByUi = new Promise((resolve) => {
    releasePauseGate = resolve;
  });

  const mockDashboardRunner = async (rows, opts) => {
    runCounter += 1;
    if (runCounter === 1) {
      capturedFirstRunOpts = opts;
      opts.onProgress({ type: 'run_started', runId: 'ui-mock-1', totalEligible: 1, dryRun: opts.dryRun });
      opts.onProgress({
        type: 'row_start',
        rowNumber: 8,
        name: 'Alex Rivera',
        profileUrl: 'https://www.linkedin.com/in/alex-rivera-example/',
      });

      // Wait deterministically until Playwright confirms UI entered Paused state before checking waitWhilePaused
      await pauseObservedByUi;
      const pauseOutcome = await opts.waitWhilePaused();
      if (pauseOutcome === 'stop' || opts.shouldStop()) {
        const stoppedSummary = { dryRun: opts.dryRun, processed: 0, haltedReason: 'Stopped by user' };
        opts.onProgress({ type: 'run_finished', runId: 'ui-mock-1', summary: stoppedSummary, results: [] });
        return { summary: stoppedSummary, results: [] };
      }

      // Ask operator for manual approval in React UI
      const proposal = {
        rowNumber: 8,
        name: 'Alex Rivera',
        company: 'Acme Corp',
        title: 'Head HR',
        profileUrl: 'https://www.linkedin.com/in/alex-rivera-example/',
        personalizedMessage: 'Hi Alex & team, quick note.',
        dryRun: opts.dryRun,
        screenshotPath: null,
      };
      opts.onProgress({ type: 'approval_required', ...proposal });
      const decision = await opts.onApprovalRequired(proposal);
      assert.equal(decision, 'approve');

      // Trigger security check pause panel in React UI
      const secIssue = {
        kind: 'security_check',
        reason: 'Mock security check triggered — please inspect',
        rowNumber: 8,
        name: 'Alex Rivera',
        screenshotPath: null,
      };
      opts.onProgress({ type: 'manual_review_required', ...secIssue });
      const reviewDecision = await opts.onManualReviewRequired(secIssue);
      assert.equal(reviewDecision, 'resume');
      opts.onProgress({ type: 'resumed', reason: 'Manual review cleared' });

      const finalResults = [
        {
          rowNumber: 8,
          id: '1234',
          name: 'Alex Rivera',
          profileUrl: 'https://www.linkedin.com/in/alex-rivera-example/',
          previousStatus: 'Not Connected',
          newStatus: 'Not Connected',
          requestStatus: 'Dry Run - Ready',
          note: 'Approved preview & cleared review cleanly',
        },
        {
          rowNumber: 9,
          id: '1237',
          name: 'Jordan Patel',
          profileUrl: 'https://www.linkedin.com/in/jordan-patel-example/',
          previousStatus: 'Not Connected',
          newStatus: 'Skipped - Prior Export',
          requestStatus: 'Skipped - Prior Export',
          priorExportMatch: true,
          skippedBeforeVisit: true,
          note: 'Matches prior 1,000 export',
        },
      ];
      const summary = {
        dryRun: opts.dryRun,
        processed: 1,
        statusCounts: {
          sent: 0,
          alreadyConnected: 0,
          alreadyPending: 0,
          skipped: 0,
          skippedPriorExport: 1,
          needsReview: 0,
          manualReviewRequired: 0,
          failed: 0,
          dryRunReady: 1,
          deferred: 0,
        },
        haltedReason: null,
      };
      opts.onProgress({ type: 'row_done', result: finalResults[0] });
      opts.onProgress({ type: 'row_done', result: finalResults[1] });
      opts.onProgress({ type: 'run_finished', runId: 'ui-mock-1', summary, results: finalResults });
      return { summary, results: finalResults };
    }

    // Second run stays paused/waiting until Stop button clicks
    opts.onProgress({ type: 'run_started', runId: 'ui-mock-2', totalEligible: 1, dryRun: opts.dryRun });
    while (!opts.shouldStop()) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const stoppedSummary = { dryRun: opts.dryRun, processed: 0, haltedReason: 'Stopped by user' };
    opts.onProgress({ type: 'run_finished', runId: 'ui-mock-2', summary: stoppedSummary, results: [] });
    return { summary: stoppedSummary, results: [] };
  };

  const server = createAppServer({ port: 0, batchRunner: mockDashboardRunner });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch(getHeadlessLaunchOptions());
  const pageErrors = [];

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.locator('h1:has-text("LinkedIn Connection Manager")').waitFor({ state: 'visible' });

    // Upload sample .xlsx directly through UI file input
    await page.locator('input[type="file"]').setInputFiles(xlsxPath);
    await page.locator('text=Read-only preview (file untouched)').waitFor({ state: 'visible' });
    await page.locator('text=Alex Rivera').waitFor({ state: 'visible' });
    await page.locator('text=Jordan Patel').waitFor({ state: 'visible' });

    // Test table filter pill interaction
    await page.locator('button.filter-pill:has-text("Prior Export (1)")').click();
    await page.locator('text=Jordan Patel').waitFor({ state: 'visible' });
    await page.locator('button.filter-pill:has-text("All (2)")').click();

    // Configure batch size, delays, and manual approval toggle in React controls
    await page.locator('#maxPerRun').fill('3');
    await page.locator('#minDelaySec').fill('4');
    await page.locator('#maxDelaySec').fill('9');
    await page.locator('label.checkbox-row:has-text("Require manual approval") input[type="checkbox"]').check();
    await page.locator('label.checkbox-row:has-text("Send without a note") input[type="checkbox"]').waitFor({ state: 'visible' });

    // 1. Start run -> Pause -> Resume -> Approve -> Security Review Resume -> Complete
    await page.locator('button:has-text("Run Preview")').click();
    const pauseBtn = page.locator('button:has-text("Pause")');
    await pauseBtn.waitFor({ state: 'visible' });
    await pauseBtn.click();

    const resumeBtn = page.locator('button:has-text("Resume")').first();
    await resumeBtn.waitFor({ state: 'visible' });
    releasePauseGate();
    await resumeBtn.click();

    await page.locator('text=Approve Row #8: Alex Rivera').waitFor({ state: 'visible' });
    await page.locator('button:has-text("Approve Preview")').click();

    await page.locator('text=Manual Review Required').waitFor({ state: 'visible' });
    await page.locator('button:has-text("Resume After Review")').first().click();

    await page.locator('text=Preview complete').waitFor({ state: 'visible', timeout: 5_000 }).catch(async (err) => {
      const bodyText = await page.locator('body').innerText().catch(() => '');
      throw new Error(`${err.message}\nPAGE_TEXT:\n${bodyText}\nPAGE_ERRORS:${JSON.stringify(pageErrors)}`);
    });
    await page.locator('text=Preview ready').waitFor({ state: 'visible' });

    assert.equal(capturedFirstRunOpts.maxPerRun, 3);
    assert.equal(capturedFirstRunOpts.minDelayMs, 4000);
    assert.equal(capturedFirstRunOpts.maxDelayMs, 9000);
    assert.equal(capturedFirstRunOpts.requireApproval, true);

    // 2. Start second run -> Click Stop mid-run -> Verify clean halt to idle
    await page.locator('button:has-text("Run Preview")').click();
    const stopBtn = page.locator('button:has-text("Stop")');
    await stopBtn.waitFor({ state: 'visible' });
    await stopBtn.click();

    await page.locator('button:has-text("Run Preview")').waitFor({ state: 'visible' });
    assert.match(await page.locator('.notice').last().innerText(), /Stopped by user/i);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

