// WebKit-specific regression test for a real-iPad bug: after scanning the
// Setup QR, tapping "Your Name" on Who-Are-You didn't bring up the
// keyboard. Chromium (used by e2e-event-day.mjs) doesn't reproduce iOS
// Safari's keyboard-on-focus quirks at all, so this needs actual WebKit
// with touch/mobile emulation (hasTouch, isMobile — Playwright's
// 'iPad (gen 7)' device preset). Root cause: the scanner overlay (with a
// still-live camera stream underneath) stayed open for 1.5s after a
// successful scan before auto-closing, overlapping with Who-Are-You being
// shown immediately — see showWhoAreYouScreen()'s stopQrScanner() call.
//
// Headless WebKit-on-macOS has no actual iOS virtual keyboard to
// (not-)show, so "the keyboard appears" isn't directly observable here.
// The best available proxy, and what this checks: the element becomes
// document.activeElement after a real tap, AND it accepts typed text —
// both would be in a broken state if a hidden/transparent element were
// still covering it or intercepting the tap.
import { webkit, devices } from 'playwright';

const LIVE_URL = process.env.BIOBUZZ_TEST_URL || 'https://aaliya-code.github.io/ITKAN/biobuzz.html';
const results = [];
function record(name, pass, detail) {
  results.push({ name, pass: !!pass });
  console.log((pass ? '✅ PASS' : '❌ FAIL') + ' — ' + name + (detail ? ' :: ' + JSON.stringify(detail) : ''));
}

async function longPressTitle(page) {
  const box = await page.locator('#headerTitle').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(2200);
  await page.mouse.up();
  await page.waitForTimeout(150);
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
} finally {
  await browser.close();
}

console.log('\n' + '='.repeat(70));
const passCount = results.filter(r => r.pass).length;
console.log(`TOTAL: ${results.length}, PASS: ${passCount}, FAIL: ${results.length - passCount}`);
process.exit(passCount === results.length ? 0 : 1);
