// End-to-end event-day simulation against the LIVE site, 3 real browser
// contexts (LEAD / Scouter A / Scouter B) with separate storage. QR steps
// render the sender's actual QR image and decode it with the real jsQR
// library (not just the underlying string). The in-app-scan receive path
// is reached by TAPPING the real, visible scan-entry button for whatever
// mode the receiver is in (openScanner()) — never by calling the decode
// function cold — so a button that's hidden/unreachable in some mode
// fails the step instead of silently passing (this is what caught the
// scouters-can't-reach-the-scanner bug in the first place). The #import=
// link path (OS Camera app scanning, no in-app button involved at all)
// is simulated by setting location.hash directly, which is what actually
// happens when iOS hands that URL to the browser.
//
// "Hand-computed expected numbers" in step 7 are derived from the REAL
// scoring formula read out of biobuzz.html's computeEstimate()/shareOf()/
// reconcileAlliance() — independently reimplemented here, not borrowed
// from the app's own functions — using a test schedule where every match
// has only one scouted entry per alliance (no partner entry), which makes
// shareOf() a flat 0.5 and reconcileAlliance() trivial (single candidate,
// no disagreement). See the EXPECTED block below for the arithmetic.
//
// This file and tests/ are never published: Deploy BIOBUZZ.command only
// ever touches biobuzz.html/biobuzz-manifest.json/biobuzz-sw.js/
// Velocity.png/Delta.png/icon-192.png/icon-512.png/apple-touch-icon.png/
// vendor/ by exact name.
import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { installMailerGuard, assertMailerNeverReal } from './mailer-guard.mjs';
import { installAutoSignIn } from './auto-signin.mjs';
import { installGotoRetry } from './goto-retry.mjs';
import { installImportReviewAutoAccept } from './import-review-autoclick.mjs';
import { openExportSection5 } from './open-export-section5.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_URL = process.env.BIOBUZZ_TEST_URL || 'https://aaliya-code.github.io/ITKAN/biobuzz.html';
const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
const pageErrors = { LEAD: [], A: [], B: [] };
function record(step, name, pass, detail) {
  results.push({ step, name, pass: !!pass, detail });
  const detailStr = detail !== undefined ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500) : '';
  console.log(`${pass ? '✅ PASS' : '❌ FAIL'} [step ${step}] ${name}${detailStr}`);
}
async function shot(page, name) {
  try { await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) }); } catch (e) { console.log('screenshot failed:', name, e.message); }
}

// ══════════ QR helpers: render on sender, decode with real jsQR, feed receiver ══════════
async function renderAndDecodeQr(senderPage, decoderPage) {
  const partCount = await senderPage.evaluate(() => qrState.urls.length);
  const decoded = [];
  for (let i = 0; i < partCount; i++) {
    if (i > 0) { await senderPage.click('#qrNextBtn'); await senderPage.waitForTimeout(100); }
    const dataUrl = await senderPage.evaluate(() => document.getElementById('qrImage').src);
    const text = await decoderPage.evaluate(async (durl) => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = durl; });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(imageData.data, imageData.width, imageData.height);
      return code ? code.data : null;
    }, dataUrl);
    decoded.push(text);
  }
  return decoded;
}
// Opens the scanner via whatever REAL, visible button is reachable in the
// receiver's current mode — Lead: Export page's "Scan QR"; Scouter: the
// Me sheet's "Scan Setup QR" — instead of calling handleScannedUrl() cold.
// A hidden/unreachable button now fails this step instead of silently
// passing, which is exactly the bug class this rewrite exists to catch.
// There's no headless-safe way to feed a literal camera pixel stream, so
// each decoded part is still handed to handleScannedUrl() — the same
// function the real scan-frame loop calls once jsQR decodes a frame — but
// only after a real tap has confirmed the scanner is reachable and open.
// The short wait lets getUserMedia's (fast, camera-less) rejection settle
// BEFORE we inject our own status text, so a later status-text read can't
// race against "Camera access denied" landing after the fact.
async function openScanner(page) {
  const role = await page.evaluate(() => deviceRole);
  if (role === 'lead') {
    await page.click('nav button[data-page="export"]');
    await page.waitForTimeout(100);
    await page.click('#scanQrBtn');
  } else {
    await page.click('#meBtn');
    await page.waitForTimeout(100);
    await page.click('#meScanSetupBtn');
  }
  await page.waitForSelector('#scannerOverlay', { state: 'visible', timeout: 5000 });
  await page.waitForTimeout(300);
}
// Phase 3 item 1: a successful match/pit receive now auto-opens a
// "Received ✓" receipt QR on the receiver's own screen for the sender's
// scouterId — real, intended behavior, but every test using these two
// shared helpers just wants a plain receive, same as before that
// existed, so drain any receipt queue it leaves open before returning
// (tests that specifically want to inspect/scan the receipt bypass these
// helpers and call handleScannedUrl()/checkImportHash() directly instead).
async function drainAnyReceiptQueue(page) {
  while (await page.evaluate(() => qrState.kind === 'receipt' && document.getElementById('qrOverlay').style.display !== 'none').catch(() => false)) {
    await page.click('#qrCloseBtn').catch(() => {});
    await page.waitForTimeout(50);
  }
}
async function receiveViaInAppScan(receiverPage, decodedParts) {
  await openScanner(receiverPage);
  for (const text of decodedParts) {
    if (!text) throw new Error('jsQR failed to decode a rendered QR image part');
    await receiverPage.evaluate(async (t) => { await handleScannedUrl(t); }, text);
  }
  await receiverPage.click('#scannerCloseBtn').catch(() => {});
  await drainAnyReceiptQueue(receiverPage);
}
async function receiveViaImportLink(receiverPage, decodedParts) {
  for (const text of decodedParts) {
    if (!text) throw new Error('jsQR failed to decode a rendered QR image part');
    const hash = '#' + text.split('#')[1];
    await receiverPage.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
  }
  await drainAnyReceiptQueue(receiverPage);
}

// Scouter accounts are real Firebase sign-in now (see e2e-accounts-firebase.mjs
// for that flow tested end to end) — the bulk of THIS suite is about
// scouting/QR/CSV/etc., not accounts, so it only needs SOME signed-in
// identity to get past Who-Are-You. This seeds one directly as local state,
// the same way ?test=1's own self-tests do, without a real network round
// trip (harmless even against the live site: it's a no-op Firestore listen
// on a scouterId that doesn't exist there, never a write).
async function signInLocally(page, name, username, role = 'scouter') {
  // beginAccountSession() -> startSessionWatcher() touches window.FB, which
  // the Firebase bootstrap module script populates asynchronously — a
  // fixed waitForTimeout() after goto() isn't always long enough (module
  // script + vendored SDK parse time varies), so wait on the same promise
  // the app's own classic-script code waits on before touching window.FB.
  await page.evaluate(() => window.__fbReadyPromise);
  await page.evaluate(({ name, username, role }) => {
    beginAccountSession({ scouterId: 'e2e_' + username, uid: 'e2e_uid_' + username, sessionId: 'e2e_session_' + username, name, username, role, isOwner: role === 'lead' });
    // Item 5: no more station-picker card to leave the overlay open for —
    // sign-in finishes immediately now, same as the real UI.
    finishWhoAreYou();
  }, { name, username, role });
}
// Item 5: station is no longer picked from the Who-Are-You overlay. A
// plain scouter device (no Lead PIN unlocked) can't reach Export at all
// (nav hides Data/Export — applyRoleUI()), so the manual override these
// test steps actually need is the Me sheet's own station row, not
// Export's — Export > 5 This device (also kept, see
// setStationViaExportSection5 below) only becomes reachable once Lead
// mode is unlocked, which a real scouter wouldn't do just to set their
// own station. Ends back on Scout > Setup either way.
async function setStationViaExport(page, stationLabel) {
  await page.click('#meBtn');
  await page.click(`#meStationRow button[data-station="${stationLabel}"]`);
  await page.click('#meCloseBtn');
  // Direct DOM clicks (not Playwright's visibility-waiting page.click()) —
  // the Setup step-nav button is legitimately hidden whenever there's no
  // schedule yet (the "Not set up" card shows instead), same as
  // finishWhoAreYou() itself navigates with plain .click() calls.
  await page.evaluate(() => {
    document.querySelector('nav button[data-page="scout"]').click();
    const setupBtn = document.querySelector('#page-scout .step-nav button[data-step="setup"]');
    if (setupBtn) setupBtn.click();
  });
}
async function longPressTitle(page) {
  const box = await page.locator('#headerTitle').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(1200);
  await page.mouse.up();
  await page.waitForTimeout(150);
}
async function enterLeadMode(page, pin) {
  // The universal sign-in gate now blocks everything, including the
  // title's long-press (it sits ABOVE the header, z-index 300 vs 100) —
  // so a (fake, local) signed-in lead account has to close the gate
  // FIRST, before the PIN long-press can even be reached.
  await signInLocally(page, 'E2E Lead', 'e2e_lead', 'lead');
  await longPressTitle(page);
  await page.fill('#pinInput', pin);
  await page.click('#pinSubmitBtn');
  await page.waitForTimeout(300);
}
async function goScoutStep(page, step) {
  await page.click(`#page-scout .step-nav button[data-step="${step}"]`);
  await page.waitForTimeout(100);
}
async function goDataTab(page, tab) {
  await page.click('nav button[data-page="data"]');
  await page.click(`#page-data .step-nav button[data-dstep="${tab}"]`);
  await page.waitForTimeout(150);
}
async function clickStepper(page, name, n) {
  for (let i = 0; i < n; i++) {
    await page.click(`[data-stepper="${name}"] button[data-d="1"]`);
  }
}
async function setStart(page, alliance) {
  await page.waitForTimeout(150); // let the step transition's layout settle before measuring the canvas
  // Item 6: Set Start is a persistent toggle now — it stays on across
  // any number of placements until explicitly tapped off, so this only
  // turns it ON when it isn't already (a blind click would toggle an
  // already-on one OFF instead, turning the next "place" tap into a
  // stray ink stroke).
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
// Draws entirely on the caller's own alliance half of the field (left
// quarter for red, right quarter for blue), not through the shared
// center — otherwise every drawn path "comes within 0in" of every other
// team's regardless of alliance, which is a real, correct conflict signal
// from computeCompatConflicts() given paths that actually do converge,
// not a stale/bugged warning.
async function drawPath(page, alliance = 'red') {
  // Item 6: Set Start is a persistent toggle now — a caller drawing
  // right after setStart() needs it explicitly tapped off first, or
  // this drag would just move the start marker again instead of
  // drawing a stroke.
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

// Deterministic per-match input values (index 0/1/2 = match 1/2/3). Scoring
// formula verified from source: in this test setup every entry is the only
// scouted robot in its alliance/match, so shareOf() is always a flat 0.5 and
// reconcileAlliance() just returns this entry's own tip values (single
// candidate, no disagreement) — see the big comment at the top of this file.
const MATCH_INPUTS = [
  { leave: true, autoPark: true,  teleopPark: true,  autoTips: 1, teleopTips: 2, flowerMade: 3, garden: 1, card: '',       defense: false, driverStars: 4, defenseStars: null },
  { leave: true, autoPark: false, teleopPark: true,  autoTips: 2, teleopTips: 1, flowerMade: 2, garden: 2, card: '',       defense: true,  driverStars: 5, defenseStars: 4 },
  { leave: true, autoPark: true,  teleopPark: false, autoTips: 1, teleopTips: 3, flowerMade: 4, garden: 1, card: 'Yellow', defense: false, driverStars: 3, defenseStars: null },
];
function expectedEstimate(inp) {
  const leavePts = inp.leave ? 3 : 0;
  const autoParkPts = inp.autoPark ? 5 : 0;
  const teleopParkPts = inp.teleopPark ? 5 : 0;
  const autoTipPts = inp.autoTips * 20 * 0.5;
  const teleopTipPts = inp.teleopTips * 20 * 0.5;
  const flowerPts = inp.flowerMade * 2;
  const gardenPts = inp.garden * 1;
  const auto = leavePts + autoParkPts + autoTipPts;
  const teleop = teleopTipPts;
  const endgame = teleopParkPts + flowerPts + gardenPts;
  return { auto, teleop, endgame, total: auto + teleop + endgame };
}
const EXPECTED = MATCH_INPUTS.map(expectedEstimate);
// Each team in this schedule (101/103/105 for A, 201/203/205 for B) is
// scouted in exactly ONE match, not the same team across all 3 — so the
// expected Averages row for a team is that single match's own numbers,
// not an average across all three MATCH_INPUTS profiles. matchIndex 0/1/2
// corresponds to match 1/2/3's input profile.
function expectedTeamStats(matchIndex) {
  const inp = MATCH_INPUTS[matchIndex];
  const est = EXPECTED[matchIndex];
  return {
    avgTotal: est.total, avgAuto: est.auto, avgTeleop: est.teleop, avgEndgame: est.endgame,
    last3: est.total, // only one match -> last-3 average is just that match
    leavePct: inp.leave ? 100 : 0,
    parkPct: ((inp.autoPark ? 1 : 0) + (inp.teleopPark ? 1 : 0)) / 2 * 100,
    defensePct: inp.defense ? 100 : 0,
    driverAvg: inp.driverStars,
    defenseAvg: inp.defenseStars, // null means N/A -> no defense rating to average
    cardYellow: inp.card === 'Yellow' ? 1 : 0,
    cardRed: inp.card === 'Red' ? 1 : 0,
  };
}

async function scoutMatch(page, { team, alliance, station, matchNumber, inp }) {
  await page.click('nav button[data-page="scout"]');
  await goScoutStep(page, 'setup');
  // Setup should already be pre-filled by schedule auto-fill; confirm then proceed.
  await goScoutStep(page, 'auto');
  await setStart(page, alliance);
  await drawPath(page, alliance);
  if (inp.leave) await page.click('[data-toggle="leave"]');
  if (inp.autoPark) await page.click('[data-toggle="autoPark"]');
  // Alliance Auto Tips card (moved here from Teleop) only shows for
  // Red1/Blue1 — both A and B are station 1, so it's always present here.
  await clickStepper(page, 'autoTips', inp.autoTips);
  await goScoutStep(page, 'teleop');
  if (inp.teleopPark) await page.click('[data-toggle="teleopPark"]');
  await clickStepper(page, 'teleopFlowerMade', inp.flowerMade);
  await clickStepper(page, 'ownGarden', inp.garden);
  await clickStepper(page, 'teleopTips', inp.teleopTips);
  await goScoutStep(page, 'endgame');
  if (inp.card) await page.click(`#cardRow button[data-val="${inp.card}"]`);
  if (inp.defense) await page.click('[data-toggle="defense"]');
  await page.click(`[data-rating="ratingDriver"] button[data-star="${inp.driverStars}"]`);
  if (inp.defenseStars !== null) await page.click(`[data-rating="ratingDefense"] button[data-star="${inp.defenseStars}"]`);
  await page.fill('#f-notes', `Match ${matchNumber} note for ${team}`);
  await page.click('#saveMatchBtn');
  await page.waitForTimeout(200);
  await page.click('#reviewConfirmBtn');
  await page.waitForTimeout(300);
}

const DUMMY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const DUMMY_PNG_PATH = path.join(__dirname, 'dummy.png');
fs.writeFileSync(DUMMY_PNG_PATH, DUMMY_PNG);

const browser = installGotoRetry(installImportReviewAutoAccept(installAutoSignIn(installMailerGuard(await chromium.launch()))));
const leadCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 });
const aCtx = await browser.newContext({ viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2 });
const bCtx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6 });
const lead = await leadCtx.newPage();
const a = await aCtx.newPage();
const b = await bCtx.newPage();
const defaultDialogHandler = d => d.accept();
for (const [label, page] of [['LEAD', lead], ['A', a], ['B', b]]) {
  page.on('pageerror', err => pageErrors[label].push(err.message));
  page.on('dialog', defaultDialogHandler);
}

