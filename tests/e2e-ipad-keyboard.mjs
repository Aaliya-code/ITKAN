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
const browser = await webkit.launch();

try {
  // ══════════ TEST 1: Setup QR -> Who-Are-You name input ══════════
  const ctx1 = await browser.newContext({ ...iPad });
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
  record('Scanner overlay is closed (not just covered) before Who-Are-You is shown',
    scannerClosedBeforeShown.scannerOverlayDisplay === 'none' && scannerClosedBeforeShown.whoAreYouDisplay === 'block',
    scannerClosedBeforeShown);

  const fontSize = await page1.evaluate(() => parseFloat(getComputedStyle(document.getElementById('way-scouterName')).fontSize));
  record('#way-scouterName font-size is >= 16px (iOS auto-zooms inputs below that on focus)', fontSize >= 16, { fontSize });

  await tapTypeCheck(page1, 'Who-Are-You name input: tap focuses it and accepts typed text', '#way-scouterName', 'iPad Tester');
  await ctx1.close();

  // ══════════ TEST 2: Lead PIN input ══════════
  const ctx2 = await browser.newContext({ ...iPad });
  const page2 = await ctx2.newPage();
  await page2.goto(LIVE_URL, { waitUntil: 'load' });
  await page2.waitForTimeout(400);
  await longPressTitle(page2);
  await page2.waitForTimeout(200);
  const pinOk = await tapTypeCheck(page2, 'Lead PIN input: tap focuses it and accepts typed text', '#pinInput', '8462');
  if (pinOk) {
    await page2.click('#pinSubmitBtn');
    await page2.waitForTimeout(300);
    const role = await page2.evaluate(() => deviceRole);
    record('Lead PIN: typed PIN actually unlocks Lead mode (proves it really reached the input, not just activeElement)', role === 'lead', { role });
  }
  await ctx2.close();

  // ══════════ TEST 3: Reset QR "DELETE" confirm (native prompt()) ══════════
  // Not a DOM element — document.activeElement doesn't apply to a native
  // dialog. The real proof the typed text reached it: providing "DELETE"
  // via the dialog and accepting it actually wipes the device, same as a
  // human typing it on the real on-screen/hardware keyboard would.
  const leadCtx = await browser.newContext({ ...iPad });
  const scoutCtx = await browser.newContext({ ...iPad });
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
  lead.once('dialog', d => d.accept()); // Show Reset QR's single confirm()
  await lead.click('#showResetQrBtn');
  await lead.waitForTimeout(300);

  const resetUrl = await lead.evaluate(() => qrState.urls[0]);
  await scout.evaluate(() => { document.getElementById('scannerOverlay').style.display = 'block'; lastScannedText = null; });
  await scout.evaluate(async (u) => { await handleScannedUrl(u); }, resetUrl);
  await scout.waitForTimeout(300);
  const confirmShown = await scout.evaluate(() => document.getElementById('resetConfirmOverlay').style.display !== 'none');
  record('Scouter: scanning the Reset QR (0 unsent) shows the confirm screen', confirmShown);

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
  record('Reset QR DELETE confirm: tapping "Reset this device" opens a prompt() dialog', promptType === 'prompt', { promptType, promptMessage });

  const scoutAfterWipe = await scout.evaluate(() => {
    let n = 0;
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k === 'biobuzz2026' || k.startsWith('biobuzz2026_')) n++; }
    return { role: deviceRole, remainingKeys: n };
  });
  record('Reset QR DELETE confirm: typed "DELETE" actually reaches the prompt and wipes the device (proves the keyboard input flow works end to end)',
    scoutAfterWipe.role === 'scouter' && scoutAfterWipe.remainingKeys === 0, scoutAfterWipe);

  await leadCtx.close();
  await scoutCtx.close();

  // ══════════ TEST 4: title long-press — no selection, hold indicator, PIN prompt (WebKit iPad) ══════════
  const ctx4 = await browser.newContext({ ...iPad });
  const page4 = await ctx4.newPage();
  await page4.goto(LIVE_URL, { waitUntil: 'load' });
  await page4.waitForTimeout(400);
  await checkTitleLongPress(page4, 'WebKit iPad');
  await ctx4.close();

  // ══════════ TEST 4B: Event Picker renders on a real iPad viewport ══════════
  // Fixture-mocked (same shape as tests/e2e-event-day.mjs step 10D) so this
  // doesn't depend on live FTCScout data — just confirms the picker's
  // sections lay out correctly at iPad width/touch, for the required
  // screenshot alongside the 390px phone one from step 10D.
  const ctx4b = await browser.newContext({ ...iPad });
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
  await shot(page4b, '10d_ipad_event_picker');
  const pickerRowCount4b = await page4b.locator('.event-pick-row').count();
  record('Event Picker on a real iPad viewport: Recent/Our Events/This Week sections render with fixture data, no page errors', pickerRowCount4b > 0 && pageErrors4b.length === 0, { pickerRowCount4b, pageErrors4b });
  await ctx4b.close();
} finally {
  await browser.close();
}

// ══════════ TEST 5: same title long-press checks, Chromium + Android emulation ══════════
// A second, separate real-device-emulation pass — WebKit-on-macOS and
// Chromium-on-Android are different enough (different touch/selection
// stacks) that a fix verified only in one isn't verified for the other.
const androidBrowser = await chromium.launch();
try {
  const pixel5 = devices['Pixel 5'];
  const ctx5 = await androidBrowser.newContext({ ...pixel5 });
  const page5 = await ctx5.newPage();
  await page5.goto(LIVE_URL, { waitUntil: 'load' });
  await page5.waitForTimeout(400);
  await checkTitleLongPress(page5, 'Chromium Android');
  await ctx5.close();
} finally {
  await androidBrowser.close();
}

console.log('\n' + '='.repeat(70));
const passCount = results.filter(r => r.pass).length;
console.log(`TOTAL: ${results.length}, PASS: ${passCount}, FAIL: ${results.length - passCount}`);
process.exit(passCount === results.length ? 0 : 1);
