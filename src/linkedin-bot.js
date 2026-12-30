import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { DEFAULT_CONFIG, STATUS } from './config.js';
import { summarizeValidationReport, validateAndDedupeRows } from './validation.js';
import { writeRunArtifacts } from './sheets-io.js';

function randomInt(min, max) {
  if (max <= min) return min;
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolve browser binary/channel and matching persistent profile directory.
 * Prefers Brave when installed (unless `browser: 'chrome'`), and falls back
 * automatically to Google Chrome if Brave is not present.
 */
export function resolveBrowserLaunchConfig(userConfig = {}, { existsSync = fsSync.existsSync } = {}) {
  const config = { ...DEFAULT_CONFIG, ...userConfig };
  const mode = String(config.browser || 'auto').toLowerCase();

  if (config.browserExecutablePath) {
    return {
      browserName: 'Custom Browser',
      executablePath: config.browserExecutablePath,
      channel: null,
      profileDir: config.profileDir || path.resolve('.brave-profile'),
    };
  }

  if (mode !== 'auto' && mode !== 'chrome' && mode !== 'brave') {
    throw new Error(`Unsupported browser "${config.browser}". Expected auto, brave, or chrome.`);
  }

  const hasBrave = Boolean(config.braveExecutablePath && existsSync(config.braveExecutablePath));

  if (mode === 'chrome' || (mode === 'auto' && !hasBrave)) {
    return {
      browserName: 'Chrome',
      executablePath: null,
      channel: config.browserChannel || 'chrome',
      profileDir: config.profileDir || path.resolve('.chrome-profile'),
    };
  }

  if (mode === 'brave' && !hasBrave) {
    throw new Error(`Brave browser was requested but not found at ${config.braveExecutablePath}`);
  }

  return {
    browserName: 'Brave',
    executablePath: config.braveExecutablePath,
    channel: null,
    profileDir: config.profileDir || path.resolve('.brave-profile'),
  };
}

async function launchBrowserContext(config) {
  const resolved = resolveBrowserLaunchConfig(config);
  await fs.mkdir(resolved.profileDir, { recursive: true });
  const launchOptions = {
    headless: Boolean(config.headless),
    viewport: { width: 1366, height: 850 },
    args: ['--disable-blink-features=AutomationControlled'],
  };
  if (resolved.executablePath) {
    launchOptions.executablePath = resolved.executablePath;
  } else if (resolved.channel) {
    launchOptions.channel = resolved.channel;
  }
  try {
    const context = await chromium.launchPersistentContext(resolved.profileDir, launchOptions);
    return { context, resolved };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/existing browser session|SingletonLock|already in use/i.test(msg)) {
      throw new Error(
        `The ${resolved.browserName} automation profile (${resolved.profileDir}) is already open in another window. Close that window and try again.`,
      );
    }
    throw err;
  }
}

async function isAuthOrChallenge(page) {
  const url = page.url().toLowerCase();
  if (
    url.includes('/login') ||
    url.includes('/uas/login') ||
    url.includes('/checkpoint') ||
    url.includes('/authwall')
  ) {
    return `Redirected to ${page.url()}`;
  }

  const challengeVisible = await page
    .locator('text=/security verification|let\'s do a quick security check|captcha/i')
    .first()
    .isVisible()
    .catch(() => false);

  if (challengeVisible) {
    return 'LinkedIn security verification / CAPTCHA detected';
  }

  return null;
}

function getVisibleInviteDialog(page) {
  return page
    .locator('.artdeco-modal:visible, dialog[open], [role="dialog"]:not(.vjs-hidden):visible')
    .filter({
      has: page
        .locator('input[name="email"], textarea[name="message"], #custom-message, [aria-placeholder*="We know each other" i]')
        .or(
          page
            .locator('button, a, h1, h2, h3, p, span')
            .filter({
              hasText: /Add a note|Send without a note|Send invitation|Reactivate Premium|Start Premium|Try Premium|unlimited personalized invites|monthly custom invites|enter their email|^\s*Send\s*$/i,
            }),
        ),
    })
    .first();
}

