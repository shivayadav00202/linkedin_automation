import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeProfileUrl,
  normalizeStatus,
  checkEligibility,
  validatePersonalizedMessage,
  validateRow,
  validateAndDedupeRows,
  summarizeValidationReport,
} from '../src/validation.js';
import { STATUS } from '../src/config.js';

test('normalizeProfileUrl strips tracking query params and normalizes trailing slash', () => {
  const res = normalizeProfileUrl('linkedin.com/in/jane-doe?trk=public_profile');
  assert.equal(res.valid, true);
  assert.equal(res.normalizedUrl, 'https://www.linkedin.com/in/jane-doe/');
});

test('normalizeProfileUrl rejects company pages and non-LinkedIn URLs', () => {
  assert.equal(normalizeProfileUrl('https://www.linkedin.com/company/openai/').valid, false);
  assert.equal(normalizeProfileUrl('https://example.com/in/jane-doe').valid, false);
  assert.equal(normalizeProfileUrl('').valid, false);
});

test('normalizeStatus and checkEligibility handle Accepted, Pending, and Not Connected', () => {
  assert.equal(normalizeStatus('connected'), STATUS.ACCEPTED);
  assert.equal(normalizeStatus('Already Connected'), STATUS.ACCEPTED);
  assert.equal(normalizeStatus('Already Pending'), STATUS.PENDING);
  assert.equal(normalizeStatus('Not checked'), STATUS.NOT_CONNECTED);
  assert.equal(normalizeStatus(''), STATUS.NOT_CONNECTED);

  assert.equal(checkEligibility('Accepted').eligible, false);
  assert.equal(checkEligibility('Pending').eligible, false);
  assert.equal(checkEligibility('Not Connected').eligible, true);
  assert.equal(checkEligibility('Not checked').eligible, true);
  assert.equal(checkEligibility('').eligible, true);
});

test('validatePersonalizedMessage enforces length and non-empty rules', () => {
  assert.equal(validatePersonalizedMessage('   ').valid, false);
  const longMsg = 'a'.repeat(301);
  assert.equal(validatePersonalizedMessage(longMsg, { maxNoteLength: 300 }).valid, false);
  assert.equal(validatePersonalizedMessage('Hi there!', { maxNoteLength: 300 }).valid, true);
});

test('validateRow validates both Google Sheet column names and camelCase keys', () => {
  const eligible = validateRow(
    {
      rowNumber: 5,
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/alex-chen?miniProfileUrn=123',
      'Connection Status': 'Not Connected',
      'Personalized Message': 'Hi Alex, great talk yesterday!',
    },
    0,
  );
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.rowNumber, 5);
  assert.equal(eligible.profileUrl, 'https://www.linkedin.com/in/alex-chen/');

  const skipped = validateRow(
    {
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/sam-lee/',
      'Connection Status': 'Pending',
      'Personalized Message': 'Hello!',
    },
    1,
  );
  assert.equal(skipped.eligible, false);
  assert.equal(skipped.valid, true);
  assert.equal(skipped.rowNumber, 3);

  const skippedByReqStatus = validateRow(
    {
      rowNumber: 4,
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/taylor-chen/',
      'Connection Status': 'Not checked',
      'Connection Request Status': 'Skipped',
      'Personalized Message': 'Hi Taylor!',
    },
    2,
  );
  assert.equal(skippedByReqStatus.eligible, false);
  assert.equal(skippedByReqStatus.valid, true);

  const retryErrorRow = validateRow(
    {
      rowNumber: 5,
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/retry-user/',
      'Connection Status': 'Not Connected',
      'Connection Request Status': 'Error',
      'Personalized Message': 'Hi again!',
    },
    3,
  );
  assert.equal(retryErrorRow.eligible, true);
  assert.equal(retryErrorRow.valid, true);
});

