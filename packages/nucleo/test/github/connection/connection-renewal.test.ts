import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { FIXTURE_IDENTITY as identity, FIXTURE_NOW as now, OLD_ACCESS, NEW_ACCESS, OLD_REFRESH, NEW_REFRESH, fixtureStore, fixtureConnection } from './connection-renewal.fixture.ts';
import { MemoryInstallationSettings } from '../../../src/settings/installation-settings.ts';
import { MemoryVault } from '../../../src/github/connection/vault.ts';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'github-runtime-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = fixtureStore(root);
  await store.replace(identity, { version: 1, identity, revision: 1, updatedAt: '2026-12-05T12:00:00.000Z', origin: 'device-flow', accessToken: OLD_ACCESS, scopes: ['repo'], refresh: { token: OLD_REFRESH, accessExpiresAt: new Date(now + 20_000).toISOString(), expiresAt: '2027-01-01T00:00:00.000Z' } });
  return { root, store };
}

function child(root: string, checkpoint = '') {
  const proc = fork(new URL('./connection-renewal.fixture.ts', import.meta.url), ['child', root, checkpoint], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages: Record<string, unknown>[] = []; let output = '';
  proc.on('message', (m) => { if (m && typeof m === 'object') messages.push(m as Record<string, unknown>); });
  proc.stdout?.on('data', (d) => { output += String(d); }); proc.stderr?.on('data', (d) => { output += String(d); });
  return { proc, messages, output: () => output };
}
async function waitCheckpoint(proc: ChildProcess) {
  return new Promise<void>((resolve, reject) => {
    const onMessage = (message: unknown) => {
      if (message && typeof message === 'object' && 'checkpoint' in message) { proc.off('message', onMessage); proc.off('exit', onExit); resolve(); }
    };
    const onExit = () => { proc.off('message', onMessage); reject(new Error('fixture exited before checkpoint')); };
    proc.on('message', onMessage); proc.once('exit', onExit);
  });
}

test('#781/AC-1 #781/AC-5 real connection, OS-vault adapter and coordinator rotate for 20 readers without public secret leakage', async (t) => {
  const { root, store } = await fixture(t); let refreshes = 0; const logs: string[] = [];
  const { connection } = fixtureConnection(root, { store, logs, onRefresh: async () => { refreshes++; } });
  t.after(() => connection.close());
  const values = await Promise.all(Array.from({ length: 20 }, () => connection.token()));
  assert.ok(values.every((v) => v === NEW_ACCESS)); assert.equal(refreshes, 1);
  const status = await connection.status();
  assert.equal(status.state, 'connected');
  const publicBytes = JSON.stringify({ status, logs });
  for (const secret of [OLD_ACCESS, NEW_ACCESS, OLD_REFRESH, NEW_REFRESH]) assert.ok(!publicBytes.includes(secret));
  for (const file of await readdir(join(root, 'locks'))) {
    const bytes = await readFile(join(root, 'locks', file));
    for (const secret of [OLD_ACCESS, NEW_ACCESS, OLD_REFRESH, NEW_REFRESH]) assert.ok(!bytes.includes(Buffer.from(secret)));
  }
  await connection.idle();
});

test('#781/AC-1 two real processes reread the vault after locking and share one renewal', async (t) => {
  const { root } = await fixture(t);
  const a = child(root); const b = child(root);
  t.after(async () => { a.proc.kill(); b.proc.kill(); });
  const exits = await Promise.all([once(a.proc, 'exit'), once(b.proc, 'exit')]);
  assert.ok(exits.every(([code]) => code === 0), a.output() + b.output());
  assert.equal([...a.messages, ...b.messages].filter((m) => m.refresh).length, 1);
  assert.equal([...a.messages, ...b.messages].filter((m) => m.ready).length, 2);
  for (const secret of [OLD_ACCESS, NEW_ACCESS, OLD_REFRESH, NEW_REFRESH]) assert.ok(!(a.output() + b.output() + JSON.stringify([...a.messages, ...b.messages])).includes(secret));
});

for (const checkpoint of ['after-intent', 'during-post', 'before-ready', 'after-ready']) {
  test(`#781/AC-2 #781/AC-4 restart after process death at ${checkpoint} never replays uncertain rotation`, async (t) => {
    const { root } = await fixture(t); const first = child(root, checkpoint);
    t.after(async () => { first.proc.kill(); });
    await waitCheckpoint(first.proc);
    const exited = once(first.proc, 'exit'); first.proc.kill('SIGKILL'); await exited;
    const second = child(root); t.after(async () => { second.proc.kill(); });
    const [code] = await once(second.proc, 'exit'); assert.equal(code, 0, second.output());
    assert.equal(second.messages.filter((m) => m.refresh).length, 0);
    assert.ok(second.messages.some((m) => checkpoint === 'after-ready' ? m.ready : m.unavailable));
  });
}

test('#781/AC-7 a new installation discovers exactly one eligible versioned identity', async (t) => {
  const { root, store } = await fixture(t);
  let refreshes = 0;
  const settings = new MemoryInstallationSettings();
  const { connection } = fixtureConnection(root, { store, settings, onRefresh: async () => { refreshes++; } });
  // #781 fixtureConnection sets a known login; delete it to model a fresh installation.
  settings.delete('github.login');
  t.after(() => connection.close());
  assert.equal(await connection.token(), NEW_ACCESS);
  assert.equal(settings.get('github.login'), identity.account); assert.equal(refreshes, 1);
  await connection.idle();
});

test('#781/AC-7 real composition migrates only after verification and preserves legacy cleanup across restart', async (t) => {
  const { root, store } = await fixture(t); await store.remove(identity);
  const legacy = new MemoryVault({ [identity.account]: OLD_ACCESS });
  const { connection } = fixtureConnection(root, { store, legacy }); t.after(() => connection.close());
  assert.equal(await connection.token(), OLD_ACCESS);
  assert.equal(await legacy.get(identity.account), null);
  const saved = await store.read(identity); assert.ok(saved.ok && saved.record?.origin === 'legacy');
  await connection.idle();
});

test('#781/AC-2 #781/AC-3 an old 401 cannot invalidate the successor and SAML never renews or replays a write', async (t) => {
  const { root, store } = await fixture(t); let refreshes = 0; const logs: string[] = [];
  const { connection } = fixtureConnection(root, { store, logs, onRefresh: async () => { refreshes++; } }); t.after(() => connection.close());
  assert.equal(await connection.token(), NEW_ACCESS);
  let writes = 0;
  const watched = connection.watchRejections(async () => { writes++; return new Response('', { status: 401 }); });
  await watched('https://api.github.com/issues', { method: 'POST', headers: { authorization: `bearer ${OLD_ACCESS}` } });
  assert.equal(writes, 1); assert.equal(await connection.token(), NEW_ACCESS);
  const saml = connection.watchRejections(async () => new Response('', { status: 403, headers: { 'x-github-sso': 'required; url=https://private.invalid' } }));
  await saml('https://api.github.com/issues', { headers: { authorization: `bearer ${NEW_ACCESS}` } });
  assert.equal(refreshes, 1); assert.equal(await connection.token(), NEW_ACCESS);
  assert.ok(logs.includes('github: REST sso-required (403)'));
  assert.ok(!logs.join().includes('private.invalid'));
  await connection.idle();
});

test('#781/AC-2 disconnect during composed renewal prevents restoration', async (t) => {
  const { root, store } = await fixture(t); let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; }); const started = new Promise<void>((resolve) => { entered = resolve; });
  const { connection } = fixtureConnection(root, { store, onRefresh: async () => { entered(); await gate; } }); t.after(() => connection.close());
  const request = connection.token().catch(() => null);
  await started; const disconnect = connection.disconnect(); release();
  assert.equal(await request, null); assert.equal((await disconnect).state, 'disconnected');
  assert.deepEqual(await store.read(identity), { ok: true, record: null });
  await connection.idle();
});