async function closeOpenDialog(page) {
  const dialog = getVisibleInviteDialog(page);
  const dismissBtn = dialog
    .locator('button[aria-label*="Dismiss" i]')
    .or(dialog.locator('button, a').filter({ hasText: /^\s*(Cancel|Dismiss)\s*$/i }))
    .first();
  if (await dismissBtn.isVisible().catch(() => false)) {
    await dismissBtn.click().catch(() => {});
    return;
  }
  await page.keyboard.press('Escape').catch(() => {});
}

async function isProfileUnavailable(page) {
  return page
    .evaluate(() => {
      const text = document.body?.innerText || '';
      return /this page doesn.{1,3}t exist|profile is not available|page not found/i.test(text);
    })
    .catch(() => false);
}

async function detectProfileAction(page) {
  await page.locator('main, h1').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
  if (await isProfileUnavailable(page)) {
    return { state: 'UNAVAILABLE' };
  }

  const topCard = page.locator('main section').first();
  const hasTopCard = await topCard
    .waitFor({ state: 'visible', timeout: 15_000 })
    .then(() => true)
    .catch(() => false);

  if (!hasTopCard || (await isProfileUnavailable(page))) {
    return (await isProfileUnavailable(page)) ? { state: 'UNAVAILABLE' } : { state: 'UNKNOWN' };
  }
  // Wait briefly for SPA action controls (More / Connect / Follow / Pending) to hydrate
  await topCard
    .locator('a[aria-label*="to connect" i], button:has-text("More"), button[aria-label^="Follow " i], button:has-text("Pending"), a:has-text("Pending")')
    .first()
    .waitFor({ state: 'visible', timeout: 5_000 })
    .catch(() => {});
  await page.waitForTimeout(800);

  const pendingBtn = topCard
    .locator('[aria-label*="Pending" i], [aria-label*="Withdraw" i]')
    .or(topCard.locator('button, a').filter({ hasText: /^\s*Pending\s*$/i }))
    .first();
  if (await pendingBtn.isVisible().catch(() => false)) {
    return { state: 'PENDING' };
  }

  const directConnectBtn = topCard
    .locator('a[aria-label*="to connect" i], button[aria-label*="to connect" i]')
    .or(topCard.locator('a, button').filter({ hasText: /^\s*Connect\s*$/i }))
    .first();
  if (await directConnectBtn.isVisible().catch(() => false)) {
    return { state: 'CONNECT_DIRECT', connectLocator: directConnectBtn };
  }

  // Check overflow ("More" / "More actions") menu in the top profile card
  const moreBtn = topCard
    .locator('button[aria-label^="More" i]')
    .or(topCard.locator('button, a').filter({ hasText: /^\s*More\s*$/i }))
    .first();
  if (await moreBtn.isVisible().catch(() => false)) {
    await moreBtn.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' })).catch(() => {});
    await moreBtn.click();
    const menu = page.locator('[role="menu"]:visible, .artdeco-dropdown__content-inner:visible').first();
    await menu.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});

    const menuConnect = menu
      .locator('[aria-label*="to connect" i]')
      .or(menu.locator('[role="menuitem"], a, button, div[role="button"]').filter({ hasText: /^\s*Connect\s*$/i }))
      .first();
    if (await menuConnect.isVisible().catch(() => false)) {
      return { state: 'CONNECT_IN_MORE', connectLocator: menuConnect, moreBtnLocator: moreBtn };
    }

    const menuPending = menu
      .locator('[role="menuitem"], a, button')
      .filter({ hasText: /Pending|Withdraw/i })
      .first();
    if (await menuPending.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape').catch(() => {});
      return { state: 'PENDING' };
    }

    const removeConn = menu
      .locator('[role="menuitem"], a, button')
      .filter({ hasText: /Remove connection/i })
      .first();
    if (await removeConn.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape').catch(() => {});
      return { state: 'ACCEPTED' };
    }

    await page.keyboard.press('Escape').catch(() => {});
  }

  const isFirstDegree = await topCard
    .locator('[aria-label*="1st degree" i]')
    .or(topCard.locator('span').filter({ hasText: /^\s*1st\s*$/i }))
    .first()
    .isVisible()
    .catch(() => false);
  if (isFirstDegree) {
    return { state: 'ACCEPTED' };
  }

  const followBtn = topCard
    .locator('button[aria-label^="Follow " i], a[aria-label^="Follow " i]')
    .or(topCard.locator('button, a').filter({ hasText: /^\s*Follow\s*$/i }))
    .first();
  if (await followBtn.isVisible().catch(() => false)) {
    return { state: 'FOLLOW_ONLY' };
  }

  if (await isProfileUnavailable(page)) {
    return { state: 'UNAVAILABLE' };
  }

  return { state: 'UNKNOWN' };
}

