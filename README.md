# LinkedIn Connection Manager

Automates personalized LinkedIn connection requests from a Google Sheet using **Playwright (Brave or Google Chrome persistent session)**, a **minimal React UI**, and **Google Sheets integration** with preview mode, deduplication, and safety guardrails.

## Architecture

1. **Google Sheets (`src/gsheets-bridge.js`):** Reads rows directly via the `gsheets` CLI (or CSV export for link-shared sheets) and writes back `Connection Status` and `Connection Request Status` per processed row.
2. **Validation & Deduplication (`src/validation.js`):** Normalizes LinkedIn `/in/` URLs, enforces character limits (`200` free / `300` Premium), skips already-handled rows (`Sent`, `Pending`, `Accepted`, `Skipped`), and blocks duplicate profile URLs in the same sheet.
3. **Browser Automation (`src/linkedin-bot.js`):** Uses Brave (`C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe` + `.brave-profile/`) when installed, and **automatically falls back to Google Chrome** (`channel: 'chrome'` + `.chrome-profile/`) if Brave is absent (or force Chrome via `--browser chrome` / `BROWSER=chrome`).
4. **React Web UI (`client/` + `src/server.js`):** Simple light-mode dashboard (`http://127.0.0.1:3456`) with 3 core inputs (`Google Sheet link`, `Mode`, `Max profiles`) and live progress updates.
5. **Audit Logs (`runs/`):** Writes per-row JSONL trails, `runs/latest-results.json`, and preview screenshots.

## Setup (New Machine)

```bash
npm install
npm run build:ui
npm run auth
```

- `npm run auth` opens Brave (or Chrome if Brave isn't installed) at LinkedIn login and automatically saves the session once your feed loads.
- Pass `--browser chrome` (e.g. `npm run auth -- --browser chrome` or `BROWSER=chrome npm run ui`) to use Google Chrome explicitly.
- Use `npm run auth -- --switch` (or **Switch account** in the UI) to clear the previous LinkedIn session and log into another account.

## Usage

### Option 1: React Web UI (Recommended)

```bash
npm run ui
```

Open `http://127.0.0.1:3456`:
1. Paste your Google Sheet URL and click **Load Sheet**.
2. Keep **Preview only (0 sent)** selected and click **Run Preview** to verify rows safely.
3. Switch Mode to **Send invites (Live)** and click **Send Invites** when ready.

### Option 2: CLI

```bash
npm run validate -- --sheet "<GOOGLE_SHEET_URL>" --max-note-chars 200
npm run dry-run -- --sheet "<GOOGLE_SHEET_URL>" --max 5 --max-note-chars 200
npm run run:live -- --sheet "<GOOGLE_SHEET_URL>" --max 5 --max-note-chars 200
npm run sync -- --sheet "<GOOGLE_SHEET_URL>"
```

*(Pass `--input data/sample.template.json` instead of `--sheet` to run against local JSON/CSV files, and `--no-sync` to disable automatic per-row Google Sheet updates during `--live --sheet`.)*

## Safety Guardrails Built In

- **Preview by default:** `Send` is never clicked unless Live mode (`--live` or `Send invites (Live)`) is explicitly selected.
- **Duplicate prevention:** Automatically skips rows already marked `Sent`, `Pending`, `Accepted`, or `Skipped`, as well as duplicate profile URLs.
- **Scoped selectors:** Profile actions are scoped to the top profile card (`main section:first-of-type`) so sidebar suggestions are never clicked.
- **Auto-halt on risk:** Stops automatically on login redirects, CAPTCHAs/security checks, weekly limit toasts, or `0 personalized invitations remaining`.
- **Safe defaults:** Live runs pace requests with `45–120` second random delays and cap batches (`--max 5` default).

## Testing

```bash
npm test
```
