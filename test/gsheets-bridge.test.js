import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSpreadsheetId,
  extractSheetGid,
  parseGsheetsReadAllOutput,
  columnIndexToLetter,
  planRowCellUpdates,
  syncResultsToGoogleSheet,
  escapeCellValue,
} from '../src/gsheets-bridge.js';

test('extractSpreadsheetId parses standard Google Sheets URLs and bare IDs', () => {
  assert.equal(
    extractSpreadsheetId(
      'https://docs.google.com/spreadsheets/d/1AbCDeFgHiJkLmNoPqRsTuVwXyZ0123456789Example/edit?usp=sharing',
    ),
    '1AbCDeFgHiJkLmNoPqRsTuVwXyZ0123456789Example',
  );
  assert.equal(
    extractSpreadsheetId('1AbCDeFgHiJkLmNoPqRsTuVwXyZ0123456789Example'),
    '1AbCDeFgHiJkLmNoPqRsTuVwXyZ0123456789Example',
  );
  assert.throws(() => extractSpreadsheetId('https://example.com/not-a-sheet'));
});

test('parseGsheetsReadAllOutput parses gsheets CLI sheet header + JSON matrix', () => {
  const sample = `--- linkedin_connection_tracker_clean ---
[
  ["Name", "LinkedIn Profile URL", "Connection Status", "Personalized Message", "Connection Request Status"],
  ["Alex", "https://www.linkedin.com/in/alex/", "Not checked", "Hi Alex!", "Not Sent"],
  ["", "", "", "", ""]
]`;

  const parsed = parseGsheetsReadAllOutput(sample);
  assert.equal(parsed.sheetTitle, 'linkedin_connection_tracker_clean');
  assert.equal(parsed.headers.length, 5);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].rowNumber, 2);
  assert.equal(parsed.rows[0].Name, 'Alex');
});

test('columnIndexToLetter converts 0-based indices to A1 columns', () => {
  assert.equal(columnIndexToLetter(0), 'A');
  assert.equal(columnIndexToLetter(2), 'C');
  assert.equal(columnIndexToLetter(4), 'E');
  assert.equal(columnIndexToLetter(26), 'AA');
});

test('planRowCellUpdates targets exact status cells and skips deferred or pre-skipped rows', () => {
  const headers = [
    'Name',
    'LinkedIn Profile URL',
    'Connection Status',
    'Personalized Message',
    'Connection Request Status',
  ];

  const sentWrites = planRowCellUpdates({
    sheetTitle: 'Tracker',
    headers,
    item: { rowNumber: 4, newStatus: 'Pending', requestStatus: 'Sent' },
  });
  assert.deepEqual(sentWrites, [
    { rowNumber: 4, range: "'Tracker'!C4", value: 'Pending' },
    { rowNumber: 4, range: "'Tracker'!E4", value: 'Sent' },
  ]);

  const defaultTabWrites = planRowCellUpdates({
    sheetTitle: null,
    headers,
    item: { rowNumber: 5, newStatus: 'Pending', requestStatus: 'Sent' },
  });
  assert.deepEqual(defaultTabWrites, [
    { rowNumber: 5, range: 'C5', value: 'Pending' },
    { rowNumber: 5, range: 'E5', value: 'Sent' },
  ]);

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: { rowNumber: 5, newStatus: 'Not Connected', deferred: true },
    }),
    [],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: { rowNumber: 2, newStatus: 'Pending', skippedBeforeVisit: true },
    }),
    [],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: { rowNumber: 6, newStatus: 'Not Connected', requestStatus: 'Dry Run - Ready' },
    }),
    [],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: { rowNumber: 7, newStatus: 'Pending', requestStatus: 'Sent', sheetSynced: true },
    }),
    [],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: { rowNumber: 8, newStatus: 'Error', requestStatus: 'Error' },
    }),
    [{ rowNumber: 8, range: "'Tracker'!E8", value: 'Error' }],
  );

  assert.equal(
    extractSheetGid('https://docs.google.com/spreadsheets/d/ABC123456789012345678/edit#gid=98765'),
    '98765',
  );
  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: "Team's Outreach",
      headers,
      item: { rowNumber: 3, newStatus: 'Pending', requestStatus: 'Sent' },
    }),
    [
      { rowNumber: 3, range: "'Team''s Outreach'!C3", value: 'Pending' },
      { rowNumber: 3, range: "'Team''s Outreach'!E3", value: 'Sent' },
    ],
  );

  // 3-column sheet fallback when Connection Request Status column is absent
  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Sheet1',
      headers: ['LinkedIn Profile URL', 'Connection Status', 'Personalized Message'],
      item: { rowNumber: 4, newStatus: 'Not Connected', requestStatus: 'Skipped' },
    }),
    [{ rowNumber: 4, range: "'Sheet1'!B4", value: 'Skipped' }],
  );
});

test('syncResultsToGoogleSheet calls cliRunner with escaped values for processed rows only', async () => {
  const calls = [];
  const mockCli = async (args) => {
    calls.push(args);
    return 'Wrote 1 rows.';
  };

  const out = await syncResultsToGoogleSheet({
    spreadsheetId: 'SHEET_123',
    sheetTitle: 'linkedin_connection_tracker_clean',
    headers: ['Name', 'LinkedIn Profile URL', 'Connection Status', 'Personalized Message', 'Connection Request Status'],
    results: [
      { rowNumber: 2, newStatus: 'Pending', requestStatus: 'Sent', skippedBeforeVisit: true },
      { rowNumber: 4, newStatus: 'Pending', requestStatus: 'Sent' },
    ],
    cliRunner: mockCli,
  });

  assert.equal(out.updatedCells, 2);
  assert.deepEqual(calls, [
    ['mutate', 'write', 'SHEET_123', "'linkedin_connection_tracker_clean'!C4", 'Pending'],
    ['mutate', 'write', 'SHEET_123', "'linkedin_connection_tracker_clean'!E4", 'Sent'],
  ]);
  assert.equal(escapeCellValue('OK, line1\nline2|x'), 'OK\\, line1 line2 x');
});

