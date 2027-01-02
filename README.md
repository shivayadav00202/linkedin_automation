# LinkedIn Connection Manager

Automates cautious, personalized LinkedIn connection requests from a Google Sheet or read-only local workbook (`.xlsx` / `.csv` / `.json`) using **Playwright (Brave or Google Chrome persistent session)**, a **minimal React UI**, and **Google Sheets integration** with preview mode, manual approval/review controls, note-quota fallback, deduplication, and safety guardrails.

## Architecture

1. **Google Sheets & Local Workbooks (`src/gsheets-bridge.js`, `src/sheets-io.js`, `src/xlsx-reader.js`):** Supports permanent **Google Service Account** read/write sync (`service-account.json` or `.env`), Antigravity `gsheets` CLI / link-shared CSV fallback, read-only local `.xlsx` / `.csv` / `.json` uploads, and one-click **Download CSV** results export.
2. **Validation & Deduplication (`src/validation.js`):** Normalizes LinkedIn `/in/` URLs, auto-skips rows matching prior outreach exports (`Skipped - Prior Export`), flags notes over `200` chars (`Needs Review`) without trimming, skips already-handled rows (`Sent`, `Pending`, `Accepted`, `Message Sent`, `Skipped`), and blocks duplicates across both the loaded sheet and `runs/outreach-history.json`.
3. **Browser Automation (`src/linkedin-bot.js`):** Uses Brave when installed (`.brave-profile/`) and **automatically falls back to Google Chrome** (`channel: 'chrome'` + `.chrome-profile/`) if Brave is absent (or force Chrome via `--browser chrome` / `BROWSER=chrome`). Uses event-based DOM waits, contextual moderate variable delays, `"Send without a note"` fallback when note quota is reached, and unmodified post-acceptance follow-up DMs.
4. **React Web UI (`client/` + `src/server.js`):** Light-mode dashboard (`http://127.0.0.1:3456`) with Google Sheet link or `.xlsx`/`.csv` upload, batch/delay bounds, manual approval & security review gates, Pause/Resume/Stop controls, filters, pagination, and preview modal.
5. **Audit Logs (`runs/`):** Writes incremental per-row JSONL trails, `runs/latest-results.json`, `runs/outreach-history.json`, and preview screenshots.

## Setup (New Machine)

```bash
npm install
npm run build:ui
npm run auth
```

- `npm run auth` opens Brave (or Chrome if Brave isn't installed) at LinkedIn login and automatically saves the session once your feed loads.
- Pass `--browser chrome` (e.g. `npm run auth -- --browser chrome` or `BROWSER=chrome npm run ui`) to use Google Chrome explicitly.
- Use `npm run auth -- --switch` (or **Switch account** in the UI) to clear the previous LinkedIn session and log into another account.
- **Windows 1-click start for managers:** Double-click `start-dashboard.bat` (auto-installs if needed, builds the UI, starts the local server, and opens `http://127.0.0.1:3456`).

### Permanent Google Sheets Auto-Sync (Recommended for Managers & Deployments)

To make **Load Sheet**, live per-row auto-sync, and **Update Google Sheet** work permanently on any machine without needing Antigravity or manual CLI logins:

1. In [Google Cloud Console](https://console.cloud.google.com/), create/select a project and enable **Google Sheets API**.
2. Go to **IAM & Admin -> Service Accounts -> Create Service Account** -> download a **JSON key**.
3. Save that file in the project root as `service-account.json` (gitignored automatically) **or** configure `.env` from `.env.example` (`GOOGLE_SERVICE_ACCOUNT_FILE` / `GOOGLE_SERVICE_ACCOUNT_JSON`).
4. Open your Google Sheet -> click **Share** -> add the service account email (`...@...iam.gserviceaccount.com`) as **Editor** (the dashboard shows a **Copy email** badge automatically when configured).

For remote VM/VPS deployments behind a reverse proxy, set `HOST=0.0.0.0` and `DASHBOARD_PASSWORD=<strong-password>` in `.env`.

## Usage

### Option 1: React Web UI (Recommended)

```bash
npm run ui
```

Open `http://127.0.0.1:3456`:
1. Paste your Google Sheet URL (or click **Upload .xlsx / .csv**) and review validation counts.
2. Keep **Preview only (0 sent)** selected and click **Run Preview** to verify rows safely.
3. Switch Mode to **Send invites (Live)**, configure delays / batch size / manual approval as needed, and click **Send Invites** when ready.

### Option 2: CLI

```bash
npm run validate -- --sheet "<GOOGLE_SHEET_URL>" --max-note-chars 200
npm run dry-run -- --sheet "<GOOGLE_SHEET_URL>" --max 5 --max-note-chars 200
npm run run:live -- --sheet "<GOOGLE_SHEET_URL>" --max 5 --max-note-chars 200
npm run sync -- --sheet "<GOOGLE_SHEET_URL>"
```

*(Pass `--input data/sample.template.json` or a local `.xlsx`/`.csv` instead of `--sheet`, `--require-approval` for step-by-step confirmation, `--no-fallback-without-note` to halt at note quota, `--no-history` on `validate` to ignore `runs/outreach-history.json`, and `--no-sync` to disable automatic per-row Google Sheet updates during `--live --sheet`.)*

## Safety Guardrails Built In

- **Preview by default:** `Send` is never clicked unless Live mode (`--live` or `Send invites (Live)`) is explicitly selected.
- **Duplicate prevention:** Automatically skips rows already marked `Sent`, `Pending`, `Accepted`, `Message Sent`, `Skipped`, or `Skipped - Prior Export`, as well as duplicate profile URLs in the sheet or local history.
- **Scoped selectors & event-based waits:** Profile actions are scoped to the top profile card (`main section:first-of-type`) and wait for DOM actionability and modal readiness before interacting.
- **Auto-pause on risk:** Pauses for manual review on login redirects, CAPTCHAs/security checks, weekly/messaging limit warnings, or account restrictions without attempting to bypass security checks.
- **Safe moderate variable defaults:** Live runs pace requests with `12–40s` contextual variable delays (`2–7s` dry-run, `500–1,800ms` intra-step) and cap batches (`--max 5` default, `20` hard cap).

## Testing

```bash
npm test
```
