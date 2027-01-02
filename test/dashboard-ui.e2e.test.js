import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createAppServer } from '../src/server.js';
import { formatGsheetsError } from '../src/gsheets-bridge.js';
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

    // Configure batch size, inter-prospect delays, intra-workflow action delays, and manual approval toggle in React controls
    await page.locator('#maxPerRun').fill('3');
    await page.locator('#minDelaySec').fill('4');
    await page.locator('#maxDelaySec').fill('9');
    await page.locator('#minActionDelayMs').fill('500');
    await page.locator('#maxActionDelayMs').fill('1200');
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
    assert.equal(capturedFirstRunOpts.minActionDelayMs, 500);
    assert.equal(capturedFirstRunOpts.maxActionDelayMs, 1200);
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

test('Exhaustive React UI element audit: auth toggle, Google Sheet load/sync, 105-row pagination, all filters, modals, live confirm, reload recovery, and mobile layout (mocked)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'li-ui-audit-'));
  const runsDir = path.join(tmpDir, 'runs');
  const shotDir = path.join(runsDir, 'screenshots', 'audit');
  await fs.mkdir(shotDir, { recursive: true });
  const fakePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const approvalShot = path.join(shotDir, 'approval.png');
  const reviewShot = path.join(shotDir, 'review.png');
  const rowShot = path.join(shotDir, 'row.png');
  await fs.writeFile(approvalShot, fakePng);
  await fs.writeFile(reviewShot, fakePng);
  await fs.writeFile(rowShot, fakePng);

  const badFilePath = path.join(tmpDir, 'unsupported.txt');
  await fs.writeFile(badFilePath, 'not a sheet', 'utf8');
  const csvPath = path.join(tmpDir, 'sample.csv');
  await fs.writeFile(
    csvPath,
    'Name,LinkedIn Profile URL,Connection Status,Personalized Message\nCSV Alice,https://www.linkedin.com/in/csv-alice/,Not Connected,Hi CSV Alice!\n',
    'utf8',
  );

  // Build 105 rows across all categories (eligible, prior-export, long note review, skipped, XSS-invalid url)
  const make105SheetRows = () => {
    const out = [];
    for (let i = 1; i <= 102; i += 1) {
      out.push({
        rowNumber: i + 1,
        Name: `Eligible User ${i}`,
        'LinkedIn Profile URL': `https://www.linkedin.com/in/eligible-user-${i}/`,
        'Connection Status': 'Not Connected',
        'Personalized Message': `Hi User ${i}, short opener!`,
      });
    }
    out.push({
      rowNumber: 104,
      Name: 'Prior User',
      'Previous list / outreach status': 'Matches prior 1,000 export',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/prior-user/',
      'Outreach status (editable)': 'Not contacted / verify prior status',
      'Suggested LinkedIn opener': 'Hi Prior!',
    });
    out.push({
      rowNumber: 105,
      Name: 'Long Note User',
      'LinkedIn URL': 'https://www.linkedin.com/in/long-note-user/',
      'Outreach status (editable)': 'Not contacted / verify prior status',
      'Suggested LinkedIn opener': 'X'.repeat(215),
    });
    out.push({
      rowNumber: 106,
      Name: 'Invalid Link User',
      'LinkedIn Profile URL': 'javascript:alert(1)',
      'Connection Status': 'Not Connected',
      'Personalized Message': 'Hi!',
    });
    return out;
  };

  let authCalls = 0;
  let mockSignedIn = false;
  let capturedLiveRunOpts = null;
  let syncCalls = 0;

  const server = createAppServer({
    port: 0,
    runsDir,
    authChecker: async () => mockSignedIn,
    authRunner: async ({ switchAccount }) => {
      authCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      mockSignedIn = !switchAccount;
      return { signedIn: mockSignedIn, browserName: 'Brave' };
    },
    googleSheetLoader: async (urlOrId) => ({
      source: 'gsheets-cli',
      spreadsheetId: urlOrId.trim(),
      sheetTitle: 'Prospects',
      headers: [
        'Name',
        'LinkedIn Profile URL',
        'Connection Status',
        'Personalized Message',
        'Connection Request Status',
      ],
      rows: make105SheetRows(),
    }),
    googleSheetSyncer: async ({ results }) => {
      syncCalls += 1;
      return {
        updatedCells: 1,
        updates: [{ rowNumber: results[0].rowNumber, range: "'Prospects'!C2", value: 'Skipped' }],
      };
    },
    batchRunner: async (_rows, opts) => {
      capturedLiveRunOpts = opts;
      opts.onProgress({ type: 'run_started', runId: 'audit-live', totalEligible: 1, dryRun: opts.dryRun });
      opts.onProgress({
        type: 'row_start',
        rowNumber: 2,
        name: 'Eligible User 1',
        profileUrl: 'https://www.linkedin.com/in/eligible-user-1/',
      });
      const proposal = {
        rowNumber: 2,
        name: 'Eligible User 1',
        company: 'AuditCo',
        title: 'VP People',
        profileUrl: 'https://www.linkedin.com/in/eligible-user-1/',
        personalizedMessage: 'Hi User 1, short opener!',
        actionStage: 'connect_without_note',
        dryRun: opts.dryRun,
        screenshotPath: approvalShot,
      };
      opts.onProgress({ type: 'approval_required', ...proposal });
      const decision = await opts.onApprovalRequired(proposal);
      assert.equal(decision, 'skip');

      const r2 = {
        rowNumber: 2,
        name: 'Eligible User 1',
        profileUrl: 'https://www.linkedin.com/in/eligible-user-1/',
        previousStatus: 'Not Connected',
        newStatus: 'Skipped',
        requestStatus: 'Skipped',
        screenshotPath: rowShot,
        note: 'Skipped during audit approval',
      };
      opts.onProgress({ type: 'row_done', result: r2 });

      const secIssue = {
        kind: 'security_check',
        reason: 'Mock verification audit',
        rowNumber: 3,
        name: 'Eligible User 2',
        screenshotPath: reviewShot,
      };
      opts.onProgress({ type: 'manual_review_required', ...secIssue });
      const reviewAction = await opts.onManualReviewRequired(secIssue);
      assert.equal(reviewAction, 'stop');

      const results = [r2];
      const summary = {
        dryRun: opts.dryRun,
        processed: 1,
        statusCounts: {
          sent: 0,
          sentWithoutNote: 0,
          messagesSent: 0,
          alreadyConnected: 0,
          alreadyPending: 0,
          skipped: 1,
          skippedPriorExport: 1,
          needsReview: 1,
          manualReviewRequired: 1,
          failed: 0,
          dryRunReady: 0,
          deferred: 0,
        },
        haltedReason: 'Stopped after security check',
      };
      opts.onProgress({ type: 'run_finished', runId: 'audit-live', summary, results });
      return { summary, results };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch(getHeadlessLaunchOptions());

  const consoleErrors = [];
  const pageErrors = [];
  const serverErrors = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Auth button toggle (Sign in -> Signed in -> Switch account)
    const signInBtn = page.locator('.session-box button');
    await signInBtn.click();
    await page.locator('.session-label:has-text("LinkedIn: Signed in")').waitFor({ state: 'visible' });
    await page.locator('.session-box button:has-text("Switch account")').waitFor({ state: 'visible' });
    await page.locator('.session-box button:has-text("Switch account")').click();
    await page.locator('.session-label:has-text("LinkedIn: Sign in needed")').waitFor({ state: 'visible' });
    assert.equal(authCalls, 2);

    // 2. Empty Google Sheet submit + unsupported file type banner
    await page.locator('button:has-text("Load Sheet")').click();
    await page.locator('.notice.error:has-text("Paste a Google Sheet URL first.")').waitFor({ state: 'visible' });
    await page.locator('input[type="file"]').setInputFiles(badFilePath);
    await page.locator('.notice.error:has-text("Unsupported file type")').waitFor({ state: 'visible' });

    // 3. CSV upload test + invalid link non-clickable span check, then load 105-row bare Google Sheet ID
    await page.locator('input[type="file"]').setInputFiles(csvPath);
    await page.locator('.person-name:has-text("CSV Alice")').waitFor({ state: 'visible' });

    const sheetInput = page.locator('input[placeholder*="spreadsheets/d/"]');
    await sheetInput.fill('1AuditSheetBareIdExample1234567890');
    await page.locator('button:has-text("Load Sheet")').click();
    await page.locator('button.filter-pill:has-text("Eligible (102)")').waitFor({ state: 'visible' });

    // 4. Filter pills & 105-row Pagination Prev / Next
    await page.locator('text=Showing 1–100 of 105').waitFor({ state: 'visible' });
    await page.locator('.pagination-controls button:has-text("Next")').click();
    await page.locator('text=Showing 101–105 of 105').waitFor({ state: 'visible' });
    // XSS/malformed URL renders safely as <span>, never clickable <a>
    assert.equal(await page.locator('a[href^="javascript:"]').count(), 0);
    await page.locator('.pagination-controls button:has-text("Prev")').click();
    await page.locator('text=Showing 1–100 of 105').waitFor({ state: 'visible' });

    for (const pillLabel of ['Prior Export (1)', 'Needs Review (1)', 'Skipped / Other (1)', 'Eligible (102)', 'All (105)']) {
      await page.locator(`button.filter-pill:has-text("${pillLabel}")`).click();
    }

    // 5. Mode switch Live -> Cancel confirm -> Accept confirm & mid-run UI lock
    await page.locator('#runMode').selectOption('live');
    await page.locator('button:has-text("Send Invites")').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#minDelaySec').inputValue(), '12');
    assert.equal(await page.locator('#maxDelaySec').inputValue(), '40');

    const fallbackCb = page.locator('label.checkbox-row:has-text("Send without a note") input[type="checkbox"]');
    await fallbackCb.uncheck();
    await fallbackCb.check();
    await page.locator('label.checkbox-row:has-text("Require manual approval") input[type="checkbox"]').check();

    // First click Dismisses confirm -> zero run started
    page.once('dialog', (d) => d.dismiss());
    await page.locator('button:has-text("Send Invites")').click();
    await page.locator('button:has-text("Send Invites")').waitFor({ state: 'visible' });
    assert.equal(capturedLiveRunOpts, null);

    // Second click Accepts confirm -> verify Sheet inputs & auth toggle disable mid-run!
    page.once('dialog', (d) => d.accept());
    await page.locator('button:has-text("Send Invites")').click();
    await page.locator('text=Approve Connect Without Note — Row #2: Eligible User 1').waitFor({ state: 'visible' });
    assert.equal(await page.locator('button:has-text("Load Sheet")').isDisabled(), true);
    assert.equal(await page.locator('button:has-text("Upload .xlsx / .csv")').isDisabled(), true);
    assert.equal(await page.locator('.session-box button').isDisabled(), true);

    // Reload mid-run during awaiting_approval -> /api/status restores approval prompt & Live config!
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('text=Approve Connect Without Note — Row #2: Eligible User 1').waitFor({ state: 'visible' });

    // View Modal Screenshot -> confirm PNG image loaded -> close via Escape
    await page.locator('button:has-text("View Modal Screenshot")').click();
    await page.locator('.modal-box img').waitFor({ state: 'visible' });
    assert.ok(await page.locator('.modal-box img').evaluate((img) => img.complete && img.naturalWidth > 0));
    await page.keyboard.press('Escape');
    await page.locator('.modal-box').waitFor({ state: 'hidden' });

    // Skip prospect -> inspect manualReview Screenshot via backdrop click -> Stop Run
    await page.locator('button:has-text("Skip Prospect")').click();
    await page.locator('text=Manual Review Required').waitFor({ state: 'visible' });
    await page.locator('button:has-text("View Screenshot")').click();
    await page.locator('.modal-box').waitFor({ state: 'visible' });
    await page.locator('.modal-backdrop').click({ position: { x: 5, y: 5 } });
    await page.locator('.modal-box').waitFor({ state: 'hidden' });
    await page.locator('button:has-text("Stop Run")').click();
    await page.locator('button:has-text("Send Invites")').waitFor({ state: 'visible' });

    // 6. Test table View preview image + Close button & Update Google Sheet button
    await page.locator('button:has-text("View preview image")').first().click();
    await page.locator('.modal-box button:has-text("Close")').click();
    await page.locator('.modal-box').waitFor({ state: 'hidden' });

    await page.locator('button:has-text("Update Google Sheet")').click();
    await page.locator('.notice.success:has-text("Updated 1 cell(s) in Google Sheets.")').waitFor({ state: 'visible' });
    await page.locator('span.badge:has-text("Sheet updated")').waitFor({ state: 'visible' });
    await page.locator('button:has-text("Update Google Sheet")').waitFor({ state: 'hidden' });
    assert.equal(syncCalls, 1);

    // 7. Mobile viewport responsiveness check (375x812 -> zero horizontal overflow)
    await page.setViewportSize({ width: 375, height: 812 });
    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    assert.equal(hasHorizontalOverflow, false);

    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(serverErrors, []);
  } finally {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Dashboard hides Update Google Sheet on Preview (even with Skipped row), renders 6-column grid on desktop, and surfaces auto-sync errors in Live mode (mocked)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'li-ui-sync-ux-'));
  let runIdx = 0;

  const server = createAppServer({
    port: 0,
    runsDir: tmpDir,
    authChecker: async () => true,
    sheetSyncStatus: () => ({
      configured: true,
      mode: 'service-account',
      clientEmail: 'sync-bot@demo.iam.gserviceaccount.com',
      error: null,
    }),
    googleSheetLoader: async () => ({
      source: 'gsheets-cli',
      spreadsheetId: '1SyncUxTestSheet1234567890',
      sheetTitle: 'Prospects',
      headers: [
        'Name',
        'LinkedIn Profile URL',
        'Connection Status',
        'Personalized Message',
        'Connection Request Status',
      ],
      rows: [
        {
          rowNumber: 2,
          Name: 'Skip Preview Row',
          'LinkedIn Profile URL': 'https://www.linkedin.com/in/skip-preview-row/',
          'Connection Status': 'Not Connected',
          'Personalized Message': 'Hi there!',
        },
      ],
    }),
    googleRowSyncer: async () => {
      throw new Error(
        formatGsheetsError({
          stderr:
            "Error: no credentials found: run 'gsheets auth login' to log in, or set GCLI_ACCESS_TOKEN",
        }),
      );
    },
    batchRunner: async (_rows, opts) => {
      runIdx += 1;
      opts.onProgress({ type: 'run_started', runId: `sync-ux-${runIdx}`, totalEligible: 1, dryRun: opts.dryRun });
      const result =
        runIdx === 1
          ? {
              rowNumber: 2,
              name: 'Skip Preview Row',
              profileUrl: 'https://www.linkedin.com/in/skip-preview-row/',
              previousStatus: 'Not Connected',
              newStatus: 'Skipped',
              requestStatus: 'Skipped',
              note: 'Email verification required by LinkedIn',
            }
          : {
              rowNumber: 2,
              name: 'Skip Preview Row',
              profileUrl: 'https://www.linkedin.com/in/skip-preview-row/',
              previousStatus: 'Not Connected',
              newStatus: 'Pending',
              requestStatus: 'Sent',
              note: 'Sent in live mode',
            };
      if (runIdx === 2 && opts.onRowProcessed) {
        try {
          await opts.onRowProcessed(result);
        } catch (err) {
          result.sheetSynced = false;
          result.sheetSyncError = err.message;
        }
      }
      const summary = {
        dryRun: opts.dryRun,
        processed: 1,
        statusCounts:
          runIdx === 1
            ? { sent: 0, skipped: 1 }
            : { sent: 1, skipped: 0 },
        haltedReason: null,
      };
      opts.onProgress({ type: 'row_done', result });
      opts.onProgress({ type: 'run_finished', runId: `sync-ux-${runIdx}`, summary, results: [result] });
      return { summary, results: [result] };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch(getHeadlessLaunchOptions());

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    await page.locator('input[placeholder*="spreadsheets/d/"]').fill('1SyncUxTestSheet1234567890');
    await page.locator('button:has-text("Load Sheet")').click();
    await page.locator('.person-name:has-text("Skip Preview Row")').waitFor({ state: 'visible' });
    await page.locator('text=Auto-sync ready').waitFor({ state: 'visible' });
    await page.locator('code:has-text("sync-bot@demo.iam.gserviceaccount.com")').waitFor({ state: 'visible' });

    // Confirm all 6 Run Automation fields sit on a single horizontal row on desktop
    const modeBox = await page.locator('#runMode').boundingBox();
    const actionMaxBox = await page.locator('#maxActionDelayMs').boundingBox();
    assert.ok(modeBox && actionMaxBox);
    assert.ok(Math.abs(modeBox.y - actionMaxBox.y) <= 2, 'Expected 6-column grid row on desktop');

    // Preview run with a Skipped row must NOT render Update Google Sheet button, but shows Download CSV
    await page.locator('button:has-text("Run Preview")').click();
    await page
      .locator('.notice.success:has-text("switch Mode to \\"Send invites (Live)\\"")')
      .waitFor({ state: 'visible' });
    assert.equal(await page.locator('button:has-text("Update Google Sheet")').count(), 0);
    await page.locator('a:has-text("Download CSV")').waitFor({ state: 'visible' });

    // Live run surfaces friendly gsheets auth failure and keeps Update Google Sheet available
    await page.locator('#runMode').selectOption('live');
    page.once('dialog', (d) => d.accept());
    await page.locator('button:has-text("Send Invites")').click();
    await page
      .locator('.notice.error:has-text("Google Sheet auto-update failed: Google Sheets write login is missing")')
      .waitFor({ state: 'visible' });
    await page.locator('button:has-text("Update Google Sheet")').waitFor({ state: 'visible' });
  } finally {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

