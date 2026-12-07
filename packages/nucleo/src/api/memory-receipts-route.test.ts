import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Session } from '../model.ts';
import { fakeReads } from '../memory/mocks/fake-reads.ts';
import { FAKE_SESSION_ID } from '../memory/mocks/fixtures.ts';
import { createMemoryRoute } from './memory-route.ts';
import { assertAnswersTheSpec } from '../../test/api/openapi-spec.ts';

const nativeId = 'codex-native-id-123';
const receipt = { receipt_id: '1', handoff_id: 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111', from_session_id: null,
  accepted_by_session: '0d688f77-341c-5585-ac4b-0d620688cb9b', accepted_by: 'codex', accepted_at: '2026-12-06T12:00:00Z', state: 'accepted' as const };
function session(): Session {
  return { id: FAKE_SESSION_ID, name: null, status: 'running', cwd: '/synthetic/ignored', model: null, source: null, startedAt: '2026-12-06T12:00:00Z', endedAt: null,
    awaitingInputSince: null, awaitingReason: null, updatedAt: '2026-12-06T12:00:00Z', accountId: null, accountSource: null, metadata: {},
    identity: { provider: 'codex', providerSessionId: nativeId, machineId: null, profileId: null, environmentId: null } };
}
async function request(registered: Session | null, fake = fakeReads(), query = '') {
  const route = createMemoryRoute({ memory: fake.memory, storage: { getSession: async () => registered } });
  const server = createServer((req, res) => { void route(req, res, new URL(req.url!, 'http://127.0.0.1')).catch(() => { res.writeHead(500); res.end(); }); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/memory/sessions/${FAKE_SESSION_ID}/receipts${query}`);
    const body = await response.json();
    assertAnswersTheSpec('GET', '/api/memory/sessions/{sessionId}/receipts', response.status, body);
    return { status: response.status, body, calls: fake.calls };
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}
test('#737/AC-2 Given a registered native session, When receipts are read, Then metadata is exposed without the handoff body', async () => {
  const calls: string[] = [];
  const fake = fakeReads({ sessionAcceptanceReceipts: async (id) => { calls.push(id); return { status: 'available', complete: true, receipts: [{ ...receipt, summary: 'SYNTHETIC-BODY' }] }; } });
  const result = await request(session(), fake);
  assert.deepEqual(calls, [nativeId]);
  assert.deepEqual(result.body, { status: 'available', complete: true, receipts: [{ ...receipt, evidence: 'ai-memory' }] });
  assert.equal(JSON.stringify(result.body).includes('SYNTHETIC-BODY'), false);
});
test('#737/AC-3 Given missing or remote sessions, Then no memory process is queried', async () => {
  const remote = session(); remote.identity!.machineId = 'remote-host';
  for (const registered of [null, remote]) {
    const result = await request(registered);
    assert.deepEqual(result.body, { status: 'failed' });
    assert.deepEqual(result.calls, []);
  }
});
test('#737/AC-3 Given a caller-supplied scope or machine, Then it is rejected before memory lookup', async () => {
  for (const query of ['?project=other', '?workspace=other', '?machine=remote']) {
    const result = await request(session(), fakeReads(), query);
    assert.equal(result.status, 400);
    assert.deepEqual(result.calls, []);
  }
});
test('#737/AC-2 unsupported, failed, empty and partial are separate contract states', async () => {
  for (const state of [{ status: 'unsupported' as const }, { status: 'failed' as const }, { status: 'available' as const, complete: true, receipts: [] }, { status: 'available' as const, complete: false, receipts: [receipt] }]) {
    const result = await request(session(), fakeReads({ sessionAcceptanceReceipts: async () => state }));
    assert.equal(result.body.status, state.status);
    assert.equal(result.body.complete, 'complete' in state ? state.complete : undefined);
  }
});
