import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryCredentialRecordStore, OsCredentialRecordStore, CREDENTIAL_RECORD_SERVICE } from './credential-record-store.ts';
import { encodeCredentialRecord, type CredentialIdentity, type CredentialRecord } from './credential-record.ts';
import { MemoryVault, assertSecret, GITHUB_VAULT_SERVICE } from './vault.ts';
import type { RunCommand } from './run-command.ts';

const identity: CredentialIdentity = { apiBase: 'https://api.github.com', oauthBase: 'https://github.com', clientId: 'synthetic-client', account: 'synthetic-user' };
const record: CredentialRecord = { version: 1, identity, revision: 1, updatedAt: '2026-12-05T12:00:00.000Z', origin: 'device-flow', accessToken: 'gho_synthetic_780', scopes: ['repo'], refresh: { token: 'ghr_synthetic_780', accessExpiresAt: '2026-12-05T20:00:00.000Z', expiresAt: '2027-06-05T12:00:00.000Z' } };

test('#780/AC-1 legacy stays readable and discovery does not migrate or bind it', async () => {
  const old = new MemoryVault({ [identity.account]: record.accessToken });
  const store = new MemoryCredentialRecordStore();
  assert.equal(await old.get(identity.account), record.accessToken);
  assert.deepEqual(await store.read(identity), { ok: true, record: null });
  assert.equal(await old.get(identity.account), record.accessToken);
  assert.throws(() => assertSecret('v1.' + 'a'.repeat(300)));
});

test('#780/AC-2 memory store isolates identity and does not share caller-owned mutable records', async () => {
  const store = new MemoryCredentialRecordStore();
  assert.deepEqual(await store.replace(identity, record), { ok: true });
  const got = await store.read(identity);
  assert.deepEqual(got, { ok: true, record });
  if (got.ok && got.record) got.record.scopes.push('untrusted');
  assert.deepEqual(await store.read(identity), { ok: true, record });
  assert.deepEqual(await store.read({ ...identity, clientId: 'other' }), { ok: true, record: null });
  assert.deepEqual(await store.remove(identity), { ok: true });
  assert.deepEqual(await store.read(identity), { ok: true, record: null });
});

for (const kind of ['keychain', 'secret-service'] as const) {
  test(`#780/AC-3 #780/AC-4 ${kind} replaces pair once through stdin and verifies exact readback`, async () => {
    let stored = '';
    let writes = 0;
    const run: RunCommand = async (_bin, args, options) => {
      assert.ok(args.includes(CREDENTIAL_RECORD_SERVICE) || args[0] === '-i');
      assert.ok(!args.includes(GITHUB_VAULT_SERVICE));
      assert.ok(!JSON.stringify(args).includes(record.accessToken));
      assert.ok(!JSON.stringify(args).includes(record.refresh!.token));
      if (stored) assert.ok(!JSON.stringify(args).includes(stored));
      if (args[0] === '-i' || args[0] === 'store') {
        writes++;
        stored = kind === 'keychain' ? /-w "([A-Za-z0-9_.-]+)"\n$/.exec(options?.input ?? '')![1] : options!.input!;
      }
      if (args[0] === 'clear' || args[0] === 'delete-generic-password') stored = '';
      return { code: 0, stdout: args[0] === 'lookup' || args[0] === 'find-generic-password' ? stored + '\n' : '', stderr: '' };
    };
    const store = new OsCredentialRecordStore({ kind, run });
    assert.deepEqual(await store.replace(identity, record), { ok: true });
    assert.equal(writes, 1);
    assert.deepEqual(await store.read(identity), { ok: true, record });
    assert.deepEqual(await store.remove(identity), { ok: true });
  });
  test(`#780/AC-2 #780/AC-3 ${kind} fails closed on command, readback, and foreign record`, async () => {
    const encoded = encodeCredentialRecord({ ...identity, clientId: 'other' }, { ...record, identity: { ...identity, clientId: 'other' } });
    assert.ok(encoded.ok);
    const foreign = new OsCredentialRecordStore({ kind, run: async () => ({ code: 0, stdout: encoded.value, stderr: '' }) });
    assert.deepEqual(await foreign.read(identity), { ok: false, reason: 'identity_mismatch' });
    const mismatch = new OsCredentialRecordStore({ kind, run: async () => ({ code: 0, stdout: 'v1.e30', stderr: '' }) });
    assert.deepEqual(await mismatch.replace(identity, record), { ok: false, reason: 'verification_failed' });
    for (const run of [async () => ({ code: 1, stdout: record.accessToken, stderr: record.refresh!.token }), async () => { throw new Error(record.accessToken); }] satisfies RunCommand[]) {
      const store = new OsCredentialRecordStore({ kind, run });
      assert.deepEqual(await store.replace(identity, record), { ok: false, reason: 'write_failed' });
      assert.deepEqual(await store.read(identity), { ok: false, reason: 'read_failed' });
      assert.deepEqual(await store.remove(identity), { ok: false, reason: 'remove_failed' });
    }
    const never = new OsCredentialRecordStore({ kind, run: async () => assert.fail('invalid record must never run a command') });
    assert.deepEqual(await never.replace(identity, { ...record, accessToken: 'unsafe\n' }), { ok: false, reason: 'invalid_record' });
  });
}

for (const kind of ['keychain', 'secret-service'] as const) {
  test(`#780/AC-2 ${kind} distinguishes missing, empty, and readback failure`, async () => {
    const missing = new OsCredentialRecordStore({ kind, run: async () => ({ code: kind === 'keychain' ? 44 : 1, stdout: '', stderr: '' }) });
    assert.deepEqual(await missing.read(identity), { ok: true, record: null });
    assert.deepEqual(await missing.remove(identity), { ok: true });
    const empty = new OsCredentialRecordStore({ kind, run: async () => ({ code: 0, stdout: '', stderr: '' }) });
    assert.deepEqual(await empty.read(identity), { ok: false, reason: 'invalid_record' });
    const failedReadback = new OsCredentialRecordStore({ kind, run: async (_bin, args) => ({ code: args[0] === '-i' || args[0] === 'store' ? 0 : 2, stdout: '', stderr: record.accessToken }) });
    assert.deepEqual(await failedReadback.replace(identity, record), { ok: false, reason: 'verification_failed' });
    const invalid = new OsCredentialRecordStore({ kind, run: async () => assert.fail('invalid identity must not execute') });
    const wrong = { ...identity, account: 'bad\naccount' };
    assert.deepEqual(await invalid.read(wrong), { ok: false, reason: 'invalid_identity' });
    assert.deepEqual(await invalid.remove(wrong), { ok: false, reason: 'invalid_identity' });
  });
}
