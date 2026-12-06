import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubResponseDiagnostic } from './response-diagnostic.ts';

test('#781/AC-3 REST primary and secondary limits have fixed diagnostics without consuming the response', async () => {
  const cases: [number, Record<string, string>, unknown, string][] = [
    [403, { 'x-ratelimit-remaining': '0' }, {}, 'rate-limit-primary'],
    [429, { 'x-ratelimit-remaining': '0' }, {}, 'rate-limit-primary'],
    [403, {}, { message: 'You have exceeded a secondary rate limit. synthetic-private' }, 'rate-limit-secondary'],
    [429, {}, { message: 'You have exceeded a secondary rate limit.' }, 'rate-limit-secondary'],
    [403, { 'retry-after': '60' }, {}, 'rate-limit'],
    [429, {}, {}, 'rate-limit'],
    [403, {}, { message: 'synthetic-private permission text' }, 'forbidden'],
  ];
  for (const [status, headers, body, expected] of cases) {
    const response = Response.json(body, { status, headers });
    assert.equal(await githubResponseDiagnostic(response), expected);
    assert.equal(response.bodyUsed, false);
    assert.deepEqual(await response.json(), body);
  }
});

test('#781/AC-3 SSO required and partial results are distinct, with no raw URL or organization output', async () => {
  for (const [status, value, expected] of [
    [403, 'required; url=https://synthetic-private.invalid', 'sso-required'],
    [403, 'partial-results; organizations=123456', 'sso-partial-results'],
    [200, 'partial-results; organizations=123456', 'sso-partial-results'],
    [403, 'unexpected; url=https://synthetic-private.invalid', 'forbidden'],
  ] as const) {
    assert.equal(await githubResponseDiagnostic(new Response('', { status, headers: { 'x-github-sso': value } })), expected);
  }
});

test('#781/AC-3 diagnostic body inspection is byte and time bounded', async () => {
  const huge = Response.json({ message: 'x'.repeat(9000) + 'secondary rate limit' }, { status: 403 });
  assert.equal(await githubResponseDiagnostic(huge), 'forbidden');
  assert.equal(huge.bodyUsed, false);
  const stalled = new Response(new ReadableStream({ start() {} }), { status: 403, headers: { 'content-type': 'application/json' } });
  const started = performance.now();
  assert.equal(await githubResponseDiagnostic(stalled), 'forbidden');
  assert.ok(performance.now() - started < 1000);
  void stalled.body?.cancel();
});

test('#781/AC-3 malformed JSON and malformed SSO directives stay nonspecific', async () => {
  const response = new Response('{synthetic-private-invalid', { status: 403, headers: { 'content-type': 'application/json', 'x-github-sso': 'not-required; organizations=12345' } });
  assert.equal(await githubResponseDiagnostic(response), 'forbidden');
  assert.equal(await response.text(), '{synthetic-private-invalid');
  const limited = Response.json({ message: 'secondary rate limit' }, { status: 403, headers: { 'content-length': '9000' } });
  assert.equal(await githubResponseDiagnostic(limited), 'forbidden');
});

for (const directive of ['required' + ' '.repeat(24) + 'not-required', 'partial-results' + ' '.repeat(17) + 'invalid']) {
  test(`#781/AC-3 malformed SSO directive ${directive.trim().split(' ')[0]} is never truncated into validity`, async () => {
    const response = new Response('', { status: 403, headers: { 'x-github-sso': directive } });
    assert.equal(await githubResponseDiagnostic(response), 'forbidden');
  });
}
