import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveBrowserLaunchConfig, runOutreachBatch } from '../src/linkedin-bot.js';
import { syncSingleRowToGoogleSheet } from '../src/gsheets-bridge.js';

const HEADERS = [
  'Name',
  'LinkedIn Profile URL',
  'Connection Status',
  'Personalized Message',
  'Connection Request Status',
];

function buildProfilePage(bodyHtml) {
  return `<!doctype html>
  <html>
    <head><meta charset="utf-8" /></head>
    <body>
      <main>
        <section style="padding: 40px;">
          ${bodyHtml}
        </section>
      </main>
    </body>
  </html>`;
}

// Fixture 1: Direct Connect -> artdeco-modal -> textarea -> Send -> Pending
const DIRECT_CONNECT_HTML = buildProfilePage(`
  <h1>Alice One</h1>
  <a href="https://www.linkedin.com/" aria-label="Invite Alice One to connect" id="conn-btn">Connect</a>
  <button type="button">Message</button>
  <button type="button">More</button>
  <script>
    document.getElementById('conn-btn').addEventListener('click', (e) => {
      e.preventDefault();
      const overlay = document.createElement('div');
      overlay.className = 'artdeco-modal';
      overlay.setAttribute('role', 'dialog');
      overlay.innerHTML = \`
        <h2>Add a note to your invitation?</h2>
        <button type="button" id="add-note">\n\n  Add a note\n</button>
        <button type="button">Send without a note</button>
      \`;
      document.body.appendChild(overlay);
      document.getElementById('add-note').addEventListener('click', () => {
        overlay.innerHTML = \`
          <h2>Add a note to your invitation</h2>
          <textarea name="message" id="custom-message"></textarea>
          <button type="button" id="send-btn" disabled>\n  Send\n</button>
        \`;
        const ta = document.getElementById('custom-message');
        const sendBtn = document.getElementById('send-btn');
        ta.addEventListener('input', () => {
          sendBtn.disabled = ta.value.trim().length === 0;
        });
        sendBtn.addEventListener('click', () => {
          overlay.remove();
          document.getElementById('conn-btn').outerHTML = '<button type="button" aria-label="Pending, click to withdraw">Pending</button>';
        });
      });
    });
  </script>
`);

// Fixture 2: More -> Connect -> native <dialog open> -> <a>Add a note</a> -> TipTap contenteditable -> Send
const MORE_MENU_TIPTAP_HTML = buildProfilePage(`
  <h1>Bob Two</h1>
  <p>Winner of 1st place hackathon</p>
  <button type="button" aria-label="Follow Bob Two">Follow</button>
  <button type="button" id="more-btn">\n  More\n</button>
  <div id="more-menu" role="menu" style="display:none;">
    <a role="menuitem" href="https://www.linkedin.com/" aria-label="Invite Bob Two to connect" id="menu-conn">\n  Connect\n</a>
  </div>
  <script>
    const menu = document.getElementById('more-menu');
    document.getElementById('more-btn').addEventListener('click', () => {
      menu.style.display = 'block';
    });
    document.getElementById('menu-conn').addEventListener('click', (e) => {
      e.preventDefault();
      menu.style.display = 'none';
      const dlg = document.createElement('dialog');
      dlg.setAttribute('open', '');
      dlg.innerHTML = \`
        <p>Add a note to your invitation?</p>
        <a href="#" id="add-note-link">Add a note</a>
        <button type="button">Send without a note</button>
      \`;
      document.body.appendChild(dlg);
      document.getElementById('add-note-link').addEventListener('click', (ev) => {
        ev.preventDefault();
        dlg.innerHTML = \`
          <p>Add a note to your invitation</p>
          <div contenteditable="true" role="textbox" aria-placeholder="Ex: We know each other from..." id="tiptap"></div>
          <p>Send unlimited, longer invites with Premium.</p>
          <button type="button" id="send-btn" disabled>Send</button>
        \`;
        const box = document.getElementById('tiptap');
        const sendBtn = document.getElementById('send-btn');
        box.addEventListener('input', () => {
          sendBtn.disabled = box.textContent.trim().length === 0;
        });
        sendBtn.addEventListener('click', () => {
          dlg.removeAttribute('open');
          dlg.remove();
        });
      });
    });
  </script>
`);

