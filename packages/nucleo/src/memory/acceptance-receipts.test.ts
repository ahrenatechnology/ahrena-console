import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalMemorySessionId, readAcceptanceReceipts } from './acceptance-receipts.ts';

const SESSION = '11111111-2222-3333-4444-555555555555';
const SOURCE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const scope = { workspace: 'default', project: 'app', sessionId: SESSION };
function fixture() {
  return { schema_version: 1, source: 'ai-memory/handoff-acceptance-receipts/v1', workspace: 'default', project: 'app', session_id: SESSION,
    receipts: [{ receipt_id: '1', handoff_id: 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111', from_session_id: SOURCE, accepted_by_session: SESSION,
      accepted_by: 'codex', accepted_at: '2026-12-06T12:00:00Z', state: 'accepted', summary: 'SYNTHETIC-BODY', token: 'SYNTHETIC-SECRET', cwd: '/synthetic/private' }],
    next_cursor: null, complete: true };
}
test('#737/AC-2 metadata keeps the authoritative session receipt without handoff body or paths', () => {
  const reading = readAcceptanceReceipts(JSON.stringify(fixture()), scope);
  assert.equal(reading.receipts[0]?.accepted_by_session, SESSION);
  assert.equal(reading.receipts[0]?.from_session_id, SOURCE);
  assert.equal(reading.complete, true);
  assert.equal(JSON.stringify(reading).includes('SYNTHETIC'), false);
  assert.equal(JSON.stringify(reading).includes('/synthetic'), false);
});
test('#737/AC-2 session canonicalization follows upstream UUID-v5 OID, not cwd or agent', () => {
  assert.equal(canonicalMemorySessionId('AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'), SOURCE);
  assert.equal(canonicalMemorySessionId('codex-native-id-123'), '0d688f77-341c-5585-ac4b-0d620688cb9b');
});
test('#737/AC-3 wrong source, scope, session or receipt identity is rejected', () => {
  for (const change of [{ workspace: 'other' }, { project: 'other' }, { session_id: SOURCE }, { schema_version: 2 }, { source: 'unverified' }]) {
    assert.throws(() => readAcceptanceReceipts(JSON.stringify({ ...fixture(), ...change }), scope), /malformed-bridge/);
  }
  for (const change of [{ accepted_by_session: SOURCE }, { accepted_by_session: null }, { accepted_at: 'yesterday' }, { state: 'open' }, { receipt_id: '-1' }, { handoff_id: 'not-an-id' }]) {
    const value = fixture();
    assert.throws(() => readAcceptanceReceipts(JSON.stringify({ ...value, receipts: [{ ...value.receipts[0], ...change }] }), scope), /malformed-bridge/);
  }
});
test('#737/AC-2 complete and partial pages are distinct; malformed cursors and duplicates fail closed', () => {
  const value = fixture();
  assert.equal(readAcceptanceReceipts(JSON.stringify({ ...value, next_cursor: '1', complete: false }), scope).complete, false);
  for (const change of [{ next_cursor: '1' }, { complete: false }, { next_cursor: '../secret', complete: false }, { receipts: [value.receipts[0], value.receipts[0]] }]) {
    assert.throws(() => readAcceptanceReceipts(JSON.stringify({ ...value, ...change }), scope), /malformed-bridge/);
  }
});
