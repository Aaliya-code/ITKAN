// Shared Playwright helper: the universal sign-in gate (shown first, before
// anything else, whenever no one is signed in — see biobuzz.html's
// maybeShowSignInGate()) now blocks every generic regression test that
// isn't ITSELF testing the gate. installAutoSignIn(browser) monkey-patches
// browser.newContext (composable with installMailerGuard — each wrapper
// calls the previous one, same pattern) so every page in every context it
// creates gets a fake session seeded via addInitScript, BEFORE the page's
// own init() ever runs — accountSession is non-null from the very first
// top-level script read, so the gate never shows in the first place.
//
// Tests that specifically exercise the gate itself (first-open behavior,
// persistence-mode differences, etc.) must NOT use this — they create
// their own raw, unmodified contexts instead, same as e2e-accounts-firebase.mjs
// already does for Firebase-account-specific flows.
//
// A test needing a SPECIFIC identity (a named student, a real lead) just
// calls the app's own signInLocally()-style helper afterward as before —
// that overwrites this generic seed with its own, exactly like signing in
// for real would overwrite any other session.
const LS_ACCOUNT_SESSION = 'biobuzz2026_accountSession';

// For the rare test that specifically needs a genuinely fresh,
// never-signed-in context despite installAutoSignIn() being active on the
// whole browser (e.g. testing the sign-in gate/form itself) — registers a
// SECOND addInitScript on this context that clears the seeded session.
// Init scripts run in registration order, so this one (added after
// installAutoSignIn's) runs right after it and wins, leaving the page
// with no accountSession by the time its own init() reads storage.
export async function clearAutoSignIn(context) {
  await context.addInitScript(({ key }) => {
    try { localStorage.removeItem(key); } catch (e) {}
    try { sessionStorage.removeItem(key); } catch (e) {}
    // installAutoSignIn's own addInitScript (registered first, so it runs
    // before this one) sets these directly on window — clearing the
    // storage keys alone no longer helps once accountSession's initial
    // read checks __e2eFakeSessionData first (item A's in-memory browser
    // mode), so this would otherwise still seed a session despite the
    // test explicitly asking for none.
    delete window.__e2eFakeSessionData;
    delete window.__e2eFakeSession;
  }, { key: LS_ACCOUNT_SESSION });
}

export function installAutoSignIn(browser, { role = 'scouter', name = 'E2E Auto', username = 'e2e_auto' } = {}) {
  const origNewContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const ctx = await origNewContext(...args);
    await ctx.addInitScript(({ key, session }) => {
      const isInstalled = window.matchMedia('(display-mode: standalone)').matches
        || window.matchMedia('(display-mode: fullscreen)').matches
        || window.matchMedia('(display-mode: minimal-ui)').matches
        || window.navigator.standalone === true;
      // Installed mode still reads real localStorage on load, unchanged —
      // only seeded here for completeness/parity. Browser-tab mode's own
      // accountSession is pure in-memory now (item A, matching Auth's
      // inMemoryPersistence — see the module script's and
      // sessionStorageBackend()'s own comments), starting empty on every
      // load by design, so a sessionStorage write here would never be
      // picked up — __e2eFakeSessionData is what the app's initial
      // accountSession read actually checks first.
      if (isInstalled) { try { window.localStorage.setItem(key, JSON.stringify(session)); } catch (e) {} }
      window.__e2eFakeSessionData = session;
      // This session is never backed by a real Firebase Auth sign-in at
      // all (that's the whole point — speed, and no emulator needed for
      // UI-only tests) — biobuzz.html's verifyAccountWithServer() checks
      // this flag and skips itself, since otherwise it would (correctly,
      // for a REAL app) treat "accountSession exists but Auth doesn't"
      // as the exact production bug it exists to catch, and sign every
      // such page right back out.
      window.__e2eFakeSession = true;
    }, { key: LS_ACCOUNT_SESSION, session: { scouterId: 'e2e_' + username, uid: 'e2e_uid_' + username, sessionId: 'e2e_session_' + username, name, username, role, isOwner: role === 'lead' } });
    return ctx;
  };
  return browser;
}
