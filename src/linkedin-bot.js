import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { DEFAULT_CONFIG, STATUS } from './config.js';
import {
  normalizeProfileUrl,
  summarizeValidationReport,
  validateAndDedupeRows,
} from './validation.js';
import { loadOutreachHistory, recordOutreachHistory, writeRunArtifacts } from './sheets-io.js';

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

async function detectSecurityOrRestriction(page) {
  let pathname = '';
  try {
    pathname = new URL(page.url()).pathname.toLowerCase();
  } catch {
    pathname = page.url().toLowerCase();
  }

  if (/^\/(login|uas\/login|authwall)(\/|$)/i.test(pathname)) {
    return {
      kind: 'auth',
      reason: `LinkedIn sign-in required (${page.url()}) — manual review required`,
    };
  }
  if (/^\/(checkpoint|challenge)(\/|$)/i.test(pathname)) {
    return {
      kind: 'security_check',
      reason: `LinkedIn security verification / checkpoint (${page.url()}) — manual review required`,
    };
  }
  if (/^\/restricted(\/|$)/i.test(pathname)) {
    return {
      kind: 'restriction',
      reason: `LinkedIn account restriction page (${page.url()}) — manual review required`,
    };
  }

  const restrictionText = await page
    .locator(
      'text=/account (has been |is )?restricted|temporarily restricted|we.?ve restricted|weekly invitation limit|reached the weekly invitation limit|commercial use limit|messaging limit|reached.*messag(ing|e) limit|temporarily blocked from sending messages|unusual behavior|automated behavior/i',
    )
    .first()
    .isVisible()
    .catch(() => false);

  if (restrictionText) {
    return {
      kind: 'restriction',
      reason: 'LinkedIn account warning or usage restriction detected — manual review required',
    };
  }

  const challengeVisible = await page
    .locator(
      'text=/security verification|let\'s do a quick security check|quick security check|captcha|verify you.{0,12}human|unusual activity|suspicious activity|verify your identity|verification code/i',
    )
    .first()
    .isVisible()
    .catch(() => false);

  if (challengeVisible) {
    return {
      kind: 'security_check',
      reason: 'LinkedIn security verification / CAPTCHA detected — manual review required',
    };
  }

  return null;
}

async function waitInterruptibly(totalMs, controls = {}) {
  const { shouldStop = () => false, waitWhilePaused = null } = controls;
  let elapsed = 0;
  while (elapsed < totalMs) {
    if (shouldStop()) return 'stop';
    if (waitWhilePaused) {
      const state = await waitWhilePaused();
      if (state === 'stop' || shouldStop()) return 'stop';
    }
    const step = Math.min(250, totalMs - elapsed);
    await sleep(step);
    elapsed += step;
  }
  if (shouldStop()) return 'stop';
  if (waitWhilePaused) {
    const state = await waitWhilePaused();
    if (state === 'stop' || shouldStop()) return 'stop';
  }
  return 'continue';
}

async function actionPause(config, controls = {}) {
  const minMs = Math.max(0, Number(config.minActionDelayMs ?? DEFAULT_CONFIG.minActionDelayMs));
  const maxMs = Math.max(minMs, Number(config.maxActionDelayMs ?? DEFAULT_CONFIG.maxActionDelayMs));
  const delay = randomInt(minMs, maxMs);
  if (delay <= 0) {
    if (controls.shouldStop?.()) return 'stop';
    if (controls.waitWhilePaused) return controls.waitWhilePaused();
    return 'continue';
  }
  return waitInterruptibly(delay, controls);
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

async function closeOpenDialog(page, customContainer = null) {
  const container = customContainer || getVisibleInviteDialog(page);
  const dismissBtn = container
    .locator(
      'button[aria-label*="Close your conversation" i], button[data-control-name="overlay.close_conversation_window"], button[aria-label*="Dismiss" i], button[aria-label*="Close" i]',
    )
    .or(
      container
        .locator('button, a')
        .filter({ hasText: /^\s*(Cancel|Dismiss|Close|Not now|No thanks)\s*$/i }),
    )
    .first();
  if (await dismissBtn.isVisible().catch(() => false)) {
    await dismissBtn.click().catch(() => {});
    await container.waitFor({ state: 'hidden', timeout: 2_000 }).catch(() => {});
    return;
  }
  await page.keyboard.press('Escape').catch(() => {});
  await container.waitFor({ state: 'hidden', timeout: 1_000 }).catch(() => {});
}

async function fillComposerTextSafely(page, box, submitBtn, text) {
  await box.click();
  await box.fill(text);
  if (submitBtn && (await submitBtn.isDisabled().catch(() => false))) {
    // Fallback for ProseMirror/TipTap/React editors; Shift+Enter avoids Enter-to-send on multiline DMs
    await box.click();
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    const lines = String(text).split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (idx > 0) {
        await page.keyboard.press('Shift+Enter');
      }
      if (lines[idx]) {
        await box.pressSequentially(lines[idx], { delay: 12 });
      }
    }
    await page.waitForTimeout(200);
  }
}

async function isProfileUnavailable(page) {
  return page
    .evaluate(() => {
      const text = document.body?.innerText || '';
      return /this page doesn.{1,3}t exist|profile is not available|page not found/i.test(text);
    })
    .catch(() => false);
}