for (const kind of ['keychain', 'secret-service'] as const) {
  test(`#781/AC-7 ${kind} discovery returns only validated identities and refuses a malformed candidate`, async (t) => {
    const { root } = await fixture(t); const store = fixtureStore(root, kind);
    const listed = await store.listIdentities(); assert.deepEqual(listed, { ok: true, identities: [identity] });
    const files = await readdir(join(root, 'synthetic-vault'));
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(root, 'synthetic-vault', files[0]), 'v1.malformed');
    assert.equal((await store.listIdentities()).ok, false);
  });
}

test('#781/AC-6 real device completion persists optional non-refresh capability without changing the API contract', async (t) => {
  const { root, store } = await fixture(t); await store.remove(identity);
  const timers: (() => void)[] = [];
  const { connection } = fixtureConnection(root, { store, noRefresh: true, timers }); t.after(() => connection.close());
  assert.equal((await connection.start()).state, 'pending');
  timers.shift()!(); await connection.idle();
  assert.equal((await connection.status()).state, 'connected');
  assert.equal(await connection.token(), NEW_ACCESS);
  const saved = await store.read(identity); assert.ok(saved.ok && saved.record && !saved.record.refresh);
});

test('#781/AC-6 external gh source never reads, migrates or rotates versioned credentials', async (t) => {
  const { root, store } = await fixture(t);
  store.read = async () => assert.fail('gh must not access managed records');
  store.replace = async () => assert.fail('gh must not mutate managed records');
  const { GithubConnection } = await import('../../../src/github/connection/connection.ts');
  const connection = new GithubConnection({ vault: new MemoryVault(), recordStore: store, settings: new MemoryInstallationSettings(), env: { AHRENA_CONSOLE_GITHUB_SOURCE: 'gh' }, ghInstalled: () => true, ghToken: async () => OLD_ACCESS, fetch: async () => Response.json({ login: 'fixture-user' }) });
  t.after(() => connection.close());
  assert.equal(await connection.token(), OLD_ACCESS); await connection.idle();
  assert.equal(connection.credentialSource(), 'gh');
});

