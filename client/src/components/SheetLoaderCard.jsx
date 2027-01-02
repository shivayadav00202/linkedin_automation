import { useRef, useState } from 'react';

export function SheetLoaderCard({
  sheetUrl,
  onSheetUrlChange,
  onLoadSheet,
  onUploadFile,
  loading,
  isRunning = false,
  sheet,
  sheetSync = null,
  banner,
}) {
  const fileInputRef = useRef(null);
  const [copiedEmail, setCopiedEmail] = useState(false);
  const preview = sheet?.preview;

  const handleCopyEmail = async () => {
    if (!sheetSync?.clientEmail) return;
    try {
      await navigator.clipboard?.writeText(sheetSync.clientEmail);
      setCopiedEmail(true);
      setTimeout(() => setCopiedEmail(false), 2000);
    } catch {
      // Ignore clipboard permission denial
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    onLoadSheet();
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && onUploadFile) {
      onUploadFile(file);
    }
  };

  return (
    <section className="card">
      <div className="card-header">
        <h2>1. Prospect List Source</h2>
        <p>Upload a local .xlsx / .csv file (read-only) or paste a Google Sheet link.</p>
      </div>

      <form className="row-flex" onSubmit={handleSubmit}>
        <input
          className="grow"
          type="text"
          inputMode="url"
          placeholder="https://docs.google.com/spreadsheets/d/.../edit"
          value={sheetUrl}
          onChange={(e) => onSheetUrlChange(e.target.value)}
          disabled={loading || isRunning}
        />
        <button className="btn-primary" type="submit" disabled={loading || isRunning}>
          {loading ? 'Loading...' : 'Load Sheet'}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".xlsx,.csv"
          style={{ display: 'none' }}
          onChange={handleFileChange}
        />
        <button
          className="btn-secondary"
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={loading || isRunning}
        >
          Upload .xlsx / .csv
        </button>
      </form>

      {preview && (
        <div className="summary-line">
          <span>
            Tab: <strong>{sheet.sheetTitle || 'First Sheet'}</strong>
          </span>
          <span>
            Total: <strong>{preview.total}</strong>
          </span>
          <span>
            Eligible: <strong>{preview.eligible}</strong>
          </span>
          {preview.skippedPriorExport > 0 && (
            <span>
              Prior export skipped: <strong>{preview.skippedPriorExport}</strong>
            </span>
          )}
          {preview.needsReview > 0 && (
            <span style={{ color: 'var(--warn-text)' }}>
              Flagged review (&gt;200 chars): <strong>{preview.needsReview}</strong>
            </span>
          )}
          {preview.duplicates > 0 && (
            <span>
              Duplicates: <strong>{preview.duplicates}</strong>
            </span>
          )}
          {preview.invalid > 0 && (
            <span style={{ color: 'var(--err-text)' }}>
              Needs fix: <strong>{preview.invalid}</strong>
            </span>
          )}
          {sheet.readOnly && (
            <span className="badge">Read-only preview (file untouched)</span>
          )}
        </div>
      )}

      {sheetSync?.configured && (
        <div className="sync-hint-row">
          <span className="badge ok">Auto-sync ready</span>
          <span>
            Share your Google Sheet as <strong>Editor</strong> with{' '}
            <code>{sheetSync.clientEmail}</code>
          </span>
          <button type="button" className="btn-secondary btn-sm" onClick={handleCopyEmail}>
            {copiedEmail ? 'Copied!' : 'Copy email'}
          </button>
        </div>
      )}

      {!sheetSync?.configured && sheet?.spreadsheetId && (
        <div className="sync-hint-row">
          <span className="badge warn">Sync key not set</span>
          <span>
            {sheetSync?.error
              ? `Service Account error: ${sheetSync.error}`
              : 'Drop service-account.json in the project folder for permanent Google Sheet sync, or click Download CSV after a run.'}
          </span>
        </div>
      )}

      {banner && <div className={`notice ${banner.kind}`}>{banner.text}</div>}
    </section>
  );
}