async function detectProfileAction(page, config = DEFAULT_CONFIG) {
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
  // Wait briefly for SPA action controls (More / Connect / Message / Follow / Pending / 1st) to hydrate
  await topCard
    .locator(
      'a[aria-label*="to connect" i], button[aria-label*="to connect" i], button:has-text("Connect"), a:has-text("Connect"), button:has-text("More"), button[aria-label^="Follow " i], button:has-text("Pending"), a:has-text("Pending"), button:has-text("Message"), a:has-text("Message"), span:has-text("1st"), [aria-label*="1st degree" i]',
    )
    .first()
    .waitFor({ state: 'visible', timeout: 5_000 })
    .catch(() => {});
  const settleMs = Math.max(150, Math.min(1200, Number(config.minActionDelayMs ?? 800)));
  await page.waitForTimeout(settleMs);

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

async function completeSendWithoutNoteInvite(
  page,
  row,
  sendWithoutNoteBtn,
  config,
  screenshotDir,
  controls,
) {
  let shotPath = null;
  if (config.dryRun || config.requireApproval) {
    await fs.mkdir(screenshotDir, { recursive: true });
    shotPath = path.join(
      screenshotDir,
      `row-${row.rowNumber}-${config.dryRun ? 'dry-run-no-note' : 'approval-no-note'}.png`,
    );
    await page.screenshot({ path: shotPath });
  }

  if (config.requireApproval && typeof controls.onApprovalRequired === 'function') {
    const proposal = {
      rowNumber: row.rowNumber,
      id: row.id || null,
      name: row.name,
      company: row.company || null,
      title: row.title || null,
      profileUrl: row.profileUrl,
      personalizedMessage: row.personalizedMessage,
      actionStage: 'connect_without_note',
      dryRun: Boolean(config.dryRun),
      screenshotPath: shotPath,
    };
    controls.onProgress?.({ type: 'approval_required', ...proposal });
    const decision = await controls.onApprovalRequired(proposal);
    if (decision === 'skip') {
      await closeOpenDialog(page);
      return {
        newStatus: STATUS.SKIPPED,
        requestStatus: STATUS.SKIPPED,
        followUpStatus: 'Skipped',
        screenshotPath: shotPath,
        note: 'Skipped by operator during manual approval (no-note fallback)',
      };
    }
    if (decision === 'stop' || decision !== 'approve') {
      await closeOpenDialog(page);
      return {
        newStatus: row.previousStatus,
        requestStatus: 'Not Sent',
        screenshotPath: shotPath,
        haltReason: 'Stopped by user during manual approval',
        note: 'Stopped before sending no-note invite during manual approval',
      };
    }
  }

  if (config.dryRun) {
    await closeOpenDialog(page);
    return {
      newStatus: STATUS.NOT_CONNECTED,
      requestStatus: STATUS.DRY_RUN_NO_NOTE,
      followUpStatus: 'Preview - Will Send No Note',
      fallbackUsed: true,
      noteQuotaReached: true,
      sentWithoutNote: true,
      screenshotPath: shotPath,
      note: `Dry run OK (personalized-note quota reached; ready for "Send without a note" fallback + post-acceptance DM). Screenshot: ${shotPath}`,
    };
  }

  if ((await actionPause(config, controls)) === 'stop') {
    await closeOpenDialog(page);
    return {
      newStatus: row.previousStatus,
      requestStatus: 'Not Sent',
      haltReason: 'Stopped by user',
      note: 'Stopped before clicking "Send without a note"',
    };
  }

  await sendWithoutNoteBtn.click();
  await getVisibleInviteDialog(page)
    .waitFor({ state: 'hidden', timeout: config.actionTimeoutMs })
    .catch(() => {});
  await page.waitForTimeout(800);

  const postSendIssue = await detectSecurityOrRestriction(page);
  if (postSendIssue) {
    await fs.mkdir(screenshotDir, { recursive: true });
    const reviewShot = path.join(screenshotDir, `row-${row.rowNumber}-manual-review.png`);
    await page.screenshot({ path: reviewShot }).catch(() => {});
    return {
      newStatus: STATUS.MANUAL_REVIEW,
      requestStatus: STATUS.MANUAL_REVIEW,
      screenshotPath: reviewShot,
      manualReviewIssue: postSendIssue,
      haltReason: postSendIssue.reason,
      note: `Paused for manual review: ${postSendIssue.reason}`,
    };
  }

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
      note: `Halted: ${toastText || 'No-note invitation rejected by LinkedIn'}`,
    };
  }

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
    newStatus: STATUS.PENDING_NO_NOTE,
    requestStatus: 'Sent (No Note)',
    followUpStatus: 'Awaiting Acceptance',
    fallbackUsed: true,
    noteQuotaReached: true,
    sentWithoutNote: true,
    screenshotPath: shotPath,
    note: `Connection request sent without a note (note quota reached${pendingConfirmed ? ', Pending confirmed' : ''}); original personalized message queued for acceptance`,
  };
}

async function handleSendWithoutNoteFallback(
  page,
  row,
  detected,
  config,
  screenshotDir,
  controls,
  quotaState,
) {
  if (config.fallbackSendWithoutNote === false) {
    return handleMonthlyLimitReached(page, row, config, screenshotDir);
  }

  const findNoNoteBtn = (dlg) =>
    dlg
      .locator('button, a, div[role="button"]')
      .filter({ hasText: /^\s*Send without a note\s*$/i })
      .first();

  let dialog = getVisibleInviteDialog(page);
  let noNoteBtn = findNoNoteBtn(dialog);

  if (!(await noNoteBtn.isVisible().catch(() => false))) {
    // Upsell modal replaced the initial invite modal after clicking "Add a note"; close and re-open Connect cleanly once
    await closeOpenDialog(page);
    if ((await actionPause(config, controls)) === 'stop') {
      return {
        newStatus: row.previousStatus,
        requestStatus: 'Not Sent',
        haltReason: 'Stopped by user',
        note: 'Stopped while switching to no-note fallback',
      };
    }

    const refreshed = await detectProfileAction(page, config);
    if (refreshed.state !== 'CONNECT_DIRECT' && refreshed.state !== 'CONNECT_IN_MORE') {
      return handleMonthlyLimitReached(page, row, config, screenshotDir);
    }

    await refreshed.connectLocator.evaluate((el) => {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
    }).catch(() => {});
    await refreshed.connectLocator.click();

    dialog = getVisibleInviteDialog(page);
    await dialog.waitFor({ state: 'visible', timeout: config.actionTimeoutMs }).catch(() => {});
    noNoteBtn = findNoNoteBtn(dialog);
  }

  if (
    !(await noNoteBtn.isVisible().catch(() => false)) ||
    (await noNoteBtn.isDisabled().catch(() => false))
  ) {
    return handleMonthlyLimitReached(page, row, config, screenshotDir);
  }

  if (!quotaState.exhausted) {
    quotaState.exhausted = true;
    controls.onProgress?.({
      type: 'note_quota_fallback',
      rowNumber: row.rowNumber,
      reason: 'Personalized-note quota reached — switching to "Send without a note" fallback',
    });
  }

  return completeSendWithoutNoteInvite(page, row, noNoteBtn, config, screenshotDir, controls);
}

