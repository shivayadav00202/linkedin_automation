import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSpreadsheetId,
  extractSheetGid,
  parseGsheetsReadAllOutput,
  loadGoogleSheet,
  columnIndexToLetter,
  planRowCellUpdates,
  syncResultsToGoogleSheet,
  escapeCellValue,
  formatGsheetsError,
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

test('supports manager Row-7 / Col-B prospect list headers, prepared status values, and writeBack=false guard', async () => {
  const managerMatrix = `--- Prospects ---
[
  ["", "Senior HR prospects banner"],
  [],
  [],
  [],
  [],
  [],
  ["", "ID", "Priority", "Person", "Title", "Company", "Loc", "Emp", "Sec", "Role", "Previous list / outreach status", "Apollo", "LinkedIn URL", "Angle", "Suggested LinkedIn opener", "Q", "Ind", "Kw", "Outreach status (editable)"],
  ["", "1234", "Review", "Alex", "CHRO", "Acme Corp", "", "", "", "", "Not in prior 1,000 export", "", "http://www.linkedin.com/in/alex-example", "", "Hi Alex", "", "", "", "Not contacted / verify prior status"]
]`;

  const parsed = parseGsheetsReadAllOutput(managerMatrix);
  assert.equal(parsed.headerRowNumber, 7);
  assert.equal(parsed.headers[18], 'Outreach status (editable)');
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].rowNumber, 8);
  assert.equal(parsed.rows[0].Person, 'Alex');

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: parsed.sheetTitle,
      headers: parsed.headers,
      item: { rowNumber: 8, newStatus: 'Pending', requestStatus: 'Sent' },
    }),
    [{ rowNumber: 8, range: "'Prospects'!S8", value: 'Pending' }],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: parsed.sheetTitle,
      headers: parsed.headers,
      item: { rowNumber: 8, newStatus: 'Accepted', requestStatus: 'Already Connected' },
    }),
    [{ rowNumber: 8, range: "'Prospects'!S8", value: 'Accepted' }],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: parsed.sheetTitle,
      headers: parsed.headers,
      item: { rowNumber: 8, newStatus: 'Failed', requestStatus: 'Failed' },
    }),
    [{ rowNumber: 8, range: "'Prospects'!S8", value: 'Failed' }],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: parsed.sheetTitle,
      headers: parsed.headers,
      item: {
        rowNumber: 11,
        newStatus: 'Skipped - Prior Export',
        requestStatus: 'Skipped - Prior Export',
        priorExportMatch: true,
        skippedBeforeVisit: true,
      },
      allowPriorExportWrite: true,
    }),
    [{ rowNumber: 11, range: "'Prospects'!S11", value: 'Skipped - Prior Export' }],
  );

  let writeCalls = 0;
  const guarded = await syncResultsToGoogleSheet({
    spreadsheetId: 'SHEET_123',
    sheetTitle: parsed.sheetTitle,
    headers: parsed.headers,
    writeBack: false,
    results: [{ rowNumber: 8, newStatus: 'Pending', requestStatus: 'Sent' }],
    cliRunner: async () => {
      writeCalls += 1;
      return 'should not execute';
    },
  });
  assert.equal(writeCalls, 0);
  assert.equal(guarded.skippedWriteBack, true);
  assert.equal(escapeCellValue('=SUM(A1:A2)'), "'=SUM(A1:A2)");
});

test('multi-tab gsheets output parses cleanly and respects gid or prefers Prospects tab', async () => {
  const multiTabStdout = `--- Company review ---
[
  ["", "Company", "Prospects"],
  ["", "Acme Corp", "2"]
]
--- Prospects ---
[
  ["", "Senior banner"],
  [],
  [],
  [],
  [],
  [],
  ["", "ID", "Person", "LinkedIn URL", "Outreach status (editable)", "Suggested LinkedIn opener"],
  ["", "1234", "Alex", "http://www.linkedin.com/in/alex-example", "Not contacted / verify prior status", "Hi Alex"]
]`;

  const parsedDefault = parseGsheetsReadAllOutput(multiTabStdout);
  assert.equal(parsedDefault.sheetTitle, 'Prospects');
  assert.deepEqual(parsedDefault.availableSheets, ['Company review', 'Prospects']);
  assert.equal(parsedDefault.rows.length, 1);
  assert.equal(parsedDefault.rows[0].rowNumber, 8);

  const loadedByGid = await loadGoogleSheet(
    'https://docs.google.com/spreadsheets/d/1AbCDeFgHiJkLmNoPqRsTuVwXyZ0123456789Example/edit#gid=111',
    {
      cliRunner: async (args) => {
        if (args[1] === 'read-all') return multiTabStdout;
        if (args[1] === 'list-sheets') {
          return JSON.stringify([
            { id: 111, title: 'Company review' },
            { id: 222, title: 'Prospects' },
          ]);
        }
        throw new Error(`Unexpected args: ${args.join(' ')}`);
      },
    },
  );
  assert.equal(loadedByGid.sheetTitle, 'Company review');
  assert.equal(loadedByGid.rows[0].Company, 'Acme Corp');
});

