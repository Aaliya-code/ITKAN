// End-to-end test of the Firebase-backed scouter accounts feature — sign
// up, pending approval, sign in, taken username, denied, forgot password,
// one-session-per-account, deactivate-while-online, and a persisted
// offline session — all driven through the REAL app UI in real Playwright
// browser contexts, against the Firebase Local Emulator Suite (NEVER
// against the live site/real Firebase project, which would write real
// test accounts into production data).
//
// Run with the emulators + a local static server already up:
//   firebase emulators:start --only firestore,auth --project demo-biobuzz
//   python3 -m http.server 8099   (from the repo root)
//   node tests/e2e-accounts-firebase.mjs
//
// The lead/owner account can't be created by the app itself (becoming the
// first owner is a one-time manual Console edit in real life) — this
// script seeds it directly via @firebase/rules-unit-testing's admin
// bypass (Firestore) and the Auth emulator's REST signUp endpoint
// (Auth), exactly mirroring what a real one-time Console bootstrap does,
// never going through the app's own sign-up path for this one account.
import { chromium } from 'playwright';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { installMailerGuard, assertMailerNeverReal } from './mailer-guard.mjs';
import { installGotoRetry } from './goto-retry.mjs';
import { installImportReviewAutoAccept } from './import-review-autoclick.mjs';
import { openExportSection5 } from './open-export-section5.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.BIOBUZZ_TEST_URL || 'http://localhost:8099/biobuzz.html';
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(APP_URL)) {
  console.log('Refusing to run: APP_URL is not localhost/127.0.0.1 — this suite writes real accounts and must never target a real Firebase project.');
  process.exit(1);
}
const AUTH_EMULATOR = 'http://127.0.0.1:9099';
const FIRESTORE_HOST = '127.0.0.1';
const FIRESTORE_PORT = 8089;
const PROJECT_ID = 'demo-biobuzz';

const results = [];
function record(step, name, pass, detail) {
  results.push({ step, name, pass: !!pass });
  const detailStr = detail !== undefined ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500) : '';
  console.log(`${pass ? '✅ PASS' : '❌ FAIL'} [${step}] ${name}${detailStr}`);
}

async function clearEmulators() {
  await fetch(`http://${FIRESTORE_HOST}:${FIRESTORE_PORT}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
  await fetch(`${AUTH_EMULATOR}/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: 'DELETE' });
}

// Creates a real Firebase Auth user directly via the Auth emulator's REST
// API — the same wire protocol the app's own signUp() call uses, just
// invoked from Node instead of the browser, since this ONE account
// (the owner) is meant to already exist before the app ever runs.
async function adminCreateAuthUser(email, password) {
  const res = await fetch(`${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=any`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const data = await res.json();
  if (!data.localId) throw new Error('adminCreateAuthUser failed: ' + JSON.stringify(data));
  return data.localId;
}

const testEnv = await initializeTestEnvironment({
  projectId: PROJECT_ID,
  firestore: { rules: fs.readFileSync(path.join(__dirname, '../firestore.rules'), 'utf8'), host: FIRESTORE_HOST, port: FIRESTORE_PORT },
});
async function adminSeedFirestore(uid, scouterId, { username, name, role = 'scouter', status = 'active', isOwner = false }) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection('authLinks').doc(uid).set({ scouterId });
    await db.collection('scouters').doc(scouterId).set({
      name, username, status, role, isOwner, sessionId: '', deviceId: '', sessionChangedAt: '',
      resetRequested: false, resetRequestedAt: null, resetAllowed: false, createdAt: new Date().toISOString(),
    });
    await db.collection('usernames').doc(username.toLowerCase()).set({ scouterId, uid, authEmail: `${username}.1@biobuzz-accounts.internal`, createdAt: new Date().toISOString() });
  });
}

await clearEmulators();
await testEnv.clearFirestore();

// Seed the owner/lead — mirrors the one-time manual Console bootstrap.
const ownerUid = await adminCreateAuthUser('owner1.1@biobuzz-accounts.internal', 'OwnerPass123');
await adminSeedFirestore(ownerUid, 'sc_owner', { username: 'owner1', name: 'Owner Lead', role: 'lead', isOwner: true });

