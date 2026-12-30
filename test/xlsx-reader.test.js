import test from 'node:test';
import assert from 'node:assert/strict';
import { columnLettersToIndex, parseXlsxBuffer } from '../src/xlsx-reader.js';
import { buildSampleProspectWorkbook } from './fixtures/sample-workbook.js';

test('columnLettersToIndex maps Excel columns accurately', () => {
  assert.equal(columnLettersToIndex('A'), 0);
  assert.equal(columnLettersToIndex('B'), 1);
  assert.equal(columnLettersToIndex('M'), 12);
  assert.equal(columnLettersToIndex('S'), 18);
  assert.equal(columnLettersToIndex('AA'), 26);
});

test('parseXlsxBuffer auto-selects Prospects tab, skips title rows, preserves column positions, and decodes XML entities', () => {
  const xlsx = buildSampleProspectWorkbook();
  const parsed = parseXlsxBuffer(xlsx);

  assert.equal(parsed.sheetTitle, 'Prospects');
  assert.deepEqual(parsed.availableSheets, ['Company review', 'Prospects']);
  assert.equal(parsed.headerRowNumber, 7);
  assert.equal(parsed.headers[0], '');
  assert.equal(parsed.headers[12], 'LinkedIn URL');
  assert.equal(parsed.headers[18], 'Outreach status (editable)');

  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].rowNumber, 8);
  assert.equal(parsed.rows[0].ID, '1234');
  assert.equal(parsed.rows[0].Person, 'Alex Rivera');
  assert.equal(parsed.rows[0]['Suggested LinkedIn opener'], 'Hi Alex & team, quick note.');

  assert.equal(parsed.rows[1].rowNumber, 9);
  assert.equal(parsed.rows[1]['Previous list / outreach status'], 'Matches prior 1,000 export');
  assert.equal(parsed.rows[1]['Suggested LinkedIn opener'], 'Hi Jordan & congrats!');
});
