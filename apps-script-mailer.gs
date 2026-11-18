// BIOBUZZ sign-up notifier — a standalone Google Apps Script web app,
// completely separate from Firebase (the free Spark plan can't send
// email at all). Sends ONE notification email to the lead's own Gmail
// whenever a new scouter signs up, with a deep link to review it in the
// app. This script can only ever send mail to the fixed address below —
// it never reads an address from the request — and it has no ability to
// approve/deny anything itself; that still only ever happens through the
// app's own Firebase-authenticated lead account and the existing
// Firestore rules. See the setup notes (in the conversation that
// produced this file, or BIOBUZZ's project memory) for exact deploy
// steps.
//
// Deliberately NOT verified against Firestore: doing so would require a
// service-account credential inside this script (Apps Script has no way
// to make an anonymous Firestore REST read succeed against rules that
// require signedIn() — which is exactly what keeps the scouters
// collection private). That credential would be a SEPARATE, more
// powerful trust boundary than anything this script needs — if it ever
// leaked, it could read/write the whole Firestore project, not just
// check one pending account. The cost doesn't clear the bar for what
// this buys: a forged scouterId just makes the "Review in app" link show
// "not found" when the lead clicks it, which is low-stakes and already
// bounded by the rate limit below.

// One address, or several comma-separated (MailApp.sendEmail's `to` field
// already accepts that natively) — e.g. 'a@gmail.com,b@gmail.com'.
var NOTIFY_EMAILS = 'REPLACE_WITH_YOUR_EMAIL@gmail.com'; // <-- set this to your own address(es)
var APP_URL = 'https://aaliya-code.github.io/ITKAN/biobuzz.html';
var MAX_EMAILS_PER_HOUR = 20;
var MAX_FIELD_LENGTH = 100;

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    var name = cleanField_(body.name);
    var username = cleanField_(body.username);
    var scouterId = cleanField_(body.scouterId);
    if (!name || !username || !scouterId) {
      return jsonResponse_({ ok: false, error: 'missing or empty fields' });
    }
    if (!withinRateLimit_()) {
      return jsonResponse_({ ok: false, error: 'rate limited' });
    }
    sendNotification_(name, username, scouterId);
    return jsonResponse_({ ok: true });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err) });
  }
}

// Caps length AND strips newlines/control characters — a field this
// script puts straight into an email subject/body must never carry a
// CRLF (header injection) or raw HTML an attacker controls.
function cleanField_(v) {
  return String(v == null ? '' : v)
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, MAX_FIELD_LENGTH);
}

// A simple fixed-hour bucket counter in CacheService (max TTL is 6
// hours, plenty for a 1-hour bucket) — good enough to stop a spammer
// from flooding the lead's inbox; not trying to be a precise sliding
// window.
function withinRateLimit_() {
  var cache = CacheService.getScriptCache();
  var key = 'email_count_' + Math.floor(Date.now() / (60 * 60 * 1000));
  var count = Number(cache.get(key) || '0');
  if (count >= MAX_EMAILS_PER_HOUR) return false;
  cache.put(key, String(count + 1), 3600);
  return true;
}

function escapeHtml_(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendNotification_(name, username, scouterId) {
  // iOS/iPadOS can never open a tapped link in an already-installed
  // home-screen app (no Chromium-style link capturing on WebKit) — so
  // the PRIMARY instruction is "open the app yourself," not a link. The
  // link is kept only as a small secondary fallback for anyone not
  // signed in there yet (Chromium desktop/Android may actually route it
  // straight into the installed app — see launch_handler in the
  // manifest — but iPhone/iPad never will).
  var reviewUrl = APP_URL + '#review=' + encodeURIComponent(scouterId);
  var safeName = escapeHtml_(name);
  var safeUsername = escapeHtml_(username);
  var htmlBody =
    '<p style="font-size:16px;">Open the BIOBUZZ app — you\'ll see the request.</p>' +
    '<p>' + safeName + ' (@' + safeUsername + ') wants to join BIOBUZZ scouting.</p>' +
    '<p style="margin-top:20px;font-size:12px;color:#666;">Or <a href="' + reviewUrl + '">open on the web</a> (needs sign-in)</p>';
  MailApp.sendEmail({
    to: NOTIFY_EMAILS,
    subject: 'BIOBUZZ: new scouter sign-up — ' + name,
    htmlBody: htmlBody,
  });
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// A GET just confirms the deployment is alive — the app itself only
// ever POSTs, but this makes "did I deploy this right" trivially
// checkable by opening the web app URL in a browser.
function doGet(e) {
  return jsonResponse_({ ok: true, service: 'biobuzz-signup-notifier' });
}