const browser = installGotoRetry(installImportReviewAutoAccept(installMailerGuard(await chromium.launch())));
// Playwright has no built-in way to emulate PWA display-mode — this
// patches window.matchMedia so '(display-mode: standalone)' reports true
// BEFORE the page's own scripts ever run, which is all isStandaloneApp()
// (classic script) and the module script's isInstalledMode both check.
async function installedModeInitScript(ctx) {
  await ctx.addInitScript(() => {
    const orig = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      if (typeof query === 'string' && query.includes('display-mode: standalone')) {
        return { matches: true, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
      }
      return orig(query);
    };
  });
}
async function newPage({ installed = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  if (installed) await installedModeInitScript(ctx);
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('dialog', d => d.accept());
  await page.goto(APP_URL, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  return { ctx, page, pageErrors };
}
async function openWhoAreYou(page) {
  // #meBtn is hidden entirely on a lead-role device (applyRoleUI()) — its
  // own way to reach Who-Are-You is the Export page's Lead Account card
  // instead. A scouter-role device still uses the Me sheet as usual.
  const role = await page.evaluate(() => deviceRole);
  if (role === 'lead') {
    await page.click('nav button[data-page="export"]');
    await page.waitForTimeout(100);
    await openExportSection5(page);
    const signedIn = await page.evaluate(() => !!accountSession);
    if (signedIn) { await page.click('#leadAccountSignOutBtn'); await page.waitForTimeout(200); }
    await page.click('#leadAccountSignInBtn');
  } else {
    // A FAILED sign-in attempt leaves the overlay open (it never closes on
    // its own) — if a previous call already left it showing, #meBtn is
    // hidden behind it and clicking would hang; just re-show it directly.
    const alreadyOpen = await page.evaluate(() => document.getElementById('whoAreYouOverlay').style.display !== 'none');
    if (alreadyOpen) {
      await page.evaluate(() => showWhoAreYouScreen());
    } else {
      await page.click('#meBtn');
      await page.waitForTimeout(100);
      await page.evaluate(() => { document.getElementById('meSheet').style.display = 'none'; showWhoAreYouScreen(); });
    }
  }
  await page.waitForTimeout(100);
}
async function signUp(page, { name, username, password }) {
  await openWhoAreYou(page);
  await page.evaluate(() => { wayMode = 'signup'; renderWhoAreYou(); });
  await page.fill('#waySignUpName', name);
  await page.fill('#waySignUpUsername', username);
  await page.fill('#waySignUpPassword', password);
  await page.fill('#waySignUpPassword2', password);
  await page.click('#waySignUpBtn');
  await page.waitForTimeout(400);
}
async function signIn(page, { username, password }) {
  await openWhoAreYou(page);
  await page.evaluate(() => { wayMode = 'signin'; renderWhoAreYou(); });
  await page.fill('#waySignInUsername', username);
  await page.fill('#waySignInPassword', password);
  await page.click('#waySignInBtn');
  await page.waitForTimeout(400);
}
// Rows don't carry a username data-attribute — they're matched by the
// visible "@username" text (scouterRowHtml's own row markup) and acted on
// via the one real button inside that specific row, same as a lead would
// actually tap.
async function leadRowAction(leadPage, username, attr) {
  // finishWhoAreYou() (now automatic right after sign-in, item 5) always
  // lands on the Scout page regardless of role, so the lead needs an
  // explicit nav back to Export before #openScoutersBtn is reachable.
  await leadPage.click('nav button[data-page="export"]');
  await leadPage.waitForTimeout(100);
  await leadPage.click('#openScoutersBtn');
  await leadPage.waitForTimeout(200);
  await leadPage.locator('#scoutersOverlay .review-row', { hasText: `@${username}` }).locator(`[${attr}]`).click();
  await leadPage.waitForTimeout(300);
  await leadPage.click('#scoutersCloseBtn');
}
const leadApprove = (p, u) => leadRowAction(p, u, 'data-scouter-approve');
const leadDeny = (p, u) => leadRowAction(p, u, 'data-scouter-deny');
const leadDeactivate = (p, u) => leadRowAction(p, u, 'data-scouter-deactivate');
const leadPromote = (p, u) => leadRowAction(p, u, 'data-scouter-promote');
// "Allow password reset" now shows the one-time code via a real alert()
// (never a toast — it has to stay up long enough to read aloud), which
// the lead page's default dialog handler would otherwise just swallow.
// Temporarily swap in a one-shot handler that captures the message text,
// then restore the default accept-everything handler.
async function leadAllowResetAndGetCode(leadPage, username) {
  await leadPage.click('nav button[data-page="export"]');
  await leadPage.waitForTimeout(100);
  await leadPage.click('#openScoutersBtn');
  await leadPage.waitForTimeout(200);
  // Two dialogs fire in sequence here: a confirm() first, then the code
  // alert() second — accept both, capturing whichever one's text has the
  // 8-digit code in it.
  let captured = '';
  leadPage.removeAllListeners('dialog');
  leadPage.on('dialog', d => { if (/\d{8}/.test(d.message())) captured = d.message(); d.accept(); });
  await leadPage.locator('#scoutersOverlay .review-row', { hasText: `@${username}` }).locator('[data-scouter-allowreset]').click();
  await leadPage.waitForTimeout(300);
  leadPage.removeAllListeners('dialog');
  leadPage.on('dialog', d => d.accept());
  await leadPage.click('#scoutersCloseBtn');
  const match = captured.match(/(\d{8})/);
  if (!match) throw new Error('Could not find an 8-digit code in any dialog: ' + captured);
  return match[1];
}
// Item 11: the shared Cancel/red-Delete dialog (#confirmDeleteOverlay),
// not a native confirm()/prompt() pair anymore. confirmIt=true (default)
// taps Delete, the "this actually works" path — false taps Cancel
// instead, exercising cancellation.
async function leadDeleteAccount(leadPage, username, confirmIt = true) {
  await leadPage.click('nav button[data-page="export"]');
  await leadPage.waitForTimeout(100);
  await leadPage.click('#openScoutersBtn');
  await leadPage.waitForTimeout(200);
  await leadPage.locator('#scoutersOverlay .review-row', { hasText: `@${username}` }).locator('[data-scouter-delete]').click();
  await leadPage.waitForTimeout(200);
  await leadPage.click(confirmIt ? '#confirmDeleteGoBtn' : '#confirmDeleteCancelBtn');
  await leadPage.waitForTimeout(400);
  await leadPage.click('#scoutersCloseBtn');
}

try {
  // ══════════ Lead device: sign in as the seeded owner (via the universal
  // sign-in gate, shown automatically at load) + PIN-unlock ══════════
  // The gate blocks everything, including the title's long-press PIN
  // trigger, until someone is signed in — so signing in comes FIRST now,
  // through the gate that's already up, and the PIN unlock (a separate,
  // purely device-local deviceRole toggle) only happens after.
  const { page: lead, pageErrors: leadErrors } = await newPage();
  await signIn(lead, { username: 'owner1', password: 'OwnerPass123' });
  await lead.waitForTimeout(200);
  await (async () => {
    const box = await lead.locator('#headerTitle').boundingBox();
    await lead.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await lead.mouse.down();
    await lead.waitForTimeout(1200);
    await lead.mouse.up();
  })();
  await lead.fill('#pinInput', '8462');
  await lead.click('#pinSubmitBtn');
  await lead.waitForTimeout(200);
  const leadSignedIn = await lead.evaluate(() => ({ role: deviceRole, mode: wayMode, acctRole: accountSession && accountSession.role }));
  record('setup', 'Lead device: PIN unlock + Firebase sign-in as the seeded owner', leadSignedIn.role === 'lead' && leadSignedIn.mode === 'ready' && leadSignedIn.acctRole === 'lead', leadSignedIn);

  // ══════════ Sign up -> pending -> lead approves -> sign in -> main page ══════════
  const { page: mia, pageErrors: miaErrors } = await newPage();
  await signUp(mia, { name: 'Mia Student', username: 'mia_student', password: 'MiaPass123' });
  const miaPending = await mia.evaluate(() => wayMode);
  record('signup', 'Sign up shows the pending screen with a Check Again button', miaPending === 'pending' && await mia.locator('#wayCheckAgainBtn').isVisible());

  await leadApprove(lead, 'mia_student');
  // Mia is online with a live pending-watcher — approval should flip her
  // to the main screen on its own, no Check Again tap needed.
  await mia.waitForTimeout(600);
  const miaAfterApproval = await mia.evaluate(() => ({ mode: wayMode, name: accountSession && accountSession.name }));
  record('signup', 'Lead approves -> scouter\'s own device auto-advances to sign-in (live listener)', miaAfterApproval.mode === 'ready' && miaAfterApproval.name === 'Mia Student', miaAfterApproval);

  // ══════════ Taken username ══════════
  const { page: dupe } = await newPage();
  await signUp(dupe, { name: 'Someone Else', username: 'mia_student', password: 'OtherPass123' });
  const dupeHint = await dupe.locator('#waySignUpHint').textContent();
  record('signup', 'Taken username shows "That username is taken"', dupeHint.toLowerCase().includes('taken'), dupeHint);

  // ══════════ Denied ══════════
  const { page: deny } = await newPage();
  await signUp(deny, { name: 'Denied Dan', username: 'denied_dan', password: 'DanPass123' });
  await leadDeny(lead, 'denied_dan');
  await deny.waitForTimeout(600);
  const denyState = await deny.evaluate(() => ({ mode: wayMode, message: document.getElementById('wayDeniedMessageEl').textContent }));
  record('denied', 'Lead denies -> scouter sees the denied screen with a message', denyState.mode === 'denied' && denyState.message.length > 0, denyState);

  // ══════════ Forgot password -> lead allows -> new password works, old doesn't ══════════
  const { page: finn } = await newPage();
  await signUp(finn, { name: 'Finn Forgetful', username: 'finn_f', password: 'OldPass123' });
  await leadApprove(lead, 'finn_f');
  await finn.waitForTimeout(600);
  // Sign out so "forgot password" is tested from the logged-out state it's actually meant for.
  await finn.click('#meBtn');
  await finn.waitForTimeout(100);
  await finn.click('#meSwitchScouterBtn');
  await finn.waitForTimeout(300);
  await finn.evaluate(() => { wayMode = 'forgot'; renderWhoAreYou(); });
  await finn.fill('#wayForgotUsername', 'finn_f');
  await finn.click('#wayForgotSubmitBtn');
  await finn.waitForTimeout(300);
  const finnCode = await leadAllowResetAndGetCode(lead, 'finn_f');
  await finn.evaluate(() => { wayMode = 'resetpw'; renderWhoAreYou(); });
  await finn.fill('#wayResetPwUsername', 'finn_f');
  await finn.fill('#wayResetPwCode', finnCode);
  await finn.fill('#wayResetPwPassword', 'NewPass456');
  await finn.click('#wayResetPwSubmitBtn');
  await finn.waitForTimeout(800);
  const finnAfterReset = await finn.evaluate(() => ({ mode: wayMode, name: accountSession && accountSession.name, hint: document.getElementById('wayResetPwHint').textContent }));
  record('reset', 'Forgot password -> lead allows -> student sets a new password -> signed in', finnAfterReset.mode === 'ready' && finnAfterReset.name === 'Finn Forgetful', finnAfterReset);
  if (finnAfterReset.mode !== 'ready') {
    await finn.evaluate(async () => { try { await window.FB.signOutNow(); } catch (e) {} document.getElementById('whoAreYouOverlay').style.display = 'none'; });
  }
  await finn.click('#meBtn');
  await finn.waitForTimeout(100);
  await finn.click('#meSwitchScouterBtn');
  await finn.waitForTimeout(300);
  await signIn(finn, { username: 'finn_f', password: 'OldPass123' });
  const oldPwFails = await finn.evaluate(() => document.getElementById('waySignInHint').textContent);
  record('reset', 'Old password no longer works after reset', oldPwFails.length > 0 && oldPwFails.toLowerCase() !== 'signing in…', oldPwFails);
  await finn.evaluate(() => { wayMode = 'signin'; renderWhoAreYou(); });
  await signIn(finn, { username: 'finn_f', password: 'NewPass456' });
  const newPwWorks = await finn.evaluate(() => wayMode);
  record('reset', 'New password works', newPwWorks === 'ready');

  // ══════════ Wrong reset code is rejected through the real UI (not just the rules-level test) ══════════
  const { page: gwen } = await newPage();
  await signUp(gwen, { name: 'Gwen WrongCode', username: 'gwen_wc', password: 'GwenPass123' });
  await leadApprove(lead, 'gwen_wc');
  await gwen.waitForTimeout(600);
  await gwen.click('#meBtn');
  await gwen.waitForTimeout(100);
  await gwen.click('#meSwitchScouterBtn');
  await gwen.waitForTimeout(300);
  await leadAllowResetAndGetCode(lead, 'gwen_wc'); // real code generated+allowed, deliberately not used below
  await gwen.evaluate(() => { wayMode = 'resetpw'; renderWhoAreYou(); });
  await gwen.fill('#wayResetPwUsername', 'gwen_wc');
  await gwen.fill('#wayResetPwCode', '00000001'); // deliberately wrong (well-formed 8 digits, just not the real code)
  await gwen.fill('#wayResetPwPassword', 'NewGwenPass456');
  await gwen.click('#wayResetPwSubmitBtn');
  await gwen.waitForTimeout(800);
  const gwenAfterWrongCode = await gwen.evaluate(() => ({ mode: wayMode, hasSession: !!accountSession, hint: document.getElementById('wayResetPwHint').textContent }));
  record('reset', 'Wrong reset code is rejected through the real UI, with a clear error, not a silent success', gwenAfterWrongCode.mode === 'resetpw' && !gwenAfterWrongCode.hasSession && gwenAfterWrongCode.hint.length > 0 && gwenAfterWrongCode.hint.toLowerCase() !== 'setting new password…', gwenAfterWrongCode);

  // ══════════ Installed persistence: sign in, close, reopen OFFLINE -> still signed in ══════════
  const { page: pam, ctx: pamCtx } = await newPage({ installed: true });
  await signUp(pam, { name: 'Pam Persisted', username: 'pam_p', password: 'PamPass123' });
  await leadApprove(lead, 'pam_p');
  await pam.waitForTimeout(600);
  const pamBeforeClose = await pam.evaluate(() => wayMode);
  await pam.close(); // "closing the app"
  const pam2 = await pamCtx.newPage();
  await installedModeInitScript(pamCtx); // addInitScript doesn't apply retroactively to a context's EXISTING pages, but DOES apply to new ones in it — belt-and-suspenders for pam2 specifically
  await pamCtx.setOffline(true); // "reopen offline"
  await pam2.goto(APP_URL, { waitUntil: 'load' }).catch(() => {});
  await pam2.waitForTimeout(800);
  const pamAfterOfflineReopen = await pam2.evaluate(() => ({ hasSession: !!accountSession, name: accountSession && accountSession.name, online: navigator.onLine }));
  record('persist', 'Installed: sign in -> close -> reopen OFFLINE -> still signed in', pamBeforeClose === 'ready' && pamAfterOfflineReopen.hasSession && pamAfterOfflineReopen.name === 'Pam Persisted' && !pamAfterOfflineReopen.online, pamAfterOfflineReopen);
  await pamCtx.setOffline(false);

  // ══════════ Browser-tab persistence: in-memory — a reload OR closing the tab both require signing in again ══════════
  // inMemoryPersistence (item A): unlike the old browserSessionPersistence,
  // nothing survives even a same-tab reload — Chrome's own tab-restore
  // resurrecting sessionStorage (and silently signing a closed tab back
  // in) was exactly the bug this replaced it to fix, so a reload must
  // show the gate too, not just a closed-then-reopened tab.
  const { page: bea, ctx: beaCtx } = await newPage();
  await signUp(bea, { name: 'Bea Browser', username: 'bea_browser', password: 'BeaPass123' });
  await leadApprove(lead, 'bea_browser');
  await bea.waitForTimeout(600);
  await bea.reload({ waitUntil: 'load' });
  await bea.waitForTimeout(500);
  const beaAfterReload = await bea.evaluate(() => ({ hasSession: !!accountSession, overlayShown: document.getElementById('whoAreYouOverlay').style.display !== 'none', wayMode }));
  record('persist', 'Browser tab: reloading the SAME tab requires signing in again (in-memory persistence)', !beaAfterReload.hasSession && beaAfterReload.overlayShown && beaAfterReload.wayMode === 'signin', beaAfterReload);
  await beaCtx.close(); // "closing the tab/window"
  const { page: bea2 } = await newPage(); // a fresh context = "opening the link again"
  const beaFreshGate = await bea2.evaluate(() => ({ hasSession: !!accountSession, overlayShown: document.getElementById('whoAreYouOverlay').style.display !== 'none', wayMode }));
  record('persist', "Browser tab: closing the tab/window and opening the link again shows the gate (no session restored)", !beaFreshGate.hasSession && beaFreshGate.overlayShown && beaFreshGate.wayMode === 'signin', beaFreshGate);

  // ══════════ Item A: pagehide's best-effort release actually frees the slot for an immediate sign-in elsewhere ══════════
  // Real tab-close timing through Playwright's context.close() is itself
  // unreliable (no guarantee a pending Firestore write's network request
  // is even flushed before CDP tears the renderer down — the exact
  // "browsers give unload handlers no guarantee" caveat the app's own
  // pagehide comment already calls out) — that's a fact about this test
  // harness's close timing, not about whether the release mechanism
  // itself works. So this fires the SAME handler pagehide calls directly
  // via evaluate() and awaits it, then closes — deterministically testing
  // "does best-effort release work when it gets a chance to run" instead
  // of racing Playwright's teardown.
  const { page: cam, ctx: camCtx } = await newPage();
  await signUp(cam, { name: 'Cam Closer', username: 'cam_closer', password: 'CamPass123' });
  await leadApprove(lead, 'cam_closer');
  await cam.waitForTimeout(600);
  await cam.evaluate(() => window.FB.endSessionSelf(accountSession.scouterId, accountSession.sessionId, accountSession.sessionSecret));
  await camCtx.close();
  const { page: cam2 } = await newPage();
  const camImmediateSignIn = await (async () => {
    await signIn(cam2, { username: 'cam_closer', password: 'CamPass123' });
    return await cam2.evaluate(() => ({ mode: wayMode, hasSession: !!accountSession }));
  })();
  record('persist', 'Item A: the pagehide handler\'s release (endSessionSelf) frees the slot for an immediate sign-in elsewhere', camImmediateSignIn.mode === 'ready' && camImmediateSignIn.hasSession, camImmediateSignIn);

  // ══════════ ONE SESSION PER ACCOUNT, FIRST SESSION WINS: a second sign-in is refused, not a kick ══════════
  const { page: dev1 } = await newPage();
  await signUp(dev1, { name: 'Sam Shared', username: 'sam_shared', password: 'SamPass123' });
  await leadApprove(lead, 'sam_shared');
  await dev1.waitForTimeout(600);
  // Give dev1 an unsent entry before the second sign-in attempt, to confirm it's kept regardless.
  await dev1.evaluate(() => { matches.push({ id: 'e2e_fb_unsent_1', schemaVersion: 9, matchType: 'Qualification', matchNumber: '1', teamNumber: '1', alliance: 'red', ts: new Date().toISOString(), updatedAt: new Date().toISOString(), sent: false, scouterId: accountSession.scouterId, deviceId, sessionId: accountSession.sessionId }); save(LS_MATCHES, matches); });

  const { page: dev2 } = await newPage();
  await signIn(dev2, { username: 'sam_shared', password: 'SamPass123' });
  const dev2Refused = await dev2.evaluate(() => ({
    mode: wayMode, hasSession: !!accountSession,
    hint: document.getElementById('waySignInHint').textContent,
  }));
  const dev1StillSignedIn = await dev1.evaluate(() => ({ hasSession: !!accountSession, unsentKept: matches.some(m => m.id === 'e2e_fb_unsent_1' && !m.sent) }));
  record('session', 'First session wins: a second sign-in attempt is refused with a clear message, naming the other session', dev2Refused.mode === 'signin' && !dev2Refused.hasSession
    && /already signed in/i.test(dev2Refused.hint) && /browser/i.test(dev2Refused.hint), dev2Refused);
  record('session', "First session wins: the FIRST device's session is untouched, and its unsent entry is kept", dev1StillSignedIn.hasSession && dev1StillSignedIn.unsentKept, dev1StillSignedIn);

  // dev1 signs out for real -> the slot frees up -> dev2's retry now works.
  await dev1.evaluate(() => endAccountSession());
  await dev1.waitForTimeout(300);
  await signIn(dev2, { username: 'sam_shared', password: 'SamPass123' });
  const dev2AfterDev1SignsOut = await dev2.evaluate(() => wayMode);
  record('session', "First session wins: once the first device signs out, the second device's sign-in succeeds", dev2AfterDev1SignsOut === 'ready', { dev2AfterDev1SignsOut });

  // ══════════ Legacy session migration (through the real client code, not just the rules) ══════════
  // Simulates a device that signed in BEFORE the session-secret mechanism
  // shipped: a real, normal sign-in, then strip out sessionSecret (client
  // storage) and the sessions/{scouterId} doc (Firestore) to match exactly
  // what such a device's local state actually looks like, leaving
  // scouters.sessionActive/sessionId untouched — installed mode
  // specifically, since that's the case with no other safety net
  // (installed sessions never expire on their own; a browser session
  // would eventually free up via the 3-minute heartbeat-staleness
  // fallback regardless of any of this).
  const { page: leo, ctx: leoCtx, pageErrors: leoPageErrors } = await newPage({ installed: true });
  await signUp(leo, { name: 'Leo Legacy', username: 'leo_legacy', password: 'LeoPass123' });
  await leadApprove(lead, 'leo_legacy');
  await leo.waitForTimeout(600);
  const leoScouterId = await leo.evaluate(() => accountSession.scouterId);
  await leo.evaluate(({ key }) => {
    const s = JSON.parse(localStorage.getItem(key));
    delete s.sessionSecret;
    localStorage.setItem(key, JSON.stringify(s));
  }, { key: 'biobuzz2026_accountSession' });
  await testEnv.withSecurityRulesDisabled(async (ctx) => { await ctx.firestore().collection('sessions').doc(leoScouterId).delete(); });
  await leo.reload({ waitUntil: 'load' });
  await leo.waitForTimeout(1500); // maybeUpgradeLegacySession() runs at startup
  // withSecurityRulesDisabled() doesn't propagate its callback's return
  // value in this SDK version — assign to an outer-scoped `let` instead.
  let leoSessionsDocExists;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const snap = await ctx.firestore().collection('sessions').doc(leoScouterId).get();
    leoSessionsDocExists = snap.exists;
  });
  const leoClientSecret = await leo.evaluate(() => accountSession && accountSession.sessionSecret);
  record('legacy-migration', 'A legacy (pre-secret) installed session self-upgrades to a secret at startup, with sessionActive untouched', leoSessionsDocExists && !!leoClientSecret, { leoSessionsDocExists, hasClientSecret: !!leoClientSecret });

  await leo.evaluate(() => endAccountSession());
  await leo.waitForTimeout(400);
  let leoScouterDocAfterSignOut;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const snap = await ctx.firestore().collection('scouters').doc(leoScouterId).get();
    leoScouterDocAfterSignOut = snap.data();
  });
  record('legacy-migration', 'After self-upgrading, the real sign-out (proof-based, through the normal client path) actually lands in Firestore', leoScouterDocAfterSignOut.sessionActive === false, { sessionActive: leoScouterDocAfterSignOut.sessionActive });
  record('legacy-migration', 'No page errors on the legacy-migration device', leoPageErrors.length === 0, leoPageErrors);
  await leoCtx.close();

  // A SECOND legacy device — this one calls window.FB.endSessionSelf()
  // directly with NO secret at all (exactly what a device that never got
  // the chance to self-upgrade would pass), isolating endSessionSelf()'s
  // OWN bare-write fallback from the self-upgrade path tested above.
  const { page: lena, ctx: lenaCtx } = await newPage({ installed: true });
  await signUp(lena, { name: 'Lena Legacy2', username: 'lena_legacy2', password: 'LenaPass123' });
  await leadApprove(lead, 'lena_legacy2');
  await lena.waitForTimeout(600);
  const lenaScouterId = await lena.evaluate(() => accountSession.scouterId);
  await testEnv.withSecurityRulesDisabled(async (ctx) => { await ctx.firestore().collection('sessions').doc(lenaScouterId).delete(); });
  const lenaSessionId = await lena.evaluate(() => accountSession.sessionId);
  const lenaDirectResult = await lena.evaluate(async ({ scouterId, sessionId }) => {
    try { await window.FB.endSessionSelf(scouterId, sessionId, undefined); return 'ok'; }
    catch (e) { return 'fail: ' + e.message; }
  }, { scouterId: lenaScouterId, sessionId: lenaSessionId });
  let lenaScouterDocAfterSignOut;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const snap = await ctx.firestore().collection('scouters').doc(lenaScouterId).get();
    lenaScouterDocAfterSignOut = snap.data();
  });
  record('legacy-migration', "endSessionSelf()'s own bare-write fallback (called with no secret at all) lands the sign-out", lenaDirectResult === 'ok' && lenaScouterDocAfterSignOut.sessionActive === false, { lenaDirectResult, sessionActive: lenaScouterDocAfterSignOut.sessionActive });
  await lenaCtx.close();

  // ══════════ Deactivate while online ══════════
  await leadDeactivate(lead, 'sam_shared');
  await dev2.waitForTimeout(1500);
  const dev2AfterDeactivate = await dev2.evaluate(() => ({
    hasSession: !!accountSession,
    // Regression: the device used to just sit on the main screen signed
    // out, with no way back in except manually reopening Who-Are-You.
    gateShown: document.getElementById('whoAreYouOverlay').style.display !== 'none',
    wayMode,
  }));
  record('deactivate', 'Lead deactivates an active, online account -> it is signed out immediately', !dev2AfterDeactivate.hasSession);
  record('deactivate', 'Regression: a remote sign-out (deactivated) shows the sign-in screen right away, not the main screen',
    dev2AfterDeactivate.gateShown && dev2AfterDeactivate.wayMode === 'signin', dev2AfterDeactivate);

  // ══════════ Live role sync (no sign-out/in needed) ══════════
  // Regression: approving then promoting used to leave the device on
  // accountSession.role 'scouter' (no banner/lead sync) until it signed
  // out and back in — the session watcher now syncs role/isOwner/name
  // from the scouter doc live.
  const { page: polly } = await newPage();
  await signUp(polly, { name: 'Polly Promote', username: 'polly_promote', password: 'PollyPass123' });
  await leadApprove(lead, 'polly_promote');
  await polly.waitForTimeout(600);
  const pollyBeforePromote = await polly.evaluate(() => accountSession.role);
  record('role-sync', 'Before promotion: a freshly-approved scouter has accountSession.role \'scouter\'', pollyBeforePromote === 'scouter', { pollyBeforePromote });
  await leadPromote(lead, 'polly_promote');
  await polly.waitForTimeout(1500);
  const pollyAfterPromote = await polly.evaluate(() => ({ role: accountSession.role, name: accountSession.name }));
  record('role-sync', "A lead promoting a signed-in scouter reaches that device live — accountSession.role flips to 'lead' with no sign-out/in", pollyAfterPromote.role === 'lead', pollyAfterPromote);

  // A live name change (Rename) reaches the device the same way.
  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(100);
  await lead.click('#openScoutersBtn');
  await lead.waitForTimeout(200);
  lead.removeAllListeners('dialog');
  lead.on('dialog', d => d.accept('Polly Renamed'));
  await lead.locator('#scoutersOverlay .review-row', { hasText: '@polly_promote' }).locator('[data-scouter-rename]').click();
  await lead.waitForTimeout(300);
  lead.removeAllListeners('dialog');
  lead.on('dialog', d => d.accept());
  await lead.click('#scoutersCloseBtn');
  await polly.waitForTimeout(1000);
  const pollyNameAfterRename = await polly.evaluate(() => accountSession.name);
  record('role-sync', 'A live name change (Rename) also reaches the signed-in device', pollyNameAfterRename === 'Polly Renamed', { pollyNameAfterRename });
  await polly.evaluate(() => endAccountSession());

  // ══════════ First-time device, never signed in, offline ══════════
  const { ctx: freshCtx } = await newPage(); // loads once online so the service worker/assets are cached
  const freshPage2 = await freshCtx.newPage();
  await freshCtx.setOffline(true);
  await freshPage2.goto(APP_URL, { waitUntil: 'load' }).catch(() => {});
  await freshPage2.waitForTimeout(500);
  await openWhoAreYou(freshPage2);
  const freshOfflineMode = await freshPage2.evaluate(() => wayMode);
  const freshOfflineText = await freshPage2.locator('#wayOfflineFirstCard').textContent().catch(() => '');
  record('offline-first', 'A device that has never signed in, offline, shows "Sign in needs internet"', freshOfflineMode === 'offline-new' && freshOfflineText.toLowerCase().includes('internet'), { freshOfflineMode, freshOfflineText });
  await freshCtx.setOffline(false);

  // ══════════ Gate shown first, both modes — Sign In AND Create Account both visible ══════════
  for (const [label, opts] of [['browser', {}], ['standalone', { installed: true }]]) {
    const { page: gatePage } = await newPage(opts);
    const gateState = await gatePage.evaluate(() => ({
      overlayShown: document.getElementById('whoAreYouOverlay').style.display !== 'none',
      wayMode,
      signInVisible: getComputedStyle(document.getElementById('waySignInBtn')).display !== 'none',
      createAccountVisible: getComputedStyle(document.getElementById('wayGoSignupBtn')).display !== 'none',
    }));
    record('gate', `${label}: the sign-in gate is shown first, before anything else, with both Sign In and Create Account visible`,
      gateState.overlayShown && gateState.wayMode === 'signin' && gateState.signInVisible && gateState.createAccountVisible, gateState);
  }

  // ══════════ Different account on the same device — no mixing/losing unsent entries ══════════
  const { page: shared } = await newPage();
  await signUp(shared, { name: 'Xavier First', username: 'xavier_first', password: 'XavierPass1' });
  await leadApprove(lead, 'xavier_first');
  await shared.waitForTimeout(600);
  const xavierScouterId = await shared.evaluate(() => accountSession.scouterId);
  await shared.evaluate((xavierScouterId) => {
    matches.push({ id: 'e2e_fb_xavier_unsent', schemaVersion: 9, matchType: 'Qualification', matchNumber: '2', teamNumber: '2', alliance: 'blue', ts: new Date().toISOString(), updatedAt: new Date().toISOString(), sent: false, scouterId: xavierScouterId, deviceId, sessionId: accountSession.sessionId });
    save(LS_MATCHES, matches);
  }, xavierScouterId);
  await shared.evaluate(() => endAccountSession());
  await shared.waitForTimeout(300);
  await signUp(shared, { name: 'Yara Second', username: 'yara_second', password: 'YaraPass123' });
  await leadApprove(lead, 'yara_second');
  await shared.waitForTimeout(600);
  const afterSwitch = await shared.evaluate((xavierScouterId) => ({
    yaraScouterId: accountSession.scouterId,
    xavierEntryIntact: matches.some(m => m.id === 'e2e_fb_xavier_unsent' && m.scouterId === xavierScouterId && !m.sent),
  }), xavierScouterId);
  record('switch-account', "Different account on the same device: the previous person's unsent entry is kept, correctly tagged, not mixed into the new account", afterSwitch.yaraScouterId !== xavierScouterId && afterSwitch.xavierEntryIntact, afterSwitch);

  // ══════════ Lead's "End session" button (real UI, lost/dead-device escape hatch) ══════════
  const { page: lost } = await newPage();
  await signUp(lost, { name: 'Leo Lost', username: 'leo_lost', password: 'LeoPass123' });
  await leadApprove(lead, 'leo_lost');
  await lost.waitForTimeout(600);
  await lead.click('nav button[data-page="export"]');
  await lead.waitForTimeout(100);
  await lead.click('#openScoutersBtn');
  await lead.waitForTimeout(200);
  await lead.locator('#scoutersOverlay .review-row', { hasText: '@leo_lost' }).locator('[data-scouter-endsession]').click();
  await lead.waitForTimeout(300);
  await lead.click('#scoutersCloseBtn');
  const { page: lost2 } = await newPage();
  await signIn(lost2, { username: 'leo_lost', password: 'LeoPass123' });
  const lost2SignedIn = await lost2.evaluate(() => wayMode);
  record('end-session', "Lead's End session button (real UI) frees the account for a new sign-in elsewhere", lost2SignedIn === 'ready', { lost2SignedIn });

  // ══════════ #review=<scouterId> deep link, both modes ══════════
  // A dedicated second lead account — 'owner1' (the `lead` page) never
  // signs out over the course of this whole file, so one-session-first-
  // wins would otherwise correctly refuse reusing it from a new "device".
  const reviewLeadUid = await adminCreateAuthUser('review_lead.1@biobuzz-accounts.internal', 'ReviewLeadPass1');
  await adminSeedFirestore(reviewLeadUid, 'sc_review_lead', { username: 'review_lead', name: 'Review Lead', role: 'lead', isOwner: true });
  const { page: reviewTarget } = await newPage();
  await signUp(reviewTarget, { name: 'Rhea Review', username: 'rhea_review', password: 'RheaPass123' });
  const reviewScouterId = await reviewTarget.evaluate(() => pendingSignup.scouterId);
  for (const [label, opts] of [['browser', {}], ['standalone', { installed: true }]]) {
    const { page: reviewer } = await newPage(opts);
    await reviewer.goto(`${APP_URL}#review=${reviewScouterId}`, { waitUntil: 'load' });
    await reviewer.waitForTimeout(300);
    // Not signed in as lead yet — the gate should be up, target remembered.
    const beforeSignIn = await reviewer.evaluate(() => ({ overlayShown: document.getElementById('whoAreYouOverlay').style.display !== 'none', pending: pendingReviewScouterId }));
    // isSignedInAsLead() needs BOTH a lead Firebase account AND
    // deviceRole === 'lead' (the PIN toggle) — a brand-new device (never
    // PIN-unlocked) needs both steps, same as test #1's setup, before the
    // deep link can actually resolve to the highlighted row.
    // A SEPARATE lead account, not 'owner1' — the `lead` page from the
    // very first test never signed out, so one-session-first-wins would
    // otherwise refuse this exact sign-in (correctly — that's the feature
    // working, not a bug in this test).
    await signIn(reviewer, { username: 'review_lead', password: 'ReviewLeadPass1' });
    await reviewer.waitForTimeout(200);
    const box = await reviewer.locator('#headerTitle').boundingBox();
    await reviewer.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await reviewer.mouse.down();
    await reviewer.waitForTimeout(1200);
    await reviewer.mouse.up();
    await reviewer.fill('#pinInput', '8462');
    await reviewer.click('#pinSubmitBtn');
    // A fixed wait here raced highlightScouterRowWhenReady()'s own retry
    // loop (up to 6 attempts x 400ms waiting on the first live Firestore
    // snapshot after sign-in) under load — poll for the real outcome
    // instead of guessing how long that takes.
    await reviewer.waitForFunction((id) => !!document.querySelector(`[data-scouter-row="${id}"].scouter-row-highlight`), reviewScouterId, { timeout: 7000 }).catch(() => {});
    const afterSignIn = await reviewer.evaluate((id) => ({
      onExport: document.getElementById('page-export').classList.contains('active'),
      rowHighlighted: !!document.querySelector(`[data-scouter-row="${id}"].scouter-row-highlight`),
    }), reviewScouterId);
    record('review-link', `${label}: #review deep link remembers the target while signed out, then jumps to the highlighted row once signed in as lead`,
      beforeSignIn.overlayShown && beforeSignIn.pending === reviewScouterId && afterSignIn.onExport && afterSignIn.rowHighlighted, { beforeSignIn, afterSignIn });
    // Free the review_lead account's session before the next mode's
    // iteration tries to sign in as it again — one-session-first-wins
    // would otherwise correctly refuse that reuse.
    await reviewer.evaluate(() => endAccountSession());
    await reviewer.waitForTimeout(300);
  }
  // rhea_review was only ever used to have A pending scouterId to point
  // #review at — never approved/denied — clean her up so the banner
  // tests below start from a known, exact pending count.
  await leadDeny(lead, 'rhea_review');

  // ══════════ Pending sign-ups banner (lead-only, every page) ══════════
  // A dedicated NON-OWNER lead (the review_lead account above is an
  // owner) — the banner must work for both, not just owners.
  const nonOwnerLeadUid = await adminCreateAuthUser('banner_lead.1@biobuzz-accounts.internal', 'BannerLeadPass1');
  await adminSeedFirestore(nonOwnerLeadUid, 'sc_banner_lead', { username: 'banner_lead', name: 'Banner Lead', role: 'lead', isOwner: false });

  // Not for scouters: an approved scouter device must never see this
  // banner, even with a real pending signup sitting in the roster.
  const { page: scouterCheck } = await newPage();
  await signUp(scouterCheck, { name: 'Sam Scouter', username: 'sam_scouter_banner', password: 'SamBannerPass1' });
  await leadApprove(lead, 'sam_scouter_banner');
  await scouterCheck.waitForTimeout(500);
  const { page: pendingPerson } = await newPage();
  await signUp(pendingPerson, { name: 'Penny Pending', username: 'penny_pending', password: 'PennyPass123' });
  await scouterCheck.waitForTimeout(400);
  const scouterBannerShown = await scouterCheck.evaluate(() => document.getElementById('pendingSignupsBanner').style.display !== 'none');
  record('banner', 'Pending sign-ups banner never shows for a scouter, even with a real pending signup in the roster', !scouterBannerShown, { scouterBannerShown });

  // "At startup", non-owner lead: a FRESH lead page sees the banner the
  // moment its own live listener gets its first snapshot. Polls instead
  // of a fixed wait — the listener's first round trip to the emulator
  // isn't instant and varies under load.
  const { page: freshLead } = await newPage();
  await signIn(freshLead, { username: 'banner_lead', password: 'BannerLeadPass1' });
  // Deliberately NO PIN unlock here — deviceRole stays 'scouter' through
  // this whole check and the next, proving the banner needs only the
  // signed-in ACCOUNT to be a lead, not the device's local PIN mode.
  await freshLead.waitForFunction(() => document.getElementById('pendingSignupsBanner').style.display !== 'none', { timeout: 5000 }).catch(() => {});
  const freshLeadBanner = await freshLead.evaluate(() => ({
    shown: document.getElementById('pendingSignupsBanner').style.display !== 'none',
    text: document.getElementById('pendingSignupsBannerText').textContent,
  }));
  record('banner', 'A non-owner lead with a pending sign-up sees the banner at startup (first live snapshot)', freshLeadBanner.shown && /1 new sign-up/.test(freshLeadBanner.text), freshLeadBanner);

  // "On foreground": fake a background->foreground cycle and confirm the
  // banner re-asserts, not just relying on a fresh snapshot happening to
  // arrive at the same moment.
  await freshLead.evaluate(() => {
    document.getElementById('pendingSignupsBanner').style.display = 'none';
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await freshLead.waitForTimeout(200);
  const afterForeground = await freshLead.evaluate(() => document.getElementById('pendingSignupsBanner').style.display !== 'none');
  record('banner', 'The banner re-asserts itself when the tab returns to the foreground (visibilitychange)', afterForeground);

  // Tap -> opens Scouters with the (newest) pending person highlighted —
  // reuses the same #review highlight mechanism.
  const pennyScouterId = await pendingPerson.evaluate(() => pendingSignup.scouterId);
  await freshLead.click('#pendingSignupsBanner');
  await freshLead.waitForTimeout(500);
  const tapResult = await freshLead.evaluate((id) => ({
    onExport: document.getElementById('page-export').classList.contains('active'),
    rowHighlighted: !!document.querySelector(`[data-scouter-row="${id}"].scouter-row-highlight`),
  }), pennyScouterId);
  record('banner', 'Tapping the banner opens Scouters with the pending person highlighted', tapResult.onExport && tapResult.rowHighlighted, tapResult);
  await freshLead.click('#scoutersCloseBtn').catch(() => {});

  // leadApprove()/leadRowAction() below click REAL (visible) nav buttons,
  // which are hidden while deviceRole stays 'scouter' — PIN-unlock here,
  // AFTER the no-PIN checks above already proved the banner itself
  // doesn't need it.
  {
    const box = await freshLead.locator('#headerTitle').boundingBox();
    await freshLead.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await freshLead.mouse.down();
    await freshLead.waitForTimeout(1200);
    await freshLead.mouse.up();
  }
  await freshLead.fill('#pinInput', '8462');
  await freshLead.click('#pinSubmitBtn');
  await freshLead.waitForTimeout(200);

  // "Gone when none are pending": approve the only pending signup.
  await leadApprove(freshLead, 'penny_pending');
  await freshLead.waitForTimeout(600);
  const bannerAfterApprove = await freshLead.evaluate(() => document.getElementById('pendingSignupsBanner').style.display !== 'none');
  record('banner', 'The banner clears once there are no pending sign-ups left', !bannerAfterApprove, { bannerAfterApprove });

  // "Reappears for a new one": a fresh signup brings it right back.
  const { page: pendingPerson2 } = await newPage();
  await signUp(pendingPerson2, { name: 'Quinn Pending2', username: 'quinn_pending2', password: 'QuinnPass123' });
  await freshLead.waitForTimeout(600);
  const bannerForNewSignup = await freshLead.evaluate(() => ({
    shown: document.getElementById('pendingSignupsBanner').style.display !== 'none',
    text: document.getElementById('pendingSignupsBannerText').textContent,
  }));
  record('banner', 'A brand-new sign-up brings the banner back', bannerForNewSignup.shown && /1 new sign-up/.test(bannerForNewSignup.text), bannerForNewSignup);

  // Dismiss clears it now, but a LATER new signup still shows — dismissal
  // is per-signup, not a permanent "never show me this again".
  await freshLead.click('#pendingSignupsDismissBtn');
  await freshLead.waitForTimeout(200);
  const afterDismiss = await freshLead.evaluate(() => document.getElementById('pendingSignupsBanner').style.display !== 'none');
  const { page: pendingPerson3 } = await newPage();
  await signUp(pendingPerson3, { name: 'Remy Pending3', username: 'remy_pending3', password: 'RemyPass123' });
  await freshLead.waitForTimeout(600);
  const afterDismissThenNew = await freshLead.evaluate(() => document.getElementById('pendingSignupsBanner').style.display !== 'none');
  record('banner', 'Dismiss hides the banner, but a NEW sign-up afterward still brings it back', !afterDismiss && afterDismissThenNew, { afterDismiss, afterDismissThenNew });

  // ══════════ Item 4: password-reset request banner (lead-only, like pending sign-ups) + the email notification ══════════
  const { page: riley } = await newPage();
  await signUp(riley, { name: 'Riley Reset', username: 'riley_reset', password: 'RileyPass123' });
  await leadApprove(freshLead, 'riley_reset');
  await riley.waitForTimeout(600);
  await riley.click('#meBtn');
  await riley.waitForTimeout(100);
  await riley.click('#meSwitchScouterBtn');
  await riley.waitForTimeout(300);
  await riley.evaluate(() => { wayMode = 'forgot'; renderWhoAreYou(); });
  await riley.fill('#wayForgotUsername', 'riley_reset');
  await riley.click('#wayForgotSubmitBtn');
  await riley.waitForTimeout(600);
  await freshLead.waitForFunction(() => document.getElementById('passwordResetBanner').style.display !== 'none', { timeout: 5000 }).catch(() => {});
  const resetBanner = await freshLead.evaluate(() => ({
    shown: document.getElementById('passwordResetBanner').style.display !== 'none',
    text: document.getElementById('passwordResetBannerText').textContent,
  }));
  record('banner', 'A lead sees the password-reset banner once a scouter requests one (like pending sign-ups)', resetBanner.shown && /1 password reset request/.test(resetBanner.text), resetBanner);
  await freshLead.click('#passwordResetBanner');
  await freshLead.waitForTimeout(400);
  const resetTapResult = await freshLead.evaluate(() => ({ onExport: document.getElementById('page-export').classList.contains('active'), scoutersOpen: document.getElementById('scoutersOverlay').style.display !== 'none' }));
  record('banner', 'Tapping the password-reset banner opens Scouters (where "Allow reset" lives)', resetTapResult.onExport && resetTapResult.scoutersOpen, resetTapResult);
  // Close Scouters first — it's a full-screen overlay sitting on top of
  // the banner underneath it, so the dismiss button isn't reachable
  // while it's still open.
  await freshLead.click('#scoutersCloseBtn');
  await freshLead.waitForTimeout(150);
  await freshLead.click('#passwordResetDismissBtn');
  await freshLead.waitForTimeout(200);
  const resetBannerAfterDismiss = await freshLead.evaluate(() => document.getElementById('passwordResetBanner').style.display !== 'none');
  record('banner', 'Dismissing the password-reset banner hides it', !resetBannerAfterDismiss, { resetBannerAfterDismiss });
  await freshLead.click('#scoutersCloseBtn').catch(() => {});

  // ══════════ Check-in order fix: the INTENDED, normal order is sign in
  // -> check in -> THEN scan the lead's Setup QR (an event hasn't been
  // picked yet at check-in time) — this is the whole scenario the fix
  // exists for, driven end to end with REAL sign-in, a REAL Firestore
  // check-in write, the lead's REAL live "Scouting today" list, a REAL
  // Assign Stations pass, and a REAL Setup QR payload (the #import= link
  // path — same decoded text a camera scan would hand the app, just
  // skipping the image-render/jsQR round trip that's already exhaustively
  // covered elsewhere, since this test's focus is the check-in timing/
  // Firestore behavior, not re-proving the QR pixel pipeline). ══════════
  {
    const { page: cho, pageErrors: choErrors } = await newPage(); // "cho" = check-in order
    await signUp(cho, { name: 'Casey CheckinOrder', username: 'casey_checkin', password: 'CaseyPass123' });
    await leadApprove(lead, 'casey_checkin');
    await cho.waitForTimeout(600);

    // Step 1: sign in -> check in, with NO event known on this device yet.
    const eventCodeBeforeCheckIn = await cho.evaluate(() => eventData.eventCode);
    await cho.click('#meBtn');
    await cho.waitForTimeout(150);
    await cho.click('#meSheet [data-checkin-btn]');
    await cho.waitForTimeout(400);
    const afterCheckIn = await cho.evaluate(() => ({
      eventCodeStillEmpty: !eventData.eventCode,
      checkedInToday: isCheckedInToday(),
      checkedInEventLocal, checkedInDateLocal,
    }));
    record('checkin-order', 'Checking in with no event on the device yet still marks this device checked in today (checkedInEvent stays null)',
      !eventCodeBeforeCheckIn && afterCheckIn.eventCodeStillEmpty && afterCheckIn.checkedInToday && afterCheckIn.checkedInEventLocal === null && !!afterCheckIn.checkedInDateLocal, afterCheckIn);
    await cho.click('#meCloseBtn').catch(() => {});

    // Step 2: the lead sees them in "Scouting today" — even with no event
    // set on EITHER device — via the lead's own real live listener.
    await lead.click('nav button[data-page="export"]');
    await lead.waitForTimeout(100);
    await lead.click('#openScoutersBtn');
    await lead.waitForFunction(() => document.getElementById('scoutersCheckedInCount').textContent !== '0', { timeout: 5000 }).catch(() => {});
    const leadSeesCheckin = await lead.evaluate(() => ({
      count: document.getElementById('scoutersCheckedInCount').textContent,
      rowChecked: !!document.querySelector('#scoutersCheckedInList .switch.on'),
    }));
    record('checkin-order', 'The lead sees the scouter in "Scouting today" the moment they check in — even with no event set on either device',
      Number(leadSeesCheckin.count) >= 1 && leadSeesCheckin.rowChecked, leadSeesCheckin);

    // Step 3: the lead now sets up the event (no manual-entry UI exists —
    // a real event-code pick only ever comes from the FTCScout fetch,
    // which this suite deliberately never calls — so it's set directly,
    // the same way STEP 4D in e2e-event-day.mjs sets fixture state that
    // isn't the behavior under test) + a schedule, then runs Assign
    // stations for the one checked-in scouter.
    await lead.evaluate(() => { eventData.eventCode = 'CHECKINTEST1'; eventData.eventName = 'Check-in Order Test'; saveEventData(); });
    await lead.click('#scoutersCloseBtn').catch(() => {});
    await openExportSection5(lead);
    await lead.fill('#scheduleCsvInput', 'type,match,red1,red2,blue1,blue2\nQ,1,101,102,103,104');
    await lead.click('#scheduleImportBtn');
    await lead.waitForTimeout(200);
    await lead.click('#openScoutersBtn');
    await lead.waitForTimeout(200);
    await lead.click('#assignStationsBtn');
    await lead.waitForTimeout(200);
    await lead.click('#assignStationsAutoBtn');
    await lead.waitForTimeout(100);
    await lead.click('#assignStationsDoneBtn');
    await lead.waitForTimeout(100);
    const caseyScouterId = await cho.evaluate(() => accountSession.scouterId);
    const caseyAssignment = await lead.evaluate((id) => currentAssignments[id], caseyScouterId);
    record('checkin-order', 'Assign stations gives the checked-in scouter a field+station', !!(caseyAssignment && caseyAssignment.station), caseyAssignment);
    await lead.click('#scoutersCloseBtn').catch(() => {});

    // Step 4: ONE Setup QR scan sets event + field + station, all at once,
    // on Casey's device — and attaches the event to the check-in already
    // sitting on her Firestore doc from step 1.
    await lead.click('#showSetupQrBtn');
    await lead.waitForTimeout(200);
    const setupUrls = await lead.evaluate(() => qrState.urls.slice());
    for (const url of setupUrls) {
      const hash = '#' + url.split('#')[1];
      await cho.evaluate(async (h) => { location.hash = h; await checkImportHash(); }, hash);
    }
    await lead.click('#qrCloseBtn').catch(() => {});
    await cho.waitForTimeout(400);
    const afterScan = await cho.evaluate(() => ({
      eventCode: eventData.eventCode, activeField, station,
      checkedInEventLocal, checkedInDateLocal,
    }));
    record('checkin-order', 'One Setup QR scan sets the event, field and station all at once on the scouter\'s device',
      afterScan.eventCode === 'CHECKINTEST1' && afterScan.activeField === caseyAssignment.field && afterScan.station === caseyAssignment.station, afterScan);
    record('checkin-order', 'The scan also attaches the now-known event to the check-in made BEFORE it (same checkedInDate, checkedInEvent filled in)',
      afterScan.checkedInEventLocal === 'CHECKINTEST1' && afterScan.checkedInDateLocal === afterCheckIn.checkedInDateLocal, afterScan);

    // Confirm Firestore itself (not just this device's local mirror) has
    // the attached event — a lead re-opening Scouters later, or ticking/
    // unticking, must see the SAME real write the scouter's own device made.
    // withSecurityRulesDisabled() awaits its callback but discards its
    // return value — capture the result in an outer variable instead.
    let caseyDocAfterScan = {};
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const snap = await ctx.firestore().collection('scouters').doc(caseyScouterId).get();
      caseyDocAfterScan = snap.data() || {};
    });
    record('checkin-order', 'Firestore itself has the attached event on the checked-in scouter\'s doc, not just the local device mirror',
      caseyDocAfterScan.checkedInEvent === 'CHECKINTEST1' && caseyDocAfterScan.checkedInDate === afterCheckIn.checkedInDateLocal, caseyDocAfterScan);

    // Lead tick/untick still works the same way (sets checkedInDate too,
    // not just checkedInEvent) — untick Casey, confirm she drops off the
    // live count, then re-tick her. The "Scouting today" list shows
    // EVERY active scouter (by design — the lead can tick in someone who
    // hasn't self-checked-in, e.g. an offline device), not just
    // already-checked-in ones, so the toggle must be targeted by
    // Casey's own id, not grabbed as "whichever row is first".
    await lead.click('#openScoutersBtn');
    await lead.waitForTimeout(200);
    const caseyToggle = lead.locator(`[data-checkin-toggle="${caseyScouterId}"]`);
    await caseyToggle.click();
    await lead.waitForTimeout(300);
    const afterUntick = await lead.evaluate(() => document.getElementById('scoutersCheckedInCount').textContent);
    record('checkin-order', 'Lead can untick a scouter from "Scouting today" and the count drops', afterUntick === '0', { afterUntick });
    await caseyToggle.click();
    await lead.waitForTimeout(300);
    const afterRetick = await lead.evaluate(() => document.getElementById('scoutersCheckedInCount').textContent);
    record('checkin-order', 'Lead can tick a scouter back in', afterRetick === '1', { afterRetick });
    await lead.click('#scoutersCloseBtn').catch(() => {});

    record('checkin-order', 'No page errors on the check-in-order device', choErrors.length === 0, choErrors);
  }

  // ══════════ Delete account (permanent) ══════════
  // Sign up + approve, leave the device signed in, then the owner
  // deletes them. Once the delete batch also removes the TARGET's own
  // authLinks/{uid}, re-reading its scouter doc (live listener re-
  // evaluation OR a fresh read) comes back permission-denied, not a
  // clean "doc is null" — so the live listener alone just keeps
  // retrying (correctly — that's the SAME retry-don't-sign-out behavior
  // the real-device WebKit fix needs for a genuinely transient Auth
  // race, and this function can't tell the two apart on its own).
  // verifyAccountWithServer() is where that gets resolved: it already
  // confirmed Auth itself is fine before reading, so a permission-denied
  // there is unambiguous — see its own comment. Explicitly trigger it
  // (same as a tab regaining focus or reconnecting would) rather than
  // wait out its up-to-2-minute periodic schedule.
  const { page: delTarget1 } = await newPage();
  await signUp(delTarget1, { name: 'Del Target One', username: 'del_target1', password: 'DelPass123' });
  await leadApprove(lead, 'del_target1');
  await delTarget1.waitForTimeout(600);
  const delTarget1SignedIn = await delTarget1.evaluate(() => !!accountSession);
  await leadDeleteAccount(lead, 'del_target1');
  await delTarget1.evaluate(() => verifyAccountWithServer());
  await delTarget1.waitForTimeout(600);
  const delTarget1AfterDelete = await delTarget1.evaluate(() => ({ hasSession: !!accountSession, overlayShown: document.getElementById('whoAreYouOverlay').style.display !== 'none' }));
  let delTarget1DocsGone;
  // Read by querying usernames/ directly (scouterId isn't known to this
  // script without it) — a lowercase-username doc lookup is enough to
  // confirm the delete actually landed.
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const unameSnap = await ctx.firestore().collection('usernames').doc('del_target1').get();
    delTarget1DocsGone = !unameSnap.exists;
  });
  record('delete-account', "The signed-in target device is signed out once verifyAccountWithServer() (the account-check backstop) sees the account is gone", delTarget1SignedIn && !delTarget1AfterDelete.hasSession && delTarget1AfterDelete.overlayShown, { delTarget1SignedIn, delTarget1AfterDelete });

  // The SAME thing, but WITHOUT ever explicitly calling
  // verifyAccountWithServer() — startSessionWatcher()'s own live-
  // listener error handler now triggers it automatically the moment the
  // listener itself errors (permission-denied, since the target's
  // authLinks is also gone), rather than waiting for the periodic/
  // foreground/online schedule. This is the actual, automatic
  // production path; the test above exercises the backstop in
  // isolation.
  const { page: delTarget1b } = await newPage();
  await signUp(delTarget1b, { name: 'Del Target One B', username: 'del_target1b', password: 'DelPass123' });
  await leadApprove(lead, 'del_target1b');
  await delTarget1b.waitForTimeout(600);
  await leadDeleteAccount(lead, 'del_target1b');
  await delTarget1b.waitForTimeout(2500); // no explicit trigger — the live listener's own error handler should do it
  const delTarget1bAfterDelete = await delTarget1b.evaluate(() => ({ hasSession: !!accountSession, overlayShown: document.getElementById('whoAreYouOverlay').style.display !== 'none' }));
  record('delete-account', "The automatic path (no explicit trigger) also signs the device out once the live listener's own error handler reacts to the deletion", !delTarget1bAfterDelete.hasSession && delTarget1bAfterDelete.overlayShown, delTarget1bAfterDelete);
  record('delete-account', 'usernames/{username} is actually gone after the delete batch lands', delTarget1DocsGone, { delTarget1DocsGone });

  // The freed username can be signed up again — this is the ENTIRE point
  // of the automatic email-suffix retry (the old Firebase Auth login for
  // del_target1.1@... still exists and can't be deleted client-side; a
  // naive second signup would otherwise fail with "that username is
  // taken" even though usernames/del_target1 is genuinely gone).
  const { page: delTarget1Reused } = await newPage();
  await signUp(delTarget1Reused, { name: 'Del Target One Reused', username: 'del_target1', password: 'ReusePass123' });
  const delTarget1ReusedMode = await delTarget1Reused.evaluate(() => wayMode);
  record('delete-account', 'A freed username can be signed up again (exercising the automatic email-suffix retry)', delTarget1ReusedMode === 'pending', { delTarget1ReusedMode });

  // Cancelled deletion (tapping Cancel on the confirm dialog) leaves the
  // account completely intact.
  const { page: delTarget2 } = await newPage();
  await signUp(delTarget2, { name: 'Del Target Two', username: 'del_target2', password: 'DelPass123' });
  await leadApprove(lead, 'del_target2');
  await delTarget2.waitForTimeout(600);
  await leadDeleteAccount(lead, 'del_target2', false);
  let delTarget2StillExists;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const unameSnap = await ctx.firestore().collection('usernames').doc('del_target2').get();
    delTarget2StillExists = unameSnap.exists;
  });
  record('delete-account', 'Tapping Cancel on the delete-account dialog cancels it — the account is untouched', delTarget2StillExists, { delTarget2StillExists });

  // A regular (non-owner) lead cannot even SEE the delete button on
  // another lead's row (UI matches what the rules actually allow), but
  // CAN see and use it on a scouter's row.
  const delNonOwnerLeadUid = await adminCreateAuthUser('del_nonowner_lead.1@biobuzz-accounts.internal', 'NonOwnerPass1');
  await adminSeedFirestore(delNonOwnerLeadUid, 'sc_del_nonowner_lead', { username: 'del_nonowner_lead', name: 'Non Owner Lead', role: 'lead', isOwner: false });
  const { page: nonOwnerLead } = await newPage();
  await signIn(nonOwnerLead, { username: 'del_nonowner_lead', password: 'NonOwnerPass1' });
  await nonOwnerLead.waitForTimeout(200);
  // Signing into a LEAD account doesn't unlock this DEVICE's own
  // deviceRole (a separate, local-only PIN gate) — without this, the
  // Export nav tab (and so the Scouters screen) stays hidden.
  await (async () => {
    const box = await nonOwnerLead.locator('#headerTitle').boundingBox();
    await nonOwnerLead.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await nonOwnerLead.mouse.down();
    await nonOwnerLead.waitForTimeout(1200);
    await nonOwnerLead.mouse.up();
  })();
  await nonOwnerLead.fill('#pinInput', '8462');
  await nonOwnerLead.click('#pinSubmitBtn');
  await nonOwnerLead.waitForTimeout(200);
  const { page: delTarget3 } = await newPage();
  await signUp(delTarget3, { name: 'Del Target Three', username: 'del_target3', password: 'DelPass123' });
  await leadApprove(lead, 'del_target3');
  await delTarget3.waitForTimeout(600);
  await nonOwnerLead.click('nav button[data-page="export"]');
  await nonOwnerLead.waitForTimeout(100);
  await nonOwnerLead.click('#openScoutersBtn');
  await nonOwnerLead.waitForTimeout(300);
  const deleteButtonOnScouterRow = await nonOwnerLead.locator('#scoutersOverlay .review-row', { hasText: '@del_target3' }).locator('[data-scouter-delete]').count();
  const deleteButtonOnOwnerRow = await nonOwnerLead.locator('#scoutersOverlay .review-row', { hasText: '@owner1' }).locator('[data-scouter-delete]').count();
  await nonOwnerLead.click('#scoutersCloseBtn');
  record('delete-account', "A non-owner lead sees the Delete button on a scouter's row but NOT on the owner's row", deleteButtonOnScouterRow === 1 && deleteButtonOnOwnerRow === 0, { deleteButtonOnScouterRow, deleteButtonOnOwnerRow });

  // The owner CAN delete a lead account end to end.
  const ownerDeletesLeadUid = await adminCreateAuthUser('del_lead_target.1@biobuzz-accounts.internal', 'LeadTargetPass1');
  await adminSeedFirestore(ownerDeletesLeadUid, 'sc_del_lead_target', { username: 'del_lead_target', name: 'Lead To Delete', role: 'lead', isOwner: false });
  await leadDeleteAccount(lead, 'del_lead_target');
  let delLeadTargetGone;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const unameSnap = await ctx.firestore().collection('usernames').doc('del_lead_target').get();
    delLeadTargetGone = !unameSnap.exists;
  });
  record('delete-account', 'The owner can delete a lead account end to end through the real UI', delLeadTargetGone, { delLeadTargetGone });

  record('errors', 'No page errors on the lead device', leadErrors.length === 0, leadErrors);
  record('errors', 'No page errors on Mia\'s device', miaErrors.length === 0, miaErrors);
} catch (err) {
  record('FATAL', 'Script crashed', false, err.stack || err.message);
}

await new Promise(r => setTimeout(r, 200)); // let any fire-and-forget notification settle before checking
assertMailerNeverReal((name, pass, detail) => record('guard', name, pass, detail));
await browser.close();

console.log('\n' + '='.repeat(70));
const passCount = results.filter(r => r.pass).length;
console.log(`TOTAL: ${results.length}, PASS: ${passCount}, FAIL: ${results.length - passCount}`);
if (passCount < results.length) {
  console.log('\nFAILURES:');
  results.filter(r => !r.pass).forEach(r => console.log(`  [${r.step}] ${r.name}`));
  process.exit(1);
}