async function handleConnectionFlow(
  page,
  row,
  detected,
  config,
  screenshotDir,
  controls = {},
  quotaState = { exhausted: false },
) {
  if (row.personalizedMessage.length > config.maxNoteLength) {
    return {
      newStatus: STATUS.NEEDS_REVIEW,
      requestStatus: STATUS.NEEDS_REVIEW,
      note: `Needs review: Note is ${row.personalizedMessage.length} chars (exceeds ${config.maxNoteLength}-char limit; not sent)`,
    };
  }

  if ((await actionPause(config, controls)) === 'stop') {
    return {
      newStatus: row.previousStatus,
      requestStatus: 'Not Sent',
      haltReason: 'Stopped by user',
      note: 'Stopped before clicking Connect',
    };
  }

  await detected.connectLocator.evaluate((el) => {
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
  }).catch(() => {});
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
      await dialog.waitFor({ state: 'visible', timeout: config.actionTimeoutMs }).catch(() => {});
      if (!(await dialog.isVisible().catch(() => false))) {
        const instantPending = await page
          .locator('main section')
          .first()
          .locator('[aria-label*="Pending" i], [aria-label*="Withdraw" i]')
          .or(page.locator('main section').first().locator('button, a').filter({ hasText: /^\s*Pending\s*$/i }))
          .first()
          .isVisible()
          .catch(() => false);
        if (instantPending) {
          if (config.dryRun) {
            return {
              newStatus: STATUS.PENDING,
              requestStatus: 'Already Pending',
              note: 'Invitation already transitioned to Pending',
            };
          }
          return {
            newStatus: STATUS.PENDING_NO_NOTE,
            requestStatus: 'Sent (No Note)',
            followUpStatus: 'Awaiting Acceptance',
            sentWithoutNote: true,
            note: 'Invitation sent immediately without note dialog (Pending confirmed)',
          };
        }
        throw new Error('Invite modal did not appear after clicking Connect');
      }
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
    'text=/0 personalized invitations remaining|no personalized invitations remaining|reached your monthly limit|out of personalized invitations|used all your monthly custom invites|send unlimited personalized invites with premium|reactivate premium|start.*premium|try.*premium|upgrade.*premium|personalized (invites|invitations|notes) left|personalized note limit/i';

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
    quotaState.exhausted &&
    config.fallbackSendWithoutNote !== false
  ) {
    const directNoNoteBtn = dialog
      .locator('button, a, div[role="button"]')
      .filter({ hasText: /^\s*Send without a note\s*$/i })
      .first();
    if (
      (await directNoNoteBtn.isVisible().catch(() => false)) &&
      !(await directNoNoteBtn.isDisabled().catch(() => false))
    ) {
      return completeSendWithoutNoteInvite(
        page,
        row,
        directNoNoteBtn,
        config,
        screenshotDir,
        controls,
      );
    }
  }

  if (
    !(await noteBox.isVisible().catch(() => false)) &&
    (await limitOnPageOrDialog.isVisible().catch(() => false))
  ) {
    return handleSendWithoutNoteFallback(
      page,
      row,
      detected,
      config,
      screenshotDir,
      controls,
      quotaState,
    );
  }

  if (!(await noteBox.isVisible().catch(() => false))) {
    const addNoteBtn = dialog
      .locator('a, button, div[role="button"]')
      .filter({ hasText: /^\s*Add a note\s*$/i })
      .first();
    if (!(await addNoteBtn.isVisible().catch(() => false))) {
      const noNoteFallbackBtn = dialog
        .locator('button, a, div[role="button"]')
        .filter({ hasText: /^\s*Send without a note\s*$/i })
        .first();
      if (
        (await noNoteFallbackBtn.isVisible().catch(() => false)) &&
        !(await noNoteFallbackBtn.isDisabled().catch(() => false))
      ) {
        if (config.fallbackSendWithoutNote !== false) {
          if (!quotaState.exhausted) {
            quotaState.exhausted = true;
            controls.onProgress?.({
              type: 'note_quota_fallback',
              rowNumber: row.rowNumber,
              reason: 'Personalized-note option unavailable — using "Send without a note" fallback',
            });
          }
          return completeSendWithoutNoteInvite(
            page,
            row,
            noNoteFallbackBtn,
            config,
            screenshotDir,
            controls,
          );
        }
        return handleMonthlyLimitReached(page, row, config, screenshotDir);
      }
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
      return handleSendWithoutNoteFallback(
        page,
        row,
        detected,
        config,
        screenshotDir,
        controls,
        quotaState,
      );
    }

    if ((await actionPause(config, controls)) === 'stop') {
      await closeOpenDialog(page);
      return {
        newStatus: row.previousStatus,
        requestStatus: 'Not Sent',
        haltReason: 'Stopped by user',
        note: 'Stopped before adding personalized note',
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
      return handleSendWithoutNoteFallback(
        page,
        row,
        detected,
        config,
        screenshotDir,
        controls,
        quotaState,
      );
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

  const activeDlg = getVisibleInviteDialog(page);
  const sendBtnCheck = activeDlg
    .locator('button, a, div[role="button"]')
    .filter({ hasText: /^\s*Send(\s+invitation)?\s*$/i })
    .first();
  await fillComposerTextSafely(page, noteBox, sendBtnCheck, row.personalizedMessage);
  if ((await actionPause(config, controls)) === 'stop') {
    await closeOpenDialog(page);
    return {
      newStatus: row.previousStatus,
      requestStatus: 'Not Sent',
      haltReason: 'Stopped by user',
      note: 'Stopped before reviewing prepared note',
    };
  }

  const sendEnabled = !(await sendBtnCheck.isDisabled().catch(() => true));

  let shotPath = null;
  if (config.dryRun || config.requireApproval) {
    await fs.mkdir(screenshotDir, { recursive: true });
    shotPath = path.join(
      screenshotDir,
      `row-${row.rowNumber}-${config.dryRun ? 'dry-run' : 'approval'}.png`,
    );
    await page.screenshot({ path: shotPath });
  }

  if (config.requireApproval && typeof controls.onApprovalRequired === 'function') {
    controls.onProgress?.({
      type: 'approval_required',
      rowNumber: row.rowNumber,
      id: row.id || null,
      name: row.name,
      company: row.company || null,
      title: row.title || null,
      profileUrl: row.profileUrl,
      personalizedMessage: row.personalizedMessage,
      dryRun: Boolean(config.dryRun),
      screenshotPath: shotPath,
    });
    const decision = await controls.onApprovalRequired({
      rowNumber: row.rowNumber,
      id: row.id || null,
      name: row.name,
      company: row.company || null,
      title: row.title || null,
      profileUrl: row.profileUrl,
      personalizedMessage: row.personalizedMessage,
      dryRun: Boolean(config.dryRun),
      screenshotPath: shotPath,
    });
    if (decision === 'skip') {
      await closeOpenDialog(page);
      return {
        newStatus: STATUS.SKIPPED,
        requestStatus: STATUS.SKIPPED,
        screenshotPath: shotPath,
        note: 'Skipped by operator during manual approval',
      };
    }
    if (decision === 'stop' || decision !== 'approve') {
      await closeOpenDialog(page);
      return {
        newStatus: row.previousStatus,
        requestStatus: 'Not Sent',
        screenshotPath: shotPath,
        haltReason: 'Stopped by user during manual approval',
        note: 'Stopped before sending during manual approval',
      };
    }
  }

  if (config.dryRun) {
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

  if ((await actionPause(config, controls)) === 'stop') {
    await closeOpenDialog(page);
    return {
      newStatus: row.previousStatus,
      requestStatus: 'Not Sent',
      haltReason: 'Stopped by user',
      note: 'Stopped before clicking Send',
    };
  }

  await sendBtn.click();
  await activeDlg.waitFor({ state: 'hidden', timeout: config.actionTimeoutMs }).catch(() => {});
  await page.waitForTimeout(800);

  const postSendIssue = await detectSecurityOrRestriction(page);
  if (postSendIssue) {
    await fs.mkdir(screenshotDir, { recursive: true });
    const reviewShot = path.join(screenshotDir, `row-${row.rowNumber}-manual-review.png`);
    await page.screenshot({ path: reviewShot }).catch(() => {});
    return {
      newStatus: STATUS.MANUAL_REVIEW,
      requestStatus: STATUS.MANUAL_REVIEW,
      screenshotPath: reviewShot,
      manualReviewIssue: postSendIssue,
      haltReason: postSendIssue.reason,
      note: `Paused for manual review: ${postSendIssue.reason}`,
    };
  }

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
    followUpStatus: 'Not Required',
    screenshotPath: shotPath,
    note: `Connection request sent (${row.personalizedMessage.length} chars${pendingConfirmed ? ', Pending confirmed' : ''})`,
  };
}

async function handleAcceptedFollowUpMessage(
  page,
  row,
  detected,
  config,
  screenshotDir,
  controls = {},
) {
  if (detected.state === 'PENDING') {
    return {
      newStatus: STATUS.PENDING_NO_NOTE,
      requestStatus: 'Already Pending (No Note)',
      followUpStatus: 'Awaiting Acceptance',
      sentWithoutNote: true,
      note: 'Still pending (no-note request awaiting acceptance before sending original message)',
    };
  }

  if (detected.state !== 'ACCEPTED') {
    return {
      newStatus: STATUS.SKIPPED,
      requestStatus: STATUS.SKIPPED,
      followUpStatus: 'Skipped',
      note: `Skipped follow-up DM: profile state is ${detected.state} (not accepted)`,
    };
  }

  if (row.personalizedMessage.length > config.maxNoteLength) {
    return {
      newStatus: STATUS.NEEDS_REVIEW,
      requestStatus: STATUS.NEEDS_REVIEW,
      followUpStatus: 'Needs Review',
      note: `Needs review: Follow-up message is ${row.personalizedMessage.length} chars (exceeds ${config.maxNoteLength}-char limit; not modified)`,
    };
  }

  const topCard = page.locator('main section').first();
  const messageBtn = topCard
    .locator('a[aria-label^="Message" i], button[aria-label^="Message" i]')
    .or(topCard.locator('button, a, div[role="button"]').filter({ hasText: /^\s*Message\s*$/i }))
    .first();

  if (!(await messageBtn.isVisible().catch(() => false))) {
    return {
      newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
      requestStatus: row.previousRequestStatus || 'Sent (No Note)',
      followUpStatus: 'Message Button Unavailable',
      sentWithoutNote: true,
      note: 'Prospect accepted, but "Message" button was not found on profile card',
    };
  }

  if ((await actionPause(config, controls)) === 'stop') {
    return {
      newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
      requestStatus: row.previousRequestStatus || 'Sent (No Note)',
      followUpStatus: 'Paused / Stopped',
      sentWithoutNote: true,
      haltReason: 'Stopped by user',
      note: 'Stopped before opening Messaging dialog',
    };
  }

  await messageBtn.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' })).catch(() => {});
  await messageBtn.click();

  const msgContainer = page
    .locator('.msg-overlay-conversation-bubble:visible, [role="dialog"]:visible, dialog[open], main')
    .filter({
      has: page.locator(
        '.msg-form__contenteditable, [contenteditable="true"][role="textbox"], textarea[name="message"], textarea',
      ),
    })
    .last();
  await msgContainer.waitFor({ state: 'visible', timeout: config.actionTimeoutMs }).catch(() => {});

  const composerBox = msgContainer
    .locator('.msg-form__contenteditable, [contenteditable="true"][role="textbox"], textarea[name="message"], textarea')
    .first();
  await composerBox.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});

  if (!(await composerBox.isVisible().catch(() => false))) {
    await closeOpenDialog(page, msgContainer);
    return {
      newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
      requestStatus: row.previousRequestStatus || 'Sent (No Note)',
      followUpStatus: 'Messaging Unavailable',
      sentWithoutNote: true,
      note: 'Skipped DM: Messaging composer did not open (or requires InMail/Premium)',
    };
  }

  // Wait briefly for existing thread messages to hydrate before duplicate-DM inspection
  await msgContainer
    .locator('.msg-s-event-listitem__body, .msg-s-message-group__messages p, [data-test-id="message-text"], [data-message-body]')
    .first()
    .waitFor({ state: 'visible', timeout: 400 })
    .catch(() => {});

  // Prevent duplicate DM if the exact personalized message already appears in this thread
  const normWs = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
  const targetNormalized = normWs(row.personalizedMessage);
  const existingTexts = await msgContainer
    .locator('.msg-s-event-listitem__body, .msg-s-message-group__messages p, [data-test-id="message-text"], [data-message-body]')
    .allInnerTexts()
    .catch(() => []);
  const alreadySentInThread = existingTexts.some((t) => normWs(t) === targetNormalized);

  if (alreadySentInThread) {
    await closeOpenDialog(page, msgContainer);
    return {
      newStatus: STATUS.MESSAGE_SENT,
      requestStatus: 'Message Sent',
      followUpStatus: 'Already Messaged',
      messageSent: true,
      alreadyMessagedInThread: true,
      sentWithoutNote: true,
      note: 'Original personalized message already exists in LinkedIn chat thread — duplicate prevented',
    };
  }

  const sendMsgBtn = msgContainer
    .locator('button[type="submit"], button, div[role="button"]')
    .filter({ hasText: /^\s*Send\s*$/i })
    .first();

  await fillComposerTextSafely(page, composerBox, sendMsgBtn, row.personalizedMessage);
  if ((await actionPause(config, controls)) === 'stop') {
    await closeOpenDialog(page, msgContainer);
    return {
      newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
      requestStatus: row.previousRequestStatus || 'Sent (No Note)',
      followUpStatus: 'Stopped',
      sentWithoutNote: true,
      haltReason: 'Stopped by user',
      note: 'Stopped before sending follow-up message',
    };
  }

  let shotPath = null;
  if (config.dryRun || config.requireApproval) {
    await fs.mkdir(screenshotDir, { recursive: true });
    shotPath = path.join(
      screenshotDir,
      `row-${row.rowNumber}-dm-${config.dryRun ? 'dry-run' : 'approval'}.png`,
    );
    await page.screenshot({ path: shotPath });
  }

  if (config.requireApproval && typeof controls.onApprovalRequired === 'function') {
    const proposal = {
      rowNumber: row.rowNumber,
      id: row.id || null,
      name: row.name,
      company: row.company || null,
      title: row.title || null,
      profileUrl: row.profileUrl,
      personalizedMessage: row.personalizedMessage,
      actionStage: 'send_follow_up_message',
      dryRun: Boolean(config.dryRun),
      screenshotPath: shotPath,
    };
    controls.onProgress?.({ type: 'approval_required', ...proposal });
    const decision = await controls.onApprovalRequired(proposal);
    if (decision === 'skip') {
      await closeOpenDialog(page, msgContainer);
      return {
        newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
        requestStatus: row.previousRequestStatus || 'Sent (No Note)',
        followUpStatus: 'Skipped by operator',
        sentWithoutNote: true,
        screenshotPath: shotPath,
        note: 'Follow-up DM skipped during manual approval (prospect still accepted)',
      };
    }
    if (decision === 'stop' || decision !== 'approve') {
      await closeOpenDialog(page, msgContainer);
      return {
        newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
        requestStatus: row.previousRequestStatus || 'Sent (No Note)',
        followUpStatus: 'Stopped before DM',
        sentWithoutNote: true,
        screenshotPath: shotPath,
        haltReason: 'Stopped by user during manual approval',
        note: 'Stopped before sending follow-up message',
      };
    }
  }

  if (config.dryRun) {
    await closeOpenDialog(page, msgContainer);
    return {
      newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
      requestStatus: STATUS.DRY_RUN_DM_READY,
      followUpStatus: 'Dry Run - DM Ready',
      sentWithoutNote: true,
      screenshotPath: shotPath,
      note: `Dry run OK (prospect accepted; original message ready for DM without editing). Screenshot: ${shotPath}`,
    };
  }

  if (await sendMsgBtn.isDisabled().catch(() => true)) {
    await closeOpenDialog(page, msgContainer);
    return {
      newStatus: STATUS.FAILED,
      requestStatus: STATUS.FAILED,
      followUpStatus: 'Failed',
      isError: true,
      note: 'Error: Message Send button remained disabled after entering message',
    };
  }

  if ((await actionPause(config, controls)) === 'stop') {
    await closeOpenDialog(page, msgContainer);
    return {
      newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
      requestStatus: row.previousRequestStatus || 'Sent (No Note)',
      followUpStatus: 'Stopped',
      sentWithoutNote: true,
      haltReason: 'Stopped by user',
      note: 'Stopped before clicking message Send',
    };
  }

  await sendMsgBtn.click();
  await page.waitForTimeout(800);

  const postDmSecurity = await detectSecurityOrRestriction(page);
  if (postDmSecurity) {
    await fs.mkdir(screenshotDir, { recursive: true });
    const reviewShot = path.join(screenshotDir, `row-${row.rowNumber}-dm-manual-review.png`);
    await page.screenshot({ path: reviewShot }).catch(() => {});
    return {
      newStatus: STATUS.MANUAL_REVIEW,
      requestStatus: STATUS.MANUAL_REVIEW,
      followUpStatus: 'Manual Review Required',
      sentWithoutNote: true,
      screenshotPath: reviewShot,
      manualReviewIssue: postDmSecurity,
      haltReason: postDmSecurity.reason,
      note: `Paused for manual review after DM attempt: ${postDmSecurity.reason}`,
    };
  }

  const msgLimitToast = page
    .locator('[role="alert"], .artdeco-toast-item')
    .filter({ hasText: /messaging limit|unable to send|reached.*limit|couldn't send/i })
    .first();
  if (await msgLimitToast.isVisible().catch(() => false)) {
    const toastText = (await msgLimitToast.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    const issue = {
      kind: 'restriction',
      reason: toastText || 'LinkedIn messaging limit/warning detected',
    };
    await fs.mkdir(screenshotDir, { recursive: true });
    const reviewShot = path.join(screenshotDir, `row-${row.rowNumber}-dm-limit-review.png`);
    await page.screenshot({ path: reviewShot }).catch(() => {});
    return {
      newStatus: STATUS.MANUAL_REVIEW,
      requestStatus: STATUS.MANUAL_REVIEW,
      followUpStatus: 'Paused - Messaging Limit',
      sentWithoutNote: true,
      screenshotPath: reviewShot,
      manualReviewIssue: issue,
      haltReason: issue.reason,
      note: `Paused: ${issue.reason}`,
    };
  }

  return {
    newStatus: STATUS.MESSAGE_SENT,
    requestStatus: 'Message Sent',
    followUpStatus: 'Message Sent',
    messageSent: true,
    messageSentAt: new Date().toISOString(),
    sentWithoutNote: true,
    screenshotPath: shotPath,
    note: `Original personalized message sent separately after acceptance (${row.personalizedMessage.length} chars)`,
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

export function summarizeRunResults(results = []) {
  const counts = {
    total: results.length,
    sent: 0,
    sentWithoutNote: 0,
    awaitingAcceptance: 0,
    messagesSent: 0,
    alreadyConnected: 0,
    alreadyPending: 0,
    skipped: 0,
    skippedPriorExport: 0,
    needsReview: 0,
    manualReviewRequired: 0,
    failed: 0,
    dryRunReady: 0,
    deferred: 0,
  };

  for (const r of results) {
    if (r.deferred) counts.deferred += 1;
    else if (r.newStatus === STATUS.SKIPPED_PRIOR_EXPORT) counts.skippedPriorExport += 1;
    else if (r.newStatus === STATUS.NEEDS_REVIEW) counts.needsReview += 1;
    else if (r.newStatus === STATUS.MANUAL_REVIEW) counts.manualReviewRequired += 1;
    else if (r.newStatus === STATUS.FAILED) counts.failed += 1;
    else if (
      r.requestStatus === STATUS.DRY_RUN_READY ||
      r.requestStatus === STATUS.DRY_RUN_NO_NOTE ||
      r.requestStatus === STATUS.DRY_RUN_DM_READY
    ) {
      counts.dryRunReady += 1;
    } else if (
      (r.newStatus === STATUS.MESSAGE_SENT || r.messageSent) &&
      !r.skippedBeforeVisit &&
      !r.isDuplicate &&
      !r.alreadyMessagedInThread
    ) {
      counts.messagesSent += 1;
    } else if (r.newStatus === STATUS.PENDING_NO_NOTE) {
      if (r.requestStatus === 'Sent (No Note)' && !r.skippedBeforeVisit && !r.isDuplicate) {
        counts.sent += 1;
        counts.sentWithoutNote += 1;
      }
      counts.awaitingAcceptance += 1;
    } else if (r.newStatus === STATUS.ACCEPTED_FOLLOW_UP_NEEDED) {
      counts.alreadyConnected += 1;
    } else if (r.newStatus === STATUS.ACCEPTED) counts.alreadyConnected += 1;
    else if (r.newStatus === STATUS.PENDING) {
      if (r.requestStatus === 'Sent' && !r.skippedBeforeVisit && !r.isDuplicate) counts.sent += 1;
      else counts.alreadyPending += 1;
    } else if (r.requestStatus === STATUS.SKIPPED || r.newStatus === STATUS.SKIPPED) {
      counts.skipped += 1;
    }
  }
  return counts;
}

/**
 * Process spreadsheet rows with strict dry-run, cautious pacing, pause/resume,
 * manual approval, security review pause, and duplicate-prevention safeguards.
 */
export async function runOutreachBatch(rawRows, userConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...userConfig };
  const onProgress = typeof config.onProgress === 'function' ? config.onProgress : () => {};
  const onRowProcessed = typeof config.onRowProcessed === 'function' ? config.onRowProcessed : null;
  const shouldStop = typeof config.shouldStop === 'function' ? config.shouldStop : () => false;
  const waitWhilePaused =
    typeof config.waitWhilePaused === 'function' ? config.waitWhilePaused : null;
  const onManualReviewRequired =
    typeof config.onManualReviewRequired === 'function' ? config.onManualReviewRequired : null;
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const screenshotDir = path.join(config.runsDir, 'screenshots', runId);
  const historyPath = config.historyPath || path.join(config.runsDir, 'outreach-history.json');

  const controls = {
    shouldStop,
    waitWhilePaused,
    onApprovalRequired: config.onApprovalRequired,
    onProgress,
  };

  const maxBatchLimit = Math.max(1, Number(config.maxBatchLimit || DEFAULT_CONFIG.maxBatchLimit));
  const batchCap = Math.max(1, Math.min(maxBatchLimit, Number(config.maxPerRun || DEFAULT_CONFIG.maxPerRun)));

  const outreachHistory = config.disableHistory ? {} : await loadOutreachHistory(historyPath);
  const validated = validateAndDedupeRows(rawRows, {
    maxNoteLength: config.maxNoteLength,
    outreachHistory,
  });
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
    if (!config.dryRun && !config.disableHistory && !item.skippedBeforeVisit && !item.isDuplicate) {
      await recordOutreachHistory(historyPath, [item]).catch(() => {});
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
          newStatus: row.valid
            ? row.duplicateHistoryStatus || row.previousStatus
            : STATUS.ERROR,
          requestStatus: row.duplicateMessagePrevented
            ? 'Message Sent'
            : row.isDuplicate
              ? STATUS.SKIPPED
              : row.previousRequestStatus || (row.valid ? row.previousStatus : STATUS.ERROR),
          ...(row.duplicateMessagePrevented ? { followUpStatus: 'Message Sent' } : {}),
          ...(row.isDuplicate ? { isDuplicate: true } : {}),
          skippedBeforeVisit: !row.isDuplicate && row.valid,
          note: row.skipReason,
          updatedAt: new Date().toISOString(),
        });
      }
    } else {
      eligibleRows.push(row);
    }
  }

  const batch = eligibleRows.slice(0, batchCap);
  const overflowRows = eligibleRows.slice(batchCap);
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
      note: `Deferred: exceeded batch limit (${batchCap})`,
      updatedAt: new Date().toISOString(),
    });
  }

  if (batch.length === 0) {
    const statusCounts = summarizeRunResults(results);
    const summary = {
      dryRun: config.dryRun,
      processed: 0,
      skipped: results.length,
      validationSummary,
      statusCounts,
      manualReviewRequired: false,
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
  let manualReviewRequired = false;
  let visitedCount = 0;
  const quotaState = { exhausted: false };

  const handleDetectedSecurityPause = async (issue, row = null) => {
    await writeSessionMeta(profileDir, false);
    await fs.mkdir(screenshotDir, { recursive: true });
    const shotName = row ? `row-${row.rowNumber}-manual-review.png` : 'manual-review-feed.png';
    const reviewShot = path.join(screenshotDir, shotName);
    await page.screenshot({ path: reviewShot }).catch(() => {});

    onProgress({
      type: 'manual_review_required',
      kind: issue.kind,
      reason: issue.reason,
      rowNumber: row?.rowNumber ?? null,
      name: row?.name ?? null,
      profileUrl: row?.profileUrl ?? null,
      screenshotPath: reviewShot,
    });

    if (!onManualReviewRequired) {
      manualReviewRequired = true;
      return { action: 'pause_halt', issue, screenshotPath: reviewShot };
    }

    let currentIssue = issue;
    while (true) {
      const decision = await onManualReviewRequired({
        kind: currentIssue.kind,
        reason: currentIssue.reason,
        rowNumber: row?.rowNumber ?? null,
        name: row?.name ?? null,
        profileUrl: row?.profileUrl ?? null,
        screenshotPath: reviewShot,
      });
      if (decision !== 'resume' || shouldStop()) {
        manualReviewRequired = true;
        return { action: 'stop', issue: currentIssue, screenshotPath: reviewShot };
      }
      await sleep(50);
      const recheck = await detectSecurityOrRestriction(page);
      if (!recheck) {
        onProgress({ type: 'resumed', reason: 'Manual security review cleared' });
        return { action: 'resumed', screenshotPath: reviewShot };
      }
      currentIssue = recheck;
      await page.screenshot({ path: reviewShot }).catch(() => {});
      onProgress({
        type: 'manual_review_required',
        kind: currentIssue.kind,
        reason: currentIssue.reason,
        rowNumber: row?.rowNumber ?? null,
        name: row?.name ?? null,
        profileUrl: row?.profileUrl ?? null,
        screenshotPath: reviewShot,
      });
    }
  };

  let skipLoop = false;

  try {
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded' });
    const feedIssue = await detectSecurityOrRestriction(page);
    if (feedIssue) {
      const pauseOutcome = await handleDetectedSecurityPause(feedIssue, null);
      if (pauseOutcome.action !== 'resumed') {
        haltedReason = feedIssue.reason;
        if (feedIssue.kind === 'auth' && !onManualReviewRequired) {
          throw new Error(haltedReason);
        }
        skipLoop = true;
      }
    }

    for (let i = 0; !skipLoop && i < batch.length; i += 1) {
      if (shouldStop()) {
        haltedReason = 'Stopped by user';
        break;
      }
      if (waitWhilePaused) {
        const pauseState = await waitWhilePaused();
        if (pauseState === 'stop' || shouldStop()) {
          haltedReason = 'Stopped by user';
          break;
        }
      }

      const row = batch[i];
      visitedCount += 1;
      onProgress({ type: 'row_start', rowNumber: row.rowNumber, name: row.name, profileUrl: row.profileUrl });

      try {
        await page.goto(row.profileUrl, { waitUntil: 'domcontentloaded' });
        const challenge = await detectSecurityOrRestriction(page);
        if (challenge) {
          const pauseOutcome = await handleDetectedSecurityPause(challenge, row);
          if (pauseOutcome.action !== 'resumed') {
            haltedReason = pauseOutcome.issue.reason;
            await pushResult(
              {
                rowNumber: row.rowNumber,
                ...rowMeta(row),
                name: row.name,
                profileUrl: row.profileUrl,
                previousStatus: row.previousStatus,
                newStatus: STATUS.MANUAL_REVIEW,
                requestStatus: STATUS.MANUAL_REVIEW,
                screenshotPath: pauseOutcome.screenshotPath,
                note: `Paused for manual review: ${pauseOutcome.issue.reason}`,
                updatedAt: new Date().toISOString(),
              },
              { notifySheet: false },
            );
            break;
          }
          // Resuming from CAPTCHA/checkpoint often redirects LinkedIn to /feed/; return to target profile
          const currentCanon = normalizeProfileUrl(page.url()).canonicalUrl;
          const targetCanon = normalizeProfileUrl(row.profileUrl).canonicalUrl;
          if (!currentCanon || currentCanon !== targetCanon) {
            await page.goto(row.profileUrl, { waitUntil: 'domcontentloaded' });
            const postReturnChallenge = await detectSecurityOrRestriction(page);
            if (postReturnChallenge) {
              const secondPause = await handleDetectedSecurityPause(postReturnChallenge, row);
              if (secondPause.action !== 'resumed') {
                haltedReason = secondPause.issue.reason;
                await pushResult(
                  {
                    rowNumber: row.rowNumber,
                    ...rowMeta(row),
                    name: row.name,
                    profileUrl: row.profileUrl,
                    previousStatus: row.previousStatus,
                    newStatus: STATUS.MANUAL_REVIEW,
                    requestStatus: STATUS.MANUAL_REVIEW,
                    screenshotPath: secondPause.screenshotPath,
                    note: `Paused for manual review: ${secondPause.issue.reason}`,
                    updatedAt: new Date().toISOString(),
                  },
                  { notifySheet: false },
                );
                break;
              }
            }
          }
        }

        if ((await actionPause(config, controls)) === 'stop') {
          haltedReason = 'Stopped by user';
          break;
        }

        const detected = await detectProfileAction(page, config);
        if (row.actionType === 'follow_up_message') {
          let outcome = await handleAcceptedFollowUpMessage(
            page,
            row,
            detected,
            config,
            screenshotDir,
            controls,
          );
          if (outcome.manualReviewIssue) {
            const pauseOutcome = await handleDetectedSecurityPause(outcome.manualReviewIssue, row);
            if (pauseOutcome.action === 'resumed') {
              outcome = {
                newStatus: STATUS.ACCEPTED_FOLLOW_UP_NEEDED,
                requestStatus: 'Reviewed',
                followUpStatus: 'Reviewed',
                sentWithoutNote: true,
                screenshotPath: pauseOutcome.screenshotPath,
                note: 'Manual review cleared — verify DM status before retrying',
              };
            } else {
              manualReviewRequired = true;
            }
          }
          await pushResult(
            {
              rowNumber: row.rowNumber,
              ...rowMeta(row),
              name: row.name,
              profileUrl: row.profileUrl,
              previousStatus: row.previousStatus,
              newStatus: outcome.newStatus,
              requestStatus: outcome.requestStatus ?? outcome.newStatus,
              ...(outcome.followUpStatus ? { followUpStatus: outcome.followUpStatus } : {}),
              ...(outcome.sentWithoutNote ? { sentWithoutNote: true } : {}),
              ...(outcome.alreadyMessagedInThread ? { alreadyMessagedInThread: true } : {}),
              ...(outcome.messageSent ? { messageSent: true, messageSentAt: outcome.messageSentAt } : {}),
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
        } else if (detected.state === 'ACCEPTED') {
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
          let outcome = await handleConnectionFlow(
            page,
            row,
            detected,
            config,
            screenshotDir,
            controls,
            quotaState,
          );

          if (outcome.manualReviewIssue) {
            const pauseOutcome = await handleDetectedSecurityPause(outcome.manualReviewIssue, row);
            if (pauseOutcome.action === 'resumed') {
              outcome = {
                newStatus: row.previousStatus,
                requestStatus: 'Reviewed',
                screenshotPath: pauseOutcome.screenshotPath,
                note: 'Manual review cleared — verify profile status before resending',
              };
            } else {
              manualReviewRequired = true;
            }
          }

          await pushResult(
            {
              rowNumber: row.rowNumber,
              ...rowMeta(row),
              name: row.name,
              profileUrl: row.profileUrl,
              previousStatus: row.previousStatus,
              newStatus: outcome.newStatus,
              requestStatus: outcome.requestStatus ?? outcome.newStatus,
              ...(outcome.followUpStatus ? { followUpStatus: outcome.followUpStatus } : {}),
              ...(outcome.fallbackUsed ? { fallbackUsed: true, noteQuotaReached: Boolean(outcome.noteQuotaReached) } : {}),
              ...(outcome.sentWithoutNote ? { sentWithoutNote: true } : {}),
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
        statusCounts: summarizeRunResults(results),
        manualReviewRequired,
        haltedReason,
      });

      if (i < batch.length - 1 && !shouldStop() && !haltedReason && !page.isClosed()) {
        const waitMs = randomInt(config.minDelayMs, config.maxDelayMs);
        console.log(`Waiting ${Math.round(waitMs / 1000)}s before next profile...`);
        onProgress({ type: 'waiting', waitMs, nextRowNumber: batch[i + 1].rowNumber });
        const waitResult = await waitInterruptibly(waitMs, controls);
        if (waitResult === 'stop') {
          haltedReason = 'Stopped by user';
          break;
        }
      }
    }
  } finally {
    await context.close().catch(() => {});
  }

  results.sort((a, b) => a.rowNumber - b.rowNumber);
  const statusCounts = summarizeRunResults(results);
  const summary = {
    dryRun: config.dryRun,
    processed: visitedCount,
    totalRows: rawRows.length,
    validationSummary,
    statusCounts,
    manualReviewRequired,
    haltedReason,
  };
  const artifacts = await writeRunArtifacts(config.runsDir, runId, results, summary);
  onProgress({ type: 'run_finished', runId, summary, results, artifacts });
  return { summary, results, artifacts };
}

