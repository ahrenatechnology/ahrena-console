import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, readFileSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { userInfo, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { credentialCoordinationRoot, SharedCredentialCoordinator, verifyCredentialFilesystem } from './credential-coordinator.ts';

const identity = { apiBase: 'https://api.github.com', oauthBase: 'https://github.com', clientId: 'synthetic-client', account: 'synthetic-user' };
const dirs: string[] = [];
const children: ChildProcess[] = [];
function folder() { const d = realpathSync(mkdtempSync(join(tmpdir(), 'credential-coordination-'))); dirs.push(d); return d; }
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await new Promise<void>((resolve) => child.once('exit', () => resolve())); }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function child(root: string, account = identity.account, waitMs = 300) {
  const p = fork(fileURLToPath(new URL('./credential-coordinator.fixture.ts', import.meta.url)), [root, account, String(waitMs)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  children.push(p);
  const messages: unknown[] = [];
  p.on('message', (message) => messages.push(message));
  return { p, messages };
}
async function message(c: ReturnType<typeof child>, event: string) {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const m = c.messages.find((v): v is { event: string; result?: unknown } => typeof v === 'object' && v !== null && 'event' in v && v.event === event);
    if (m) return m;
    const finished = c.messages.find((v) => typeof v === 'object' && v !== null && 'event' in v && v.event === 'result');
    assert.equal(finished, undefined, 'synthetic child finished before entering; check filesystem support');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`synthetic child did not send ${event}`);
}

test('#781/AC-1 two real processes hold exclusion across await without blocking heartbeat or stealing', async () => {
  const root = folder();
  const owner = child(root);
  await message(owner, 'entered');
  const file = join(root, readdirSync(root)[0]);
  const inode = lstatSync(file).ino;
  let beats = 0;
  const heartbeat = setInterval(() => beats++, 10);
  try {
    const contender = child(root);
    assert.deepEqual((await message(contender, 'result')).result, { ok: false, reason: 'credential_busy' });
    assert.ok(beats > 3);
    assert.equal(lstatSync(file).ino, inode);
    const independent = child(root, 'different-account');
    await message(independent, 'entered');
    independent.p.send('release');
    assert.deepEqual((await message(independent, 'result')).result, { ok: true, value: 'completed' });
    owner.p.send('release');
    assert.deepEqual((await message(owner, 'result')).result, { ok: true, value: 'completed' });
    const next = child(root);
    await message(next, 'entered'); next.p.send('release'); await message(next, 'result');
  } finally { clearInterval(heartbeat); }
});

test('#781/AC-2 process death releases OS ownership without replacing the lock file', async () => {
  const root = folder(); const owner = child(root); await message(owner, 'entered');
  const path = join(root, readdirSync(root)[0]); const inode = lstatSync(path).ino;
  const died = new Promise<void>((resolve) => owner.p.once('exit', () => resolve())); owner.p.kill('SIGKILL'); await died;
  const next = child(root); await message(next, 'entered'); assert.equal(lstatSync(path).ino, inode);
  next.p.send('release'); await message(next, 'result');
});

test('#781/AC-2 failures and aborted waiters do not leak or prematurely release ownership', async () => {
  const root = folder(); const c = new SharedCredentialCoordinator({ root, verifyFilesystem: async () => true, waitMs: 60, retryMs: 10 });
  assert.deepEqual(await c.withExclusive(identity, async () => { throw new Error('synthetic-private'); }), { ok: false, reason: 'operation_failed' });
  const controller = new AbortController(); controller.abort();
  assert.deepEqual(await c.withExclusive(identity, async () => assert.fail('must not enter'), { signal: controller.signal }), { ok: false, reason: 'cancelled' });
  let release: () => void = () => {}; const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered: () => void = () => {}; const ready = new Promise<void>((resolve) => { entered = resolve; });
  const late = new AbortController();
  const held = c.withExclusive(identity, async () => { entered(); await gate; return 1; }, { signal: late.signal });
  await ready; late.abort();
  assert.deepEqual(await c.withExclusive(identity, async () => assert.fail('lock remains held')), { ok: false, reason: 'credential_busy' });
  release(); assert.deepEqual(await held, { ok: true, value: 1 });
});

test('#781/AC-5 unsafe paths and unsupported filesystems fail before operation', async () => {
  const root = folder(); const unsafe = join(root, 'link'); symlinkSync(root, unsafe);
  for (const options of [{ root: unsafe }, { root, verifyFilesystem: async () => false }]) {
    const c = new SharedCredentialCoordinator(options);
    assert.equal((await c.withExclusive(identity, async () => assert.fail('must not enter'))).ok, false);
  }
  chmodSync(root, 0o755);
  const c = new SharedCredentialCoordinator({ root, verifyFilesystem: async () => true });
  assert.deepEqual(await c.withExclusive(identity, async () => assert.fail('must not enter')), { ok: false, reason: 'unsafe_path' });
});


test('#781/AC-5 identity validation and unsafe mutex entries never run a callback', async () => {
  const root = folder();
  const c = new SharedCredentialCoordinator({ root, verifyFilesystem: async () => true });
  assert.deepEqual(await c.withExclusive({ ...identity, account: 'WrongCase' }, async () => 1), { ok: false, reason: 'invalid_identity' });
  assert.deepEqual(await c.withExclusive(identity, async () => 1), { ok: true, value: 1 });
  const path = join(root, readdirSync(root)[0]);
  chmodSync(path, 0o644);
  assert.deepEqual(await c.withExclusive(identity, async () => assert.fail('must not enter')), { ok: false, reason: 'unsafe_path' });
  chmodSync(path, 0o600);
  const alias = join(root, 'hardlink'); linkSync(path, alias);
  assert.deepEqual(await c.withExclusive(identity, async () => assert.fail('must not enter')), { ok: false, reason: 'unsafe_path' });
  rmSync(alias); rmSync(path); mkdirSync(path);
  assert.deepEqual(await c.withExclusive(identity, async () => assert.fail('must not enter')), { ok: false, reason: 'unsafe_path' });
  rmSync(path, { recursive: true }); symlinkSync(join(root, 'missing'), path);
  assert.deepEqual(await c.withExclusive(identity, async () => assert.fail('must not enter')), { ok: false, reason: 'unsafe_path' });
});

test('#781/AC-5 mutex stores no application table or callback payload and caches filesystem verification', async () => {
  const root = folder(); let verified = 0;
  const c = new SharedCredentialCoordinator({ root, verifyFilesystem: async () => { verified++; return true; } });
  const sentinel = 'SYNTHETIC_ACCESS_REFRESH_SENTINEL';
  await c.withExclusive(identity, async () => sentinel);
  await c.withExclusive(identity, async () => sentinel);
  assert.equal(verified, 1);
  const path = join(root, readdirSync(root)[0]);
  const db = new DatabaseSync(path);
  try { assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type='table'").get()?.count, 0); }
  finally { db.close(); }
  for (const file of readdirSync(root)) assert.equal(readFileSync(join(root, file)).includes(Buffer.from(sentinel)), false);
});

test('#781/AC-1 production coordination domain ignores installation and environment overrides', () => {
  const previous = process.env.AHRENA_CONSOLE_DATA_DIR;
  process.env.AHRENA_CONSOLE_DATA_DIR = '/synthetic-unrelated-installation';
  try { assert.equal(credentialCoordinationRoot(), join(userInfo().homedir, '.ahrena-console', 'credential-coordination', 'v1')); }
  finally { if (previous === undefined) delete process.env.AHRENA_CONSOLE_DATA_DIR; else process.env.AHRENA_CONSOLE_DATA_DIR = previous; }
});

test('#781/AC-5 actual platform verifier rejects unavailable paths', async () => {
  assert.equal(await verifyCredentialFilesystem(join(folder(), 'absent')), false);
});

test('#781/AC-5 Darwin filesystem metadata fails closed on malformed, remote and mismatched devices', async () => {
  const directory = '/synthetic-directory';
  const listing = 'Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s1 100 20 80 20% /synthetic-directory\n';
  const valid = JSON.stringify({ FilesystemType: 'apfs', DeviceNode: '/dev/disk3s1' });
  const cases = [
    { listing, json: valid, device: 42, expected: true },
    { listing: 'malformed', json: valid, device: 42, expected: false },
    { listing: listing.replace('/dev/disk3s1', 'server:/remote'), json: valid, device: 42, expected: false },
    { listing, json: '{broken', device: 42, expected: false },
    { listing, json: JSON.stringify({ FilesystemType: 'nfs', DeviceNode: '/dev/disk3s1' }), device: 42, expected: false },
    { listing, json: JSON.stringify({ FilesystemType: 'apfs', DeviceNode: '/dev/disk9s1' }), device: 42, expected: false },
    { listing, json: valid, device: 43, expected: false },
    { listing, json: 'x'.repeat(65_537), device: 42, expected: false },
    { listing, json: null, device: 42, expected: false },
  ];
  for (const sample of cases) {
    const calls: string[] = [];
    const result = await verifyCredentialFilesystem(directory, {
      platform: 'darwin',
      run: async (bin, args, input) => {
        calls.push(bin);
        if (bin === '/bin/df') { assert.deepEqual(args, ['-P', directory]); return sample.listing; }
        if (bin === '/usr/sbin/diskutil') { assert.deepEqual(args, ['info', '-plist', '/dev/disk3s1']); return '<synthetic-plist/>'; }
        assert.equal(bin, '/usr/bin/plutil'); assert.deepEqual(args, ['-convert', 'json', '-o', '-', '--', '-']);
        assert.equal(input, '<synthetic-plist/>'); return sample.json;
      },
      deviceStat: async (path) => ({ dev: path === directory ? 42 : 0, rdev: sample.device }),
    });
    assert.equal(result, sample.expected);
    assert.ok(calls.length <= 3);
  }
  assert.equal(await verifyCredentialFilesystem(directory, { platform: 'darwin', run: async () => { throw new Error('synthetic-private'); } }), false);
});

test('#781/AC-5 Linux filesystem allowlist rejects network, overlay and unknown magic values', async () => {
  for (const type of [0xef53, 0x58465342, 0x9123683e, 0x01021994]) {
    assert.equal(await verifyCredentialFilesystem('/synthetic', { platform: 'linux', filesystemType: async () => type }), true);
  }
  for (const type of [0x6969, 0xff534d42, 0x65735546, 0x794c7630, 0]) {
    assert.equal(await verifyCredentialFilesystem('/synthetic', { platform: 'linux', filesystemType: async () => type }), false);
  }
  assert.equal(await verifyCredentialFilesystem('/synthetic', { platform: 'win32' }), false);
});
