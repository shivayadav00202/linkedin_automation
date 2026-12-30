function getBadgeClass(statusText) {
  const lower = String(statusText || '').toLowerCase();
  if (lower.includes('ready') || lower === 'sent' || lower.includes('accepted')) return 'ok';
  if (lower.includes('skip') || lower.includes('pending')) return 'warn';
  if (lower.includes('error') || lower.includes('halt')) return 'err';
  return 'info';
}

function getFriendlyStatus(statusText) {
  if (!statusText) return 'Done';
  if (statusText === 'Dry Run - Ready') return 'Preview ready';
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
  return (
    <section className="card">
      <div className="card-header">
        <h2>3. People in Sheet</h2>
        <p>Profiles already marked Sent, Pending, Accepted, or Skipped are skipped automatically.</p>
      </div>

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
            {!rows?.length ? (
              <tr>
                <td colSpan={5} className="empty-cell">
                  Paste a Google Sheet link above and click <strong>Load Sheet</strong> to view rows.
                </td>
              </tr>
            ) : (
              rows.map((row) => {
                const outcome = outcomesByRow[row.rowNumber];
                const isActive = activeRowNumber === row.rowNumber;
                const noteLen = (row.personalizedMessage || '').length;
                const overLimit = noteLen > maxNoteLength;
                const rawLabel = outcome?.requestStatus || outcome?.newStatus || 'Done';
                const friendlyLabel = getFriendlyStatus(rawLabel);

                return (
                  <tr key={row.rowNumber}>
                    <td style={{ color: 'var(--subtle)' }}>#{row.rowNumber}</td>
                    <td>
                      <div className="person-name">{row.name || 'Unnamed'}</div>
                      <a
                        className="person-url"
                        href={row.profileUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {row.profileUrl}
                      </a>
                    </td>
                    <td>
                      <div>{row.previousStatus || 'Not checked'}</div>
                      {row.previousRequestStatus && (
                        <div className="sub-meta">{row.previousRequestStatus}</div>
                      )}
                    </td>
                    <td>
                      <div className="msg-text">{row.personalizedMessage}</div>
                      <div
                        className="sub-meta"
                        style={{ color: overLimit ? 'var(--err-text)' : 'var(--subtle)' }}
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
                        <span className="badge">Ready</span>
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
