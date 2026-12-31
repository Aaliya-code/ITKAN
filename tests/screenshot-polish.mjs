// Walks every page/overlay in biobuzz.html and screenshots each at phone
// and desktop widths, for a before/after visual-polish comparison. Not a
// correctness test — failures here are logged and skipped, never thrown,
// so one missing view never stops the rest of the run.
import { chromium } from 'playwright';
import { installAutoSignIn } from './auto-signin.mjs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = process.argv[2]; // e.g. .../screenshots-polish/before
const APP_URL = process.env.BIOBUZZ_TEST_URL || 'http://localhost:8099/biobuzz.html';
if (!OUT_DIR) { console.error('Usage: node screenshot-polish.mjs <outDir>'); process.exit(1); }

const WIDTHS = { phone: { width: 390, height: 2400 }, desktop: { width: 1440, height: 2000 } };

async function shot(page, name) {
  try {
    await page.screenshot({ path: path.join(OUT_DIR, `${name}.png`) });
    console.log(`  ok: ${name}`);
  } catch (e) {
    console.log(`  SCREENSHOT FAILED: ${name} :: ${e.message.split('\n')[0]}`);
  }
}

async function longPressTitle(page) {
  const box = await page.locator('#headerTitle').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(1200);
  await page.mouse.up();
  await page.waitForTimeout(150);
}

async function closeOverlays(page) {
  await page.evaluate(() => {
    document.querySelectorAll('.review-overlay').forEach(el => { el.style.display = 'none'; });
  });
}

const CSV = 'type,match,red1,red2,blue1,blue2\nQ,1,101,102,201,202\nQ,2,103,104,203,204\nQ,3,105,106,205,206';

