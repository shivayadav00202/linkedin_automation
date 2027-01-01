export function HeaderBar({ authReady, authOpening, isRunning = false, onOpenAuth }) {
  const statusText = authOpening
    ? 'LinkedIn login open...'
    : authReady
      ? 'LinkedIn: Signed in'
      : 'LinkedIn: Sign in needed';

  return (
    <header className="page-header">
      <div className="page-title">
        <h1>LinkedIn Connection Manager</h1>
        <p>Load a local workbook or Google Sheet, review prospects, and run safe previews.</p>
      </div>
      <div className="session-box">
        <span className={authReady ? 'status-dot ready' : 'status-dot'} />
        <span className="session-label">{statusText}</span>
        <button
          className="btn-secondary btn-sm"
          type="button"
          onClick={onOpenAuth}
          disabled={authOpening || isRunning}
        >
          {authReady ? 'Switch account' : 'Sign in'}
        </button>
      </div>
    </header>
  );
}
