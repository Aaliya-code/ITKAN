// Shared Playwright safety net: NO test suite may ever let a real request
// reach the real Apps Script mailer (script.google.com /
// script.googleusercontent.com) — a real request there sends a real email
// to the lead's inbox. installMailerGuard(browser) monkey-patches
// browser.newContext so EVERY context it ever creates (every E2E suite
// here only ever creates pages via browser.newContext().newPage(), never
// browser.newPage() directly) has that host mocked before any page in it
// can load.
//
// Mocking happens in-page, via an addInitScript that overwrites
// window.fetch for this one host before the app's own script.google.com
// call (biobuzz.html's only call site — a plain POST fetch(), see
// SIGNUP_NOTIFIER_URL) ever runs. This used to be done with
// ctx.route(MAILER_HOST_RE, ...).fulfill(...), which works but requires
// Playwright's CDP Fetch-domain interception (a blocking round trip per
// matching request) on every context — isolated diagnostics during a long
// (dozens-of-contexts) live-site suite showed that specific mechanism
// could itself occasionally stall an unrelated page.goto() for the full
// 30s timeout. addInitScript has no such per-request interception cost:
// the browser never even attempts the real network call.
//
// Belt-and-suspenders: a 'response' listener on every such context checks
// that any response actually seen from that host carries the mocked
// marker. If one doesn't, something slipped past the in-page patch (e.g.
// a future call site that bypasses fetch — a redirect, sendBeacon, a
// Service Worker's own request) and a real request may have gone out —
// recorded as a leak so assertMailerNeverReal() fails the whole suite
// instead of silently passing. This listener only observes; it never
// intercepts, so it carries none of route()'s blocking-round-trip cost.
const MAILER_HOST_RE = /^https:\/\/script\.google(usercontent)?\.com\//;
const MAILER_HOST_RE_SRC = MAILER_HOST_RE.source;

export const mailerGuardStats = { mocked: 0, realLeaks: 0, realLeakDetails: [] };

export function installMailerGuard(browser) {
  const origNewContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const ctx = await origNewContext(...args);
    await ctx.exposeBinding('__mailerGuardMocked', () => { mailerGuardStats.mocked++; });
    await ctx.addInitScript({
      content: `(() => {
        const RE = new RegExp(${JSON.stringify(MAILER_HOST_RE_SRC)});
        const mockBody = JSON.stringify({ ok: true, mocked: true });
        const origFetch = window.fetch.bind(window);
        window.fetch = function(input, init) {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (RE.test(url)) {
            try { window.__mailerGuardMocked(); } catch (e) {}
            return Promise.resolve(new Response(mockBody, { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }
          return origFetch(input, init);
        };
      })();`,
    });
    ctx.on('response', async (res) => {
      try {
        if (!MAILER_HOST_RE.test(res.url())) return;
        let bodyText = '';
        try { bodyText = await res.text(); } catch (e) {}
        if (!bodyText.includes('"mocked":true')) {
          mailerGuardStats.realLeaks++;
          mailerGuardStats.realLeakDetails.push({ url: res.url(), body: bodyText.slice(0, 200) });
        }
      } catch (e) {}
    });
    return ctx;
  };
  return browser;
}

// Call once near the end of a suite's run, after every real signup has
// had a chance to fire its (now-mocked) notification.
export function assertMailerNeverReal(record) {
  const pass = mailerGuardStats.realLeaks === 0;
  record('Mailer guard: no real request ever reached the live Apps Script mailer', pass, mailerGuardStats);
  return pass;
}
