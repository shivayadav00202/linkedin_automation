import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  chooseBetweenProspectDelay,
  resolveBrowserLaunchConfig,
  resolveTimingConfig,
  runOutreachBatch,
  sampleVariedDelay,
} from '../src/linkedin-bot.js';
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

test('resolveTimingConfig provides moderate variable defaults and respects custom bounds', () => {
  const dryTiming = resolveTimingConfig({ dryRun: true });
  assert.deepEqual(dryTiming, {
    minDelayMs: 2_000,
    maxDelayMs: 7_000,
    minActionDelayMs: 500,
    maxActionDelayMs: 1_800,
  });

  const liveTiming = resolveTimingConfig({ dryRun: false });
  assert.deepEqual(liveTiming, {
    minDelayMs: 12_000,
    maxDelayMs: 40_000,
    minActionDelayMs: 500,
    maxActionDelayMs: 1_800,
  });

  const clamped = resolveTimingConfig({
    dryRun: false,
    minDelayMs: 12_000,
    maxDelayMs: 5_000,
    minActionDelayMs: 900,
    maxActionDelayMs: 400,
  });
  assert.deepEqual(clamped, {
    minDelayMs: 12_000,
    maxDelayMs: 12_000,
    minActionDelayMs: 900,
    maxActionDelayMs: 900,
  });
});

test('sampleVariedDelay and chooseBetweenProspectDelay mix moderate baseline with occasional shorter and longer pauses cleanly', () => {
  // Shorter pause stays in lower 35% of range
  const shortDelay = sampleVariedDelay(10_000, 30_000, { mode: 'short', randomFn: () => 0.99 });
  assert.ok(shortDelay >= 10_000 && shortDelay <= 17_000);

  // Longer breather stays in upper 35% of range
  const longerDelay = sampleVariedDelay(10_000, 30_000, { mode: 'longer', randomFn: () => 0 });
  assert.ok(longerDelay >= 23_000 && longerDelay <= 30_000);

  // Moderate mode picks center most of the time, occasional short (roll < 0.15) or longer (roll > 0.85)
  const centerVal = sampleVariedDelay(10_000, 30_000, { mode: 'moderate', randomFn: () => 0.5 });
  assert.ok(centerVal >= 15_000 && centerVal <= 25_000);
  const occasionalShort = sampleVariedDelay(10_000, 30_000, { mode: 'moderate', randomFn: () => 0.05 });
  assert.ok(occasionalShort >= 10_000 && occasionalShort <= 16_000);
  const occasionalLong = sampleVariedDelay(10_000, 30_000, { mode: 'moderate', randomFn: () => 0.95 });
  assert.ok(occasionalLong >= 24_000 && occasionalLong <= 30_000);

  // Contextual selector uses short after skipped/passive visits and longer breather on 4th active outreach
  const passiveDelay = chooseBetweenProspectDelay(
    { dryRun: false },
    { requestStatus: 'Skipped' },
    1,
    { randomFn: () => 0.5 },
  );
  assert.equal(passiveDelay.mode, 'short');
  assert.ok(passiveDelay.waitMs >= 12_000 && passiveDelay.waitMs <= 21_800);

  const breatherDelay = chooseBetweenProspectDelay(
    { dryRun: false },
    { requestStatus: 'Sent' },
    4,
    { randomFn: () => 0.5 },
  );
  assert.equal(breatherDelay.mode, 'longer');
  assert.ok(breatherDelay.waitMs >= 30_200 && breatherDelay.waitMs <= 40_000);
});

