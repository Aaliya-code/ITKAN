// Shared Playwright helper: checkReceivedEntries()'s "entries from a
// deactivated/unknown scouter — Import anyway?" used to be a native
// confirm(), auto-accepted everywhere in these suites by each page's own
// `page.on('dialog', d => d.accept())` handler (defaultDialogHandler) —
// invisibly resolving it to "Import anyway" every time. An independent
// review had that native confirm() replaced with the app's own in-page
// overlay (#importReviewOverlay, clear "Import anyway"/"Don't import"
// buttons) since a native popup is easy to mis-tap on a phone. Playwright's
// dialog handler does nothing for an in-page overlay, so every suite that
// ever receives an entry whose scouterId isn't in the (often never
// populated, e.g. under fake local sign-in) rosterCache would otherwise
// hang forever awaiting a click that never comes.
//
// installImportReviewAutoAccept(browser) replicates the OLD "always
// accept" behavior via an addInitScript MutationObserver watching for the
// overlay's style.display flipping to 'block', same monkey-patch-
// browser.newContext technique as installMailerGuard/installGotoRetry —
// every suite here only ever creates pages via browser.newContext().newPage().
export function installImportReviewAutoAccept(browser) {
  const origNewContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const ctx = await origNewContext(...args);
    await ctx.addInitScript({
      content: `(() => {
        const setup = () => {
          const observer = new MutationObserver(() => {
            const overlay = document.getElementById('importReviewOverlay');
            const btn = document.getElementById('importReviewImportAnywayBtn');
            if (overlay && btn && overlay.style.display === 'block') btn.click();
          });
          observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'], subtree: true });
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup);
        else setup();
      })();`,
    });
    return ctx;
  };
  return browser;
}