test('validateAndDedupeRows prevents duplicate requests to the same canonical profile URL', () => {
  const rows = [
    {
      rowNumber: 2,
      Name: 'Alice',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/alice-smith/?trk=feed',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Alice!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 3,
      Name: 'Alice Duplicate',
      'LinkedIn Profile URL': 'linkedin.com/in/alice-smith',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Alice again!',
      'Connection Request Status': 'Not Sent',
    },
  ];

  const report = validateAndDedupeRows(rows, { maxNoteLength: 200 });
  assert.equal(report[0].eligible, true);
  assert.equal(report[1].eligible, false);
  assert.equal(report[1].isDuplicate, true);
  assert.match(report[1].skipReason, /Duplicate profile URL.*row #2/);
});

test('supports manager prospect list columns, prior-export skip, long-note review flagging, and status values', () => {
  assert.equal(normalizeStatus('Not contacted / verify prior status'), STATUS.NOT_CONNECTED);
  assert.equal(normalizeStatus('Pending'), STATUS.PENDING);
  assert.equal(normalizeStatus('Accepted'), STATUS.ACCEPTED);
  assert.equal(normalizeStatus('Skipped - Prior Export'), STATUS.SKIPPED_PRIOR_EXPORT);
  assert.equal(normalizeStatus('Failed'), STATUS.FAILED);

  assert.equal(checkEligibility('Not contacted / verify prior status').eligible, true);
  assert.equal(checkEligibility('Skipped - Prior Export').eligible, false);
  assert.equal(checkEligibility('Failed').eligible, false);

  const longNote = `Hi Sam, curious how ${'A'.repeat(185)}`;
  assert.equal(longNote.length > 200, true);

  const rows = [
    {
      rowNumber: 8,
      ID: '1234',
      Person: 'Alex Rivera',
      Company: 'Acme Corp',
      'Current title (Apollo)': 'Head HR / CHRO',
      'Previous list / outreach status': 'Not in prior 1,000 export',
      'LinkedIn URL': 'http://www.linkedin.com/in/alex-rivera-example',
      'Suggested LinkedIn opener': 'Hi Alex, short opener under 200 chars.',
      'Outreach status (editable)': 'Not contacted / verify prior status',
      'Work email (if available)': 'ignored@example.com',
    },
    {
      rowNumber: 11,
      ID: '1237',
      Person: 'Jordan Patel',
      Company: 'Beta Labs',
      'Previous list / outreach status': 'Matches prior 1,000 export',
      'LinkedIn URL': 'http://www.linkedin.com/in/jordan-patel-example',
      'Suggested LinkedIn opener': 'Hi Jordan, short opener.',
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
    {
      rowNumber: 70,
      ID: '1300',
      Person: 'Sam Morgan',
      Company: 'DeltaTech',
      'Previous list / outreach status': 'Not in prior 1,000 export',
      'LinkedIn URL': 'http://www.linkedin.com/in/sam-morgan-example',
      'Suggested LinkedIn opener': longNote,
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
    {
      rowNumber: 179,
      ID: '1418',
      Person: 'Taylor Quinn',
      'Previous list / outreach status': 'Not in prior 1,000 export',
      'LinkedIn URL': 'http://www.linkedin.com/in/taylor-quinn™-example',
      'Suggested LinkedIn opener': 'Hi Taylor!',
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
    {
      rowNumber: 568,
      ID: '1820',
      Person: 'Taylor Quinn',
      'Previous list / outreach status': 'Not in prior 1,000 export',
      'LinkedIn URL': 'http://www.linkedin.com/in/taylor-quinn%e2%84%a2-example',
      'Suggested LinkedIn opener': 'Hi Taylor!',
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
  ];

  const report = validateAndDedupeRows(rows, { maxNoteLength: 200 });
  const summary = summarizeValidationReport(report);

  assert.equal(summary.total, 5);
  assert.equal(summary.eligible, 2);
  assert.equal(summary.skippedPriorExport, 1);
  assert.equal(summary.needsReview, 1);
  assert.equal(summary.duplicates, 1);

  assert.equal(report[0].eligible, true);
  assert.equal(report[0].id, '1234');
  assert.equal(report[0].company, 'Acme Corp');

  assert.equal(report[1].eligible, false);
  assert.equal(report[1].priorExportMatch, true);
  assert.equal(report[1].targetStatus, STATUS.SKIPPED_PRIOR_EXPORT);

  assert.equal(report[2].eligible, false);
  assert.equal(report[2].needsReview, true);
  assert.equal(report[2].targetStatus, STATUS.NEEDS_REVIEW);
  assert.equal(report[2].personalizedMessage, longNote);

  assert.equal(report[3].eligible, true);
  assert.equal(report[4].eligible, false);
  assert.equal(report[4].isDuplicate, true);
  assert.match(report[4].skipReason, /row #179/);
});

