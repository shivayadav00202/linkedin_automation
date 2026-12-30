import { DEFAULT_CONFIG, STATUS } from './config.js';

const SKIPPED_STATUSES = new Set([
  'accepted',
  'pending',
  'connected',
  'sent',
  'skipped',
  'skipped - prior export',
]);

/**
 * Extract only columns relevant to LinkedIn outreach while ignoring unrelated enrichment fields.
 * Supports both the original tracker headers and the manager's prospect list headers.
 * @param {Record<string, unknown>} row
 */
export function extractRelevantColumns(row = {}) {
  const str = (val) => String(val ?? '').trim();
  return {
    id: str(row.id ?? row.ID),
    name: str(row.name ?? row.Name ?? row.Person ?? row.person),
    company: str(row.company ?? row.Company),
    title: str(row.title ?? row['Current title (Apollo)']),
    priority: str(row.priority ?? row.Priority),
    rawUrl: str(row.profileUrl ?? row['LinkedIn Profile URL'] ?? row['LinkedIn URL'] ?? row.url),
    rawStatus: str(
      row.connectionStatus ??
        row['Connection Status'] ??
        row['Outreach status (editable)'] ??
        row['Outreach status'] ??
        row.status,
    ),
    rawRequestStatus: str(row.connectionRequestStatus ?? row['Connection Request Status']),
    rawPriorListStatus: str(row.previousListStatus ?? row['Previous list / outreach status']),
    rawMessage: str(
      row.personalizedMessage ??
        row['Personalized Message'] ??
        row['Suggested LinkedIn opener'] ??
        row.message,
    ),
  };
}

/**
 * Check whether the prospect matches a prior outreach export that should be auto-skipped.
 * @param {string | undefined | null} rawPriorListStatus
 * @returns {boolean}
 */
export function isPriorExportMatch(rawPriorListStatus) {
  const lower = String(rawPriorListStatus ?? '').trim().toLowerCase();
  if (!lower) return false;
  return lower === 'matches prior 1,000 export' || /^matches\s+prior\b/.test(lower);
}

/**
 * Normalize and validate a LinkedIn personal profile URL (`/in/<handle>`).
 * Strips tracking query parameters and hash fragments, and returns a decoded canonical key for deduping.
 * @param {string} rawUrl
 * @returns {{ valid: boolean, normalizedUrl?: string, canonicalUrl?: string, reason?: string }}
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
  let decodedHandle = handle;
  try {
    decodedHandle = decodeURIComponent(handle);
  } catch {
    decodedHandle = handle;
  }

  return {
    valid: true,
    normalizedUrl: `https://www.linkedin.com/in/${handle}/`,
    canonicalUrl: `https://www.linkedin.com/in/${decodedHandle.toLowerCase()}/`,
  };
}

/**
 * Normalize a spreadsheet Outreach / Connection Status string to canonical casing.
 * Blank status and `"Not contacted / verify prior status"` are treated as `Not Connected`.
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
  if (
    lower === 'not connected' ||
    lower === 'not checked' ||
    lower === 'not contacted / verify prior status' ||
    lower === 'new' ||
    lower === 'todo'
  ) {
    return STATUS.NOT_CONNECTED;
  }
  if (lower === 'skipped - prior export') return STATUS.SKIPPED_PRIOR_EXPORT;
  if (lower === 'skipped') return STATUS.SKIPPED;
  if (lower === 'failed') return STATUS.FAILED;
  if (lower === 'needs review') return STATUS.NEEDS_REVIEW;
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
 * Never trims the message; flags notes exceeding `maxNoteLength` for human review.
 * @param {string | undefined | null} rawMessage
 * @param {{ maxNoteLength?: number, allowEmptyNote?: boolean }} [options]
 * @returns {{ valid: boolean, needsReview?: boolean, reasonCode?: string, message: string, length: number, reason?: string }}
 */
