// Real-touch-device regression tests that plain desktop Chromium (used by
// e2e-event-day.mjs) can't reproduce, since it doesn't share iOS
// Safari's/Android Chrome's touch, selection, or keyboard-on-focus
// quirks. Two device emulations: WebKit + Playwright's 'iPad (gen 7)'
// preset, and Chromium + the 'Pixel 5' preset (hasTouch/isMobile on
// both).
//
// TESTS 1-3 (WebKit iPad): after scanning the Setup QR, tapping "Your
// Name" on Who-Are-You didn't bring up the keyboard on a real iPad. Root
// cause: the scanner overlay (with a still-live camera stream underneath)
// stayed open for 1.5s after a successful scan before auto-closing,
// overlapping with Who-Are-You being shown immediately — see
// showWhoAreYouScreen()'s stopQrScanner() call. Headless WebKit-on-macOS
// has no actual iOS virtual keyboard to (not-)show, so "the keyboard
// appears" isn't directly observable here — the best available proxy,
// and what these check: the element becomes document.activeElement after
// a real tap, AND it accepts typed text.
//
// TESTS 4-5 (title long-press, both emulations): the 1s title long-press
// (Scouter -> Lead PIN gate) used to let the browser's native text
// selection and iOS's copy/lookup/magnifier popup / Android's long-press
// context menu fire mid-hold, which could interrupt or visually clutter
// the gesture. Fixed with user-select:none/-webkit-touch-callout:none on
// the header plus a contextmenu preventDefault(), and replaced with a
// visible hold indicator (#titleHoldIndicator, CSS width transition on a
// .growing class). Checked on a single continuous real long-press, mid-
// hold and at completion: no text selection, the indicator growing, the
// PIN prompt opening at 1s, and the indicator resetting to 0 on release.
import { webkit, chromium, devices } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { installMailerGuard, assertMailerNeverReal } from './mailer-guard.mjs';
import { installAutoSignIn, clearAutoSignIn } from './auto-signin.mjs';
import { installGotoRetry } from './goto-retry.mjs';
import { installImportReviewAutoAccept } from './import-review-autoclick.mjs';
import { openExportSection5 } from './open-export-section5.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_URL = process.env.BIOBUZZ_TEST_URL || 'https://aaliya-code.github.io/ITKAN/biobuzz.html';
const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const results = [];
function record(name, pass, detail) {
  results.push({ name, pass: !!pass });
  console.log((pass ? '✅ PASS' : '❌ FAIL') + ' — ' + name + (detail ? ' :: ' + JSON.stringify(detail) : ''));
}
async function shot(page, name) {
  try { await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) }); } catch (e) { console.log('screenshot failed:', name, e.message); }
}
async function goScoutStep(page, step) {
  await page.click(`#page-scout .step-nav button[data-step="${step}"]`);
  await page.waitForTimeout(100);
}
// performActualSave() requires a signed-in account (scouter accounts are
// real Firebase sign-in now) — these touch-device checks are about
// save/reload/edit UI behavior, not accounts, so a seeded local session is
// enough to get past the guard, same approach as e2e-event-day.mjs.
async function signInLocally(page, name, username) {
  // beginAccountSession() -> startSessionWatcher() touches window.FB, which
  // the Firebase bootstrap module script populates asynchronously — a
  // fixed waitForTimeout() after goto() isn't always long enough (module
  // script + vendored SDK parse time varies), so wait on the same promise
  // the app's own classic-script code waits on before touching window.FB.
  await page.evaluate(() => window.__fbReadyPromise);
  await page.evaluate(({ name, username }) => {
    beginAccountSession({ scouterId: 'e2e_' + username, uid: 'e2e_uid_' + username, sessionId: 'e2e_session_' + username, name, username, role: 'scouter', isOwner: false });
    // Deliberately does NOT force the overlay closed — installAutoSignIn()
    // seeds a session before the page's own init() ever runs, so the
    // universal sign-in gate never triggers for these contexts in the
    // first place; there's nothing to close.
  }, { name, username });
}
// WebKit (unlike Chromium) surfaces Firestore's long-polling Listen
// channel being aborted on context.close()/navigation as a page error —
// "due to access control checks" — not a real app bug, just how WebKit
// reports an in-flight XHR getting cut off. Only a signed-in page (one
// with a live startSessionWatcher() listener) can ever produce this.
function isBenignFirestoreAbort(msg) {
  return /google\.firestore\.v1\.Firestore\/Listen\/channel/.test(msg) && /access control checks/.test(msg);
}
async function setStart(page, alliance) {
  await page.waitForTimeout(150);
  // Item 6: Set Start is a persistent toggle — stays on across any
  // number of placements until explicitly tapped off, so only turn it
  // ON when it isn't already (a blind click on an already-on toggle
  // would turn it OFF, turning the next "place" tap into a stray ink
  // stroke instead of moving the start marker).
  const alreadyOn = await page.evaluate(() => document.getElementById('set-start-btn').classList.contains('active'));
  if (!alreadyOn) await page.click('#set-start-btn');
  const box = await page.locator('#auto-path-canvas').boundingBox();
  const fieldX = alliance === 'red' ? 30 : 114;
  const fieldY = 20;
  const px = box.x + (fieldX / 144) * box.width;
  const py = box.y + (fieldY / 144) * box.height;
  await page.mouse.click(px, py);
  await page.waitForTimeout(100);
}
async function drawPath(page, alliance = 'red') {
  // On a short viewport (e.g. the iPhone 13 preset's 664px height) the Auto
  // Path card can sit partly below the fold, putting part of the drag path
  // below boundingBox()'s reported coordinates — synthetic mouse events
  // there don't land on anything. setStart() avoids this incidentally
  // because clicking #set-start-btn auto-scrolls; do the same here
  // explicitly since this function has no click of its own first.
  await page.locator('#auto-path-canvas').scrollIntoViewIfNeeded();
  // Item 6: Set Start is a persistent toggle now — callers drawing right
  // after setStart() need it explicitly tapped off first, or this drag
  // would just move the start marker again instead of drawing a stroke.
  const settingStartOn = await page.evaluate(() => document.getElementById('set-start-btn').classList.contains('active'));
  if (settingStartOn) await page.click('#set-start-btn');
  const box = await page.locator('#auto-path-canvas').boundingBox();
  const cy = box.y + box.height / 2;
  const baseX = alliance === 'red' ? box.x + box.width * 0.18 : box.x + box.width * 0.82;
  const dir = alliance === 'red' ? 1 : -1;
  await page.mouse.move(baseX, cy - 60);
  await page.mouse.down();
  await page.mouse.move(baseX + dir * 20, cy, { steps: 5 });
  await page.mouse.move(baseX + dir * 40, cy + 40, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(100);
}

async function longPressTitle(page) {
  const box = await page.locator('#headerTitle').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(1200);
  await page.mouse.up();
  await page.waitForTimeout(150);
}

// One continuous title long-press, checking mid-hold (no text selection,
// the hold indicator growing) and at completion (PIN prompt opens) —
// real touch/mobile emulation is what actually exercises the iOS
// copy/lookup/magnifier popup and Android's long-press context menu this
// is guarding against; plain desktop Chromium wouldn't trigger either.
async function checkTitleLongPress(page, labelPrefix) {
  const box = await page.locator('#headerTitle').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(300);
  const midHold = await page.evaluate(() => ({
    selection: window.getSelection().toString(),
    holdBarGrowing: document.getElementById('titleHoldIndicator').classList.contains('growing'),
    holdBarWidth: document.getElementById('titleHoldIndicator').getBoundingClientRect().width,
  }));
  record(`${labelPrefix}: no text selection mid-hold (window.getSelection() empty)`, midHold.selection === '', midHold);
  record(`${labelPrefix}: hold indicator is growing mid-hold`, midHold.holdBarGrowing && midHold.holdBarWidth > 0, midHold);

  await page.waitForTimeout(900); // total ~1200ms held
  const pinVisible = await page.locator('#pinOverlay').isVisible();
  record(`${labelPrefix}: PIN prompt opens after a 1s hold`, pinVisible);
  await page.mouse.up();
  await page.waitForTimeout(150);
  const afterRelease = await page.evaluate(() => document.getElementById('titleHoldIndicator').getBoundingClientRect().width);
  record(`${labelPrefix}: hold indicator resets to 0 after release`, afterRelease === 0, { afterRelease });
  await page.click('#pinCancelBtn').catch(() => {});
}

// Simulates a successful QR scan completing (same handleScannedUrl() path
// a real camera frame decode takes) without needing a real camera, which
// isn't available headless either way on real hardware or in CI.
async function simulateScan(page, payload) {
  await page.evaluate(() => {
    document.getElementById('scannerOverlay').style.display = 'block';
    lastScannedText = null;
  });
  const url = await page.evaluate(async (p) => {
    const b64url = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(p)));
    return buildQrUrls('r' + Math.random().toString(36).slice(2, 8), b64url)[0];
  }, payload);
  await page.evaluate(async (u) => { await handleScannedUrl(u); }, url);
}

