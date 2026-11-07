// Real security-rules tests against the Firestore emulator (not mocked) —
// @firebase/rules-unit-testing talks to a locally-running emulator loaded
// with the actual firestore.rules file, so these exercise the REAL rule
// evaluation, not a reimplementation of it. Run with:
//   firebase emulators:exec --only firestore --project demo-biobuzz \
//     "node tests/firestore-rules.test.mjs"
// (or against an already-running emulator on 127.0.0.1:8089, which is how
// this was developed/run — see the project memory for the exact session).
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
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
async function seedScouter(uid, scouterId, { username, name = 'Test', role = 'scouter', status = 'active', isOwner = false, resetRequested = false, resetAllowed = false }) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection('authLinks').doc(uid).set({ scouterId });
    await db.collection('scouters').doc(scouterId).set({
      name, username, status, role, isOwner, sessionId: 's1', deviceId: 'd1',
      resetRequested, resetRequestedAt: null, resetAllowed, createdAt: new Date().toISOString(),
    });
    await db.collection('usernames').doc(username.toLowerCase()).set({ scouterId, uid, authEmail: `${username}.1@biobuzz.internal`, createdAt: new Date().toISOString() });
  });
}
async function clearAll() { await testEnv.clearFirestore(); }

// ══════════ Signup ══════════
await clearAll();
{
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  await assertSucceeds(alice.collection('authLinks').doc('alice_uid').set({ scouterId: 'sc_alice' }));
  await assertSucceeds(alice.collection('scouters').doc('sc_alice').set({
    name: 'Alice', username: 'alice', status: 'pending', role: 'scouter', isOwner: false,
    sessionId: 's1', deviceId: 'd1', resetRequested: false, resetAllowed: false, createdAt: new Date().toISOString(),
  }));
  await assertSucceeds(alice.collection('usernames').doc('alice').set({ scouterId: 'sc_alice', uid: 'alice_uid', authEmail: 'alice.1@biobuzz.internal', createdAt: new Date().toISOString() }));
  record('Signup: authenticated user can create their own authLinks + scouters(pending) + usernames docs', true);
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
  const alice = testEnv.authenticatedContext('alice_uid').firestore();
  await assertSucceeds(alice.collection('scouters').doc('sc_alice').update({ sessionId: 's2', deviceId: 'd2', sessionChangedAt: new Date().toISOString(), lastSignInAt: new Date().toISOString() }));
  record('Scouter: CAN update their own sessionId/deviceId/sessionChangedAt (this is what sign-in actually does)', true);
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
  await assertSucceeds(lead.collection('scouters').doc('sc_carol').update({ resetAllowed: true }));
  record('Lead: can allow a password reset', true);
}
{
  const newCarol = testEnv.authenticatedContext('carol_new_uid').firestore();
  await assertSucceeds(newCarol.collection('usernames').doc('carol').update({ scouterId: 'sc_carol', uid: 'carol_new_uid', authEmail: 'carol.2@biobuzz.internal' }));
  record('Reset completion: a new uid can re-point usernames/{name} to itself once resetAllowed is true', true);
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
  await assertSucceeds(anon.collection('resetRequests').doc('erin').get());
  record('Reset requests: get is PUBLIC even logged out (completePasswordReset() needs this)', true);
}
{
  const anon = testEnv.unauthenticatedContext().firestore();
  await assertFails(anon.collection('resetRequests').get());
  record('Reset requests: list is NOT public (lead-only, prevents enumeration)', true);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('resetRequests').get());
  record('Reset requests: listable (and deletable) by a lead', true);
}
{
  const lead = testEnv.authenticatedContext('lead_uid').firestore();
  await assertSucceeds(lead.collection('resetRequests').doc('erin').update({ allowed: true }));
  record('Lead: can flip resetRequests/{username}.allowed (mirrors scouters/{id}.resetAllowed)', true);
}
{
  // erin's doc already has allowed:true from the lead write just above —
  // flip it to a genuinely DIFFERENT value, or diff().affectedKeys() is
  // empty (a same-value no-op vacuously satisfies hasOnly([]) either way)
  // and this wouldn't actually exercise the rule.
  const anon = testEnv.unauthenticatedContext().firestore();
  const failed = await (async () => { try { await anon.collection('resetRequests').doc('erin').update({ allowed: false }); return false; } catch (e) { return true; } })();
  record('Reset requests: only a lead can flip `allowed`, never an anonymous client', failed);
}
await clearAll();
await seedScouter('lead2_uid', 'sc_lead2', { username: 'lead2person', role: 'lead', isOwner: true });
{
  // The lead can pre-emptively create this doc (allowed-only) before any
  // student has ever tapped "Forgot password".
  const lead = testEnv.authenticatedContext('lead2_uid').firestore();
  await assertSucceeds(lead.collection('resetRequests').doc('frank').set({ allowed: true }));
  record('Lead: can pre-emptively create a resetRequests doc (allowed only, before any request exists)', true);
}

console.log('\n' + '='.repeat(70));
const passCount = results.filter(r => r.pass).length;
console.log(`FIRESTORE RULES TESTS: ${passCount}/${results.length} passed`);
process.exit(passCount === results.length ? 0 : 1);
