// The Export page's "5 · This device" section (Lead Account, Device
// Storage, Match Schedule CSV import, Danger Zone) is a collapsed
// <details> by default — closed, its contents aren't actually
// interactable (not just visually hidden), so any test clicking/filling
// something inside it needs to open it first. Setting .open directly
// (rather than clicking the <summary>) is simpler and still fires the
// app's own 'toggle' listener, which persists the state exactly like a
// real click would. Idempotent — safe to call even if already open, or
// right after a device reset re-collapses it.
export async function openExportSection5(page) {
  await page.evaluate(() => {
    const d = document.getElementById('exportSection5');
    if (d && !d.open) d.open = true;
  });
}