async function tapTypeCheck(page, label, selector, text) {
  await page.tap(selector);
  await page.waitForTimeout(150);
  const expectedId = selector.replace('#', '');
  const activeBefore = await page.evaluate(() => document.activeElement ? document.activeElement.id : null);
  await page.keyboard.type(text);
  await page.waitForTimeout(100);
  const valueAfter = await page.evaluate((sel) => document.querySelector(sel).value, selector);
  const pass = activeBefore === expectedId && valueAfter.includes(text);
  record(label, pass, { activeBefore, valueAfter });
  return pass;
}

const iPad = devices['iPad (gen 7)'];
const iPhone = devices['iPhone 13']; // 390px width, DPR 3, hasTouch, isMobile
const browser = installGotoRetry(installImportReviewAutoAccept(installAutoSignIn(installMailerGuard(await webkit.launch()))));

// Runs the full WebKit regression suite once per device profile — iPad and
// iPhone are different enough (viewport, DPR, touch target sizing) that a fix
// verified only at iPad size isn't verified at iPhone size. See the
// four-profile testing rule in project memory: WebKit iPhone, WebKit iPad,
// Chromium Android, Chromium desktop.
async function runWebkitSuite(profile, iPadLabel, shotSuffix) {
    // ══════════ TEST 1: Setup QR -> Who-Are-You name input ══════════
    // Genuinely fresh/signed-out — this test specifically exercises the
    // sign-in CARD itself (font-size, tap-to-focus), so it must NOT use
    // installAutoSignIn()'s seeded session like every other test here does.
    const ctx1 = await browser.newContext({ ...profile });
    await clearAutoSignIn(ctx1);
    const page1 = await ctx1.newPage();
    const pageErrors1 = [];
    page1.on('pageerror', err => pageErrors1.push(err.message));
    await page1.goto(LIVE_URL, { waitUntil: 'load' });
    await page1.waitForTimeout(400);

    await simulateScan(page1, {
      k: 'setup',
      ev: { name: 'iPad Keyboard Test Event', code: 'IPADKB1', season: 2026 },
      tm: [{ n: '101', nm: '' }],
      sc: [{ t: 'Q', m: '1', r1: '101', r2: '102', b1: '201', b2: '202' }],
    });

    const scannerClosedBeforeShown = await page1.evaluate(() => ({
      scannerOverlayDisplay: getComputedStyle(document.getElementById('scannerOverlay')).display,
      whoAreYouDisplay: getComputedStyle(document.getElementById('whoAreYouOverlay')).display,
    }));
    record(`${iPadLabel}: Scanner overlay is closed (not just covered) before Who-Are-You is shown`,
      scannerClosedBeforeShown.scannerOverlayDisplay === 'none' && scannerClosedBeforeShown.whoAreYouDisplay === 'block',
      scannerClosedBeforeShown);

    // A fresh, never-signed-in, online device lands on the sign-in card —
    // #waySignInUsername is the Who-Are-You overlay's first real text input
    // now (the old free-text #way-scouterName no longer exists).
    const fontSize = await page1.evaluate(() => parseFloat(getComputedStyle(document.getElementById('waySignInUsername')).fontSize));
    record(`${iPadLabel}: #waySignInUsername font-size is >= 16px (iOS auto-zooms inputs below that on focus)`, fontSize >= 16, { fontSize });

    await tapTypeCheck(page1, `${iPadLabel}: Who-Are-You username input: tap focuses it and accepts typed text`, '#waySignInUsername', 'iPad Tester');
    await ctx1.close();

    // ══════════ TEST 2: Lead PIN input ══════════
    const ctx2 = await browser.newContext({ ...profile });
    const page2 = await ctx2.newPage();
    await page2.goto(LIVE_URL, { waitUntil: 'load' });
    await page2.waitForTimeout(400);
    await longPressTitle(page2);
    await page2.waitForTimeout(200);
    const pinOk = await tapTypeCheck(page2, `${iPadLabel}: Lead PIN input: tap focuses it and accepts typed text`, '#pinInput', '8462');
    if (pinOk) {
      await page2.click('#pinSubmitBtn');
      await page2.waitForTimeout(300);
      const role = await page2.evaluate(() => deviceRole);
      record(`${iPadLabel}: Lead PIN: typed PIN actually unlocks Lead mode (proves it really reached the input, not just activeElement)`, role === 'lead', { role });
    }
    await ctx2.close();

    // ══════════ TEST 3: Reset QR "DELETE" confirm (native prompt()) ══════════
    // Not a DOM element — document.activeElement doesn't apply to a native
    // dialog. The real proof the typed text reached it: providing "DELETE"
    // via the dialog and accepting it actually wipes the device, same as a
    // human typing it on the real on-screen/hardware keyboard would.
    const leadCtx = await browser.newContext({ ...profile });
    const scoutCtx = await browser.newContext({ ...profile });
    const lead = await leadCtx.newPage();
    const scout = await scoutCtx.newPage();
    await lead.goto(LIVE_URL, { waitUntil: 'load' });
    await scout.goto(LIVE_URL, { waitUntil: 'load' });
    await lead.waitForTimeout(300);
    await scout.waitForTimeout(300);

    await longPressTitle(lead);
    await lead.fill('#pinInput', '8462');
    await lead.click('#pinSubmitBtn');
    await lead.waitForTimeout(300);
    await lead.click('nav button[data-page="export"]');
    await lead.waitForTimeout(150);
    await openExportSection5(lead);
    lead.once('dialog', d => d.accept()); // Show Reset QR's single confirm()
    await lead.click('#showResetQrBtn');
    await lead.waitForTimeout(300);

    const resetUrl = await lead.evaluate(() => qrState.urls[0]);
    await scout.evaluate(() => { document.getElementById('scannerOverlay').style.display = 'block'; lastScannedText = null; });
    await scout.evaluate(async (u) => { await handleScannedUrl(u); }, resetUrl);
    await scout.waitForTimeout(300);
    const confirmShown = await scout.evaluate(() => document.getElementById('resetConfirmOverlay').style.display !== 'none');
    record(`${iPadLabel}: Scouter: scanning the Reset QR (0 unsent) shows the confirm screen`, confirmShown);

    let promptType = null, promptMessage = null;
    scout.once('dialog', async (dialog) => {
      promptType = dialog.type();
      promptMessage = dialog.message();
      await dialog.accept('DELETE');
    });
    await Promise.all([
      scout.waitForEvent('load', { timeout: 10000 }).catch(() => {}),
      scout.click('#resetConfirmGoBtn'),
    ]);
    await scout.waitForTimeout(500);
    record(`${iPadLabel}: Reset QR DELETE confirm: tapping "Reset this device" opens a prompt() dialog`, promptType === 'prompt', { promptType, promptMessage });

    const scoutAfterWipe = await scout.evaluate(() => {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k === 'biobuzz2026' || k.startsWith('biobuzz2026_')) keys.push(k); }
      return { role: deviceRole, keys };
    });
    // Only a fresh deviceId survives a reset, by design (a new one is
    // created the instant init() runs again post-reload — the scouter
    // accounts feature's "reset can't dodge the one-device rule").
    record(`${iPadLabel}: Reset QR DELETE confirm: typed "DELETE" actually reaches the prompt and wipes the device (proves the keyboard input flow works end to end)`,
      scoutAfterWipe.role === 'scouter' && JSON.stringify(scoutAfterWipe.keys) === '["biobuzz2026_deviceid"]', scoutAfterWipe);

    await leadCtx.close();
    await scoutCtx.close();

    // ══════════ TEST 4: title long-press — no selection, hold indicator, PIN prompt (WebKit iPad) ══════════
    const ctx4 = await browser.newContext({ ...profile });
    const page4 = await ctx4.newPage();
    await page4.goto(LIVE_URL, { waitUntil: 'load' });
    await page4.waitForTimeout(400);
    await checkTitleLongPress(page4, iPadLabel);
    await ctx4.close();

    // ══════════ TEST 4B: Event Picker renders on a real iPad viewport ══════════
    // Fixture-mocked (same shape as tests/e2e-event-day.mjs step 10D) so this
    // doesn't depend on live FTCScout data — just confirms the picker's
    // sections lay out correctly at iPad width/touch, for the required
    // screenshot alongside the 390px phone one from step 10D.
    const ctx4b = await browser.newContext({ ...profile });
    const page4b = await ctx4b.newPage();
    const pageErrors4b = [];
    page4b.on('pageerror', err => pageErrors4b.push(err.message));
    await page4b.goto(LIVE_URL, { waitUntil: 'load' });
    await page4b.waitForTimeout(400);
    const season4b = await page4b.evaluate(() => FTCSCOUT_CURRENT_SEASON);
    const mkEv4b = (code, name, city, state, startOffset, endOffset) => {
      const iso = (off) => { const d = new Date(); d.setDate(d.getDate() + off); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
      return { season: season4b, code, name, start: iso(startOffset), end: iso(endOffset), location: { city, state, country: 'USA' }, type: 'Qualifier', regionCode: 'USXX', started: startOffset <= 0, ongoing: startOffset <= 0 && endOffset >= 0, finished: endOffset < 0 };
    };
    await page4b.evaluate(({ allFixture, oursFixture }) => {
      window.fetch = async (url, opts) => {
        const body = JSON.parse(opts.body);
        if (body.query.includes('teamByNumber')) return { ok: true, json: async () => ({ data: { teamByNumber: { events: oursFixture.map(event => ({ event })) } } }) };
        return { ok: true, json: async () => ({ data: { eventsSearch: allFixture } }) };
      };
    }, {
      allFixture: [mkEv4b('WEEKEV1', 'This Week Qualifier', 'Springfield', 'IL', 2, 2), mkEv4b('FAREV1', 'Far Future Championship', 'Austin', 'TX', 60, 61)],
      oursFixture: [mkEv4b('OURUP1', 'Our Upcoming Qualifier', 'Topeka', 'KS', 5, 5)],
    });
    await longPressTitle(page4b);
    await page4b.fill('#pinInput', '8462');
    await page4b.click('#pinSubmitBtn');
    await page4b.waitForTimeout(300);
    await page4b.click('nav button[data-page="export"]');
    await page4b.waitForTimeout(150);
    await page4b.fill('#ourTeamNumber', '9999');
    await page4b.click('#pickEventBtn');
    await page4b.waitForTimeout(600);
    await shot(page4b, `10d_${shotSuffix}_event_picker`);
    const pickerRowCount4b = await page4b.locator('.event-pick-row').count();
    record(`${iPadLabel}: Event Picker renders correctly — Recent/Our Events/This Week sections show fixture data, no page errors`, pickerRowCount4b > 0 && pageErrors4b.length === 0, { pickerRowCount4b, pageErrors4b });
    await ctx4b.close();

    // ══════════ TEST 4C: real-iPad bug — Driver Skill stars stay tappable after save/reload/edit (WebKit) ══════════
    const ctx4c = await browser.newContext({ ...profile });
    const page4c = await ctx4c.newPage();
    const pageErrors4c = [];
    page4c.on('pageerror', err => { if (!isBenignFirestoreAbort(err.message)) pageErrors4c.push(err.message); });
    page4c.on('dialog', d => d.accept());
    await page4c.goto(LIVE_URL, { waitUntil: 'load' });
    await page4c.waitForTimeout(300);
    await signInLocally(page4c, 'iPad Rating Tester', 'ipadratingtester' + shotSuffix);

    async function revealManualEntryAndGoToEndgame(page) {
      await page.click('nav button[data-page="scout"]');
      await page.waitForTimeout(150);
      await page.click('#scoutManualEntryLink').catch(() => {});
      await page.waitForTimeout(100);
      await goScoutStep(page, 'endgame');
    }
    async function rowIsTappable(page, key) {
      return page.evaluate((key) => {
        const row = document.querySelector(`.stars-row[data-rating="${key}"]`);
        return getComputedStyle(row).pointerEvents !== 'none' && !row.classList.contains('locked');
      }, key);
    }

    await revealManualEntryAndGoToEndgame(page4c);
    await goScoutStep(page4c, 'setup');
    await page4c.click('#matchTypeRow button[data-matchtype="Qualification"]');
    await page4c.fill('#f-matchNumber', '1');
    await page4c.fill('#f-teamNumber', '9701');
    await page4c.click('.alliance-row button[data-alliance="red"]');
    await goScoutStep(page4c, 'auto');
    await setStart(page4c, 'red');
    await drawPath(page4c, 'red');
    await goScoutStep(page4c, 'endgame');
    await page4c.click('[data-rating="ratingDriver"] [data-star="4"]');
    await page4c.waitForTimeout(100);
    await page4c.click('#saveMatchBtn');
    await page4c.waitForTimeout(200);
    await page4c.click('#reviewConfirmBtn');
    await page4c.waitForTimeout(300);

    await goScoutStep(page4c, 'endgame');
    await shot(page4c, `10f_${shotSuffix}_match2_after_save`);
    const match2State = await page4c.evaluate(() => ({
      ratingDriver: draft.ratingDriver,
      rowHasNa: document.querySelector('.stars-row[data-rating="ratingDriver"]').classList.contains('na'),
    }));
    const match2Tappable = await rowIsTappable(page4c, 'ratingDriver');
    await page4c.click('[data-rating="ratingDriver"] [data-star="3"]');
    await page4c.waitForTimeout(100);
    const match2TapWorked = (await page4c.evaluate(() => draft.ratingDriver)) === 3;
    record(`${iPadLabel}: match 2 Driver Skill starts unrated (not N/A) and is immediately tappable after saving match 1 with a rating`,
      match2State.ratingDriver === '' && !match2State.rowHasNa && match2Tappable && match2TapWorked, { match2State, match2Tappable, match2TapWorked });

    // N/A toggles on/off; a star tap always overrides it.
    await page4c.click('[data-rating="ratingDriver"] .na-btn');
    await page4c.waitForTimeout(100);
    const naOn = await page4c.evaluate(() => draft.ratingDriver === 'na' && document.querySelector('[data-rating="ratingDriver"] .na-btn').classList.contains('active'));
    await page4c.click('[data-rating="ratingDriver"] .na-btn');
    await page4c.waitForTimeout(100);
    const naOff = await page4c.evaluate(() => draft.ratingDriver === '' && !document.querySelector('[data-rating="ratingDriver"] .na-btn').classList.contains('active'));
    await page4c.click('[data-rating="ratingDriver"] .na-btn');
    await page4c.click('[data-rating="ratingDriver"] [data-star="5"]');
    await page4c.waitForTimeout(100);
    const starOverridesNa = await page4c.evaluate(() => draft.ratingDriver === 5 && !document.querySelector('[data-rating="ratingDriver"] .na-btn').classList.contains('active'));
    record(`${iPadLabel}: N/A toggles on/off, and a star tap always overrides an active N/A`, naOn && naOff && starOverridesNa, { naOn, naOff, starOverridesNa });

    // Reload mid-draft -> restored draft must stay tappable.
    await goScoutStep(page4c, 'setup');
    await page4c.fill('#f-teamNumber', '9702');
    await page4c.waitForTimeout(300);
    await page4c.reload({ waitUntil: 'load' });
    await page4c.waitForTimeout(500);
    const bannerVisible = await page4c.locator('#draftBanner').isVisible();
    // Restore is automatic now — no Continue step — the data's already back.
    await revealManualEntryAndGoToEndgame(page4c);
    await shot(page4c, `10f_${shotSuffix}_after_reload_restore`);
    const afterRestoreTappable = await rowIsTappable(page4c, 'ratingDriver');
    await page4c.click('[data-rating="ratingDriver"] [data-star="2"]');
    await page4c.waitForTimeout(100);
    const afterRestoreTapWorked = (await page4c.evaluate(() => draft.ratingDriver)) === 2;
    record(`${iPadLabel}: after a reload + draft restore, Driver Skill is still tappable`, bannerVisible && afterRestoreTappable && afterRestoreTapWorked,
      { bannerVisible, afterRestoreTappable, afterRestoreTapWorked });

    // Editing the saved match 1 entry shows its real rating and stays tappable.
    // The rating-2 tap just above is a throwaway draft change this step
    // doesn't care about keeping — discard it directly so the "Confirm &
    // Save first" guard (unrelated to what THIS step is checking) doesn't
    // block the nav away.
    await page4c.evaluate(() => discardCurrentScoutDraft());
    await longPressTitle(page4c);
    await page4c.fill('#pinInput', '8462');
    await page4c.click('#pinSubmitBtn');
    await page4c.waitForTimeout(300);
    await page4c.click('nav button[data-page="data"]');
    await page4c.waitForTimeout(150);
    await page4c.click('#page-data .step-nav button[data-dstep="matches"]');
    await page4c.waitForTimeout(150);
    await page4c.click('[data-editmatch]');
    await page4c.waitForTimeout(300);
    await goScoutStep(page4c, 'endgame');
    await shot(page4c, `10f_${shotSuffix}_edit_entry`);
    const editState = await page4c.evaluate(() => ({
      ratingDriver: draft.ratingDriver,
      star4On: document.querySelector('[data-rating="ratingDriver"] [data-star="4"]').classList.contains('on'),
    }));
    const editTappable = await rowIsTappable(page4c, 'ratingDriver');
    await page4c.click('[data-rating="ratingDriver"] [data-star="1"]');
    await page4c.waitForTimeout(100);
    const editTapWorked = (await page4c.evaluate(() => draft.ratingDriver)) === 1;
    record(`${iPadLabel}: editing a saved entry shows its real rating and the row stays tappable`, editState.ratingDriver === 4 && editState.star4On && editTappable && editTapWorked,
      { editState, editTappable, editTapWorked });

    record(`${iPadLabel}: rating stars step — no page errors`, pageErrors4c.length === 0, pageErrors4c);
    await ctx4c.close();

    // ══════════ TEST 4D: closing the app mid-match (no pause for the 150ms debounce) must not lose data (WebKit) ══════════
    const ctx4d = await browser.newContext({ ...profile });
    const page4d = await ctx4d.newPage();
    const pageErrors4d = [];
    page4d.on('pageerror', err => pageErrors4d.push(err.message));
    page4d.on('dialog', d => d.accept());
    await page4d.goto(LIVE_URL, { waitUntil: 'load' });
    await page4d.waitForTimeout(300);

    await page4d.click('nav button[data-page="scout"]');
    await page4d.waitForTimeout(150);
    await page4d.click('#scoutManualEntryLink').catch(() => {});
    await page4d.waitForTimeout(100);
    await goScoutStep(page4d, 'setup');
    await page4d.click('#matchTypeRow button[data-matchtype="Qualification"]');
    await page4d.fill('#f-matchNumber', '6');
    await page4d.fill('#f-teamNumber', '9802');
    await page4d.click('.alliance-row button[data-alliance="red"]');
    await goScoutStep(page4d, 'auto');
    await setStart(page4d, 'red');
    await drawPath(page4d, 'red');
    await goScoutStep(page4d, 'teleop');
    // Tap steppers back-to-back with NO pause — the scenario that previously
    // raced the 150ms debounce.
    await page4d.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
    await page4d.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
    await page4d.click('[data-stepper="teleopFlowerMade"] button[data-d="1"]');
    const preCloseState4d = await page4d.evaluate(() => ({
      startX: draft.startX, startTile: draft.startTile, strokes: (draft.autoPathStrokes || []).length,
      teleopHiveMade: draft.teleopHiveMade, teleopFlowerMade: draft.teleopFlowerMade,
    }));
    await page4d.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page4d.waitForTimeout(30); // well under the 150ms debounce
    await page4d.reload({ waitUntil: 'load' });
    await page4d.waitForTimeout(500);
    const bannerVisible4d = await page4d.locator('#draftBanner').isVisible();
    // Restore is automatic now — no Continue step — the data's already back.
    await page4d.click('nav button[data-page="scout"]');
    await page4d.waitForTimeout(150);
    await page4d.click('#scoutManualEntryLink').catch(() => {});
    await page4d.waitForTimeout(100);
    await goScoutStep(page4d, 'auto');
    await shot(page4d, `10g_${shotSuffix}_after_close_mid_match_auto`);
    const postCloseAuto4d = await page4d.evaluate(() => ({ startX: draft.startX, startTile: draft.startTile, strokes: (draft.autoPathStrokes || []).length }));
    await goScoutStep(page4d, 'teleop');
    await shot(page4d, `10g_${shotSuffix}_after_close_mid_match_teleop`);
    const postCloseTeleop4d = await page4d.evaluate(() => ({ teleopHiveMade: draft.teleopHiveMade, teleopFlowerMade: draft.teleopFlowerMade }));
    record(`${iPadLabel}: closing the app mid-match (backgrounded with no pause) restores the start square, auto path, and Auto/Teleop counts — not reset to zero`,
      bannerVisible4d &&
      postCloseAuto4d.startX === preCloseState4d.startX && postCloseAuto4d.startTile === preCloseState4d.startTile &&
      postCloseAuto4d.strokes === preCloseState4d.strokes && postCloseAuto4d.strokes > 0 &&
      postCloseTeleop4d.teleopHiveMade === 2 && postCloseTeleop4d.teleopFlowerMade === 1,
      { preCloseState4d, postCloseAuto4d, postCloseTeleop4d });
    record(`${iPadLabel}: closing-app-mid-match step — no page errors`, pageErrors4d.length === 0, pageErrors4d);
    await ctx4d.close();

    // ══════════ TEST 4E: reopening the app after closing mid-match restores automatically, every time, with nothing lost (WebKit) ══════════
    const ctx4e = await browser.newContext({ ...profile });
    const page4e = await ctx4e.newPage();
    const pageErrors4e = [];
    page4e.on('pageerror', err => { if (!isBenignFirestoreAbort(err.message)) pageErrors4e.push(err.message); });
    page4e.on('dialog', d => d.accept());
    await page4e.goto(LIVE_URL, { waitUntil: 'load' });
    await page4e.waitForTimeout(300);
    await signInLocally(page4e, 'iPad Reopen Tester', 'ipadreopentester' + shotSuffix);

    async function captureDraftState4e(page) {
      return page.evaluate(() => ({
        startX: draft.startX, startTile: draft.startTile, strokes: (draft.autoPathStrokes || []).length,
        teleopHiveMade: draft.teleopHiveMade, teleopFlowerMade: draft.teleopFlowerMade,
        ratingDriver: draft.ratingDriver, notes: draft.notes,
      }));
    }
    function matchesOriginal4e(s, o) {
      return s.startTile === o.startTile && s.strokes === o.strokes && s.strokes > 0 &&
        s.teleopHiveMade === o.teleopHiveMade && s.teleopFlowerMade === o.teleopFlowerMade &&
        s.ratingDriver === o.ratingDriver && s.notes === o.notes;
    }
    async function backgroundThenReload4e(page) {
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForTimeout(50);
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(500);
    }

    // Scout a match — start square, drawn path, Auto + Teleop counts, a
    // rating, and a note — WITHOUT saving.
    await revealManualEntryAndGoToEndgame(page4e);
    await goScoutStep(page4e, 'setup');
    await page4e.click('#matchTypeRow button[data-matchtype="Qualification"]');
    await page4e.fill('#f-matchNumber', '7');
    await page4e.fill('#f-teamNumber', '9903');
    await page4e.click('.alliance-row button[data-alliance="red"]');
    await goScoutStep(page4e, 'auto');
    await setStart(page4e, 'red');
    await drawPath(page4e, 'red');
    await goScoutStep(page4e, 'teleop');
    await page4e.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
    await page4e.click('[data-stepper="teleopFlowerMade"] button[data-d="1"]');
    await goScoutStep(page4e, 'endgame');
    await page4e.click('[data-rating="ratingDriver"] [data-star="4"]');
    await page4e.fill('#f-notes', 'TEST 4E note');
    await page4e.waitForTimeout(150);
    const original4e = await captureDraftState4e(page4e);

    // a) hide -> reload -> everything restored automatically, no Continue step.
    await backgroundThenReload4e(page4e);
    const bannerA4e = await page4e.locator('#draftBanner').isVisible();
    const noContinueBtn4e = (await page4e.locator('#draftContinueBtn').count()) === 0;
    const stateA4e = await captureDraftState4e(page4e);
    await shot(page4e, `10h_${shotSuffix}_a_after_hide_reload`);
    record(`${iPadLabel}: a) hide then reload restores the start square, auto path, counts, rating, and note automatically (no Continue step)`,
      bannerA4e && noContinueBtn4e && matchesOriginal4e(stateA4e, original4e), { bannerA4e, noContinueBtn4e, stateA4e, original4e });

    // b) reload -> reload again, no interaction in between -> still everything.
    await page4e.reload({ waitUntil: 'load' });
    await page4e.waitForTimeout(500);
    const bannerB4e = await page4e.locator('#draftBanner').isVisible();
    const stateB4e = await captureDraftState4e(page4e);
    record(`${iPadLabel}: b) a second reload with no interaction in between still has everything restored`,
      bannerB4e && matchesOriginal4e(stateB4e, original4e), { bannerB4e, stateB4e });

    // c) reload -> background immediately (before touching anything) -> reload -> still everything.
    await page4e.reload({ waitUntil: 'load' });
    await page4e.waitForTimeout(500);
    await backgroundThenReload4e(page4e);
    const bannerC4e = await page4e.locator('#draftBanner').isVisible();
    const stateC4e = await captureDraftState4e(page4e);
    record(`${iPadLabel}: c) reload, background before touching anything, reload again — still everything`,
      bannerC4e && matchesOriginal4e(stateC4e, original4e), { bannerC4e, stateC4e });

    // e) Discard -> draft gone, auto-fill runs, reload -> no banner. Continues
    // from the still-restored draft left by (c).
    await page4e.click('#draftDiscardBtn');
    await page4e.waitForTimeout(300);
    const bannerGoneAfterDiscard4e = !(await page4e.locator('#draftBanner').isVisible());
    const stateAfterDiscard4e = await captureDraftState4e(page4e);
    await page4e.reload({ waitUntil: 'load' });
    await page4e.waitForTimeout(500);
    const bannerAfterDiscardReload4e = await page4e.locator('#draftBanner').isVisible();
    record(`${iPadLabel}: e) Discard clears the draft (auto-fill may run for the next match) and a reload shows no banner`,
      bannerGoneAfterDiscard4e && !bannerAfterDiscardReload4e &&
      stateAfterDiscard4e.startX === null && stateAfterDiscard4e.strokes === 0 &&
      stateAfterDiscard4e.teleopHiveMade === 0 && stateAfterDiscard4e.teleopFlowerMade === 0 &&
      !stateAfterDiscard4e.ratingDriver && !stateAfterDiscard4e.notes,
      { bannerGoneAfterDiscard4e, bannerAfterDiscardReload4e, stateAfterDiscard4e });

    // d) save the match -> reload -> NO restore banner, next match auto-filled and empty.
    await revealManualEntryAndGoToEndgame(page4e);
    await goScoutStep(page4e, 'setup');
    await page4e.click('#matchTypeRow button[data-matchtype="Qualification"]');
    await page4e.fill('#f-matchNumber', '8');
    await page4e.fill('#f-teamNumber', '9904');
    await page4e.click('.alliance-row button[data-alliance="red"]');
    await goScoutStep(page4e, 'auto');
    await setStart(page4e, 'red');
    await drawPath(page4e, 'red');
    await goScoutStep(page4e, 'teleop');
    await page4e.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
    await goScoutStep(page4e, 'endgame');
    await page4e.click('[data-rating="ratingDriver"] [data-star="3"]');
    await page4e.fill('#f-notes', 'd note');
    await page4e.waitForTimeout(150);
    await page4e.click('#saveMatchBtn');
    await page4e.waitForTimeout(200);
    await page4e.click('#reviewConfirmBtn');
    await page4e.waitForTimeout(300);
    await page4e.reload({ waitUntil: 'load' });
    await page4e.waitForTimeout(500);
    const bannerAfterSave4e = await page4e.locator('#draftBanner').isVisible();
    const stateAfterSave4e = await captureDraftState4e(page4e);
    await shot(page4e, `10h_${shotSuffix}_d_after_save_reload_no_banner`);
    record(`${iPadLabel}: d) saving the match and reloading shows NO restore banner; the next match starts empty`,
      !bannerAfterSave4e &&
      stateAfterSave4e.startX === null && stateAfterSave4e.strokes === 0 &&
      stateAfterSave4e.teleopHiveMade === 0 && stateAfterSave4e.teleopFlowerMade === 0 &&
      !stateAfterSave4e.ratingDriver && !stateAfterSave4e.notes,
      { bannerAfterSave4e, stateAfterSave4e });

    record(`${iPadLabel}: reopening-the-app step — no page errors`, pageErrors4e.length === 0, pageErrors4e);
    await ctx4e.close();

    // ══════════ TEST 4F: pit routine drawing — real touch draw + Set Start, same shared engine as match Auto Path ══════════
    const ctx4f = await browser.newContext({ ...profile });
    const page4f = await ctx4f.newPage();
    const pageErrors4f = [];
    page4f.on('pageerror', err => pageErrors4f.push(err.message));
    page4f.on('dialog', d => d.accept());
    await page4f.goto(LIVE_URL, { waitUntil: 'load' });
    await page4f.waitForTimeout(300);

    await page4f.click('nav button[data-page="pit"]');
    await page4f.waitForTimeout(150);
    await page4f.click('#addRoutineBtn');
    await page4f.waitForTimeout(150);

    const routineCv = page4f.locator('canvas.routine-ink-canvas[data-idx="0"]');
    await routineCv.scrollIntoViewIfNeeded();
    const rBox = await routineCv.boundingBox();
    await page4f.mouse.move(rBox.x + rBox.width * 0.2, rBox.y + rBox.height * 0.2);
    await page4f.mouse.down();
    await page4f.mouse.move(rBox.x + rBox.width * 0.5, rBox.y + rBox.height * 0.4, { steps: 5 });
    await page4f.mouse.move(rBox.x + rBox.width * 0.4, rBox.y + rBox.height * 0.7, { steps: 5 });
    await page4f.mouse.up();
    await page4f.waitForTimeout(100);
    const strokeCount4f = await page4f.evaluate(() => pitDraft.routines[0].strokes.length);

    await page4f.click('[data-routinetools="0"] .routine-setstart-btn');
    await page4f.mouse.click(rBox.x + rBox.width * 0.1, rBox.y + rBox.height * 0.5);
    await page4f.waitForTimeout(100);
    const startTile4f = await page4f.evaluate(() => pitDraft.routines[0].startTile);
    await shot(page4f, `10i_${shotSuffix}_routine_drawn`);

    // Undo/Clear via the same shared tool buttons as match Auto Path.
    await page4f.click('[data-routinetools="0"] .routine-undo-btn');
    await page4f.waitForTimeout(100);
    const strokesAfterUndo4f = await page4f.evaluate(() => pitDraft.routines[0].strokes.length);

    record(`${iPadLabel}: pit routine — real touch draw and Set Start both work through the shared drawing engine`,
      strokeCount4f === 1 && startTile4f !== '' && strokesAfterUndo4f === 0,
      { strokeCount4f, startTile4f, strokesAfterUndo4f });
    record(`${iPadLabel}: pit routine drawing step — no page errors`, pageErrors4f.length === 0, pageErrors4f);
    await ctx4f.close();

    // ══════════ TEST 4G: ?test=1 self-tests on this WebKit profile — the
    // QR-buffer-under-full-storage bug was reported from real WebKit
    // devices specifically, so this confirms the fix (and everything
    // else) on the actual engine it broke on, not just Chromium. ══════════
    const ctx4g = await browser.newContext({ ...profile });
    const page4g = await ctx4g.newPage();
    await page4g.goto(LIVE_URL + '?test=1', { waitUntil: 'load' });
    // ?test=1 auto-runs runSelfTests() once on load; wait that out before
    // the manual run below, same reasoning as e2e-event-day.mjs's own
    // STEP 11 — both runs touching shared state (qrBufferMemory, the auto-
    // advance timer, IndexedDB) at once races rather than just being slow.
    await page4g.waitForTimeout(16000);
    const selfTestResults4g = await page4g.evaluate(async () => await runSelfTests());
    const selfTestFails4g = selfTestResults4g.filter(r => !r.pass);
    record(`${iPadLabel}: ?test=1 self-tests pass`, selfTestFails4g.length === 0,
      { total: selfTestResults4g.length, pass: selfTestResults4g.length - selfTestFails4g.length, fails: selfTestFails4g.map(f => f.name) });
    await ctx4g.close();
}