test('planRowCellUpdates skips Dry Run fallback/DM previews and tracks Pending - No Note and Message Sent cleanly', () => {
  const headers = [
    'Name',
    'LinkedIn Profile URL',
    'Connection Status',
    'Personalized Message',
    'Connection Request Status',
    'Follow-up Status',
  ];

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: { rowNumber: 3, newStatus: 'Not Connected', requestStatus: 'Dry Run - Ready (No Note)' },
    }),
    [],
  );
  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: { rowNumber: 3, newStatus: 'Accepted - Follow-up Needed', requestStatus: 'Dry Run - DM Ready' },
    }),
    [],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: {
        rowNumber: 4,
        newStatus: 'Pending - No Note',
        requestStatus: 'Sent (No Note)',
        followUpStatus: 'Awaiting Acceptance',
      },
    }),
    [
      { rowNumber: 4, range: "'Tracker'!C4", value: 'Pending - No Note' },
      { rowNumber: 4, range: "'Tracker'!E4", value: 'Sent (No Note)' },
      { rowNumber: 4, range: "'Tracker'!F4", value: 'Awaiting Acceptance' },
    ],
  );

  assert.deepEqual(
    planRowCellUpdates({
      sheetTitle: 'Tracker',
      headers,
      item: {
        rowNumber: 4,
        newStatus: 'Message Sent',
        requestStatus: 'Message Sent',
        followUpStatus: 'Message Sent',
      },
    }),
    [
      { rowNumber: 4, range: "'Tracker'!C4", value: 'Message Sent' },
      { rowNumber: 4, range: "'Tracker'!E4", value: 'Message Sent' },
      { rowNumber: 4, range: "'Tracker'!F4", value: 'Message Sent' },
    ],
  );

  // Formula-injection escaping covers =, +, -, and @
  assert.equal(escapeCellValue('-10'), "'-10");
  assert.equal(escapeCellValue('@mention'), "'@mention");
  assert.equal(escapeCellValue('=HYPERLINK("a","b")'), "'=HYPERLINK(\"a\"\\,\"b\")");
});

test('syncResultsToGoogleSheet marks synced rows incrementally so retries skip already-updated rows', async () => {
  const calls = [];
  let failOnceOnRow3 = true;
  const mockCli = async (args) => {
    calls.push(args);
    if (failOnceOnRow3 && args[3].includes('3')) {
      failOnceOnRow3 = false;
      throw new Error('Transient error on row 3');
    }
    return 'Wrote 1 rows.';
  };

  const results = [
    { rowNumber: 2, newStatus: 'Pending', requestStatus: 'Sent' },
    { rowNumber: 3, newStatus: 'Pending', requestStatus: 'Sent' },
  ];

  await assert.rejects(
    syncResultsToGoogleSheet({
      spreadsheetId: 'SHEET_123',
      sheetTitle: 'Tracker',
      headers: ['Name', 'LinkedIn Profile URL', 'Connection Status', 'Personalized Message', 'Connection Request Status'],
      results,
      cliRunner: mockCli,
    }),
    /Transient error on row 3/,
  );

  assert.equal(results[0].sheetSynced, true);
  assert.equal(results[1].sheetSynced, undefined);

  calls.length = 0;
  const retry = await syncResultsToGoogleSheet({
    spreadsheetId: 'SHEET_123',
    sheetTitle: 'Tracker',
    headers: ['Name', 'LinkedIn Profile URL', 'Connection Status', 'Personalized Message', 'Connection Request Status'],
    results,
    cliRunner: mockCli,
  });

  assert.equal(retry.updatedCells, 2);
  assert.equal(results[1].sheetSynced, true);
  assert.deepEqual(calls, [
    ['mutate', 'write', 'SHEET_123', "'Tracker'!C3", 'Pending'],
    ['mutate', 'write', 'SHEET_123', "'Tracker'!E3", 'Sent'],
  ]);

  assert.match(
    formatGsheetsError({
      stderr: 'Error: googleapi: Error 429: Quota exceeded\nUsage:\n  gsheets readonly read-all',
    }),
    /Google Sheets API rate limit reached \(429\)/i,
  );
  assert.equal(
    formatGsheetsError({
      stderr: 'Error: permission denied\nUsage:\n  gsheets readonly read-all [flags]',
    }),
    'Error: permission denied',
  );
});

