import { useEffect, useState } from 'react';
import { HeaderBar } from './components/HeaderBar.jsx';
import { SheetLoaderCard } from './components/SheetLoaderCard.jsx';
import { RunControlsCard } from './components/RunControlsCard.jsx';
import { ProfilesTable } from './components/ProfilesTable.jsx';
import { ScreenshotModal } from './components/ScreenshotModal.jsx';

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [browserName, setBrowserName] = useState('Browser');
  const [authOpening, setAuthOpening] = useState(false);
  const [sheetUrl, setSheetUrl] = useState('');
  const [sheet, setSheet] = useState(null);
  const [sheetSync, setSheetSync] = useState(null);
  const [loadingSheet, setLoadingSheet] = useState(false);
  const [sheetBanner, setSheetBanner] = useState(null);

  const [config, setConfig] = useState({
    runMode: 'dry',
    autoSync: false,
    requireApproval: false,
    fallbackSendWithoutNote: true,
    maxPerRun: 5,
    maxNoteLength: 200,
    minDelaySec: 2,
    maxDelaySec: 7,
    minActionDelayMs: 500,
    maxActionDelayMs: 1800,
  });

  const [isRunning, setIsRunning] = useState(false);
  const [runStatus, setRunStatus] = useState('idle');
  const [pendingApproval, setPendingApproval] = useState(null);
  const [manualReview, setManualReview] = useState(null);
  const [activeRowNumber, setActiveRowNumber] = useState(null);
  const [outcomesByRow, setOutcomesByRow] = useState({});
  const [runSummary, setRunSummary] = useState(null);
  const [runBanner, setRunBanner] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [screenshot, setScreenshot] = useState(null);

  useEffect(() => {
    fetch('/api/status')
      .then((res) => res.json())
      .then((data) => {
        setAuthReady(Boolean(data.authReady));
        if (data.browserName) setBrowserName(data.browserName);
        setAuthOpening(Boolean(data.authOpening));
        setIsRunning(Boolean(data.running));
        setRunStatus(data.runStatus || (data.running ? 'running' : 'idle'));
        setPendingApproval(data.pendingApproval || null);
        setManualReview(data.manualReview || null);
        setActiveRowNumber(data.activeRowNumber ?? null);
        if (data.sheet) {
          setSheet(data.sheet);
          if (data.sheet.url) setSheetUrl(data.sheet.url);
        }
        if (data.sheetSync) {
          setSheetSync(data.sheetSync);
        }
        if (data.lastRun?.runConfig) {
          const rc = data.lastRun.runConfig;
          setConfig((prev) => ({
            ...prev,
            runMode: rc.dryRun === false ? 'live' : 'dry',
            autoSync: Boolean(rc.autoSync),
            requireApproval: Boolean(rc.requireApproval),
            fallbackSendWithoutNote: rc.fallbackSendWithoutNote !== false,
            maxPerRun: rc.maxPerRun ?? prev.maxPerRun,
            minDelaySec: rc.minDelaySec ?? prev.minDelaySec,
            maxDelaySec: rc.maxDelaySec ?? prev.maxDelaySec,
            minActionDelayMs: rc.minActionDelayMs ?? prev.minActionDelayMs,
            maxActionDelayMs: rc.maxActionDelayMs ?? prev.maxActionDelayMs,
          }));
        } else if (data.running && typeof data.lastRun?.dryRun === 'boolean') {
          setConfig((prev) => ({
            ...prev,
            runMode: data.lastRun.dryRun ? 'dry' : 'live',
          }));
        }
        if (data.lastRun?.summary) {
          setRunSummary(data.lastRun.summary);
        }
        if (data.lastRun?.results) {
          const map = {};
          data.lastRun.results.forEach((r) => {
            map[r.rowNumber] = r;
          });
          setOutcomesByRow(map);
        }
        if (data.running) {
          setRunBanner({
            kind: data.manualReview ? 'error' : 'info',
            text:
              data.pauseReason ||
              data.waitMessage ||
              (data.activeRowNumber
                ? `Checking Row #${data.activeRowNumber}...`
                : 'Automation run in progress...'),
          });
        }
      })
      .catch(() => {});

    const evtSource = new EventSource('/api/events');

    evtSource.addEventListener('auth_started', () => {
      setAuthOpening(true);
    });

    evtSource.addEventListener('auth_state', (e) => {
      const d = JSON.parse(e.data);
      setAuthReady(Boolean(d.authReady));
    });

    evtSource.addEventListener('auth_done', (e) => {
      const d = JSON.parse(e.data);
      setAuthOpening(false);
      setAuthReady(Boolean(d.authReady));
      setRunBanner(
        d.authReady
          ? { kind: 'success', text: 'LinkedIn account connected. Ready to run.' }
          : { kind: 'info', text: 'Not signed in yet. Click Sign in to log into LinkedIn.' },
      );
    });

    evtSource.addEventListener('auth_error', (e) => {
      const d = JSON.parse(e.data);
      setAuthOpening(false);
      setRunBanner({ kind: 'error', text: d.error || 'Browser login failed.' });
    });

    evtSource.addEventListener('progress', (e) => {
      const evt = JSON.parse(e.data);
      if (evt.type === 'row_start') {
        setActiveRowNumber(evt.rowNumber);
        setPendingApproval(null);
        setRunBanner({
          kind: 'info',
          text: `Checking Row #${evt.rowNumber} (${evt.name || evt.profileUrl})...`,
        });
      } else if (evt.type === 'row_done') {
        setPendingApproval(null);
        setOutcomesByRow((prev) => ({
          ...prev,
          [evt.result.rowNumber]: evt.result,
        }));
        if (evt.preview) {
          setSheet((prev) => (prev ? { ...prev, preview: evt.preview } : prev));
        }
      } else if (evt.type === 'waiting') {
        setActiveRowNumber(null);
        setRunBanner({
          kind: 'info',
          text: `Waiting ${Math.round(evt.waitMs / 1000)}s before Row #${evt.nextRowNumber}...`,
        });
      } else if (evt.type === 'paused') {
        setRunStatus('paused');
        setRunBanner({ kind: 'info', text: evt.reason || 'Automation paused.' });
      } else if (evt.type === 'resumed') {
        setRunStatus('running');
        setManualReview(null);
        setRunBanner({ kind: 'info', text: evt.reason || 'Automation resumed.' });
      } else if (evt.type === 'approval_required') {
        setRunStatus('awaiting_approval');
        setPendingApproval(evt);
        setRunBanner({
          kind: 'info',
          text: `Manual approval requested for Row #${evt.rowNumber} (${evt.name || 'Prospect'}).`,
        });
      } else if (evt.type === 'approval_resolved') {
        setPendingApproval(null);
        setRunStatus('running');
      } else if (evt.type === 'note_quota_fallback') {
        setRunBanner({
          kind: 'info',
          text: evt.reason || 'Note quota reached — continuing with "Send without a note" fallback.',
        });
      } else if (evt.type === 'manual_review_required') {
        setRunStatus('manual_review');
        setManualReview(evt);
        setRunBanner({
          kind: 'error',
          text: `Paused for manual review: ${evt.reason}`,
        });
      } else if (evt.type === 'run_finished') {
        setActiveRowNumber(null);
        setIsRunning(false);
        setRunStatus('idle');
        setPendingApproval(null);
        setManualReview(null);
        if (evt.summary) setRunSummary(evt.summary);
        if (evt.results) {
          const map = {};
          evt.results.forEach((r) => {
            map[r.rowNumber] = r;
          });
          setOutcomesByRow(map);
        }
        const halted = evt.summary?.haltedReason ? ` (${evt.summary.haltedReason})` : '';
        const failedSync = !evt.summary?.dryRun
          ? (evt.results || []).find((r) => r.sheetSynced === false && r.sheetSyncError)
          : null;
        const syncNote = failedSync
          ? ` Google Sheet auto-update failed: ${failedSync.sheetSyncError}`
          : '';
        setRunBanner({
          kind: evt.summary?.haltedReason || failedSync ? 'error' : 'success',
          text: evt.summary?.dryRun
            ? `Preview complete: checked ${evt.summary?.processed ?? 0} profile(s)${halted || ' (0 invites sent — switch Mode to "Send invites (Live)" to send)'}.`
            : `Batch complete: checked ${evt.summary?.processed ?? 0} profile(s)${halted}.${syncNote}`,
        });
      }
    });

    evtSource.addEventListener('run_error', (e) => {
      const d = JSON.parse(e.data);
      setActiveRowNumber(null);
      setIsRunning(false);
      setRunStatus('idle');
      setPendingApproval(null);
      setManualReview(null);
      setRunBanner({ kind: 'error', text: d.error || 'Run failed.' });
    });

    return () => evtSource.close();
  }, []);

  const handleLoadSheet = async () => {
    const trimmed = sheetUrl.trim();
    if (!trimmed) {
      setSheetBanner({ kind: 'error', text: 'Paste a Google Sheet URL first.' });
      return;
    }
    setLoadingSheet(true);
    setSheetBanner({ kind: 'info', text: 'Loading Google Sheet...' });
    try {
      const res = await fetch('/api/sheets/load', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed, maxNoteLength: config.maxNoteLength }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load sheet');
      setSheet(data);
      setConfig((prev) => ({
        ...prev,
        autoSync: prev.runMode === 'live',
      }));
      setOutcomesByRow({});
      setRunSummary(null);
      setSheetBanner({
        kind: 'success',
        text: `Loaded ${data.preview.total} rows from "${data.sheetTitle || 'First Sheet'}".`,
      });
    } catch (err) {
      setSheetBanner({ kind: 'error', text: err.message });
    } finally {
      setLoadingSheet(false);
    }
  };

  const handleUploadFile = async (file) => {
    const ext = file.name.split('.').pop()?.toLowerCase();
    if (ext !== 'csv' && ext !== 'xlsx') {
      setSheetBanner({
        kind: 'error',
        text: 'Unsupported file type. Please upload a .xlsx or .csv file.',
      });
      return;
    }
    setLoadingSheet(true);
    setSheetBanner({ kind: 'info', text: `Reading "${file.name}" (read-only)...` });
    try {
      let res;
      if (ext === 'csv') {
        const csvText = await file.text();
        res = await fetch('/api/sheets/import-csv', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name,
            csvText,
            maxNoteLength: config.maxNoteLength,
          }),
        });
      } else {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        const chunkSize = 0x4000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        const base64 = btoa(binary);
        res = await fetch('/api/sheets/import-xlsx', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name,
            base64,
            maxNoteLength: config.maxNoteLength,
          }),
        });
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to read file');
      setSheetUrl('');
      setSheet(data);
      setConfig((prev) => ({
        ...prev,
        autoSync: prev.runMode === 'live',
      }));
      setOutcomesByRow({});
      setRunSummary(null);
      setSheetBanner({
        kind: 'success',
        text: `Loaded ${data.preview.total} rows from "${data.sheetTitle || file.name}" (${data.preview.eligible} eligible, ${data.preview.skippedPriorExport || 0} prior-export skipped, ${data.preview.needsReview || 0} flagged for review).`,
      });
    } catch (err) {
      setSheetBanner({ kind: 'error', text: err.message });
    } finally {
      setLoadingSheet(false);
    }
  };

  const handleOpenAuth = async () => {
    const switchAccount = authReady;
    setAuthOpening(true);
    setRunBanner({
      kind: 'info',
      text: switchAccount
        ? `Clearing previous LinkedIn session and opening ${browserName}...`
        : `Opening ${browserName} for manual LinkedIn login...`,
    });
    try {
      const res = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ switchAccount }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAuthOpening(false);
        setRunBanner({ kind: 'error', text: data.error });
        return;
      }
      setRunBanner((prev) =>
        prev?.kind === 'success'
          ? prev
          : {
              kind: 'info',
              text: data.switchAccount
                ? `Cleared previous session. Sign into your new LinkedIn account in ${data.browserName || browserName}.`
                : `Sign into LinkedIn in the ${data.browserName || browserName} window. It will close automatically once signed in.`,
            },
      );
    } catch (err) {
      setAuthOpening(false);
      setRunBanner({ kind: 'error', text: err.message || 'Could not open LinkedIn login window.' });
    }
  };

  const handleStartRun = async () => {
    const dryRun = config.runMode === 'dry';
    if (!dryRun) {
      const ok = window.confirm(
        'This will send real LinkedIn connection invites within your configured delays and batch limit. Continue?',
      );
      if (!ok) return;
    }
    setOutcomesByRow({});
    setRunSummary(null);
    setPendingApproval(null);
    setManualReview(null);
    setIsRunning(true);
    setRunStatus('running');
    setRunBanner({
      kind: 'info',
      text: dryRun
        ? `Running safe preview in ${browserName} (nothing will be sent)...`
        : `Starting cautious outreach in ${browserName}...`,
    });

    try {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dryRun,
          autoSync: config.autoSync,
          requireApproval: config.requireApproval,
          fallbackSendWithoutNote: config.fallbackSendWithoutNote,
          maxPerRun: config.maxPerRun,
          maxNoteLength: config.maxNoteLength,
          minDelaySec: config.minDelaySec,
          maxDelaySec: config.maxDelaySec,
          minActionDelayMs: config.minActionDelayMs,
          maxActionDelayMs: config.maxActionDelayMs,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setIsRunning(false);
        setRunStatus('idle');
        setRunBanner({ kind: 'error', text: data.error });
      }
    } catch (err) {
      setIsRunning(false);
      setRunStatus('idle');
      setRunBanner({ kind: 'error', text: err.message || 'Failed to start run.' });
    }
  };

  const handlePauseRun = async () => {
    try {
      const res = await fetch('/api/pause', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setRunBanner({ kind: 'error', text: data.error });
      }
    } catch (err) {
      setRunBanner({ kind: 'error', text: err.message || 'Failed to pause run.' });
    }
  };

  const handleResumeRun = async () => {
    try {
      const res = await fetch('/api/resume', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setRunBanner({ kind: 'error', text: data.error });
        return;
      }
      setManualReview(null);
    } catch (err) {
      setRunBanner({ kind: 'error', text: err.message || 'Failed to resume run.' });
    }
  };

  const handleApproveDecision = async (decision) => {
    try {
      const res = await fetch('/api/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
      const data = await res.json();
      if (!res.ok) {
        setRunBanner({ kind: 'error', text: data.error });
        return;
      }
      setPendingApproval(null);
    } catch (err) {
      setRunBanner({ kind: 'error', text: err.message || 'Failed to submit approval decision.' });
    }
  };

  const handleStopRun = async () => {
    setPendingApproval(null);
    setManualReview(null);
    setRunBanner({ kind: 'info', text: 'Stop requested — halting cleanly after current step.' });
    try {
      const res = await fetch('/api/stop', { method: 'POST' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setRunBanner({ kind: 'error', text: data.error || 'Failed to stop run.' });
      }
    } catch (err) {
      setRunBanner({ kind: 'error', text: err.message || 'Failed to stop run.' });
    }
  };

  const handleSyncSheet = async () => {
    setSyncing(true);
    setRunBanner({ kind: 'info', text: 'Syncing status columns back to Google Sheet...' });
    try {
      const res = await fetch('/api/sheets/sync', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Sync failed');
      if (Array.isArray(data.results)) {
        const map = {};
        data.results.forEach((r) => {
          map[r.rowNumber] = r;
        });
        setOutcomesByRow(map);
      }
      setRunBanner({
        kind: 'success',
        text: `Updated ${data.updatedCells} cell(s) in Google Sheets.`,
      });
    } catch (err) {
      setRunBanner({ kind: 'error', text: err.message });
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="container">
      <HeaderBar
        authReady={authReady}
        authOpening={authOpening}
        isRunning={isRunning}
        onOpenAuth={handleOpenAuth}
      />

      <SheetLoaderCard
        sheetUrl={sheetUrl}
        onSheetUrlChange={setSheetUrl}
        onLoadSheet={handleLoadSheet}
        onUploadFile={handleUploadFile}
        loading={loadingSheet}
        isRunning={isRunning}
        sheet={sheet}
        sheetSync={sheetSync}
        banner={sheetBanner}
      />

      <RunControlsCard
        config={config}
        onConfigChange={setConfig}
        isRunning={isRunning}
        authOpening={authOpening}
        runStatus={runStatus}
        pendingApproval={pendingApproval}
        manualReview={manualReview}
        runSummary={runSummary}
        hasRows={Boolean(sheet?.preview?.rows?.length)}
        hasResults={Object.keys(outcomesByRow).length > 0}
        canSync={Boolean(
          sheet?.spreadsheetId &&
            runSummary?.dryRun === false &&
            Object.values(outcomesByRow).some(
              (r) =>
                r.sheetSynced !== true &&
                !r.skippedBeforeVisit &&
                !r.deferred &&
                r.newStatus !== 'Manual Review Required' &&
                r.newStatus !== 'Needs Review' &&
                !String(r.requestStatus || '').startsWith('Dry Run -'),
            ),
        )}
        syncing={syncing}
        onStartRun={handleStartRun}
        onPauseRun={handlePauseRun}
        onResumeRun={handleResumeRun}
        onApproveDecision={handleApproveDecision}
        onStopRun={handleStopRun}
        onSyncSheet={handleSyncSheet}
        onOpenShot={(shotPath, title) => setScreenshot({ path: shotPath, title })}
        banner={runBanner}
      />

      <ProfilesTable
        rows={sheet?.preview?.rows || []}
        maxNoteLength={config.maxNoteLength}
        browserName={browserName}
        activeRowNumber={activeRowNumber}
        outcomesByRow={outcomesByRow}
        onOpenShot={(shotPath, title) => setScreenshot({ path: shotPath, title })}
      />

      <ScreenshotModal screenshot={screenshot} onClose={() => setScreenshot(null)} />
    </div>
  );
}
