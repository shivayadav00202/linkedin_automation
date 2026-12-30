import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCsv, loadInputRows, writeRunArtifacts } from '../src/sheets-io.js';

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
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