const ACCEPTED_HTML = buildProfilePage(`
  <h1>Carol Accepted</h1>
  <span>\n  1st\n</span>
  <button type="button">Message</button>
`);

const PENDING_HTML = buildProfilePage(`
  <h1>Dave Pending</h1>
  <button type="button" aria-label="Pending, click to withdraw invitation">Pending</button>
`);

const FOLLOW_ONLY_HTML = buildProfilePage(`
  <h1>Eve Follow</h1>
  <button type="button" aria-label="Follow Eve Follow">Follow</button>
  <button type="button" id="more-btn">More</button>
  <div id="more-menu" role="menu" style="display:none;">
    <a role="menuitem" href="#">Save to PDF</a>
  </div>
  <script>
    document.getElementById('more-btn').addEventListener('click', () => {
      document.getElementById('more-menu').style.display = 'block';
    });
  </script>
`);

const LIMIT_REACHED_HTML = buildProfilePage(`
  <h1>Frank Limit</h1>
  <a href="#" aria-label="Invite Frank Limit to connect" id="conn-btn">Connect</a>
  <script>
    document.getElementById('conn-btn').addEventListener('click', (e) => {
      e.preventDefault();
      const dlg = document.createElement('dialog');
      dlg.setAttribute('open', '');
      dlg.innerHTML = \`
        <p>Add a note to your invitation</p>
        <p>0 personalized invitations remaining for this month</p>
        <button type="button" aria-label="Dismiss">Cancel</button>
        <button type="button" disabled>Send</button>
      \`;
      document.body.appendChild(dlg);
    });
  </script>
`);

