export function RunControlsCard({
  config,
  onConfigChange,
  isRunning,
  hasRows,
  canSync,
  syncing,
  onStartRun,
  onStopRun,
  onSyncSheet,
  banner,
}) {
  const isDry = config.runMode === 'dry';

  const handleModeChange = (mode) => {
    if (mode === 'live') {
      onConfigChange({
        ...config,
        runMode: mode,
        autoSync: true,
        minDelaySec: 45,
        maxDelaySec: 120,
      });
    } else {
      onConfigChange({
        ...config,
        runMode: mode,
        autoSync: false,
        minDelaySec: 8,
        maxDelaySec: 15,
      });
    }
  };

  return (
    <section className="card">
      <div className="card-header">
        <h2>2. Run Automation</h2>
        <p>Preview safely first (0 invites sent), or switch to Send Invites when ready.</p>
      </div>

      <div className="simple-controls">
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

        <div className="field" style={{ maxWidth: '150px' }}>
          <label htmlFor="maxPerRun">Max profiles</label>
          <input
            id="maxPerRun"
            type="number"
            min="1"
            max="25"
            value={config.maxPerRun}
            onChange={(e) =>
              onConfigChange({
                ...config,
                maxPerRun: Math.max(1, Math.min(25, Number(e.target.value) || 1)),
              })
            }
            disabled={isRunning}
          />
        </div>

        <div className="row-flex" style={{ alignSelf: 'flex-end' }}>
          <button
            className="btn-primary"
            type="button"
            onClick={onStartRun}
            disabled={isRunning || !hasRows}
          >
            {isDry ? 'Run Preview' : 'Send Invites'}
          </button>

          {isRunning && (
            <button className="btn-danger" type="button" onClick={onStopRun}>
              Stop
            </button>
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
        </div>
      </div>

      {banner && <div className={`notice ${banner.kind}`}>{banner.text}</div>}
    </section>
  );
}
