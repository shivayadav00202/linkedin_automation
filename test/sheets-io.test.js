import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseCsv,
  parseCsvTable,
  loadInputSource,
  loadInputRows,
  writeRunArtifacts,
  serializeResultsToCsv,
} from '../src/sheets-io.js';
import { buildSampleProspectWorkbook } from './fixtures/sample-workbook.js';

test('parseCsv handles quoted fields with commas, escaped quotes, and multiline notes', () => {
  const csv = [
    'LinkedIn Profile URL,Connection Status,Personalized Message',
    'https://www.linkedin.com/in/jane-doe/,Not Connected,"Hi Jane, loved your ""AI Agents"" post!"',
    'https://www.linkedin.com/in/john-smith/,Pending,"Line 1\nLine 2"',
  ].join('\n');

  const rows = parseCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].rowNumber, 2);
  assert.equal(rows[0]['Personalized Message'], 'Hi Jane, loved your "AI Agents" post!');
  assert.equal(rows[1].rowNumber, 3);
  assert.equal(rows[1]['Personalized Message'], 'Line 1\nLine 2');
});

test('loadInputRows and writeRunArtifacts round-trip JSON inputs and run results', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'li-sheets-io-'));
  try {
    const inputPath = path.join(tmpDir, 'batch.json');
    await fs.writeFile(
      inputPath,
      JSON.stringify([
        {
          rowNumber: 2,
          'LinkedIn Profile URL': 'https://www.linkedin.com/in/test-user/',
          'Connection Status': 'Not Connected',
          'Personalized Message': 'Hello!',
        },
      ]),
      'utf8',
    );

    const rows = await loadInputRows(inputPath);
    assert.equal(rows.length, 1);

    const runsDir = path.join(tmpDir, 'runs');
    const artifacts = await writeRunArtifacts(
      runsDir,
      'test-run',
      [{ rowNumber: 2, newStatus: 'Dry Run - Ready' }],
      { dryRun: true, processed: 1 },
    );

    const latest = JSON.parse(await fs.readFile(artifacts.latestPath, 'utf8'));
    assert.equal(latest.dryRun, true);
    assert.equal(latest.results[0].newStatus, 'Dry Run - Ready');

    const xlsxPath = path.join(tmpDir, 'prospects.xlsx');
    await fs.writeFile(xlsxPath, buildSampleProspectWorkbook());
    const xlsxLoaded = await loadInputSource(xlsxPath);
    assert.equal(xlsxLoaded.source, 'local-xlsx');
    assert.equal(xlsxLoaded.sheetTitle, 'Prospects');
    assert.equal(xlsxLoaded.headerRowNumber, 7);
    assert.equal(xlsxLoaded.rows.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseCsvTable detects offset Row-7 headers with leading blank column A', () => {
  const csv = [
    ',Senior HR banner',
    '',
    ',ID,Person,LinkedIn URL,Outreach status (editable),Suggested LinkedIn opener',
    ',1234,Alex,http://www.linkedin.com/in/alex-example,Not contacted / verify prior status,"Hi Alex!"',
  ].join('\n');

  const table = parseCsvTable(csv);
  assert.equal(table.headerRowNumber, 3);
  assert.equal(table.headers[0], '');
  assert.equal(table.headers[3], 'LinkedIn URL');
  assert.equal(table.rows.length, 1);
  assert.equal(table.rows[0].rowNumber, 4);
  assert.equal(table.rows[0].Person, 'Alex');

  const bomCsv = '\uFEFFPerson,LinkedIn URL,Outreach status (editable),Suggested LinkedIn opener\nAlex,http://www.linkedin.com/in/alex-example,Not Connected,Hi';
  const bomTable = parseCsvTable(bomCsv);
  assert.equal(bomTable.headers[0], 'Person');
  assert.equal(bomTable.rows[0].Person, 'Alex');
});

test('serializeResultsToCsv outputs quoted RFC-4180 CSV with formula-injection neutralization', () => {
  const csv = serializeResultsToCsv([
    {
      rowNumber: 8,
      name: 'Alice, Jr.',
      company: 'Acme "Tech"',
      title: 'Head of Talent',
      profileUrl: 'https://www.linkedin.com/in/alice/',
      newStatus: 'Pending',
      requestStatus: 'Sent',
      followUpStatus: 'Not Required',
      note: '=SUM(1,2)',
      updatedAt: '2027-01-01T20:18:52.458Z',
    },
  ]);

  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Row,Name,Company,Title,Profile URL,/);
  assert.match(lines[1], /^8,"Alice, Jr\.","Acme ""Tech""",Head of Talent,/);
  assert.match(lines[1], /"'=SUM\(1,2\)"/);
});