async function setup(page) {
  await page.goto(APP_URL, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  await longPressTitle(page);
  await shot(page, 'overlay-pin-entry');
  await page.fill('#pinInput', '8462');
  await page.click('#pinSubmitBtn');
  await page.waitForTimeout(300);

  // Export: open section 5, set station/team, import schedule.
  await page.click('nav button[data-page="export"]');
  await page.waitForTimeout(200);
  await page.evaluate(() => { document.getElementById('exportSection5').open = true; });
  await page.waitForTimeout(150);
  await page.click('[data-station="Red 1"]');
  await page.fill('#ourTeamNumber', '101');
  await page.fill('#scheduleCsvInput', CSV);
  await page.click('#scheduleImportBtn');
  await page.waitForTimeout(200);
  await page.evaluate(() => { document.getElementById('exportSection5').open = false; });

  // A saved match entry so review/data screens have real content.
  await page.click('nav button[data-page="scout"]');
  await page.waitForTimeout(200);
  await page.click('#page-scout .step-nav button[data-step="auto"]').catch(() => {});
  await page.evaluate(async () => {
    draft.teamNumber = '101'; draft.matchNumber = '1'; draft.alliance = 'red'; draft.matchType = 'Qualification';
    draft.autoHiveMade = 3; draft.teleopHiveMade = 5; draft.teleopFlowerMade = 2; draft.ratingDriver = 4;
    await performActualSave();
  });
  await page.waitForTimeout(150);

  // A saved pit entry too.
  await page.evaluate(() => {
    pits.push({ id: 'p1', teamNumber: '101', teamName: 'Test Team', updatedAt: new Date().toISOString(), ts: new Date().toISOString() });
    save(LS_PIT, pits);
  });
}

async function run() {
  const browser = installAutoSignIn(await chromium.launch());
  for (const [widthName, viewport] of Object.entries(WIDTHS)) {
    console.log(`\n=== ${widthName} (${viewport.width}x${viewport.height}) ===`);
    const ctx = await browser.newContext({ viewport });
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept());
    try {
      await setup(page);

      // ── 4 main pages ──
      await page.click('nav button[data-page="scout"]');
      await page.waitForTimeout(200);
      await shot(page, `${widthName}-scout-setup`);
      for (const step of ['auto', 'teleop', 'endgame']) {
        await page.click(`#page-scout .step-nav button[data-step="${step}"]`).catch(() => {});
        await page.waitForTimeout(150);
        await shot(page, `${widthName}-scout-${step}`);
      }

      await page.click('nav button[data-page="pit"]');
      await page.waitForTimeout(200);
      await shot(page, `${widthName}-pit`);
      await page.fill('#p-teamNumber', '101').catch(() => {});
      await page.waitForTimeout(200);
      await shot(page, `${widthName}-pit-team-selected`);
      await closeOverlays(page);

      await page.click('nav button[data-page="data"]');
      await page.waitForTimeout(300);
      for (const tab of ['rankings', 'matches', 'averages', 'byteam', 'alliance', 'compat', 'picker', 'pit', 'coverage']) {
        await page.click(`#page-data .step-nav button[data-dstep="${tab}"]`).catch(() => {});
        await page.waitForTimeout(200);
        await shot(page, `${widthName}-data-${tab}`);
      }

      await closeOverlays(page);
      await page.click('nav button[data-page="export"]');
      await page.waitForTimeout(200);
      await shot(page, `${widthName}-export-collapsed`);
      await page.evaluate(() => { document.getElementById('exportSection5').open = true; });
      await page.waitForTimeout(150);
      await shot(page, `${widthName}-export-section5-open`);
      await page.evaluate(() => { document.getElementById('exportSection5').open = false; });

      // ── Me sheet ──
      await page.evaluate(() => { document.getElementById('meSheet').style.display = 'block'; });
      await page.waitForTimeout(150);
      await shot(page, `${widthName}-overlay-me-sheet`);
      await closeOverlays(page);

      // ── Review screen ──
      await closeOverlays(page);
      await page.click('nav button[data-page="scout"]');
      await page.waitForTimeout(150);
      await page.evaluate(() => {
        draft.autoHiveMade = 2; draft.teleopHiveMade = 4; draft.teleopFlowerMade = 1; draft.ratingDriver = 5;
        openReviewScreen();
      });
      await page.waitForTimeout(200);
      await shot(page, `${widthName}-overlay-review`);
      await closeOverlays(page);
      // Actually save it — otherwise every later nav click trips the app's
      // own "unsaved changes" guard (confirmSaveFirstOverlay) for real.
      await page.evaluate(() => performActualSave());
      await page.waitForTimeout(150);

      // ── QR overlay (Export > Show Setup QR) ──
      await closeOverlays(page);
      await page.click('nav button[data-page="export"]');
      await page.waitForTimeout(150);
      await page.click('#showSetupQrBtn').catch(() => {});
      await page.waitForTimeout(300);
      await shot(page, `${widthName}-overlay-qr`);
      await closeOverlays(page);

      // ── Scanner overlay ──
      await page.click('#scanQrBtn').catch(() => {});
      await page.waitForTimeout(300);
      await shot(page, `${widthName}-overlay-scanner`);
      await closeOverlays(page);

      // ── Scouters overlay ──
      await page.click('#openScoutersBtn').catch(() => {});
      await page.waitForTimeout(300);
      await shot(page, `${widthName}-overlay-scouters`);

      // ── Assign stations overlay ──
      await page.click('#assignStationsBtn').catch(() => {});
      await page.waitForTimeout(300);
      await shot(page, `${widthName}-overlay-assign-stations`);
      await closeOverlays(page);

      // ── Event picker overlay ──
      await page.click('#pickEventBtn').catch(() => {});
      await page.waitForTimeout(300);
      await shot(page, `${widthName}-overlay-event-picker`);
      await closeOverlays(page);

      // ── Who-Are-You overlay (force open — real trigger is a fresh/signed-out device) ──
      await page.evaluate(() => { wayMode = 'ready'; renderWhoAreYou(); document.getElementById('whoAreYouOverlay').style.display = 'block'; });
      await page.waitForTimeout(150);
      await shot(page, `${widthName}-overlay-who-are-you`);
      await closeOverlays(page);

      // ── Reset confirm overlay (forced) ──
      await page.evaluate(() => {
        document.getElementById('resetConfirmMessage').textContent = 'This device will be wiped.';
        document.getElementById('resetConfirmOverlay').style.display = 'block';
      });
      await page.waitForTimeout(150);
      await shot(page, `${widthName}-overlay-reset-confirm`);
      await closeOverlays(page);

      // ── Confirm-save-first overlay (forced) ──
      await page.evaluate(() => { document.getElementById('confirmSaveFirstOverlay').style.display = 'block'; });
      await page.waitForTimeout(150);
      await shot(page, `${widthName}-overlay-confirm-save-first`);
      await closeOverlays(page);

      // ── Coverage cell overlay (forced) ──
      await page.evaluate(() => { document.getElementById('coverageCellOverlay').style.display = 'block'; });
      await page.waitForTimeout(150);
      await shot(page, `${widthName}-overlay-coverage-cell`);
      await closeOverlays(page);

    } catch (e) {
      console.log(`FATAL during ${widthName}: ${e.message}`);
    }
    await ctx.close();
  }
  await browser.close();
}

await run();
console.log('\nDone.');
