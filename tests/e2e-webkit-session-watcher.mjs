// Real-device bug: an installed (Home Screen) iPad never received
// Firestore updates for its own account — not a sign-in-elsewhere
// detection, not a lead "End session", not a deactivation, live or
// after killing and reopening the app. Root cause (confirmed via the
// module script's own comments/fix in biobuzz.html): WebKit's
// IndexedDB has documented, reproducible problems with Firestore's
// persistentMultipleTabManager() and with Firebase Auth's
// indexedDBLocalPersistence specifically in iOS Home Screen apps —
// either can leave a device's own live listener permanently stuck
// (onSnapshot does not retry past a terminal error) or its Auth
// restoration silently failed, with accountSession (plain localStorage,
// unaffected) still claiming a session that's no longer valid server-side.
//
// This exercises the FIX end to end on an actual WebKit engine (iPad AND
// iPhone device presets — Playwright's own WebKit, which may or may not
// reproduce the exact IndexedDB bug, but the fix's backstop
// (verifyAccountWithServer(), called at startup/foreground/'online'/
// periodically) is DESIGNED to catch the symptom regardless of whether
// the live listener itself is stuck): sign-in-elsewhere (simulating a
// completed password reset on another device), lead End session,
// deactivation — each verified to actually reach the device, including
// across a full "kill and reopen the app" (new page in the SAME
// context, preserving installed-mode persistent storage) — plus that
// the device's own OUTBOUND writes (check-in, explicit log out) still
// land while in this state.
//
// NEVER run against the live site — this creates real test accounts.
// Run with the emulators + a local static server already up:
//   firebase emulators:start --only firestore,auth --project demo-biobuzz
//   python3 -m http.server 8099   (from the repo root)
//   node tests/e2e-webkit-session-watcher.mjs
import { webkit, devices } from 'playwright';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { installMailerGuard } from './mailer-guard.mjs';
import { installGotoRetry } from './goto-retry.mjs';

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
function record(profile, name, pass, detail) {
  results.push({ profile, name, pass: !!pass });
  const detailStr = detail !== undefined ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400) : '';
  console.log(`${pass ? '✅ PASS' : '❌ FAIL'} [${profile}] ${name}${detailStr}`);
}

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
      name, username, status, role, isOwner, sessionId: '', deviceId: '', sessionActive: false, sessionChangedAt: '',
      resetRequested: false, resetRequestedAt: null, resetAllowed: false, createdAt: new Date().toISOString(),
    });
    await db.collection('usernames').doc(username.toLowerCase()).set({ scouterId, uid, authEmail: `${username}.1@biobuzz-accounts.internal`, createdAt: new Date().toISOString() });
  });
}
async function clearEmulators() {
  await fetch(`http://${FIRESTORE_HOST}:${FIRESTORE_PORT}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
  await fetch(`${AUTH_EMULATOR}/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: 'DELETE' });
}
await clearEmulators();
await testEnv.clearFirestore();

// Playwright has no built-in PWA display-mode emulation — matches the
// same pattern e2e-accounts-firebase.mjs already uses for Chromium.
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
async function signIn(page, { username, password }) {
  await page.evaluate(() => { wayMode = 'signin'; renderWhoAreYou(); });
  await page.fill('#waySignInUsername', username);
  await page.fill('#waySignInPassword', password);
  await page.click('#waySignInBtn');
  await page.waitForTimeout(600);
}

