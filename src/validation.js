import { STATUS } from './config.js';

const SKIPPED_STATUSES = new Set(['accepted', 'pending', 'connected', 'sent', 'skipped']);

/**
 * Normalize and validate a LinkedIn personal profile URL (`/in/<handle>`).
 * Strips tracking query parameters and hash fragments.
 * @param {string} rawUrl
 * @returns {{ valid: boolean, normalizedUrl?: string, reason?: string }}
 */
export function normalizeProfileUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, reason: 'Missing profile URL' };
  }

  let parsed;
  try {
    const trimmed = rawUrl.trim();
    const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    parsed = new URL(withProtocol);
  } catch {
    return { valid: false, reason: 'Malformed URL' };
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) {
    return { valid: false, reason: 'URL is not a LinkedIn domain' };
  }

  const match = parsed.pathname.match(/^\/in\/([^/?#]+)\/?$/i);
  if (!match) {
    return { valid: false, reason: 'URL must point to a LinkedIn /in/<profile> page' };
  }

  const handle = match[1];
  return {
    valid: true,
    normalizedUrl: `https://www.linkedin.com/in/${handle}/`,
  };
}

/**
 * Normalize a spreadsheet Connection Status string to canonical casing.
 * Blank status is treated as `Not Connected`.
 * @param {string | undefined | null} rawStatus
 * @returns {string}
 */
export function normalizeStatus(rawStatus) {
  if (typeof rawStatus !== 'string' || !rawStatus.trim()) {
    return STATUS.NOT_CONNECTED;
  }

  const lower = rawStatus.trim().toLowerCase();
  if (lower === 'accepted' || lower === 'connected' || lower === 'already connected') {
    return STATUS.ACCEPTED;
  }
  if (lower === 'pending' || lower === 'sent' || lower === 'already pending') {
    return STATUS.PENDING;
  }
  if (lower === 'not connected' || lower === 'not checked' || lower === 'new' || lower === 'todo') {
    return STATUS.NOT_CONNECTED;
  }
  if (lower === 'skipped') return STATUS.SKIPPED;
  if (lower === 'error') return STATUS.ERROR;
  if (lower === 'dry run - ready') return STATUS.DRY_RUN_READY;

  return rawStatus.trim();
}

/**
 * Decide whether a row should be visited by the browser automation.
 * @param {string | undefined | null} rawStatus
 * @returns {{ eligible: boolean, canonicalStatus: string, reason?: string }}
 */
export function checkEligibility(rawStatus) {
  const canonicalStatus = normalizeStatus(rawStatus);
  const lower = canonicalStatus.toLowerCase();

  if (SKIPPED_STATUSES.has(lower)) {
    return {
      eligible: false,
      canonicalStatus,
      reason: `Already ${canonicalStatus}`,
    };
  }

  if (lower === 'not connected') {
    return { eligible: true, canonicalStatus };
  }

  return {
    eligible: false,
    canonicalStatus,
    reason: `Status "${canonicalStatus}" is not eligible for automated outreach`,
  };
}

/**
 * Validate a personalized note against LinkedIn character limits.
 * @param {string | undefined | null} rawMessage
 * @param {{ maxNoteLength?: number, allowEmptyNote?: boolean }} [options]
 * @returns {{ valid: boolean, message: string, length: number, reason?: string }}
 */
export function validatePersonalizedMessage(rawMessage, options = {}) {
  const { maxNoteLength = 300, allowEmptyNote = false } = options;
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';

  if (!message && !allowEmptyNote) {
    return {
      valid: false,
      message: '',
      length: 0,
      reason: 'Personalized message is empty',
    };
  }

  if (message.length > maxNoteLength) {
    return {
      valid: false,
      message,
      length: message.length,
      reason: `Message exceeds ${maxNoteLength} characters (${message.length})`,
    };
  }

  return {
    valid: true,
    message,
    length: message.length,
  };
}

/**
 * Normalize and validate an entire spreadsheet row object.
 * Supports both exact column headers and snake/camelCase keys.
 * @param {Record<string, unknown>} row
 * @param {number} index - 0-based index when rowNumber is absent
 * @param {{ maxNoteLength?: number, allowEmptyNote?: boolean }} [options]
 */
export function validateRow(row, index, options = {}) {
  const rowNumber = Number.isInteger(row.rowNumber) ? row.rowNumber : index + 2;
  const name = String(row.name ?? row.Name ?? '').trim();
  const rawUrl = row.profileUrl ?? row['LinkedIn Profile URL'] ?? row.url ?? '';
  const rawStatus = row.connectionStatus ?? row['Connection Status'] ?? row.status ?? '';
  const rawRequestStatus =
    row.connectionRequestStatus ?? row['Connection Request Status'] ?? '';
  const rawMessage = row.personalizedMessage ?? row['Personalized Message'] ?? row.message ?? '';

  const requestStatusLower = String(rawRequestStatus).trim().toLowerCase();
  if (
    requestStatusLower === 'sent' ||
    requestStatusLower === 'already connected' ||
    requestStatusLower === 'already pending' ||
    requestStatusLower === 'skipped'
  ) {
    return {
      rowNumber,
      name,
      eligible: false,
      valid: true,
      skipReason: `Request status is already "${String(rawRequestStatus).trim()}"`,
      previousStatus: normalizeStatus(String(rawStatus ?? '')),
      previousRequestStatus: String(rawRequestStatus).trim(),
      profileUrl: String(rawUrl ?? '').trim(),
      personalizedMessage: String(rawMessage ?? '').trim(),
    };
  }

  const eligibility = checkEligibility(String(rawStatus ?? ''));
  if (!eligibility.eligible) {
    return {
      rowNumber,
      name,
      eligible: false,
      valid: true,
      skipReason: eligibility.reason,
      previousStatus: eligibility.canonicalStatus,
      previousRequestStatus: String(rawRequestStatus).trim(),
      profileUrl: String(rawUrl ?? '').trim(),
      personalizedMessage: String(rawMessage ?? '').trim(),
    };
  }

  const urlResult = normalizeProfileUrl(String(rawUrl ?? ''));
  if (!urlResult.valid) {
    return {
      rowNumber,
      name,
      eligible: false,
      valid: false,
      skipReason: urlResult.reason,
      previousStatus: eligibility.canonicalStatus,
      previousRequestStatus: String(rawRequestStatus).trim(),
      profileUrl: String(rawUrl ?? '').trim(),
      personalizedMessage: String(rawMessage ?? '').trim(),
    };
  }

  const msgResult = validatePersonalizedMessage(String(rawMessage ?? ''), options);
  if (!msgResult.valid) {
    return {
      rowNumber,
      name,
      eligible: false,
      valid: false,
      skipReason: msgResult.reason,
      previousStatus: eligibility.canonicalStatus,
      previousRequestStatus: String(rawRequestStatus).trim(),
      profileUrl: urlResult.normalizedUrl,
      personalizedMessage: msgResult.message,
    };
  }

  return {
    rowNumber,
    name,
    eligible: true,
    valid: true,
    previousStatus: eligibility.canonicalStatus,
    previousRequestStatus: String(rawRequestStatus).trim(),
    profileUrl: urlResult.normalizedUrl,
    personalizedMessage: msgResult.message,
  };
}

/**
 * Validate all rows and deduplicate repeated canonical LinkedIn profile URLs
 * so the same person is never contacted twice in a single batch.
 * @param {Array<Record<string, unknown>>} rows
 * @param {{ maxNoteLength?: number, allowEmptyNote?: boolean }} [options]
 */
export function validateAndDedupeRows(rows, options = {}) {
  const seenUrls = new Map();
  return rows.map((row, idx) => {
    const validated = validateRow(row, idx, options);
    const urlCheck = normalizeProfileUrl(validated.profileUrl);
    if (!urlCheck.valid) return validated;

    const canonicalUrl = urlCheck.normalizedUrl.toLowerCase();
    if (seenUrls.has(canonicalUrl)) {
      const firstRowNumber = seenUrls.get(canonicalUrl);
      if (validated.eligible) {
        return {
          ...validated,
          eligible: false,
          isDuplicate: true,
          skipReason: `Duplicate profile URL (already in row #${firstRowNumber})`,
        };
      }
      return { ...validated, isDuplicate: true };
    }

    seenUrls.set(canonicalUrl, validated.rowNumber);
    return validated;
  });
}

