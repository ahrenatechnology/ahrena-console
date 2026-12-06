import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialManager } from './credential-manager.ts';
import { MemoryCredentialRecordStore } from './credential-record-store.ts';
import { MemoryVault } from './vault.ts';
import type { CredentialIdentity, CredentialRecord } from './credential-record.ts';
import type { RefreshTokenResult } from './device-flow.ts';

const identity: CredentialIdentity = { apiBase: 'https://api.github.com', oauthBase: 'https://github.com', clientId: 'synthetic', account: 'fixture-user' };
const now = Date.parse('2026-12-06T12:00:00.000Z');
const record: CredentialRecord = { version: 1, identity, revision: 1, updatedAt: '2026-12-05T12:00:00.000Z', origin: 'device-flow', accessToken: 'gho_old_fixture', scopes: ['repo'], refresh: { token: 'ghr_old_fixture', accessExpiresAt: '2026-12-06T12:00:20.000Z', expiresAt: '2027-01-01T00:00:00.000Z' } };
const successor: RefreshTokenResult = { ok: true, token: 'gho_new_fixture', scopes: ['repo'], refresh: { token: 'ghr_new_fixture', accessExpiresAt: now + 28_800_000, expiresAt: now + 15_897_600_000 } };
function setup(refresh = async (): Promise<RefreshTokenResult> => successor) {
  const store = new MemoryCredentialRecordStore();
  let queue: Promise<unknown> = Promise.resolve();
  const coordinator = { async withExclusive<T>(_id: CredentialIdentity, fn: () => Promise<T>): Promise<{ ok: true; value: T }> { const next = queue.then(fn); queue = next.catch(() => undefined); return { ok: true, value: await next }; } };
  const legacy = new MemoryVault();
  const client = { refreshToken: refresh, user: async () => ({ login: identity.account, scopes: ['repo'] }) };
  const manager = new CredentialManager({ store, coordinator, legacy, client, now: () => now, allowLegacyMigration: true });
  return { manager, store, legacy, coordinator, client };
}

test('#781/AC-1 concurrent readers join one refresh with intent before POST', async () => {
  let calls = 0;
  const s = setup(async () => { calls++; const pending = await s.store.read(identity); assert.ok(pending.ok && pending.record?.lifecycle?.kind === 'rotation-pending'); return successor; });
  await s.store.replace(identity, record);
  const values = await Promise.all(Array.from({ length: 20 }, () => s.manager.token(identity)));
  assert.equal(calls, 1);
  assert.ok(values.every((v) => v.ok && v.record.accessToken === 'gho_new_fixture'));
  const saved = await s.store.read(identity); assert.ok(saved.ok && saved.record?.refresh?.token === 'ghr_new_fixture');
});

test('#781/AC-4 unresolved durable intent never replays after restart', async () => {
  const s = setup(async () => ({ ok: false, reason: 'transient', code: 'network', status: null }));
  await s.store.replace(identity, record);
  assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'reauthorization_required' });
  const second = new CredentialManager({ ...s, client: { ...s.client, refreshToken: async () => assert.fail('uncertain token replay') }, now: () => now });
  assert.deepEqual(await second.token(identity), { ok: false, reason: 'reauthorization_required' });
});

test('#781/AC-2 disconnect invalidates in-flight rotation and removes the shared entry', async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((r) => { release = r; }); const started = new Promise<void>((r) => { entered = r; });
  const s = setup(async () => { entered(); await gate; return successor; });
  await s.store.replace(identity, record);
  let current = true;
  const pending = s.manager.token(identity, () => current);
  await started; current = false;
  const disconnected = s.manager.disconnect(identity);
  release(); await pending; assert.deepEqual(await disconnected, { ok: true });
  assert.deepEqual(await s.store.read(identity), { ok: true, record: null });
});

test('#781/AC-4 a successor write failure never returns an old or unpersisted credential', async () => {
  const s = setup(); await s.store.replace(identity, record);
  const replace = s.store.replace.bind(s.store);
  s.store.replace = async (id, value) => value.accessToken === 'gho_new_fixture' ? { ok: false, reason: 'write_failed' } : replace(id, value);
  assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'vault_error' });
  const got = await s.store.read(identity); assert.ok(got.ok && got.record?.lifecycle?.kind === 'rotation-pending');
});