async function runProfile(browser, device, profileLabel) {
  // Each profile gets its own fresh account — no cross-profile interference.
  const slug = profileLabel.toLowerCase().replace(/\s+/g, '_');
  const uid = await adminCreateAuthUser(`${slug}.1@biobuzz-accounts.internal`, 'TestPass123');
  await adminSeedFirestore(uid, `sc_${slug}`, { username: slug, name: `${profileLabel} Tester`, status: 'active' });

  const ctx = await browser.newContext({ ...device });
  await installedModeInitScript(ctx);
  let page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('dialog', d => d.accept());
  await page.goto(APP_URL, { waitUntil: 'load' });
  await page.waitForTimeout(600);
  await page.click('#meBtn').catch(() => {});
  await page.waitForTimeout(100);
  await page.evaluate(() => { document.getElementById('meSheet').style.display = 'none'; showWhoAreYouScreen(); });
  await signIn(page, { username: slug, password: 'TestPass123' });
  await page.click('#wayDoneBtn').catch(() => {});
  const afterSignIn = await page.evaluate(() => ({ mode: wayMode, hasSession: !!accountSession, mySessionId: accountSession && accountSession.sessionId }));
  record(profileLabel, 'Installed-mode sign-in succeeds', afterSignIn.mode === 'ready' && afterSignIn.hasSession, afterSignIn);

  // ── Sign-in-elsewhere (simulating a completed password reset on
  // another device): admin-bypass the scouters doc's sessionId directly,
  // exactly what completeReset() + a fresh startSession() elsewhere would
  // leave behind, WITHOUT ever touching this device. ──
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).update({ sessionId: 'elsewhere_session_id', sessionActive: true, sessionMode: 'installed' });
  });
  // Give the live listener a real chance first (if it's working, this
  // should already be enough on its own).
  await page.waitForTimeout(3000);
  let liveCaughtIt = await page.evaluate(() => !accountSession);
  if (!liveCaughtIt) {
    // The live listener didn't catch it (exactly the bug) — the backstop
    // should: either the periodic/foreground verifyAccountWithServer(),
    // or (most realistically) a full "kill and reopen the app".
    await page.close();
    page = await ctx.newPage();
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('dialog', d => d.accept());
    await page.goto(APP_URL, { waitUntil: 'load' });
    await page.waitForTimeout(1500);
  }
  const afterElsewhere = await page.evaluate(() => ({ hasSession: !!accountSession, overlayShown: document.getElementById('whoAreYouOverlay').style.display !== 'none' }));
  record(profileLabel, 'Sign-in-elsewhere (reset-style sessionId change) is detected — live or after a kill-and-reopen', !afterElsewhere.hasSession && afterElsewhere.overlayShown, { liveCaughtIt, afterElsewhere });

  // ── Sign back in, then the LEAD ends the session remotely — same
  // live-or-cold-restart detection. ──
  await page.evaluate(() => { document.getElementById('meSheet').style.display = 'none'; showWhoAreYouScreen(); });
  await signIn(page, { username: slug, password: 'TestPass123' });
  await page.click('#wayDoneBtn').catch(() => {});
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).update({ sessionActive: false });
  });
  await page.waitForTimeout(3000);
  let endLiveCaughtIt = await page.evaluate(() => !accountSession);
  if (!endLiveCaughtIt) {
    await page.close();
    page = await ctx.newPage();
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('dialog', d => d.accept());
    await page.goto(APP_URL, { waitUntil: 'load' });
    await page.waitForTimeout(1500);
  }
  const afterLeadEnd = await page.evaluate(() => !accountSession);
  record(profileLabel, "Lead's End session is detected — live or after a kill-and-reopen", afterLeadEnd, { endLiveCaughtIt, afterLeadEnd });

  // ── Sign back in, then deactivate the account remotely. ──
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).update({ status: 'active', sessionActive: false });
  });
  await page.evaluate(() => { document.getElementById('meSheet').style.display = 'none'; showWhoAreYouScreen(); });
  await signIn(page, { username: slug, password: 'TestPass123' });
  await page.click('#wayDoneBtn').catch(() => {});
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).update({ status: 'deactivated' });
  });
  await page.waitForTimeout(3000);
  let deactLiveCaughtIt = await page.evaluate(() => !accountSession);
  if (!deactLiveCaughtIt) {
    await page.close();
    page = await ctx.newPage();
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('dialog', d => d.accept());
    await page.goto(APP_URL, { waitUntil: 'load' });
    await page.waitForTimeout(1500);
  }
  const afterDeactivate = await page.evaluate(() => !accountSession);
  record(profileLabel, 'Deactivation is detected — live or after a kill-and-reopen', afterDeactivate, { deactLiveCaughtIt, afterDeactivate });

  // ── Directly exercise the BACKSTOP, not just the live listener: stop
  // the live listener outright (stopSessionWatcher()), simulating
  // exactly the original real-device bug (a stuck/dead listener that
  // never delivers another update), make a server-side change, then do
  // a real kill-and-reopen with NO live listener ever involved —
  // verifyAccountWithServer()'s own startup call is the ONLY thing that
  // can possibly catch this. ──
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).update({ status: 'active', sessionActive: false });
  });
  await page.evaluate(() => { document.getElementById('meSheet').style.display = 'none'; showWhoAreYouScreen(); });
  await signIn(page, { username: slug, password: 'TestPass123' });
  await page.click('#wayDoneBtn').catch(() => {});
  await page.evaluate(() => stopSessionWatcher());
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).update({ status: 'deactivated' });
  });
  await page.close();
  page = await ctx.newPage();
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('dialog', d => d.accept());
  await page.goto(APP_URL, { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  const afterStuckListenerDeactivate = await page.evaluate(() => !accountSession);
  record(profileLabel, 'With the live listener deliberately stopped first, a kill-and-reopen STILL catches a deactivation (via verifyAccountWithServer() alone)', afterStuckListenerDeactivate, { afterStuckListenerDeactivate });

  // ── Verify the device's OWN outbound writes still work in this
  // general state: sign back in, check in ("I'm scouting today") and
  // confirm the server actually has it, then explicitly log out and
  // confirm sessionActive lands as false server-side. ──
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).update({ status: 'active', sessionActive: false });
  });
  await page.evaluate(() => { document.getElementById('meSheet').style.display = 'none'; showWhoAreYouScreen(); });
  await signIn(page, { username: slug, password: 'TestPass123' });
  await page.click('#wayDoneBtn').catch(() => {});
  await page.click('#meBtn');
  await page.waitForTimeout(150);
  await page.click('#meSheet [data-checkin-btn]');
  await page.waitForTimeout(600);
  let checkinDoc;
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    const snap = await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).get();
    checkinDoc = snap.data();
  });
  record(profileLabel, "The device's own check-in write reaches the server", !!checkinDoc.checkedInDate, { checkedInDate: checkinDoc.checkedInDate });

  await page.click('#meCloseBtn').catch(() => {});
  await page.evaluate(() => endAccountSession());
  await page.waitForTimeout(600);
  let logoutDoc;
  await testEnv.withSecurityRulesDisabled(async (ctx2) => {
    const snap = await ctx2.firestore().collection('scouters').doc(`sc_${slug}`).get();
    logoutDoc = snap.data();
  });
  record(profileLabel, "The device's own explicit log out lands online (sessionActive false server-side)", logoutDoc.sessionActive === false, { sessionActive: logoutDoc.sessionActive });

  record(profileLabel, 'No page errors across the whole profile run', pageErrors.length === 0, pageErrors);
  await ctx.close();
}

try {
  const browser = installGotoRetry(installMailerGuard(await webkit.launch()));
  await runProfile(browser, devices['iPad (gen 7)'], 'WebKit iPad');
  await runProfile(browser, devices['iPhone 13'], 'WebKit iPhone');
  await browser.close();
} catch (err) {
  record('FATAL', 'Script crashed', false, err.stack || err.message);
}

console.log('\n' + '='.repeat(70));
const passCount = results.filter(r => r.pass).length;
console.log(`WEBKIT SESSION WATCHER TESTS: ${passCount}/${results.length} passed`);
process.exit(passCount === results.length ? 0 : 1);
