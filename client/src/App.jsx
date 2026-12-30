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
  const [loadingSheet, setLoadingSheet] = useState(false);
  const [sheetBanner, setSheetBanner] = useState(null);

  const [config, setConfig] = useState({
    runMode: 'dry',
    autoSync: false,
    maxPerRun: 5,
    maxNoteLength: 200,
    minDelaySec: 8,
    maxDelaySec: 15,
  });

  const [isRunning, setIsRunning] = useState(false);
  const [activeRowNumber, setActiveRowNumber] = useState(null);
  const [outcomesByRow, setOutcomesByRow] = useState({});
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
        setActiveRowNumber(data.activeRowNumber ?? null);
        if (data.sheet) {
          setSheet(data.sheet);
          if (data.sheet.url) setSheetUrl(data.sheet.url);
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
            kind: 'info',
            text:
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
      setRunBanner({ kind: 'error', text: d.error || 'Brave login failed.' });
    });

    evtSource.addEventListener('progress', (e) => {
      const evt = JSON.parse(e.data);
      if (evt.type === 'row_start') {
        setActiveRowNumber(evt.rowNumber);
        setRunBanner({
          kind: 'info',
          text: `Checking Row #${evt.rowNumber} (${evt.name || evt.profileUrl})...`,
        });
      } else if (evt.type === 'row_done') {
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
      } else if (evt.type === 'run_finished') {
        setActiveRowNumber(null);
        setIsRunning(false);
        if (evt.results) {
          const map = {};
          evt.results.forEach((r) => {
            map[r.rowNumber] = r;
          });
          setOutcomesByRow(map);
        }
        const halted = evt.summary?.haltedReason ? ` (Stopped: ${evt.summary.haltedReason})` : '';
        setRunBanner({
          kind: evt.summary?.haltedReason ? 'error' : 'success',
          text: `${evt.summary?.dryRun ? 'Preview complete' : 'Finished sending'}: checked ${evt.summary?.processed ?? 0} profile(s)${halted}.`,
        });
      }
    });

    evtSource.addEventListener('run_error', (e) => {
      const d = JSON.parse(e.data);
      setActiveRowNumber(null);
      setIsRunning(false);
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
      setOutcomesByRow({});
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
        const chunkSize = 0x8000;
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
      setOutcomesByRow({});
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
    const res = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ switchAccount: authReady }),
    });
    const data = await res.json();
    if (!res.ok) {
      setRunBanner({ kind: 'error', text: data.error });
      return;
    }
    setAuthOpening(true);
    setRunBanner({
      kind: 'info',
      text: data.switchAccount
        ? `Cleared previous session. Sign into your new LinkedIn account in ${data.browserName || browserName}.`
        : `Sign into LinkedIn in the ${data.browserName || browserName} window. It will close automatically once signed in.`,
    });
  };

  const handleStartRun = async () => {
    const dryRun = config.runMode === 'dry';
    if (!dryRun) {
      const ok = window.confirm(
        'This will send real LinkedIn connection invites to eligible people. Continue?',
      );
      if (!ok) return;
    }
    setOutcomesByRow({});
    setIsRunning(true);
    setRunBanner({
      kind: 'info',
      text: dryRun
        ? `Running preview in ${browserName} (nothing will be sent)...`
        : `Sending connection invites in ${browserName}...`,
    });

    try {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dryRun,
          autoSync: config.autoSync,
          maxPerRun: config.maxPerRun,
          maxNoteLength: config.maxNoteLength,
          minDelaySec: config.minDelaySec,
          maxDelaySec: config.maxDelaySec,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setIsRunning(false);
        setRunBanner({ kind: 'error', text: data.error });
      }
    } catch (err) {
      setIsRunning(false);
      setRunBanner({ kind: 'error', text: err.message || 'Failed to start run.' });
    }
  };

  const handleStopRun = async () => {
    await fetch('/api/stop', { method: 'POST' });
    setRunBanner({ kind: 'info', text: 'Stop requested—halting cleanly after current step.' });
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
      <HeaderBar authReady={authReady} authOpening={authOpening} onOpenAuth={handleOpenAuth} />

      <SheetLoaderCard
        sheetUrl={sheetUrl}
        onSheetUrlChange={setSheetUrl}
        onLoadSheet={handleLoadSheet}
        onUploadFile={handleUploadFile}
        loading={loadingSheet}
        sheet={sheet}
        banner={sheetBanner}
      />

      <RunControlsCard
        config={config}
        onConfigChange={setConfig}
        isRunning={isRunning}
        hasRows={Boolean(sheet?.preview?.rows?.length)}
        canSync={Boolean(
          sheet?.spreadsheetId &&
            Object.values(outcomesByRow).some(
              (r) => !r.skippedBeforeVisit && !r.deferred && r.requestStatus !== 'Dry Run - Ready',
            ),
        )}
        syncing={syncing}
        onStartRun={handleStartRun}
        onStopRun={handleStopRun}
        onSyncSheet={handleSyncSheet}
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

