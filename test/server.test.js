import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../src/server.js';
import { buildSampleProspectWorkbook } from './fixtures/sample-workbook.js';

test('HTTP API server handles status, CSV import, validation errors, screenshot security, and 0-eligible dry runs', async () => {
  const tmpRunsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'li-server-test-'));
  const server = createAppServer({ port: 0, runsDir: tmpRunsDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tempShotDir = path.join(tmpRunsDir, 'screenshots', 'server-test');
  const tempShot = path.join(tempShotDir, 'sample.png');

  try {
    // 1. Static React HTML + status endpoint
    const home = await fetch(`${baseUrl}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.equal(html.includes('id="root"'), true);

    const status = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(typeof status.authReady, 'boolean');
    assert.ok(['Brave', 'Chrome', 'Custom Browser'].includes(status.browserName));

    // 2. Invalid JSON / missing sheet URL / empty CSV / invalid .xlsx return 400
    const badJson = await fetch(`${baseUrl}/api/sheets/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

    const emptySheetUrl = await fetch(`${baseUrl}/api/sheets/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '   ' }),
    });
    assert.equal(emptySheetUrl.status, 400);

    const emptyCsv = await fetch(`${baseUrl}/api/sheets/import-csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csvText: 'Name,LinkedIn Profile URL\n' }),
    });
    assert.equal(emptyCsv.status, 400);

    const badXlsx = await fetch(`${baseUrl}/api/sheets/import-xlsx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'bad.xlsx', base64: 'bm90LWEtemlw' }),
    });
    assert.equal(badXlsx.status, 400);

    // 3. Running before loading sheet returns 400
    const runEmpty = await fetch(`${baseUrl}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(runEmpty.status, 400);

    // 4. CSV import loads & deduplicates rows
    const csvRes = await fetch(`${baseUrl}/api/sheets/import-csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csvText: [
          'Name,LinkedIn Profile URL,Connection Status,Personalized Message,Connection Request Status',
          'Alice,https://www.linkedin.com/in/alice/,Pending,"Hi Alice!",Sent',
          'Alice Dup,https://www.linkedin.com/in/alice/?trk=x,Not checked,"Dup",Not Sent',
        ].join('\n'),
      }),
    });
    assert.equal(csvRes.status, 200);
    const loaded = await csvRes.json();
    assert.equal(loaded.preview.total, 2);
    assert.equal(loaded.preview.eligible, 0);

    // 5. Screenshot endpoint rejects path traversal and serves valid PNG inside runs/ (even with lowercase drive letter on Windows)
    const traversal = await fetch(
      `${baseUrl}/api/screenshot?path=${encodeURIComponent(path.resolve('package.json'))}`,
    );
    assert.equal(traversal.status, 403);

    await fs.mkdir(tempShotDir, { recursive: true });
    await fs.writeFile(tempShot, Buffer.from([137, 80, 78, 71]));
    const lowerDriveShot =
      process.platform === 'win32'
        ? tempShot[0].toLowerCase() + tempShot.slice(1)
        : tempShot;
    const okShot = await fetch(
      `${baseUrl}/api/screenshot?path=${encodeURIComponent(lowerDriveShot)}`,
    );
    assert.equal(okShot.status, 200);

    const missingShot = await fetch(
      `${baseUrl}/api/screenshot?path=${encodeURIComponent(path.join(tempShotDir, 'missing.png'))}`,
    );
    assert.equal(missingShot.status, 404);

    // 6. Run with 0 eligible rows finishes cleanly
    const runRes = await fetch(`${baseUrl}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(runRes.status, 202);
    await new Promise((r) => setTimeout(r, 300));
    const afterStatus = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(afterStatus.running, false);
    assert.equal(afterStatus.lastRun?.summary?.processed, 0);

    // 7. Read-only .xlsx import endpoint parses Prospect workbook with Row-7 headers cleanly
    const xlsxRes = await fetch(`${baseUrl}/api/sheets/import-xlsx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'prospects.xlsx',
        base64: buildSampleProspectWorkbook().toString('base64'),
        maxNoteLength: 200,
      }),
    });
    assert.equal(xlsxRes.status, 200);
    const xlsxLoaded = await xlsxRes.json();
    assert.equal(xlsxLoaded.readOnly, true);
    assert.equal(xlsxLoaded.sheetTitle, 'Prospects');
    assert.equal(xlsxLoaded.preview.total, 2);
    assert.equal(xlsxLoaded.preview.eligible, 1);
    assert.equal(xlsxLoaded.preview.skippedPriorExport, 1);

    // 8. Empty header-only CSV returns 400 cleanly; /api/sheets/sync rejects when no sheet ID is present
    const noSheetSync = await fetch(`${baseUrl}/api/sheets/sync`, { method: 'POST' });
    assert.equal(noSheetSync.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpRunsDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('HTTP server enforces batch caps, live delay floors, pause/resume, manual approval, and security review resume controls (mocked)', async () => {
  let capturedConfig = null;
  let capturedDecision = null;
  let capturedReviewAction = null;

  const mockBatchRunner = async (rows, opts) => {
    capturedConfig = opts;
    opts.onProgress({ type: 'run_started', runId: 'mock-run', totalEligible: 1, dryRun: opts.dryRun });
    opts.onProgress({ type: 'row_start', rowNumber: 2, name: 'Mock Person', profileUrl: rows[0]['LinkedIn Profile URL'] });

    // Hold briefly to let /api/pause -> /api/resume exercise waitWhilePaused
    await new Promise((r) => setTimeout(r, 80));
    const pauseOutcome = await opts.waitWhilePaused();
    assert.equal(pauseOutcome, 'resume');

    // Trigger manual approval gate
    opts.onProgress({
      type: 'approval_required',
      rowNumber: 2,
      name: 'Mock Person',
      profileUrl: rows[0]['LinkedIn Profile URL'],
      personalizedMessage: rows[0]['Personalized Message'],
      dryRun: opts.dryRun,
    });
    capturedDecision = await opts.onApprovalRequired({
      rowNumber: 2,
      name: 'Mock Person',
      profileUrl: rows[0]['LinkedIn Profile URL'],
      personalizedMessage: rows[0]['Personalized Message'],
      dryRun: opts.dryRun,
    });
    if (opts.shouldStop?.() || capturedDecision === 'stop') {
      const stoppedSummary = { dryRun: opts.dryRun, processed: 0, haltedReason: 'Stopped by user' };
      opts.onProgress({ type: 'run_finished', runId: 'mock-run', summary: stoppedSummary, results: [] });
      return { summary: stoppedSummary, results: [] };
    }

    // Trigger security review gate
    opts.onProgress({
      type: 'manual_review_required',
      kind: 'security_check',
      reason: 'Mock security verification',
      rowNumber: 2,
    });
    capturedReviewAction = await opts.onManualReviewRequired({
      kind: 'security_check',
      reason: 'Mock security verification',
      rowNumber: 2,
    });

    const results = [
      {
        rowNumber: 2,
        name: 'Mock Person',
        profileUrl: rows[0]['LinkedIn Profile URL'],
        previousStatus: 'Not Connected',
        newStatus: 'Pending',
        requestStatus: 'Sent',
        note: 'Mock approved & sent',
      },
    ];
    const summary = {
      dryRun: opts.dryRun,
      processed: 1,
      statusCounts: { sent: 1 },
      haltedReason: null,
    };
    opts.onProgress({ type: 'row_done', result: results[0] });
    opts.onProgress({ type: 'run_finished', runId: 'mock-run', summary, results });
    return { summary, results };
  };

  const server = createAppServer({ port: 0, batchRunner: mockBatchRunner });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${baseUrl}/api/sheets/import-csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csvText: 'Name,LinkedIn Profile URL,Connection Status,Personalized Message\nMock Person,https://www.linkedin.com/in/mock-person/,Not Connected,Hi Mock!',
      }),
    });

    // Live run with extreme requested values clamps maxPerRun <= 20 and minDelayMs >= 10_000
    const startRes = await fetch(`${baseUrl}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: false,
        requireApproval: true,
        maxPerRun: 99,
        minDelaySec: 1,
        maxDelaySec: 2,
      }),
    });
    assert.equal(startRes.status, 202);

    const pauseRes = await fetch(`${baseUrl}/api/pause`, { method: 'POST' });
    assert.equal(pauseRes.status, 200);
    await new Promise((r) => setTimeout(r, 110));

    let st = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(st.paused, true);
    assert.equal(st.runStatus, 'paused');

    const resumeRes = await fetch(`${baseUrl}/api/resume`, { method: 'POST' });
    assert.equal(resumeRes.status, 200);
    await new Promise((r) => setTimeout(r, 40));

    st = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(st.runStatus, 'awaiting_approval');
    assert.equal(st.pendingApproval?.rowNumber, 2);

    const approveRes = await fetch(`${baseUrl}/api/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(approveRes.status, 200);
    await new Promise((r) => setTimeout(r, 40));

    st = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(st.runStatus, 'manual_review');
    assert.equal(st.manualReview?.kind, 'security_check');

    const reviewResumeRes = await fetch(`${baseUrl}/api/resume`, { method: 'POST' });
    assert.equal(reviewResumeRes.status, 200);
    await new Promise((r) => setTimeout(r, 50));

    st = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(st.running, false);
    assert.equal(st.runStatus, 'idle');
    assert.equal(capturedConfig.maxPerRun, 20);
    assert.equal(capturedConfig.minDelayMs, 10_000);
    assert.equal(capturedConfig.minActionDelayMs, 500);
    assert.equal(capturedConfig.maxActionDelayMs, 1800);
    assert.equal(capturedDecision, 'approve');
    assert.equal(capturedReviewAction, 'resume');

    // Verify NaN/string timing inputs fall back safely via clampNumber and invalid /api/approve returns 400
    await fetch(`${baseUrl}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: true,
        requireApproval: true,
        minDelaySec: 'abc',
        maxDelaySec: '',
        minActionDelayMs: 900,
        maxActionDelayMs: 300,
      }),
    });
    await fetch(`${baseUrl}/api/pause`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 120));
    await fetch(`${baseUrl}/api/resume`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 40));

    const badApprove = await fetch(`${baseUrl}/api/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'invalid-action' }),
    });
    assert.equal(badApprove.status, 400);

    const stopApprove = await fetch(`${baseUrl}/api/stop`, { method: 'POST' });
    assert.equal(stopApprove.status, 200);
    await new Promise((r) => setTimeout(r, 60));
    const finalStatus = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(finalStatus.running, false);
    assert.equal(capturedDecision, 'stop');
    assert.equal(capturedConfig.minDelayMs, 2_000);
    assert.equal(capturedConfig.maxDelayMs, 7_000);
    assert.equal(capturedConfig.minActionDelayMs, 900);
    assert.equal(capturedConfig.maxActionDelayMs, 900);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

