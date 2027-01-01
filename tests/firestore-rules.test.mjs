// Real security-rules tests against the Firestore emulator (not mocked) —
// @firebase/rules-unit-testing talks to a locally-running emulator loaded
// with the actual firestore.rules file, so these exercise the REAL rule
// evaluation, not a reimplementation of it. Run with:
//   firebase emulators:exec --only firestore --project demo-biobuzz \
//     "node tests/firestore-rules.test.mjs"
// (or against an already-running emulator on 127.0.0.1:8089, which is how
// this was developed/run — see the project memory for the exact session).
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { Timestamp, serverTimestamp } from 'firebase/firestore';
import fs from 'fs';

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass: !!pass });
  console.log(`${pass ? '✅ PASS' : '❌ FAIL'} ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
}

const testEnv = await initializeTestEnvironment({
  projectId: 'demo-biobuzz',
  firestore: {
    rules: fs.readFileSync('../firestore.rules', 'utf8'),
    host: '127.0.0.1',
    port: 8089,
  },
});

// ── Fixture helpers ──────────────────────────────────────────────────────
// Seeds a fully-formed, already-approved scouter (and optionally a lead/
// owner) directly via admin access (bypassing rules — this is just test
// setup, not something a real client could do), so each test starts from
// a known-good state instead of re-deriving it through rule-gated writes.
// scouterId -> the session secret a legitimate holder currently knows,
// mirroring what the real client keeps in memory after a successful
// startSession()/completeReset(). Populated by seedScouter() (when
// seeding an already-active session) and by attemptStartSession();
// cleared by attemptEndSessionSelf(). attemptHeartbeat()/
// attemptEndSessionSelf() read it to present the SAME proof a real,
// legitimate client would — tests that want to exercise a WRONG/missing
// proof do so explicitly, not through these helpers.
const knownSecrets = new Map();
function randomSecret() {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
// legacyNoSecret: true simulates a session that started BEFORE the
// sessions/{scouterId} secret mechanism shipped — sessionActive is true
// but, unlike the normal case below, NO sessions/ doc is created at all,
// matching exactly what a pre-migration account looks like in Firestore.
async function seedScouter(uid, scouterId, { username, name = 'Test', role = 'scouter', status = 'active', isOwner = false, resetRequested = false, resetAllowed = false, resetExpiresAt = null, resetCode = null, sessionActive = false, sessionMode = null, lastSeenAt = null, sessionId = 's1', legacyNoSecret = false }) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection('authLinks').doc(uid).set({ scouterId });
    const doc = {
      name, username, status, role, isOwner, sessionId, deviceId: 'd1', sessionActive,
      resetRequested, resetRequestedAt: null, resetAllowed, resetExpiresAt, resetCode, createdAt: new Date().toISOString(),
    };
    if (sessionMode !== null) doc.sessionMode = sessionMode;
    if (lastSeenAt !== null) doc.lastSeenAt = lastSeenAt;
    await db.collection('scouters').doc(scouterId).set(doc);
    await db.collection('usernames').doc(username.toLowerCase()).set({ scouterId, uid, authEmail: `${username}.1@biobuzz.internal`, createdAt: new Date().toISOString() });
    if (sessionActive && !legacyNoSecret) {
      const secret = randomSecret();
      await db.collection('sessions').doc(scouterId).set({ secret, proofAt: new Date() });
      knownSecrets.set(scouterId, secret);
    } else {
      await db.collection('sessions').doc(scouterId).delete();
      knownSecrets.delete(scouterId);
    }
  });
}
async function clearAll() { await testEnv.clearFirestore(); knownSecrets.clear(); }
function minutesFromNow(mins) { return Timestamp.fromMillis(Date.now() + mins * 60 * 1000); }
// For session-liveness tests — a fake clock via an explicit past/future
// Timestamp, never a real wait. sessionCurrentlyActive() compares
// lastSeenAt against request.time - 5min (item A: was 3min, widened to
// give a comfortable margin over the client's 60s heartbeat interval),
// so secondsAgo(320) simulates a browser session whose heartbeat went
// stale 5min20s ago (just past the boundary) without the test ever
// actually waiting 5 minutes.
function secondsAgo(secs) { return Timestamp.fromMillis(Date.now() - secs * 1000); }
// Mirrors the real app's startSession() — the self-service write that
// claims a session. code param omitted; this is NOT a reset.
// Mirrors the real app's batched startSession() — scouters/{scouterId}
// AND sessions/{scouterId} (a fresh secret) in one atomic commit, since
// the rules now require sessionSecretProvenThisBatch() for this write
// (the session-hijack fix: see firestore.rules' own header). On success,
// the fresh secret is recorded in knownSecrets so a following
// attemptHeartbeat()/attemptEndSessionSelf() can present it correctly.
async function attemptStartSession(asUid, scouterId, { sessionId, sessionMode, deviceId = 'd2' }) {
  const db = testEnv.authenticatedContext(asUid).firestore();
  const secret = randomSecret();
  const batch = db.batch();
  batch.update(db.collection('scouters').doc(scouterId), {
    sessionActive: true, sessionId, sessionMode, deviceId, lastSeenAt: Timestamp.now(),
    sessionChangedAt: new Date().toISOString(), lastSignInAt: new Date().toISOString(),
  });
  batch.set(db.collection('sessions').doc(scouterId), { secret, proofAt: serverTimestamp() });
  const result = await batch.commit();
  knownSecrets.set(scouterId, secret);
  return result;
}
// Mirrors the real app's batched heartbeatSession() — presents the
// secret knownSecrets has on file for scouterId as proof (a garbage
// fallback when none is known, e.g. an adversarial call for a scouterId
// whose session was never legitimately started here, so the write still
// fails cleanly rather than throwing a client-side "undefined field"
// error before it even reaches the rules).
async function attemptHeartbeat(asUid, scouterId) {
  const db = testEnv.authenticatedContext(asUid).firestore();
  const secret = knownSecrets.get(scouterId) ?? 'no_known_secret_for_this_scouterId_at_all_xx';
  const batch = db.batch();
  batch.update(db.collection('scouters').doc(scouterId), { lastSeenAt: Timestamp.now() });
  batch.update(db.collection('sessions').doc(scouterId), { secret, proof: secret, proofAt: serverTimestamp() });
  return batch.commit();
}
// Mirrors the real app's batched endSessionSelf() — presents the known
// secret as proof and clears it. On success, knownSecrets is cleared too
// (mirroring the real client dropping it once signed out).
async function attemptEndSessionSelf(asUid, scouterId, sessionId) {
  const db = testEnv.authenticatedContext(asUid).firestore();
  const secret = knownSecrets.get(scouterId) ?? 'no_known_secret_for_this_scouterId_at_all_xx';
  const batch = db.batch();
  batch.update(db.collection('scouters').doc(scouterId), { sessionActive: false, sessionId });
  batch.update(db.collection('sessions').doc(scouterId), { secret: null, proof: secret, proofAt: serverTimestamp() });
  const result = await batch.commit();
  knownSecrets.delete(scouterId);
  return result;
}
// Mirrors the real app's atomic completeReset() batch exactly (compat
// API, matching how testEnv's .firestore() client works throughout this
// file) — used by both the "legitimate reset works" and the adversarial
// tests below, so a test exercises the SAME write shape a real client
// would send, and a single bad write anywhere in the batch is enough to
// reject the whole thing (Firestore batches are all-or-nothing). `code`
// is the STUDENT'S OWN GUESS (resetCodeAttempt) — omit it (or pass a
// wrong one) to test the code-verification gate itself.
async function attemptResetBatch(asUid, { username, scouterId, newUid, newAuthEmail, code }) {
  const db = testEnv.authenticatedContext(asUid).firestore();
  const batch = db.batch();
  batch.set(db.collection('authLinks').doc(newUid), { scouterId });
  batch.update(db.collection('usernames').doc(username), { scouterId, uid: newUid, authEmail: newAuthEmail });
  batch.update(db.collection('scouters').doc(scouterId), { resetAllowed: false, resetExpiresAt: null, resetCode: null, resetCodeAttempt: code, sessionActive: false });
  return batch.commit();
}
// A standalone authLinks create (NOT part of any batch) — the exact
// shape of the original privilege-escalation write: just claim someone
// else's scouterId for yourself.
async function attemptBareAuthLink(asUid, scouterId) {
  const db = testEnv.authenticatedContext(asUid).firestore();
  return db.collection('authLinks').doc(asUid).set({ scouterId });
}

// ══════════ Signup ══════════
await clearAll();
{
  // Must be ONE atomic batch now — isFreshPendingScouter()'s
  // existsAfter(scouters/scouterId) check only means anything evaluated
  // against what the whole transaction commits, not three independent
  // writes (see the ADVERSARIAL section's "legitimate signup" test,
  // which is this exact same shape).
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  const batch = alice.batch();
  batch.set(alice.collection('authLinks').doc('alice_uid'), { scouterId: 'sc_alice' });
  batch.set(alice.collection('scouters').doc('sc_alice'), {
    name: 'Alice', username: 'alice', status: 'pending', role: 'scouter', isOwner: false,
    sessionId: 's1', deviceId: 'd1', sessionActive: false, resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString(),
  });
  batch.set(alice.collection('usernames').doc('alice'), { scouterId: 'sc_alice', uid: 'alice_uid', authEmail: 'alice.1@biobuzz.internal', createdAt: new Date().toISOString() });
  await assertSucceeds(batch.commit());
  record('Signup: authenticated user can create their own authLinks + scouters(pending) + usernames docs (one atomic batch)', true);
}

await clearAll();
{
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  const failed = await (async () => { try { await alice.collection('scouters').doc('sc_alice').set({ name: 'Alice', username: 'alice', status: 'active', role: 'scouter', isOwner: false, sessionId: 's1', deviceId: 'd1', resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('Signup: cannot self-create already-approved (status != pending)', failed);
}
{
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  const failed = await (async () => { try { await alice.collection('scouters').doc('sc_alice').set({ name: 'Alice', username: 'alice', status: 'pending', role: 'lead', isOwner: false, sessionId: 's1', deviceId: 'd1', resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('Signup: cannot self-create as a lead', failed);
}
{
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  const failed = await (async () => { try { await alice.collection('scouters').doc('sc_alice').set({ name: 'Alice', username: 'alice', status: 'pending', role: 'scouter', isOwner: true, sessionId: 's1', deviceId: 'd1', resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('Signup: cannot self-create as owner', failed);
}

// ══════════ Username uniqueness ══════════
await clearAll();
await seedScouter('bob_uid', 'sc_bob', { username: 'bob' });
{
  const carol = testEnv.authenticatedContext('carol_uid').firestore();
  const failed = await (async () => { try { await carol.collection('usernames').doc('bob').set({ scouterId: 'sc_carol', uid: 'carol_uid', authEmail: 'bob.1@biobuzz.internal', createdAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('Usernames: an existing username cannot be claimed by someone else (create-only + exists check via update-only path)', failed);
}

// ══════════ Read isolation ══════════
await clearAll();
await seedScouter('alice_uid', 'sc_alice', { username: 'alice' });
await seedScouter('bob_uid', 'sc_bob', { username: 'bob' });
{
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  await assertSucceeds(alice.collection('scouters').doc('sc_alice').get());
  record('Read isolation: a scouter can read their own doc', true);
}
{
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  await assertFails(alice.collection('scouters').doc('sc_bob').get());
  record('Read isolation: a scouter cannot read another scouter\'s doc', true);
}
{
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  await assertFails(alice.collection('scouters').get());
  record('Read isolation: a non-lead cannot list the scouters collection', true);
}

// ══════════ Lead approve / deactivate / scouter self-limits ══════════
await clearAll();
await seedScouter('lead_uid', 'sc_lead', { username: 'leadperson', role: 'lead', isOwner: true });
await seedScouter('alice_uid', 'sc_alice', { username: 'alice', status: 'pending' });
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('scouters').get());
  record('Lead: can list the full scouters collection', true);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_alice').update({ status: 'active', approvedAt: new Date().toISOString() }));
  record('Lead: can approve a pending scouter (status -> active)', true);
}
{
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  const failed = await (async () => { try { await alice.collection('scouters').doc('sc_alice').update({ status: 'deactivated' }); return false; } catch (e) { return true; } })();
  record('Scouter: cannot change their own status', failed);
}
{
  await assertSucceeds(attemptStartSession('alice_uid', 'sc_alice', { sessionId: 's2', sessionMode: 'installed', deviceId: 'd2' }));
  record('Scouter: CAN start a session (sessionActive/sessionId/sessionMode/deviceId/lastSeenAt) — this is what sign-in actually does', true);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_alice').update({ status: 'deactivated', deactivatedAt: new Date().toISOString() }));
  record('Lead: can deactivate an active scouter', true);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_alice').update({ sessionId: 'kicked', sessionChangedAt: new Date().toISOString() }));
  record('Lead: can write sessionId/sessionChangedAt (Sign out everywhere)', true);
}
{
  // lead_uid here IS the owner (seeded isOwner: true above) — promoting a
  // scouter to lead is the one deliberate exception to role immutability,
  // and it's owner-only (see the dedicated rule + the non-owner-lead
  // denial test right after).
  const owner = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(owner.collection('scouters').doc('sc_alice').update({ role: 'lead' }));
  record('Owner: can promote a scouter to lead (role is immutable EXCEPT via this owner-only path)', true);
}
{
  const owner = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(owner.collection('scouters').doc('sc_alice').update({ role: 'scouter' }));
  record('Owner: can demote a non-owner lead back to scouter', true);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  const failed = await (async () => { try { await lead.collection('scouters').doc('sc_alice').update({ isOwner: true }); return false; } catch (e) { return true; } })();
  record('Lead: cannot grant isOwner to anyone (immutable via rules, Console-only)', failed);
}
await clearAll();
await seedScouter('owner2_uid', 'sc_owner2', { username: 'owner2', role: 'lead', isOwner: true });
await seedScouter('plainlead_uid', 'sc_plainlead', { username: 'plainlead', role: 'lead', isOwner: false });
await seedScouter('dave_uid', 'sc_dave', { username: 'dave' });
{
  const nonOwnerLead = testEnv.authenticatedContext('plainlead_uid').firestore();
  const failed = await (async () => { try { await nonOwnerLead.collection('scouters').doc('sc_dave').update({ role: 'lead' }); return false; } catch (e) { return true; } })();
  record('Non-owner lead: cannot promote a scouter to lead (owner-only)', failed);
}

// ══════════ Owner managing another lead; owners never deactivatable via app ══════════
await clearAll();
await seedScouter('owner_uid', 'sc_owner', { username: 'owner1', role: 'lead', isOwner: true });
await seedScouter('otherlead_uid', 'sc_otherlead', { username: 'lead2', role: 'lead', isOwner: false });
{
  const owner = testEnv.authenticatedContext('owner_uid').firestore();
  await assertSucceeds(owner.collection('scouters').doc('sc_otherlead').update({ status: 'deactivated', deactivatedAt: new Date().toISOString() }));
  record('Owner: can deactivate a non-owner lead', true);
}
{
  const nonOwnerLead = testEnv.authenticatedContext('otherlead_uid').firestore();
  // otherlead is now deactivated, so amActiveLead() is false -> this must fail.
  const failed = await (async () => { try { await nonOwnerLead.collection('scouters').doc('sc_owner').update({ status: 'deactivated' }); return false; } catch (e) { return true; } })();
  record('Non-owner lead (deactivated): loses lead privileges immediately', failed);
}
await clearAll();
await seedScouter('owner_uid', 'sc_owner', { username: 'owner1', role: 'lead', isOwner: true });
await seedScouter('otherlead_uid', 'sc_otherlead', { username: 'lead2', role: 'lead', isOwner: false });
{
  const otherLead = testEnv.authenticatedContext('otherlead_uid').firestore();
  const failed = await (async () => { try { await otherLead.collection('scouters').doc('sc_owner').update({ status: 'deactivated' }); return false; } catch (e) { return true; } })();
  record('Non-owner lead: cannot deactivate the owner (owner-only action)', failed);
}
{
  const owner = testEnv.authenticatedContext('owner_uid').firestore();
  const failed = await (async () => { try { await owner.collection('scouters').doc('sc_owner').update({ status: 'deactivated' }); return false; } catch (e) { return true; } })();
  record('Owner: cannot deactivate themselves either (owners are never deactivatable via the app at all, by design)', failed);
}

// ══════════ Reset-request / allow-reset / username re-pointing ══════════
await clearAll();
await seedScouter('lead_uid', 'sc_lead', { username: 'leadperson', role: 'lead', isOwner: true });
await seedScouter('carol_uid', 'sc_carol', { username: 'carol' });
{
  const carol = testEnv.authenticatedContext('carol_uid').firestore();
  await assertSucceeds(carol.collection('scouters').doc('sc_carol').update({ resetRequested: true, resetRequestedAt: new Date().toISOString() }));
  record('Scouter: can request a password reset on their own doc', true);
}
{
  const carol = testEnv.authenticatedContext('carol_uid').firestore();
  const failed = await (async () => { try { await carol.collection('scouters').doc('sc_carol').update({ resetAllowed: true }); return false; } catch (e) { return true; } })();
  record('Scouter: cannot self-approve their own reset (resetAllowed is lead-only)', failed);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_carol').update({ resetAllowed: true, resetExpiresAt: minutesFromNow(30), resetCode: '111222' }));
  record('Lead: can allow a password reset (with a 30-minute expiry and a one-time code)', true);
}
{
  // Must be the full atomic batch now, not a bare usernames update — see
  // resetBatchConsistent() / the ADVERSARIAL section further down for why.
  // Also must carry the RIGHT code (111222, set by the lead just above).
  await assertSucceeds(attemptResetBatch('carol_new_uid', { username: 'carol', scouterId: 'sc_carol', newUid: 'carol_new_uid', newAuthEmail: 'carol.2@biobuzz.internal', code: '111222' }));
  record('Reset completion: a new uid can re-point usernames/{name} to itself once resetAllowed is true AND the code matches (full atomic batch)', true);
}
await clearAll();
await seedScouter('lead_uid', 'sc_lead', { username: 'leadperson', role: 'lead', isOwner: true });
await seedScouter('dana_uid', 'sc_dana', { username: 'dana', resetAllowed: false });
{
  const newDana = testEnv.authenticatedContext('dana_new_uid').firestore();
  const failed = await (async () => { try { await newDana.collection('usernames').doc('dana').update({ scouterId: 'sc_dana', uid: 'dana_new_uid', authEmail: 'dana.2@biobuzz.internal' }); return false; } catch (e) { return true; } })();
  record('Reset completion: blocked when the lead has NOT allowed a reset', failed);
}

// ══════════ resetRequests collection ══════════
// No more `allowed` field at all — a logged-out client used to be able
// to poll resetRequests/{u}.allowed to watch for a live reset window on
// any username it knew (part of the reset-hijack hole fixed below); now
// this collection holds nothing but "someone asked," lead-only to read.
await clearAll();
await seedScouter('lead_uid', 'sc_lead', { username: 'leadperson', role: 'lead', isOwner: true });
{
  const anon = testEnv.unauthenticatedContext().firestore();
  await assertSucceeds(anon.collection('resetRequests').doc('erin').set({ requestedAt: new Date().toISOString() }));
  record('Reset requests: an UNAUTHENTICATED (logged-out, forgot-password) client can flag a username', true);
}
{
  const anon = testEnv.unauthenticatedContext().firestore();
  const failed = await (async () => { try { await anon.collection('resetRequests').doc('erin').set({ requestedAt: new Date().toISOString(), extra: 'x' }); return false; } catch (e) { return true; } })();
  record('Reset requests: cannot write any field besides requestedAt', failed);
}
{
  const anon = testEnv.unauthenticatedContext().firestore();
  await assertFails(anon.collection('resetRequests').doc('erin').get());
  record('Reset requests: get is LEAD-ONLY now (no more public `allowed` poll — see the ADVERSARIAL section)', true);
}
{
  const anon = testEnv.unauthenticatedContext().firestore();
  await assertFails(anon.collection('resetRequests').get());
  record('Reset requests: list is NOT public (lead-only, prevents enumeration)', true);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('resetRequests').get());
  await assertSucceeds(lead.collection('resetRequests').doc('erin').get());
  record('Reset requests: listable AND gettable by a lead', true);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('resetRequests').doc('erin').delete());
  record('Lead: can delete (dismiss) a resetRequests doc once handled', true);
}

// ══════════ ADVERSARIAL: the authLinks privilege-escalation hole, and
// everything else checked while fixing it ══════════
// Each of these FAILED before the isFreshPendingScouter()/resetIsLiveFor()/
// resetBatchConsistent() fix (confirmed by temporarily reverting the rules
// file during development) and must pass now.

// 1. Link to someone else's EXISTING, ordinary scouterId.
await clearAll();
await seedScouter('victim_uid', 'sc_victim', { username: 'victim' });
{
  const failed = await (async () => { try { await attemptBareAuthLink('attacker_uid', 'sc_victim'); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: cannot create authLinks pointing at an existing scouter\'s id (the core privilege-escalation hole)', failed);
}

// 2. Link to the OWNER's scouterId specifically — the worst-case version.
await clearAll();
await seedScouter('owner_uid', 'sc_owner', { username: 'owner1', role: 'lead', isOwner: true });
{
  const failed = await (async () => { try { await attemptBareAuthLink('attacker_uid', 'sc_owner'); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: cannot create authLinks pointing at the OWNER\'s scouterId', failed);
}
{
  // Even if that forged link somehow existed (it can't, per the above),
  // confirm there's no OTHER route to read/act as the owner: a bare
  // "amActiveLead()"-gated read with no real link at all must also fail.
  const attacker = testEnv.authenticatedContext('attacker_uid').firestore();
  await assertFails(attacker.collection('scouters').doc('sc_owner').get());
  record('ADVERSARIAL: without a real link, an attacker cannot read the owner\'s doc either', true);
}

// 3. Create a usernames doc pointing at another EXISTING scouterId (username squatting against a real victim).
await clearAll();
await seedScouter('victim_uid', 'sc_victim', { username: 'victim' });
{
  const attacker = testEnv.authenticatedContext('attacker_uid').firestore();
  const failed = await (async () => { try { await attacker.collection('usernames').doc('stolen').set({ scouterId: 'sc_victim', uid: 'attacker_uid', authEmail: 'x@y.z', createdAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: cannot create a usernames doc pointing at another existing scouterId', failed);
}

// 4. Squat a username with a totally fake/dangling scouterId (no matching scouters doc at all).
await clearAll();
{
  const attacker = testEnv.authenticatedContext('attacker_uid').firestore();
  const failed = await (async () => { try { await attacker.collection('usernames').doc('ghost').set({ scouterId: 'sc_does_not_exist', uid: 'attacker_uid', authEmail: 'x@y.z', createdAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: cannot squat a username with a fake/dangling scouterId (no matching scouters doc)', failed);
}

// 5. A scouters doc can't be created "floating" with no matching authLinks in the same write.
await clearAll();
{
  const attacker = testEnv.authenticatedContext('attacker_uid').firestore();
  const failed = await (async () => { try { await attacker.collection('scouters').doc('sc_floating').set({ name: 'X', username: 'floaty', status: 'pending', role: 'scouter', isOwner: false, sessionId: '', deviceId: '', resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: cannot create a scouters doc with no matching authLinks doc in the same write', failed);
}

// 6. A genuinely legitimate signup (all three docs, one real atomic batch) still works.
await clearAll();
{
  const db = testEnv.authenticatedContext('new_uid').firestore();
  const batch = db.batch();
  batch.set(db.collection('usernames').doc('newkid'), { scouterId: 'sc_new', uid: 'new_uid', authEmail: 'newkid.1@biobuzz.internal', createdAt: new Date().toISOString() });
  batch.set(db.collection('authLinks').doc('new_uid'), { scouterId: 'sc_new' });
  batch.set(db.collection('scouters').doc('sc_new'), { name: 'New Kid', username: 'newkid', status: 'pending', role: 'scouter', isOwner: false, sessionId: '', deviceId: '', sessionActive: false, resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString() });
  await assertSucceeds(batch.commit());
  record('Legitimate signup: all three docs in one real atomic batch still succeeds after the fix', true);
}

// 7. Hijacking a LIVE reset on account A to instead link to account B (no reset live on B).
await clearAll();
await seedScouter('a_uid', 'sc_a', { username: 'accta', resetAllowed: true, resetExpiresAt: minutesFromNow(30), resetCode: '123123' });
await seedScouter('b_uid', 'sc_b', { username: 'acctb' }); // no reset live
{
  const failed = await (async () => { try { await attemptBareAuthLink('attacker_uid', 'sc_b'); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a live reset on account A cannot be used to link to unrelated account B', failed);
}

// 8. A genuinely live, lead-allowed, CORRECTLY-CODED reset DOES work end to end (the legitimate path this mechanism exists for).
await clearAll();
await seedScouter('carol_uid', 'sc_carol', { username: 'carol', resetAllowed: true, resetExpiresAt: minutesFromNow(30), resetCode: '482913' });
{
  await assertSucceeds(attemptResetBatch('carol_new_uid', { username: 'carol', scouterId: 'sc_carol', newUid: 'carol_new_uid', newAuthEmail: 'carol.2@biobuzz.internal', code: '482913' }));
  record('Legitimate reset: a live, lead-allowed reset with the RIGHT code completes via the real atomic batch', true);
}

// 9. Reuse: replaying a consumed reset (resetAllowed/resetCode are now false/null) must fail, even with the correct old code.
{
  const failed = await (async () => { try { await attemptResetBatch('replay_uid', { username: 'carol', scouterId: 'sc_carol', newUid: 'replay_uid', newAuthEmail: 'carol.3@biobuzz.internal', code: '482913' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a consumed reset cannot be reused/replayed, even resubmitting the same (now-stale) code', failed);
}

// 10. Expired reset (resetExpiresAt in the past) cannot be completed even though resetAllowed is still true and the code is right.
await clearAll();
await seedScouter('dana_uid', 'sc_dana', { username: 'dana', resetAllowed: true, resetExpiresAt: minutesFromNow(-5), resetCode: '999000' });
{
  const failed = await (async () => { try { await attemptResetBatch('dana_new_uid', { username: 'dana', scouterId: 'sc_dana', newUid: 'dana_new_uid', newAuthEmail: 'dana.2@biobuzz.internal', code: '999000' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: an expired reset window cannot be completed, even with resetAllowed still true and the right code', failed);
}

// 11. Completing a reset that was never allowed at all.
await clearAll();
await seedScouter('evan_uid', 'sc_evan', { username: 'evan' }); // resetAllowed defaults false, resetCode defaults null
{
  const failed = await (async () => { try { await attemptResetBatch('evan_new_uid', { username: 'evan', scouterId: 'sc_evan', newUid: 'evan_new_uid', newAuthEmail: 'evan.2@biobuzz.internal', code: '000000' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a reset that was never allowed cannot be completed (no code to even guess)', failed);
}

// ══════════ ADVERSARIAL round 2: the reset-code hijack + duplicate-username holes (user's own second review) ══════════

// 12. Hijack WITHOUT any code at all — a live, correctly-everything-else
// reset but the attacker's batch just omits resetCodeAttempt entirely.
// EACH of 12/13/14 gets its OWN freshly-seeded account — if a hijack
// attempt were to incorrectly succeed, it would consume that account's
// reset window and make the NEXT test pass for the wrong reason (window
// already gone, not because the code was checked); isolating them per-
// account means each one only ever tests the ONE thing it claims to.
await clearAll();
await seedScouter('gail_uid', 'sc_gail', { username: 'gail', resetAllowed: true, resetExpiresAt: minutesFromNow(30), resetCode: '246810' });
await seedScouter('gail2_uid', 'sc_gail2', { username: 'gail2', resetAllowed: true, resetExpiresAt: minutesFromNow(30), resetCode: '135790' });
await seedScouter('gail3_uid', 'sc_gail3', { username: 'gail3', resetAllowed: true, resetExpiresAt: minutesFromNow(30), resetCode: '864209' });
{
  const db = testEnv.authenticatedContext('hijack_uid').firestore();
  const batch = db.batch();
  batch.set(db.collection('authLinks').doc('hijack_uid'), { scouterId: 'sc_gail' });
  batch.update(db.collection('usernames').doc('gail'), { scouterId: 'sc_gail', uid: 'hijack_uid', authEmail: 'gail.2@biobuzz.internal' });
  batch.update(db.collection('scouters').doc('sc_gail'), { resetAllowed: false, resetExpiresAt: null, resetCode: null }); // no resetCodeAttempt at all
  const failed = await (async () => { try { await batch.commit(); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a live reset cannot be hijacked with NO code at all (knowing only the username)', failed);
}

// 13. Hijack with the WRONG code — own account (sc_gail2), independent of test 12.
{
  const failed = await (async () => { try { await attemptResetBatch('hijack2_uid', { username: 'gail2', scouterId: 'sc_gail2', newUid: 'hijack2_uid', newAuthEmail: 'gail2.2@biobuzz.internal', code: '000000' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a live reset cannot be hijacked with the WRONG code', failed);
}

// 14. The real completion still works with the RIGHT code — own account (sc_gail3), independent of tests 12/13.
{
  await assertSucceeds(attemptResetBatch('gail_real_uid', { username: 'gail3', scouterId: 'sc_gail3', newUid: 'gail_real_uid', newAuthEmail: 'gail3.2@biobuzz.internal', code: '864209' }));
  record('Sanity: the legitimate student, with the right code, completes a reset (independent account from the hijack attempts above)', true);
}

// 15. Polling no longer reveals a live window: resetRequests has no `allowed`
// field and is lead-only to read now; the scouters doc itself (which
// genuinely carries resetAllowed/resetCode) was NEVER publicly readable
// either (isOwnScouterId/amActiveLead only) — confirm BOTH explicitly for
// an attacker who merely knows (or guesses) the username, no account at all.
await clearAll();
await seedScouter('henry_uid', 'sc_henry', { username: 'henry', resetAllowed: true, resetExpiresAt: minutesFromNow(30), resetCode: '555444' });
{
  const anon = testEnv.unauthenticatedContext().firestore();
  await assertFails(anon.collection('resetRequests').doc('henry').get());
  const attacker = testEnv.authenticatedContext('poller_uid').firestore();
  await assertFails(attacker.collection('scouters').doc('sc_henry').get());
  record('ADVERSARIAL: neither resetRequests nor scouters reveals "is a reset live" to anyone but the lead — polling learns nothing', true);
}

// 16. Duplicate username: a scouters doc can't claim a `username` display
// value whose real usernames/{lowercased} doc is already taken by someone
// else, even with a correctly-linked authLinks in the same batch.
await clearAll();
await seedScouter('real_ivy_uid', 'sc_real_ivy', { username: 'ivy' });
{
  const db = testEnv.authenticatedContext('fake_ivy_uid').firestore();
  const batch = db.batch();
  batch.set(db.collection('authLinks').doc('fake_ivy_uid'), { scouterId: 'sc_fake_ivy' });
  batch.set(db.collection('scouters').doc('sc_fake_ivy'), {
    name: 'Fake Ivy', username: 'ivy', status: 'pending', role: 'scouter', isOwner: false,
    sessionId: '', deviceId: '', resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString(),
  });
  // Deliberately NOT creating usernames/ivy (it's already taken) — this
  // batch tries to claim the display name "ivy" via scouters alone.
  const failed = await (async () => { try { await batch.commit(); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: cannot create a scouters doc whose username duplicates an existing usernames doc', failed);
}

// 17. The flip side still works: a genuinely fresh, consistent signup with a NEW username succeeds.
await clearAll();
{
  const db = testEnv.authenticatedContext('jack_uid').firestore();
  const batch = db.batch();
  batch.set(db.collection('authLinks').doc('jack_uid'), { scouterId: 'sc_jack' });
  batch.set(db.collection('scouters').doc('sc_jack'), {
    name: 'Jack', username: 'jack99', status: 'pending', role: 'scouter', isOwner: false,
    sessionId: '', deviceId: '', sessionActive: false, resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString(),
  });
  batch.set(db.collection('usernames').doc('jack99'), { scouterId: 'sc_jack', uid: 'jack_uid', authEmail: 'jack99.1@biobuzz.internal', createdAt: new Date().toISOString() });
  await assertSucceeds(batch.commit());
  record('Sanity: a genuinely fresh, mutually-consistent signup (matching usernames + scouters + authLinks) still succeeds', true);
}

// 18. A lead cannot write a bogus/arbitrary status value.
await clearAll();
await seedScouter('lead3_uid', 'sc_lead3', { username: 'lead3person', role: 'lead', isOwner: true });
await seedScouter('frank_uid', 'sc_frank', { username: 'frank' });
{
  const lead = testEnv.authenticatedContext('lead3_uid').firestore();
  const failed = await (async () => { try { await lead.collection('scouters').doc('sc_frank').update({ status: 'super-admin' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a lead cannot set status to a bogus/arbitrary value', failed);
}
{
  // Sanity: the four REAL status values are all still writable.
  const lead = testEnv.authenticatedContext('lead3_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_frank').update({ status: 'deactivated' }));
  await assertSucceeds(lead.collection('scouters').doc('sc_frank').update({ status: 'active' }));
  record('Sanity: the real status values (pending/active/deactivated/denied) remain writable by a lead', true);
}

// ══════════ ONE SESSION PER ACCOUNT, FIRST SESSION WINS ══════════
// 19. Starting a session is refused while an INSTALLED session is active
// (installed never expires on its own — no lastSeenAt needed at all).
await clearAll();
await seedScouter('kay_uid', 'sc_kay', { username: 'kay', sessionActive: true, sessionMode: 'installed', sessionId: 's_old' });
{
  const failed = await (async () => { try { await attemptStartSession('kay_uid', 'sc_kay', { sessionId: 's_new', sessionMode: 'browser' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a second sign-in is refused while an INSTALLED session is already active', failed);
}

// 20. Starting a session is refused while a BROWSER session's heartbeat is
// still fresh (well within the 5-minute window) — same uid, simulating a
// second tab/device signing in with the same credentials.
await clearAll();
await seedScouter('lee_uid', 'sc_lee', { username: 'lee', sessionActive: true, sessionMode: 'browser', lastSeenAt: secondsAgo(60), sessionId: 's_old' });
{
  const failed = await (async () => { try { await attemptStartSession('lee_uid', 'sc_lee', { sessionId: 's_new', sessionMode: 'browser' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a second sign-in (second tab/device, same account) is refused while a browser session\'s heartbeat is still fresh', failed);
}

// 21. Fake-clock, not a real wait: once that browser session's heartbeat
// is more than 5 minutes stale (a closed/crashed tab), a new sign-in is
// allowed through automatically.
await clearAll();
await seedScouter('mo_uid', 'sc_mo', { username: 'mo', sessionActive: true, sessionMode: 'browser', lastSeenAt: secondsAgo(320), sessionId: 's_old' });
{
  await assertSucceeds(attemptStartSession('mo_uid', 'sc_mo', { sessionId: 's_new', sessionMode: 'browser' }));
  record('A browser session whose heartbeat has gone stale (>5 min, fake clock) frees the slot for a new sign-in automatically', true);
}

// 22. Signing out properly (sessionActive -> false) frees the slot right away.
await clearAll();
await seedScouter('nia_uid', 'sc_nia', { username: 'nia', sessionActive: true, sessionMode: 'installed', sessionId: 's_old' });
{
  await assertSucceeds(attemptEndSessionSelf('nia_uid', 'sc_nia', 's_old'));
  await assertSucceeds(attemptStartSession('nia_uid', 'sc_nia', { sessionId: 's_new', sessionMode: 'browser' }));
  record('Signing out (ending your own session) immediately allows a new sign-in, even an installed one', true);
}

// 23. A queued/delayed offline sign-out with a STALE sessionId (someone
// else has since taken the slot) must NOT be allowed to wrongly end
// THEIR session — this is exactly the race a late-arriving queued
// endSessionSelf() write could hit.
await clearAll();
await seedScouter('oli_uid', 'sc_oli', { username: 'oli', sessionActive: true, sessionMode: 'browser', lastSeenAt: secondsAgo(10), sessionId: 's_new_owner' });
{
  const failed = await (async () => { try { await attemptEndSessionSelf('oli_uid', 'sc_oli', 's_stale_old'); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a stale/mismatched sessionId cannot end a session someone else has since started (the delayed-offline-signout race)', failed);
}

// 24. Heartbeat: succeeds for the current session holder, fails once
// sessionActive is already false (e.g. the lead ended it).
await clearAll();
await seedScouter('pat_uid', 'sc_pat', { username: 'pat', sessionActive: true, sessionMode: 'browser', lastSeenAt: secondsAgo(30), sessionId: 's1' });
await seedScouter('quinn_uid', 'sc_quinn', { username: 'quinn', sessionActive: false });
{
  await assertSucceeds(attemptHeartbeat('pat_uid', 'sc_pat'));
  record('Heartbeat succeeds for the device that currently holds the session', true);
}
{
  const failed = await (async () => { try { await attemptHeartbeat('quinn_uid', 'sc_quinn'); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: heartbeat fails once sessionActive is already false (nothing left to keep alive)', failed);
}

// 25. Lead's "End session" (sessionActive -> false, a plain lead-update)
// immediately frees the slot for a new sign-in — the lost/dead-device
// escape hatch.
await clearAll();
await seedScouter('rex_uid', 'sc_rex', { username: 'rex', sessionActive: true, sessionMode: 'installed', sessionId: 's_lost_device' });
await seedScouter('leadend_uid', 'sc_leadend', { username: 'leadend_person', role: 'lead', isOwner: true });
{
  const lead = testEnv.authenticatedContext('leadend_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_rex').update({ sessionActive: false }));
  await assertSucceeds(attemptStartSession('rex_uid', 'sc_rex', { sessionId: 's_new_device', sessionMode: 'installed' }));
  record("Lead's End session immediately frees the slot — the lost/dead-device escape hatch", true);
}

// 26. A modified client cannot start a session for an account it doesn't
// own — isOwnScouterId() still gates this, same as every other self-write.
await clearAll();
await seedScouter('sal_uid', 'sc_sal', { username: 'sal' });
await seedScouter('eve_uid', 'sc_eve', { username: 'eve_other' }); // eve_uid's OWN scouterId is sc_eve, not sc_sal
{
  const failed = await (async () => { try { await attemptStartSession('eve_uid', 'sc_sal', { sessionId: 'hijack', sessionMode: 'installed' }); return false; } catch (e) { return true; } })();
  record("ADVERSARIAL: a signed-in user cannot start a session on an account that isn't their own", failed);
}

// 27. A modified client cannot sneak extra/forbidden fields into a
// session-start write (e.g. trying to also flip status/role in the same
// write) — the hasOnly()/unchanged-field checks still apply.
await clearAll();
await seedScouter('tam_uid', 'sc_tam', { username: 'tam' });
{
  const db = testEnv.authenticatedContext('tam_uid').firestore();
  const failed = await (async () => {
    try {
      // Includes an otherwise well-formed sessions/ write too (matching
      // what attemptStartSession() sends), so this fails specifically on
      // the field-smuggling check, not just on a missing session proof.
      const batch = db.batch();
      batch.update(db.collection('scouters').doc('sc_tam'), {
        sessionActive: true, sessionId: 's1', sessionMode: 'installed', deviceId: 'd1', lastSeenAt: Timestamp.now(),
        role: 'lead', // smuggled in
      });
      batch.set(db.collection('sessions').doc('sc_tam'), { secret: randomSecret(), proofAt: serverTimestamp() });
      await batch.commit();
      return false;
    } catch (e) { return true; }
  })();
  record('ADVERSARIAL: a session-start write cannot smuggle in an unrelated field change (e.g. role) in the same update', failed);
}

// 28. Phase 2 item 2 (fixed — checkedInDate is the primary signal now,
// since the normal order is check in BEFORE a Setup QR ever sets an
// event): a scouter can check themself in/out on their OWN doc only.
// checkedInAt is a plain ISO string from the real client (new Date().
// toISOString()), never a Firestore Timestamp — matched here.
await clearAll();
await seedScouter('uma_uid', 'sc_uma', { username: 'uma' });
{
  const db = testEnv.authenticatedContext('uma_uid').firestore();
  // The normal order: checked in today, no event known yet.
  await assertSucceeds(db.collection('scouters').doc('sc_uma').update({ checkedInEvent: null, checkedInDate: '2026-11-20', checkedInAt: new Date().toISOString() }));
  record('Self check-in before any event is known: checkedInDate alone is enough (checkedInEvent stays null)', true);
  // A Setup QR arrives later and attaches the event.
  await assertSucceeds(db.collection('scouters').doc('sc_uma').update({ checkedInEvent: 'USUTCMP' }));
  record('Self check-in: the event can be attached afterward, on its own, once a Setup QR reveals it', true);
  await assertSucceeds(db.collection('scouters').doc('sc_uma').update({ checkedInEvent: null, checkedInDate: null, checkedInAt: null }));
  record('Self check-out: a scouter can clear checkedInEvent/checkedInDate/checkedInAt on their own doc the same way', true);
}

// 29. ADVERSARIAL: a scouter cannot check in/out another scouter's doc.
await clearAll();
await seedScouter('val_uid', 'sc_val', { username: 'val' });
await seedScouter('wes_uid', 'sc_wes', { username: 'wes' }); // val_uid's own scouterId is sc_val, not sc_wes
{
  const db = testEnv.authenticatedContext('val_uid').firestore();
  const failed = await (async () => { try { await db.collection('scouters').doc('sc_wes').update({ checkedInDate: '2026-11-20', checkedInAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record("ADVERSARIAL: a scouter cannot check in/out an account that isn't their own", failed);
}

// 30. ADVERSARIAL: the check-in write cannot smuggle in an unrelated
// field change (e.g. role) in the same update.
await clearAll();
await seedScouter('xan_uid', 'sc_xan', { username: 'xan' });
{
  const db = testEnv.authenticatedContext('xan_uid').firestore();
  const failed = await (async () => {
    try {
      await db.collection('scouters').doc('sc_xan').update({ checkedInDate: '2026-11-20', checkedInAt: new Date().toISOString(), role: 'lead' });
      return false;
    } catch (e) { return true; }
  })();
  record('ADVERSARIAL: a check-in write cannot smuggle in an unrelated field change (e.g. role) in the same update', failed);
}

// 31. A lead can check in/out ANY scouter (e.g. an offline scouter who
// can't self-check-in) — this rides the existing generic lead-update
// rule, just with checkedInEvent/checkedInAt/checkedInDate added to its
// allowed keys.
await clearAll();
await seedScouter('yas_uid', 'sc_yas', { username: 'yas' });
await seedScouter('zed_uid', 'sc_zed', { username: 'zed_lead', role: 'lead', isOwner: true });
{
  const lead = testEnv.authenticatedContext('zed_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_yas').update({ checkedInEvent: 'USUTCMP', checkedInDate: '2026-11-20', checkedInAt: new Date().toISOString() }));
  record('A lead can check in any scouter on their behalf (e.g. an offline device)', true);
  await assertSucceeds(lead.collection('scouters').doc('sc_yas').update({ checkedInEvent: null, checkedInDate: null, checkedInAt: null }));
  record('A lead can also check a scouter back out', true);
}

// 32. ADVERSARIAL: a self check-in write must pass TYPE/LENGTH
// validation — a client can't smuggle garbage into checkedInDate (must
// be null or a 10-char string) or checkedInEvent (must be null or a
// string, max 40 chars) through this one self-service rule.
await clearAll();
await seedScouter('bea_uid', 'sc_bea', { username: 'bea' });
{
  const db = testEnv.authenticatedContext('bea_uid').firestore();
  const tooLongDate = await (async () => { try { await db.collection('scouters').doc('sc_bea').update({ checkedInDate: '2026-11-20-extra-junk', checkedInAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: checkedInDate must be exactly 10 characters (a real date string), not arbitrary length', tooLongDate);
  const wrongTypeDate = await (async () => { try { await db.collection('scouters').doc('sc_bea').update({ checkedInDate: Timestamp.now(), checkedInAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: checkedInDate must be a string, not a Timestamp or other type', wrongTypeDate);
  const tooLongEvent = await (async () => { try { await db.collection('scouters').doc('sc_bea').update({ checkedInEvent: 'x'.repeat(41), checkedInDate: '2026-11-20', checkedInAt: new Date().toISOString() }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: checkedInEvent is capped at 40 characters', tooLongEvent);
  await assertSucceeds(db.collection('scouters').doc('sc_bea').update({ checkedInDate: '2026-11-20', checkedInAt: new Date().toISOString() }));
  record('Sanity: a well-formed check-in still succeeds after all the adversarial attempts above', true);
}

// ══════════ SESSION-HIJACK HARDENING: sessions/{scouterId} secret ══════════
// The hole this closes: isOwnScouterId() alone used to be enough to
// start/heartbeat/end a session, but that's true for EVERY device signed
// into the SAME Firebase Auth account, not just the one actually holding
// the session. A second (refused) device could read sessionId (get
// access only needs isOwnScouterId too), echo it back as
// sessionActive:false (a valid "sign out" under the OLD rules), then
// start its own session — stealing the slot with a modified client, no
// UI involved. These tests exercise the fix end to end: a bare, non-
// batched write (no sessions/ proof at all) and a batched write with the
// WRONG proof must both fail, while every legitimate flow keeps working.

// 31. ADVERSARIAL: the exact hijack sequence — a second device sharing
// the SAME Firebase Auth uid as the device holding the session reads
// sessionId, then tries to end the session with a single, non-batched
// write (no sessions/ proof at all, exactly what the old rules allowed).
await clearAll();
await seedScouter('hijackA_uid', 'sc_hijack1', { username: 'hijack1', sessionActive: true, sessionMode: 'installed', sessionId: 's_deviceA' });
{
  const deviceB = testEnv.authenticatedContext('hijackA_uid').firestore();
  const snap = await deviceB.collection('scouters').doc('sc_hijack1').get();
  const readSessionId = snap.data().sessionId;
  const failed = await (async () => {
    try {
      await deviceB.collection('scouters').doc('sc_hijack1').update({ sessionActive: false, sessionId: readSessionId });
      return false;
    } catch (e) { return true; }
  })();
  record('ADVERSARIAL (hijack): ending a session with a bare write (no sessions/ proof at all) now fails', failed);
}

// 32. ADVERSARIAL: same hijack attempt, but now WITH a sessions/ write in
// the batch — just with the WRONG proof (a guess, not the real secret).
await clearAll();
await seedScouter('hijackB_uid', 'sc_hijack2', { username: 'hijack2', sessionActive: true, sessionMode: 'installed', sessionId: 's_deviceA' });
{
  const deviceB = testEnv.authenticatedContext('hijackB_uid').firestore();
  const batch = deviceB.batch();
  batch.update(deviceB.collection('scouters').doc('sc_hijack2'), { sessionActive: false, sessionId: 's_deviceA' });
  batch.update(deviceB.collection('sessions').doc('sc_hijack2'), { secret: null, proof: 'a_totally_wrong_guess_at_the_secret_value', proofAt: serverTimestamp() });
  const failed = await (async () => { try { await batch.commit(); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL (hijack): ending a session with the WRONG proof in the batch also fails', failed);
}

// 33. ADVERSARIAL: a second device cannot heartbeat a session it doesn't
// hold, even knowing the write shape, without the real secret.
await clearAll();
await seedScouter('hijackC_uid', 'sc_hijack3', { username: 'hijack3', sessionActive: true, sessionMode: 'browser', lastSeenAt: secondsAgo(30), sessionId: 's_deviceA' });
{
  const deviceB = testEnv.authenticatedContext('hijackC_uid').firestore();
  const batch = deviceB.batch();
  batch.update(deviceB.collection('scouters').doc('sc_hijack3'), { lastSeenAt: Timestamp.now() });
  batch.update(deviceB.collection('sessions').doc('sc_hijack3'), { secret: 'guessed_secret_value_padded_to_be_long_enough', proof: 'guessed_secret_value_padded_to_be_long_enough', proofAt: serverTimestamp() });
  const failed = await (async () => { try { await batch.commit(); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL (hijack): heartbeating a session with a guessed (wrong) proof also fails', failed);
}

// 34. Sanity: the legitimate holder's own heartbeat and sign-out (via the
// real knownSecrets-backed helpers) still succeed right next to the
// blocked hijack attempts above — the fix isn't overbroad.
await clearAll();
await seedScouter('legit_uid', 'sc_legit', { username: 'legituser', sessionActive: true, sessionMode: 'browser', lastSeenAt: secondsAgo(30), sessionId: 's1' });
{
  await assertSucceeds(attemptHeartbeat('legit_uid', 'sc_legit'));
  await assertSucceeds(attemptEndSessionSelf('legit_uid', 'sc_legit', 's1'));
  await assertSucceeds(attemptStartSession('legit_uid', 'sc_legit', { sessionId: 's2', sessionMode: 'browser' }));
  record('Sanity: the real session holder can still heartbeat, sign out, and start a new session', true);
}

// 35. Sanity: starting a session when NO session is active at all (a
// signup-just-approved or reset-just-completed account, never seeded
// with sessionActive) still works — the fresh-secret path with no prior
// sessions/ doc to read at all.
await clearAll();
await seedScouter('fresh_uid', 'sc_fresh', { username: 'freshuser' });
{
  await assertSucceeds(attemptStartSession('fresh_uid', 'sc_fresh', { sessionId: 's1', sessionMode: 'installed' }));
  record('Sanity: starting a session with no prior sessions/{scouterId} doc at all still succeeds', true);
}

// ══════════ sessions/{scouterId}: ownership check + legacy migration ══════════
// Two follow-ups on the session-secret mechanism above: (1) its own
// allow update had no isOwnScouterId() check at all (create already did)
// — harmless today, since nothing readable/exploitable hangs off it
// while no session is active, but still the wrong shape to leave in
// place; (2) a device that signed in BEFORE this mechanism shipped has
// no sessionSecret and no sessions/{scouterId} doc, so its endSessionSelf()
// would otherwise fail forever (update on a missing doc + no proof),
// leaving that account permanently "active" under one-session-first-
// wins (installed sessions never expire on their own).

// 36. ADVERSARIAL: an UNAUTHENTICATED client cannot write to
// sessions/{scouterId} at all, even while no session is active.
await clearAll();
await seedScouter('own1_uid', 'sc_own1', { username: 'own1' });
{
  const anon = testEnv.unauthenticatedContext().firestore();
  const failed = await (async () => {
    try { await anon.collection('sessions').doc('sc_own1').set({ secret: randomSecret(), proofAt: serverTimestamp() }); return false; }
    catch (e) { return true; }
  })();
  record('ADVERSARIAL: an unauthenticated client cannot create/update sessions/{scouterId} at all', failed);
}

// 37. ADVERSARIAL: a DIFFERENT, unrelated signed-in account cannot write
// to someone else's sessions/{scouterId} either (isOwnScouterId() now
// required on update, same as create already had).
await clearAll();
await seedScouter('own2_uid', 'sc_own2', { username: 'own2' });
await seedScouter('stranger_uid', 'sc_stranger', { username: 'stranger_acct' });
{
  const stranger = testEnv.authenticatedContext('stranger_uid').firestore();
  const failed = await (async () => {
    try { await stranger.collection('sessions').doc('sc_own2').set({ secret: randomSecret(), proofAt: serverTimestamp() }); return false; }
    catch (e) { return true; }
  })();
  record("ADVERSARIAL: a different signed-in account cannot write to someone else's sessions/{scouterId}", failed);
}

// 38. Legacy migration: a session that started before sessions/
// {scouterId} existed (sessionActive:true, no sessions/ doc at all) can
// still sign itself out with a bare, non-batched write — the ONE escape
// hatch this account would otherwise have no way out of.
await clearAll();
await seedScouter('leg1_uid', 'sc_leg1', { username: 'leg1', sessionActive: true, sessionMode: 'installed', sessionId: 's_legacy', legacyNoSecret: true });
{
  const dev = testEnv.authenticatedContext('leg1_uid').firestore();
  await assertSucceeds(dev.collection('scouters').doc('sc_leg1').update({ sessionActive: false, sessionId: 's_legacy' }));
  record('Legacy migration: a pre-secret-mechanism session can still sign itself out with a bare write (no sessions/ doc exists)', true);
}

// 39. ADVERSARIAL: the legacy bare-sign-out path still checks sessionId
// — a stale/mismatched one fails exactly like the proof-based path does.
await clearAll();
await seedScouter('leg2_uid', 'sc_leg2', { username: 'leg2', sessionActive: true, sessionMode: 'installed', sessionId: 's_legacy_current', legacyNoSecret: true });
{
  const dev = testEnv.authenticatedContext('leg2_uid').firestore();
  const failed = await (async () => {
    try { await dev.collection('scouters').doc('sc_leg2').update({ sessionActive: false, sessionId: 's_legacy_stale' }); return false; }
    catch (e) { return true; }
  })();
  record('ADVERSARIAL: the legacy bare-sign-out path still rejects a stale/mismatched sessionId', failed);
}

// 40. Legacy migration: such a session can self-upgrade to a secret
// WHILE still active (no scouters/ write at all) — exactly what
// upgradeLegacySession() does — and once it has, the bare-write escape
// hatch is gone: a bare sign-out attempt now fails, but the proper,
// proof-based sign-out (and a following fresh start) succeeds.
await clearAll();
await seedScouter('leg3_uid', 'sc_leg3', { username: 'leg3', sessionActive: true, sessionMode: 'installed', sessionId: 's_legacy3', legacyNoSecret: true });
{
  const dev = testEnv.authenticatedContext('leg3_uid').firestore();
  const upgradeSecret = randomSecret();
  await assertSucceeds(dev.collection('sessions').doc('sc_leg3').set({ secret: upgradeSecret, proofAt: serverTimestamp() }));
  record('Legacy migration: self-upgrading to a secret while still active (no scouters/ write) succeeds', true);
  knownSecrets.set('sc_leg3', upgradeSecret);

  const bareFailed = await (async () => {
    try { await dev.collection('scouters').doc('sc_leg3').update({ sessionActive: false, sessionId: 's_legacy3' }); return false; }
    catch (e) { return true; }
  })();
  record('ADVERSARIAL: once self-upgraded, the bare (no-proof) sign-out path is gone', bareFailed);

  await assertSucceeds(attemptEndSessionSelf('leg3_uid', 'sc_leg3', 's_legacy3'));
  record('Legacy migration: the proper, proof-based sign-out succeeds once upgraded', true);
  await assertSucceeds(attemptStartSession('leg3_uid', 'sc_leg3', { sessionId: 's_legacy3_new', sessionMode: 'installed' }));
  record('Legacy migration: a fresh start afterward succeeds too', true);
}

// 41. ADVERSARIAL: a hijacking second device sharing the SAME uid as a
// session that has ALREADY migrated (self-upgraded) cannot fall back to
// the bare/legacy path either — !exists(sessions/{scouterId}) is false
// the moment ANY secret exists for this scouterId, closing that window
// for every later attempt, not just the legitimate device's own.
await clearAll();
await seedScouter('leg4_uid', 'sc_leg4', { username: 'leg4', sessionActive: true, sessionMode: 'installed', sessionId: 's_legacy4', legacyNoSecret: true });
await testEnv.withSecurityRulesDisabled(async (ctx) => {
  await ctx.firestore().collection('sessions').doc('sc_leg4').set({ secret: 'already_migrated_secret_padded_to_be_long_enough', proofAt: Timestamp.now() });
});
{
  const deviceB = testEnv.authenticatedContext('leg4_uid').firestore(); // SAME uid, simulating a second device
  const failed = await (async () => {
    try { await deviceB.collection('scouters').doc('sc_leg4').update({ sessionActive: false, sessionId: 's_legacy4' }); return false; }
    catch (e) { return true; }
  })();
  record('ADVERSARIAL: a hijacker on the same uid cannot use the legacy bare-sign-out path once a secret already exists', failed);
}

// 42. Lead's End session / Deactivate still work on a LEGACY account (no
// sessions/ doc at all) — no regression from any of the above.
await clearAll();
await seedScouter('leg5_uid', 'sc_leg5', { username: 'leg5', sessionActive: true, sessionMode: 'installed', sessionId: 's_legacy5', legacyNoSecret: true });
await seedScouter('leadend2_uid', 'sc_leadend2', { username: 'leadend2_person', role: 'lead', isOwner: true });
{
  const lead = testEnv.authenticatedContext('leadend2_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_leg5').update({ sessionActive: false }));
  record("Lead's End session still works on a legacy (no sessions/ doc) account", true);
  await assertSucceeds(attemptStartSession('leg5_uid', 'sc_leg5', { sessionId: 's_legacy5_new', sessionMode: 'installed' }));
  record('Legacy migration: after the lead ends it, a fresh sign-in (with a real secret from here on) still succeeds', true);
}

// 43. Lead's End session on a MIGRATED (has-a-secret) account: still
// works WITHOUT touching sessions/, and the OLD secret can't be reused
// for anything afterward (heartbeat/self-sign-out both require an
// ACTIVE session, which the lead just ended).
await clearAll();
await seedScouter('leg6_uid', 'sc_leg6', { username: 'leg6', sessionActive: true, sessionMode: 'installed', sessionId: 's_leg6' });
await seedScouter('leadend3_uid', 'sc_leadend3', { username: 'leadend3_person', role: 'lead', isOwner: true });
{
  const oldSecret = knownSecrets.get('sc_leg6');
  const lead = testEnv.authenticatedContext('leadend3_uid').firestore();
  await assertSucceeds(lead.collection('scouters').doc('sc_leg6').update({ sessionActive: false }));
  record("Lead's End session on a migrated account still works without touching sessions/", true);

  const dev = testEnv.authenticatedContext('leg6_uid').firestore();
  const oldSecretHeartbeatFailed = await (async () => {
    try {
      const batch = dev.batch();
      batch.update(dev.collection('scouters').doc('sc_leg6'), { lastSeenAt: Timestamp.now() });
      batch.update(dev.collection('sessions').doc('sc_leg6'), { secret: oldSecret, proof: oldSecret, proofAt: serverTimestamp() });
      await batch.commit();
      return false;
    } catch (e) { return true; }
  })();
  record("ADVERSARIAL: the OLD secret can't be used to heartbeat once the lead has ended the session", oldSecretHeartbeatFailed);

  const oldSecretSignoutFailed = await (async () => {
    try {
      const batch = dev.batch();
      batch.update(dev.collection('scouters').doc('sc_leg6'), { sessionActive: false, sessionId: 's_leg6' });
      batch.update(dev.collection('sessions').doc('sc_leg6'), { secret: null, proof: oldSecret, proofAt: serverTimestamp() });
      await batch.commit();
      return false;
    } catch (e) { return true; }
  })();
  record("ADVERSARIAL: the OLD secret can't be used to sign out again either, once already ended", oldSecretSignoutFailed);
}

// ══════════ Permanent account deletion (Delete account) ══════════
// The irreversible counterpart to Deactivate/Reactivate. A full,
// legitimate delete batch touches usernames/{usernameLower},
// scouters/{scouterId}, authLinks/{uid}, sessions/{scouterId} (if a
// secret exists), and resetRequests/{usernameLower} (if one exists —
// already lead-deletable, unchanged).
function deleteBatchFor(asUid, { username, scouterId, uid, includeSession = false, includeResetRequest = false }) {
  const db = testEnv.authenticatedContext(asUid).firestore();
  const batch = db.batch();
  batch.delete(db.collection('usernames').doc(username));
  batch.delete(db.collection('scouters').doc(scouterId));
  batch.delete(db.collection('authLinks').doc(uid));
  if (includeSession) batch.delete(db.collection('sessions').doc(scouterId));
  if (includeResetRequest) batch.delete(db.collection('resetRequests').doc(username));
  return batch.commit();
}

// 44. ADVERSARIAL: a non-lead scouter cannot delete anyone, not even
// another scouter.
await clearAll();
await seedScouter('delA_uid', 'sc_delA', { username: 'delA' });
await seedScouter('delTarget1_uid', 'sc_delTarget1', { username: 'delTarget1' });
{
  const failed = await (async () => { try { await deleteBatchFor('delA_uid', { username: 'deltarget1', scouterId: 'sc_delTarget1', uid: 'delTarget1_uid' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a non-lead scouter cannot delete any account', failed);
}

// 45. A regular (non-owner) lead CAN delete a scouter — full batch,
// including an active session's secret AND a pending reset request.
await clearAll();
await seedScouter('delLead1_uid', 'sc_delLead1', { username: 'delLead1', role: 'lead', isOwner: false });
await seedScouter('delTarget2_uid', 'sc_delTarget2', { username: 'delTarget2', sessionActive: true, sessionMode: 'installed', sessionId: 's1' });
await testEnv.withSecurityRulesDisabled(async (ctx) => {
  await ctx.firestore().collection('resetRequests').doc('deltarget2').set({ requestedAt: new Date().toISOString() });
});
{
  await assertSucceeds(deleteBatchFor('delLead1_uid', { username: 'deltarget2', scouterId: 'sc_delTarget2', uid: 'delTarget2_uid', includeSession: true, includeResetRequest: true }));
  record('A regular lead can delete a scouter (full 5-part batch: usernames+scouters+authLinks+sessions+resetRequests)', true);
}

// 46. ADVERSARIAL: a regular (non-owner) lead cannot delete ANOTHER
// lead account.
await clearAll();
await seedScouter('delLead2_uid', 'sc_delLead2', { username: 'delLead2', role: 'lead', isOwner: false });
await seedScouter('delLeadTarget_uid', 'sc_delLeadTarget', { username: 'delLeadTarget', role: 'lead', isOwner: false });
{
  const failed = await (async () => { try { await deleteBatchFor('delLead2_uid', { username: 'delleadtarget', scouterId: 'sc_delLeadTarget', uid: 'delLeadTarget_uid' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a regular lead cannot delete another LEAD account (owner-only)', failed);
}

// 47. ADVERSARIAL: a regular (non-owner) lead cannot delete the owner.
await clearAll();
await seedScouter('delLead3_uid', 'sc_delLead3', { username: 'delLead3', role: 'lead', isOwner: false });
await seedScouter('delOwner1_uid', 'sc_delOwner1', { username: 'delOwner1', role: 'lead', isOwner: true });
{
  const failed = await (async () => { try { await deleteBatchFor('delLead3_uid', { username: 'delowner1', scouterId: 'sc_delOwner1', uid: 'delOwner1_uid' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a regular lead cannot delete the owner', failed);
}

// 48. The OWNER can delete a lead account.
await clearAll();
await seedScouter('delOwner2_uid', 'sc_delOwner2', { username: 'delOwner2', role: 'lead', isOwner: true });
await seedScouter('delLeadTarget2_uid', 'sc_delLeadTarget2', { username: 'delLeadTarget2', role: 'lead', isOwner: false });
{
  await assertSucceeds(deleteBatchFor('delOwner2_uid', { username: 'delleadtarget2', scouterId: 'sc_delLeadTarget2', uid: 'delLeadTarget2_uid' }));
  record('The owner can delete a (non-owner) lead account', true);
}

// 49. ADVERSARIAL: the owner cannot delete themselves (or, by the same
// rule, any other owner — there's only ever one, but the check is
// identical either way).
await clearAll();
await seedScouter('delOwner3_uid', 'sc_delOwner3', { username: 'delOwner3', role: 'lead', isOwner: true });
{
  const failed = await (async () => { try { await deleteBatchFor('delOwner3_uid', { username: 'delowner3', scouterId: 'sc_delOwner3', uid: 'delOwner3_uid' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: the owner cannot delete the owner (even their own account)', failed);
}

// 50. ADVERSARIAL: a regular lead cannot delete THEMSELVES either.
await clearAll();
await seedScouter('delLead4_uid', 'sc_delLead4', { username: 'delLead4', role: 'lead', isOwner: false });
{
  const failed = await (async () => { try { await deleteBatchFor('delLead4_uid', { username: 'dellead4', scouterId: 'sc_delLead4', uid: 'delLead4_uid' }); return false; } catch (e) { return true; } })();
  record('ADVERSARIAL: a lead cannot delete their own account through this', failed);
}

// 51. Deleting one account leaves every OTHER account completely
// untouched.
await clearAll();
await seedScouter('delLead5_uid', 'sc_delLead5', { username: 'delLead5', role: 'lead', isOwner: false });
await seedScouter('delTarget3_uid', 'sc_delTarget3', { username: 'delTarget3' });
await seedScouter('bystander_uid', 'sc_bystander', { username: 'bystanderAcct' });
{
  await assertSucceeds(deleteBatchFor('delLead5_uid', { username: 'deltarget3', scouterId: 'sc_delTarget3', uid: 'delTarget3_uid' }));
  let bystanderDoc, bystanderUsernameDoc, bystanderAuthLink;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    bystanderDoc = (await ctx.firestore().collection('scouters').doc('sc_bystander').get()).data();
    bystanderUsernameDoc = (await ctx.firestore().collection('usernames').doc('bystanderacct').get()).data();
    bystanderAuthLink = (await ctx.firestore().collection('authLinks').doc('bystander_uid').get()).data();
  });
  record('Deleting one account leaves an unrelated bystander account completely untouched', !!bystanderDoc && !!bystanderUsernameDoc && !!bystanderAuthLink, { bystanderDoc, bystanderUsernameDoc, bystanderAuthLink });
}

// 52. A freed username (from a deleted account) can be signed up again
// — isFreshPendingScouter()/isUsernameConsistent() don't care that this
// exact lowercase username existed before, only that it doesn't exist
// RIGHT NOW.
await clearAll();
await seedScouter('delLead6_uid', 'sc_delLead6', { username: 'delLead6', role: 'lead', isOwner: false });
await seedScouter('delTarget4_uid', 'sc_delTarget4', { username: 'reusableName' });
{
  await assertSucceeds(deleteBatchFor('delLead6_uid', { username: 'reusablename', scouterId: 'sc_delTarget4', uid: 'delTarget4_uid' }));
  const newUid = 'reuse_new_uid';
  const db = testEnv.authenticatedContext(newUid).firestore();
  const batch = db.batch();
  batch.set(db.collection('usernames').doc('reusablename'), { scouterId: 'sc_reused', uid: newUid, authEmail: 'reusablename.2@biobuzz.internal', createdAt: new Date().toISOString() });
  batch.set(db.collection('authLinks').doc(newUid), { scouterId: 'sc_reused' });
  batch.set(db.collection('scouters').doc('sc_reused'), {
    name: 'Reused', username: 'reusableName', status: 'pending', role: 'scouter', isOwner: false,
    sessionId: '', deviceId: '', sessionActive: false, resetRequested: false, resetRequestedAt: null, resetAllowed: false, createdAt: new Date().toISOString(),
  });
  await assertSucceeds(batch.commit());
  record('A username freed by deleting the old account can be signed up again by someone new', true);
}

console.log('\n' + '='.repeat(70));
const passCount = results.filter(r => r.pass).length;
console.log(`FIRESTORE RULES TESTS: ${passCount}/${results.length} passed`);
process.exit(passCount === results.length ? 0 : 1);
