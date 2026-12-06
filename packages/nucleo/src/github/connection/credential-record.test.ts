import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeCredentialRecord, encodeCredentialRecord, type CredentialIdentity, type CredentialRecord } from './credential-record.ts';

export const identity: CredentialIdentity = { apiBase: 'https://api.github.com', oauthBase: 'https://github.com', clientId: 'synthetic-client', account: 'synthetic-user' };
export const record: CredentialRecord = { version: 1, identity, revision: 1, updatedAt: '2026-12-05T12:00:00.000Z', origin: 'device-flow', accessToken: 'gho_synthetic_780', scopes: ['repo'], refresh: { token: 'ghr_synthetic_780', accessExpiresAt: '2026-12-05T20:00:00.000Z', expiresAt: '2027-06-05T12:00:00.000Z' } };

test('#780/AC-2 codec round trips bound allowlisted fields with a safe command alphabet', () => {
  const encoded = encodeCredentialRecord(identity, record);
  assert.equal(encoded.ok, true);
  if (!encoded.ok) return;
  assert.match(encoded.value, /^v1\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeCredentialRecord(identity, encoded.value), { ok: true, record });
  assert.deepEqual(decodeCredentialRecord({ ...identity, clientId: 'other' }, encoded.value), { ok: false, reason: 'identity_mismatch' });
  assert.deepEqual(decodeCredentialRecord({ ...identity, apiBase: 'https://enterprise.example' }, encoded.value), { ok: false, reason: 'identity_mismatch' });
  assert.deepEqual(decodeCredentialRecord({ ...identity, account: 'other' }, encoded.value), { ok: false, reason: 'identity_mismatch' });
});

test('#780/AC-2 malformed, unsafe, oversized and partial records fail closed', () => {
  for (const value of ['', 'v2.e30', 'v1.???', 'v1.' + 'a'.repeat(17000), 'v1.e30\n']) assert.equal(decodeCredentialRecord(identity, value).ok, false);
  for (const value of [
    { ...record, accessToken: 'secret\nunsafe' }, { ...record, accessToken: 'a'.repeat(256) },
    { ...record, revision: -1 }, { ...record, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...record, updatedAt: 'yesterday' }, { ...record, unexpected: 'secret' },
    { ...record, scopes: ['x'.repeat(200)] }, { ...record, refresh: { token: 'synthetic' } },
    { ...record, refresh: { ...record.refresh, expiresAt: '2020-01-01T00:00:00.000Z' } },
    { ...record, identity: { ...identity, apiBase: 'http://github.com' } },
    { ...record, identity: { ...identity, oauthBase: 'https://user:pass@github.com' } },
    { ...record, identity: { ...identity, oauthBase: 'https://github.com/?secret=x' } },
  ]) assert.equal(encodeCredentialRecord(identity, value).ok, false);
});

test('#781/AC-4 lifecycle intent is bounded and its source revision must precede the record', () => {
  const identity = { apiBase: 'https://api.github.com', oauthBase: 'https://github.com', clientId: 'fixture', account: 'fixture-user' };
  const record = { version: 1, identity, revision: 2, updatedAt: '2026-12-05T12:00:00.000Z', origin: 'device-flow', accessToken: 'fixture_access', scopes: [], lifecycle: { kind: 'rotation-pending', operationId: 'fixture-operation', sourceRevision: 1 } };
  const encoded = encodeCredentialRecord(identity, record); assert.ok(encoded.ok);
  assert.deepEqual(decodeCredentialRecord(identity, encoded.value), { ok: true, record });
  for (const lifecycle of [{ ...record.lifecycle, sourceRevision: 2 }, { kind: 'ready', secret: 'no' }, { ...record.lifecycle, operationId: '\nunsafe' }]) {
    assert.equal(encodeCredentialRecord(identity, { ...record, lifecycle }).ok, false);
  }
});

test('#781/AC-7 cleanup token is bounded and exists only in the private envelope', () => {
  const value = { ...record, legacyCleanup: { token: 'gho_cleanup_sentinel' } };
  const encoded = encodeCredentialRecord(identity, value); assert.ok(encoded.ok);
  assert.deepEqual(decodeCredentialRecord(identity, encoded.value), { ok: true, record: value });
  for (const legacyCleanup of [{ token: '\nunsafe' }, { token: 'x'.repeat(256) }, { token: 'safe', other: true }]) assert.equal(encodeCredentialRecord(identity, { ...record, legacyCleanup }).ok, false);
});
