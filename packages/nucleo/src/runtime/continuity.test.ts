import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reserveContinuity, completeContinuity, claimContinuity } from './continuity.ts';
import type { ContinuityState, ContinuityRequest, ContinuityProof } from './continuity.ts';

const account = { provider: 'claude' as const, providerAccountId: 'account-a', organizationId: 'org-a', profileId: 'profile-a', machineId: 'host-a', environmentId: 'ssh-a' };
const session = { provider: 'claude' as const, providerSessionId: 'session-a', profileId: 'profile-a', machineId: 'host-a', environmentId: 'ssh-a' };
function fixture(): { state: ContinuityState; request: ContinuityRequest; proof: ContinuityProof } {
  const binding = { workstream: 'work-a', account, session, checkout: '/fixture/repo-a', checkpoint: 'checkpoint-a' };
  return {
    state: { binding, revision: 0, fence: 0, pending: null },
    request: { id: 'request-a', revision: 0, source: binding, destination: { ...account, providerAccountId: 'account-b', profileId: 'profile-b' }, mode: 'fresh' },
    proof: { account: { ...account, providerAccountId: 'account-b', profileId: 'profile-b' }, session: { ...session, providerSessionId: 'session-b', profileId: 'profile-b' }, checkout: binding.checkout, verifiedAt: 100, officialResume: false, historyVerified: false, checkpoint: binding.checkpoint },
  };
}
// #773/AC-1 #773/AC-2
test('rejects forged source and foreign or unknown organizations', () => {
  const { state, request } = fixture();
  assert.deepEqual(reserveContinuity(state, { ...request, source: { ...request.source, workstream: 'foreign' } }), { ok: false, reason: 'source_mismatch' });
  for (const organizationId of ['org-b', null]) assert.equal(reserveContinuity(state, { ...request, destination: { ...request.destination, organizationId } }).ok, false);
});
// #773/AC-3
test('reservation is immutable, serialized and retryable without a second launch', () => {
  const { state, request } = fixture();
  const result = reserveContinuity(state, request);
  assert.ok(result.ok);
  assert.equal(state.pending, null);
  assert.equal(result.state.fence, 1);
  assert.deepEqual(reserveContinuity(result.state, request), { ok: false, reason: 'reconcile_required' });
  assert.equal(reserveContinuity(result.state, { ...request, id: 'other', revision: 1 }).ok, false);
});
// #773/AC-5 #773/AC-6 #773/AC-7 #773/AC-9
test('fresh completion requires current fence, exact destination, new ID and delivered checkpoint', () => {
  const { state, request, proof } = fixture();
  const reserved = reserveContinuity(state, request);
  assert.ok(reserved.ok);
  for (const changed of [{ ...proof, checkpoint: null }, { ...proof, verifiedAt: 101 }, { ...proof, checkout: '/other' }, { ...proof, session: { ...proof.session, providerSessionId: 'session-a' } }, { ...proof, account }]) {
    assert.equal(completeContinuity(reserved.state, changed, 1, 100).ok, false);
  }
  assert.equal(completeContinuity(reserved.state, proof, 0, 100).ok, false);
  const done = completeContinuity(reserved.state, proof, 1, 100);
  assert.ok(done.ok);
  assert.equal(done.state.binding.session.providerSessionId, 'session-b');
  assert.equal(done.state.pending, null);
  assert.equal(completeContinuity(done.state, proof, 1, 100).ok, false);
});
// #773/AC-8
test('native resume requires same ID and official history evidence', () => {
  const { state, request, proof } = fixture();
  const reserved = reserveContinuity(state, { ...request, mode: 'native' });
  assert.ok(reserved.ok);
  const native = { ...proof, session: { ...proof.session, providerSessionId: 'session-a' } };
  assert.equal(completeContinuity(reserved.state, native, 1, 100).ok, false);
  assert.equal(completeContinuity(reserved.state, { ...native, officialResume: true, historyVerified: true }, 1, 100).ok, true);
});
// #773/AC-10 #773/AC-11
test('control workstream remains unchanged and original requires origin account', () => {
  const { state, request } = fixture();
  const control = structuredClone(state);
  assert.equal(reserveContinuity(state, { ...request, mode: 'original' }).ok, false);
  reserveContinuity(state, request);
  assert.deepEqual(state, control);
});

// #773/AC-4
test('concurrent claims grant one launch only through the atomic storage seam', async () => {
  const { state, request } = fixture();
  let persisted = structuredClone(state);
  const store = { async compareAndSwap(workstream: string, revision: number, next: ContinuityState): Promise<boolean> {
    if (workstream !== persisted.binding.workstream || revision !== persisted.revision) return false;
    persisted = structuredClone(next);
    return true;
  } };
  const results = await Promise.all([claimContinuity(store, state, request), claimContinuity(store, state, request)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(persisted.revision, 1);
});

test('rejects unknown login scope, request ID substitution and stale revision', () => {
  const { state, request, proof } = fixture();
  assert.equal(reserveContinuity(state, { ...request, revision: 9 }).ok, false);
  for (const key of ['profileId', 'machineId', 'environmentId'] as const) {
    assert.equal(reserveContinuity(state, { ...request, destination: { ...request.destination, [key]: null } }).ok, false);
  }
  for (const source of [{ ...request.source, checkpoint: 'other' }, { ...request.source, account: { ...account, organizationId: 'foreign' } }]) {
    assert.equal(reserveContinuity(state, { ...request, source }).ok, false);
  }
  const reserved = reserveContinuity(state, request);
  assert.ok(reserved.ok);
  assert.deepEqual(reserveContinuity(reserved.state, { ...request, mode: 'native' }), { ok: false, reason: 'idempotency_conflict' });
  for (const verifiedAt of [NaN, Infinity, -30_000]) assert.equal(completeContinuity(reserved.state, { ...proof, verifiedAt }, 1, 100).ok, false);
});

// #773/AC-7: a different string is not sufficient evidence of an observed session.
test('rejects an invalid native identity before completing fresh continuity', () => {
  const { state, request, proof } = fixture();
  const reserved = reserveContinuity(state, request);
  assert.ok(reserved.ok);
  for (const providerSessionId of ['', 'invalid\nidentity', 'x'.repeat(4097)]) {
    assert.deepEqual(completeContinuity(reserved.state, { ...proof, session: { ...proof.session, providerSessionId } }, 1, 100), { ok: false, reason: 'session_unproven' });
  }
});