try {
  await runWebkitSuite(iPad, 'WebKit iPad', 'ipad');
  await runWebkitSuite(iPhone, 'WebKit iPhone', 'iphone');
} finally {
  await browser.close();
}

// ══════════ TEST 5: same title long-press checks, Chromium + Android emulation ══════════
// A second, separate real-device-emulation pass — WebKit-on-macOS and
// Chromium-on-Android are different enough (different touch/selection
// stacks) that a fix verified only in one isn't verified for the other.
const androidBrowser = installGotoRetry(installImportReviewAutoAccept(installAutoSignIn(installMailerGuard(await chromium.launch()))));
try {
  const pixel5 = devices['Pixel 5'];
  const ctx5 = await androidBrowser.newContext({ ...pixel5 });
  const page5 = await ctx5.newPage();
  await page5.goto(LIVE_URL, { waitUntil: 'load' });
  await page5.waitForTimeout(400);
  await checkTitleLongPress(page5, 'Chromium Android');
  await ctx5.close();

  // ?test=1 self-tests on Chromium Android too — the four-profile rule
  // (project memory) wants every fix verified on WebKit iPhone, WebKit
  // iPad, Chromium Android, AND Chromium desktop; desktop is already
  // covered by e2e-event-day.mjs's own STEP 11.
  const ctx5b = await androidBrowser.newContext({ ...pixel5 });
  const page5b = await ctx5b.newPage();
  await page5b.goto(LIVE_URL + '?test=1', { waitUntil: 'load' });
  await page5b.waitForTimeout(16000); // let the auto-run on load finish before the manual run below — see TEST 4G's own comment
  const selfTestResults5b = await page5b.evaluate(async () => await runSelfTests());
  const selfTestFails5b = selfTestResults5b.filter(r => !r.pass);
  record('Chromium Android: ?test=1 self-tests pass', selfTestFails5b.length === 0,
    { total: selfTestResults5b.length, pass: selfTestResults5b.length - selfTestFails5b.length, fails: selfTestFails5b.map(f => f.name) });
  await ctx5b.close();
} finally {
  await new Promise(r => setTimeout(r, 200)); // let any fire-and-forget notification settle before checking
  assertMailerNeverReal(record);
  await androidBrowser.close();
}

console.log('\n' + '='.repeat(70));
const passCount = results.filter(r => r.pass).length;
console.log(`TOTAL: ${results.length}, PASS: ${passCount}, FAIL: ${results.length - passCount}`);
process.exit(passCount === results.length ? 0 : 1);