test('#781/AC-3 forbidden renewal is distinct and never loops', async () => {
  let calls = 0; const s = setup(async () => { calls++; return { ok: false, reason: 'forbidden', code: 'http-403', status: 403 }; });
  await s.store.replace(identity, record);
  assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'forbidden' });
  assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'forbidden' }); assert.equal(calls, 1);
});

test('#781/AC-2 a delayed 401 adopts a peer successor without invalidating it', async () => {
  const s = setup(); await s.store.replace(identity, record);
  await s.manager.token(identity);
  const result = await s.manager.reconcileRejection(identity, record.accessToken);
  assert.ok(result.ok && result.record.accessToken === 'gho_new_fixture');
  assert.ok((await s.store.read(identity)).ok);
});

test('#781/AC-7 legacy migration verifies account, retires only after successor and never migrates foreign context', async () => {
  const s = setup(); await s.legacy.set(identity.account, 'gho_legacy_fixture');
  const got = await s.manager.token(identity); assert.ok(got.ok && got.record.origin === 'legacy');
  assert.equal(await s.legacy.get(identity.account), null);
  assert.ok((await s.store.read(identity)).ok);
  const other = setup(); await other.legacy.set(identity.account, 'gho_legacy_fixture');
  const manager = new CredentialManager({ ...other, now: () => now, allowLegacyMigration: false });
  assert.ok((await manager.token(identity)).ok);
  assert.equal(await other.legacy.get(identity.account), 'gho_legacy_fixture');
  assert.deepEqual(await other.store.read(identity), { ok: true, record: null });
});

test('#781/AC-4 failed intent readback makes zero refresh calls', async () => {
  let calls = 0; const s = setup(async () => { calls++; return successor; });
  await s.store.replace(identity, record);
  const read = s.store.read.bind(s.store);
  s.store.read = async (id) => { const r = await read(id); return r.ok && r.record?.lifecycle ? { ok: false, reason: 'read_failed' } : r; };
  assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'vault_error' });
  assert.equal(calls, 0);
});

test('#781/AC-4 uncertain successor write succeeds only with exact readback', async () => {
  const s = setup(); await s.store.replace(identity, record);
  const replace = s.store.replace.bind(s.store);
  s.store.replace = async (id, value) => { await replace(id, value); return { ok: false, reason: 'write_failed' }; };
  const result = await s.manager.token(identity);
  assert.ok(result.ok && result.record.accessToken === 'gho_new_fixture');
});

test('#781/AC-1 expired access with usable refresh rotates once', async () => {
  let calls = 0; const s = setup(async () => { calls++; return successor; });
  await s.store.replace(identity, { ...record, refresh: { ...record.refresh!, accessExpiresAt: '2026-12-06T11:00:00.000Z' } });
  assert.ok((await s.manager.token(identity)).ok); assert.equal(calls, 1);
});

test('#781/AC-7 wrong account and malformed versioned reads never fall back or refresh', async () => {
  const s = setup(async () => assert.fail('must not refresh'));
  await s.legacy.set(identity.account, 'gho_legacy_fixture');
  s.client.user = async () => ({ login: 'wrong-account', scopes: [] });
  assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'reauthorization_required' });
  assert.equal(await s.legacy.get(identity.account), 'gho_legacy_fixture');
  s.store.read = async () => ({ ok: false, reason: 'invalid_record' });
  assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'vault_error' });
});

test('#781/AC-7 migration cleanup resumes after restart without refreshing', async () => {
  const s = setup(async () => assert.fail('legacy must not refresh'));
  await s.legacy.set(identity.account, 'gho_legacy_fixture');
  const remove = s.legacy.delete.bind(s.legacy);
  s.legacy.delete = async () => { throw new Error('synthetic private failure'); };
  assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'vault_error' });
  const written = await s.store.read(identity); assert.ok(written.ok && written.record?.legacyCleanup);
  s.legacy.delete = remove;
  const restarted = new CredentialManager({ ...s, legacy: s.legacy, now: () => now, allowLegacyMigration: true });
  assert.ok((await restarted.token(identity)).ok);
  assert.equal(await s.legacy.get(identity.account), null);
});

test('#781/AC-2 account replacement cleanup cannot delete a peer successor', async () => {
  const s = setup(); await s.store.replace(identity, record);
  await s.manager.token(identity);
  await s.manager.retire(identity, record.accessToken);
  const current = await s.store.read(identity); assert.ok(current.ok && current.record?.accessToken === 'gho_new_fixture');
});