async function handleMonthlyLimitReached(page, row, config, screenshotDir) {
  let shotPath = null;
  if (config.dryRun) {
    await fs.mkdir(screenshotDir, { recursive: true });
    shotPath = path.join(screenshotDir, `row-${row.rowNumber}-note-limit.png`);
    await page.screenshot({ path: shotPath });
  }
  await closeOpenDialog(page);
  return {
    newStatus: row.previousStatus,
    requestStatus: row.previousRequestStatus || 'Not Sent',
    screenshotPath: shotPath,
    haltReason: 'LinkedIn monthly personalized invitation limit reached (0 remaining)',
    note: 'Halted: Monthly free personalized invitation limit reached (LinkedIn prompted for Premium)',
  };
}

async function handleConnectionFlow(page, row, detected, config, screenshotDir) {
  if (row.personalizedMessage.length > config.maxNoteLength) {
    return {
      newStatus: STATUS.NEEDS_REVIEW,
      requestStatus: STATUS.NEEDS_REVIEW,
      note: `Needs review: Note is ${row.personalizedMessage.length} chars (exceeds ${config.maxNoteLength}-char limit; not sent)`,
    };
  }

  await detected.connectLocator.evaluate((el) => {
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
  }).catch(() => {});
  await page.waitForTimeout(200);
  await detected.connectLocator.click();

  const dialog = getVisibleInviteDialog(page);
  const openedFirstTry = await dialog
    .waitFor({ state: 'visible', timeout: 5_000 })
    .then(() => true)
    .catch(() => false);

  if (!openedFirstTry) {
    // LinkedIn SPA handlers sometimes hydrate slightly after the button paints; retry only if modal didn't open
    await page.waitForTimeout(800);
    if (!(await dialog.isVisible().catch(() => false))) {
      if (detected.state === 'CONNECT_IN_MORE' && detected.moreBtnLocator) {
        if (await detected.moreBtnLocator.isVisible().catch(() => false)) {
          await detected.moreBtnLocator.click().catch(() => {});
          const menu = page.locator('[role="menu"]:visible, .artdeco-dropdown__content-inner:visible').first();
          await menu.waitFor({ state: 'visible', timeout: 3_000 }).catch(() => {});
          const retryConnect = menu
            .locator('[aria-label*="to connect" i]')
            .or(menu.locator('[role="menuitem"], a, button, div[role="button"]').filter({ hasText: /^\s*Connect\s*$/i }))
            .first();
          if (await retryConnect.isVisible().catch(() => false)) {
            await retryConnect.click();
          }
        }
      } else if (await detected.connectLocator.isVisible().catch(() => false)) {
        await detected.connectLocator.evaluate((el) => {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
        }).catch(() => {});
        await detected.connectLocator.click();
      }
      await dialog.waitFor({ state: 'visible', timeout: config.actionTimeoutMs });
    }
  }
  // Wait for modal body controls to hydrate inside <dialog>
  await dialog
    .locator('a, button, textarea, input[name="email"]')
    .filter({ hasText: /Add a note|Send without a note|Reactivate Premium|Send/i })
    .or(dialog.locator('textarea, input[name="email"]'))
    .first()
    .waitFor({ state: 'visible', timeout: 5_000 })
    .catch(() => {});

  // Email-gated or "How do you know..." invitations
  const emailGate = dialog
    .locator('input[name="email"]')
    .or(dialog.locator('text=/enter their email/i'))
    .first();
  if (await emailGate.isVisible().catch(() => false)) {
    await closeOpenDialog(page);
    return {
      newStatus: STATUS.NOT_CONNECTED,
      requestStatus: STATUS.SKIPPED,
      note: 'Skipped: recipient requires email verification',
    };
  }

  const howDoYouKnow = dialog.locator('text=/how do you know/i').first();
  if (await howDoYouKnow.isVisible().catch(() => false)) {
    await closeOpenDialog(page);
    return {
      newStatus: STATUS.NOT_CONNECTED,
      requestStatus: STATUS.SKIPPED,
      note: 'Skipped: LinkedIn asked "How do you know this person?"',
    };
  }

  const blockingLimitLocator =
    'text=/0 personalized invitations remaining|no personalized invitations remaining|reached your monthly limit|out of personalized invitations|used all your monthly custom invites|send unlimited personalized invites with premium/i';

  // Only halt on monthly limit if no note textarea is present
  const noteSelector =
    '[aria-placeholder*="We know each other" i], [contenteditable="true"][role="textbox"], textarea[name="message"], #custom-message, textarea';
  let noteBox = dialog.locator(noteSelector).first();
  const limitOnPageOrDialog = dialog
    .locator(blockingLimitLocator)
    .or(page.locator('.artdeco-modal:visible, dialog[open], [role="dialog"]:visible').locator(blockingLimitLocator))
    .first();

  if (
    !(await noteBox.isVisible().catch(() => false)) &&
    (await limitOnPageOrDialog.isVisible().catch(() => false))
  ) {
    return handleMonthlyLimitReached(page, row, config, screenshotDir);
  }

  if (!(await noteBox.isVisible().catch(() => false))) {
    const addNoteBtn = dialog
      .locator('a, button, div[role="button"]')
      .filter({ hasText: /^\s*Add a note\s*$/i })
      .first();
    if (!(await addNoteBtn.isVisible().catch(() => false))) {
      await closeOpenDialog(page);
      return {
        newStatus: STATUS.NOT_CONNECTED,
        requestStatus: STATUS.SKIPPED,
        note: 'Skipped: "Add a note" control not available on modal',
      };
    }

    const isDisabled =
      (await addNoteBtn.isDisabled().catch(() => false)) ||
      (await addNoteBtn.getAttribute('aria-disabled')) === 'true';
    if (isDisabled) {
      await closeOpenDialog(page);
      return {
        newStatus: row.previousStatus,
        requestStatus: row.previousRequestStatus || 'Not Sent',
        haltReason: '"Add a note" is disabled (likely monthly free limit)',
        note: 'Halted: "Add a note" disabled',
      };
    }

    await addNoteBtn.click();

    await page
      .locator(blockingLimitLocator)
      .or(dialog.locator(noteSelector))
      .or(page.locator('.artdeco-modal:visible, dialog[open], [role="dialog"]:visible').locator(noteSelector))
      .first()
      .waitFor({ state: 'visible', timeout: 8_000 })
      .catch(() => {});

    const activeDialog = getVisibleInviteDialog(page);
    noteBox = activeDialog.locator(noteSelector).first();
    const limitAfterClick = activeDialog
      .locator(blockingLimitLocator)
      .or(page.locator('.artdeco-modal:visible, dialog[open], [role="dialog"]:visible').locator(blockingLimitLocator))
      .first();

    if (
      !(await noteBox.isVisible().catch(() => false)) &&
      (await limitAfterClick.isVisible().catch(() => false))
    ) {
      return handleMonthlyLimitReached(page, row, config, screenshotDir);
    }
  }

  if (!(await noteBox.isVisible().catch(() => false))) {
    if (config.dryRun) {
      await fs.mkdir(screenshotDir, { recursive: true });
      const shotPath = path.join(screenshotDir, `row-${row.rowNumber}-no-textarea.png`);
      await page.screenshot({ path: shotPath });
    }
    await closeOpenDialog(page);
    return {
      newStatus: STATUS.FAILED,
      requestStatus: STATUS.FAILED,
      isError: true,
      note: 'Error: Note textarea did not appear after clicking "Add a note"',
    };
  }

  await noteBox.click();
  await noteBox.fill(row.personalizedMessage);
  await page.waitForTimeout(300);

  const activeDlg = getVisibleInviteDialog(page);
  const sendBtnCheck = activeDlg
    .locator('button, a, div[role="button"]')
    .filter({ hasText: /^\s*Send(\s+invitation)?\s*$/i })
    .first();
  if (await sendBtnCheck.isDisabled().catch(() => false)) {
    // Fallback for ProseMirror/TipTap editors that ignore synthetic fill events
    await noteBox.click();
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await noteBox.pressSequentially(row.personalizedMessage, { delay: 2 });
    await page.waitForTimeout(200);
  }

  const sendEnabled = !(await sendBtnCheck.isDisabled().catch(() => true));

  if (config.dryRun) {
    await fs.mkdir(screenshotDir, { recursive: true });
    const shotPath = path.join(screenshotDir, `row-${row.rowNumber}-dry-run.png`);
    await page.screenshot({ path: shotPath });
    await closeOpenDialog(page);
    return {
      newStatus: STATUS.NOT_CONNECTED,
      requestStatus: STATUS.DRY_RUN_READY,
      screenshotPath: shotPath,
      note: `Dry run OK (note ${row.personalizedMessage.length} chars, Send enabled: ${sendEnabled}). Screenshot: ${shotPath}`,
    };
  }

  const sendBtn = activeDlg
    .locator('button, a, div[role="button"]')
    .filter({ hasText: /^\s*Send(\s+invitation)?\s*$/i })
    .first();
  if (await sendBtn.isDisabled().catch(() => true)) {
    await closeOpenDialog(page);
    return {
      newStatus: STATUS.FAILED,
      requestStatus: STATUS.FAILED,
      isError: true,
      note: 'Error: Send button remained disabled after filling personalized note',
    };
  }

  await sendBtn.click();
  await activeDlg.waitFor({ state: 'hidden', timeout: config.actionTimeoutMs }).catch(() => {});
  await page.waitForTimeout(800);

  // Check for LinkedIn toast errors (e.g., weekly invitation limit reached)
  const limitToast = page
    .locator('[role="alert"], .artdeco-toast-item')
    .filter({ hasText: /weekly invitation limit|reached.*limit|unable to send|couldn't send/i })
    .first();
  if (await limitToast.isVisible().catch(() => false)) {
    const toastText = (await limitToast.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    return {
      newStatus: row.previousStatus,
      requestStatus: row.previousRequestStatus || 'Not Sent',
      haltReason: toastText || 'LinkedIn invitation limit/error toast detected',
      note: `Halted: ${toastText || 'Invitation rejected by LinkedIn'}`,
    };
  }

  // Confirm top card reflects Pending (best effort, non-blocking if LinkedIn delays re-render)
  const pendingConfirmed = await page
    .locator('main section')
    .first()
    .locator('[aria-label*="Pending" i], [aria-label*="Withdraw" i]')
    .or(page.locator('main section').first().locator('button, a').filter({ hasText: /^\s*Pending\s*$/i }))
    .first()
    .waitFor({ state: 'visible', timeout: 3_000 })
    .then(() => true)
    .catch(() => false);

  return {
    newStatus: STATUS.PENDING,
    requestStatus: 'Sent',
    note: `Connection request sent (${row.personalizedMessage.length} chars${pendingConfirmed ? ', Pending confirmed' : ''})`,
  };
}

async function writeSessionMeta(profileDir, signedIn) {
  try {
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, 'session-meta.json'),
      JSON.stringify({ signedIn, updatedAt: new Date().toISOString() }, null, 2),
      'utf8',
    );
  } catch {
    // Non-fatal metadata write
  }
}

/**
 * Open a visible Brave window with the persistent profile for manual login or account switching.
 */
export async function runInteractiveAuth(userConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...userConfig };
  const switchAccount = Boolean(config.switchAccount);
  const { context, resolved } = await launchBrowserContext(config);
  const profileDir = resolved.profileDir;
  const page = context.pages()[0] || (await context.newPage());

  let sawLoginPage = switchAccount;
  let signedIn = false;
  let pendingCookieCheck = Promise.resolve();

  const refreshCookieFlag = () => {
    pendingCookieCheck = (async () => {
      try {
        const cookies = await context.cookies('https://www.linkedin.com');
        signedIn = cookies.some((c) => c.name === 'li_at' && c.value);
      } catch {
        // Context may already be closing
      }
    })();
    return pendingCookieCheck;
  };

  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = frame.url().toLowerCase();
    if (url.includes('/login') || url.includes('/uas/login')) {
      sawLoginPage = true;
    }
    refreshCookieFlag();
  });

  if (switchAccount) {
    await context.clearCookies();
    await writeSessionMeta(profileDir, false);
  }

  await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded' });
  await refreshCookieFlag();

  console.log(`\n${resolved.browserName} opened with persistent profile:`, profileDir);
  console.log(
    switchAccount
      ? `Previous LinkedIn session cleared. Log in with the new account in ${resolved.browserName}; it will close once your feed loads.\n`
      : `Log in to LinkedIn manually in that ${resolved.browserName} window. It will close automatically once your feed loads.\n`,
  );

  let closedByUser = false;
  const closedPromise = new Promise((resolve) => {
    context.on('close', () => {
      closedByUser = true;
      resolve();
    });
  });

  const feedPromise = (async () => {
    while (!closedByUser) {
      await page.waitForURL(/linkedin\.com\/feed/i, { timeout: 300_000 }).catch(() => {});
      if (closedByUser) break;
      await refreshCookieFlag();
      if (sawLoginPage && signedIn) {
        await sleep(1500);
        await writeSessionMeta(profileDir, true);
        await context.close().catch(() => {});
        break;
      }
      await sleep(500);
    }
  })();

  await Promise.race([closedPromise, feedPromise]);
  await pendingCookieCheck.catch(() => {});
  await writeSessionMeta(profileDir, signedIn);
  return { signedIn, browserName: resolved.browserName };
}

