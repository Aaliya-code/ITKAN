// Shared Playwright safety net: NO test suite may ever let a real request
// reach the real Apps Script mailer (script.google.com /
// script.googleusercontent.com) — a real request there sends a real email
// to the lead's inbox. installMailerGuard(browser) monkey-patches
// browser.newContext so EVERY context it ever creates (every E2E suite
// here only ever creates pages via browser.newContext().newPage(), never
// browser.newPage() directly) has that host routed to a fulfilled fake
// response instead of the real network, before any page in it can load.
//
// Belt-and-suspenders: a 'response' listener on every such context checks
// that any response actually seen from that host carries the mocked
// marker. If one doesn't, something slipped past the route (e.g. a
// request made outside what the regex matches) and a real request may
// have gone out — recorded as a leak so assertMailerNeverReal() fails the
// whole suite instead of silently passing.
const MAILER_HOST_RE = /^https:\/\/script\.google(usercontent)?\.com\//;

export const mailerGuardStats = { mocked: 0, realLeaks: 0, realLeakDetails: [] };

export function installMailerGuard(browser) {
  const origNewContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const ctx = await origNewContext(...args);
    await ctx.route(MAILER_HOST_RE, async (route) => {
      mailerGuardStats.mocked++;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, mocked: true }),
      });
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
