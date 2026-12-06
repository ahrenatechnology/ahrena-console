import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GithubDeviceFlowClient } from './device-flow.ts';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const ACCESS = 'gho_synthetic_access_779';
const REFRESH = 'ghr_synthetic_refresh_779';
const bundle = { access_token: ACCESS, scope: 'repo,read:org', expires_in: 28800, refresh_token: REFRESH, refresh_token_expires_in: 15897600 };
function client(body: unknown, status = 200) {
  return new GithubDeviceFlowClient({ clientId: 'synthetic-client', now: () => NOW, fetch: async () => Response.json(body, { status }) });
}

test('#779/AC-1 legacy token responses remain unchanged', async () => {
  assert.deepEqual(await client({ access_token: ACCESS, scope: 'repo,read:org' }).pollToken('synthetic-code'), { kind: 'token', token: ACCESS, scopes: ['repo', 'read:org'] });
});

test('#779/AC-2 preserve complete refresh capability relative to receipt clock', async () => {
  assert.deepEqual(await client(bundle).pollToken('synthetic-code'), { kind: 'token', token: ACCESS, scopes: ['repo', 'read:org'], refresh: { token: REFRESH, accessExpiresAt: NOW + 28800000, expiresAt: NOW + 15897600000 } });
});

test('#779/AC-2 reject partial, malformed and overflowing capability without echoing secrets', async () => {
  const invalid = [
    { access_token: ACCESS, refresh_token: REFRESH },
    { access_token: ACCESS, expires_in: 100 },
    { ...bundle, refresh_token: null },
    { ...bundle, refresh_token: 'secret\nunsafe' },
    { ...bundle, expires_in: -1 }, { ...bundle, expires_in: 0 },
    { ...bundle, expires_in: 1.5 }, { ...bundle, expires_in: '28800' },
    { ...bundle, expires_in: Number.MAX_SAFE_INTEGER },
    { ...bundle, refresh_token_expires_in: 31536001 },
    { ...bundle, refresh_token_expires_in: 1 },
    { ...bundle, access_token: '' },
  ];
  for (const body of invalid) assert.deepEqual(await client(body).pollToken('synthetic-code'), { kind: 'error', code: 'invalid-response' });
  for (const now of [NaN, Infinity, -1, 8640000000000000]) {
    const c = new GithubDeviceFlowClient({ clientId: 'synthetic-client', now: () => now, fetch: async () => Response.json(bundle) });
    assert.deepEqual(await c.pollToken('synthetic-code'), { kind: 'error', code: 'invalid-response' });
  }
});

test('#779/AC-3 refresh uses device grant without client secret or changed scopes', async () => {
  let calls = 0;
  const c = new GithubDeviceFlowClient({ clientId: 'synthetic-client', now: () => NOW, fetch: async (input, init) => {
    calls++;
    assert.equal(String(input), 'https://github.com/login/oauth/access_token');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init?.body))), { client_id: 'synthetic-client', refresh_token: REFRESH, grant_type: 'refresh_token' });
    return Response.json(bundle);
  } });
  assert.deepEqual(await c.refreshToken(REFRESH), { ok: true, token: ACCESS, scopes: ['repo', 'read:org'], refresh: { token: REFRESH, accessExpiresAt: NOW + 28800000, expiresAt: NOW + 15897600000 } });
  assert.equal(calls, 1);
});

test('#779/AC-3 classify terminal, transient and uncertain outcomes without upstream text', async () => {
  for (const error of ['bad_refresh_token', 'invalid_grant', 'expired_token', 'access_denied']) {
    assert.deepEqual(await client({ error, error_description: REFRESH }).refreshToken(REFRESH), { ok: false, reason: 'rejected', code: error, status: 200 });
  }
  for (const status of [429, 500, 503]) {
    assert.deepEqual(await client({ error: REFRESH, message: ACCESS }, status).refreshToken(REFRESH), { ok: false, reason: 'transient', code: `http-${status}`, status });
  }
  assert.deepEqual(await client({}, 401).refreshToken(REFRESH), { ok: false, reason: 'rejected', code: 'http-401', status: 401 });
  assert.deepEqual(await client({}, 400).refreshToken(REFRESH), { ok: false, reason: 'invalid_request', code: 'http-400', status: 400 });
  assert.deepEqual(await client({ error: 'incorrect_client_credentials' }).refreshToken(REFRESH), { ok: false, reason: 'invalid_request', code: 'incorrect_client_credentials', status: 200 });
  assert.deepEqual(await client({ error: 'bad_refresh_token' }, 403).refreshToken(REFRESH), { ok: false, reason: 'uncertain', code: 'http-403', status: 403 });
  assert.deepEqual(await client({ error: REFRESH }).refreshToken(REFRESH), { ok: false, reason: 'invalid_response', code: 'invalid-response', status: 200 });
  assert.deepEqual(await client({ access_token: ACCESS }).refreshToken(REFRESH), { ok: false, reason: 'invalid_response', code: 'invalid-response', status: 200 });
  const c = new GithubDeviceFlowClient({ clientId: 'synthetic-client', fetch: async () => { throw new Error(REFRESH); } });
  assert.deepEqual(await c.refreshToken(REFRESH), { ok: false, reason: 'transient', code: 'network', status: null });
});

test('#779/AC-3 invalid refresh input never leaves the process', async () => {
  const c = new GithubDeviceFlowClient({ clientId: 'synthetic-client', fetch: async () => assert.fail('no HTTP call') });
  assert.deepEqual(await c.refreshToken(''), { ok: false, reason: 'invalid_request', code: 'invalid-refresh-token', status: null });
});

test('#781/AC-6 device authorization requests offline_access without making it a resource scope', async () => {
  let body = '';
  const c = new GithubDeviceFlowClient({ clientId: 'synthetic', fetch: async (_url, init) => {
    body = String(init?.body);
    return Response.json({ device_code: 'synthetic-device', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
  } });
  await c.requestCode();
  assert.equal(new URLSearchParams(body).get('scope'), 'repo read:org project offline_access');
});

test('#781/AC-3 plain OAuth 403 is uncertain, independently of REST rate-limit or SSO headers', async () => {
  const variants: Record<string, string>[] = [{}, { 'x-ratelimit-remaining': '0' }, { 'retry-after': '60' }, { 'x-github-sso': 'required; url=https://private.invalid' }];
  for (const headers of variants) {
    const c = new GithubDeviceFlowClient({ clientId: 'synthetic', fetch: async () => Response.json({ message: 'secondary rate limit private-sentinel' }, { status: 403, headers }) });
    assert.deepEqual(await c.refreshToken(REFRESH), { ok: false, reason: 'uncertain', code: 'http-403', status: 403 });
  }
});