/**
 * Process spreadsheet rows with strict dry-run, rate-limit, and checkpoint safety guards.
 */
export async function runOutreachBatch(rawRows, userConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...userConfig };
  const onProgress = typeof config.onProgress === 'function' ? config.onProgress : () => {};
  const onRowProcessed = typeof config.onRowProcessed === 'function' ? config.onRowProcessed : null;
  const shouldStop = typeof config.shouldStop === 'function' ? config.shouldStop : () => false;
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const screenshotDir = path.join(config.runsDir, 'screenshots', runId);

  const validated = validateAndDedupeRows(rawRows, { maxNoteLength: config.maxNoteLength });
  const validationSummary = summarizeValidationReport(validated);
  const writeBackEnabled = Boolean(onRowProcessed && !config.dryRun && config.writeBack !== false);

  const results = [];
  const eligibleRows = [];

  const rowMeta = (row) => ({
    ...(row.id ? { id: row.id } : {}),
    ...(row.company ? { company: row.company } : {}),
    ...(row.title ? { title: row.title } : {}),
  });

  const pushResult = async (item, { notifySheet = false } = {}) => {
    if (notifySheet && writeBackEnabled) {
      try {
        const syncOutcome = await onRowProcessed(item);
        if (syncOutcome && typeof syncOutcome === 'object') {
          item.sheetSynced = true;
          item.syncedCells = syncOutcome.updatedCells ?? 0;
        }
      } catch (syncErr) {
        item.sheetSynced = false;
        item.sheetSyncError = syncErr.message;
      }
    }
    results.push(item);
    onProgress({ type: 'row_done', result: item });
  };

  for (const row of validated) {
    if (!row.eligible) {
      if (row.priorExportMatch) {
        await pushResult({
          rowNumber: row.rowNumber,
          ...rowMeta(row),
          name: row.name,
          profileUrl: row.profileUrl,
          previousStatus: row.previousStatus,
          newStatus: STATUS.SKIPPED_PRIOR_EXPORT,
          requestStatus: STATUS.SKIPPED_PRIOR_EXPORT,
          priorExportMatch: true,
          skippedBeforeVisit: true,
          note: row.skipReason,
          updatedAt: new Date().toISOString(),
        });
      } else if (row.needsReview) {
        await pushResult({
          rowNumber: row.rowNumber,
          ...rowMeta(row),
          name: row.name,
          profileUrl: row.profileUrl,
          previousStatus: row.previousStatus,
          newStatus: STATUS.NEEDS_REVIEW,
          requestStatus: STATUS.NEEDS_REVIEW,
          needsReview: true,
          skippedBeforeVisit: true,
          note: row.skipReason,
          updatedAt: new Date().toISOString(),
        });
      } else {
        await pushResult({
          rowNumber: row.rowNumber,
          ...rowMeta(row),
          name: row.name,
          profileUrl: row.profileUrl,
          previousStatus: row.previousStatus,
          newStatus: row.valid ? row.previousStatus : STATUS.ERROR,
          requestStatus: row.isDuplicate
            ? STATUS.SKIPPED
            : row.previousRequestStatus || (row.valid ? row.previousStatus : STATUS.ERROR),
          skippedBeforeVisit: !row.isDuplicate && row.valid,
          note: row.skipReason,
          updatedAt: new Date().toISOString(),
        });
      }
    } else {
      eligibleRows.push(row);
    }
  }

  const batch = eligibleRows.slice(0, config.maxPerRun);
  const overflowRows = eligibleRows.slice(config.maxPerRun);
  for (const row of overflowRows) {
    await pushResult({
      rowNumber: row.rowNumber,
      ...rowMeta(row),
      name: row.name,
      profileUrl: row.profileUrl,
      previousStatus: row.previousStatus,
      newStatus: row.previousStatus,
      requestStatus: row.previousRequestStatus || row.previousStatus,
      deferred: true,
      note: `Deferred: exceeded maxPerRun (${config.maxPerRun})`,
      updatedAt: new Date().toISOString(),
    });
  }

  if (batch.length === 0) {
    const summary = {
      dryRun: config.dryRun,
      processed: 0,
      skipped: results.length,
      validationSummary,
      haltedReason: null,
    };
    const artifacts = await writeRunArtifacts(config.runsDir, runId, results, summary);
    onProgress({ type: 'run_finished', runId, summary, results, artifacts });
    return { summary, results, artifacts };
  }

  onProgress({ type: 'run_started', runId, totalEligible: batch.length, dryRun: config.dryRun });

  const { context, resolved } = await launchBrowserContext(config);
  const profileDir = resolved.profileDir;
  if (typeof config.onContextCreated === 'function') {
    await config.onContextCreated(context);
  }
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(config.actionTimeoutMs);
  page.setDefaultNavigationTimeout(config.navigationTimeoutMs);

  let haltedReason = null;
  let visitedCount = 0;

  try {
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded' });
    const authIssue = await isAuthOrChallenge(page);
    if (authIssue) {
      await writeSessionMeta(profileDir, false);
      haltedReason = `Session check failed: ${authIssue}. Sign into LinkedIn first.`;
      throw new Error(haltedReason);
    }

    for (let i = 0; i < batch.length; i += 1) {
      if (shouldStop()) {
        haltedReason = 'Stopped by user';
        break;
      }

      const row = batch[i];
      visitedCount += 1;
      onProgress({ type: 'row_start', rowNumber: row.rowNumber, name: row.name, profileUrl: row.profileUrl });

      try {
        await page.goto(row.profileUrl, { waitUntil: 'domcontentloaded' });
        const challenge = await isAuthOrChallenge(page);
        if (challenge) {
          await writeSessionMeta(profileDir, false);
          haltedReason = challenge;
          await pushResult(
            {
              rowNumber: row.rowNumber,
              name: row.name,
              profileUrl: row.profileUrl,
              previousStatus: row.previousStatus,
              newStatus: row.previousStatus,
              requestStatus: STATUS.ERROR,
              note: `Halted: ${challenge}`,
              updatedAt: new Date().toISOString(),
            },
            { notifySheet: false },
          );
          break;
        }

        const detected = await detectProfileAction(page);
        if (detected.state === 'ACCEPTED') {
          await pushResult(
            {
              rowNumber: row.rowNumber,
              ...rowMeta(row),
              name: row.name,
              profileUrl: row.profileUrl,
              previousStatus: row.previousStatus,
              newStatus: STATUS.ACCEPTED,
              requestStatus: 'Already Connected',
              note: 'Already connected (1st degree)',
              updatedAt: new Date().toISOString(),
            },
            { notifySheet: !config.dryRun },
          );
        } else if (detected.state === 'PENDING') {
          await pushResult(
            {
              rowNumber: row.rowNumber,
              ...rowMeta(row),
              name: row.name,
              profileUrl: row.profileUrl,
              previousStatus: row.previousStatus,
              newStatus: STATUS.PENDING,
              requestStatus: 'Already Pending',
              note: 'Already has a pending invitation',
              updatedAt: new Date().toISOString(),
            },
            { notifySheet: !config.dryRun },
          );
        } else if (detected.state === 'FOLLOW_ONLY' || detected.state === 'UNKNOWN' || detected.state === 'UNAVAILABLE') {
          await pushResult(
            {
              rowNumber: row.rowNumber,
              ...rowMeta(row),
              name: row.name,
              profileUrl: row.profileUrl,
              previousStatus: row.previousStatus,
              newStatus: STATUS.SKIPPED,
              requestStatus: STATUS.SKIPPED,
              note:
                detected.state === 'UNAVAILABLE'
                  ? 'Skipped: Profile not found or unavailable on LinkedIn'
                  : `Skipped: Connect action unavailable (${detected.state})`,
              updatedAt: new Date().toISOString(),
            },
            { notifySheet: !config.dryRun },
          );
        } else {
          const outcome = await handleConnectionFlow(
            page,
            row,
            detected,
            config,
            screenshotDir,
          );
          await pushResult(
            {
              rowNumber: row.rowNumber,
              ...rowMeta(row),
              name: row.name,
              profileUrl: row.profileUrl,
              previousStatus: row.previousStatus,
              newStatus: outcome.newStatus,
              requestStatus: outcome.requestStatus ?? outcome.newStatus,
              screenshotPath: outcome.screenshotPath || null,
              note: outcome.note,
              updatedAt: new Date().toISOString(),
            },
            {
              notifySheet: !outcome.haltReason && !outcome.isError && !config.dryRun,
            },
          );

          if (outcome.haltReason) {
            haltedReason = outcome.haltReason;
            break;
          }
        }
      } catch (err) {
        const msg = String(err?.message || err);
        const browserClosed =
          page.isClosed() || /target (page, context or browser )?has been closed/i.test(msg);
        await pushResult({
          rowNumber: row.rowNumber,
          ...rowMeta(row),
          name: row.name,
          profileUrl: row.profileUrl,
          previousStatus: row.previousStatus,
          newStatus: browserClosed ? row.previousStatus : STATUS.FAILED,
          requestStatus: browserClosed ? STATUS.ERROR : STATUS.FAILED,
          note: browserClosed ? 'Halted: Browser window was closed' : `Error: ${msg}`,
          updatedAt: new Date().toISOString(),
        });
        if (browserClosed) {
          haltedReason = 'Browser window was closed';
          break;
        }
      }

      // Persist incremental results after each visited row so mid-run exits never lose progress
      await writeRunArtifacts(config.runsDir, runId, results, {
        dryRun: config.dryRun,
        processed: i + 1,
        totalRows: rawRows.length,
        validationSummary,
        haltedReason,
      });

      if (i < batch.length - 1 && !shouldStop() && !haltedReason && !page.isClosed()) {
        const waitMs = randomInt(config.minDelayMs, config.maxDelayMs);
        console.log(`Waiting ${Math.round(waitMs / 1000)}s before next profile...`);
        onProgress({ type: 'waiting', waitMs, nextRowNumber: batch[i + 1].rowNumber });
        let elapsed = 0;
        while (elapsed < waitMs && !shouldStop()) {
          const step = Math.min(500, waitMs - elapsed);
          await sleep(step);
          elapsed += step;
        }
      }
    }
  } finally {
    await context.close().catch(() => {});
  }

  results.sort((a, b) => a.rowNumber - b.rowNumber);
  const summary = {
    dryRun: config.dryRun,
    processed: visitedCount,
    totalRows: rawRows.length,
    validationSummary,
    haltedReason,
  };
  const artifacts = await writeRunArtifacts(config.runsDir, runId, results, summary);
  onProgress({ type: 'run_finished', runId, summary, results, artifacts });
  return { summary, results, artifacts };
}