test('#781/AC-7 foreign authorization, disconnect and retirement preserve unbound legacy', async () => {
  const s = setup(); await s.legacy.set(identity.account, 'gho_legacy_fixture');
  const manager = new CredentialManager({ ...s, allowLegacyMigration: false, now: () => now });
  assert.ok((await manager.authorize(identity, 'gho_new_fixture', [], undefined, () => true)).ok);
  assert.equal(await s.legacy.get(identity.account), 'gho_legacy_fixture');
  await manager.retire(identity, 'gho_new_fixture');
  assert.equal(await s.legacy.get(identity.account), 'gho_legacy_fixture');
  assert.deepEqual(await manager.disconnect(identity), { ok: true });
  assert.equal(await s.legacy.get(identity.account), 'gho_legacy_fixture');
});

test('#781/AC-7 authorization cleanup resumes after delete failure and restart', async () => {
  const s = setup(); await s.legacy.set(identity.account, 'gho_legacy_fixture');
  const remove = s.legacy.delete.bind(s.legacy);
  s.legacy.delete = async () => { throw new Error('synthetic deletion failure'); };
  assert.equal((await s.manager.authorize(identity, 'gho_new_fixture', [], undefined, () => true)).ok, false);
  s.legacy.delete = remove;
  const restarted = new CredentialManager({ ...s, now: () => now, allowLegacyMigration: true });
  const result = await restarted.token(identity);
  assert.ok(result.ok && result.record.accessToken === 'gho_new_fixture');
  assert.equal(await s.legacy.get(identity.account), null);
  assert.ok(result.ok && !result.record.legacyCleanup);
});

test('#781/AC-7 restart cleanup refuses a changed legacy item', async () => {
  const s = setup(); await s.legacy.set(identity.account, 'gho_legacy_fixture');
  const remove = s.legacy.delete.bind(s.legacy);
  s.legacy.delete = async () => { throw new Error('synthetic deletion failure'); };
  await s.manager.authorize(identity, 'gho_new_fixture', [], undefined, () => true);
  s.legacy.delete = remove; await s.legacy.set(identity.account, 'gho_peer_fixture');
  const restarted = new CredentialManager({ ...s, now: () => now, allowLegacyMigration: true });
  assert.deepEqual(await restarted.token(identity), { ok: false, reason: 'vault_error' });
  assert.equal(await s.legacy.get(identity.account), 'gho_peer_fixture');
});

test('#781/AC-2 retirement reports store and coordination failures', async () => {
  const s = setup(); await s.store.replace(identity, record);
  s.store.remove = async () => ({ ok: false, reason: 'remove_failed' });
  assert.deepEqual(await s.manager.retire(identity, record.accessToken), { ok: false, reason: 'vault_error' });
  const manager = new CredentialManager({ ...s, coordinator: { withExclusive: async () => ({ ok: false, reason: 'credential_busy' }) } });
  assert.deepEqual(await manager.retire(identity, record.accessToken), { ok: false, reason: 'credential_busy' });
});

for (const status of [403, 429, 503, null]) {
  test(`#781/AC-3 #781/AC-4 OAuth ${status ?? 'transport loss'} retains pending intent and never replays after restart`, async () => {
    const { GithubDeviceFlowClient } = await import('./device-flow.ts');
    let calls = 0;
    const oauth = new GithubDeviceFlowClient({ clientId: identity.clientId, fetch: async () => {
      calls++;
      if (status === null) throw new Error('synthetic-private-transport');
      return Response.json({ message: 'secondary rate limit synthetic-private' }, { status, headers: { 'retry-after': '60', 'x-github-sso': 'required; url=https://private.invalid' } });
    } });
    const s = setup(() => oauth.refreshToken(record.refresh!.token)); await s.store.replace(identity, record);
    assert.deepEqual(await s.manager.token(identity), { ok: false, reason: 'reauthorization_required' });
    const saved = await s.store.read(identity); assert.ok(saved.ok && saved.record?.lifecycle?.kind === 'rotation-pending');
    const restarted = new CredentialManager({ ...s, now: () => now });
    assert.deepEqual(await restarted.token(identity), { ok: false, reason: 'reauthorization_required' });
    assert.equal(calls, 1);
  });
}