test('runOutreachBatch executes workflow steps sequentially with configurable variable intra-step and between-prospect delays (mocked)', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'li-seq-timing-'));
  const profileDir = path.join(tmpRoot, 'brave-profile');
  const runsDir = path.join(tmpRoot, 'runs');

  const eventsTimeline = [];
  // Simulates async UI readiness: Connect button enables 80ms after load; note textarea mounts 70ms after Add a note
  const SEQUENTIAL_HTML = buildProfilePage(`
    <h1>Sequential Prospect</h1>
    <button type="button" aria-label="Invite Sequential Prospect to connect" id="conn-btn" disabled>Connect</button>
    <script>
      setTimeout(() => {
        const btn = document.getElementById('conn-btn');
        btn.disabled = false;
        console.log('TIMELINE:' + JSON.stringify({ step: 'profile_ready', ts: Date.now() }));
      }, 80);
      document.getElementById('conn-btn').addEventListener('click', (e) => {
        e.preventDefault();
        console.log('TIMELINE:' + JSON.stringify({ step: 'connect_clicked', ts: Date.now() }));
        const dlg = document.createElement('dialog');
        dlg.setAttribute('open', '');
        dlg.innerHTML = '<button type="button" id="add-note">Add a note</button>';
        document.body.appendChild(dlg);
        document.getElementById('add-note').addEventListener('click', () => {
          console.log('TIMELINE:' + JSON.stringify({ step: 'add_note_clicked', ts: Date.now() }));
          setTimeout(() => {
            dlg.innerHTML = '<textarea name="message" id="msg"></textarea><button type="button" id="send" disabled>Send</button>';
            const ta = document.getElementById('msg');
            const send = document.getElementById('send');
            ta.addEventListener('input', () => {
              send.disabled = ta.value.trim().length === 0;
            });
            send.addEventListener('click', () => {
              console.log('TIMELINE:' + JSON.stringify({ step: 'send_clicked', ts: Date.now(), msgLen: ta.value.length }));
              dlg.remove();
              document.getElementById('conn-btn').outerHTML = '<button type="button" aria-label="Pending">Pending</button>';
              console.log('TIMELINE:' + JSON.stringify({ step: 'pending_rendered', ts: Date.now() }));
            });
          }, 70);
        });
      });
    </script>
  `);

  const rows = [
    {
      rowNumber: 2,
      Person: 'Sequential One',
      'LinkedIn URL': 'https://www.linkedin.com/in/seq-one/',
      'Suggested LinkedIn opener': 'Hi One, testing sequential flow!',
      'Outreach status (editable)': 'Not Connected',
    },
    {
      rowNumber: 3,
      Person: 'Sequential Two',
      'LinkedIn URL': 'https://www.linkedin.com/in/seq-two/',
      'Suggested LinkedIn opener': 'Hi Two, testing sequential flow!',
      'Outreach status (editable)': 'Not Connected',
    },
  ];

  const waitingEvents = [];
  const rowDoneTimes = [];
  const rowStartTimes = [];

  try {
    const outcome = await runOutreachBatch(rows, {
      dryRun: false,
      headless: true,
      disableHistory: true,
      minDelayMs: 90,
      maxDelayMs: 220,
      minActionDelayMs: 60,
      maxActionDelayMs: 140,
      profileDir,
      runsDir,
      onProgress: (evt) => {
        if (evt.type === 'waiting') waitingEvents.push({ waitMs: evt.waitMs, mode: evt.mode });
        if (evt.type === 'row_start') rowStartTimes.push(Date.now());
        if (evt.type === 'row_done' && !evt.result.skippedBeforeVisit) rowDoneTimes.push(Date.now());
      },
      onContextCreated: async (context) => {
        const attach = (p) => {
          p.on('console', (msg) => {
            const text = msg.text();
            if (text.startsWith('TIMELINE:')) {
              eventsTimeline.push(JSON.parse(text.slice('TIMELINE:'.length)));
            }
          });
        };
        context.pages().forEach(attach);
        context.on('page', attach);
        await context.route('https://www.linkedin.com/**', async (route) => {
          const url = route.request().url();
          if (url === 'https://www.linkedin.com/feed/') {
            return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
          }
          return route.fulfill({ status: 200, contentType: 'text/html', body: SEQUENTIAL_HTML });
        });
      },
    });

    assert.equal(outcome.summary.processed, 2);
    assert.equal(outcome.summary.statusCounts.sent, 2);
    assert.deepEqual(
      eventsTimeline.map((e) => e.step),
      [
        'profile_ready',
        'connect_clicked',
        'add_note_clicked',
        'send_clicked',
        'pending_rendered',
        'profile_ready',
        'connect_clicked',
        'add_note_clicked',
        'send_clicked',
        'pending_rendered',
      ],
    );

    // Every intra-workflow gap respected minActionDelayMs (>= 45ms allowing timer jitter) & completed in order
    for (const pairStart of [0, 5]) {
      assert.ok(eventsTimeline[pairStart + 1].ts - eventsTimeline[pairStart].ts >= 45);
      assert.ok(eventsTimeline[pairStart + 2].ts - eventsTimeline[pairStart + 1].ts >= 45);
      assert.ok(eventsTimeline[pairStart + 3].ts - eventsTimeline[pairStart + 2].ts >= 45);
    }

    // Inter-prospect wait event falls strictly within configured [90, 220] bounds
    assert.equal(waitingEvents.length, 1);
    assert.ok(waitingEvents[0].waitMs >= 90 && waitingEvents[0].waitMs <= 220);
    assert.ok(['moderate', 'short', 'longer'].includes(waitingEvents[0].mode));
    assert.ok(rowStartTimes[1] - rowDoneTimes[0] >= 80);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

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
      minActionDelayMs: 10,
      maxActionDelayMs: 20,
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
    assert.equal(outcome.summary.statusCounts.sent, 2);
    assert.equal(outcome.summary.statusCounts.alreadyPending, 2);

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
      minActionDelayMs: 10,
      maxActionDelayMs: 20,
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
      minActionDelayMs: 10,
      maxActionDelayMs: 20,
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
      minActionDelayMs: 10,
      maxActionDelayMs: 20,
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
      minActionDelayMs: 10,
      maxActionDelayMs: 20,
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

test('runOutreachBatch supports manual approval, pause/resume, CAPTCHA/restriction manual review pause, persistent duplicate prevention, and batch caps (mocked)', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'li-controls-e2e-'));
  const profileDir = path.join(tmpRoot, 'brave-profile');
  const runsDir = path.join(tmpRoot, 'runs');

  const SECURITY_CAPTCHA_HTML = buildProfilePage(`
    <h1>Security Verification</h1>
    <p>Let's do a quick security check to protect your account.</p>
  `);
  const RESTRICTION_HTML = buildProfilePage(`
    <h1>Account Warning</h1>
    <p>Your account has been temporarily restricted due to unusual behavior.</p>
  `);

  try {
    // 1. Manual approval flow: approve row 2, skip row 3, stop row 4
    const approvals = [];
    const approvalOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 2,
          Person: 'Approve User',
          'LinkedIn URL': 'https://www.linkedin.com/in/approve-user/',
          'Suggested LinkedIn opener': 'Hi Approve!',
          'Outreach status (editable)': 'Not Connected',
        },
        {
          rowNumber: 3,
          Person: 'Skip User',
          'LinkedIn URL': 'https://www.linkedin.com/in/skip-user/',
          'Suggested LinkedIn opener': 'Hi Skip!',
          'Outreach status (editable)': 'Not Connected',
        },
        {
          rowNumber: 4,
          Person: 'Stop User',
          'LinkedIn URL': 'https://www.linkedin.com/in/stop-user/',
          'Suggested LinkedIn opener': 'Hi Stop!',
          'Outreach status (editable)': 'Not Connected',
        },
      ],
      {
        dryRun: false,
        headless: true,
        requireApproval: true,
        maxPerRun: 5,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onApprovalRequired: async (proposal) => {
          approvals.push(proposal);
          if (proposal.rowNumber === 2) return 'approve';
          if (proposal.rowNumber === 3) return 'skip';
          return 'stop';
        },
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else {
              await route.fulfill({ status: 200, contentType: 'text/html', body: DIRECT_CONNECT_HTML });
            }
          });
        },
      },
    );

    assert.equal(approvals.length, 3);
    assert.ok(approvals[0].screenshotPath);
    const byRow = new Map(approvalOutcome.results.map((r) => [r.rowNumber, r]));
    assert.equal(byRow.get(2).newStatus, 'Pending');
    assert.equal(byRow.get(2).requestStatus, 'Sent');
    assert.equal(byRow.get(3).newStatus, 'Skipped');
    assert.match(byRow.get(3).note, /manual approval/i);
    assert.equal(byRow.get(4).newStatus, 'Not Connected');
    assert.match(approvalOutcome.summary.haltedReason, /Stopped by user/i);

    // 2. Cross-run local outreach ledger blocks re-inviting Row 2 without changing input sheet
    const visitedSecondRun = [];
    const secondRun = await runOutreachBatch(
      [
        {
          rowNumber: 2,
          Person: 'Approve User',
          'LinkedIn URL': 'https://www.linkedin.com/in/approve-user/',
          'Suggested LinkedIn opener': 'Hi again!',
          'Outreach status (editable)': 'Not contacted / verify prior status',
        },
      ],
      {
        dryRun: true,
        headless: true,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            visitedSecondRun.push(route.request().url());
            await route.fulfill({ status: 200, contentType: 'text/html', body: DIRECT_CONNECT_HTML });
          });
        },
      },
    );
    assert.equal(visitedSecondRun.length, 0);
    assert.equal(secondRun.summary.processed, 0);
    assert.match(secondRun.results[0].note, /Already recorded locally as Pending/);

    // 3. CAPTCHA -> pause for manual review -> resume after resolved; Restriction -> halt immediately in non-interactive mode
    let captchaResolved = false;
    let manualReviewCount = 0;
    let challengeContext = null;
    const securityResumeOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 5,
          Person: 'Challenge User',
          'LinkedIn URL': 'https://www.linkedin.com/in/challenge-user/',
          'Suggested LinkedIn opener': 'Hi Challenge!',
          'Outreach status (editable)': 'Not Connected',
        },
      ],
      {
        dryRun: true,
        headless: true,
        disableHistory: true,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onManualReviewRequired: async (issue) => {
          manualReviewCount += 1;
          assert.equal(issue.kind, 'security_check');
          assert.ok(issue.screenshotPath);
          captchaResolved = true;
          const activePage = challengeContext?.pages?.()[0];
          if (activePage) {
            await activePage.goto(issue.profileUrl, { waitUntil: 'domcontentloaded' });
          }
          return 'resume';
        },
        onContextCreated: async (context) => {
          challengeContext = context;
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else {
              await route.fulfill({
                status: 200,
                contentType: 'text/html',
                body: captchaResolved ? DIRECT_CONNECT_HTML : SECURITY_CAPTCHA_HTML,
              });
            }
          });
        },
      },
    );
    assert.equal(manualReviewCount, 1);
    assert.equal(securityResumeOutcome.summary.haltedReason, null);
    assert.equal(securityResumeOutcome.results[0].requestStatus, 'Dry Run - Ready');

    const restrictionOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 6,
          Person: 'Restricted Page',
          'LinkedIn URL': 'https://www.linkedin.com/in/restricted-page/',
          'Suggested LinkedIn opener': 'Hi Restricted!',
          'Outreach status (editable)': 'Not Connected',
        },
        {
          rowNumber: 7,
          Person: 'Should Not Visit',
          'LinkedIn URL': 'https://www.linkedin.com/in/should-not-visit/',
          'Suggested LinkedIn opener': 'Hi!',
          'Outreach status (editable)': 'Not Connected',
        },
      ],
      {
        dryRun: true,
        headless: true,
        disableHistory: true,
        maxPerRun: 5,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else {
              await route.fulfill({ status: 200, contentType: 'text/html', body: RESTRICTION_HTML });
            }
          });
        },
      },
    );
    assert.equal(restrictionOutcome.summary.manualReviewRequired, true);
    assert.equal(restrictionOutcome.summary.processed, 1);
    const restrRow = restrictionOutcome.results.find((r) => r.rowNumber === 6);
    assert.equal(restrRow.newStatus, 'Manual Review Required');
    assert.ok(restrRow.screenshotPath);

    // 4. Pause & Resume between profiles + Batch cap maxBatchLimit=20
    let pausedOnce = false;
    let sawPaused = false;
    const pauseOutcome = await runOutreachBatch(
      Array.from({ length: 22 }, (_, i) => ({
        rowNumber: i + 2,
        Person: `Batch User ${i + 1}`,
        'LinkedIn URL': `https://www.linkedin.com/in/batch-user-${i + 1}/`,
        'Suggested LinkedIn opener': 'Hi!',
        'Outreach status (editable)': 'Not Connected',
      })),
      {
        dryRun: true,
        headless: true,
        disableHistory: true,
        maxPerRun: 50,
        maxBatchLimit: 20,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        waitWhilePaused: async () => {
          if (pausedOnce) {
            sawPaused = true;
            await new Promise((r) => setTimeout(r, 80));
            pausedOnce = false;
          }
          return 'resume';
        },
        onProgress: (evt) => {
          if (evt.type === 'row_done' && evt.result.rowNumber === 2) {
            pausedOnce = true;
          }
        },
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else {
              await route.fulfill({ status: 200, contentType: 'text/html', body: PENDING_HTML });
            }
          });
        },
      },
    );
    assert.equal(sawPaused, true);
    assert.equal(pauseOutcome.summary.processed, 20);
    assert.equal(pauseOutcome.summary.statusCounts.deferred, 2);

    // 5. Security warning on /feed/ pauses immediately before visiting any profile, AND post-Send restriction alert pauses cleanly
    const feedBlockedVisited = [];
    const feedPauseOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 2,
          Person: 'Never Visit',
          'LinkedIn URL': 'https://www.linkedin.com/in/never-visit/',
          'Suggested LinkedIn opener': 'Hi!',
          'Outreach status (editable)': 'Not Connected',
        },
      ],
      {
        dryRun: true,
        headless: true,
        disableHistory: true,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            feedBlockedVisited.push(url);
            await route.fulfill({ status: 200, contentType: 'text/html', body: SECURITY_CAPTCHA_HTML });
          });
        },
      },
    );
    assert.equal(feedPauseOutcome.summary.manualReviewRequired, true);
    assert.equal(feedPauseOutcome.summary.processed, 0);
    assert.equal(feedBlockedVisited.includes('https://www.linkedin.com/in/never-visit/'), false);

    const POST_SEND_WARNING_HTML = buildProfilePage(`
      <h1>Post Send Warning</h1>
      <a href="#" aria-label="Invite Post Send Warning to connect" id="conn-btn">Connect</a>
      <script>
        document.getElementById('conn-btn').addEventListener('click', (e) => {
          e.preventDefault();
          const dlg = document.createElement('dialog');
          dlg.setAttribute('open', '');
          dlg.innerHTML = '<textarea name="message"></textarea><button type="button" id="send-btn">Send</button>';
          document.body.appendChild(dlg);
          document.getElementById('send-btn').addEventListener('click', () => {
            dlg.remove();
            const alert = document.createElement('div');
            alert.setAttribute('role', 'alert');
            alert.textContent = "You've reached the weekly invitation limit.";
            document.body.appendChild(alert);
          });
        });
      </script>
    `);

    const postSendOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 2,
          Person: 'Post Send User',
          'LinkedIn URL': 'https://www.linkedin.com/in/post-send-user/',
          'Suggested LinkedIn opener': 'Hi Post Send!',
          'Outreach status (editable)': 'Not Connected',
        },
        {
          rowNumber: 3,
          Person: 'Queued Next',
          'LinkedIn URL': 'https://www.linkedin.com/in/queued-next/',
          'Suggested LinkedIn opener': 'Hi!',
          'Outreach status (editable)': 'Not Connected',
        },
      ],
      {
        dryRun: false,
        headless: true,
        disableHistory: true,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else {
              await route.fulfill({ status: 200, contentType: 'text/html', body: POST_SEND_WARNING_HTML });
            }
          });
        },
      },
    );
    assert.equal(postSendOutcome.summary.manualReviewRequired, true);
    assert.equal(postSendOutcome.summary.processed, 1);
    assert.equal(postSendOutcome.results.find((r) => r.rowNumber === 2).newStatus, 'Manual Review Required');

    // 6. Authwall URL redirect triggers manual review pause cleanly without proceeding
    const authwallOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 2,
          Person: 'Authwall User',
          'LinkedIn URL': 'https://www.linkedin.com/in/authwall-user/',
          'Suggested LinkedIn opener': 'Hi!',
          'Outreach status (editable)': 'Not Connected',
        },
      ],
      {
        dryRun: true,
        headless: true,
        disableHistory: true,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else if (url.includes('authwall-user')) {
              await route.fulfill({
                status: 200,
                contentType: 'text/html',
                body: '<html><head><script>window.history.replaceState(null, "", "/authwall");</script></head><body><h1>Sign in to view profile</h1></body></html>',
              });
            } else {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Join LinkedIn</body></html>' });
            }
          });
        },
      },
    );
    assert.equal(authwallOutcome.summary.manualReviewRequired, true);
    assert.equal(authwallOutcome.results.find((r) => r.rowNumber === 2).newStatus, 'Manual Review Required');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('runOutreachBatch supports note-quota Send-without-a-note fallback, post-acceptance original DM delivery, duplicate DM prevention, and messaging-limit review pauses (mocked)', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'li-fallback-dm-e2e-'));
  const profileDir = path.join(tmpRoot, 'brave-profile');
  const runsDir = path.join(tmpRoot, 'runs');

  // Fixture: Connect opens modal with Add a note & Send without a note; clicking Add a note triggers upsell; closing & re-clicking Connect allows Send without a note!
  const QUOTA_FALLBACK_HTML = buildProfilePage(`
    <h1>Fallback Prospect</h1>
    <a href="#" aria-label="Invite Fallback Prospect to connect" id="conn-btn">Connect</a>
    <script>
      window.noNoteSentCount = 0;
      document.getElementById('conn-btn').addEventListener('click', (e) => {
        e.preventDefault();
        const existing = document.querySelector('dialog[open]');
        if (existing) existing.remove();
        const dlg = document.createElement('dialog');
        dlg.setAttribute('open', '');
        dlg.innerHTML = \`
          <h2>Add a note to your invitation?</h2>
          <button type="button" id="add-note">Add a note</button>
          <button type="button" id="send-no-note">Send without a note</button>
        \`;
        document.body.appendChild(dlg);
        document.getElementById('add-note').addEventListener('click', () => {
          dlg.innerHTML = \`
            <h2>Send unlimited personalized invites with Premium</h2>
            <p>You've used all your monthly custom invites.</p>
            <button type="button" aria-label="Dismiss" id="dismiss-upsell">×</button>
          \`;
          document.getElementById('dismiss-upsell').addEventListener('click', () => dlg.remove());
        });
        document.getElementById('send-no-note').addEventListener('click', () => {
          window.noNoteSentCount += 1;
          dlg.remove();
          document.getElementById('conn-btn').outerHTML = '<button type="button" aria-label="Pending, click to withdraw">Pending</button>';
        });
      });
    </script>
  `);

  function buildAcceptedDmPage({ existingMessages = [], failWithMessagingLimit = false } = {}) {
    const msgsHtml = existingMessages
      .map((m) => `<p class="msg-s-event-listitem__body">${m}</p>`)
      .join('');
    return buildProfilePage(`
      <h1>Accepted Prospect</h1>
      <span>1st</span>
      <button type="button" aria-label="Message Accepted Prospect" id="msg-btn">Message</button>
      <script>
        window.sentDms = [];
        document.getElementById('msg-btn').addEventListener('click', () => {
          const dlg = document.createElement('dialog');
          dlg.setAttribute('open', '');
          dlg.className = 'msg-overlay-conversation-bubble';
          dlg.innerHTML = \`
            <div class="thread">${msgsHtml}</div>
            <div contenteditable="true" role="textbox" class="msg-form__contenteditable" id="dm-box"></div>
            <button type="button" id="dm-send" disabled>Send</button>
          \`;
          document.body.appendChild(dlg);
          const box = document.getElementById('dm-box');
          const send = document.getElementById('dm-send');
          box.addEventListener('input', () => {
            send.disabled = box.textContent.trim().length === 0;
          });
          send.addEventListener('click', () => {
            const text = box.textContent;
            window.sentDms.push(text);
            ${
              failWithMessagingLimit
                ? `const alert = document.createElement('div');
                   alert.setAttribute('role', 'alert');
                   alert.textContent = "You've reached the messaging limit for today.";
                   document.body.appendChild(alert);`
                : `const p = document.createElement('p');
                   p.className = 'msg-s-event-listitem__body';
                   p.textContent = text;
                   dlg.querySelector('.thread').appendChild(p);`
            }
          });
        });
      </script>
    `);
  }

  const originalMessage = 'Hi Fallback, exact personalized message that must remain untouched!';
  const rows = [
    {
      rowNumber: 8,
      ID: '501',
      Person: 'Fallback One',
      'LinkedIn URL': 'https://www.linkedin.com/in/fallback-one/',
      'Suggested LinkedIn opener': originalMessage,
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
    {
      rowNumber: 9,
      ID: '502',
      Person: 'Fallback Two',
      'LinkedIn URL': 'https://www.linkedin.com/in/fallback-two/',
      'Suggested LinkedIn opener': originalMessage,
      'Outreach status (editable)': 'Not contacted / verify prior status',
    },
  ];

  try {
    // Stage 1: Monthly note quota reached -> sends without a note across the whole batch (does NOT halt!)
    const stage1Events = [];
    const stage1 = await runOutreachBatch(rows, {
      dryRun: false,
      headless: true,
      maxPerRun: 5,
      maxNoteLength: 200,
      fallbackSendWithoutNote: true,
      minDelayMs: 20,
      maxDelayMs: 20,
      minActionDelayMs: 10,
      maxActionDelayMs: 20,
      profileDir,
      runsDir,
      onProgress: (evt) => stage1Events.push(evt),
      onContextCreated: async (context) => {
        await context.route('https://www.linkedin.com/**', async (route) => {
          const url = route.request().url();
          if (url === 'https://www.linkedin.com/feed/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
          } else {
            await route.fulfill({ status: 200, contentType: 'text/html', body: QUOTA_FALLBACK_HTML });
          }
        });
      },
    });

    assert.equal(stage1.summary.haltedReason, null);
    assert.equal(stage1.summary.processed, 2);
    assert.equal(stage1.summary.statusCounts.sentWithoutNote, 2);
    assert.equal(stage1Events.some((e) => e.type === 'note_quota_fallback'), true);
    assert.equal(stage1.results[0].newStatus, 'Pending - No Note');
    assert.equal(stage1.results[0].requestStatus, 'Sent (No Note)');
    assert.equal(stage1.results[0].followUpStatus, 'Awaiting Acceptance');
    assert.equal(stage1.results[1].newStatus, 'Pending - No Note');

    // Stage 2: Re-run read-only rows -> Row 8 still Pending (waits), Row 9 Accepted -> sends exact unmodified DM!
    let capturedDmSent = [];
    const stage2 = await runOutreachBatch(rows, {
      dryRun: false,
      headless: true,
      maxPerRun: 5,
      maxNoteLength: 200,
      minDelayMs: 20,
      maxDelayMs: 20,
      minActionDelayMs: 10,
      maxActionDelayMs: 20,
      profileDir,
      runsDir,
      onContextCreated: async (context) => {
        context.on('page', (p) => {
          p.on('close', () => {});
        });
        await context.route('https://www.linkedin.com/**', async (route) => {
          const url = route.request().url();
          if (url === 'https://www.linkedin.com/feed/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
          } else if (url.includes('fallback-one')) {
            await route.fulfill({ status: 200, contentType: 'text/html', body: PENDING_HTML });
          } else if (url.includes('fallback-two')) {
            await route.fulfill({ status: 200, contentType: 'text/html', body: buildAcceptedDmPage() });
          } else {
            await route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' });
          }
        });
      },
      onProgress: async (evt) => {
        if (evt.type === 'row_done' && evt.result.rowNumber === 9) {
          capturedDmSent.push(evt.result);
        }
      },
    });

    assert.equal(stage2.summary.haltedReason, null);
    assert.equal(stage2.summary.processed, 2);
    const s2r8 = stage2.results.find((r) => r.rowNumber === 8);
    const s2r9 = stage2.results.find((r) => r.rowNumber === 9);
    assert.equal(s2r8.newStatus, 'Pending - No Note');
    assert.equal(s2r8.followUpStatus, 'Awaiting Acceptance');
    assert.equal(s2r9.newStatus, 'Message Sent');
    assert.equal(s2r9.messageSent, true);
    assert.equal(stage2.summary.statusCounts.messagesSent, 1);

    // Stage 3: Re-run Row 9 again -> blocked BEFORE opening browser (duplicate DM prevented!)
    // Also test Row 8 already having the exact message in live thread + messaging limit alert pause!
    const visitedStage3 = [];
    const stage3 = await runOutreachBatch(
      [
        rows[1],
        {
          rowNumber: 10,
          Person: 'Thread Duplicate User',
          'LinkedIn URL': 'https://www.linkedin.com/in/thread-dup-user/',
          'Suggested LinkedIn opener': originalMessage,
          'Outreach status (editable)': 'Accepted - Follow-up Needed',
        },
        {
          rowNumber: 11,
          Person: 'Messaging Limit User',
          'LinkedIn URL': 'https://www.linkedin.com/in/msg-limit-user/',
          'Suggested LinkedIn opener': 'Hi Limit!',
          'Outreach status (editable)': 'Accepted - Follow-up Needed',
        },
      ],
      {
        dryRun: false,
        headless: true,
        maxPerRun: 5,
        maxNoteLength: 200,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            visitedStage3.push(url);
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else if (url.includes('thread-dup-user')) {
              await route.fulfill({
                status: 200,
                contentType: 'text/html',
                body: buildAcceptedDmPage({ existingMessages: [originalMessage] }),
              });
            } else if (url.includes('msg-limit-user')) {
              await route.fulfill({
                status: 200,
                contentType: 'text/html',
                body: buildAcceptedDmPage({ failWithMessagingLimit: true }),
              });
            } else {
              await route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' });
            }
          });
        },
      },
    );

    assert.equal(visitedStage3.includes('https://www.linkedin.com/in/fallback-two/'), false);
    const s3r9 = stage3.results.find((r) => r.rowNumber === 9);
    assert.equal(s3r9.newStatus, 'Message Sent');
    assert.match(s3r9.note, /duplicate prevented/i);

    const s3r10 = stage3.results.find((r) => r.rowNumber === 10);
    assert.equal(s3r10.newStatus, 'Message Sent');
    assert.equal(s3r10.followUpStatus, 'Already Messaged');
    assert.match(s3r10.note, /already exists in LinkedIn chat thread/i);

    const s3r11 = stage3.results.find((r) => r.rowNumber === 11);
    assert.equal(s3r11.newStatus, 'Manual Review Required');
    assert.equal(stage3.summary.manualReviewRequired, true);
    // Stage 3 did not send a new DM (Row 9 blocked by local history, Row 10 already in thread, Row 11 hit limit)
    assert.equal(stage3.summary.statusCounts.messagesSent, 0);

    // Stage 4: Missing "Add a note" with "Send without a note" + "Try Premium" upsell falls back cleanly;
    // multiline TipTap DM preserves newlines with Shift+Enter without premature Enter submission;
    // CAPTCHA resuming onto /feed/ navigates automatically back to the target profile!
    const NO_ADD_NOTE_UPSELL_HTML = buildProfilePage(`
      <h1>Direct No-Note Upsell</h1>
      <a href="#" aria-label="Invite Direct No-Note Upsell to connect" id="conn-btn">Connect</a>
      <script>
        document.getElementById('conn-btn').addEventListener('click', (e) => {
          e.preventDefault();
          const dlg = document.createElement('dialog');
          dlg.setAttribute('open', '');
          dlg.innerHTML = \`
            <h2>Try Premium to personalize your invitation</h2>
            <button type="button" id="send-no-note">Send without a note</button>
          \`;
          document.body.appendChild(dlg);
          document.getElementById('send-no-note').addEventListener('click', () => {
            dlg.remove();
            document.getElementById('conn-btn').outerHTML = '<button type="button" aria-label="Pending">Pending</button>';
          });
        });
      </script>
    `);

    const MULTILINE_ENTER_SEND_DM_HTML = buildProfilePage(`
      <h1>Multiline DM Prospect</h1>
      <span>1st</span>
      <button type="button" aria-label="Message Multiline DM Prospect" id="msg-btn">Message</button>
      <script>
        window.prematureEnterSubmit = false;
        window.dmTextCaptured = '';
        document.getElementById('msg-btn').addEventListener('click', () => {
          const dlg = document.createElement('dialog');
          dlg.setAttribute('open', '');
          dlg.className = 'msg-overlay-conversation-bubble';
          dlg.innerHTML = \`
            <div contenteditable="true" role="textbox" class="msg-form__contenteditable" id="dm-box"></div>
            <button type="button" id="dm-send" disabled>Send</button>
          \`;
          document.body.appendChild(dlg);
          const box = document.getElementById('dm-box');
          const send = document.getElementById('dm-send');
          box.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              console.error('PREMATURE_ENTER_SUBMIT');
              window.prematureEnterSubmit = true;
            }
          });
          // Simulate TipTap ignoring direct fill (only typing enables Send)
          box.addEventListener('keyup', () => {
            send.disabled = box.textContent.trim().length === 0;
          });
          send.addEventListener('click', () => {
            window.dmTextCaptured = box.innerText;
          });
        });
      </script>
    `);

    let captchaCleared = false;
    let enterPressedPrematurely = false;
    let stage4Context = null;
    const stage4 = await runOutreachBatch(
      [
        {
          rowNumber: 12,
          Person: 'Redirect Return User',
          'LinkedIn URL': 'https://www.linkedin.com/in/redirect-return-user/',
          'Suggested LinkedIn opener': 'Hi Return!',
          'Outreach status (editable)': 'Not contacted / verify prior status',
        },
        {
          rowNumber: 13,
          Person: 'Direct No-Note User',
          'LinkedIn URL': 'https://www.linkedin.com/in/direct-no-note-user/',
          'Suggested LinkedIn opener': 'Hi there!',
          'Outreach status (editable)': 'Not contacted / verify prior status',
        },
        {
          rowNumber: 14,
          Person: 'Multiline DM User',
          'LinkedIn URL': 'https://www.linkedin.com/in/multiline-dm-user/',
          'Suggested LinkedIn opener': 'Hi Line One\nSecond line exact!',
          'Outreach status (editable)': 'Accepted - Follow-up Needed',
        },
      ],
      {
        dryRun: true,
        headless: true,
        disableHistory: true,
        maxPerRun: 5,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 20,
        profileDir,
        runsDir,
        onManualReviewRequired: async () => {
          captchaCleared = true;
          const activePage = stage4Context?.pages?.()[0];
          if (activePage) {
            await activePage.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded' });
          }
          return 'resume';
        },
        onContextCreated: async (context) => {
          stage4Context = context;
          context.on('page', (p) => {
            p.on('console', (msg) => {
              if (msg.text().includes('PREMATURE_ENTER_SUBMIT')) {
                enterPressedPrematurely = true;
              }
            });
          });
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            } else if (url.includes('direct-no-note-user')) {
              await route.fulfill({ status: 200, contentType: 'text/html', body: NO_ADD_NOTE_UPSELL_HTML });
            } else if (url.includes('multiline-dm-user')) {
              await route.fulfill({ status: 200, contentType: 'text/html', body: MULTILINE_ENTER_SEND_DM_HTML });
            } else if (url.includes('redirect-return-user')) {
              if (!captchaCleared) {
                // Land on /checkpoint/challenge first, then when resumed our bot must navigate back to redirect-return-user
                await route.fulfill({
                  status: 200,
                  contentType: 'text/html',
                  body: '<html><head><script>window.history.replaceState(null, "", "/feed/");</script></head><body><p>Let\'s do a quick security check</p></body></html>',
                });
              } else {
                await route.fulfill({ status: 200, contentType: 'text/html', body: DIRECT_CONNECT_HTML });
              }
            } else {
              await route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' });
            }
          });
        },
      },
    );

    const s4r12 = stage4.results.find((r) => r.rowNumber === 12);
    const s4r13 = stage4.results.find((r) => r.rowNumber === 13);
    const s4r14 = stage4.results.find((r) => r.rowNumber === 14);
    assert.equal(s4r12.requestStatus, 'Dry Run - Ready');
    assert.equal(s4r13.requestStatus, 'Dry Run - Ready (No Note)');
    assert.equal(s4r14.requestStatus, 'Dry Run - DM Ready');
    assert.equal(enterPressedPrematurely, false);

    // Stage 5: Network failure / route abort on first row saves Failed incrementally and recovers cleanly for next row!
    const recoveryOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 15,
          Person: 'Failing Network User',
          'LinkedIn URL': 'https://www.linkedin.com/in/failing-network-user/',
          'Suggested LinkedIn opener': 'Hi Fail!',
          'Outreach status (editable)': 'Not Connected',
        },
        {
          rowNumber: 16,
          Person: 'Recovery Connect User',
          'LinkedIn URL': 'https://www.linkedin.com/in/recovery-connect-user/',
          'Suggested LinkedIn opener': 'Hi Recovery!',
          'Outreach status (editable)': 'Not Connected',
        },
      ],
      {
        dryRun: false,
        headless: true,
        disableHistory: true,
        navigationTimeoutMs: 2_000,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 15,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            }
            if (url.includes('failing-network-user')) {
              return route.abort('connectionreset');
            }
            return route.fulfill({ status: 200, contentType: 'text/html', body: DIRECT_CONNECT_HTML });
          });
        },
      },
    );

    const r15 = recoveryOutcome.results.find((r) => r.rowNumber === 15);
    const r16 = recoveryOutcome.results.find((r) => r.rowNumber === 16);
    assert.equal(r15.newStatus, 'Failed');
    assert.equal(r15.requestStatus, 'Failed');
    assert.match(r15.note, /Error:/);
    assert.equal(r16.newStatus, 'Pending');
    assert.equal(r16.requestStatus, 'Sent');
    const savedLatest = JSON.parse(await fs.readFile(recoveryOutcome.artifacts.latestPath, 'utf8'));
    assert.equal(savedLatest.results.length, 2);

    // Stage 6: Outer sidebar promo text matching "Start...Premium" cannot abort modal note composer hydration prematurely
    const SIDEBAR_INTERFERENCE_HTML = `<!doctype html><html><head><meta charset="utf-8" /></head><body>
      <main><section style="padding:32px">
        <h1>Sidebar Conflict Prospect</h1>
        <a href="#" aria-label="Invite Sidebar Conflict Prospect to connect" id="conn-btn">Connect</a>
      </section></main>
      <aside id="sidebar-ad" style="display:none"><p>Startup Life — Explore Premium profiles</p></aside>
      <script>
        document.getElementById('conn-btn').addEventListener('click', (e) => {
          e.preventDefault();
          const dlg = document.createElement('dialog');
          dlg.setAttribute('open', '');
          dlg.innerHTML = '<a href="#" id="add-note">Add a note</a>';
          document.body.appendChild(dlg);
          document.getElementById('add-note').addEventListener('click', (ev) => {
            ev.preventDefault();
            dlg.innerHTML = '<span>Loading...</span>';
            setTimeout(() => { document.getElementById('sidebar-ad').style.display = 'block'; }, 10);
            setTimeout(() => {
              dlg.innerHTML = '<textarea name="message" id="msg"></textarea><button type="button" id="send-btn" disabled>Send</button>';
              const ta = document.getElementById('msg');
              const sb = document.getElementById('send-btn');
              ta.addEventListener('input', () => { sb.disabled = ta.value.trim().length === 0; });
            }, 90);
          });
        });
      </script>
    </body></html>`;
    const sidebarOutcome = await runOutreachBatch(
      [
        {
          rowNumber: 17,
          Person: 'Sidebar Conflict Prospect',
          'LinkedIn URL': 'https://www.linkedin.com/in/sidebar-conflict/',
          'Suggested LinkedIn opener': 'Hi Sidebar Check!',
          'Outreach status (editable)': 'Not Connected',
        },
      ],
      {
        dryRun: true,
        headless: true,
        disableHistory: true,
        minDelayMs: 20,
        maxDelayMs: 20,
        minActionDelayMs: 10,
        maxActionDelayMs: 15,
        profileDir,
        runsDir,
        onContextCreated: async (context) => {
          await context.route('https://www.linkedin.com/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://www.linkedin.com/feed/') {
              return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Feed</body></html>' });
            }
            return route.fulfill({ status: 200, contentType: 'text/html', body: SIDEBAR_INTERFERENCE_HTML });
          });
        },
      },
    );
    assert.equal(sidebarOutcome.results[0].requestStatus, 'Dry Run - Ready');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