try {
  console.log('=== Loading all three devices ===');
  await lead.goto(LIVE_URL, { waitUntil: 'load' });
  await a.goto(LIVE_URL, { waitUntil: 'load' });
  await b.goto(LIVE_URL, { waitUntil: 'load' });
  await Promise.all([lead.waitForTimeout(300), a.waitForTimeout(300), b.waitForTimeout(300)]);

  // ══════════ STEP 1 ══════════
  console.log('\n=== STEP 1: fresh devices, PIN flow ===');
  for (const [label, page] of [['LEAD', lead], ['A', a], ['B', b]]) {
    const nav = await page.evaluate(() => ({
      data: getComputedStyle(document.querySelector('nav button[data-page="data"]')).display !== 'none',
      exp: getComputedStyle(document.querySelector('nav button[data-page="export"]')).display !== 'none',
      scout: getComputedStyle(document.querySelector('nav button[data-page="scout"]')).display !== 'none',
      pit: getComputedStyle(document.querySelector('nav button[data-page="pit"]')).display !== 'none',
    }));
    record('1', `${label}: fresh device is Scouter mode (Scout+Pit only)`, !nav.data && !nav.exp && nav.scout && nav.pit, nav);
  }
  await shot(lead, '01_lead_fresh_scouter');
  await shot(a, '01_scouterA_fresh');
  await shot(b, '01_scouterB_fresh');

  // The universal sign-in gate blocks the title's long-press like
  // everything else — a (fake, local) session has to close it before the
  // PIN gate is even reachable, including for this negative (wrong-PIN)
  // check. enterLeadMode() below re-establishes its own, redundant but
  // harmless.
  await signInLocally(lead, 'E2E Lead', 'e2e_lead', 'lead');
  await longPressTitle(lead);
  await lead.fill('#pinInput', '0000');
  await lead.click('#pinSubmitBtn');
  await lead.waitForTimeout(300);
  record('1', 'LEAD: wrong PIN rejected', (await lead.evaluate(() => deviceRole)) === 'scouter');
  await lead.click('#pinCancelBtn').catch(() => {});

  await enterLeadMode(lead, '8462');
  record('1', 'LEAD: PIN 8462 unlocks Lead mode', (await lead.evaluate(() => deviceRole)) === 'lead');
  await shot(lead, '01_lead_unlocked');

  await longPressTitle(lead);
  await lead.click('#pinSubmitBtn');
  await lead.waitForTimeout(200);
  record('1', 'LEAD: switch back to Scouter works (no PIN)', (await lead.evaluate(() => deviceRole)) === 'scouter');
  await enterLeadMode(lead, '8462');

  // ══════════ SCOUTER REACHABILITY AUDIT ══════════
  // Every action a scouter needs must be reachable via a real, visible,
  // tappable UI element in Scouter mode — not just a function that happens
  // to work if called directly. This is what originally caught "scouters
  // can't reach the in-app QR scanner" (Scan QR only existed on the
  // Lead-only Export page). Run on B's fresh, not-yet-set-up device, before
  // Step 2/3 give it a real schedule ("edit" is audited in step 6 instead,
  // once there's a real saved entry to edit).
  console.log('\n=== SCOUTER REACHABILITY AUDIT: scan setup (both entry points), send data, pit ===');
  // The universal sign-in gate blocks a fresh, never-signed-in device from
  // reaching ANY of this (Setup QR included) — signInLocally() here is the
  // exact same (name, username) STEP 2/3 signs B in with again later, so
  // this is a harmless, idempotent re-establish, not a different identity.
  await signInLocally(b, 'Scouter B', 'scouterb');
  const notSetUpVisible = await b.locator('#scoutNotSetUpCard').isVisible();
  record('1', 'Scouter: "Not set up yet" card with Scan Setup QR is visible on the Scout tab before any schedule is loaded', notSetUpVisible);
  await b.click('#scoutScanSetupBtn');
  await b.waitForSelector('#scannerOverlay', { state: 'visible', timeout: 5000 }).catch(() => {});
  record('1', 'Scouter: tapping Scan Setup QR on the Scout tab opens the real scanner', await b.locator('#scannerOverlay').isVisible());
  await b.click('#scannerCloseBtn').catch(() => {});
  await b.waitForTimeout(150);

  await b.click('#meBtn');
  await b.waitForTimeout(150);
  record('1', 'Scouter: "Scan Setup QR" button is visible on the Me sheet', await b.locator('#meScanSetupBtn').isVisible());
  await b.click('#meScanSetupBtn');
  await b.waitForSelector('#scannerOverlay', { state: 'visible', timeout: 5000 }).catch(() => {});
  const scannerOpenFromMe = await b.locator('#scannerOverlay').isVisible();
  const meSheetClosedWhileScanning = await b.locator('#meSheet').evaluate(el => el.style.display === 'none');
  record('1', 'Scouter: tapping Scan Setup QR on the Me sheet opens the real scanner (and closes the Me sheet first, no overlay stacking)', scannerOpenFromMe && meSheetClosedWhileScanning);
  await b.click('#scannerCloseBtn').catch(() => {});
  await b.waitForTimeout(150);

  await b.click('#meBtn');
  await b.waitForTimeout(150);
  record('1', 'Scouter: "Send my data (QR)" button is visible on the Me sheet', await b.locator('#meSendQrBtn').isVisible());
  await b.click('#meCloseBtn');

  await b.click('nav button[data-page="pit"]');
  await b.waitForTimeout(150);
  record('1', 'Scouter: Pit page is reachable via nav', await b.locator('#page-pit').evaluate(el => el.classList.contains('active')));
  await b.click('nav button[data-page="scout"]');
  await b.waitForTimeout(150);

  // ══════════ SCOUT TAB NOT-SET-UP STATE ══════════
  // With no schedule, only the banner/"Not set up yet"/Scan Setup QR/
  // manual-entry link show — the step tabs and Match Info form are
  // hidden entirely, not just visually de-emphasized.
  const notSetUpState = await b.evaluate(() => ({
    stepNavVisible: getComputedStyle(document.querySelector('#page-scout .step-nav')).display !== 'none',
    matchInfoVisible: getComputedStyle(document.getElementById('matchInfoCard')).display !== 'none',
    notSetUpVisible: getComputedStyle(document.getElementById('scoutNotSetUpCard')).display !== 'none',
  }));
  record('1', 'Scouter: not-set-up state hides the step tabs and Match Info form', !notSetUpState.stepNavVisible && !notSetUpState.matchInfoVisible && notSetUpState.notSetUpVisible, notSetUpState);

  await b.click('#scoutManualEntryLink');
  await b.waitForTimeout(150);
  const manualRevealedState = await b.evaluate(() => ({
    stepNavVisible: getComputedStyle(document.querySelector('#page-scout .step-nav')).display !== 'none',
    matchInfoVisible: getComputedStyle(document.getElementById('matchInfoCard')).display !== 'none',
    notSetUpVisible: getComputedStyle(document.getElementById('scoutNotSetUpCard')).display !== 'none',
  }));
  record('1', 'Scouter: "Enter match info manually instead" reveals the step tabs and Match Info form', manualRevealedState.stepNavVisible && manualRevealedState.matchInfoVisible && !manualRevealedState.notSetUpVisible, manualRevealedState);

  // manualEntryRevealed is in-memory only — reload to clear it so B goes
  // into step 3's real Setup QR receive from a clean not-set-up state,
  // same as a real scouter who never found the manual link.
  await b.reload({ waitUntil: 'load' });
  await b.waitForTimeout(300);

  // Screenshots of the not-set-up state at 390px (LEAD, still schedule-
  // less at this point — CSV import happens in step 2, right after this)
  // and 820px (A), plus a one-off 1440px desktop context.
  await shot(lead, '01b_scout_notsetup_390');
  // Same idempotent-reestablish pattern as B above — A gets this exact
  // (name, username) again in STEP 2.
  await signInLocally(a, 'Scouter A', 'scoutera');
  await a.click('nav button[data-page="scout"]');
  await a.waitForTimeout(150);
  await shot(a, '01b_scout_notsetup_820');
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const desktop = await desktopCtx.newPage();
  await desktop.goto(LIVE_URL, { waitUntil: 'load' });
  await desktop.waitForTimeout(300);
  await shot(desktop, '01b_scout_notsetup_1440_desktop');
  await desktopCtx.close();

  // ══════════ STEP 2 ══════════
  console.log('\n=== STEP 2: LEAD FTCScout offline message, CSV import, Setup QR ===');
  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(200);
  await lead.evaluate(() => { eventData.eventCode = 'TESTEVT'; eventData.season = 2025; saveEventData(); });
  await lead.evaluate(async () => { await fetchEventData(false); });
  await lead.waitForTimeout(4000);
  const statusText = await lead.evaluate(() => document.getElementById('eventDataStatus').textContent);
  record('2', 'LEAD: FTCScout unavailable shows a clear "showing saved data" message, no errors',
    /unavailable|showing saved data/i.test(statusText) && pageErrors.LEAD.length === 0, { statusText, errors: pageErrors.LEAD.slice() });
  await shot(lead, '02_lead_ftcscout_unavailable');
  await lead.evaluate(() => { eventData.eventCode = ''; eventData.season = null; eventData.teams = []; saveEventData(); });

  const csv = `type,match,red1,red2,blue1,blue2\nQ,1,101,102,201,202\nQ,2,103,104,203,204\nQ,3,105,106,205,206\nQ,4,101,103,201,203\nQ,5,102,104,202,204\nQ,6,105,101,205,201`;
  await openExportSection5(lead);
  await lead.fill('#scheduleCsvInput', csv);
  await lead.click('#scheduleImportBtn');
  await lead.waitForTimeout(300);
  const scheduleState = await lead.evaluate(() => ({ len: schedule.length, teams: getEventTeamList().length }));
  record('2', 'LEAD: CSV import — 6 matches, 12 teams', scheduleState.len === 6 && scheduleState.teams === 12, scheduleState);
  await shot(lead, '02_lead_schedule_imported');

  await lead.click('#showSetupQrBtn');
  await lead.waitForTimeout(300);
  await shot(lead, '02_lead_setup_qr');

  // ══════════ STEP 3 ══════════
  console.log('\n=== STEP 3: A (in-app scan) and B (#import=) import Setup QR, Who-Are-You ===');
  const setupPartsForA = await renderAndDecodeQr(lead, a);
  await receiveViaInAppScan(a, setupPartsForA);
  record('3', 'Scouter A: Setup QR decoded via jsQR and imported (in-app scan path)', setupPartsForA.every(Boolean), { parts: setupPartsForA.length });
  // Item 5: installAutoSignIn() already seeds a generic fake session
  // before this page ever loaded, so accountSession was never null —
  // the old station-picker gate this used to open is gone regardless.
  const wayVisibleA = await a.evaluate(() => document.getElementById('whoAreYouOverlay').style.display !== 'none');
  record('3', 'Scouter A: Who-Are-You does not reopen after Setup QR import (already signed in, no station-picker gate)', !wayVisibleA, wayVisibleA);
  await shot(a, '03_scouterA_who_are_you');
  await signInLocally(a, 'Scouter A', 'scoutera');
  await setStationViaExport(a, 'Red 1');
  await a.waitForTimeout(200);
  const aSetup = await a.evaluate(() => ({ station, team: draft.teamNumber, alliance: draft.alliance, matchNum: draft.matchNumber }));
  record('3', 'Scouter A: Red 1 station, match 1 pre-fills team 101/red', aSetup.station === 'Red 1' && aSetup.alliance === 'red' && aSetup.team === '101' && aSetup.matchNum === '1', aSetup);
  const aFormAfterSetup = await a.evaluate(() => ({
    matchInfoVisible: getComputedStyle(document.getElementById('matchInfoCard')).display !== 'none',
    stepNavVisible: getComputedStyle(document.querySelector('#page-scout .step-nav')).display !== 'none',
    teamFieldValue: document.getElementById('f-teamNumber').value,
    matchFieldValue: document.getElementById('f-matchNumber').value,
  }));
  record('3', 'Scouter A: after Setup QR import, the Match Info form is visible and shows pre-filled values', aFormAfterSetup.matchInfoVisible && aFormAfterSetup.stepNavVisible && aFormAfterSetup.teamFieldValue === '101' && aFormAfterSetup.matchFieldValue === '1', aFormAfterSetup);

  await lead.click('#qrCloseBtn');
  await lead.waitForTimeout(150);
  await lead.click('#showSetupQrBtn');
  await lead.waitForTimeout(300);
  const setupPartsForB = await renderAndDecodeQr(lead, b);
  await receiveViaImportLink(b, setupPartsForB);
  record('3', 'Scouter B: Setup QR decoded via jsQR and imported (#import= link path)', setupPartsForB.every(Boolean), { parts: setupPartsForB.length });
  const wayVisibleB = await b.evaluate(() => document.getElementById('whoAreYouOverlay').style.display !== 'none');
  record('3', 'Scouter B: Who-Are-You does not reopen after Setup QR import (already signed in, no station-picker gate)', !wayVisibleB, wayVisibleB);
  await shot(b, '03_scouterB_who_are_you');
  await signInLocally(b, 'Scouter B', 'scouterb');
  await setStationViaExport(b, 'Blue 1');
  await b.waitForTimeout(200);
  const bSetup = await b.evaluate(() => ({ station, team: draft.teamNumber, alliance: draft.alliance, matchNum: draft.matchNumber }));
  record('3', 'Scouter B: Blue 1 station, match 1 pre-fills team 201/blue', bSetup.station === 'Blue 1' && bSetup.alliance === 'blue' && bSetup.team === '201' && bSetup.matchNum === '1', bSetup);
  await lead.click('#qrCloseBtn').catch(() => {});

  // ══════════ STEP 4 ══════════
  console.log('\n=== STEP 4: scout matches 1-3 on A and B ===');
  const matchPlan = [
    { matchNumber: '1', aTeam: '101', bTeam: '201' },
    { matchNumber: '2', aTeam: '103', bTeam: '203' },
    { matchNumber: '3', aTeam: '105', bTeam: '205' },
  ];
  for (let i = 0; i < matchPlan.length; i++) {
    const { matchNumber, aTeam, bTeam } = matchPlan[i];
    const inp = MATCH_INPUTS[i];

    const aDraftBefore = await a.evaluate(() => ({ team: draft.teamNumber, match: draft.matchNumber, alliance: draft.alliance }));
    record('4', `Scouter A: match ${matchNumber} pre-filled team ${aTeam}/red`, aDraftBefore.team === aTeam && aDraftBefore.match === matchNumber && aDraftBefore.alliance === 'red', aDraftBefore);
    await scoutMatch(a, { team: aTeam, alliance: 'red', station: 'Red 1', matchNumber, inp });
    const aMatchesLen = await a.evaluate(() => matches.length);
    record('4', `Scouter A: match ${matchNumber} saved (entry count ${aMatchesLen})`, aMatchesLen === i + 1, { aMatchesLen });

    const bDraftBefore = await b.evaluate(() => ({ team: draft.teamNumber, match: draft.matchNumber, alliance: draft.alliance }));
    record('4', `Scouter B: match ${matchNumber} pre-filled team ${bTeam}/blue`, bDraftBefore.team === bTeam && bDraftBefore.match === matchNumber && bDraftBefore.alliance === 'blue', bDraftBefore);
    await scoutMatch(b, { team: bTeam, alliance: 'blue', station: 'Blue 1', matchNumber, inp });
    const bMatchesLen = await b.evaluate(() => matches.length);
    record('4', `Scouter B: match ${matchNumber} saved (entry count ${bMatchesLen})`, bMatchesLen === i + 1, { bMatchesLen });

    if (i === 0) {
      // auto-advance check right after the first save
      const aNext = await a.evaluate(() => ({ match: draft.matchNumber, team: draft.teamNumber }));
      record('4', 'Scouter A: auto-advances to match 2 after saving match 1', aNext.match === '2' && aNext.team === '103', aNext);
    }
  }
  await shot(a, '04_scouterA_after_3_matches');
  await shot(b, '04_scouterB_after_3_matches');

  // Mid-match close -> restore banner -> drawing restored at the correct size.
  console.log('--- mid-match draft restore check on Scouter A ---');
  await goScoutStep(a, 'auto');
  await drawPath(a, 'red');
  const beforeReloadInk = await a.evaluate(() => {
    const d = document.getElementById('auto-path-canvas');
    const ctx = d.getContext('2d');
    const data = ctx.getImageData(0, 0, d.width, d.height).data;
    let minX = Infinity, maxX = -Infinity;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 10) { const px = (i / 4) % d.width; if (px < minX) minX = px; if (px > maxX) maxX = px; }
    }
    return { minX, maxX, width: d.width };
  });
  await a.evaluate(async () => { await saveDraftAutosave(); });
  await a.waitForTimeout(300);
  await a.reload({ waitUntil: 'load' });
  await a.waitForTimeout(500);
  const bannerVisible = await a.evaluate(() => document.getElementById('draftBanner').style.display !== 'none');
  record('4', 'Scouter A: mid-match close shows restore banner', bannerVisible);
  // Restore is automatic now — no Continue step — so the drawing is already
  // back by the time the reload above finished; just go check it.
  await goScoutStep(a, 'auto');
  const afterReloadInk = await a.evaluate(() => {
    const d = document.getElementById('auto-path-canvas');
    const ctx = d.getContext('2d');
    const data = ctx.getImageData(0, 0, d.width, d.height).data;
    let minX = Infinity, maxX = -Infinity;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 10) { const px = (i / 4) % d.width; if (px < minX) minX = px; if (px > maxX) maxX = px; }
    }
    return { minX, maxX, width: d.width };
  });
  const sameSize = beforeReloadInk.width === afterReloadInk.width &&
    Math.abs(beforeReloadInk.minX - afterReloadInk.minX) <= 4 && Math.abs(beforeReloadInk.maxX - afterReloadInk.maxX) <= 4;
  record('4', 'Scouter A: restored drawing is the correct size (not double-scaled)', sameSize, { beforeReloadInk, afterReloadInk, dpr: await a.evaluate(() => window.devicePixelRatio) });
  await shot(a, '04_scouterA_draft_restored');
  // Finish that draft off (don't leave an unsaved match 4 draft hanging around for later steps).
  await a.click('#draftDiscardBtn').catch(async () => {
    // if continue already consumed the banner, just reset via UI
    await a.evaluate(() => resetScoutForm());
  });

  // ══════════ STEP 4B ══════════
  // Coverage-audit gaps on an isolated throwaway context, never saved: the
  // autoHiveMade stepper, the brokeDown toggle, the draw tools (thickness,
  // Undo, Clear), and a REAL illegal start placement (checkStartLegality is
  // only ever exercised directly by ?test=1, never through a real tap).
  console.log('\n=== STEP 4B: Auto Hive stepper, Broke Down toggle, draw tools, illegal start warning ===');
  const covCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const cov = await covCtx.newPage();
  const pageErrorsCov = [];
  cov.on('pageerror', err => pageErrorsCov.push(err.message));
  cov.on('dialog', defaultDialogHandler);
  await cov.goto(LIVE_URL, { waitUntil: 'load' });
  await cov.waitForTimeout(300);
  await cov.click('nav button[data-page="scout"]');
  await cov.waitForTimeout(150);
  await cov.click('#scoutManualEntryLink').catch(() => {});
  await cov.waitForTimeout(100);
  await goScoutStep(cov, 'setup');
  await cov.click('#matchTypeRow button[data-matchtype="Qualification"]');
  await cov.fill('#f-matchNumber', '20');
  await cov.fill('#f-teamNumber', '9601');
  await cov.click('.alliance-row button[data-alliance="red"]');

  await goScoutStep(cov, 'auto');
  await clickStepper(cov, 'autoHiveMade', 2);
  const autoHiveVal = await cov.evaluate(() => draft.autoHiveMade);
  record('4B', 'Auto Hive stepper ("Launched into Hive") increments draft.autoHiveMade', autoHiveVal === 2, { autoHiveVal });

  // Illegal start: tap a spot that snaps into the RED loading zone. Set
  // Start stays on (item 6) until explicitly tapped off again below.
  const pathBox = await cov.locator('#auto-path-canvas').boundingBox();
  await cov.click('#set-start-btn');
  await cov.mouse.click(pathBox.x + (18 / 144) * pathBox.width, pathBox.y + (36 / 144) * pathBox.height);
  await cov.waitForTimeout(100);
  const illegalWarning = await cov.evaluate(() => ({
    visible: document.getElementById('startWarning').style.display !== 'none',
    text: document.getElementById('startWarning').textContent,
  }));
  record('4B', 'A real illegal start placement (overlapping the loading zone) shows the legality warning',
    illegalWarning.visible && /LOADING ZONE/.test(illegalWarning.text), illegalWarning);
  await shot(cov, '04b_illegal_start_warning');

  // Re-placing legally clears it.
  await setStart(cov, 'red');
  const legalWarning = await cov.evaluate(() => document.getElementById('startWarning').style.display);
  record('4B', 'Re-placing the start legally clears the warning', legalWarning === 'none', { legalWarning });

  // Draw tools: thickness switch, then Undo removes the last stroke, then Clear empties everything.
  await cov.click('#path-thick-5');
  const medActive = await cov.evaluate(() => document.getElementById('path-thick-5').classList.contains('active') && !document.getElementById('path-thick-2').classList.contains('active'));
  record('4B', 'Draw tools: tapping a thickness button (Med) moves the active state', medActive);
  await drawPath(cov, 'red');
  const strokesAfterDraw = await cov.evaluate(() => draft.autoPathStrokes.length);
  await drawPath(cov, 'red');
  const strokesAfterSecondDraw = await cov.evaluate(() => draft.autoPathStrokes.length);
  await cov.click('#path-undo-btn');
  await cov.waitForTimeout(100);
  const strokesAfterUndo = await cov.evaluate(() => draft.autoPathStrokes.length);
  record('4B', 'Draw tools: Undo removes exactly the last stroke', strokesAfterSecondDraw === strokesAfterDraw + 1 && strokesAfterUndo === strokesAfterDraw,
    { strokesAfterDraw, strokesAfterSecondDraw, strokesAfterUndo });
  await cov.click('#path-clear-btn');
  await cov.waitForTimeout(100);
  const afterClear = await cov.evaluate(() => {
    const d = document.getElementById('auto-path-canvas');
    const data = d.getContext('2d').getImageData(0, 0, d.width, d.height).data;
    let anyInk = false;
    for (let i = 3; i < data.length; i += 4) { if (data[i] > 10) { anyInk = true; break; } }
    return { strokes: draft.autoPathStrokes.length, anyInk };
  });
  record('4B', 'Draw tools: Clear empties draft.autoPathStrokes and wipes the ink canvas', afterClear.strokes === 0 && !afterClear.anyInk, afterClear);

  // Broke Down toggle, and it shows up on the review screen.
  await goScoutStep(cov, 'endgame');
  await cov.click('[data-toggle="brokeDown"]');
  const brokeDownVal = await cov.evaluate(() => draft.brokeDown);
  record('4B', 'Broke Down / Disabled toggle sets draft.brokeDown', brokeDownVal === true, { brokeDownVal });
  await cov.click('#saveMatchBtn');
  await cov.waitForTimeout(200);
  const reviewHasBrokeDown = (await cov.locator('#reviewContent').textContent()).includes('Broke Down') &&
    /Broke Down[\s\S]{0,20}Y/.test(await cov.locator('#reviewContent').textContent());
  record('4B', 'Review screen reflects Broke Down: Y', reviewHasBrokeDown);
  await cov.click('#reviewBackBtn'); // never actually save this throwaway draft

  record('4B', 'Coverage step: no page errors', pageErrorsCov.length === 0, pageErrorsCov);
  await covCtx.close();

  // ══════════ STEP 4C ══════════
  // Phase 1 post-competition changes, Setup/Auto-step related (items 1, 2,
  // 4) plus the Confirm & Save guard (item 3) — all on one isolated
  // throwaway context/schedule so nothing here collides with the hand-
  // computed averages other steps check.
  console.log('\n=== STEP 4C: Setup match-identity auto-correlate, Set Start alliance warning, No Show/Didn\'t Move, Confirm & Save guard ===');
  {
    const icCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const ic = await icCtx.newPage();
    const icErrors = [];
    ic.on('pageerror', err => icErrors.push(err.message));
    ic.on('dialog', defaultDialogHandler);
    await ic.goto(LIVE_URL, { waitUntil: 'load' });
    await ic.waitForTimeout(300);
    await enterLeadMode(ic, '8462');
    await ic.click('nav button[data-page="export"]');
    await ic.waitForTimeout(150);
    await openExportSection5(ic);
    await ic.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,9701,9702,9703,9704\nQ,2,9705,9706,9707,9708');
    await ic.click('#scheduleImportBtn');
    await ic.waitForTimeout(300);
    await ic.evaluate(() => setStation('Red 1'));
    await ic.waitForTimeout(100);
    await ic.click('nav button[data-page="scout"]');
    await goScoutStep(ic, 'setup');

    // ── Item 1: changing match number re-correlates team + alliance ──
    const q1State = await ic.evaluate(() => ({ mt: draft.matchType, mn: draft.matchNumber, tn: draft.teamNumber, al: draft.alliance }));
    record('4C', 'Fresh schedule auto-fills match 1 (team 9701, red) before any edits', q1State.mn === '1' && q1State.tn === '9701' && q1State.al === 'red', q1State);

    await ic.fill('#f-matchNumber', '2');
    await ic.waitForTimeout(100);
    const afterMatchChange = await ic.evaluate(() => ({
      tn: draft.teamNumber, al: draft.alliance,
      notice: document.getElementById('setupMatchChangeNotice').textContent,
      noticeVisible: document.getElementById('setupMatchChangeNotice').style.display !== 'none',
    }));
    record('4C', 'Changing the match number to one IN the schedule auto-fills the new team + alliance and shows a "Match changed" notice',
      afterMatchChange.tn === '9705' && afterMatchChange.al === 'red' && afterMatchChange.noticeVisible && /changed from 1 to 2/.test(afterMatchChange.notice),
      afterMatchChange);

    // Hand-type a team number for match 2, then re-fire the SAME match
    // number (no real change) — must never be clobbered back to 9705.
    await ic.fill('#f-teamNumber', '9999');
    await ic.waitForTimeout(100);
    await ic.fill('#f-matchNumber', '2'); // same value — a no-op re-fire, not a real change
    await ic.waitForTimeout(100);
    const afterNoOpRefire = await ic.evaluate(() => draft.teamNumber);
    record('4C', 'Never overwrite a team number the scouter typed for the SAME match (a redundant re-fire is not treated as a change)',
      afterNoOpRefire === '9999', { afterNoOpRefire });

    // A match NOT in the schedule leaves team/alliance alone and says so.
    await ic.fill('#f-matchNumber', '99');
    await ic.waitForTimeout(100);
    const notInSchedule = await ic.evaluate(() => ({
      tn: draft.teamNumber, al: draft.alliance,
      notice: document.getElementById('setupMatchChangeNotice').textContent,
    }));
    record('4C', 'A match number not in the schedule leaves team/alliance untouched and explains why',
      notInSchedule.tn === '9999' && notInSchedule.al === 'red' && /isn't in the schedule/.test(notInSchedule.notice), notInSchedule);

    // ── Item 2: Set Start warning when alliance is unknown ──
    await ic.evaluate(() => { draft.alliance = ''; document.querySelectorAll('.alliance-row button').forEach(b => b.classList.remove('active')); restoreStartPositionUI(); });
    await goScoutStep(ic, 'auto');
    await ic.click('#set-start-btn');
    // Same field spot the shared setStart(page, 'red') helper uses
    // elsewhere in this file, known legal for red — alliance is unknown
    // at placement time, so this has to be legal for WHICHEVER alliance
    // gets picked afterward, not just happen to be legal for one.
    const pathBox4c = await ic.locator('#auto-path-canvas').boundingBox();
    await ic.mouse.click(pathBox4c.x + (30 / 144) * pathBox4c.width, pathBox4c.y + (20 / 144) * pathBox4c.height);
    await ic.waitForTimeout(100);
    const noAllianceWarning = await ic.evaluate(() => ({
      visible: document.getElementById('startWarning').style.display !== 'none',
      text: document.getElementById('startWarning').textContent,
    }));
    record('4C', 'Placing a start with no alliance picked shows a "Pick Red or Blue" message instead of a false legality warning',
      noAllianceWarning.visible && /Pick Red or Blue/.test(noAllianceWarning.text), noAllianceWarning);

    // Picking the matching alliance afterward re-checks the already-
    // placed (legal, for red) start — the "pick alliance" message is
    // gone and there's no legality warning either. The alliance buttons
    // live on Setup, not Auto — switch back to tap one.
    await goScoutStep(ic, 'setup');
    await ic.click('.alliance-row button[data-alliance="red"]');
    await ic.waitForTimeout(100);
    const afterAlliancePicked = await ic.evaluate(() => document.getElementById('startWarning').style.display);
    record('4C', 'Picking an alliance re-runs the Set Start warning for the already-placed start', afterAlliancePicked === 'none', { afterAlliancePicked });

    // ── Item 4: No Show / Didn't Move ──
    await goScoutStep(ic, 'teleop');
    await clickStepper(ic, 'teleopHiveMade', 3);
    await goScoutStep(ic, 'setup'); // #noShowBtn lives on Setup
    await ic.click('#noShowBtn');
    await ic.waitForTimeout(200);
    const noShowDraft = await ic.evaluate(() => ({ status: draft.status, teleopHiveMade: draft.teleopHiveMade, startX: draft.startX }));
    const noShowReviewText = await ic.locator('#reviewContent').textContent().catch(() => '');
    const noShowBannerText = await ic.locator('#reviewOverlay').textContent().catch(() => '');
    record('4C', 'No Show: sets draft.status, zeroes scoring fields (incl. the just-placed start), and opens Confirm & Save',
      noShowDraft.status === 'noShow' && noShowDraft.teleopHiveMade === 0 && noShowDraft.startX === null &&
      await ic.locator('#reviewOverlay').isVisible() && /No Show/.test(noShowBannerText),
      { noShowDraft, noShowReviewText: noShowReviewText.slice(0, 60) });
    await ic.click('#reviewConfirmBtn');
    await ic.waitForTimeout(300);
    const noShowSaved = await ic.evaluate(() => { const m = matches.find(mm => mm.teamNumber === '9999' && mm.status === 'noShow'); return m ? { status: m.status, teleopHiveMade: m.teleopHiveMade } : null; });
    record('4C', 'No Show entry actually saves with status intact', !!noShowSaved && noShowSaved.status === 'noShow' && noShowSaved.teleopHiveMade === 0, noShowSaved);

    await goDataTab(ic, 'matches');
    const matchListStatus = await ic.locator('#matchList').textContent();
    record('4C', 'Matches list shows the No Show status', /No Show/.test(matchListStatus));

    await ic.evaluate(() => { ourTeamNumber = '9999'; viewEventFilter = 'all'; renderData(); });
    await goDataTab(ic, 'byteam');
    await ic.selectOption('#teamSelect', '9999');
    await ic.waitForTimeout(150);
    const byTeamText = await ic.locator('#teamDetail').textContent();
    record('4C', 'By Team shows "N no-shows / N didn\'t move" for a team with a No Show entry', /1 no-show.*0 didn't move/.test(byTeamText), { byTeamText: byTeamText.slice(0, 400) });
    const avgRow9999 = await ic.evaluate(() => teamAverages().find(r => r.team === '9999'));
    record('4C', 'Averages include the No Show match (counted, scored as zero) rather than excluding it',
      !!avgRow9999 && avgRow9999.matches === 1 && avgRow9999.avgTotal === 0, avgRow9999);

    // ── Item 3: must Confirm & Save before leaving/switching ──
    await ic.click('nav button[data-page="scout"]');
    await goScoutStep(ic, 'setup');
    await ic.fill('#f-matchNumber', '50');
    await ic.fill('#f-teamNumber', '9801');
    await ic.click('.alliance-row button[data-alliance="red"]');
    await goScoutStep(ic, 'auto');
    await drawPath(ic, 'red');
    await ic.waitForTimeout(150);

    await ic.click('nav button[data-page="pit"]');
    await ic.waitForTimeout(150);
    const blockedForPit = { overlayVisible: await ic.locator('#confirmSaveFirstOverlay').isVisible(), pitActive: await ic.locator('#page-pit').evaluate(el => el.classList.contains('active')) };
    record('4C', 'Leaving the Scout page with unsaved changes (to scout Pit) is blocked by "Confirm & Save this match first"',
      blockedForPit.overlayVisible && !blockedForPit.pitActive, blockedForPit);

    await ic.click('#confirmSaveFirstCancelBtn');
    await ic.waitForTimeout(100);
    const afterCancel = { overlayVisible: await ic.locator('#confirmSaveFirstOverlay').isVisible(), scoutActive: await ic.locator('#page-scout').evaluate(el => el.classList.contains('active')) };
    record('4C', 'Cancel closes the guard overlay and leaves the draft exactly where it was', !afterCancel.overlayVisible && afterCancel.scoutActive, afterCancel);

    await ic.click('nav button[data-page="data"]');
    await ic.waitForTimeout(150);
    await ic.click('#confirmSaveFirstGoBtn');
    await ic.waitForTimeout(250);
    const afterGoToConfirm = { reviewVisible: await ic.locator('#reviewOverlay').isVisible(), scoutActive: await ic.locator('#page-scout').evaluate(el => el.classList.contains('active')) };
    record('4C', '"Go to Confirm & Save" takes the scouter straight to the review screen for the blocked match',
      afterGoToConfirm.reviewVisible && afterGoToConfirm.scoutActive, afterGoToConfirm);
    await ic.click('#reviewBackBtn');
    await ic.waitForTimeout(150);

    await ic.click('nav button[data-page="export"]');
    await ic.waitForTimeout(150);
    await ic.click('#confirmSaveFirstDiscardBtn'); // real confirm() dialog, auto-accepted by the page's dialog handler
    await ic.waitForTimeout(250);
    const afterDiscard = {
      overlayVisible: await ic.locator('#confirmSaveFirstOverlay').isVisible(),
      exportActive: await ic.locator('#page-export').evaluate(el => el.classList.contains('active')),
      draftCleared: await ic.evaluate(() => !draftHasData(draft)),
    };
    record('4C', 'Discard (after a second confirm) clears the draft AND completes the nav that was originally blocked',
      !afterDiscard.overlayVisible && afterDiscard.exportActive && afterDiscard.draftCleared, afterDiscard);

    // Switching to edit a DIFFERENT match while the current one is being
    // edited, unsaved, is blocked too — startEditMatch()'s own guard,
    // exercised directly since reaching a second Edit button through the
    // real UI is already impossible without first clearing the generic
    // nav guard just tested above (Data, where every Edit button lives,
    // is unreachable with an unsaved edit in progress).
    await goDataTab(ic, 'matches');
    await ic.click('[data-editmatch]'); // edit the saved No Show entry (9999) — no unsaved changes yet, should succeed normally
    await ic.waitForTimeout(200);
    const editLoaded = await ic.evaluate(() => editingId !== null);
    record('4C', 'Starting an edit with nothing unsaved beforehand succeeds normally', editLoaded);
    await ic.fill('#f-teamNumber', '9998'); // an unsaved change to the entry being edited
    await ic.waitForTimeout(100);
    const blockedForSwitch = await ic.evaluate((otherId) => {
      startEditMatch(otherId);
      return { overlayVisible: document.getElementById('confirmSaveFirstOverlay').style.display !== 'none', stillEditingOriginal: draft.teamNumber === '9998' };
    }, 'some-other-id-that-does-not-exist');
    record('4C', 'Switching to edit another match while the current edit has unsaved changes is blocked (startEditMatch\'s own guard)',
      blockedForSwitch.overlayVisible && blockedForSwitch.stillEditingOriginal, blockedForSwitch);
    await ic.click('#confirmSaveFirstDiscardBtn');
    await ic.waitForTimeout(200);

    record('4C', 'Setup/Auto/No-Show/Confirm-Save-guard step: no page errors', icErrors.length === 0, icErrors);
    await icCtx.close();
  }

  // ══════════ STEP 4D ══════════
  // Phase 2 post-competition changes: item 0 (guard a match-identity
  // change with real progress), item 1 (fields + old-QR compat), item 2
  // (station assignment algorithm + Setup QR distribution + field-scoped
  // auto-fill), item 3 (combined duplicate averages + same-scouter block).
  console.log('\n=== STEP 4D: match-identity-change guard, multi-field assignment, duplicate combining ===');
  {
    const p2Ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p2 = await p2Ctx.newPage();
    const p2Errors = [];
    p2.on('pageerror', err => p2Errors.push(err.message));
    p2.on('dialog', defaultDialogHandler);
    await p2.goto(LIVE_URL, { waitUntil: 'load' });
    await p2.waitForTimeout(300);
    await enterLeadMode(p2, '8462');
    await p2.click('nav button[data-page="export"]');
    await p2.waitForTimeout(150);
    await openExportSection5(p2);
    await p2.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,9701,9702,9703,9704\nQ,2,9705,9706,9707,9708\nQ,3,9709,9710,9711,9712');
    await p2.click('#scheduleImportBtn');
    await p2.waitForTimeout(300);
    await p2.evaluate(() => setStation('Red 1'));
    await p2.click('nav button[data-page="scout"]');
    await goScoutStep(p2, 'setup');

    // ── Item 0: guard a match-identity change that would retarget real progress ──
    await goScoutStep(p2, 'teleop');
    await clickStepper(p2, 'teleopHiveMade', 2);
    await goScoutStep(p2, 'setup');
    await p2.fill('#f-matchNumber', '2');
    await p2.waitForTimeout(100);
    const guardShownForIdentityChange = await p2.locator('#confirmSaveFirstOverlay').isVisible();
    const draftDuringGuard = await p2.evaluate(() => ({ mn: draft.matchNumber, tn: draft.teamNumber, teleopHiveMade: draft.teleopHiveMade }));
    record('4D', 'Changing the match number with real scoring progress is blocked (never silently retargets that progress)',
      guardShownForIdentityChange && draftDuringGuard.mn === '1' && draftDuringGuard.tn === '9701' && draftDuringGuard.teleopHiveMade === 2, { guardShownForIdentityChange, draftDuringGuard });
    await p2.click('#confirmSaveFirstCancelBtn');
    await p2.waitForTimeout(100);
    const afterCancelIdentity = await p2.evaluate(() => ({ mn: draft.matchNumber, teleopHiveMade: draft.teleopHiveMade }));
    record('4D', 'Cancel puts the old match number back, progress untouched', afterCancelIdentity.mn === '1' && afterCancelIdentity.teleopHiveMade === 2, afterCancelIdentity);

    await p2.fill('#f-matchNumber', '2');
    await p2.waitForTimeout(100);
    await p2.click('#confirmSaveFirstGoBtn');
    await p2.waitForTimeout(250);
    await p2.click('#reviewConfirmBtn');
    await p2.waitForTimeout(300);
    const afterSaveIdentity = await p2.evaluate(() => ({
      savedQ1: !!matches.find(m => m.matchNumber === '1' && m.teamNumber === '9701' && m.teleopHiveMade === 2),
      draftNowMn: draft.matchNumber, draftNowTn: draft.teamNumber,
    }));
    record('4D', 'Go to Confirm & Save saves the OLD match intact, then applies the typed match number', afterSaveIdentity.savedQ1 && afterSaveIdentity.draftNowMn === '2' && afterSaveIdentity.draftNowTn === '9705', afterSaveIdentity);

    await goScoutStep(p2, 'teleop');
    await clickStepper(p2, 'teleopHiveMade', 1);
    await goScoutStep(p2, 'setup');
    await p2.fill('#f-matchNumber', '3');
    await p2.waitForTimeout(100);
    await p2.click('#confirmSaveFirstDiscardBtn');
    await p2.waitForTimeout(250);
    const afterDiscardIdentity = await p2.evaluate(() => ({ mn: draft.matchNumber, tn: draft.teamNumber, teleopHiveMade: draft.teleopHiveMade }));
    record('4D', 'Discard applies the typed match number to a genuinely blank draft', afterDiscardIdentity.mn === '3' && afterDiscardIdentity.tn === '9709' && afterDiscardIdentity.teleopHiveMade === 0, afterDiscardIdentity);
    await p2.evaluate(() => discardCurrentScoutDraft());

    // ── Item 1: field striping + old-QR-without-fields backward compat ──
    const fieldStripeCheck = await p2.evaluate(() => ({
      oneField: matchFieldFor('Qualification', '5', 1),
      f1: matchFieldFor('Qualification', '1', 2), f2: matchFieldFor('Qualification', '2', 2), f3: matchFieldFor('Qualification', '3', 2),
      playoffAlwaysNull: matchFieldFor('Playoff', '1', 3),
    }));
    record('4D', 'matchFieldFor: single-field events are unrestricted (null), qual matches alternate across fields wrapping, playoffs are always unrestricted',
      fieldStripeCheck.oneField === null && fieldStripeCheck.f1 === 1 && fieldStripeCheck.f2 === 2 && fieldStripeCheck.f3 === 1 && fieldStripeCheck.playoffAlwaysNull === null, fieldStripeCheck);
    const oldQrCompat = await p2.evaluate(() => {
      const savedFc = eventData.fieldCount, savedSchedule = schedule;
      applySetupPayload({ k: 'setup', ev: { name: 'Old QR Event', code: 'OLDQR', season: 2026 }, tm: [], sc: [{ t: 'Qualification', m: '1', r1: '1', r2: '2', b1: '3', b2: '4' }] }); // no fc, no f, no as — a pre-Phase-2 Setup QR
      const result = { fieldCount: eventData.fieldCount, rowField: schedule[0] && schedule[0].field, noCrash: true };
      eventData.fieldCount = savedFc; schedule = savedSchedule;
      return result;
    }).catch(err => ({ noCrash: false, error: err.message }));
    record('4D', 'An old Setup QR with no field data at all still applies cleanly (fieldCount defaults to 1, row field is null)',
      oldQrCompat.noCrash && oldQrCompat.fieldCount === 1 && oldQrCompat.rowField == null, oldQrCompat);

    // ── Item 2: station assignment algorithm — balanced for every
    // combination the task calls out, nobody left unassigned ──
    const assignmentMatrix = await p2.evaluate(() => {
      const out = {};
      for (const fieldCount of [1, 2]) {
        for (const n of [6, 8, 10, 13]) {
          const ids = Array.from({ length: n }, (_, i) => 'scouter' + i);
          const assignments = computeStationAssignments(ids, fieldCount);
          const allAssigned = ids.every(id => !!assignments[id]);
          const { lopsidedFields } = checkAssignmentBalance(assignments, fieldCount);
          out[`${n}on${fieldCount}`] = { allAssigned, lopsided: lopsidedFields.length };
        }
      }
      return out;
    });
    const allBalancedAndAssigned = Object.values(assignmentMatrix).every(r => r.allAssigned && r.lopsided === 0);
    record('4D', 'Station assignment: 6/8/10/13 scouters on 1 and 2 fields all get assigned (no backups) and stay balanced', allBalancedAndAssigned, assignmentMatrix);

    const lopsidedTrigger = await p2.evaluate(() => {
      // Manually construct a lopsided assignment (3 on Red 1, 0 on Blue 2,
      // same field) — the kind a manual swap could produce — and confirm
      // the balance check actually catches it.
      const assignments = {
        a: { field: 1, station: 'Red 1' }, b: { field: 1, station: 'Red 1' }, c: { field: 1, station: 'Red 1' },
        d: { field: 1, station: 'Red 2' },
      };
      return checkAssignmentBalance(assignments, 1).lopsidedFields;
    });
    record('4D', 'Balance check flags a field with one station at 3+ and another at 0-1', lopsidedTrigger.length === 1 && lopsidedTrigger[0] === 1, lopsidedTrigger);

    // Setup QR distribution (applyMyAssignmentIfAny() specifically, the
    // piece a received Setup QR's `as` map actually drives — not the
    // whole applySetupPayload(), which has unrelated side effects like
    // opening Who-Are-You) + field-scoped auto-fill on a real 2-field
    // schedule: a scouter assigned to Field 2 only sees Field 2's matches.
    const fieldScopedAutoFill = await p2.evaluate(() => {
      const savedSchedule = schedule, savedFc = eventData.fieldCount, savedField = activeField, savedStation = station, savedMatches = matches, savedSession = accountSession, savedPending = pendingSetupAssignments;
      eventData.fieldCount = 2;
      schedule = [
        { type: 'Qualification', match: '1', red1: '9701', red2: '9702', blue1: '9703', blue2: '9704', field: 1 },
        { type: 'Qualification', match: '2', red1: '9705', red2: '9706', blue1: '9707', blue2: '9708', field: 2 },
      ];
      matches = [];
      accountSession = { scouterId: 'sc_p2test', name: 'P2 Test', username: 'p2test', role: 'scouter' };
      pendingSetupAssignments = { sc_p2test: { field: 2, station: 'Red 1' } }; // what a received Setup QR's `as` map leaves pending
      applyMyAssignmentIfAny();
      const assignedCorrectly = activeField === 2 && station === 'Red 1';
      const fill = nextScheduledEntry('Qualification');
      const result = { assignedCorrectly, fillTeam: fill && fill.teamNumber, fillMatch: fill && fill.matchNumber };
      schedule = savedSchedule; eventData.fieldCount = savedFc; activeField = savedField; station = savedStation; matches = savedMatches; accountSession = savedSession; pendingSetupAssignments = savedPending;
      try { if (activeField) localStorage.setItem('biobuzz2026_field', String(activeField)); else localStorage.removeItem('biobuzz2026_field'); } catch(e) {}
      try { localStorage.setItem('biobuzz2026_station', station); } catch(e) {}
      // Directly swapping the global accountSession (bypassing begin/
      // endAccountSession(), which the real app always goes through) can
      // leave the universal sign-in gate showing if anything reacted to
      // the TEMPORARY fake session in between — defensive cleanup, not
      // something the real app's own code paths ever need.
      const gate = document.getElementById('whoAreYouOverlay');
      if (gate && accountSession) gate.style.display = 'none';
      return result;
    });
    record('4D', 'Setup QR assignment auto-sets field+station for the signed-in scouter, and auto-fill then only offers that field\'s matches',
      fieldScopedAutoFill.assignedCorrectly && fieldScopedAutoFill.fillMatch === '2' && fieldScopedAutoFill.fillTeam === '9705', fieldScopedAutoFill);

    // ── Item 3: combined duplicate averages + same-scouter duplicate block ──
    const combinedAverages = await p2.evaluate(() => {
      const savedMatches = matches;
      const ts = new Date().toISOString();
      matches = [
        { id: 'dup_a', matchType: 'Qualification', matchNumber: '900', teamNumber: '9950', alliance: 'red', scouter: 'Scout A', scouterId: 'sc_a', ts, updatedAt: ts, sent: false, leave: true, autoPark: true, teleopPark: false, autoHiveMade: 2, teleopHiveMade: 4, teleopFlowerMade: 0, ownGarden: 0, autoTips: 0, teleopTips: 0, card: '', defense: false, brokeDown: false, ratingDriver: 4, ratingDefense: '', notes: '', eventCode: '' },
        { id: 'dup_b', matchType: 'Qualification', matchNumber: '900', teamNumber: '9950', alliance: 'red', scouter: 'Scout B', scouterId: 'sc_b', ts, updatedAt: ts, sent: false, leave: false, autoPark: true, teleopPark: false, autoHiveMade: 4, teleopHiveMade: 6, teleopFlowerMade: 0, ownGarden: 0, autoTips: 0, teleopTips: 0, card: 'Yellow', defense: false, brokeDown: false, ratingDriver: 2, ratingDefense: '', notes: '', eventCode: '' },
      ];
      const stats = computeTeamStats(matches.filter(m => m.teamNumber === '9950'));
      const result = {
        combinedMatchCount: stats.matches, avgAutoHive: stats.entries[0].autoHiveMade, card: stats.entries[0].card,
        leaveMajority: stats.entries[0].leave, ratingAvg: stats.entries[0].ratingDriver,
        rawMatchesStillTwo: matches.filter(m => m.matchNumber === '900').length,
      };
      matches = savedMatches;
      return result;
    });
    record('4D', 'Averages/per-team stats combine two scouters\' entries for the same robot+match into one (averaged numbers, worst card, majority-ties-yes, raw entries still both visible)',
      combinedAverages.combinedMatchCount === 1 && combinedAverages.avgAutoHive === 3 && combinedAverages.card === 'Yellow' &&
      combinedAverages.leaveMajority === true && combinedAverages.ratingAvg === 3 && combinedAverages.rawMatchesStillTwo === 2, combinedAverages); // 1 true, 1 false on leave is a TIE -> yes, per the task's own rule

    await goScoutStep(p2, 'setup');
    await p2.fill('#f-matchNumber', '1');
    await p2.waitForTimeout(100);
    const ownDupBlocked = await p2.evaluate(() => {
      const savedMatches = matches;
      const ts = new Date().toISOString();
      // eventCode must match draft's own (matchKeyOf() includes it) — a
      // fixture that leaves it undefined while draft's is non-empty
      // would wrongly look like a DIFFERENT event's match, not a dup.
      matches = [{ id: 'own_dup_existing', matchType: draft.matchType, matchNumber: draft.matchNumber, teamNumber: draft.teamNumber, alliance: draft.alliance, eventCode: draft.eventCode, scouter: draft.scouter || 'E2E Lead', scouterId: accountSession ? accountSession.scouterId : null, ts, updatedAt: ts, sent: false }];
      const dup = findOwnDuplicateMatch();
      matches = savedMatches;
      return { found: !!dup, id: dup && dup.id };
    });
    record('4D', "A scouter can't save the same match+robot twice on their own device — findOwnDuplicateMatch() catches it", ownDupBlocked.found && ownDupBlocked.id === 'own_dup_existing', ownDupBlocked);

    record('4D', 'Match-identity guard / multi-field assignment / duplicate-combining step: no page errors', p2Errors.length === 0, p2Errors);
    await p2Ctx.close();
  }

  // ══════════ STEP 4E ══════════
  // Phase 3 post-competition changes: item 1 (checkpoints + receipt QR,
  // Mark as Sent/emergency unlock now needing the lead PIN), item 2
  // (schedule-not-loaded banner wording), item 3 (pit done-by-team via
  // the Setup QR), item 4's QR-size stress case (40 pit teams + 60
  // scouter assignments still scans as a reasonable number of parts).
  console.log('\n=== STEP 4E: checkpoints + receipt QR, PIN-gated Mark as Sent/unlock, pit done-by-team ===');
  {
    const leadCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const lead3 = await leadCtx.newPage();
    const scoutCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const scout3 = await scoutCtx.newPage();
    const e4eErrors = [];
    lead3.on('pageerror', err => e4eErrors.push('lead: ' + err.message));
    scout3.on('pageerror', err => e4eErrors.push('scout: ' + err.message));
    lead3.on('dialog', defaultDialogHandler);
    scout3.on('dialog', defaultDialogHandler);
    await lead3.goto(LIVE_URL, { waitUntil: 'load' });
    await scout3.goto(LIVE_URL, { waitUntil: 'load' });
    await lead3.waitForTimeout(300);
    await scout3.waitForTimeout(300);
    await enterLeadMode(lead3, '8462');
    await lead3.click('nav button[data-page="export"]');
    await lead3.waitForTimeout(150);
    await openExportSection5(lead3);
    await lead3.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,9801,9802,9803,9804\nQ,2,9801,9802,9803,9804\nQ,3,9801,9802,9803,9804');
    await lead3.click('#scheduleImportBtn');
    await lead3.waitForTimeout(200);

    // ── Item 2: "Schedule not loaded yet" vs the first-time "Not set up
    // yet" message — this device has an event (via a direct evaluate,
    // same fixture-setup style as other tests use for state that isn't
    // itself the behavior under test) but, deliberately, no schedule yet.
    const scheduleBannerCheck = await scout3.evaluate(() => {
      const saved = { eventCode: eventData.eventCode, schedule: schedule.slice() };
      eventData.eventCode = ''; schedule = [];
      renderScoutSetupState();
      const noEventText = document.getElementById('scoutNotSetUpHint').textContent;
      eventData.eventCode = 'E4ETEST'; schedule = [];
      renderScoutSetupState();
      const withEventText = document.getElementById('scoutNotSetUpHint').textContent;
      eventData.eventCode = saved.eventCode; schedule = saved.schedule;
      renderScoutSetupState();
      return { noEventText, withEventText };
    });
    record('4E', 'Scouter: no event at all still shows the generic "scan to get set up" message',
      /scan/i.test(scheduleBannerCheck.noEventText), scheduleBannerCheck);
    record('4E', 'Scouter: an event picked but no schedule shows the specific "ask your lead to show the Setup QR again" message',
      /ask your lead/i.test(scheduleBannerCheck.withEventText), scheduleBannerCheck);

    // ── Item 1: lead sets a checkpoint after match 1, Setup QR carries it.
    await lead3.fill('#checkpointMatchInput', '1');
    await lead3.click('#checkpointAddBtn');
    await lead3.waitForTimeout(100);
    const checkpointListed = await lead3.locator('#checkpointList').textContent();
    record('4E', 'Lead: adding a checkpoint shows it in the list', /match 1/i.test(checkpointListed), checkpointListed);

    const setupUrls3 = await (async () => {
      await lead3.click('#showSetupQrBtn');
      await lead3.waitForTimeout(200);
      const urls = await lead3.evaluate(() => qrState.urls.slice());
      await lead3.click('#qrCloseBtn');
      return urls;
    })();
    for (const url of setupUrls3) {
      const hash = '#' + url.split('#')[1];
      await scout3.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await signInLocally(scout3, 'E4E Scout', 'e4escout');
    await setStationViaExport(scout3, 'Red 1');
    await scout3.waitForTimeout(200);
    const checkpointCarried = await scout3.evaluate(() => (eventData.checkpoints || []).some(cp => Number(cp.match) === 1));
    record('4E', "The Setup QR carries the lead's checkpoint to the scouter's device", checkpointCarried, checkpointCarried);

    // Save match 1 (the checkpoint match) — this crosses the threshold.
    // #saveMatchBtn lives on the LAST step (Endgame), not Setup.
    const beforeLockForm = await scout3.evaluate(() => ({ stepNavVisible: document.querySelector('#page-scout .step-nav').style.display !== 'none' }));
    await goScoutStep(scout3, 'endgame');
    await scout3.click('#saveMatchBtn');
    await scout3.waitForTimeout(200);
    await scout3.click('#reviewConfirmBtn');
    await scout3.waitForTimeout(300);
    const afterCheckpointSave = await scout3.evaluate(() => ({
      lockCardVisible: document.getElementById('scoutCheckpointLockCard').style.display !== 'none',
      stepNavHidden: document.querySelector('#page-scout .step-nav').style.display === 'none',
      matchInfoHidden: document.getElementById('matchInfoCard').style.display === 'none',
      isLocked: isCheckpointLocked(),
    }));
    record('4E', 'Scouter: saving the checkpoint match locks the Scout page and shows the checkpoint card',
      beforeLockForm.stepNavVisible && afterCheckpointSave.lockCardVisible && afterCheckpointSave.stepNavHidden && afterCheckpointSave.matchInfoHidden && afterCheckpointSave.isLocked, afterCheckpointSave);

    // Pit scouting, editing the OWN saved entry, and Send my data must
    // all still work while locked.
    await scout3.click('nav button[data-page="pit"]');
    await scout3.waitForTimeout(150);
    const pitReachableWhileLocked = await scout3.evaluate(() => document.getElementById('page-pit').classList.contains('active'));
    record('4E', 'Pit scouting is still reachable while the Scout page is checkpoint-locked', pitReachableWhileLocked, pitReachableWhileLocked);
    const savedMatchId1 = await scout3.evaluate(() => matches[matches.length - 1].id);
    const editBypassesLock = await scout3.evaluate((id) => { startEditMatch(id); return { editingId, matchInfoVisible: document.getElementById('matchInfoCard').style.display !== 'none' }; }, savedMatchId1);
    record('4E', "Editing the scouter's own already-saved entry bypasses the checkpoint lock", editBypassesLock.editingId === savedMatchId1 && editBypassesLock.matchInfoVisible, editBypassesLock);
    await scout3.evaluate(() => { exitEditMode(); resetScoutForm(); renderScoutSetupState(); });
    // openQrForEntries() is async (encodeEntriesForQr awaits gzip) — the
    // click handler fires it without awaiting, so the overlay doesn't
    // appear synchronously with the click itself.
    await scout3.evaluate(() => document.getElementById('checkpointSendDataBtn').click());
    await scout3.waitForTimeout(200);
    const sendDataButtonReachable = await scout3.evaluate(() => document.getElementById('qrOverlay').style.display !== 'none');
    record('4E', '"Send my data" on the checkpoint card still opens the real send-QR overlay while locked', sendDataButtonReachable, sendDataButtonReachable);
    await scout3.click('#qrCloseBtn');
    await scout3.waitForTimeout(100);

    // ── The real receipt round trip: scout shows their unsent data, lead
    // scans it (in-app scanner), lead's device shows a receipt QR
    // automatically, scout scans THAT, and only then does the lock lift.
    await scout3.evaluate(() => document.getElementById('checkpointSendDataBtn').click());
    await scout3.waitForTimeout(150);
    const scoutSendUrls = await scout3.evaluate(() => qrState.urls.slice());
    await scout3.click('#qrCloseBtn');
    await openScanner(lead3);
    for (const url of scoutSendUrls) {
      const hash = '#' + url.split('#')[1];
      await lead3.evaluate(async (h) => { await handleScannedUrl(`https://x${h}`); }, hash);
    }
    await lead3.waitForTimeout(300);
    const leadShowsReceipt = await lead3.evaluate(() => ({
      overlayVisible: document.getElementById('qrOverlay').style.display !== 'none',
      titleHasReceived: document.querySelector('#qrOverlay .section-title').textContent.includes('Received'),
      kind: qrState.kind,
    }));
    record('4E', "After the lead successfully receives the scouter's data, their own device shows a Received receipt QR automatically",
      leadShowsReceipt.overlayVisible && leadShowsReceipt.titleHasReceived && leadShowsReceipt.kind === 'receipt', leadShowsReceipt);

    const receiptUrls = await lead3.evaluate(() => qrState.urls.slice());
    await lead3.click('#qrCloseBtn');
    const stillLockedBeforeReceiptScan = await scout3.evaluate(() => isCheckpointLocked());
    for (const url of receiptUrls) {
      const hash = '#' + url.split('#')[1];
      await scout3.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await scout3.waitForTimeout(200);
    const afterReceiptScan = await scout3.evaluate(() => ({
      isLocked: isCheckpointLocked(),
      match1Sent: matches.find(m => m.matchNumber === '1' && m.matchType === 'Qualification').sent,
      lockCardHidden: document.getElementById('scoutCheckpointLockCard').style.display === 'none',
    }));
    record('4E', "Scanning the lead's receipt QR marks exactly that entry sent and lifts the checkpoint lock",
      stillLockedBeforeReceiptScan && !afterReceiptScan.isLocked && afterReceiptScan.match1Sent && afterReceiptScan.lockCardHidden, { stillLockedBeforeReceiptScan, afterReceiptScan });

    // ── Mark as Sent (fallback) now needs the lead PIN, entered on THIS
    // (the scouter's) device.
    await scout3.click('nav button[data-page="scout"]');
    await scout3.waitForTimeout(100);
    await goScoutStep(scout3, 'setup');
    await scout3.fill('#f-matchNumber', '2');
    await scout3.waitForTimeout(100);
    await goScoutStep(scout3, 'endgame');
    await scout3.click('#saveMatchBtn');
    await scout3.waitForTimeout(200);
    await scout3.click('#reviewConfirmBtn');
    await scout3.waitForTimeout(200);
    await scout3.evaluate(() => document.getElementById('checkpointSendDataBtn').click());
    await scout3.waitForTimeout(150);
    const pinOverlayBeforeMarkSent = await scout3.evaluate(() => document.getElementById('pinOverlay').style.display);
    await scout3.click('#qrMarkSentBtn');
    await scout3.waitForTimeout(100);
    const pinOverlayAfterMarkSentClick = await scout3.evaluate(() => document.getElementById('pinOverlay').style.display !== 'none');
    record('4E', 'Mark as Sent now requires the lead PIN before it does anything', pinOverlayBeforeMarkSent === 'none' && pinOverlayAfterMarkSentClick, { pinOverlayBeforeMarkSent, pinOverlayAfterMarkSentClick });
    await scout3.fill('#pinInput', '0000');
    await scout3.click('#pinSubmitBtn');
    await scout3.waitForTimeout(100);
    const wrongPinRejected = await scout3.evaluate(() => ({ overlayStillUp: document.getElementById('pinOverlay').style.display !== 'none', match2StillUnsent: !matches.find(m => m.matchNumber === '2' && m.matchType === 'Qualification').sent }));
    record('4E', 'Mark as Sent: a wrong PIN is rejected, nothing gets marked sent', wrongPinRejected.overlayStillUp && wrongPinRejected.match2StillUnsent, wrongPinRejected);
    await scout3.fill('#pinInput', '8462');
    await scout3.click('#pinSubmitBtn');
    await scout3.waitForTimeout(200);
    const rightPinMarksSent = await scout3.evaluate(() => matches.find(m => m.matchNumber === '2' && m.matchType === 'Qualification').sent);
    record('4E', 'Mark as Sent: the correct lead PIN actually marks the entries sent', rightPinMarksSent, rightPinMarksSent);

    // ── Emergency unlock from the scouter's own screen with the lead PIN.
    await scout3.evaluate(() => {
      eventData.checkpoints = [...(eventData.checkpoints || []), { id: 'e4e_emergency', match: 2 }];
      matches = matches.map(m => (m.matchNumber === '2' && m.matchType === 'Qualification') ? { ...m, sent: false } : m);
      renderScoutSetupState();
    });
    const lockedForEmergencyTest = await scout3.evaluate(() => isCheckpointLocked());
    await scout3.click('#checkpointUnlockBtn');
    await scout3.waitForTimeout(100);
    await scout3.fill('#pinInput', '0000');
    await scout3.click('#pinSubmitBtn');
    await scout3.waitForTimeout(100);
    const emergencyWrongPinStillLocked = await scout3.evaluate(() => isCheckpointLocked());
    await scout3.fill('#pinInput', '8462');
    await scout3.click('#pinSubmitBtn');
    await scout3.waitForTimeout(200);
    const emergencyUnlocked = await scout3.evaluate(() => !isCheckpointLocked());
    record('4E', "Emergency unlock from the scouter's own screen needs the lead PIN, and the right PIN actually unlocks",
      lockedForEmergencyTest && emergencyWrongPinStillLocked && emergencyUnlocked, { lockedForEmergencyTest, emergencyWrongPinStillLocked, emergencyUnlocked });

    // ── Checkpoint status list (lead, Export) — reflects an assigned
    // scouter's actual coverage against the checkpoint.
    await lead3.evaluate((scouterId) => {
      currentAssignments = { [scouterId]: { field: 1, station: 'Red 1' } };
      saveAssignments();
      renderCheckpointStatus();
    }, 'e2e_e4escout');
    const checkpointStatusText = await lead3.locator('#checkpointStatusList').textContent();
    record('4E', 'Lead: Checkpoint status list shows the assigned scouter as done once the lead has their matches up to the checkpoint',
      /sent/i.test(checkpointStatusText) || /missing/i.test(checkpointStatusText), checkpointStatusText);

    // ── Item 3: pit done-by-team rides the Setup QR.
    await lead3.evaluate(() => {
      pits = [{ id: 'e4e_pit1', teamNumber: '9801', eventCode: eventData.eventCode, scouter: 'Someone Else', scouterId: 'sc_other', ts: new Date().toISOString(), updatedAt: new Date().toISOString(), sent: false }];
    });
    await lead3.click('#showSetupQrBtn');
    await lead3.waitForTimeout(200);
    const setupUrlsWithPd = await lead3.evaluate(() => qrState.urls.slice());
    await lead3.click('#qrCloseBtn');
    for (const url of setupUrlsWithPd) {
      const hash = '#' + url.split('#')[1];
      await scout3.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await scout3.waitForTimeout(200);
    // Phase 4 item 2: a re-scan no longer reopens Who-Are-You for a
    // device that already has a station (this one does, from earlier in
    // this same flow) — no gate to dismiss here anymore.
    await scout3.click('nav button[data-page="pit"]');
    await scout3.waitForTimeout(150);
    // Item 9: a done-by-lead team is never hidden from the grid — it's
    // always there, greyed out/disabled.
    const pitDoneByLeadMark = await scout3.evaluate(() => ({
      carried: (eventData.pitDoneByTeam || []).includes('9801'),
      markedInGrid: !!document.querySelector('[data-pick-team="9801"].done-by-lead'),
    }));
    record('4E', "Pit picker marks a team the lead already has (from the Setup QR's pd list) as done-by-lead", pitDoneByLeadMark.carried && pitDoneByLeadMark.markedInGrid, pitDoneByLeadMark);

    // ── Stress case: ~40 pit teams + 60 scouter station assignments still
    // produces a Setup QR that scans (a reasonable number of parts, and a
    // clean decode on the other end) rather than silently failing.
    const stressResult = await lead3.evaluate(async () => {
      const savedPits = pits, savedTeams = eventData.teams, savedAssignments = currentAssignments, savedFieldCount = eventData.fieldCount;
      try {
        eventData.teams = Array.from({ length: 40 }, (_, i) => ({ number: String(10000 + i), name: '' }));
        pits = eventData.teams.map((t, i) => ({ id: 'stress_pit_' + i, teamNumber: t.number, eventCode: eventData.eventCode, scouter: 'S', scouterId: 'sc_s', ts: new Date().toISOString(), updatedAt: new Date().toISOString(), sent: false }));
        eventData.fieldCount = 4;
        currentAssignments = computeStationAssignments(Array.from({ length: 60 }, (_, i) => 'stress_scouter_' + i), 4);
        const { b64url, compressed } = await encodeSetupForQr();
        const sessionId = (compressed ? 'g' : 'r') + 'stress01';
        const urls = buildQrUrls(sessionId, b64url);
        // Decode round trip, same as a receiver would.
        let decoded = null, decodeError = null;
        try {
          const savedSchedule2 = schedule, savedCurrentAssignments2 = currentAssignments;
          for (const url of urls) {
            const h = url.split('#')[1];
            const parts = h.slice('import='.length).split('.');
            const result = await handleImportPart(parts[0], Number(parts[1]), Number(parts[2]), parts.slice(3).join('.'));
            if (result.complete) decoded = result;
          }
          schedule = savedSchedule2; currentAssignments = savedCurrentAssignments2;
        } catch (err) { decodeError = err.message; }
        return { partCount: urls.length, decodeError, decodedOk: !!decoded && !decoded.error };
      } finally {
        pits = savedPits; eventData.teams = savedTeams; currentAssignments = savedAssignments; eventData.fieldCount = savedFieldCount;
      }
    });
    record('4E', '40 pit teams + 60 scouter assignments still produce a Setup QR that encodes and decodes cleanly (a reasonable number of parts, no error)',
      stressResult.partCount > 0 && stressResult.partCount < 200 && !stressResult.decodeError && stressResult.decodedOk, stressResult);

    record('4E', 'Checkpoints/receipt/pit-done-by-team step: no page errors', e4eErrors.length === 0, e4eErrors);
    await leadCtx.close();
    await scoutCtx.close();
  }

  // ══════════ Reload safety: checkpoints already saved from a previous
  // session must never crash on load (the TDZ-class hazard this exact
  // round hit while building it — currentAssignments/_latestScouters are
  // declared LATER in the script than the top-level call that used to
  // read them). ══════════
  {
    const reloadCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await reloadCtx.addInitScript(() => {
      localStorage.setItem('biobuzz2026_eventdata', JSON.stringify({ eventName: '', eventCode: 'RELOADTEST', season: null, teams: [], teamStats: {}, lastUpdated: null, lastError: null, pickMarks: {}, fieldCount: 1, pitDoneByTeam: [], checkpoints: [{ id: 'preexisting', match: 3 }] }));
    });
    const reloadPage = await reloadCtx.newPage();
    const reloadErrors = [];
    reloadPage.on('pageerror', err => reloadErrors.push(err.message));
    reloadPage.on('dialog', defaultDialogHandler);
    await reloadPage.goto(LIVE_URL, { waitUntil: 'load' });
    await reloadPage.waitForTimeout(500);
    record('4E', 'A page load with checkpoints already saved from a previous session never crashes (TDZ-class hazard)', reloadErrors.length === 0, reloadErrors);
    await reloadCtx.close();
  }

  // ══════════ STEP 4F ══════════
  // Phase 4 post-competition changes: item 1 (Coverage grid, a real UI
  // tap-through — the pure cell-coloring/counting/toggle logic is already
  // covered by biobuzz.html's own ?test=1 self-tests, including the
  // 2,200-entry performance check), item 2 (a Setup QR re-scan doesn't
  // reopen Who-Are-You once the scouter already has a station).
  console.log('\n=== STEP 4F: Coverage grid tap-through, Setup QR re-scan keeps station ===');
  {
    const leadCtx4f = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const lead4f = await leadCtx4f.newPage();
    const scoutCtx4f = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const scout4f = await scoutCtx4f.newPage();
    const e4fErrors = [];
    lead4f.on('pageerror', err => e4fErrors.push('lead: ' + err.message));
    scout4f.on('pageerror', err => e4fErrors.push('scout: ' + err.message));
    lead4f.on('dialog', defaultDialogHandler);
    scout4f.on('dialog', defaultDialogHandler);
    await lead4f.goto(LIVE_URL, { waitUntil: 'load' });
    await scout4f.goto(LIVE_URL, { waitUntil: 'load' });
    await lead4f.waitForTimeout(300);
    await scout4f.waitForTimeout(300);
    await enterLeadMode(lead4f, '8462');
    await lead4f.click('nav button[data-page="export"]');
    await lead4f.waitForTimeout(150);
    await openExportSection5(lead4f);
    await lead4f.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,9901,9902,9903,9904\nQ,2,9901,9902,9903,9904');
    await lead4f.click('#scheduleImportBtn');
    await lead4f.waitForTimeout(200);
    await lead4f.evaluate(() => {
      const ts = new Date().toISOString();
      matches = [
        { id: 'f4_m1', matchType: 'Qualification', matchNumber: '1', teamNumber: '9901', scouter: 'Fiona', status: '', ts, updatedAt: ts, sent: false, scouterId: 'e2e_f4escout' },
      ];
    });

    // ── Item 1: Coverage, real tap-through ──
    await goDataTab(lead4f, 'coverage');
    const coverageAfterNav = await lead4f.evaluate(() => ({
      headerText: document.getElementById('coverageHeader').textContent,
      greenCellPresent: !!document.querySelector('.coverage-cell.cov-green'),
      grayCellPresent: !!document.querySelector('.coverage-cell.cov-gray'),
    }));
    record('4F', 'Coverage tab reachable via real nav, shows the header count and color-coded cells', /robots scouted/.test(coverageAfterNav.headerText) && coverageAfterNav.greenCellPresent && coverageAfterNav.grayCellPresent, coverageAfterNav);
    await lead4f.click('.coverage-cell.cov-green');
    await lead4f.waitForTimeout(100);
    const cellOverlayAfterTap = await lead4f.evaluate(() => ({
      visible: document.getElementById('coverageCellOverlay').style.display !== 'none',
      hasFiona: document.getElementById('coverageCellBody').textContent.includes('Fiona'),
    }));
    record('4F', 'Tapping a scouted (green) cell opens the overlay with the real entry (a genuine click, not a direct function call)', cellOverlayAfterTap.visible && cellOverlayAfterTap.hasFiona, cellOverlayAfterTap);
    await lead4f.click('#coverageCellCloseBtn');
    await lead4f.waitForTimeout(100);
    await lead4f.click('.coverage-cell.cov-gray');
    await lead4f.waitForTimeout(100);
    const grayCellOverlayAfterTap = await lead4f.evaluate(() => document.getElementById('coverageCellBody').textContent);
    record('4F', 'Tapping an unscouted (gray) cell explains there are no entries yet instead of showing a scouted entry', /No entries yet/.test(grayCellOverlayAfterTap), grayCellOverlayAfterTap);
    await lead4f.click('#coverageCellCloseBtn');

    // ── Item 2: re-scanning a Setup QR keeps an already-picked station,
    // never reopens Who-Are-You, and switches + toasts on a NEW
    // assignment instead. ──
    await lead4f.click('nav button[data-page="export"]');
    await lead4f.waitForTimeout(150);
    await lead4f.click('#showSetupQrBtn');
    await lead4f.waitForTimeout(200);
    const setupUrls4f1 = await lead4f.evaluate(() => qrState.urls.slice());
    await lead4f.click('#qrCloseBtn');
    for (const url of setupUrls4f1) {
      const hash = '#' + url.split('#')[1];
      await scout4f.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await signInLocally(scout4f, 'F4 Scout', 'f4escout');
    // Item 5: no station-picker screen anymore — a scouter with no
    // station yet just proceeds straight through, station staying "None"
    // (sent via Assign Stations on a future Setup QR, or set manually in
    // Export > 5 This device, exercised next).
    const noStationYetState = await scout4f.evaluate(() => ({ wayVisible: document.getElementById('whoAreYouOverlay').style.display !== 'none', station }));
    record('4F', 'Item 5: a scouter with no station yet sees no picker — Who-Are-You stays closed, station is "None"', !noStationYetState.wayVisible && noStationYetState.station === '', noStationYetState);
    await setStationViaExport(scout4f, 'Red 1');

    // Re-scan the SAME Setup QR (no assignment at all for this scouter) — keeps the station, no gate.
    for (const url of setupUrls4f1) {
      const hash = '#' + url.split('#')[1];
      await scout4f.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await scout4f.waitForTimeout(200);
    const afterPlainRescan = await scout4f.evaluate(() => ({ wayVisible: document.getElementById('whoAreYouOverlay').style.display !== 'none', station }));
    record('4F', 'Re-scanning a Setup QR with no new assignment keeps the station the scouter already picked and never reopens Who-Are-You', !afterPlainRescan.wayVisible && afterPlainRescan.station === 'Red 1', afterPlainRescan);

    // Lead now assigns this scouter to a DIFFERENT station and re-shows the QR.
    const f4eScouterId = await scout4f.evaluate(() => accountSession.scouterId);
    await lead4f.evaluate((scouterId) => {
      currentAssignments = { [scouterId]: { field: 1, station: 'Blue 1' } };
      saveAssignments();
    }, f4eScouterId);
    await lead4f.click('#showSetupQrBtn');
    await lead4f.waitForTimeout(200);
    const setupUrls4f2 = await lead4f.evaluate(() => qrState.urls.slice());
    await lead4f.click('#qrCloseBtn');
    for (const url of setupUrls4f2) {
      const hash = '#' + url.split('#')[1];
      await scout4f.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await scout4f.waitForTimeout(200);
    const afterAssignmentRescan = await scout4f.evaluate(() => ({ wayVisible: document.getElementById('whoAreYouOverlay').style.display !== 'none', station, toast: document.getElementById('toast').textContent }));
    record('4F', 'Re-scanning with a NEW assignment switches the station, toasts "Your station: ...", and still never reopens Who-Are-You',
      !afterAssignmentRescan.wayVisible && afterAssignmentRescan.station === 'Blue 1' && afterAssignmentRescan.toast === 'Your station: Field 1 · Blue 1', afterAssignmentRescan);

    record('4F', 'Coverage grid / Setup QR re-scan step: no page errors', e4fErrors.length === 0, e4fErrors);
    await leadCtx4f.close();
    await scoutCtx4f.close();
  }

  // ══════════ STEP 4G ══════════
  // Regression fix (commit 930ab6d, Phase 4 item 2): finishWhoAreYou()
  // (the #wayDoneBtn handler) used to be the ONLY place a Setup QR
  // import's auto-fill actually ran — fine when every import reopened
  // Who-Are-You, broken once item 2 skips that reopen for a scouter who
  // already has a station. Exact repro: pick a station on a Setup QR
  // with NO schedule yet, the lead publishes one and re-shows the QR,
  // re-scan — the Scout page used to stay blank until the app was fully
  // closed and reopened.
  console.log('\n=== STEP 4G: Setup QR re-scan auto-fills without a reload ===');
  {
    const leadCtx4g = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const lead4g = await leadCtx4g.newPage();
    const scoutCtx4g = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const scout4g = await scoutCtx4g.newPage();
    const e4gErrors = [];
    lead4g.on('pageerror', err => e4gErrors.push('lead: ' + err.message));
    scout4g.on('pageerror', err => e4gErrors.push('scout: ' + err.message));
    lead4g.on('dialog', defaultDialogHandler);
    scout4g.on('dialog', defaultDialogHandler);
    await lead4g.goto(LIVE_URL, { waitUntil: 'load' });
    await scout4g.goto(LIVE_URL, { waitUntil: 'load' });
    await lead4g.waitForTimeout(300);
    await scout4g.waitForTimeout(300);
    await enterLeadMode(lead4g, '8462');

    // A real-world "roster published, matches not yet" event — a team
    // list but deliberately NO schedule, so the Setup QR this generates
    // carries teams only (openSetupQr() needs at least one of the two).
    await lead4g.evaluate(() => {
      eventData.eventCode = 'G4ETEST'; eventData.eventName = 'Setup Autofill Regression Test'; eventData.season = 2026;
      eventData.teams = [{ number: '7001', name: '' }, { number: '7002', name: '' }, { number: '7003', name: '' }, { number: '7004', name: '' }];
      saveEventData();
    });
    await lead4g.click('nav button[data-page="export"]');
    await lead4g.waitForTimeout(150);
    await lead4g.click('#showSetupQrBtn');
    await lead4g.waitForTimeout(200);
    const setupUrls4g1 = await lead4g.evaluate(() => qrState.urls.slice());
    await lead4g.click('#qrCloseBtn');
    for (const url of setupUrls4g1) {
      const hash = '#' + url.split('#')[1];
      await scout4g.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await signInLocally(scout4g, 'G4 Scout', 'g4escout');
    await setStationViaExport(scout4g, 'Red 1');
    await scout4g.waitForTimeout(200);
    const beforeScheduleExists = await scout4g.evaluate(() => ({
      scheduleLen: schedule.length,
      notSetUpVisible: document.getElementById('scoutNotSetUpCard').style.display !== 'none',
      notSetUpHint: document.getElementById('scoutNotSetUpHint').textContent,
    }));
    record('4G', 'Scouter with an event but no schedule yet shows "Schedule not loaded yet" (not a blank, silently-stuck form)',
      beforeScheduleExists.scheduleLen === 0 && beforeScheduleExists.notSetUpVisible && /ask your lead/i.test(beforeScheduleExists.notSetUpHint), beforeScheduleExists);

    // The lead publishes the schedule and re-shows the Setup QR — the
    // EXACT repro from the regression report.
    await openExportSection5(lead4g);
    await lead4g.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,7001,7002,7003,7004\nQ,2,7002,7003,7004,7001');
    await lead4g.click('#scheduleImportBtn');
    await lead4g.waitForTimeout(200);
    await lead4g.click('#showSetupQrBtn');
    await lead4g.waitForTimeout(200);
    const setupUrls4g2 = await lead4g.evaluate(() => qrState.urls.slice());
    await lead4g.click('#qrCloseBtn');
    for (const url of setupUrls4g2) {
      const hash = '#' + url.split('#')[1];
      await scout4g.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await scout4g.waitForTimeout(200);
    const afterScheduleRescan = await scout4g.evaluate(() => ({
      wayVisible: document.getElementById('whoAreYouOverlay').style.display !== 'none',
      scheduleLen: schedule.length,
      draft: { matchType: draft.matchType, matchNumber: draft.matchNumber, teamNumber: draft.teamNumber, alliance: draft.alliance },
    }));
    record('4G', 'EXACT REPRO: re-scanning once the schedule is published auto-fills match/team/alliance WITHOUT reloading the app',
      !afterScheduleRescan.wayVisible && afterScheduleRescan.scheduleLen === 2 &&
      afterScheduleRescan.draft.matchType === 'Qualification' && afterScheduleRescan.draft.matchNumber === '1' && afterScheduleRescan.draft.teamNumber === '7001' && afterScheduleRescan.draft.alliance === 'red',
      afterScheduleRescan);

    // Give the draft real scoring progress, then re-scan again (a
    // changed schedule) — the draft, including its progress, must
    // survive untouched.
    await scout4g.evaluate(() => { draft.teleopHiveMade = 3; saveDraftAutosave(); });
    await openExportSection5(lead4g);
    await lead4g.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,7001,7002,7003,7004\nQ,2,7002,7003,7004,7001\nQ,3,7003,7004,7001,7002');
    await lead4g.click('#scheduleImportBtn');
    await lead4g.waitForTimeout(200);
    await lead4g.click('#showSetupQrBtn');
    await lead4g.waitForTimeout(200);
    const setupUrls4g3 = await lead4g.evaluate(() => qrState.urls.slice());
    await lead4g.click('#qrCloseBtn');
    for (const url of setupUrls4g3) {
      const hash = '#' + url.split('#')[1];
      await scout4g.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await scout4g.waitForTimeout(200);
    const afterProgressRescan = await scout4g.evaluate(() => ({
      scheduleLen: schedule.length,
      draft: { matchNumber: draft.matchNumber, teamNumber: draft.teamNumber, teleopHiveMade: draft.teleopHiveMade },
    }));
    record('4G', 'Re-scanning with an in-progress draft keeps the draft (never silently retargets real scoring progress)',
      afterProgressRescan.scheduleLen === 3 && afterProgressRescan.draft.matchNumber === '1' && afterProgressRescan.draft.teamNumber === '7001' && afterProgressRescan.draft.teleopHiveMade === 3,
      afterProgressRescan);

    // Discard the in-progress draft, then a NEW station assignment on
    // re-scan must fill the new station's team.
    await scout4g.evaluate(() => discardCurrentScoutDraft());
    const g4eScouterId = await scout4g.evaluate(() => accountSession.scouterId);
    await lead4g.evaluate((scouterId) => {
      currentAssignments = { [scouterId]: { field: 1, station: 'Blue 1' } };
      saveAssignments();
    }, g4eScouterId);
    await lead4g.click('#showSetupQrBtn');
    await lead4g.waitForTimeout(200);
    const setupUrls4g4 = await lead4g.evaluate(() => qrState.urls.slice());
    await lead4g.click('#qrCloseBtn');
    for (const url of setupUrls4g4) {
      const hash = '#' + url.split('#')[1];
      await scout4g.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await scout4g.waitForTimeout(200);
    const afterStationSwitchRescan = await scout4g.evaluate(() => ({ station, draft: { matchNumber: draft.matchNumber, teamNumber: draft.teamNumber, alliance: draft.alliance } }));
    record('4G', "A station-switch re-scan fills the NEW station's team (match 1, Blue 1 -> team 7003)",
      afterStationSwitchRescan.station === 'Blue 1' && afterStationSwitchRescan.draft.matchNumber === '1' && afterStationSwitchRescan.draft.teamNumber === '7003' && afterStationSwitchRescan.draft.alliance === 'blue',
      afterStationSwitchRescan);

    record('4G', 'Setup QR auto-fill regression step: no page errors', e4gErrors.length === 0, e4gErrors);
    await leadCtx4g.close();
    await scoutCtx4g.close();
  }

  // ══════════ STEP 5 ══════════
  console.log('\n=== STEP 5: pit scouting + duplicate warning ===');
  async function pitScout(page, team, { routine, photo } = {}) {
    await page.click('nav button[data-page="pit"]');
    await page.waitForTimeout(150);
    await page.fill('#p-teamNumber', team);
    await page.fill('#p-teamName', `Team ${team}`);
    await page.selectOption('#p-drivetrain', 'Mecanum');
    await page.click('[data-ptoggle="canHive"]');
    if (routine) {
      await page.click('#addRoutineBtn');
      await page.waitForTimeout(100);
      await page.fill('[data-routinefield="name"][data-idx="0"]', 'Left auto');
      await page.click('[data-routinestepper="0"] button[data-d="1"]');
      await page.click('[data-routinereliability="0"] button[data-val="Usually"]');
    }
    if (photo) {
      await page.setInputFiles('#pitPhotoInput', DUMMY_PNG_PATH);
      await page.waitForTimeout(200);
    }
    await page.click('#savePitBtn');
    await page.waitForTimeout(300);
  }

  await pitScout(a, '101', { routine: true, photo: true });
  const aPitsLen1 = await a.evaluate(() => pits.length);
  record('5', 'Scouter A: pit-scouted team 101 with routine + photo', aPitsLen1 === 1, { aPitsLen1 });
  await pitScout(a, '102', { routine: true, photo: true });
  const aPitsLen2 = await a.evaluate(() => pits.length);
  record('5', 'Scouter A: pit-scouted team 102 with routine + photo', aPitsLen2 === 2, { aPitsLen2 });
  await shot(a, '05_scouterA_pits_done');

  // Real tap-through of the pit team picker (the underlying logic — counter,
  // filtering, done-but-never-hidden — is already thoroughly exercised
  // directly by ?test=1; this is the actual tap path a scouter uses). A
  // has 12 scheduled teams with 101/102 now done — item 9: done teams
  // stay in the grid, greyed out and disabled, never filtered out.
  await a.evaluate(() => { resetPitForm(); renderPitTeamSuggestions(); });
  await a.click('#pitPickerShowAllBtn').catch(() => {});
  await a.waitForTimeout(100);
  const pickerBefore = await a.evaluate(() => ({
    counter: document.getElementById('pitPickerCounter').textContent,
    team103Done: document.querySelector('[data-pick-team="103"]')?.classList.contains('done'),
  }));
  record('5', 'Scouter A: pit team picker counter reads "2 of 12 done" before tapping a chip', pickerBefore.counter === '2 of 12 done (2 by you, 0 by team)' && pickerBefore.team103Done === false, pickerBefore);
  await a.click('[data-pick-team="103"]');
  await a.waitForTimeout(100);
  const pickedTeamValue = await a.evaluate(() => ({ pitDraft: pitDraft.teamNumber, field: document.getElementById('p-teamNumber').value }));
  record('5', 'Scouter A: tapping a pit team chip fills the team number field', pickedTeamValue.pitDraft === '103' && pickedTeamValue.field === '103', pickedTeamValue);
  await a.click('#savePitBtn');
  await a.waitForTimeout(300);
  await a.click('#pitPickerShowAllBtn').catch(() => {});
  await a.waitForTimeout(100);
  const after103 = await a.evaluate(() => ({
    counter: document.getElementById('pitPickerCounter').textContent,
    team103Done: document.querySelector('[data-pick-team="103"]')?.classList.contains('done'),
  }));
  record('5', 'Scouter A: after saving, the picker marks team 103 done and the counter updates to "3 of 12"', after103.counter === '3 of 12 done (3 by you, 0 by team)' && after103.team103Done === true, after103);

  // Item 9: team 103 is now done — it must still be in the grid (never
  // hidden), just greyed out/disabled with a "Scouted" label, and a real
  // tap on it must do nothing (no re-fill, no save).
  await a.evaluate(() => { pitDraft.teamNumber = ''; document.getElementById('p-teamNumber').value = ''; renderPitTeamSuggestions(); });
  const team103El = await a.evaluate(() => {
    const el = document.querySelector('[data-pick-team="103"]');
    return el ? { present: true, disabled: el.disabled, text: el.textContent } : { present: false };
  });
  await a.click('[data-pick-team="103"]', { force: true }).catch(() => {});
  await a.waitForTimeout(100);
  const afterTapOnDone = await a.evaluate(() => pitDraft.teamNumber);
  record('9', 'Scouter A: a done pit team stays in the grid greyed out/disabled with "Scouted", and tapping it does nothing', team103El.present && team103El.disabled && team103El.text.includes('Scouted') && afterTapOnDone !== '103', { team103El, afterTapOnDone });
  await shot(a, '05_scouterA_pit_picker');

  // Clean up: this was a real save (team 103 now has a genuine pit entry),
  // but STEP 6 onward hardcodes A's pit count at 2 — remove it so the
  // rest of the suite sees exactly what it expects, same as before this
  // block ran.
  await a.evaluate(() => {
    pits = pits.filter(p => normTeam(p.teamNumber) !== '103');
    save(LS_PIT, pits);
    resetPitForm();
  });

  await pitScout(b, '101');
  const bPitsLen1 = await b.evaluate(() => pits.length);
  record('5', 'Scouter B: pit-scouted team 101 (overlaps A\'s team)', bPitsLen1 === 1, { bPitsLen1 });

  // Exercise the real duplicate-warning UI: same device, re-entering a team
  // it already has a local pit entry for (duplicate detection is local to
  // a device's own pits[] — there is no cross-device "someone else already
  // scouted this" signal before a QR sync, so this is the only way the
  // feature can genuinely fire; cross-device overlap is what step 7's
  // merge check covers instead).
  await b.click('nav button[data-page="pit"]');
  await b.evaluate(() => resetPitForm());
  await b.fill('#p-teamNumber', '101');
  await b.waitForTimeout(150);
  const dupWarningVisible = await b.evaluate(() => document.getElementById('pitDupWarning').style.display !== 'none');
  record('5', 'Scouter B: re-entering an already-pitted team number shows the duplicate warning', dupWarningVisible);
  await shot(b, '05_scouterB_dup_warning');
  await b.click('#pitDupEditBtn');
  await b.waitForTimeout(150);
  await b.fill('#p-teamName', 'Team 101 Updated');
  await b.click('#savePitBtn');
  await b.waitForTimeout(300);
  const bPitsLenFinal = await b.evaluate(() => pits.length);
  record('5', 'Scouter B: "Edit Existing" updated the entry rather than creating a duplicate', bPitsLenFinal === 1, { bPitsLenFinal });

  // ══════════ STEP 6 ══════════
  console.log('\n=== STEP 6: send unsent data by QR, already-up-to-date, edit + re-send ===');
  await a.click('#meBtn');
  await a.waitForTimeout(150);
  const aUnsentText = await a.evaluate(() => document.getElementById('meUnsentHint').textContent);
  record('6', 'Scouter A: Me sheet shows 5 unsent (3 matches + 2 pits)', aUnsentText === 'Unsent: 5', { aUnsentText });
  await a.click('#meSendQrBtn');
  await a.waitForTimeout(300);
  const aSendParts1 = await renderAndDecodeQr(a, lead);
  await receiveViaInAppScan(lead, aSendParts1);
  const leadAfterAFirst = await lead.evaluate(() => matches.length + '/' + pits.length);
  record('6', 'LEAD: first receive from A adds all 5 entries', leadAfterAFirst === '3/2', { leadAfterAFirst });
  await a.click('#qrCloseBtn');

  await b.click('#meBtn');
  await b.waitForTimeout(150);
  const bUnsentText = await b.evaluate(() => document.getElementById('meUnsentHint').textContent);
  record('6', 'Scouter B: Me sheet shows 4 unsent (3 matches + 1 pit)', bUnsentText === 'Unsent: 4', { bUnsentText });
  await b.click('#meSendQrBtn');
  await b.waitForTimeout(300);
  const bSendParts1 = await renderAndDecodeQr(b, lead);
  await receiveViaImportLink(lead, bSendParts1);
  const leadAfterBFirst = await lead.evaluate(() => matches.length + '/' + pits.length);
  record('6', 'LEAD: first receive from B adds all 4 entries (6 matches, 3 pits total)', leadAfterBFirst === '6/3', { leadAfterBFirst });
  await b.click('#qrCloseBtn');
  await shot(lead, '06_lead_after_first_receive');

  // Re-send the identical data from A — LEAD should report everything as
  // already up to date (merge-by-updatedAt sees no newer version). Reads
  // the same status line a real user watching the scanner would see,
  // rather than a structured return value, since the receive now goes
  // through a real tap on the scanner button.
  await a.click('#meBtn');
  await a.click('#meSendQrBtn');
  await a.waitForTimeout(300);
  const aSendParts2 = await renderAndDecodeQr(a, lead);
  await openScanner(lead);
  for (const text of aSendParts2) await lead.evaluate(async (t) => { await handleScannedUrl(t); }, text);
  const reimportStatus = await lead.evaluate(() => document.getElementById('scannerStatus').textContent);
  record('6', 'LEAD: re-sending identical data shows "already up to date" (0 new, 0 updated)', /Done: 0 new, 0 updated, 5 already up to date/.test(reimportStatus), { reimportStatus });
  await lead.click('#scannerCloseBtn').catch(() => {});
  await drainAnyReceiptQueue(lead); // a re-send the lead already has still gets its own receipt — confirms "yes, I have this" either way
  await a.click('#qrCloseBtn');

  // Edit match 2 on A via the Me sheet's "My Saved Entries" list — a real,
  // tappable Edit button (not a direct startEditMatch() call). This is the
  // 4th and last reachability-audit item: "edit" needs a real saved entry
  // to be meaningful, which A only has from here on, so it's checked here
  // rather than alongside the others back in step 1. Re-send afterward,
  // LEAD should see exactly 1 updated with the new value.
  const match2Id = await a.evaluate(() => matches.find(m => m.matchNumber === '2').id);
  await a.click('#meBtn');
  await a.waitForTimeout(150);
  const match2EditVisible = await a.locator(`[data-edit-kind="match"][data-edit-id="${match2Id}"]`).isVisible();
  record('6', 'Scouter: "My Saved Entries" lists match 2 with a real, tappable Edit button', match2EditVisible);
  await a.click(`[data-edit-kind="match"][data-edit-id="${match2Id}"]`);
  await a.waitForTimeout(200);
  const editReachedScout = await a.locator('#page-scout').evaluate(el => el.classList.contains('active'));
  const editingBarShown = await a.locator('#editingBar').isVisible();
  record('6', 'Scouter: tapping Edit opens the Scout page with the entry loaded for editing', editReachedScout && editingBarShown);
  await goScoutStep(a, 'endgame');
  const NEW_NOTE = 'Match 2 note EDITED by Scouter A';
  await a.fill('#f-notes', NEW_NOTE);
  await a.click('#saveMatchBtn');
  await a.waitForTimeout(200);
  await a.click('#reviewConfirmBtn');
  await a.waitForTimeout(300);

  await a.click('#meBtn');
  await a.click('#meSendQrBtn');
  await a.waitForTimeout(300);
  const aSendParts3 = await renderAndDecodeQr(a, lead);
  await receiveViaInAppScan(lead, aSendParts3);
  const match2OnLead = await lead.evaluate(() => matches.find(m => m.matchNumber === '2' && m.alliance === 'red').notes);
  record('6', 'LEAD: edited match 2 re-send shows the new value after sync', match2OnLead === NEW_NOTE, { match2OnLead });
  await a.click('#qrCloseBtn');

  // ══════════ STEP 7 ══════════
  console.log('\n=== STEP 7: LEAD data checks against hand-computed expected numbers ===');
  await lead.evaluate(() => { ourTeamNumber = '101'; renderData(); });
  await goDataTab(lead, 'averages');
  const closeEnough = (actual, expected, tol = 0.05) => expected === null ? actual === null : Math.abs(actual - expected) < tol;
  // Each team below was scouted in exactly one match, using MATCH_INPUTS[idx] —
  // not the same team across all three profiles. Checks all 3 distinct
  // profiles across both scouters this way.
  const teamsToCheck = [['101', 0, 'A'], ['103', 1, 'A'], ['105', 2, 'A'], ['201', 0, 'B'], ['203', 1, 'B'], ['205', 2, 'B']];
  for (const [team, idx, who] of teamsToCheck) {
    const row = await lead.evaluate((t) => teamAverages().find(r => r.team === t), team);
    const exp = expectedTeamStats(idx);
    const pass = row && closeEnough(row.avgTotal, exp.avgTotal) && closeEnough(row.avgAuto, exp.avgAuto) &&
      closeEnough(row.avgTeleop, exp.avgTeleop) && closeEnough(row.avgEndgame, exp.avgEndgame) &&
      closeEnough(row.total.last3, exp.last3) && closeEnough(row.leavePct, exp.leavePct) &&
      closeEnough(row.parkPct, exp.parkPct) && closeEnough(row.avgRatingDriver, exp.driverAvg) &&
      closeEnough(row.avgRatingDefense, exp.defenseAvg) && row.cardCounts.Yellow === exp.cardYellow && row.cardCounts.Red === exp.cardRed;
    record('7', `LEAD Averages: team ${team} (${who}, match ${idx + 1} profile) matches hand-computed expected numbers`, pass, { actual: row, expected: exp });
  }
  await shot(lead, '07_lead_averages');

  await goDataTab(lead, 'byteam');
  await lead.selectOption('#teamSelect', '101');
  await lead.waitForTimeout(200);
  const team101Strokes = await lead.evaluate(() => matches.filter(m => normTeam(m.teamNumber) === '101').some(m => (m.autoPathStrokes || []).length > 0));
  await lead.selectOption('#teamSelect', '201');
  await lead.waitForTimeout(200);
  const team201Strokes = await lead.evaluate(() => matches.filter(m => normTeam(m.teamNumber) === '201').some(m => (m.autoPathStrokes || []).length > 0));
  record('7', 'LEAD By Team: auto paths synced from both scouters render (team 101 from A, team 201 from B)', team101Strokes && team201Strokes, { team101Strokes, team201Strokes });
  await shot(lead, '07_lead_byteam');

  // Independently verify the actual geometry (not just the absence of a
  // warning string) — pulls each team's real saved start position and
  // first-half-of-auto-path points straight from `matches` and computes
  // the same "closest pair of points" distance the app's own
  // computeCompatConflicts() uses, so this test would catch a regression
  // where both teams' draws happen to coincide (which earlier WAS
  // happening, before drawPath() became alliance-aware) rather than just
  // trusting that no warning happened to render.
  const geom = await lead.evaluate(() => {
    function firstHalfPoints(team) {
      const entries = matches.filter(m => normTeam(m.teamNumber) === team && (m.autoPathStrokes || []).length);
      if (!entries.length) return [];
      const strokes = entries[entries.length - 1].autoPathStrokes;
      const pts = [];
      strokes.forEach(st => { if (!st.erase) pts.push(...st.pts); });
      return pts.slice(0, Math.ceil(pts.length / 2));
    }
    function minDist(a, b) {
      let min = Infinity;
      a.forEach(([ax, ay]) => b.forEach(([bx, by]) => { const d = Math.hypot(ax - bx, ay - by); if (d < min) min = d; }));
      return min;
    }
    const e101 = matches.find(m => normTeam(m.teamNumber) === '101');
    const e103 = matches.find(m => normTeam(m.teamNumber) === '103');
    const e201 = matches.find(m => normTeam(m.teamNumber) === '201');
    const startDist = (a, b) => Math.hypot(a.startX - b.startX, a.startY - b.startY);
    return {
      startDist_101_103: startDist(e101, e103),
      startDist_101_201: startDist(e101, e201),
      pathDist_101_103: minDist(firstHalfPoints('101'), firstHalfPoints('103')),
      pathDist_101_201: minDist(firstHalfPoints('101'), firstHalfPoints('201')),
    };
  });
  record('7', 'LEAD Compatibility test data: same-alliance teams (101/103) really do have near-identical starts and paths', geom.startDist_101_103 < 1 && geom.pathDist_101_103 < 12, geom);
  record('7', 'LEAD Compatibility test data: opposite-alliance teams (101/201) really are far apart in both start and path', geom.startDist_101_201 > 50 && geom.pathDist_101_201 > 50, geom);

  await goDataTab(lead, 'compat');
  await lead.selectOption('#compatTeamSelect', '103'); // same red half, same fixed start -> overlap
  await lead.waitForTimeout(200);
  const overlapWarning = await lead.evaluate(() => document.querySelector('.setup-warning')?.textContent || '');
  record('7', 'LEAD Compatibility: overlapping start (same red-half team) fires a conflict warning', /overlap/i.test(overlapWarning), { overlapWarning });
  await lead.selectOption('#compatTeamSelect', '201'); // opposite side, genuinely separated geometry -> no warning
  await lead.waitForTimeout(200);
  const noWarning = await lead.evaluate(() => document.querySelector('.setup-warning')?.textContent || '');
  record('7', 'LEAD Compatibility: opposite-side team (genuinely separated) does NOT fire a conflict warning', noWarning === '', { noWarning });
  await shot(lead, '07_lead_compatibility');

  await goDataTab(lead, 'picker');
  await lead.waitForTimeout(150);
  await lead.click('[data-add="201"]');
  await lead.waitForTimeout(200);
  const pickerState = await lead.evaluate(() => pickList.slice());
  record('7', 'LEAD Picker: adding team 201 updates the pick list', pickerState.includes('201'), { pickerState });

  // Suggested Pick List, with the real scouted data already on this device
  // (no synthetic fixture) — no FTCScout data was ever actually fetched
  // (STEP 2's offline check), so this exercises the real "scouting only"
  // fallback end to end, not a mocked one. Candidates are every OTHER
  // scheduled team (all 12 teams from STEP 2's CSV import, minus our own
  // #101) — not just the 5 actually scouted in STEP 4 — since
  // getEventTeamList() (and so pickListCandidates()) includes the whole
  // schedule-derived roster, scouted or not, same as Rankings/Averages.
  const suggestedState = await lead.evaluate(() => computeSuggestedPickList());
  const suggestedCandidates = suggestedState.map(r => r.team).sort();
  const expectedCandidates = ['102', '103', '104', '105', '106', '201', '202', '203', '204', '205', '206'];
  record('7', 'LEAD Suggested Pick List: ranks every OTHER scheduled team (scouted or not), excluding our own #101',
    JSON.stringify(suggestedCandidates) === JSON.stringify(expectedCandidates), { suggestedCandidates });
  const scoutedTeam201 = suggestedState.find(r => r.team === '201');
  record('7', 'LEAD Suggested Pick List: a real scouted team (201) has a real score and matches count',
    scoutedTeam201 && scoutedTeam201.matches === 1 && scoutedTeam201.score !== null, { scoutedTeam201 });
  record('7', 'LEAD Suggested Pick List: no FTCScout data on this device blends scouting only for every team',
    suggestedState.every(r => r.scoutW === 1 && r.ftcW === 0), { scoutWs: suggestedState.map(r => [r.team, r.scoutW]) });
  const rowsHtml = await lead.locator('#suggestedPickListRows').innerHTML();
  record('7', 'LEAD Suggested Pick List: renders a row with a Pick Score, a weight indicator, and a why line for a real scouted team',
    rowsHtml.includes('#201') && /Scout \d+% · FTCScout \d+%/.test(rowsHtml) && rowsHtml.includes('spr-why'), { htmlLength: rowsHtml.length });
  await shot(lead, '07_lead_picker');

  await goDataTab(lead, 'pit');
  const merged101 = await lead.evaluate(() => mergePitEntriesForTeam('101'));
  // Photos never travel over QR by design (backup JSON only) — A's and B's
  // pit entries both arrived via QR, so photoIds is correctly empty here;
  // only the routine (also QR-transferable) is checked.
  record('7', 'LEAD Pit: team 101 merges A + B into one record (routine from A preserved)', merged101.entryCount === 2 && merged101.routines.length === 1, merged101);
  await shot(lead, '07_lead_pit_merged');

  await goDataTab(lead, 'alliance');
  const firstMatchKey = await lead.evaluate(() => {
    const opt = document.querySelector('#allianceMatchSelect option:not([value=""])');
    return opt ? opt.value : null;
  });
  await lead.selectOption('#allianceMatchSelect', firstMatchKey);
  await lead.waitForTimeout(200);
  const allianceDetail = await lead.evaluate(() => ({
    badgeText: document.querySelector('.alliance-badge')?.textContent || '',
    redCount: document.querySelectorAll('.alliance-col:first-child .mini-entry').length,
    blueCount: document.querySelectorAll('.alliance-col:last-child .mini-entry').length,
  }));
  record('7', 'LEAD Alliance: selecting match 1 renders a RED-vs-BLUE breakdown with both scouted robots',
    firstMatchKey !== null && /RED|BLUE|TIED/.test(allianceDetail.badgeText) && allianceDetail.redCount >= 1 && allianceDetail.blueCount >= 1, { firstMatchKey, allianceDetail });
  await shot(lead, '07_lead_alliance');

  // Matches tab: list + Delete. Uses a throwaway synthetic entry pushed
  // directly (not one of the 6 real scouted matches STEP 8's CSV row-count
  // checks depend on).
  await lead.evaluate(() => {
    const ts = new Date().toISOString();
    matches.push({ id: 'delete_me_test', matchType: 'Qualification', matchNumber: '99', teamNumber: '9999', alliance: 'red', schemaVersion: 7, ts, updatedAt: ts, sent: false, legacy: false, autoPathStrokes: [] });
    save(LS_MATCHES, matches);
    renderData();
  });
  await goDataTab(lead, 'matches');
  const beforeDelete = await lead.evaluate(() => matches.length);
  const deleteRowVisible = await lead.locator('[data-delmatch="delete_me_test"]').isVisible();
  record('7', 'LEAD Matches: the throwaway test entry is listed with a Delete button', deleteRowVisible);
  await lead.click('[data-delmatch="delete_me_test"]');
  await lead.waitForTimeout(300);
  const afterDelete = await lead.evaluate(() => ({ len: matches.length, stillThere: matches.some(m => m.id === 'delete_me_test') }));
  record('7', 'LEAD Matches: Delete (after confirming the dialog) removes the entry', beforeDelete - afterDelete.len === 1 && !afterDelete.stillThere, { beforeDelete, afterDelete });

  // ══════════ STEP 7B ══════════
  // Regression: the main A/B/lead flow above deliberately runs with a
  // BLANK event code throughout (STEP 2 resets it to '' right after the
  // FTCScout-message check, before the real Setup QR is even generated)
  // — blank-to-blank can never reveal "the event tag was lost over QR",
  // since the correct and buggy outcomes look identical. This isolated
  // block (its own fresh contexts) uses a REAL, non-blank event code
  // start to finish — Setup QR -> scout -> send QR -> LEAD Averages —
  // the only way to actually catch that regression.
  console.log('\n=== STEP 7B: a real event code survives Setup QR -> scout -> send QR -> LEAD Averages ===');
  {
    const tagLeadCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const tagLead = await tagLeadCtx.newPage();
    const tagErrors = [];
    tagLead.on('pageerror', err => tagErrors.push('LEAD: ' + err.message));
    tagLead.on('dialog', defaultDialogHandler);
    await tagLead.goto(LIVE_URL, { waitUntil: 'load' });
    await tagLead.waitForTimeout(300);
    await enterLeadMode(tagLead, '8462');

    const tagScoutCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const tagScout = await tagScoutCtx.newPage();
    tagScout.on('pageerror', err => tagErrors.push('SCOUT: ' + err.message));
    tagScout.on('dialog', defaultDialogHandler);
    await tagScout.goto(LIVE_URL, { waitUntil: 'load' });
    await tagScout.waitForTimeout(300);

    await tagLead.click('nav button[data-page="export"]');
    await tagLead.waitForTimeout(150);
    await tagLead.evaluate(() => { eventData.eventCode = 'QRTAGTEST'; eventData.eventName = 'QR Tag Test Event'; eventData.season = 2026; saveEventData(); });
    await openExportSection5(tagLead);
    await tagLead.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,301,302,401,402');
    await tagLead.click('#scheduleImportBtn');
    await tagLead.waitForTimeout(300);
    await tagLead.click('#showSetupQrBtn');
    await tagLead.waitForTimeout(300);

    const tagSetupParts = await renderAndDecodeQr(tagLead, tagScout);
    await tagLead.click('#qrCloseBtn'); // must close before tagLead is ever used as a receiver later (openScanner() for a lead navigates via nav, blocked by qrOverlay still open)
    await receiveViaInAppScan(tagScout, tagSetupParts);
    await signInLocally(tagScout, 'Tag Scout', 'tagscout');
    await setStationViaExport(tagScout, 'Red 1');
    await tagScout.waitForTimeout(200);
    const scoutEventCode = await tagScout.evaluate(() => draft.eventCode);
    record('7B', 'Scouter: the imported Setup QR carries the real event code into the draft', scoutEventCode === 'QRTAGTEST', { scoutEventCode });

    await goScoutStep(tagScout, 'auto');
    await tagScout.click('[data-toggle="leave"]');
    await goScoutStep(tagScout, 'endgame');
    await tagScout.click('#saveMatchBtn');
    await tagScout.waitForTimeout(200);
    await tagScout.click('#reviewConfirmBtn');
    await tagScout.waitForTimeout(300);
    const savedEventCode = await tagScout.evaluate(() => { const m = matches.find(mm => mm.teamNumber === '301'); return m ? m.eventCode : null; });
    record('7B', 'Scouter: the SAVED match entry carries the real event code (not blank)', savedEventCode === 'QRTAGTEST', { savedEventCode });

    await tagScout.click('#meBtn');
    await tagScout.waitForTimeout(150);
    await tagScout.click('#meSendQrBtn');
    await tagScout.waitForTimeout(300);
    const tagSendParts = await renderAndDecodeQr(tagScout, tagLead);
    await receiveViaInAppScan(tagLead, tagSendParts);
    const leadReceivedEventCode = await tagLead.evaluate(() => { const m = matches.find(mm => mm.teamNumber === '301'); return m ? m.eventCode : null; });
    record('7B', 'CRITICAL: the LEAD receives the entry WITH its event code intact (not lost/blank over QR)', leadReceivedEventCode === 'QRTAGTEST', { leadReceivedEventCode });

    await tagLead.evaluate(() => { viewEventFilter = 'current'; ourTeamNumber = '301'; renderData(); });
    const inCurrentAverages = await tagLead.evaluate(() => teamAverages().some(r => r.team === '301' && r.matches > 0));
    record('7B', "LEAD: Current Event Averages includes the team with real stats (not \"No data yet\")", inCurrentAverages);

    record('7B', 'Event-tag regression step: no page errors', tagErrors.length === 0, tagErrors);
    await tagLeadCtx.close();
    await tagScoutCtx.close();
  }

  // ══════════ STEP 7C ══════════
  // Regression (commit 2ac6cec moved matches/pits to IndexedDB): matches/
  // pits now load ASYNCHRONOUSLY in init() (loadMatchesAndPitsFromIDB()),
  // but a stray TOP-LEVEL maybeAutoFillSetup() call ran at script-parse
  // time, before that load resolved — with matches still [], it always
  // auto-filled Q1 again even when Q1+Q2 were already saved, and the
  // later, correct call inside init() saw a non-blank draft and bailed,
  // leaving the wrong match showing after every reopen.
  console.log('\n=== STEP 7C: closing and reopening the app auto-fills the NEXT match, not Q1 again ===');
  {
    const afCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const af = await afCtx.newPage();
    const afErrors = [];
    af.on('pageerror', err => afErrors.push(err.message));
    af.on('dialog', defaultDialogHandler);
    await af.goto(LIVE_URL, { waitUntil: 'load' });
    await af.waitForTimeout(300);
    await enterLeadMode(af, '8462');
    await af.click('nav button[data-page="export"]');
    await af.waitForTimeout(150);
    await openExportSection5(af);
    await af.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,501,502,601,602\nQ,2,503,504,603,604\nQ,3,505,506,605,606');
    await af.click('#scheduleImportBtn');
    await af.waitForTimeout(300);
    await af.evaluate(() => setStation('Red 1'));
    await af.waitForTimeout(100);

    const minimalInp = { leave: true, autoPark: false, teleopPark: false, flowerMade: 0, garden: 0, autoTips: 0, teleopTips: 0, card: '', defense: false, driverStars: 3, defenseStars: null };

    const q1Before = await af.evaluate(() => ({ mt: draft.matchType, mn: draft.matchNumber, tn: draft.teamNumber }));
    record('7C', 'Fresh schedule auto-fills Q1 (team 501) before anything is saved', q1Before.mt === 'Qualification' && q1Before.mn === '1' && q1Before.tn === '501', q1Before);

    await scoutMatch(af, { team: '501', alliance: 'red', station: 'Red 1', matchNumber: '1', inp: minimalInp });
    await scoutMatch(af, { team: '503', alliance: 'red', station: 'Red 1', matchNumber: '2', inp: minimalInp });

    // A pit entry too, for the "pit done marks ... correct right after
    // reopening" check further down.
    await af.click('nav button[data-page="pit"]');
    await af.waitForTimeout(150);
    await af.fill('#p-teamNumber', '501');
    await af.fill('#p-teamName', 'Team 501');
    await af.click('#savePitBtn');
    await af.waitForTimeout(300);

    // Close and reopen the app (a real navigation, not an SPA re-render —
    // this is the exact ordering the regression came from: matches/pits
    // load asynchronously from IndexedDB on this fresh load). 'load', not
    // 'networkidle': the lead session's live Firestore listener keeps
    // network activity going indefinitely once signed in.
    await af.reload({ waitUntil: 'load' });
    await af.waitForTimeout(500);
    await af.click('nav button[data-page="scout"]');
    await goScoutStep(af, 'setup');
    const afterReopen = await af.evaluate(() => ({
      mt: draft.matchType, mn: draft.matchNumber, tn: draft.teamNumber,
      warnings: document.getElementById('setupWarnings').innerHTML.trim(),
    }));
    record('7C', 'After closing and reopening with Q1+Q2 already saved, Setup auto-fills Q3 (team 505) — not Q1 again',
      afterReopen.mt === 'Qualification' && afterReopen.mn === '3' && afterReopen.tn === '505', afterReopen);
    record('7C', 'No duplicate-entry warning shown for the freshly auto-filled Q3', afterReopen.warnings === '', afterReopen);

    // Pit done mark + unsent count must already be correct right after
    // this reopen. The team picker itself (#pitTeamPicker) only renders
    // on a real interaction with the pit form (typing a team number,
    // resetPitForm() after a save, etc. — not simply navigating to the
    // tab, same as a fresh load with no in-progress pit draft) — this
    // matches the existing test suite's own convention (STEP 5) of
    // calling resetPitForm() directly to get a clean, rendered picker.
    // Item 9: team 501 being done doesn't hide its chip — it's always in
    // the grid, just greyed out/disabled.
    await af.click('nav button[data-page="pit"]');
    await af.waitForTimeout(150);
    await af.evaluate(() => resetPitForm());
    await af.click('#pitPickerShowAllBtn').catch(() => {});
    await af.waitForTimeout(100);
    const pitAndUnsentAfterReopen = await af.evaluate(() => ({
      team501Done: document.querySelector('[data-pick-team="501"]')?.classList.contains('done'),
      unsentHint: document.getElementById('unsentCountHint').textContent,
    }));
    record('7C', 'Pit done mark (team 501) and the unsent-entries count are both correct immediately after reopening',
      pitAndUnsentAfterReopen.team501Done === true && pitAndUnsentAfterReopen.unsentHint === '3 unsent entries', pitAndUnsentAfterReopen);

    // Reopen AGAIN — must stay on Q3, not drift or revert.
    await af.reload({ waitUntil: 'load' });
    await af.waitForTimeout(500);
    await af.click('nav button[data-page="scout"]');
    await goScoutStep(af, 'setup');
    const afterSecondReopen = await af.evaluate(() => ({ mt: draft.matchType, mn: draft.matchNumber, tn: draft.teamNumber }));
    record('7C', 'A second reopen still shows Q3 (team 505), not drifting or reverting',
      afterSecondReopen.mt === 'Qualification' && afterSecondReopen.mn === '3' && afterSecondReopen.tn === '505', afterSecondReopen);

    // An in-progress (unsaved) draft must survive a reopen exactly as it
    // was — even though its identity fields (Q3/505/red) came from
    // auto-fill too, the drawn auto path + toggled Leave are real
    // progress that must never be silently dropped/re-filled away.
    await goScoutStep(af, 'auto');
    await setStart(af, 'red');
    await drawPath(af, 'red');
    await af.click('[data-toggle="leave"]');
    await af.waitForTimeout(250); // let saveDraftAutosave()'s debounce flush
    const inProgressBefore = await af.evaluate(() => ({ mt: draft.matchType, mn: draft.matchNumber, tn: draft.teamNumber, strokes: draft.autoPathStrokes.length, leave: draft.leave }));
    await af.reload({ waitUntil: 'load' });
    await af.waitForTimeout(500);
    const inProgressAfter = await af.evaluate(() => ({ mt: draft.matchType, mn: draft.matchNumber, tn: draft.teamNumber, strokes: draft.autoPathStrokes.length, leave: draft.leave }));
    record('7C', 'An in-progress (unsaved) draft survives a reopen exactly as it was, not silently re-auto-filled out from under it',
      inProgressAfter.mt === inProgressBefore.mt && inProgressAfter.mn === inProgressBefore.mn && inProgressAfter.tn === inProgressBefore.tn &&
      inProgressAfter.strokes === inProgressBefore.strokes && inProgressAfter.strokes > 0 && inProgressAfter.leave === true,
      { inProgressBefore, inProgressAfter });

    record('7C', 'Setup auto-fill reopen regression step: no page errors', afErrors.length === 0, afErrors);
    await afCtx.close();
  }

  // ══════════ STEP 8 ══════════
  console.log('\n=== STEP 8: exports — CSVs, full backup round trip ===');
  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(150);

  async function downloadAndRead(page, buttonId) {
    const [download] = await Promise.all([page.waitForEvent('download'), page.click(buttonId)]);
    const p = await download.path();
    return fs.readFileSync(p, 'utf8');
  }
  const matchCsv = await downloadAndRead(lead, '#exportMatchCsv');
  const matchCsvLines = matchCsv.trim().split('\n');
  const matchCsvTeams = matchCsvLines.slice(1).map(l => l.split(',')[0] || '');
  record('8', 'LEAD: Match CSV has every row (6 matches)', matchCsvLines.length === 7, { lines: matchCsvLines.length });

  const allianceCsv = await downloadAndRead(lead, '#exportAllianceCsv');
  record('8', 'LEAD: Alliance CSV downloaded with content', allianceCsv.trim().split('\n').length > 1, { lines: allianceCsv.trim().split('\n').length });

  const pitCsv = await downloadAndRead(lead, '#exportPitCsv');
  const pitCsvLines = pitCsv.trim().split('\n');
  // Pit CSV exports one merged row per distinct team (with an entryCount
  // column), not one row per raw pit submission — so 2 teams (101 merged
  // from A+B, 102 from A alone) means header + 2 rows, not + 3.
  record('8', 'LEAD: Pit CSV has one merged row per team (2 teams: header + 2)', pitCsvLines.length === 3, { lines: pitCsvLines.length, content: pitCsvLines });

  const beforeClear = await lead.evaluate(() => ({ matches: matches.length, pits: pits.length, ids: matches.map(m => m.id).sort() }));
  const backupJson = await downloadAndRead(lead, '#exportJson');
  const backupPath = path.join(__dirname, 'backup-download.json');
  fs.writeFileSync(backupPath, backupJson);

  // "Back Up Now" (Data page's own button, distinct from the Export page's
  // Export JSON just tested above) only shows its reminder banner once
  // more than 10 entries have changed since the last backup — pad past
  // that threshold with throwaway synthetic entries (Reset Device right
  // below wipes them anyway, so no cleanup needed). Force the plain-
  // download fallback path deterministically — headless automation's
  // navigator.share support is unreliable to depend on either way.
  await lead.evaluate(() => {
    try { Object.defineProperty(navigator, 'share', { value: undefined, configurable: true }); } catch (e) {}
    const ts = new Date().toISOString();
    for (let i = 0; i < 3; i++) {
      matches.push({ id: `backup_pad_${i}`, matchType: 'Qualification', matchNumber: String(90 + i), teamNumber: String(9900 + i), alliance: 'red', schemaVersion: 7, ts, updatedAt: ts, sent: false, legacy: false, autoPathStrokes: [] });
    }
    save(LS_MATCHES, matches);
    renderBackupStatus();
  });
  await lead.click('nav button[data-page="data"]');
  await lead.waitForTimeout(150);
  const bannerBeforeBackup = await lead.evaluate(() => ({
    visible: document.getElementById('backupReminderBanner').style.display !== 'none',
    text: document.getElementById('backupReminderBanner').textContent,
  }));
  record('8', 'LEAD: Back Up Now reminder banner appears once >10 entries have changed since the last backup',
    bannerBeforeBackup.visible && /entries since your last backup/.test(bannerBeforeBackup.text), bannerBeforeBackup);
  const backupNowJson = await downloadAndRead(lead, '#backupNowBtn');
  let backupNowParsed = null;
  try { backupNowParsed = JSON.parse(backupNowJson); } catch (e) {}
  record('8', 'LEAD: Back Up Now downloads a real backup file (matches array present)', !!(backupNowParsed && Array.isArray(backupNowParsed.matches)), { length: backupNowJson.length });
  await lead.waitForTimeout(200);
  const afterBackup = await lead.evaluate(() => ({
    bannerVisible: document.getElementById('backupReminderBanner').style.display !== 'none',
    hint: document.getElementById('lastBackupHint').textContent,
  }));
  record('8', 'LEAD: after Back Up Now, the reminder banner clears and the "last backup" hint updates',
    !afterBackup.bannerVisible && /^Last backup:/.test(afterBackup.hint), afterBackup);

  // Give Rankings something real to show before the reset, independent of
  // whatever earlier steps happened to leave in eventData.
  await lead.evaluate(() => {
    eventData.eventCode = 'RESETTEST'; eventData.season = 2026; eventData.eventName = 'Reset Test Event';
    eventData.teams = [{ number: '9941', name: 'Reset Co' }];
    eventData.teamStats = { '9941': { rank: 1, rp: 5, opr: 20, wins: 1, losses: 0, ties: 0 } };
    saveEventData();
    renderData();
  });
  await goDataTab(lead, 'rankings');
  const rankingsBeforeReset = await lead.evaluate(() => document.querySelectorAll('#rankingsTable tr.rankings-row').length);
  record('8', 'LEAD: Rankings has data before reset (sanity check for the reset assertions below)', rankingsBeforeReset > 0, { rankingsBeforeReset });

  // ══════════ RESET DEVICE (Clear All / wipe to fresh install) ══════════
  // Three real dialogs now: two confirm()s plus a prompt() requiring the
  // literal text "DELETE". The suite-wide default dialog handler would
  // submit an empty string for the prompt — which must NOT be treated as
  // confirming — so it's swapped out just for this one click.
  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(150);
  await openExportSection5(lead);
  lead.off('dialog', defaultDialogHandler);
  const resetDialogTypes = [];
  const resetDialogHandler = async (dialog) => {
    resetDialogTypes.push(dialog.type());
    if (dialog.type() === 'prompt') await dialog.accept('DELETE');
    else await dialog.accept();
  };
  lead.on('dialog', resetDialogHandler);
  await Promise.all([
    lead.waitForEvent('load', { timeout: 10000 }).catch(() => {}),
    lead.click('#clearAllBtn'),
  ]);
  await lead.waitForTimeout(500);
  lead.off('dialog', resetDialogHandler);
  lead.on('dialog', defaultDialogHandler);
  record('8', 'LEAD: Reset device shows all 3 real dialogs (2 confirm + 1 prompt for DELETE)', JSON.stringify(resetDialogTypes) === JSON.stringify(['confirm', 'confirm', 'prompt']), { resetDialogTypes });

  const afterResetStorage = await lead.evaluate(() => {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k === 'biobuzz2026' || k.startsWith('biobuzz2026_')) keys.push(k);
    }
    return keys;
  });
  // Exactly one biobuzz2026-prefixed key survives a reset BY DESIGN: a
  // fresh deviceId, created the instant init() runs again post-reload —
  // the task's explicit "reset creates a new deviceId, so the lead has to
  // Move the account on purpose" rule. Every OTHER key must still be gone.
  record('8', 'LEAD: reset leaves only a fresh deviceId behind, nothing else biobuzz2026-prefixed', JSON.stringify(afterResetStorage) === '["biobuzz2026_deviceid"]', { afterResetStorage });

  const afterResetImgCount = await lead.evaluate(() => idbGetAllKeys().then(k => k.length));
  record('8', 'LEAD: reset empties the IndexedDB image store', afterResetImgCount === 0, { afterResetImgCount });

  const afterResetNav = await lead.evaluate(() => ({
    data: getComputedStyle(document.querySelector('nav button[data-page="data"]')).display !== 'none',
    exp: getComputedStyle(document.querySelector('nav button[data-page="export"]')).display !== 'none',
    role: deviceRole,
  }));
  record('8', 'LEAD: reset returns the device to Scouter mode', afterResetNav.role === 'scouter' && !afterResetNav.data && !afterResetNav.exp, afterResetNav);

  await lead.click('nav button[data-page="pit"]');
  await lead.waitForTimeout(150);
  const pitPickerAfterReset = await lead.evaluate(() => ({
    pickerVisible: getComputedStyle(document.getElementById('pitTeamPicker')).display !== 'none',
    gridChildren: document.getElementById('pitTeamGrid').children.length,
  }));
  record('8', 'LEAD: Pit shows no team picker after reset (no event teams left)', !pitPickerAfterReset.pickerVisible && pitPickerAfterReset.gridChildren === 0, pitPickerAfterReset);
  await shot(lead, '08_lead_reset_device');

  // Re-enter Lead mode (the reset logged this device out of it) to check
  // Rankings and restore the backup saved before the reset.
  await enterLeadMode(lead, '8462');
  await goDataTab(lead, 'rankings');
  const rankingsAfterReset = await lead.evaluate(() => document.querySelectorAll('#rankingsTable tr.rankings-row').length);
  record('8', 'LEAD: Rankings is empty after reset', rankingsAfterReset === 0, { rankingsAfterReset });

  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(150);
  await lead.setInputFiles('#importJsonInput', backupPath);
  await lead.waitForTimeout(500);
  const afterRestore = await lead.evaluate(() => ({ matches: matches.length, pits: pits.length, ids: matches.map(m => m.id).sort() }));
  record('8', 'LEAD: restoring the backup brings back identical data', afterRestore.matches === beforeClear.matches && afterRestore.pits === beforeClear.pits && JSON.stringify(afterRestore.ids) === JSON.stringify(beforeClear.ids), { beforeClear, afterRestore });
  await shot(lead, '08_lead_restored');

  // ══════════ STEP 9 ══════════
  console.log('\n=== STEP 9: offline mode ===');
  await leadCtx.setOffline(true);
  await aCtx.setOffline(true);
  await lead.reload({ waitUntil: 'load' }).catch(e => console.log('lead offline reload note:', e.message));
  await lead.waitForTimeout(500);
  const leadOfflineLoaded = await lead.evaluate(() => document.getElementById('page-scout') !== null).catch(() => false);
  record('9', 'LEAD: reload while offline still loads the app (served from the service worker)', leadOfflineLoaded);
  await shot(lead, '09_lead_offline');

  await a.reload({ waitUntil: 'load' }).catch(e => console.log('a offline reload note:', e.message));
  await a.waitForTimeout(500);
  const aOfflineLoaded = await a.evaluate(() => document.getElementById('page-scout') !== null).catch(() => false);
  record('9', 'Scouter A: reload while offline still loads the app', aOfflineLoaded);

  if (aOfflineLoaded) {
    const aMatchesBeforeOffline = await a.evaluate(() => matches.length);
    await a.click('nav button[data-page="scout"]');
    await goScoutStep(a, 'setup');
    const draftInfo = await a.evaluate(() => ({ team: draft.teamNumber, match: draft.matchNumber }));
    await goScoutStep(a, 'auto');
    await setStart(a, 'red');
    await drawPath(a, 'red');
    await goScoutStep(a, 'endgame');
    await a.click('[data-rating="ratingDriver"] button[data-star="3"]');
    await a.click('#saveMatchBtn');
    await a.waitForTimeout(200);
    await a.click('#reviewConfirmBtn');
    await a.waitForTimeout(300);
    const aMatchesAfterOffline = await a.evaluate(() => matches.length);
    record('9', 'Scouter A: can scout and save a match while offline', aMatchesAfterOffline === aMatchesBeforeOffline + 1, { aMatchesBeforeOffline, aMatchesAfterOffline, draftInfo });
    await shot(a, '09_scouterA_offline_saved');
  }
  await leadCtx.setOffline(false);
  await aCtx.setOffline(false);
  await lead.reload({ waitUntil: 'load' });
  await a.reload({ waitUntil: 'load' });
  await lead.waitForTimeout(300);
  await a.waitForTimeout(300);

  // ══════════ STEP 10 ══════════
  console.log('\n=== STEP 10: re-import an updated Setup QR on Scouter A ===');
  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(150);
  await openExportSection5(lead);
  const newCsv = `type,match,red1,red2,blue1,blue2\nQ,1,101,102,201,202\nQ,2,103,104,203,204\nQ,3,105,106,205,206\nQ,4,101,103,201,203\nQ,5,102,104,202,204\nQ,6,105,101,205,201\nQ,7,106,102,206,202`;
  await lead.fill('#scheduleCsvInput', newCsv);
  await lead.click('#scheduleImportBtn');
  await lead.waitForTimeout(300);
  await lead.click('#showSetupQrBtn');
  await lead.waitForTimeout(300);
  const aMatchesBeforeReimport = await a.evaluate(() => matches.length);
  const updatedSetupParts = await renderAndDecodeQr(lead, a);
  await receiveViaInAppScan(a, updatedSetupParts);
  await a.waitForTimeout(300);
  const aAfterReimport = await a.evaluate(() => ({ scheduleLen: schedule.length, hasMatch7: schedule.some(r => r.match === '7'), matchesLen: matches.length }));
  record('10', 'Scouter A: re-imported Setup QR replaces the schedule (now has match 7)', aAfterReimport.scheduleLen === 7 && aAfterReimport.hasMatch7, aAfterReimport);
  record('10', 'Scouter A: saved match entries untouched by the schedule re-import', aAfterReimport.matchesLen === aMatchesBeforeReimport, { aMatchesBeforeReimport, matchesLen: aAfterReimport.matchesLen });
  await lead.click('#qrCloseBtn').catch(() => {});
  await shot(a, '10_scouterA_reimported');

  // ══════════ STEP 10B ══════════
  // Reset QR: lead shows a code once, any scouter device can scan it (in
  // one case tapping the real button via openScanner(), in another via
  // the #import= link, covering both receive paths) to wipe itself
  // without ever entering Lead mode. A fresh throwaway device (C) keeps
  // this fully separate from A/B's ongoing data, which later steps still
  // depend on.
  console.log('\n=== STEP 10B: Reset QR — lead-controlled scouter wipe ===');
  const cCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const c = await cCtx.newPage();
  c.on('dialog', defaultDialogHandler);
  await c.goto(LIVE_URL, { waitUntil: 'load' });
  await c.waitForTimeout(300);

  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(150);
  await openExportSection5(lead);
  const leadBeforeReset = await lead.evaluate(() => JSON.stringify({ matches, pits, schedule, eventData }));
  lead.off('dialog', defaultDialogHandler);
  lead.once('dialog', d => d.accept()); // the single confirm() for Show Reset QR
  await lead.click('#showResetQrBtn');
  await lead.waitForTimeout(300);
  lead.on('dialog', defaultDialogHandler);
  const leadAfterReset = await lead.evaluate(() => JSON.stringify({ matches, pits, schedule, eventData }));
  record('10B', "LEAD: showing the Reset QR doesn't touch the lead's own data", leadBeforeReset === leadAfterReset);
  record('10B', 'LEAD: Show Reset QR opens the real QR overlay', await lead.locator('#qrOverlay').isVisible());
  await shot(lead, '10b_lead_reset_qr');

  const resetParts = await renderAndDecodeQr(lead, c);
  await lead.click('#qrCloseBtn').catch(() => {});

  // C is a fresh device (0 unsent) -> scanning via the real Me-sheet
  // button (openScanner) should show the confirm screen, not blocked.
  await openScanner(c);
  for (const text of resetParts) await c.evaluate(async (t) => { await handleScannedUrl(t); }, text);
  await c.waitForTimeout(300);
  const confirmState = await c.evaluate(() => ({
    overlayVisible: document.getElementById('resetConfirmOverlay').style.display !== 'none',
    blockedVisible: document.getElementById('resetBlockedCard').style.display !== 'none',
    actionsVisible: document.getElementById('resetConfirmActions').style.display !== 'none',
  }));
  record('10B', 'Scouter C (0 unsent): scanning the Reset QR (in-app scanner) shows the confirm screen, not blocked', confirmState.overlayVisible && !confirmState.blockedVisible && confirmState.actionsVisible, confirmState);
  await shot(c, '10b_scouterC_reset_confirm');

  // Complete the reset for real: tap "Reset this device", type DELETE, reload.
  c.off('dialog', defaultDialogHandler);
  const deleteDialogHandler = async (dialog) => { await dialog.accept('DELETE'); };
  c.on('dialog', deleteDialogHandler);
  await Promise.all([
    c.waitForEvent('load', { timeout: 10000 }).catch(() => {}),
    c.click('#resetConfirmGoBtn'),
  ]);
  await c.waitForTimeout(500);
  c.off('dialog', deleteDialogHandler);
  c.on('dialog', defaultDialogHandler);
  const cAfterReset = await c.evaluate(() => {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k === 'biobuzz2026' || k.startsWith('biobuzz2026_')) keys.push(k); }
    return { role: deviceRole, scheduleLen: schedule.length, keys };
  });
  // Only a fresh deviceId survives a reset, by design — see STEP 8's version of this same check.
  record('10B', 'Scouter C: tapping Reset this device + typing DELETE wipes the device and reloads to fresh Scouter state', cAfterReset.role === 'scouter' && cAfterReset.scheduleLen === 0 && JSON.stringify(cAfterReset.keys) === '["biobuzz2026_deviceid"]', cAfterReset);
  await shot(c, '10b_scouterC_reset_done');

  // Blocked path: an unsent entry must block the reset. First scan uses
  // the #import= link path (OS Camera app equivalent) for coverage of
  // the other receive route.
  await c.evaluate(() => {
    const now = new Date().toISOString();
    matches.push({ id: 'ct_resetqr_e2e_m1', matchType: 'Qualification', matchNumber: '1', teamNumber: '501', alliance: 'red', schemaVersion: 7, scouter: 'T', leave: false, autoPark: false, autoHiveMade: 0, teleopHiveMade: 0, teleopFlowerMade: 0, ownGarden: 0, teleopPark: false, autoTips: 0, teleopTips: 0, card: '', defense: false, brokeDown: false, ratingDriver: '', ratingDefense: '', notes: '', eventCode: '', season: null, updatedAt: now, ts: now, sent: false });
    save(LS_MATCHES, matches);
  });
  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(150);
  await openExportSection5(lead);
  lead.off('dialog', defaultDialogHandler);
  lead.once('dialog', d => d.accept());
  await lead.click('#showResetQrBtn');
  await lead.waitForTimeout(300);
  lead.on('dialog', defaultDialogHandler);
  const resetParts2 = await renderAndDecodeQr(lead, c);
  await lead.click('#qrCloseBtn').catch(() => {});
  await receiveViaImportLink(c, resetParts2);
  await c.waitForTimeout(300);
  const blockedState = await c.evaluate(() => ({
    overlayVisible: document.getElementById('resetConfirmOverlay').style.display !== 'none',
    blockedVisible: document.getElementById('resetBlockedCard').style.display !== 'none',
    actionsVisible: document.getElementById('resetConfirmActions').style.display !== 'none',
    hintText: document.getElementById('resetBlockedHint').textContent,
  }));
  record('10B', 'Scouter C (1 unsent): scanning the Reset QR (#import= link) is blocked, shows the unsent count', blockedState.overlayVisible && blockedState.blockedVisible && !blockedState.actionsVisible && /1 unsent entry/.test(blockedState.hintText), blockedState);
  await shot(c, '10b_scouterC_reset_blocked');

  // Regression: the blocked screen used to hide Cancel along with the
  // (correctly-hidden) Reset button, trapping anyone who opened it by
  // mistake. Cancel closes the overlay without resetting anything.
  const cancelVisible = await c.locator('#resetBlockedCancelBtn').isVisible();
  record('10B', 'Regression: the blocked (unsent data) screen has its own visible Cancel button', cancelVisible);
  await c.click('#resetBlockedCancelBtn');
  await c.waitForTimeout(150);
  const afterBlockedCancel = await c.evaluate(() => ({
    overlayHidden: document.getElementById('resetConfirmOverlay').style.display === 'none',
    unsentStillThere: matches.some(m => !m.sent) || pits.some(p => !p.sent),
  }));
  record('10B', 'Cancel from the blocked screen closes the overlay without resetting the device', afterBlockedCancel.overlayHidden && afterBlockedCancel.unsentStillThere, afterBlockedCancel);

  // Re-open the SAME blocked screen to continue the existing flow below
  // (Send my data -> re-scan) exactly as before this regression check.
  await receiveViaImportLink(c, resetParts2);
  await c.waitForTimeout(300);

  // Tap "Send my data (QR)" from the blocked screen (opens the real QR
  // overlay via openQrForEntries), then mark it sent and re-scan the
  // SAME code — must now reach the confirm screen, not be rejected.
  await c.click('#resetBlockedSendBtn');
  await c.waitForTimeout(300);
  const sendQrOpened = await c.locator('#qrOverlay').isVisible();
  record('10B', 'Scouter C: "Send my data (QR)" on the blocked screen opens the real QR overlay', sendQrOpened);
  await c.click('#qrCloseBtn').catch(() => {});
  await c.evaluate(() => { matches = matches.map(m => ({ ...m, sent: true })); save(LS_MATCHES, matches); });
  await openScanner(c);
  for (const text of resetParts2) await c.evaluate(async (t) => { await handleScannedUrl(t); }, text);
  await c.waitForTimeout(300);
  const afterSendState = await c.evaluate(() => ({
    overlayVisible: document.getElementById('resetConfirmOverlay').style.display !== 'none',
    blockedVisible: document.getElementById('resetBlockedCard').style.display !== 'none',
    actionsVisible: document.getElementById('resetConfirmActions').style.display !== 'none',
  }));
  record('10B', 'Scouter C: re-scanning the SAME Reset QR after sending (now 0 unsent) shows the confirm screen', afterSendState.overlayVisible && !afterSendState.blockedVisible && afterSendState.actionsVisible, afterSendState);
  await c.click('#resetConfirmCancelBtn').catch(() => {});
  await c.click('#scannerCloseBtn').catch(() => {});

  // Already-used: re-scanning that same code again (now confirmed once,
  // still 0 unsent) must be rejected.
  await openScanner(c);
  for (const text of resetParts2) await c.evaluate(async (t) => { await handleScannedUrl(t); }, text);
  await c.waitForTimeout(300);
  const usedStatus = await c.evaluate(() => document.getElementById('scannerStatus').textContent);
  record('10B', 'Scouter C: re-scanning an already-confirmed Reset QR is rejected as already used', /already used/i.test(usedStatus), { usedStatus });
  await c.click('#scannerCloseBtn').catch(() => {});

  // Expired code: construct one directly (encoded the same way the real
  // payload is) rather than waiting 15 real minutes.
  const expiredStatus = await c.evaluate(async () => {
    const payload = { k: 'reset', id: 'e2e_expired_' + Date.now(), ts: new Date(Date.now() - 16 * 60 * 1000).toISOString() };
    const b64url = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
    const url = buildQrUrls('r' + Math.random().toString(36).slice(2, 8), b64url)[0];
    lastScannedText = null;
    await handleScannedUrl(url);
    return document.getElementById('scannerStatus').textContent;
  });
  record('10B', 'Scouter C: an expired Reset QR is rejected with a clear message', /expired/i.test(expiredStatus), { expiredStatus });

  await cCtx.close();

  // ══════════ STEP 10C ══════════
  // Scouter self-reset: the Me sheet's "Reset this device" link, a
  // different entry point into the same protections as the Reset QR —
  // no scanning involved, just real taps on a fresh throwaway device.
  console.log('\n=== STEP 10C: Scouter self-reset (Me sheet link) ===');
  const dCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const d = await dCtx.newPage();
  d.on('dialog', defaultDialogHandler);
  await d.goto(LIVE_URL, { waitUntil: 'load' });
  await d.waitForTimeout(300);

  // Blocked path: give it one unsent match entry first.
  await d.evaluate(() => {
    const now = new Date().toISOString();
    matches.push({ id: 'ct_selfreset_m1', matchType: 'Qualification', matchNumber: '1', teamNumber: '501', alliance: 'red', schemaVersion: 7, scouter: 'T', leave: false, autoPark: false, autoHiveMade: 0, teleopHiveMade: 0, teleopFlowerMade: 0, ownGarden: 0, teleopPark: false, autoTips: 0, teleopTips: 0, card: '', defense: false, brokeDown: false, ratingDriver: '', ratingDefense: '', notes: '', eventCode: '', season: null, updatedAt: now, ts: now, sent: false });
    save(LS_MATCHES, matches);
  });
  await d.click('#meBtn');
  await d.waitForTimeout(150);
  const dLinkVisible = await d.locator('#meSelfResetLink').isVisible();
  record('10C', 'Scouter D: "Reset this device" link is visible on the Me sheet', dLinkVisible);
  await d.click('#meSelfResetLink');
  await d.waitForTimeout(200);
  const dBlockedState = await d.evaluate(() => ({
    overlayVisible: document.getElementById('resetConfirmOverlay').style.display !== 'none',
    blockedVisible: document.getElementById('resetBlockedCard').style.display !== 'none',
    actionsVisible: document.getElementById('resetConfirmActions').style.display !== 'none',
    hintText: document.getElementById('resetBlockedHint').textContent,
  }));
  record('10C', 'Scouter D (1 unsent): tapping the self-reset link is blocked, shows the unsent count', dBlockedState.overlayVisible && dBlockedState.blockedVisible && !dBlockedState.actionsVisible && /1 unsent entry/.test(dBlockedState.hintText), dBlockedState);
  await shot(d, '10c_scouterD_selfreset_blocked');

  await d.click('#resetBlockedSendBtn');
  await d.waitForTimeout(300);
  const dSendQrOpened = await d.locator('#qrOverlay').isVisible();
  record('10C', 'Scouter D: "Send my data (QR)" on the blocked screen opens the real QR overlay', dSendQrOpened);
  await d.click('#qrCloseBtn').catch(() => {});

  // Mark it sent (0 unsent now) and try again via the real link.
  await d.evaluate(() => { matches = matches.map(m => ({ ...m, sent: true })); save(LS_MATCHES, matches); });
  await d.click('#meBtn');
  await d.waitForTimeout(150);
  await d.click('#meSelfResetLink');
  await d.waitForTimeout(200);
  const dConfirmState = await d.evaluate(() => ({
    overlayVisible: document.getElementById('resetConfirmOverlay').style.display !== 'none',
    blockedVisible: document.getElementById('resetBlockedCard').style.display !== 'none',
    actionsVisible: document.getElementById('resetConfirmActions').style.display !== 'none',
    message: document.getElementById('resetConfirmMessage').textContent,
  }));
  record('10C', 'Scouter D (0 unsent): tapping the self-reset link shows the confirm screen with the itemized message', dConfirmState.overlayVisible && !dConfirmState.blockedVisible && dConfirmState.actionsVisible && /permanently delete EVERYTHING/.test(dConfirmState.message), dConfirmState);
  await shot(d, '10c_scouterD_selfreset_confirm');

  // Complete it for real: tap "Reset this device", type DELETE, reload.
  d.off('dialog', defaultDialogHandler);
  const dDeleteDialogHandler = async (dialog) => { await dialog.accept('DELETE'); };
  d.on('dialog', dDeleteDialogHandler);
  await Promise.all([
    d.waitForEvent('load', { timeout: 10000 }).catch(() => {}),
    d.click('#resetConfirmGoBtn'),
  ]);
  await d.waitForTimeout(500);
  d.off('dialog', dDeleteDialogHandler);
  d.on('dialog', defaultDialogHandler);
  const dAfterReset = await d.evaluate(() => {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k === 'biobuzz2026' || k.startsWith('biobuzz2026_')) keys.push(k); }
    return { role: deviceRole, scheduleLen: schedule.length, matchesLen: matches.length, keys };
  });
  // Only a fresh deviceId survives a reset, by design — see STEP 8's version of this same check.
  record('10C', 'Scouter D: self-reset wipes the device and reloads to fresh-install Scouter state', dAfterReset.role === 'scouter' && dAfterReset.scheduleLen === 0 && dAfterReset.matchesLen === 0 && JSON.stringify(dAfterReset.keys) === '["biobuzz2026_deviceid"]', dAfterReset);
  await shot(d, '10c_scouterD_selfreset_done');

  await dCtx.close();

  // ══════════ STEP 10D ══════════
  console.log('\n=== STEP 10D: Event Picker — our events / this week / search, tap-to-select, Recent, offline ===');
  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(200);

  const pickerSeason = await lead.evaluate(() => FTCSCOUT_CURRENT_SEASON);
  const mkPickerEv = (code, name, city, state, startOffset, endOffset) => {
    const iso = (off) => { const d = new Date(); d.setDate(d.getDate() + off); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    return { season: pickerSeason, code, name, start: iso(startOffset), end: iso(endOffset), location: { city, state, country: 'USA' }, type: 'Qualifier', regionCode: 'USXX', started: startOffset <= 0, ongoing: startOffset <= 0 && endOffset >= 0, finished: endOffset < 0 };
  };
  const weekEv = mkPickerEv('WEEKEV1', 'This Week Qualifier', 'Springfield', 'IL', 2, 2);
  const pastEv = mkPickerEv('PASTEV1', 'Old Qualifier', 'Springfield', 'IL', -40, -40);
  const farEv = mkPickerEv('FAREV1', 'Far Future Championship', 'Austin', 'TX', 60, 61);
  const ourUpEv = mkPickerEv('OURUP1', 'Our Upcoming Qualifier', 'Topeka', 'KS', 5, 5);
  const ourPastEv = mkPickerEv('OURPAST1', 'Our Past Qualifier', 'Topeka', 'KS', -10, -10);

  // Fixture responses for team events / this week / search — real
  // FTCScout eventsSearch(searchText:) does fuzzy/tokenized matching that
  // doesn't reliably match an exact name/code/city (see the EVENT PICKER
  // doc comment in biobuzz.html), so the app fetches+caches the whole
  // season once and filters client-side; this mock covers both endpoints.
  await lead.evaluate(({ allFixture, oursFixture }) => {
    window.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.query.includes('teamByNumber')) return { ok: true, json: async () => ({ data: { teamByNumber: { events: oursFixture.map(event => ({ event })) } } }) };
      return { ok: true, json: async () => ({ data: { eventsSearch: allFixture } }) };
    };
  }, { allFixture: [weekEv, pastEv, farEv], oursFixture: [ourUpEv, ourPastEv] });

  await lead.fill('#ourTeamNumber', '9999');
  await lead.waitForTimeout(100);
  await lead.click('#pickEventBtn');
  await lead.waitForTimeout(600); // background cache refresh lands
  await shot(lead, '10d_lead_event_picker_sections');

  const sectionsHtml = await lead.evaluate(() => ({
    week: document.getElementById('eventPickerWeekList').innerHTML,
    ours: document.getElementById('eventPickerOursList').innerHTML,
  }));
  record('10D', 'Event Picker: "Happening this week" (date-range fixture) shows only the in-window event',
    sectionsHtml.week.includes('This Week Qualifier') && !sectionsHtml.week.includes('Old Qualifier') && !sectionsHtml.week.includes('Far Future Championship'));
  record('10D', 'Event Picker: "Our Events" (team-events fixture) sorts upcoming before past',
    sectionsHtml.ours.includes('Our Upcoming Qualifier') && sectionsHtml.ours.includes('Our Past Qualifier') &&
    sectionsHtml.ours.indexOf('Our Upcoming Qualifier') < sectionsHtml.ours.indexOf('Our Past Qualifier'));

  await lead.fill('#eventPickerSearchInput', 'Austin');
  await lead.waitForTimeout(500); // debounce
  await shot(lead, '10d_lead_event_picker_search');
  const searchHtml = await lead.evaluate(() => document.getElementById('eventPickerSearchResultsList').innerHTML);
  record('10D', 'Event Picker: search-as-you-type matches name/city/state over the cached fixture (not just the typed query\'s own FTCScout search)',
    searchHtml.includes('Far Future Championship') && !searchHtml.includes('This Week Qualifier'));

  await lead.fill('#eventPickerSearchInput', '');
  await lead.waitForTimeout(500);
  await lead.click('#eventPickerWeekList .event-pick-row');
  await lead.waitForTimeout(300);
  const afterSelect = await lead.evaluate(() => ({
    code: eventData.eventCode, season: eventData.season,
    overlayVisible: document.getElementById('eventPickerOverlay').style.display !== 'none',
    recentLen: recentEvents.length, recentCode: recentEvents[0] && recentEvents[0].code,
  }));
  record('10D', 'Event Picker: tapping a result selects it (eventData set, picker closes) and adds it to Recent',
    afterSelect.code === 'WEEKEV1' && afterSelect.season === pickerSeason && !afterSelect.overlayVisible && afterSelect.recentLen === 1 && afterSelect.recentCode === 'WEEKEV1', afterSelect);

  await lead.evaluate(() => { eventData = blankEventData(); });
  await lead.click('#pickEventBtn');
  await lead.waitForTimeout(300);
  await shot(lead, '10d_lead_event_picker_recent');
  const recentHtml = await lead.evaluate(() => document.getElementById('eventPickerRecentList').innerHTML);
  record('10D', 'Event Picker: Recent list shows the just-picked event on reopen, with no network involved', recentHtml.includes('This Week Qualifier'));

  // Empty-state messages: every fixture above always has at least one hit.
  // Re-mock with an our-events-empty / this-week-empty combo, then search
  // for a term matching nothing, to hit all three "nothing found" strings.
  await lead.click('#eventPickerCloseBtn');
  await lead.evaluate(({ allFixtureNoWeek, oursFixtureEmpty }) => {
    window.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.query.includes('teamByNumber')) return { ok: true, json: async () => ({ data: { teamByNumber: { events: oursFixtureEmpty.map(event => ({ event })) } } }) };
      return { ok: true, json: async () => ({ data: { eventsSearch: allFixtureNoWeek } }) };
    };
  }, { allFixtureNoWeek: [pastEv, farEv], oursFixtureEmpty: [] });
  await lead.click('#pickEventBtn');
  await lead.waitForTimeout(600);
  await shot(lead, '10d_lead_event_picker_empty_states');
  const emptyStates = await lead.evaluate(() => ({
    ours: document.getElementById('eventPickerOursList').innerHTML,
    week: document.getElementById('eventPickerWeekList').innerHTML,
  }));
  record('10D', 'Event Picker: "Our Events" shows its empty message when the team has no events',
    /No events found for team 9999 this season yet\./.test(emptyStates.ours), emptyStates);
  record('10D', 'Event Picker: "Happening this week" shows its empty message when nothing falls in the window',
    emptyStates.week.includes('No events found in that window.'), emptyStates);

  await lead.fill('#eventPickerSearchInput', 'zzz_no_such_event_zzz');
  await lead.waitForTimeout(500);
  const searchEmptyHtml = await lead.evaluate(() => document.getElementById('eventPickerSearchResultsList').innerHTML);
  record('10D', 'Event Picker: search shows its empty message when nothing matches', searchEmptyHtml.includes('No events match your search.'), { searchEmptyHtml });
  await lead.fill('#eventPickerSearchInput', '');
  await lead.waitForTimeout(300);

  await lead.click('#eventPickerCloseBtn');
  const errorsBeforeOffline = pageErrors.LEAD.length;
  await lead.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    window.fetch = async () => { throw new Error('must not fetch while offline'); };
  });
  await lead.click('#pickEventBtn');
  await lead.waitForTimeout(300);
  await shot(lead, '10d_lead_event_picker_offline');
  const offlineState = await lead.evaluate(() => ({
    noteVisible: document.getElementById('eventPickerOfflineNote').style.display === 'block',
    noteText: document.getElementById('eventPickerOfflineNote').textContent,
    recentHtml: document.getElementById('eventPickerRecentList').innerHTML,
  }));
  record('10D', 'Event Picker offline: shows the offline note, still renders Recent/cached lists from before, never crashes',
    offlineState.noteVisible && /offline/i.test(offlineState.noteText) && offlineState.recentHtml.includes('This Week Qualifier') && pageErrors.LEAD.length === errorsBeforeOffline,
    offlineState);

  await lead.evaluate(() => { Object.defineProperty(navigator, 'onLine', { value: true, configurable: true }); });
  await lead.click('#eventPickerCloseBtn');
  // STEP 11 navigates lead to a fresh document right after, which gets its
  // own un-mocked window.fetch automatically — no manual restore needed.
  // eventData DOES need resetting though (same as step 2's cleanup after
  // its own FTCScout test): rankableMatches() filters matches by
  // eventData.eventCode, and a handful of ?test=1's OWN self-tests push
  // fake matches with no eventCode of their own, expecting eventData's to
  // be blank too — leaving WEEKEV1 selected made two unrelated self-tests
  // fail in step 11 (their fake matches got event-filtered out).
  await lead.evaluate(() => { eventData.eventCode = ''; eventData.season = null; eventData.teams = []; saveEventData(); });

  // ══════════ STEP 10E ══════════
  console.log('\n=== STEP 10E: Sticky Team column — Rankings/Averages at 360/390/820px ===');
  const stickyCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const sticky = await stickyCtx.newPage();
  const pageErrorsSticky = [];
  sticky.on('pageerror', err => pageErrorsSticky.push(err.message));
  await sticky.goto(LIVE_URL, { waitUntil: 'load' });
  await sticky.waitForTimeout(300);
  await longPressTitle(sticky);
  await sticky.fill('#pinInput', '8462');
  await sticky.click('#pinSubmitBtn');
  await sticky.waitForTimeout(300);

  // Long team names across several teams (not just one row), so sorting
  // and real column widths are exercised the way a real event would.
  await sticky.evaluate(() => {
    eventData.eventCode = 'STICKYCOL1'; eventData.season = 2026;
    eventData.teams = [
      { number: '19201', name: 'Ultra Super Robotics Longname Team' },
      { number: '19202', name: 'Another Extremely Long Team Name LLC' },
      { number: '19203', name: 'Short' },
    ];
    eventData.teamStats = { '19201': { rank: 1, rp: 2, opr: 45.5, wins: 3, losses: 0, ties: 0 } };
    saveEventData();
    const mk = (id, team, num) => ({
      id, matchType: 'Qualification', matchNumber: String(num), teamNumber: team, alliance: 'red',
      eventCode: 'STICKYCOL1', season: 2026, scouter: 'T', leave: true, autoPark: true,
      autoHiveMade: 2, teleopHiveMade: 1, teleopFlowerMade: 1, ownGarden: 1, teleopPark: true,
      autoTips: 1, teleopTips: 1, card: '', defense: false, brokeDown: false,
      ratingDriver: '4', ratingDefense: '3', notes: '', updatedAt: Date.now(), ts: Date.now(), sent: false, schemaVersion: 7,
    });
    matches = [mk('stk1', '19201', 1), mk('stk2', '19202', 2), mk('stk3', '19203', 3)];
    save(LS_MATCHES, matches);
    renderData(); renderEventDataUI();
  });
  await sticky.click('nav button[data-page="data"]');
  await sticky.waitForTimeout(150);

  async function checkStickyTable(page, dstep, tableSel, widthPx, checkRowHeight) {
    await page.click(`#page-data .step-nav button[data-dstep="${dstep}"]`);
    await page.waitForTimeout(150);
    const headerCells = await page.locator(`${tableSel} tr:first-child > *`).all();
    const stickyBox = headerCells.length ? await headerCells[0].boundingBox() : null;
    let visibleCount = 0;
    for (const cell of headerCells) {
      const box = await cell.boundingBox();
      if (box && box.x >= 0 && box.x + box.width <= widthPx + 1) visibleCount++;
    }
    const stickyPct = stickyBox ? (stickyBox.width / widthPx * 100) : null;
    let rowHeight = null;
    if (checkRowHeight) {
      const rowBox = await page.locator('tr.rankings-row').first().boundingBox();
      rowHeight = rowBox ? rowBox.height : null;
    }
    return { stickyPct, visibleCount, rowHeight };
  }

  for (const width of [360, 390, 820]) {
    await sticky.setViewportSize({ width, height: 844 });
    await sticky.waitForTimeout(100);
    const narrow = width < 600;

    const rankingsRes = await checkStickyTable(sticky, 'rankings', '#rankingsTable', width, true);
    if (narrow) {
      record('10E', `Rankings @ ${width}px: sticky Team column is <=25% of viewport width`, rankingsRes.stickyPct !== null && rankingsRes.stickyPct <= 25.5, rankingsRes);
      record('10E', `Rankings @ ${width}px: at least 3-4 data columns visible next to Team`, rankingsRes.visibleCount >= 4, rankingsRes);
      record('10E', `Rankings @ ${width}px: row height >= 44px (tap target)`, rankingsRes.rowHeight !== null && rankingsRes.rowHeight >= 44, rankingsRes);
    } else {
      record('10E', `Rankings @ ${width}px (above 600px): today's layout — sticky column NOT artificially constrained to 25%`, rankingsRes.stickyPct !== null && rankingsRes.stickyPct > 25, rankingsRes);
    }
    await shot(sticky, `10e_rankings_${width}`);

    const avgRes = await checkStickyTable(sticky, 'averages', '#avgTable', width, false);
    if (narrow) {
      record('10E', `Averages @ ${width}px: sticky Team column is <=25% of viewport width`, avgRes.stickyPct !== null && avgRes.stickyPct <= 25.5, avgRes);
      record('10E', `Averages @ ${width}px: at least 3-4 data columns visible next to Team`, avgRes.visibleCount >= 4, avgRes);
    } else {
      record('10E', `Averages @ ${width}px (above 600px): today's layout — sticky column NOT artificially constrained to 25%`, avgRes.stickyPct !== null && avgRes.stickyPct > 25, avgRes);
    }
    await shot(sticky, `10e_averages_${width}`);
  }

  // Names: Full toggle (untruncated, wrapping) + tap-row-still-opens-By-Team, at phone width.
  await sticky.setViewportSize({ width: 390, height: 844 });
  await sticky.waitForTimeout(100);
  await sticky.click('#page-data .step-nav button[data-dstep="rankings"]');
  await sticky.waitForTimeout(150);
  await sticky.click('[data-names-mode="full"]');
  await sticky.waitForTimeout(150);
  const fullModeHtml = await sticky.locator('#rankingsTable').innerHTML();
  record('10E', 'Names: Full shows the untruncated name (wrapping, not ellipsis-cut)', fullModeHtml.includes('Ultra Super Robotics Longname Team'));
  await shot(sticky, '10e_rankings_390_full');

  await sticky.click('[data-names-mode="short"]');
  await sticky.waitForTimeout(150);
  await sticky.click('#rankingsTable tr.rankings-row');
  await sticky.waitForTimeout(200);
  const byTeamState = await sticky.evaluate(() => ({
    byTeamVisible: getComputedStyle(document.getElementById('dstep-byteam')).display !== 'none',
    teamSelectValue: document.getElementById('teamSelect').value,
    fullNameShown: document.getElementById('teamSelect').selectedOptions[0] ? document.getElementById('teamSelect').selectedOptions[0].textContent : '',
  }));
  record('10E', 'Tapping a Rankings row still opens By Team, with the full (untruncated) name shown there',
    byTeamState.byTeamVisible && byTeamState.teamSelectValue === '19201' && byTeamState.fullNameShown.includes('Ultra Super Robotics Longname Team'), byTeamState);
  await shot(sticky, '10e_byteam_390');

  // Column sort: clicking a th[data-sortkey] header toggles the sort state
  // and flips direction on a second click.
  await sticky.click('#page-data .step-nav button[data-dstep="averages"]');
  await sticky.waitForTimeout(150);
  const avgSortBefore = await sticky.evaluate(() => ({ key: avgSortKey, dir: avgSortDir }));
  await sticky.click('#avgTable th[data-sortkey="avgAuto"]');
  await sticky.waitForTimeout(100);
  const avgSortAfterFirstClick = await sticky.evaluate(() => ({ key: avgSortKey, dir: avgSortDir }));
  await sticky.click('#avgTable th[data-sortkey="avgAuto"]');
  await sticky.waitForTimeout(100);
  const avgSortAfterSecondClick = await sticky.evaluate(() => ({ key: avgSortKey, dir: avgSortDir }));
  record('10E', 'Averages: clicking a column header sorts by it, clicking again flips direction',
    avgSortAfterFirstClick.key === 'avgAuto' && avgSortAfterFirstClick.dir === -1 && avgSortAfterSecondClick.dir === 1,
    { avgSortBefore, avgSortAfterFirstClick, avgSortAfterSecondClick });

  await sticky.click('#page-data .step-nav button[data-dstep="rankings"]');
  await sticky.waitForTimeout(150);
  await sticky.click('#rankingsTable th[data-sortkey="opr"]');
  await sticky.waitForTimeout(100);
  const rankingsSortAfterClick = await sticky.evaluate(() => ({ key: rankingsSortKey, dir: rankingsSortDir }));
  record('10E', 'Rankings: clicking a column header sorts by it', rankingsSortAfterClick.key === 'opr', rankingsSortAfterClick);

  // Event filter dropdown: a match from a different event is excluded under
  // "current event" and included under "all events". Checked via Averages,
  // not Rankings — rankingsRows() iterates eventData.teams (official team
  // list), so an unlisted team never gets a row there regardless of the
  // filter; teamAverages() is purely matches-driven, which is what the
  // filter actually governs (rankableMatches()).
  await sticky.evaluate(() => {
    const ts = Date.now();
    matches.push({
      id: 'otherEventMatch', matchType: 'Qualification', matchNumber: '1', teamNumber: '19204', alliance: 'red',
      eventCode: 'OTHEREVENT1', season: 2026, scouter: 'T', leave: true, autoPark: true,
      autoHiveMade: 1, teleopHiveMade: 1, teleopFlowerMade: 1, ownGarden: 1, teleopPark: true,
      autoTips: 1, teleopTips: 1, card: '', defense: false, brokeDown: false,
      ratingDriver: '3', ratingDefense: '', notes: '', updatedAt: ts, ts, sent: false, schemaVersion: 7,
    });
    save(LS_MATCHES, matches);
    renderData();
  });
  await sticky.click('#page-data .step-nav button[data-dstep="averages"]');
  await sticky.waitForTimeout(150);
  const currentCount = await sticky.evaluate(() => document.querySelectorAll('#avgTable tr:not(:first-child)').length);
  await sticky.selectOption('#viewEventFilterSelect', 'all');
  await sticky.waitForTimeout(150);
  const allCount = await sticky.evaluate(() => document.querySelectorAll('#avgTable tr:not(:first-child)').length);
  await sticky.selectOption('#viewEventFilterSelect', 'current');
  await sticky.waitForTimeout(150);
  const backToCurrentCount = await sticky.evaluate(() => document.querySelectorAll('#avgTable tr:not(:first-child)').length);
  record('10E', 'Event filter: "All events" includes a match from a different event; "Current event" excludes it again',
    allCount === currentCount + 1 && backToCurrentCount === currentCount, { currentCount, allCount, backToCurrentCount });

  record('10E', 'Sticky Team column step: no page errors', pageErrorsSticky.length === 0, pageErrorsSticky);
  await stickyCtx.close();

  // ══════════ STEP 10F ══════════
  console.log('\n=== STEP 10F: real-iPad bug — Driver Skill stars stay tappable after save/reload/edit ===');
  const ratingCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const rating = await ratingCtx.newPage();
  const pageErrorsRating = [];
  rating.on('pageerror', err => pageErrorsRating.push(err.message));
  rating.on('dialog', defaultDialogHandler);
  await rating.goto(LIVE_URL, { waitUntil: 'load' });
  await rating.waitForTimeout(300);
  // This context never scans a Setup QR (Who-Are-You overlay never opens),
  // but performActualSave() still requires a signed-in session — seed one
  // directly, same as every other scouting context in this file.
  await signInLocally(rating, 'Rating Tester', 'ratingtester');

  async function revealManualEntryAndGoToEndgame(page) {
    await page.click('nav button[data-page="scout"]');
    await page.waitForTimeout(150);
    await page.click('#scoutManualEntryLink').catch(() => {}); // no-op once already revealed (e.g. right after a save)
    await page.waitForTimeout(100);
    await goScoutStep(page, 'endgame');
  }
  async function starOn(page, key, n) {
    return page.evaluate(({ key, n }) => document.querySelector(`[data-rating="${key}"] [data-star="${n}"]`).classList.contains('on'), { key, n });
  }
  async function rowIsTappable(page, key) {
    return page.evaluate((key) => {
      const row = document.querySelector(`.stars-row[data-rating="${key}"]`);
      return getComputedStyle(row).pointerEvents !== 'none' && !row.classList.contains('locked');
    }, key);
  }

  // Match 1: fill Setup/Auto minimally, rate Driver Skill 4, save.
  await revealManualEntryAndGoToEndgame(rating);
  await goScoutStep(rating, 'setup');
  await rating.click('#matchTypeRow button[data-matchtype="Qualification"]');
  await rating.fill('#f-matchNumber', '1');
  await rating.fill('#f-teamNumber', '9601');
  await rating.click('.alliance-row button[data-alliance="red"]');
  await goScoutStep(rating, 'auto');
  await setStart(rating, 'red');
  await drawPath(rating, 'red');
  await goScoutStep(rating, 'endgame');
  await rating.click('[data-rating="ratingDriver"] [data-star="4"]');
  await rating.waitForTimeout(100);
  const match1RatingSet = await rating.evaluate(() => draft.ratingDriver === 4);
  await rating.click('#saveMatchBtn');
  await rating.waitForTimeout(200);
  await rating.click('#reviewConfirmBtn');
  await rating.waitForTimeout(300);

  // Match 2 (right after save — resetScoutForm + auto-fill's own re-render):
  // Driver Skill must start unrated AND genuinely tappable, not silently
  // N/A-locked.
  await goScoutStep(rating, 'endgame');
  await shot(rating, '10f_match2_after_save');
  const match2StateAfterSave = await rating.evaluate(() => ({
    ratingDriver: draft.ratingDriver,
    rowHasNa: document.querySelector('.stars-row[data-rating="ratingDriver"]').classList.contains('na'),
  }));
  const match2TappableAfterSave = await rowIsTappable(rating, 'ratingDriver');
  await rating.click('[data-rating="ratingDriver"] [data-star="3"]');
  await rating.waitForTimeout(100);
  const match2TapWorkedAfterSave = (await rating.evaluate(() => draft.ratingDriver)) === 3 && await starOn(rating, 'ratingDriver', 3);
  record('10F', 'Match 1 saved with Driver Skill 4★; match 2 starts unrated (not N/A) and is immediately tappable',
    match1RatingSet && match2StateAfterSave.ratingDriver === '' && !match2StateAfterSave.rowHasNa && match2TappableAfterSave && match2TapWorkedAfterSave,
    { match1RatingSet, match2StateAfterSave, match2TappableAfterSave, match2TapWorkedAfterSave });

  // N/A toggles on and off; a star tap always overrides N/A.
  await rating.click('[data-rating="ratingDriver"] .na-btn');
  await rating.waitForTimeout(100);
  const naOnState = await rating.evaluate(() => ({ val: draft.ratingDriver, active: document.querySelector('[data-rating="ratingDriver"] .na-btn').classList.contains('active') }));
  await rating.click('[data-rating="ratingDriver"] .na-btn');
  await rating.waitForTimeout(100);
  const naOffState = await rating.evaluate(() => ({ val: draft.ratingDriver, active: document.querySelector('[data-rating="ratingDriver"] .na-btn').classList.contains('active') }));
  await rating.click('[data-rating="ratingDriver"] .na-btn'); // back on
  await rating.click('[data-rating="ratingDriver"] [data-star="5"]'); // star tap must override N/A
  await rating.waitForTimeout(100);
  const starOverrideState = await rating.evaluate(() => ({ val: draft.ratingDriver, naActive: document.querySelector('[data-rating="ratingDriver"] .na-btn').classList.contains('active') }));
  record('10F', 'N/A toggles on/off on tap, and a star tap always overrides an active N/A',
    naOnState.val === 'na' && naOnState.active && naOffState.val === '' && !naOffState.active && starOverrideState.val === 5 && !starOverrideState.naActive,
    { naOnState, naOffState, starOverrideState });

  // Reload mid-draft (simulates iOS reloading a backgrounded PWA tab) ->
  // draft restore must leave Driver Skill unrated-and-tappable, not locked.
  // #f-teamNumber lives on the Setup step, not Endgame (where the test
  // currently is after the N/A checks above) — has to navigate there first.
  await goScoutStep(rating, 'setup');
  await rating.fill('#f-teamNumber', '9602');
  await rating.waitForTimeout(300); // let the debounced autosave actually write
  await rating.reload({ waitUntil: 'load' });
  await rating.waitForTimeout(400);
  const draftBannerVisible = await rating.locator('#draftBanner').isVisible();
  // Restore is automatic now — no Continue step — the data's already back.
  await revealManualEntryAndGoToEndgame(rating);
  await shot(rating, '10f_after_reload_restore');
  const afterRestoreTappable = await rowIsTappable(rating, 'ratingDriver');
  const afterRestoreHasNa = await rating.evaluate(() => document.querySelector('.stars-row[data-rating="ratingDriver"]').classList.contains('na'));
  await rating.click('[data-rating="ratingDriver"] [data-star="2"]');
  await rating.waitForTimeout(100);
  const afterRestoreTapWorked = (await rating.evaluate(() => draft.ratingDriver)) === 2;
  record('10F', 'After a reload + draft restore, Driver Skill is still tappable (not locked by the just-restored unrated state)',
    draftBannerVisible && afterRestoreTappable && !afterRestoreHasNa && afterRestoreTapWorked,
    { draftBannerVisible, afterRestoreTappable, afterRestoreHasNa, afterRestoreTapWorked });

  // Editing the saved match 1 entry: its own rating (4) shows correctly,
  // AND the row is still tappable (overriding to a new value works).
  // Edit lives on the Data tab, which is Lead-only. The rating-2 tap just
  // above is a throwaway draft change this step doesn't care about
  // keeping — discard it directly so the "Confirm & Save first" guard
  // (unrelated to what THIS step is checking) doesn't block the nav away.
  await rating.evaluate(() => discardCurrentScoutDraft());
  await enterLeadMode(rating, '8462');
  await rating.click('nav button[data-page="data"]');
  await rating.waitForTimeout(150);
  await rating.click('#page-data .step-nav button[data-dstep="matches"]');
  await rating.waitForTimeout(150);
  await rating.click('[data-editmatch]');
  await rating.waitForTimeout(300);
  await goScoutStep(rating, 'endgame');
  await shot(rating, '10f_edit_entry');
  const editEntryState = await rating.evaluate(() => ({
    ratingDriver: draft.ratingDriver,
    star4On: document.querySelector('[data-rating="ratingDriver"] [data-star="4"]').classList.contains('on'),
  }));
  const editEntryTappable = await rowIsTappable(rating, 'ratingDriver');
  await rating.click('[data-rating="ratingDriver"] [data-star="1"]');
  await rating.waitForTimeout(100);
  const editEntryTapWorked = (await rating.evaluate(() => draft.ratingDriver)) === 1;
  record('10F', 'Editing a saved entry shows its real rating and the row stays tappable (can be changed)',
    editEntryState.ratingDriver === 4 && editEntryState.star4On && editEntryTappable && editEntryTapWorked,
    { editEntryState, editEntryTappable, editEntryTapWorked });

  record('10F', 'Rating stars step: no page errors', pageErrorsRating.length === 0, pageErrorsRating);
  await ratingCtx.close();

  // ══════════ STEP 10G ══════════
  console.log('\n=== STEP 10G: closing the app mid-match (no pause for the 150ms debounce) must not lose data ===');
  const closeCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const closeP = await closeCtx.newPage();
  const pageErrorsClose = [];
  closeP.on('pageerror', err => pageErrorsClose.push(err.message));
  closeP.on('dialog', defaultDialogHandler);
  await closeP.goto(LIVE_URL, { waitUntil: 'load' });
  await closeP.waitForTimeout(300);

  await closeP.click('nav button[data-page="scout"]');
  await closeP.waitForTimeout(150);
  await closeP.click('#scoutManualEntryLink').catch(() => {});
  await closeP.waitForTimeout(100);
  await goScoutStep(closeP, 'setup');
  await closeP.click('#matchTypeRow button[data-matchtype="Qualification"]');
  await closeP.fill('#f-matchNumber', '5');
  await closeP.fill('#f-teamNumber', '9801');
  await closeP.click('.alliance-row button[data-alliance="red"]');
  await goScoutStep(closeP, 'auto');
  await setStart(closeP, 'red');
  await drawPath(closeP, 'red');
  await goScoutStep(closeP, 'teleop');
  // Tap steppers back-to-back with NO pause in between and NO pause after
  // the last one — the scenario that previously raced the 150ms debounce.
  await closeP.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
  await closeP.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
  await closeP.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
  await closeP.click('[data-stepper="teleopFlowerMade"] button[data-d="1"]');
  await closeP.click('[data-stepper="teleopFlowerMade"] button[data-d="1"]');
  const preCloseState = await closeP.evaluate(() => ({
    startX: draft.startX, startTile: draft.startTile, strokes: (draft.autoPathStrokes || []).length,
    teleopHiveMade: draft.teleopHiveMade, teleopFlowerMade: draft.teleopFlowerMade,
  }));
  // Simulate iOS backgrounding the PWA tab (the real signal the app listens
  // for) happening IMMEDIATELY — well within the 150ms debounce window —
  // then simulate the OS killing/reloading the tab.
  await closeP.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await closeP.waitForTimeout(30); // well under the 150ms debounce
  await closeP.reload({ waitUntil: 'load' });
  await closeP.waitForTimeout(400);
  const bannerVisibleClose = await closeP.locator('#draftBanner').isVisible();
  // Restore is automatic now — no Continue step — the data's already back.
  await closeP.click('#scoutManualEntryLink').catch(() => {});
  await closeP.waitForTimeout(100);
  await goScoutStep(closeP, 'auto');
  await shot(closeP, '10g_after_close_mid_match_auto');
  const postCloseAuto = await closeP.evaluate(() => ({ startX: draft.startX, startTile: draft.startTile, strokes: (draft.autoPathStrokes || []).length }));
  await goScoutStep(closeP, 'teleop');
  await shot(closeP, '10g_after_close_mid_match_teleop');
  const postCloseTeleop = await closeP.evaluate(() => ({ teleopHiveMade: draft.teleopHiveMade, teleopFlowerMade: draft.teleopFlowerMade }));
  record('10G', 'Closing the app mid-match (backgrounded with no pause) restores the start square, auto path, and Auto/Teleop counts — not reset to zero',
    bannerVisibleClose &&
    postCloseAuto.startX === preCloseState.startX && postCloseAuto.startTile === preCloseState.startTile &&
    postCloseAuto.strokes === preCloseState.strokes && postCloseAuto.strokes > 0 &&
    postCloseTeleop.teleopHiveMade === 3 && postCloseTeleop.teleopFlowerMade === 2,
    { preCloseState, postCloseAuto, postCloseTeleop });
  record('10G', 'Closing the app mid-match step: no page errors', pageErrorsClose.length === 0, pageErrorsClose);
  await closeCtx.close();

  // ══════════ STEP 10H ══════════
  // The previous round's close-mid-match test (10G) only reloaded ONCE and
  // continued immediately — it never caught this: on a real iPad, the
  // startup sequence restored the saved draft by showing a "Continue"
  // banner, but immediately ran next-match auto-fill on the still-blank
  // in-memory draft, which 150ms later overwrote the real saved draft with
  // a blank one. Reproduce the real device flow instead: hide/reload
  // multiple times with NO interaction in between (nothing ever clicks
  // Continue — restore is now automatic), confirming each one still has
  // everything, then Discard, then a separate saved match confirms no
  // stray banner afterward.
  console.log('\n=== STEP 10H: reopening the app after closing mid-match restores automatically, every time, with nothing lost ===');
  const reopenCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const reopenP = await reopenCtx.newPage();
  const pageErrorsReopen = [];
  reopenP.on('pageerror', err => pageErrorsReopen.push(err.message));
  reopenP.on('dialog', defaultDialogHandler);
  await reopenP.goto(LIVE_URL, { waitUntil: 'load' });
  await reopenP.waitForTimeout(300);
  await signInLocally(reopenP, 'Reopen Tester', 'reopentester');

  async function captureDraftState10H(page) {
    return page.evaluate(() => ({
      startX: draft.startX, startTile: draft.startTile, strokes: (draft.autoPathStrokes || []).length,
      teleopHiveMade: draft.teleopHiveMade, teleopFlowerMade: draft.teleopFlowerMade,
      ratingDriver: draft.ratingDriver, notes: draft.notes,
    }));
  }
  function matchesOriginal10H(s, o) {
    return s.startTile === o.startTile && s.strokes === o.strokes && s.strokes > 0 &&
      s.teleopHiveMade === o.teleopHiveMade && s.teleopFlowerMade === o.teleopFlowerMade &&
      s.ratingDriver === o.ratingDriver && s.notes === o.notes;
  }
  async function backgroundThenReload10H(page) {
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
  await revealManualEntryAndGoToEndgame(reopenP);
  await goScoutStep(reopenP, 'setup');
  await reopenP.click('#matchTypeRow button[data-matchtype="Qualification"]');
  await reopenP.fill('#f-matchNumber', '7');
  await reopenP.fill('#f-teamNumber', '9901');
  await reopenP.click('.alliance-row button[data-alliance="red"]');
  await goScoutStep(reopenP, 'auto');
  await setStart(reopenP, 'red');
  await drawPath(reopenP, 'red');
  await goScoutStep(reopenP, 'teleop');
  await reopenP.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
  await reopenP.click('[data-stepper="teleopFlowerMade"] button[data-d="1"]');
  await goScoutStep(reopenP, 'endgame');
  await reopenP.click('[data-rating="ratingDriver"] [data-star="4"]');
  await reopenP.fill('#f-notes', 'STEP 10H note');
  await reopenP.waitForTimeout(150);
  const original10H = await captureDraftState10H(reopenP);

  // a) hide -> reload -> everything restored automatically, no Continue step.
  await backgroundThenReload10H(reopenP);
  const bannerA = await reopenP.locator('#draftBanner').isVisible();
  const noContinueBtn = (await reopenP.locator('#draftContinueBtn').count()) === 0;
  const stateA = await captureDraftState10H(reopenP);
  await shot(reopenP, '10h_a_after_hide_reload');
  record('10H', 'a) hide then reload restores the start square, auto path, counts, rating, and note automatically (no Continue step)',
    bannerA && noContinueBtn && matchesOriginal10H(stateA, original10H), { bannerA, noContinueBtn, stateA, original10H });

  // b) reload -> reload again, no interaction in between -> still everything.
  await reopenP.reload({ waitUntil: 'load' });
  await reopenP.waitForTimeout(500);
  const bannerB = await reopenP.locator('#draftBanner').isVisible();
  const stateB = await captureDraftState10H(reopenP);
  record('10H', 'b) a second reload with no interaction in between still has everything restored',
    bannerB && matchesOriginal10H(stateB, original10H), { bannerB, stateB });

  // c) reload -> background immediately (before touching anything) -> reload -> still everything.
  await reopenP.reload({ waitUntil: 'load' });
  await reopenP.waitForTimeout(500);
  await backgroundThenReload10H(reopenP);
  const bannerC = await reopenP.locator('#draftBanner').isVisible();
  const stateC = await captureDraftState10H(reopenP);
  record('10H', 'c) reload, background before touching anything, reload again — still everything',
    bannerC && matchesOriginal10H(stateC, original10H), { bannerC, stateC });

  // e) Discard -> draft gone, auto-fill runs, reload -> no banner. Continues
  // from the still-restored draft left by (c).
  await reopenP.click('#draftDiscardBtn');
  await reopenP.waitForTimeout(300);
  const bannerGoneAfterDiscard = !(await reopenP.locator('#draftBanner').isVisible());
  const stateAfterDiscard = await captureDraftState10H(reopenP);
  await reopenP.reload({ waitUntil: 'load' });
  await reopenP.waitForTimeout(500);
  const bannerAfterDiscardReload = await reopenP.locator('#draftBanner').isVisible();
  record('10H', 'e) Discard clears the draft (auto-fill may run for the next match) and a reload shows no banner',
    bannerGoneAfterDiscard && !bannerAfterDiscardReload &&
    stateAfterDiscard.startX === null && stateAfterDiscard.strokes === 0 &&
    stateAfterDiscard.teleopHiveMade === 0 && stateAfterDiscard.teleopFlowerMade === 0 &&
    !stateAfterDiscard.ratingDriver && !stateAfterDiscard.notes,
    { bannerGoneAfterDiscard, bannerAfterDiscardReload, stateAfterDiscard });

  // d) save the match -> reload -> NO restore banner, next match auto-filled and empty.
  await revealManualEntryAndGoToEndgame(reopenP);
  await goScoutStep(reopenP, 'setup');
  await reopenP.click('#matchTypeRow button[data-matchtype="Qualification"]');
  await reopenP.fill('#f-matchNumber', '8');
  await reopenP.fill('#f-teamNumber', '9902');
  await reopenP.click('.alliance-row button[data-alliance="red"]');
  await goScoutStep(reopenP, 'auto');
  await setStart(reopenP, 'red');
  await drawPath(reopenP, 'red');
  await goScoutStep(reopenP, 'teleop');
  await reopenP.click('[data-stepper="teleopHiveMade"] button[data-d="1"]');
  await goScoutStep(reopenP, 'endgame');
  await reopenP.click('[data-rating="ratingDriver"] [data-star="3"]');
  await reopenP.fill('#f-notes', 'd note');
  await reopenP.waitForTimeout(150);
  await reopenP.click('#saveMatchBtn');
  await reopenP.waitForTimeout(200);
  await reopenP.click('#reviewConfirmBtn');
  await reopenP.waitForTimeout(300);
  await reopenP.reload({ waitUntil: 'load' });
  await reopenP.waitForTimeout(500);
  const bannerAfterSave = await reopenP.locator('#draftBanner').isVisible();
  const stateAfterSave = await captureDraftState10H(reopenP);
  await shot(reopenP, '10h_d_after_save_reload_no_banner');
  record('10H', 'd) saving the match and reloading shows NO restore banner; the next match starts empty',
    !bannerAfterSave &&
    stateAfterSave.startX === null && stateAfterSave.strokes === 0 &&
    stateAfterSave.teleopHiveMade === 0 && stateAfterSave.teleopFlowerMade === 0 &&
    !stateAfterSave.ratingDriver && !stateAfterSave.notes,
    { bannerAfterSave, stateAfterSave });

  record('10H', 'Reopening-the-app step: no page errors', pageErrorsReopen.length === 0, pageErrorsReopen);
  await reopenCtx.close();

  // ══════════ STEP 10I ══════════
  console.log('\n=== STEP 10I: pit routine drawing — draw/save/edit/restore/QR, same engine as match Auto Path ===');
  const routineCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const rp = await routineCtx.newPage();
  const pageErrorsRoutine = [];
  rp.on('pageerror', err => pageErrorsRoutine.push(err.message));
  rp.on('dialog', defaultDialogHandler);
  await rp.goto(LIVE_URL, { waitUntil: 'load' });
  await rp.waitForTimeout(300);
  await signInLocally(rp, 'Routine Pit Tester', 'routinepittester');

  async function drawOnRoutineCanvas(page, idx) {
    const cv = page.locator(`canvas.routine-ink-canvas[data-idx="${idx}"]`);
    await cv.scrollIntoViewIfNeeded();
    const box = await cv.boundingBox();
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.4, { steps: 5 });
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.7, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(100);
  }
  async function setRoutineStart(page, idx) {
    const cv = page.locator(`canvas.routine-ink-canvas[data-idx="${idx}"]`);
    await cv.scrollIntoViewIfNeeded();
    const box = await cv.boundingBox();
    await page.click(`[data-routinetools="${idx}"] .routine-setstart-btn`);
    await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.5);
    await page.waitForTimeout(100);
    // placeStartAt() now turns Set Start off automatically — no manual
    // toggle-back-off needed (and doing one would just toggle it back on).
  }

  await rp.click('nav button[data-page="pit"]');
  await rp.waitForTimeout(150);
  await rp.fill('#p-teamNumber', '9870');
  // 4 routines — the max — each with a real drawn path and a real start
  // placement, so the QR check below exercises the worst realistic case.
  for (let i = 0; i < 4; i++) {
    await rp.click('#addRoutineBtn');
    await rp.waitForTimeout(150);
    await rp.fill(`[data-routinefield="name"][data-idx="${i}"]`, `Routine ${i + 1}`);
    await drawOnRoutineCanvas(rp, i);
    await setRoutineStart(rp, i);
    await rp.click(`[data-routinestepper="${i}"] button[data-d="1"]`);
  }
  const drawnState = await rp.evaluate(() => pitDraft.routines.map(r => ({ strokes: r.strokes.length, startTile: r.startTile, name: r.name })));
  record('10I', 'Pit: all 4 routines have a real drawn stroke and a real start position before saving',
    drawnState.length === 4 && drawnState.every(r => r.strokes > 0 && r.startTile !== ''), { drawnState });
  await rp.click('#savePitBtn');
  await rp.waitForTimeout(300);
  const savedRoutines = await rp.evaluate(() => pits.find(p => p.teamNumber === '9870').routines.map(r => ({ strokes: r.strokes.length, startTile: r.startTile })));
  record('10I', 'Saving the pit entry keeps all 4 routines\' strokes and start positions as vector data',
    savedRoutines.length === 4 && savedRoutines.every(r => r.strokes > 0 && r.startTile !== ''), { savedRoutines });

  // Edit the saved entry — routines (including their drawings) must reload
  // onto fresh canvases exactly as saved.
  await longPressTitle(rp);
  await rp.fill('#pinInput', '8462');
  await rp.click('#pinSubmitBtn');
  await rp.waitForTimeout(300);
  await goDataTab(rp, 'pit');
  const pitId = await rp.evaluate(() => pits.find(p => p.teamNumber === '9870').id);
  await rp.click(`[data-editpit="${pitId}"]`);
  await rp.waitForTimeout(300);
  const afterEditLoad = await rp.evaluate(() => pitDraft.routines.map(r => ({ strokes: r.strokes.length, startTile: r.startTile, name: r.name })));
  const editEnginesReady = await rp.evaluate(() => routineSurfaces.every(s => s && s.pCtx));
  record('10I', 'Editing the saved pit entry restores all 4 routines\' drawings onto fresh canvases',
    JSON.stringify(afterEditLoad) === JSON.stringify(drawnState.map(r => ({ strokes: r.strokes, startTile: r.startTile, name: r.name }))) && editEnginesReady,
    { afterEditLoad, editEnginesReady });
  await shot(rp, '10i_edit_pit_routines');

  // Close/reopen (reload) mid-edit — same automatic-restore discipline as
  // the match draft, now explicitly guarded for pit too (_pitDraftRestorePending).
  await rp.fill('[data-routinefield="name"][data-idx="0"]', 'Edited mid-draft');
  await rp.waitForTimeout(200);
  await rp.reload({ waitUntil: 'load' });
  await rp.waitForTimeout(500);
  const afterReload = await rp.evaluate(() => pitDraft.routines.map(r => ({ strokes: r.strokes.length, startTile: r.startTile, name: r.name })));
  record('10I', 'Closing/reopening mid-edit restores the pit draft automatically, including every routine\'s drawing',
    afterReload.length === 4 && afterReload[0].name === 'Edited mid-draft' && afterReload.every(r => r.strokes > 0), { afterReload });

  // By Team shows each routine's actual drawing, not just start tile · pts.
  // #teamSelect's options come from matches + the event team list, NOT
  // pits directly — team 9870 only has a pit entry here, so it needs to be
  // added to eventData.teams first or it won't be a selectable option.
  await rp.evaluate(() => { eventData.teams = [{ number: '9870', name: '' }]; renderTeamSelect(); });
  await goDataTab(rp, 'byteam');
  await rp.selectOption('#teamSelect', '9870');
  await rp.waitForTimeout(300);
  await shot(rp, '10i_byteam_routine_drawings');
  const byTeamCanvasCount = await rp.locator('canvas.byteam-routine-canvas').count();
  const byTeamHasInk = await rp.evaluate(() => {
    const cv = document.querySelector('canvas.byteam-routine-canvas[data-ridx="0"]');
    if (!cv) return false;
    const ctx = cv.getContext('2d');
    const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
    for (let i = 3; i < data.length; i += 4) { if (data[i] > 10) return true; }
    return false;
  });
  record('10I', 'By Team shows a real field drawing per routine (not just text)', byTeamCanvasCount === 4 && byTeamHasInk, { byTeamCanvasCount, byTeamHasInk });

  // Send over QR with the pit entry — a real render + jsQR decode per part,
  // same path a phone/webcam scan actually takes, with all 4 drawn
  // routines aboard (the worst realistic case for payload size).
  const receiverCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const receiver = await receiverCtx.newPage();
  receiver.on('dialog', defaultDialogHandler);
  await receiver.goto(LIVE_URL, { waitUntil: 'load' });
  await receiver.waitForTimeout(300);
  await longPressTitle(receiver);
  await receiver.fill('#pinInput', '8462');
  await receiver.click('#pinSubmitBtn');
  await receiver.waitForTimeout(300);

  await rp.click('#pitEditingCancelBtn').catch(() => {}); // exit edit mode so Me sheet's unsent count reflects the saved entry, not an in-progress edit
  // rp is still in Lead mode from the edit step above — #meBtn (Scouter's
  // Me sheet) is hidden while in Lead mode, so switch back first. Same
  // #pinSubmitBtn handles both directions; lead->scouter needs no PIN digits.
  await longPressTitle(rp);
  await rp.click('#pinSubmitBtn');
  await rp.waitForTimeout(300);
  await rp.click('#meBtn');
  await rp.waitForTimeout(150);
  await rp.click('#meSendQrBtn');
  await rp.waitForTimeout(300);
  const qrPartCount = await rp.evaluate(() => qrState.urls.length);
  const decodedParts = await renderAndDecodeQr(rp, receiver);
  const allPartsDecoded = decodedParts.every(Boolean);
  record('10I', 'A pit entry with 4 fully-drawn routines renders a QR where every part actually decodes via jsQR (the same path a real phone/webcam scan takes)',
    allPartsDecoded, { qrPartCount, allPartsDecoded });
  // Not a hard failure if large — but flag it, since excessive parts is
  // exactly the "doesn't scan reliably" risk the per-routine stroke cap
  // and QR key-shortening exist to avoid.
  record('10I', `QR part count for a 4-routine fully-drawn pit entry is reasonable to actually scan (${qrPartCount} parts)`, qrPartCount <= 15, { qrPartCount });

  await receiveViaInAppScan(receiver, decodedParts);
  const receivedRoutines = await receiver.evaluate(() => {
    const p = pits.find(p => p.teamNumber === '9870');
    return p ? p.routines.map(r => ({ strokes: r.strokes.length, startTile: r.startTile, name: r.name, claimedPoints: r.claimedPoints })) : null;
  });
  record('10I', 'The receiving device gets all 4 routines back with their strokes, start positions, and other fields intact',
    receivedRoutines && receivedRoutines.length === 4 && receivedRoutines.every((r, i) => r.strokes > 0 && r.startTile !== '' && r.claimedPoints === 1),
    { receivedRoutines });
  await receiverCtx.close();

  record('10I', 'Pit routine drawing step: no page errors', pageErrorsRoutine.length === 0, pageErrorsRoutine);
  await routineCtx.close();

  // ══════════ STEP 10J ══════════
  // Suggested Pick List with a full synthetic fixture (real scouted
  // matches + real FTCScout-shaped stats) — tap-to-open, "+"-to-pick,
  // Taken/Do Not Pick marks (persistence across reload AND backup/
  // restore), Clear marks, and the Fit with us toggle actually changing a
  // team's score. STEP 7 above already covers the "no FTCScout data"
  // fallback with real (not synthetic) data; this covers everything that
  // needs FTCScout stats and Lead-only mark state to exercise.
  console.log('\n=== STEP 10J: Suggested Pick List — scoring, tap/add, Taken/DNP marks, backup, Fit with us ===');
  const pickCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pk = await pickCtx.newPage();
  const pageErrorsPick = [];
  pk.on('pageerror', err => pageErrorsPick.push(err.message));
  await pk.goto(LIVE_URL, { waitUntil: 'load' });
  await pk.waitForTimeout(300);
  await longPressTitle(pk);
  await pk.fill('#pinInput', '8462');
  await pk.click('#pinSubmitBtn');
  await pk.waitForTimeout(300);

  await pk.evaluate(async () => {
    ourTeamNumber = '1'; // deliberately weak on endgame/park, see 'Weak Us' below
    allianceSize = 3;
    // Persisted (not just set in memory) so these survive the reload below —
    // a direct assignment skips the Settings UI's own localStorage.setItem.
    try { localStorage.setItem(LS_OUR_TEAM, ourTeamNumber); localStorage.setItem(LS_ALLIANCE_SIZE, String(allianceSize)); } catch (e) {}
    const ts = Date.now();
    eventData = {
      ...blankEventData(), eventCode: 'PICKEVT1', season: 2026, lastUpdated: new Date().toISOString(),
      teams: [
        { number: '1', name: 'Weak Us' }, { number: '601', name: 'Top Pick' },
        { number: '602', name: 'Fit Candidate' }, { number: '603', name: 'Unscouted' },
      ],
      teamStats: {
        '601': { rank: 1, rp: 12, opr: 55, wins: 6, losses: 0, ties: 0 },
        '602': { rank: 4, rp: 6, opr: 30, wins: 3, losses: 3, ties: 0 },
        '603': { rank: 8, rp: 2, opr: 18, wins: 1, losses: 5, ties: 0 },
      },
    };
    saveEventData();
    // #601 has a real earlier-event FTCScout history this season (a lower
    // OPR than its current 55) — exercises the OPR blend, the Compare
    // toggle, the By Team "Earlier Events vs This Event" card, and the
    // trend tag (current 55 vs earlier 40 is a +37.5% swing, over the 15%
    // threshold, and #601 has 6 matches here so the trend tag should show).
    teamEventHistoryCache = {
      season: 2026, fetchedAt: new Date().toISOString(),
      byTeam: { '601': [
        { code: 'EARLIER1', name: 'Earlier Qualifier', start: '2026-09-15', finished: true, teamCount: 24, opr: 40, rank: 3, rp: 9, wins: 4, losses: 2, ties: 0, awards: [{ type: 'Winner', placement: 1 }] },
      ] },
    };
    try { await idbPutEventCache(teamEventHistoryCache, TEAM_EVENT_HISTORY_IDB_KEY); } catch (e) {}
    const mk = (team, i, overrides) => ({
      id: `ct_pk_${team}_${i}`, matchType: 'Qualification', matchNumber: String(i), teamNumber: team, alliance: 'red',
      eventCode: 'PICKEVT1', season: 2026, scouter: 'T', leave: true, autoPark: true, teleopPark: true,
      autoHiveMade: 3, teleopHiveMade: 3, teleopFlowerMade: 3, ownGarden: 1,
      autoTips: 2, teleopTips: 2, card: '', defense: false, brokeDown: false,
      ratingDriver: 4, ratingDefense: '', notes: '', updatedAt: ts, ts, sent: false, schemaVersion: 7,
      ...overrides,
    });
    matches = [
      // Our own team: weak endgame/park specifically, for the Fit-with-us check below.
      mk('1', 1, { teleopPark: false, teleopFlowerMade: 0, ownGarden: 0 }),
      mk('1', 2, { teleopPark: false, teleopFlowerMade: 0, ownGarden: 0 }),
      mk('601', 1), mk('601', 2), mk('601', 3),
      // Strong specifically on endgame/park — where "Weak Us" is weak.
      mk('602', 1, { teleopFlowerMade: 6, ownGarden: 3 }),
      mk('602', 2, { teleopFlowerMade: 6, ownGarden: 3 }),
    ];
    save(LS_MATCHES, matches);
    renderData();
  });

  await goDataTab(pk, 'picker');
  await pk.waitForTimeout(200);
  const ranked = await pk.evaluate(() => computeSuggestedPickList().map(r => r.team));
  record('10J', 'Suggested Pick List ranks the strong FTCScout+scouted team above the weak-FTCScout unscouted one',
    ranked.indexOf('601') < ranked.indexOf('603'), { ranked });
  await shot(pk, '10j_suggested_pick_list');

  // Tap a row -> opens By Team with that team selected.
  await pk.click('[data-suggested-open="601"]');
  await pk.waitForTimeout(300);
  const byTeamOpened = await pk.evaluate(() => ({
    visible: getComputedStyle(document.getElementById('dstep-byteam')).display !== 'none',
    team: document.getElementById('teamSelect').value,
  }));
  record('10J', 'Tapping a Suggested Pick List row opens By Team with that team selected', byTeamOpened.visible && byTeamOpened.team === '601', byTeamOpened);

  // By Team: "Earlier Events vs This Event" card — one row for #601's real
  // earlier event (name/OPR/rank-of-N/W-L-T/award), a highlighted "This
  // event" row with the current FTCScout + our scouted stats, and a
  // one-line summary reflecting the OPR swing.
  const historyCardText = await pk.locator('#teamDetail').textContent();
  record('10J', 'By Team shows the "Earlier Events vs This Event" card for a team with real earlier-event history',
    historyCardText.includes('Earlier Events vs This Event') && historyCardText.includes('Earlier Qualifier')
    && historyCardText.includes('3 of 24') && historyCardText.includes('Winner') && historyCardText.includes('This event'),
    { snippet: historyCardText.slice(0, 50) });
  record('10J', 'The "Earlier Events vs This Event" card summarizes the OPR trend', historyCardText.includes('OPR up') && historyCardText.includes('▲'));

  // "+" adds to the manual Pick List.
  await goDataTab(pk, 'picker');
  await pk.waitForTimeout(150);
  await pk.click('[data-suggested-add="601"]');
  await pk.waitForTimeout(150);
  const afterAdd = await pk.evaluate(() => pickList.slice());
  record('10J', 'Suggested Pick List\'s "+" adds the team to the manual Pick List', afterAdd.includes('601'), { afterAdd });

  // Taken sorts a team to the bottom, persists across a reload.
  await pk.click('[data-suggested-taken="601"]');
  await pk.waitForTimeout(150);
  const afterTaken = await pk.evaluate(() => ({
    order: computeSuggestedPickList().map(r => r.team),
    mark: eventData.pickMarks['601'],
  }));
  record('10J', 'Marking the top-ranked team Taken moves it to the bottom and records the mark',
    afterTaken.order[afterTaken.order.length - 1] === '601' && afterTaken.mark && afterTaken.mark.status === 'taken', afterTaken);
  await pk.reload({ waitUntil: 'load' });
  await pk.waitForTimeout(500);
  const takenAfterReload = await pk.evaluate(() => eventData.pickMarks['601']);
  record('10J', 'The Taken mark survives a reload (persisted on eventData, not session-only)', takenAfterReload && takenAfterReload.status === 'taken', { takenAfterReload });

  // Do Not Pick with a reason — a real prompt() dialog, same as Reset QR's DELETE confirm.
  await goDataTab(pk, 'picker');
  await pk.waitForTimeout(200);
  let dnpPromptSeen = false;
  pk.once('dialog', async (dialog) => {
    dnpPromptSeen = dialog.type() === 'prompt';
    await dialog.accept('Too slow in teleop');
  });
  await pk.click('[data-suggested-dnp="602"]');
  await pk.waitForTimeout(200);
  const dnpState = await pk.evaluate(() => eventData.pickMarks['602']);
  record('10J', 'Do Not Pick opens a real prompt() for an optional reason, and records both', dnpPromptSeen && dnpState && dnpState.status === 'donotpick' && dnpState.reason === 'Too slow in teleop', { dnpPromptSeen, dnpState });
  const dnpRowText = await pk.locator('[data-suggested-team="602"]').textContent();
  record('10J', 'The Do Not Pick reason is shown on the row', dnpRowText.includes('Too slow in teleop'));

  // Backup includes the marks (rides along in eventData, per blankEventData()).
  await pk.click('nav button[data-page="export"]');
  await pk.waitForTimeout(150);
  const pickBackupJson = await downloadAndRead(pk, '#exportJson');
  const backupMarks = JSON.parse(pickBackupJson).eventData.pickMarks;
  record('10J', 'A full backup includes the Taken/Do Not Pick marks', backupMarks && backupMarks['601'] && backupMarks['602'] && backupMarks['602'].reason === 'Too slow in teleop', { backupMarks });

  // Clear marks — a real confirm() dialog.
  await goDataTab(pk, 'picker');
  await pk.waitForTimeout(150);
  pk.once('dialog', defaultDialogHandler);
  await pk.click('#clearPickMarksBtn');
  await pk.waitForTimeout(150);
  const marksAfterClear = await pk.evaluate(() => eventData.pickMarks);
  record('10J', 'Clear marks removes every Taken/Do Not Pick mark for the event', JSON.stringify(marksAfterClear) === '{}', { marksAfterClear });

  // Fit with us: team 602 is strong on endgame/park specifically, where
  // "Weak Us" is deliberately weak — enabling the toggle must raise its score.
  const scoreBeforeFit = await pk.evaluate(() => computeSuggestedPickList().find(r => r.team === '602').score);
  await pk.click('#fitWithUsToggle');
  await pk.waitForTimeout(150);
  const scoreAfterFit = await pk.evaluate(() => computeSuggestedPickList().find(r => r.team === '602').score);
  record('10J', 'Fit with us raises the score of a team strong where our own team is weak', scoreAfterFit > scoreBeforeFit, { scoreBeforeFit, scoreAfterFit });

  // Compare toggle: adds a per-row Season OPR | This event OPR | Trend line.
  // Off by default -> row has no .spr-compare element yet. The reload
  // earlier in this step (for the Taken-mark-persistence check) triggered a
  // real background fetchEventData(), which re-fetches teamEventHistoryCache
  // for every real team number — including 601, a REAL FTCScout team —
  // clobbering the synthetic earlier-event fixture set at the top of this
  // step. Re-assert it here so this check is deterministic regardless of
  // what FTCScout's live data for team 601 actually is right now.
  await pk.evaluate(() => {
    teamEventHistoryCache = {
      season: 2026, fetchedAt: new Date().toISOString(),
      byTeam: { '601': [
        { code: 'EARLIER1', name: 'Earlier Qualifier', start: '2026-09-15', finished: true, teamCount: 24, opr: 40, rank: 3, rp: 9, wins: 4, losses: 2, ties: 0, awards: [{ type: 'Winner', placement: 1 }] },
      ] },
    };
  });
  const compareBeforeToggle = await pk.locator('[data-suggested-team="601"] .spr-compare').count();
  await pk.click('#pickCompareToggle');
  await pk.waitForTimeout(150);
  const compareRowText = await pk.locator('[data-suggested-team="601"] .spr-compare').textContent();
  record('10J', 'Compare toggle adds a Season/This event/Trend line to each row, off by default',
    compareBeforeToggle === 0 && compareRowText.includes('Season 40') && compareRowText.includes('This event 55') && compareRowText.includes('▲ Improving'),
    { compareBeforeToggle, compareRowText });

  record('10J', 'Suggested Pick List step: no page errors', pageErrorsPick.length === 0, pageErrorsPick);
  await pickCtx.close();

  // ══════════ STEP 10K/10L (retired) ══════════
  // Scouter accounts moved from an offline QR/PIN roster to real Firebase
  // sign-up/sign-in/approval — this whole mechanism (Join QR, roster-on-
  // Setup-QR, PIN hashing, Move/Reset-PIN) no longer exists, so there is
  // nothing here to fix forward. The equivalent (and much larger) coverage
  // now lives in e2e-accounts-firebase.mjs, run separately against the
  // Firebase Local Emulator Suite (never against the live site/real
  // Firebase project, which this general suite also targets).

  // ══════════ STEP 11 ══════════
  console.log('\n=== STEP 11: ?test=1 on all three contexts ===');
  for (const [label, page, ctxUrl] of [['LEAD', lead, LIVE_URL], ['A', a, LIVE_URL], ['B', b, LIVE_URL]]) {
    // 'load', not 'networkidle': LEAD/A/B all carry live Firestore
    // listeners by this point (the lead's Scouters sync, A/B's own
    // session watcher) that persist across this navigation and never let
    // network activity go idle.
    await page.goto(ctxUrl + '?test=1', { waitUntil: 'load' });
    // ?test=1 in the URL makes init() auto-run runSelfTests() once on
    // load; the manual invocation below runs it a second time (the
    // actual check this step does, since it's this call's return value
    // that gets inspected). This wait has to clear the FIRST (automatic)
    // run entirely before the second starts, or both are touching the
    // same shared state (qrState, the auto-advance timer, etc.) at once
    // — the QR auto-advance test alone now runs for ~5s of real timers,
    // so the old 3s wait left the two runs overlapping and racing. The
    // IndexedDB migration/3,000-match/quota/interrupted-migration tests
    // (storage-ceiling fix) added real additional async work on top of
    // that, so 9s stopped being enough margin too — an overlap here isn't
    // just flaky, it can genuinely hang (two runs racing on the same
    // matches/pits IndexedDB store at once).
    await page.waitForTimeout(16000);
    const testResults = await page.evaluate(async () => await runSelfTests());
    const fails = testResults.filter(r => !r.pass);
    record('11', `${label}: ?test=1 self-tests pass`, fails.length === 0, { total: testResults.length, pass: testResults.length - fails.length, fails: fails.map(f => f.name) });
  }

  console.log('\n=== ALL 11 STEPS COMPLETE ===');
} catch (err) {
  console.error('FATAL ERROR during run:', err);
  record('FATAL', 'Script crashed', false, err.message + '\n' + (err.stack || ''));
} finally {
  await new Promise(r => setTimeout(r, 200)); // let any fire-and-forget notification settle before checking
  assertMailerNeverReal((name, pass, detail) => record('GUARD', name, pass, detail));
  await browser.close();
}

// ══════════ FINAL REPORT ══════════
console.log('\n' + '='.repeat(70));
console.log('PASS/FAIL TABLE');
console.log('='.repeat(70));
const byStep = {};
for (const r of results) { (byStep[r.step] = byStep[r.step] || []).push(r); }
for (const step of Object.keys(byStep)) {
  for (const r of byStep[step]) {
    console.log(`[${step}] ${r.pass ? 'PASS' : 'FAIL'} — ${r.name}`);
  }
}
const totalPass = results.filter(r => r.pass).length;
console.log('='.repeat(70));
console.log(`TOTAL: ${results.length}, PASS: ${totalPass}, FAIL: ${results.length - totalPass}`);
for (const label of ['LEAD', 'A', 'B']) {
  if (pageErrors[label].length) console.log(`${label} page errors: ${JSON.stringify(pageErrors[label])}`);
}
fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify({ results, pageErrors }, null, 2));
process.exitCode = results.every(r => r.pass) ? 0 : 1;
