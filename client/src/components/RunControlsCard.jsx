export function RunControlsCard({
  config,
  onConfigChange,
  isRunning,
  authOpening = false,
  runStatus = 'idle',
  pendingApproval = null,
  manualReview = null,
  runSummary = null,
  hasRows,
  hasResults = false,
  canSync,
  syncing,
  onStartRun,
  onPauseRun,
  onResumeRun,
  onApproveDecision,
  onStopRun,
  onSyncSheet,
  onOpenShot,
  banner,
}) {
  const isDry = config.runMode === 'dry';
  const minDelayFloor = isDry ? 2 : 10;
  const counts = runSummary?.statusCounts;

  const handleModeChange = (mode) => {
    if (mode === 'live') {
      const nextMinDelay = Math.max(
        10,
        Number(config.minDelaySec) < 10 ? 12 : Number(config.minDelaySec),
      );
      onConfigChange({
        ...config,
        runMode: mode,
        autoSync: true,
        minDelaySec: nextMinDelay,
        maxDelaySec: Math.max(
          nextMinDelay,
          Number(config.maxDelaySec) < 12 ? 40 : Number(config.maxDelaySec),
        ),
      });
    } else {
      onConfigChange({
        ...config,
        runMode: mode,
        autoSync: false,
        minDelaySec: 2,
        maxDelaySec: 7,
      });
    }
  };

  const handleMinActionDelayChange = (raw) => {
    const val = Math.max(0, Math.min(10_000, Number.isFinite(Number(raw)) ? Number(raw) : 500));
    onConfigChange({
      ...config,
      minActionDelayMs: val,
      maxActionDelayMs: Math.max(val, Number(config.maxActionDelayMs ?? 1800)),
    });
  };

  const handleMaxActionDelayChange = (raw) => {
    const minVal = Number(config.minActionDelayMs ?? 500);
    const val = Math.max(minVal, Math.min(10_000, Number.isFinite(Number(raw)) ? Number(raw) : minVal));
    onConfigChange({
      ...config,
      maxActionDelayMs: val,
    });
  };

  const handleMinDelayChange = (raw) => {
    const minVal = Math.max(minDelayFloor, Math.min(300, Number(raw) || minDelayFloor));
    onConfigChange({
      ...config,
      minDelaySec: minVal,
      maxDelaySec: Math.max(minVal, config.maxDelaySec),
    });
  };

  const handleMaxDelayChange = (raw) => {
    const maxVal = Math.max(config.minDelaySec, Math.min(300, Number(raw) || config.minDelaySec));
    onConfigChange({
      ...config,
      maxDelaySec: maxVal,
    });
  };

  return (
    <section className="card">
      <div className="card-header">
        <h2>2. Run Automation</h2>
        <p>
          Configure cautious batch size, randomized pauses, and optional manual approval before
          interacting with profiles.
        </p>
      </div>

      <div className="settings-grid">
        <div className="field">
          <label htmlFor="runMode">Mode</label>
          <select
            id="runMode"
            value={config.runMode}
            onChange={(e) => handleModeChange(e.target.value)}
            disabled={isRunning}
          >
            <option value="dry">Preview only (0 sent)</option>
            <option value="live">Send invites (Live)</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="maxPerRun">Batch size (max 20)</label>
          <input
            id="maxPerRun"
            type="number"
            min="1"
            max="20"
            value={config.maxPerRun}
            onChange={(e) =>
              onConfigChange({
                ...config,
                maxPerRun: Math.max(1, Math.min(20, Number(e.target.value) || 1)),
              })
            }
            disabled={isRunning}
          />
        </div>

        <div className="field">
          <label htmlFor="minDelaySec">Min delay (sec)</label>
          <input
            id="minDelaySec"
            type="number"
            min={minDelayFloor}
            max="300"
            value={config.minDelaySec}
            onChange={(e) => handleMinDelayChange(e.target.value)}
            disabled={isRunning}
          />
        </div>

        <div className="field">
          <label htmlFor="maxDelaySec">Max delay (sec)</label>
          <input
            id="maxDelaySec"
            type="number"
            min={config.minDelaySec}
            max="300"
            value={config.maxDelaySec}
            onChange={(e) => handleMaxDelayChange(e.target.value)}
            disabled={isRunning}
          />
        </div>

        <div className="field">
          <label htmlFor="minActionDelayMs">Action min (ms)</label>
          <input
            id="minActionDelayMs"
            type="number"
            min="0"
            max="10000"
            step="100"
            value={config.minActionDelayMs ?? 500}
            onChange={(e) => handleMinActionDelayChange(e.target.value)}
            disabled={isRunning}
          />
        </div>

        <div className="field">
          <label htmlFor="maxActionDelayMs">Action max (ms)</label>
          <input
            id="maxActionDelayMs"
            type="number"
            min={config.minActionDelayMs ?? 500}
            max="10000"
            step="100"
            value={config.maxActionDelayMs ?? 1800}
            onChange={(e) => handleMaxActionDelayChange(e.target.value)}
            disabled={isRunning}
          />
        </div>
      </div>

      <div className="row-flex" style={{ justifyContent: 'space-between' }}>
        <div className="row-flex" style={{ gap: '14px' }}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={Boolean(config.requireApproval)}
              onChange={(e) =>
                onConfigChange({ ...config, requireApproval: e.target.checked })
              }
              disabled={isRunning}
            />
            <span>Require manual approval before each action</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={config.fallbackSendWithoutNote !== false}
              onChange={(e) =>
                onConfigChange({ ...config, fallbackSendWithoutNote: e.target.checked })
              }
              disabled={isRunning}
            />
            <span>Send without a note if quota reached & DM on accept</span>
          </label>
        </div>

        <div className="row-flex">
          {!isRunning ? (
            <button
              className="btn-primary"
              type="button"
              onClick={onStartRun}
              disabled={!hasRows || authOpening}
            >
              {isDry ? 'Run Preview' : 'Send Invites'}
            </button>
          ) : (
            <>
              {runStatus === 'paused' || runStatus === 'manual_review' ? (
                <button className="btn-primary" type="button" onClick={onResumeRun}>
                  {runStatus === 'manual_review' ? 'Resume After Review' : 'Resume'}
                </button>
              ) : (
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={onPauseRun}
                  disabled={runStatus === 'awaiting_approval'}
                >
                  Pause
                </button>
              )}

              <button className="btn-danger" type="button" onClick={onStopRun}>
                Stop
              </button>
            </>
          )}

          {canSync && (
            <button
              className="btn-secondary"
              type="button"
              onClick={onSyncSheet}
              disabled={isRunning || syncing}
            >
              {syncing ? 'Updating...' : 'Update Google Sheet'}
            </button>
          )}

          {!isRunning && hasResults && (
            <a
              className="btn-secondary"
              href="/api/results/export-csv"
              download="linkedin-outreach-results.csv"
            >
              Download CSV
            </a>
          )}
        </div>
      </div>

      {manualReview && (
        <div className="review-box err">
          <div>
            <strong>Manual Review Required</strong>
            <div className="sub-meta" style={{ color: 'var(--err-text)' }}>
              {manualReview.reason}
            </div>
          </div>
          <div className="row-flex">
            {manualReview.screenshotPath && onOpenShot && (
              <button
                className="btn-secondary btn-sm"
                type="button"
                onClick={() =>
                  onOpenShot(manualReview.screenshotPath, 'Manual Review Snapshot')
                }
              >
                View Screenshot
              </button>
            )}
            <button className="btn-primary btn-sm" type="button" onClick={onResumeRun}>
              Resume After Review
            </button>
            <button className="btn-danger btn-sm" type="button" onClick={onStopRun}>
              Stop Run
            </button>
          </div>
        </div>
      )}

      {pendingApproval && (
        <div className="review-box info">
          <div>
            <strong>
              {pendingApproval.actionStage === 'send_follow_up_message'
                ? `Approve Follow-up DM — Row #${pendingApproval.rowNumber}: `
                : pendingApproval.actionStage === 'connect_without_note'
                  ? `Approve Connect Without Note — Row #${pendingApproval.rowNumber}: `
                  : `Approve Row #${pendingApproval.rowNumber}: `}
              {pendingApproval.name || 'Prospect'}
            </strong>
            {(pendingApproval.title || pendingApproval.company) && (
              <div className="sub-meta">
                {[pendingApproval.title, pendingApproval.company].filter(Boolean).join(' · ')}
              </div>
            )}
            <div className="msg-text" style={{ marginTop: '6px' }}>
              {pendingApproval.personalizedMessage}
            </div>
          </div>
          <div className="row-flex" style={{ marginTop: '8px' }}>
            {pendingApproval.screenshotPath && onOpenShot && (
              <button
                className="btn-secondary btn-sm"
                type="button"
                onClick={() =>
                  onOpenShot(
                    pendingApproval.screenshotPath,
                    `Approval Preview — Row #${pendingApproval.rowNumber}`,
                  )
                }
              >
                View Modal Screenshot
              </button>
            )}
            <button
              className="btn-primary btn-sm"
              type="button"
              onClick={() => onApproveDecision('approve')}
            >
              {pendingApproval.dryRun ? 'Approve Preview' : 'Approve & Send'}
            </button>
            <button
              className="btn-secondary btn-sm"
              type="button"
              onClick={() => onApproveDecision('skip')}
            >
              Skip Prospect
            </button>
            <button
              className="btn-danger btn-sm"
              type="button"
              onClick={() => onApproveDecision('stop')}
            >
              Stop Run
            </button>
          </div>
        </div>
      )}

      {counts && (
        <div className="summary-line">
          <span>
            Sent: <strong>{counts.sent}</strong>
          </span>
          {counts.sentWithoutNote > 0 && (
            <span>
              Sent (No Note): <strong>{counts.sentWithoutNote}</strong>
            </span>
          )}
          {counts.messagesSent > 0 && (
            <span>
              Messages sent: <strong>{counts.messagesSent}</strong>
            </span>
          )}
          <span>
            Already connected: <strong>{counts.alreadyConnected}</strong>
          </span>
          <span>
            Already pending: <strong>{counts.alreadyPending}</strong>
          </span>
          <span>
            Dry-run ready: <strong>{counts.dryRunReady}</strong>
          </span>
          <span>
            Skipped: <strong>{counts.skipped + counts.skippedPriorExport}</strong>
          </span>
          {counts.needsReview > 0 && (
            <span>
              Note review: <strong>{counts.needsReview}</strong>
            </span>
          )}
          {counts.manualReviewRequired > 0 && (
            <span style={{ color: 'var(--err-text)' }}>
              Manual security review: <strong>{counts.manualReviewRequired}</strong>
            </span>
          )}
          {counts.failed > 0 && (
            <span style={{ color: 'var(--err-text)' }}>
              Failed: <strong>{counts.failed}</strong>
            </span>
          )}
        </div>
      )}

      {banner && <div className={`notice ${banner.kind}`}>{banner.text}</div>}
    </section>
  );
}