test('runOutreachBatch handles direct connect, More->TipTap, deduplication, status detection, limit halt, and per-row Sheet sync', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'li-e2e-'));
  const profileDir = path.join(tmpRoot, 'brave-profile');
  const runsDir = path.join(tmpRoot, 'runs');
  const sheetCalls = [];

  const mockCli = async (args) => {
    sheetCalls.push(args);
    return 'Wrote 1 rows.';
  };

  const rows = [
    {
      rowNumber: 2,
      Name: 'Already Sent',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/already-sent/',
      'Connection Status': 'Pending',
      'Personalized Message': 'Should not be visited',
      'Connection Request Status': 'Sent',
    },
    {
      rowNumber: 3,
      Name: 'Alice One',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/alice-one/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Alice, great connecting!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 4,
      Name: 'Alice Duplicate',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/alice-one?trk=feed',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Duplicate should be blocked!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 5,
      Name: 'Bob Two',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/bob-two/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Bob, loved your engineering post!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 6,
      Name: 'Carol Accepted',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/carol-accepted/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Carol!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 7,
      Name: 'Dave Pending',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/dave-pending/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Dave!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 8,
      Name: 'Eve Follow',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/eve-follow/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Eve!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 9,
      Name: 'Frank Limit',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/frank-limit/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Frank!',
      'Connection Request Status': 'Not Sent',
    },
  ];

  const visitedUrls = [];
  const routeMap = {
    'https://www.linkedin.com/feed/': '<html><body><h1>Home Feed</h1></body></html>',
    'https://www.linkedin.com/in/alice-one/': DIRECT_CONNECT_HTML,
    'https://www.linkedin.com/in/bob-two/': MORE_MENU_TIPTAP_HTML,
    'https://www.linkedin.com/in/carol-accepted/': ACCEPTED_HTML,
    'https://www.linkedin.com/in/dave-pending/': PENDING_HTML,
    'https://www.linkedin.com/in/eve-follow/': FOLLOW_ONLY_HTML,
    'https://www.linkedin.com/in/frank-limit/': LIMIT_REACHED_HTML,
  };

  try {
    const outcome = await runOutreachBatch(rows, {
      dryRun: false,
      headless: true,
      maxPerRun: 10,
      maxNoteLength: 200,
      minDelayMs: 50,
      maxDelayMs: 50,
      profileDir,
      runsDir,
      onContextCreated: async (context) => {
        await context.route('https://www.linkedin.com/**', async (route) => {
          const url = route.request().url();
          visitedUrls.push(url);
          const html = routeMap[url];
          if (html) {
            await route.fulfill({ status: 200, contentType: 'text/html', body: html });
          } else {
            await route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' });
          }
        });
      },
      onRowProcessed: (item) =>
        syncSingleRowToGoogleSheet({
          spreadsheetId: 'MOCK_SHEET',
          sheetTitle: 'Tracker',
          headers: HEADERS,
          item,
          cliRunner: mockCli,
        }),
    });

    assert.equal(
      outcome.summary.haltedReason,
      'LinkedIn monthly personalized invitation limit reached (0 remaining)',
    );
    assert.equal(outcome.summary.processed, 6);

    const byRow = new Map(outcome.results.map((r) => [r.rowNumber, r]));
    assert.equal(byRow.get(2).skippedBeforeVisit, true);
    assert.equal(byRow.get(4).requestStatus, 'Skipped');
    assert.match(byRow.get(4).note, /Duplicate profile URL/);
    assert.equal(visitedUrls.includes('https://www.linkedin.com/in/already-sent/'), false);

    assert.equal(byRow.get(3).newStatus, 'Pending');
    assert.equal(byRow.get(3).requestStatus, 'Sent');
    assert.equal(byRow.get(3).sheetSynced, true);

    assert.equal(byRow.get(5).newStatus, 'Pending');
    assert.equal(byRow.get(5).requestStatus, 'Sent');
    assert.equal(byRow.get(5).sheetSynced, true);

    assert.equal(byRow.get(6).newStatus, 'Accepted');
    assert.equal(byRow.get(6).requestStatus, 'Already Connected');

    assert.equal(byRow.get(7).newStatus, 'Pending');
    assert.equal(byRow.get(7).requestStatus, 'Already Pending');

    assert.equal(byRow.get(8).newStatus, 'Skipped');
    assert.equal(byRow.get(8).requestStatus, 'Skipped');

    // Halted row preserves Not Connected / Not Sent and does not corrupt Sheet
    assert.equal(byRow.get(9).newStatus, 'Not Connected');
    assert.equal(byRow.get(9).requestStatus, 'Not Sent');
    assert.equal(byRow.get(9).sheetSynced, undefined);

    assert.deepEqual(sheetCalls, [
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!C3", 'Pending'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!E3", 'Sent'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!C5", 'Pending'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!E5", 'Sent'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!C6", 'Accepted'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!E6", 'Already Connected'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!C7", 'Pending'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!E7", 'Already Pending'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!C8", 'Skipped'],
      ['mutate', 'write', 'MOCK_SHEET', "'Tracker'!E8", 'Skipped'],
    ]);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('resolveBrowserLaunchConfig supports auto fallback to Chrome and explicit browser modes', () => {
  const fallback = resolveBrowserLaunchConfig({ browser: 'auto' }, { existsSync: () => false });
  assert.equal(fallback.browserName, 'Chrome');
  assert.equal(fallback.channel, 'chrome');
  assert.equal(fallback.executablePath, null);
  assert.match(fallback.profileDir, /\.chrome-profile$/);

  const braveAuto = resolveBrowserLaunchConfig({ browser: 'auto' }, { existsSync: () => true });
  assert.equal(braveAuto.browserName, 'Brave');
  assert.equal(braveAuto.channel, null);
  assert.match(braveAuto.profileDir, /\.brave-profile$/);

  const forcedChrome = resolveBrowserLaunchConfig({ browser: 'chrome' }, { existsSync: () => true });
  assert.equal(forcedChrome.browserName, 'Chrome');
  assert.equal(forcedChrome.channel, 'chrome');
  assert.match(forcedChrome.profileDir, /\.chrome-profile$/);

  assert.throws(
    () => resolveBrowserLaunchConfig({ browser: 'safari' }),
    /Unsupported browser/i,
  );
});

test('runOutreachBatch runs cleanly in Google Chrome (channel: chrome)', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'li-chrome-e2e-'));
  const profileDir = path.join(tmpRoot, 'chrome-profile');
  const runsDir = path.join(tmpRoot, 'runs');

  const rows = [
    {
      rowNumber: 2,
      Name: 'Bob Chrome',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/bob-chrome/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Bob from Chrome test!',
      'Connection Request Status': 'Not Sent',
    },
  ];

  try {
    const outcome = await runOutreachBatch(rows, {
      browser: 'chrome',
      dryRun: false,
      headless: true,
      maxPerRun: 1,
      maxNoteLength: 200,
      minDelayMs: 50,
      maxDelayMs: 50,
      profileDir,
      runsDir,
      onContextCreated: async (context) => {
        await context.route('https://www.linkedin.com/**', async (route) => {
          const url = route.request().url();
          if (url === 'https://www.linkedin.com/feed/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
          } else if (url === 'https://www.linkedin.com/in/bob-chrome/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: MORE_MENU_TIPTAP_HTML });
          } else {
            await route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' });
          }
        });
      },
    });

    assert.equal(outcome.summary.haltedReason, null);
    assert.equal(outcome.results[0].newStatus, 'Pending');
    assert.equal(outcome.results[0].requestStatus, 'Sent');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('runOutreachBatch dry-run captures screenshot without clicking Send and handles unavailable/email-gated profiles', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'li-dry-e2e-'));
  const profileDir = path.join(tmpRoot, 'brave-profile');
  const runsDir = path.join(tmpRoot, 'runs');
  let sheetWrites = 0;

  const EMAIL_GATED_HTML = buildProfilePage(`
    <h1>Email Person</h1>
    <a href="#" aria-label="Invite Email Person to connect" id="conn-btn">Connect</a>
    <script>
      document.getElementById('conn-btn').addEventListener('click', (e) => {
        e.preventDefault();
        const dlg = document.createElement('dialog');
        dlg.setAttribute('open', '');
        dlg.innerHTML = '<p>Please enter their email to connect</p><input name="email" type="email" />';
        document.body.appendChild(dlg);
      });
    </script>
  `);

  const UNAVAILABLE_HTML = buildProfilePage(`<h1>This page doesn’t exist</h1>`);

  const rows = [
    {
      rowNumber: 2,
      Name: 'Missing Profile',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/missing-profile/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 3,
      Name: 'Email Gated',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/email-gated/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 4,
      Name: 'Alice Preview',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/alice-preview/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Alice, preview test!',
      'Connection Request Status': 'Not Sent',
    },
  ];

  try {
    const outcome = await runOutreachBatch(rows, {
      dryRun: true,
      headless: true,
      maxPerRun: 5,
      maxNoteLength: 200,
      minDelayMs: 50,
      maxDelayMs: 50,
      profileDir,
      runsDir,
      onContextCreated: async (context) => {
        await context.route('https://www.linkedin.com/**', async (route) => {
          const url = route.request().url();
          if (url === 'https://www.linkedin.com/feed/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
          } else if (url === 'https://www.linkedin.com/in/missing-profile/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: UNAVAILABLE_HTML });
          } else if (url === 'https://www.linkedin.com/in/email-gated/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: EMAIL_GATED_HTML });
          } else if (url === 'https://www.linkedin.com/in/alice-preview/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: DIRECT_CONNECT_HTML });
          } else {
            await route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' });
          }
        });
      },
      onRowProcessed: async (item) => {
        const res = await syncSingleRowToGoogleSheet({
          spreadsheetId: 'MOCK_SHEET',
          sheetTitle: 'Tracker',
          headers: HEADERS,
          item,
          cliRunner: async () => {
            sheetWrites += 1;
            return 'Wrote 1 rows.';
          },
        });
        return res;
      },
    });

    const byRow = new Map(outcome.results.map((r) => [r.rowNumber, r]));
    assert.equal(byRow.get(2).newStatus, 'Skipped');
    assert.match(byRow.get(2).note, /not found or unavailable/i);
    assert.equal(byRow.get(3).newStatus, 'Not Connected');
    assert.equal(byRow.get(3).requestStatus, 'Skipped');
    assert.match(byRow.get(3).note, /email verification/i);
    assert.equal(byRow.get(4).newStatus, 'Not Connected');
    assert.equal(byRow.get(4).requestStatus, 'Dry Run - Ready');
    assert.ok(byRow.get(4).screenshotPath);
    const stat = await fs.stat(byRow.get(4).screenshotPath);
    assert.ok(stat.size > 0);
    // Dry-run mode must never mutate the Google Sheet
    assert.equal(sheetWrites, 0);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('runOutreachBatch respects shouldStop() mid-run without visiting remaining rows', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'li-stop-e2e-'));
  const profileDir = path.join(tmpRoot, 'brave-profile');
  const runsDir = path.join(tmpRoot, 'runs');
  const visited = [];
  let stopNow = false;

  const rows = [
    {
      rowNumber: 2,
      Name: 'First User',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/first-user/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi First!',
      'Connection Request Status': 'Not Sent',
    },
    {
      rowNumber: 3,
      Name: 'Second User',
      'LinkedIn Profile URL': 'https://www.linkedin.com/in/second-user/',
      'Connection Status': 'Not checked',
      'Personalized Message': 'Hi Second!',
      'Connection Request Status': 'Not Sent',
    },
  ];

  try {
    const outcome = await runOutreachBatch(rows, {
      dryRun: true,
      headless: true,
      maxPerRun: 5,
      maxNoteLength: 200,
      minDelayMs: 50,
      maxDelayMs: 50,
      profileDir,
      runsDir,
      shouldStop: () => stopNow,
      onProgress: (evt) => {
        if (evt.type === 'row_done' && evt.result.rowNumber === 2) {
          stopNow = true;
        }
      },
      onContextCreated: async (context) => {
        await context.route('https://www.linkedin.com/**', async (route) => {
          const url = route.request().url();
          visited.push(url);
          if (url === 'https://www.linkedin.com/feed/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
          } else {
            await route.fulfill({ status: 200, contentType: 'text/html', body: PENDING_HTML });
          }
        });
      },
    });

    assert.equal(outcome.summary.haltedReason, 'Stopped by user');
    assert.equal(outcome.summary.processed, 1);
    assert.equal(visited.includes('https://www.linkedin.com/in/first-user/'), true);
    assert.equal(visited.includes('https://www.linkedin.com/in/second-user/'), false);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('runOutreachBatch enforces prior-export skips, flags >200-char notes without trimming, records Failed cleanly, and keeps writeBack off', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'li-prospect-rules-'));
  const profileDir = path.join(tmpRoot, 'brave-profile');
  const runsDir = path.join(tmpRoot, 'runs');
  const visited = [];
  let sheetWriteAttempted = 0;

    const NO_TEXTAREA_HTML = buildProfilePage(`
    <h1>Broken Modal Person</h1>
    <a href="#" aria-label="Invite Broken Modal Person to connect" id="conn-btn">Connect</a>
    <script>
      document.getElementById('conn-btn').addEventListener('click', (e) => {
        e.preventDefault();
        const dlg = document.createElement('dialog');
        dlg.setAttribute('open', '');
        dlg.innerHTML = '<button type="button" id="add-note">Add a note</button>';
        document.body.appendChild(dlg);
      });
    </script>
  `);

  const PREMIUM_UPSELL_AFTER_ADD_NOTE_HTML = buildProfilePage(`
    <h1>Upsell Limit Person</h1>
    <a href="#" aria-label="Invite Upsell Limit Person to connect" id="conn-btn">Connect</a>
    <script>
      document.getElementById('conn-btn').addEventListener('click', (e) => {
        e.preventDefault();
        const dlg = document.createElement('dialog');
        dlg.setAttribute('open', '');
        dlg.innerHTML = '<button type="button" id="add-note">Add a note</button>';
        document.body.appendChild(dlg);
        document.getElementById('add-note').addEventListener('click', () => {
          dlg.innerHTML = \`
            <h2>Send unlimited personalized invites with Premium</h2>
            <p>You've used all your monthly custom invites. With Premium, personalize every connection request.</p>
            <a href="#">Start Premium for ₹0</a>
            <button type="button" aria-label="Dismiss">×</button>
          \`;
        });
      });
    </script>
  `);

  const rows = [
    {
      rowNumber: 11,
      ID: '1237',
      Person: 'Jordan Prior',
      Company: 'Beta Labs',
      'Previous list / outreach status': 'Matches prior 1,000 export',
      'LinkedIn URL': 'http://www.linkedin.com/in/jordan-prior',
      'Suggested LinkedIn opener': 'Hi Jordan, valid short note.',
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
    {
      rowNumber: 70,
      ID: '1300',
      Person: 'Sam Long Note',
      Company: 'DeltaTech',
      'Previous list / outreach status': 'Not in prior 1,000 export',
      'LinkedIn URL': 'http://www.linkedin.com/in/sam-long',
      'Suggested LinkedIn opener': `Hi Sam, ${'X'.repeat(200)}`,
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
    {
      rowNumber: 8,
      ID: '1234',
      Person: 'Broken Modal Person',
      Company: 'TestCo',
      'Previous list / outreach status': 'Not in prior 1,000 export',
      'LinkedIn URL': 'http://www.linkedin.com/in/broken-modal',
      'Suggested LinkedIn opener': 'Hi there, concise opener.',
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
  ];

  try {
    const outcome = await runOutreachBatch(rows, {
      dryRun: false,
      writeBack: false,
      headless: true,
      actionTimeoutMs: 500,
      maxPerRun: 5,
      maxNoteLength: 200,
      minDelayMs: 50,
      maxDelayMs: 50,
      profileDir,
      runsDir,
      onRowProcessed: async () => {
        sheetWriteAttempted += 1;
        return { updatedCells: 1 };
      },
      onContextCreated: async (context) => {
        await context.route('https://www.linkedin.com/**', async (route) => {
          const url = route.request().url();
          visited.push(url);
          if (url === 'https://www.linkedin.com/feed/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
          } else if (url === 'https://www.linkedin.com/in/broken-modal/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: NO_TEXTAREA_HTML });
          } else {
            await route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' });
          }
        });
      },
    });

    const byRow = new Map(outcome.results.map((r) => [r.rowNumber, r]));
    assert.equal(byRow.get(11).newStatus, 'Skipped - Prior Export');
    assert.equal(byRow.get(11).skippedBeforeVisit, true);
    assert.equal(byRow.get(70).newStatus, 'Needs Review');
    assert.equal(byRow.get(70).skippedBeforeVisit, true);
    assert.equal(byRow.get(8).newStatus, 'Failed');
    assert.equal(byRow.get(8).requestStatus, 'Failed');

    assert.equal(visited.includes('https://www.linkedin.com/in/jordan-prior/'), false);
    assert.equal(visited.includes('https://www.linkedin.com/in/sam-long/'), false);
    assert.equal(visited.includes('https://www.linkedin.com/in/broken-modal/'), true);
    assert.equal(sheetWriteAttempted, 0);

    // Also verify Premium upsell after clicking "Add a note" halts cleanly on first row without visiting the second row
    const upsellVisited = [];
    const upsellOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 8,
          Person: 'Upsell First',
          'LinkedIn URL': 'http://www.linkedin.com/in/upsell-first',
          'Suggested LinkedIn opener': 'Hi there!',
          'Outreach status (editable)': 'Not contacted / verify prior status',
        },
        {
          rowNumber: 9,
          Person: 'Upsell Second',
          'LinkedIn URL': 'http://www.linkedin.com/in/upsell-second',
          'Suggested LinkedIn opener': 'Hi there!',
          'Outreach status (editable)': 'Not contacted / verify prior status',
        },
      ],
      {
        dryRun: true,
        headless: true,
        maxPerRun: 5,
        maxNoteLength: 200,
        minDelayMs: 50,
        maxDelayMs: 50,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            upsellVisited.push(url);
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else {
              await route.fulfill({ status: 200, contentType: 'text/html', body: PREMIUM_UPSELL_AFTER_ADD_NOTE_HTML });
            }
          });
        },
      },
    );
    assert.equal(
      upsellOutcome.summary.haltedReason,
      'LinkedIn monthly personalized invitation limit reached (0 remaining)',
    );
    assert.equal(upsellOutcome.summary.processed, 1);
    assert.equal(upsellVisited.includes('https://www.linkedin.com/in/upsell-first/'), true);
    assert.equal(upsellVisited.includes('https://www.linkedin.com/in/upsell-second/'), false);
    const upsellRow8 = upsellOutcome.results.find((r) => r.rowNumber === 8);
    assert.equal(upsellRow8.newStatus, 'Not Connected');
    assert.ok(upsellRow8.screenshotPath);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

