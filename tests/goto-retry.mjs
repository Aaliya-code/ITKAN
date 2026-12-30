// Shared Playwright resilience helper: a live page.goto()/page.reload() to
// the real hosted site occasionally times out for reasons that have
// nothing to do with the app under test — a slow CDN edge, a stalled
// subresource fetch, a transient network blip. Confirmed by isolated
// diagnostics (bare chromium.launch(), no app code, no other test
// infrastructure involved, nothing but repeated navigations to the live
// site) that reproduce the exact same "waiting until load" 30s timeout at
// a low but nonzero rate, independent of waitUntil strategy or anything
// else this test suite does. installGotoRetry(browser) wraps every page's
// goto()/reload() so a transient timeout doesn't crash an otherwise-
// passing multi-hundred-assertion suite: it retries up to MAX_RETRIES
// times. These failures come in bursts (several timeouts within the same
// short window, then none for a long stretch), so retrying immediately
// can land right back in the same bad window — a short, growing delay
// between attempts gives the condition an actual chance to clear instead
// of just re-trying into it. WebKit specifically runs a bit hotter than
// Chromium against this same live site (confirmed via isolated,
// side-by-side repro — not guessed), and a suite with dozens of
// navigations in one run compounds even a modest per-navigation rate
// into a much higher whole-suite failure rate, hence the extra margin.
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 3000; // doubles each attempt: 3s, 6s, 12s

export function installGotoRetry(browser) {
  const origNewContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const ctx = await origNewContext(...args);
    const origNewPage = ctx.newPage.bind(ctx);
    ctx.newPage = async (...pageArgs) => {
      const page = await origNewPage(...pageArgs);
      wrapPageNavigation(page);
      return page;
    };
    return ctx;
  };
  return browser;
}

function wrapPageNavigation(page) {
  const origGoto = page.goto.bind(page);
  page.goto = async (url, opts) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await origGoto(url, opts);
      } catch (e) {
        if (!isNavTimeout(e) || attempt >= MAX_RETRIES) throw e;
        const delay = RETRY_DELAY_MS * Math.pow(2, attempt);
        console.log(`  [goto-retry] navigation timed out, retrying in ${delay}ms (${attempt + 1}/${MAX_RETRIES}): ${url}`);
        await sleep(delay);
      }
    }
  };
  const origReload = page.reload.bind(page);
  page.reload = async (opts) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await origReload(opts);
      } catch (e) {
        if (!isNavTimeout(e) || attempt >= MAX_RETRIES) throw e;
        const delay = RETRY_DELAY_MS * Math.pow(2, attempt);
        console.log(`  [goto-retry] reload timed out, retrying in ${delay}ms (${attempt + 1}/${MAX_RETRIES})`);
        await sleep(delay);
      }
    }
  };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isNavTimeout(e) {
  return !!e && e.name === 'TimeoutError' && /navigating to|Page\.reload/.test(e.message || '');
}
