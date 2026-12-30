import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../src/config.js';
import { createAppServer } from '../src/server.js';
import { buildSampleProspectWorkbook } from './fixtures/sample-workbook.js';

test('HTTP API server handles status, CSV import, validation errors, screenshot security, and 0-eligible dry runs', async () => {
  const server = createAppServer({ port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tempShotDir = path.join(DEFAULT_CONFIG.runsDir, 'screenshots', 'server-test');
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

    // 2. Invalid JSON returns 400
    const badJson = await fetch(`${baseUrl}/api/sheets/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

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
  } finally {
    await fs.rm(tempShotDir, { recursive: true, force: true }).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
});