test('#781/AC-2 account replacement reports a failed retirement without deleting the successor', async (t) => {
  const { root, store } = await fixture(t);
  const read = await store.read(identity); assert.ok(read.ok && read.record);
  const { refresh: _refresh, ...nonExpiring } = read.record;
  await store.replace(identity, nonExpiring);
  const logs: string[] = []; const timers: (() => void)[] = [];
  const { connection } = fixtureConnection(root, { store, logs, timers, noRefresh: true, userLogin: (token) => token === OLD_ACCESS ? identity.account : 'second-fixture' });
  t.after(() => connection.close());
  assert.equal(await connection.token(), OLD_ACCESS); await connection.idle();
  store.remove = async () => ({ ok: false, reason: 'remove_failed' });
  await connection.start(); timers.shift()!(); await connection.idle();
  assert.equal(await connection.token(), NEW_ACCESS);
  assert.ok(logs.includes('github: previous credential retirement failed (vault_error)'));
  const previous = await store.read(identity); assert.ok(previous.ok && previous.record?.accessToken === OLD_ACCESS);
  const successor = await store.read({ ...identity, account: 'second-fixture' }); assert.ok(successor.ok && successor.record?.accessToken === NEW_ACCESS);
});

test('#781/AC-3 REST throttling and SSO diagnostics preserve credentials, responses and single write execution', async (t) => {
  const { root, store } = await fixture(t); let refreshes = 0; const logs: string[] = [];
  const { connection } = fixtureConnection(root, { store, logs, onRefresh: async () => { refreshes++; } }); t.after(() => connection.close());
  assert.equal(await connection.token(), NEW_ACCESS);
  const cases: [Response, string][] = [
    [Response.json({ message: 'private-primary' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }), 'rate-limit-primary'],
    [Response.json({ message: 'secondary rate limit private-secondary' }, { status: 403 }), 'rate-limit-secondary'],
    [new Response('private-retry', { status: 403, headers: { 'retry-after': '60' } }), 'rate-limit'],
    [new Response('private-429', { status: 429 }), 'rate-limit'],
    [new Response('private-sso', { status: 403, headers: { 'x-github-sso': 'required; url=https://private.invalid' } }), 'sso-required'],
    [new Response('private-partial', { status: 200, headers: { 'x-github-sso': 'partial-results; organizations=123456' } }), 'sso-partial-results'],
    [new Response('private-forbidden', { status: 403 }), 'forbidden'],
    [new Response('{private-invalid', { status: 403, headers: { 'content-type': 'application/json' } }), 'forbidden'],
    [Response.json({ message: 'private-large'.repeat(1000) }, { status: 403 }), 'forbidden'],
  ];
  for (const [response, code] of cases) {
    let writes = 0;
    const watched = connection.watchRejections(async () => { writes++; return response; });
    assert.equal(await watched('https://api.github.com/issues', { method: 'POST', headers: { authorization: `bearer ${NEW_ACCESS}` } }), response);
    assert.equal(response.bodyUsed, false); assert.equal(writes, 1);
    assert.equal(await connection.token(), NEW_ACCESS);
    assert.ok(logs.includes(`github: REST ${code} (${response.status})`));
    await response.text();
  }
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const slow = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; } }), { status: 403, headers: { 'content-type': 'application/json' } });
  let slowWrites = 0;
  const slowWatch = connection.watchRejections(async () => { slowWrites++; return slow; });
  assert.equal(await slowWatch('https://api.github.com/issues', { method: 'POST', headers: { authorization: `bearer ${NEW_ACCESS}` } }), slow);
  assert.equal(slowWrites, 1); assert.equal(slow.bodyUsed, false);
  controller.enqueue(new TextEncoder().encode('{"message":"private-slow"}')); controller.close();
  assert.deepEqual(await slow.json(), { message: 'private-slow' });
  assert.equal(await connection.token(), NEW_ACCESS);
  assert.equal(refreshes, 1);
  for (const value of [NEW_ACCESS, NEW_REFRESH, 'private-', 'private.invalid', '123456']) assert.ok(!logs.join().includes(value));
  await connection.idle();
});
