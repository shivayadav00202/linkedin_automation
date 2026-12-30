export function SheetLoaderCard({
  sheetUrl,
  onSheetUrlChange,
  onLoadSheet,
  loading,
  sheet,
  banner,
}) {
  const preview = sheet?.preview;
  const skippedCount = preview ? preview.total - preview.eligible - preview.invalid : 0;

  const handleSubmit = (e) => {
    e.preventDefault();
    onLoadSheet();
  };

  return (
    <section className="card">
      <div className="card-header">
        <h2>1. Google Sheet</h2>
        <p>Paste the link to your spreadsheet containing profile links and personalized notes.</p>
      </div>

      <form className="row-flex" onSubmit={handleSubmit}>
        <input
          className="grow"
          type="url"
          placeholder="https://docs.google.com/spreadsheets/d/.../edit"
          value={sheetUrl}
          onChange={(e) => onSheetUrlChange(e.target.value)}
        />
        <button className="btn-primary" type="submit" disabled={loading}>
          {loading ? 'Loading...' : 'Load Sheet'}
        </button>
      </form>

      {preview && (
        <div className="summary-line">
          <span>
            Tab: <strong>{sheet.sheetTitle || 'First Sheet'}</strong>
          </span>
          <span>
            Total rows: <strong>{preview.total}</strong>
          </span>
          <span>
            Ready to send: <strong>{preview.eligible}</strong>
          </span>
          <span>
            Already handled / skipped: <strong>{skippedCount}</strong>
          </span>
          {preview.invalid > 0 && (
            <span style={{ color: 'var(--err-text)' }}>
              Needs fix: <strong>{preview.invalid}</strong>
            </span>
          )}
        </div>
      )}

      {banner && <div className={`notice ${banner.kind}`}>{banner.text}</div>}
    </section>
  );
}
