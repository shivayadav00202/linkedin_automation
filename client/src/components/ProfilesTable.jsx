import { useEffect, useMemo, useState } from 'react';

const PAGE_SIZE = 100;

function getBadgeClass(statusText) {
  const lower = String(statusText || '').toLowerCase();
  if (lower.includes('ready') || lower === 'sent' || lower.includes('message sent') || lower.includes('accepted')) return 'ok';
  if (lower.includes('manual review') || lower.includes('error') || lower.includes('fail') || lower.includes('halt')) {
    return 'err';
  }
  if (lower.includes('skip') || lower.includes('pending') || lower.includes('no note') || lower.includes('review')) return 'warn';
  return 'info';
}

function getFriendlyStatus(statusText) {
  if (!statusText) return 'Done';
  if (statusText === 'Dry Run - Ready') return 'Preview ready';
  if (statusText === 'Dry Run - Ready (No Note)') return 'Preview ready (No note fallback)';
  if (statusText === 'Dry Run - DM Ready') return 'Preview ready (Follow-up DM)';
  return statusText;
}

export function ProfilesTable({
  rows,
  maxNoteLength,
  browserName = 'browser',
  activeRowNumber,
  outcomesByRow,
  onOpenShot,
}) {
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);

  const counts = useMemo(() => {
    const c = { all: rows.length, eligible: 0, review: 0, prior: 0, other: 0 };
    for (const r of rows) {
      const outcome = outcomesByRow[r.rowNumber];
      if (outcome?.newStatus === 'Manual Review Required') c.review += 1;
      else if (r.eligible) c.eligible += 1;
      else if (r.priorExportMatch) c.prior += 1;
      else if (r.needsReview) c.review += 1;
      else c.other += 1;
    }
    return c;
  }, [rows, outcomesByRow]);

  const filteredRows = useMemo(() => {
    if (filter === 'eligible') {
      return rows.filter(
        (r) => r.eligible && outcomesByRow[r.rowNumber]?.newStatus !== 'Manual Review Required',
      );
    }
    if (filter === 'review') {
      return rows.filter(
        (r) => r.needsReview || outcomesByRow[r.rowNumber]?.newStatus === 'Manual Review Required',
      );
    }
    if (filter === 'prior') return rows.filter((r) => r.priorExportMatch);
    if (filter === 'other') {
      return rows.filter(
        (r) =>
          !r.eligible &&
          !r.needsReview &&
          !r.priorExportMatch &&
          outcomesByRow[r.rowNumber]?.newStatus !== 'Manual Review Required',
      );
    }
    return rows;
  }, [rows, filter, outcomesByRow]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visibleRows = filteredRows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  useEffect(() => {
    setPage(1);
  }, [filter, rows.length]);

  return (
    <section className="card">
      <div className="card-header">
        <h2>3. People in Sheet</h2>
        <p>
          Matches prior exports are skipped automatically. Notes over {maxNoteLength} chars are
          flagged for review without trimming.
        </p>
      </div>

      {rows.length > 0 && (
        <div className="filter-bar">
          <div className="row-flex">
            {[
              ['all', `All (${counts.all})`],
              ['eligible', `Eligible (${counts.eligible})`],
              ...(counts.review > 0 ? [['review', `Needs Review (${counts.review})`]] : []),
              ...(counts.prior > 0 ? [['prior', `Prior Export (${counts.prior})`]] : []),
              ...(counts.other > 0 ? [['other', `Skipped / Other (${counts.other})`]] : []),
            ].map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={filter === key ? 'filter-pill active' : 'filter-pill'}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {totalPages > 1 && (
            <div className="row-flex pagination-controls">
              <span className="sub-meta" style={{ marginTop: 0 }}>
                Showing {(safePage - 1) * PAGE_SIZE + 1}–
                {Math.min(safePage * PAGE_SIZE, filteredRows.length)} of {filteredRows.length}
              </span>
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Prev
              </button>
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Next
              </button>
            </div>
          )}
        </div>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Row</th>
              <th>Person</th>
              <th>Sheet Status</th>
              <th>Personalized Note</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {!visibleRows.length ? (
              <tr>
                <td colSpan={5} className="empty-cell">
                  Upload a local <strong>.xlsx / .csv</strong> file or load a Google Sheet above to view prospects.
                </td>
              </tr>
            ) : (
              visibleRows.map((row) => {
                const outcome = outcomesByRow[row.rowNumber];
                const isActive = activeRowNumber === row.rowNumber;
                const noteLen = (row.personalizedMessage || '').length;
                const overLimit = noteLen > maxNoteLength;
                const rawLabel = outcome?.requestStatus || outcome?.newStatus || 'Done';
                const friendlyLabel = getFriendlyStatus(rawLabel);

                return (
                  <tr key={row.rowNumber}>
                    <td style={{ color: 'var(--subtle)' }}>
                      #{row.rowNumber}
                      {row.id && <div className="sub-meta">ID {row.id}</div>}
                    </td>
                    <td>
                      <div className="person-name">{row.name || 'Unnamed'}</div>
                      {(row.title || row.company) && (
                        <div className="sub-meta">
                          {[row.title, row.company].filter(Boolean).join(' · ')}
                        </div>
                      )}
                      {/^https?:\/\//i.test(row.profileUrl || '') ? (
                        <a
                          className="person-url"
                          href={row.profileUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {row.profileUrl}
                        </a>
                      ) : (
                        <span className="person-url">{row.profileUrl || '—'}</span>
                      )}
                    </td>
                    <td>
                      <div>{row.rawStatus || row.previousStatus || 'Not checked'}</div>
                      {row.previousListStatus && (
                        <div className="sub-meta">{row.previousListStatus}</div>
                      )}
                      {row.previousRequestStatus && (
                        <div className="sub-meta">{row.previousRequestStatus}</div>
                      )}
                    </td>
                    <td>
                      <div className="msg-text">{row.personalizedMessage}</div>
                      <div
                        className="sub-meta"
                        style={{ color: overLimit ? 'var(--warn-text)' : 'var(--subtle)' }}
                      >
                        {noteLen} / {maxNoteLength} chars
                      </div>
                    </td>
                    <td>
                      {isActive ? (
                        <span className="badge info">Checking in {browserName}...</span>
                      ) : outcome ? (
                        <div>
                          <span className={`badge ${getBadgeClass(rawLabel)}`}>
                            {friendlyLabel}
                          </span>
                          {outcome.sheetSynced === true && (
                            <span className="badge ok" style={{ marginLeft: '6px' }}>
                              Sheet updated
                            </span>
                          )}
                          {outcome.sheetSynced === false && (
                            <span
                              className="badge err"
                              style={{ marginLeft: '6px' }}
                              title={outcome.sheetSyncError || 'Could not update Google Sheet'}
                            >
                              Sheet sync failed
                            </span>
                          )}
                          {outcome.note && <div className="sub-meta">{outcome.note}</div>}
                          {outcome.screenshotPath && (
                            <div style={{ marginTop: '4px' }}>
                              <button
                                className="link-btn"
                                type="button"
                                onClick={() =>
                                  onOpenShot(
                                    outcome.screenshotPath,
                                    `Row #${row.rowNumber} — ${row.name || ''}`,
                                  )
                                }
                              >
                                View preview image
                              </button>
                            </div>
                          )}
                        </div>
                    ) : row.eligible ? (
                        <span className={row.actionType === 'follow_up_message' ? 'badge info' : 'badge'}>
                          {row.actionType === 'follow_up_message' ? 'Follow-up ready' : 'Ready'}
                        </span>
                      ) : row.priorExportMatch ? (
                        <div>
                          <span className="badge warn">Skipped - Prior Export</span>
                          {row.skipReason && <div className="sub-meta">{row.skipReason}</div>}
                        </div>
                      ) : row.needsReview ? (
                        <div>
                          <span className="badge warn">Needs Review</span>
                          {row.skipReason && <div className="sub-meta">{row.skipReason}</div>}
                        </div>
                      ) : (
                        <div>
                          <span className="badge warn">Will skip</span>
                          {row.skipReason && <div className="sub-meta">{row.skipReason}</div>}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