export function validatePersonalizedMessage(rawMessage, options = {}) {
  const { maxNoteLength = DEFAULT_CONFIG.maxNoteLength, allowEmptyNote = false } = options;
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';

  if (!message && !allowEmptyNote) {
    return {
      valid: false,
      reasonCode: 'EMPTY_NOTE',
      message: '',
      length: 0,
      reason: 'Personalized message is empty',
    };
  }

  if (message.length > maxNoteLength) {
    return {
      valid: false,
      needsReview: true,
      reasonCode: 'NOTE_TOO_LONG',
      message,
      length: message.length,
      reason: `Needs review: Note is ${message.length} chars (exceeds ${maxNoteLength}-char limit; not trimmed)`,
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
 * Supports original tracker columns, camelCase keys, and the manager's prospect list format.
 * @param {Record<string, unknown>} row
 * @param {number} index - 0-based index when rowNumber is absent
 * @param {{ maxNoteLength?: number, allowEmptyNote?: boolean }} [options]
 */
export function validateRow(row, index, options = {}) {
  const rowNumber = Number.isInteger(row.rowNumber) ? row.rowNumber : index + 2;
  const {
    id,
    name,
    company,
    title,
    priority,
    rawUrl,
    rawStatus,
    rawRequestStatus,
    rawPriorListStatus,
    rawMessage,
  } = extractRelevantColumns(row);

  const baseFields = {
    rowNumber,
    ...(id ? { id } : {}),
    name,
    ...(company ? { company } : {}),
    ...(title ? { title } : {}),
    ...(priority ? { priority } : {}),
    rawStatus,
    previousRequestStatus: rawRequestStatus,
    ...(rawPriorListStatus ? { previousListStatus: rawPriorListStatus } : {}),
    personalizedMessage: rawMessage,
  };

  const requestStatusLower = rawRequestStatus.toLowerCase();
  if (
    requestStatusLower === 'sent' ||
    requestStatusLower === 'already connected' ||
    requestStatusLower === 'already pending' ||
    requestStatusLower === 'skipped' ||
    requestStatusLower === 'skipped - prior export'
  ) {
    return {
      ...baseFields,
      eligible: false,
      valid: true,
      skipReason: `Request status is already "${rawRequestStatus}"`,
      previousStatus: normalizeStatus(rawStatus),
      profileUrl: rawUrl,
    };
  }

  const eligibility = checkEligibility(rawStatus);
  if (!eligibility.eligible) {
    return {
      ...baseFields,
      eligible: false,
      valid: true,
      skipReason: eligibility.reason,
      previousStatus: eligibility.canonicalStatus,
      profileUrl: rawUrl,
    };
  }

  const urlResult = normalizeProfileUrl(rawUrl);

  if (isPriorExportMatch(rawPriorListStatus)) {
    return {
      ...baseFields,
      eligible: false,
      valid: true,
      priorExportMatch: true,
      targetStatus: STATUS.SKIPPED_PRIOR_EXPORT,
      skipReason: `Matches prior export ("${rawPriorListStatus}") — skipped to avoid duplicate outreach`,
      previousStatus: eligibility.canonicalStatus,
      profileUrl: urlResult.valid ? urlResult.normalizedUrl : rawUrl,
    };
  }

  if (!urlResult.valid) {
    return {
      ...baseFields,
      eligible: false,
      valid: false,
      skipReason: urlResult.reason,
      previousStatus: eligibility.canonicalStatus,
      profileUrl: rawUrl,
    };
  }

  const msgResult = validatePersonalizedMessage(rawMessage, options);
  if (!msgResult.valid) {
    return {
      ...baseFields,
      eligible: false,
      valid: false,
      ...(msgResult.needsReview
        ? {
            needsReview: true,
            reviewReason: msgResult.reasonCode,
            targetStatus: STATUS.NEEDS_REVIEW,
          }
        : {}),
      skipReason: msgResult.reason,
      previousStatus: eligibility.canonicalStatus,
      profileUrl: urlResult.normalizedUrl,
      personalizedMessage: msgResult.message,
    };
  }

  return {
    ...baseFields,
    eligible: true,
    valid: true,
    previousStatus: eligibility.canonicalStatus,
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

    const canonicalUrl = urlCheck.canonicalUrl;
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

/**
 * Aggregate counts across a validated prospect list for UI, CLI, and audit reports.
 * @param {Array<Record<string, unknown>>} report
 */
export function summarizeValidationReport(report = []) {
  let eligible = 0;
  let skippedPriorExport = 0;
  let needsReview = 0;
  let duplicates = 0;
  let alreadyHandled = 0;
  let invalid = 0;

  for (const r of report) {
    if (r.eligible) eligible += 1;
    else if (r.priorExportMatch) skippedPriorExport += 1;
    else if (r.needsReview) needsReview += 1;
    else if (r.isDuplicate) duplicates += 1;
    else if (!r.valid) invalid += 1;
    else alreadyHandled += 1;
  }

  return {
    total: report.length,
    eligible,
    skippedPriorExport,
    needsReview,
    duplicates,
    alreadyHandled,
    invalid,
  };
}

