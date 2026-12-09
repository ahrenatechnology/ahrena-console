import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openSqliteStorage } from '../../adapters/sqlite/sqlite-storage.ts';
import { startHookReceiver } from './receiver.ts';

test('#743/AC-1 #743/AC-2 persists after an independent writer exceeds busy_timeout and the sender disconnects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hook-lock-'));
  const path = join(dir, 'test.sqlite');
  const storage = openSqliteStorage({ path });
  const logs: string[] = [];
  const receiver = await startHookReceiver({ storage, port: 0, log: line => logs.push(line), profiles: { accountForFolder: async () => null, register: async () => { throw new Error('unexpected account'); } } });
  const lock = spawn(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE'); console.log('locked'); process.stdin.once('data', () => setTimeout(() => { db.exec('COMMIT'); db.close(); }, 6500));`, path], { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await once(lock.stdout, 'data');
    const client = spawn(process.execPath, ['--input-type=module', '-e', `console.log('ready'); await new Promise(resolve => process.stdin.once('data', resolve)); try { await fetch(process.argv[1] + '/api/hooks', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({hook_event_name:'Stop',session_id:'lock-test'}),signal:AbortSignal.timeout(800)}); console.log('response'); } catch { console.log('disconnected'); }`, receiver.url], { stdio: ['pipe', 'pipe', 'pipe'] });
    await once(client.stdout, 'data');
    lock.stdin.write('release later');
    client.stdin.end('go');
    const started = Date.now();
    const output = once(client.stdout, 'data');
    const [data] = await output;
    assert.match(String(data), /disconnected/);
    for (let n = 0; n < 100; n++) {
      if ((await storage.listEvents('lock-test')).items.length) break;
      await delay(100);
    }
    assert.equal((await storage.listEvents('lock-test')).items.length, 1, 'event must survive sender disconnect and SQLite lock');
    assert.ok(Date.now() - started >= 5000, 'contention must outlive busy_timeout');
    assert.deepEqual(logs, []);
  } finally {
    lock.kill();
    await receiver.close();
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const profiles = { accountForFolder: async () => null, register: async () => { throw new Error('unexpected account'); } };
const busyError = (): Error => Object.assign(new Error('secret database path'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
async function post(url: string, event = 'Stop'): Promise<Response> {
  return fetch(`${url}/api/hooks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hook_event_name: event, session_id: 'boundary-test' }), signal: AbortSignal.timeout(5000) });
}

test('#743/AC-2 retries a projection after append without duplicating an event lacking delivery header', async () => {
  const storage = openSqliteStorage({ path: ':memory:' });
  const original = storage.putContextMeter.bind(storage);
  let attempts = 0;
  storage.putContextMeter = async meter => { if (++attempts === 1) throw busyError(); return original(meter); };
  let callbacks = 0;
  const receiver = await startHookReceiver({ storage, port: 0, profiles, onEvent: () => { callbacks++; } });
  try {
    assert.equal((await post(receiver.url, 'PreCompact')).status, 202);
    assert.equal((await storage.listEvents('boundary-test')).items.length, 1);
    assert.equal(attempts, 2);
    assert.equal(callbacks, 1);
    assert.equal((await storage.listContextMeters('boundary-test')).length, 1);
  } finally { await receiver.close(); storage.close(); }
});

test('#743/AC-1 returns retryable exhaustion and sanitized terminal storage failure', async () => {
  const storage = openSqliteStorage({ path: ':memory:' });
  let attempts = 0;
  const logs: string[] = [];
  storage.getSession = async () => { attempts++; throw busyError(); };
  const receiver = await startHookReceiver({ storage, port: 0, profiles, persistenceTimeoutMs: 1, log: line => logs.push(line) });
  try {
    const exhausted = await post(receiver.url);
    assert.equal(exhausted.status, 503);
    assert.equal(exhausted.headers.get('retry-after'), '1');
    assert.doesNotMatch(await exhausted.text(), /secret/);
    attempts = 0;
    storage.getSession = async () => { attempts++; throw new Error('secret database path'); };
    const terminal = await post(receiver.url);
    assert.equal(terminal.status, 500);
    assert.equal(attempts, 1);
    assert.doesNotMatch(await terminal.text(), /secret/);
    assert.doesNotMatch(logs.join(''), /secret/);
  } finally { await receiver.close(); storage.close(); }
});

test('#743/AC-2 admission remains reserved through callback completion', async () => {
  const storage = openSqliteStorage({ path: ':memory:' });
  const order: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const receiver = await startHookReceiver({ storage, port: 0, profiles, maxPending: 1, onEvent: async () => { order.push('start'); await blocked; order.push('end'); } });
  try {
    assert.equal((await post(receiver.url)).status, 202);
    const overload = await post(receiver.url);
    assert.equal(overload.status, 503);
    assert.equal(overload.headers.get('retry-after'), '1');
    release();
    await delay(10);
    assert.equal((await post(receiver.url)).status, 202);
    await delay(10);
    assert.deepEqual(order, ['start', 'end', 'start', 'end']);
  } finally { release(); await receiver.close(); storage.close(); }
});

test('#743/AC-1 bounds incomplete body readers by bytes and releases them after deadline', async () => {
  const { request } = await import('node:http');
  const storage = openSqliteStorage({ path: ':memory:' });
  const receiver = await startHookReceiver({ storage, port: 0, profiles, maxPending: 32, maxPendingBytes: 1024 * 1024, bodyTimeoutMs: 150 });
  const reader = request(`${receiver.url}/api/hooks`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } });
  const response = once(reader, 'response');
  reader.write('{');
  try {
    await delay(30);
    assert.equal((await post(receiver.url)).status, 503);
    const [timedOut] = await response;
    assert.equal(timedOut.statusCode, 408);
    timedOut.resume();
    assert.equal((await post(receiver.url)).status, 202);
  } finally { reader.destroy(); await receiver.close(); storage.close(); }
});

test('#743/AC-2 callback invocation follows append order without waiting for prior callback completion', async () => {
  const storage = openSqliteStorage({ path: ':memory:' });
  const order: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const receiver = await startHookReceiver({ storage, port: 0, profiles, onEvent: async result => {
    order.push(`${result.event.type}:start`);
    if (result.event.type === 'Stop') await blocked;
    order.push(`${result.event.type}:end`);
  } });
  try {
    assert.equal((await post(receiver.url)).status, 202);
    const second = post(receiver.url, 'PreCompact');
    await delay(30);
    assert.equal((await second).status, 202);
    assert.deepEqual(order, ['Stop:start', 'PreCompact:start', 'PreCompact:end']);
    assert.deepEqual((await storage.listEvents('boundary-test')).items.map(event => event.type), ['Stop', 'PreCompact']);
    release();
    await delay(10);
    assert.deepEqual(order, ['Stop:start', 'PreCompact:start', 'PreCompact:end', 'Stop:end']);
  } finally { release(); await receiver.close(); storage.close(); }
});

test('#743/AC-1 persisted acknowledgement follows the authored 202 contract', async () => {
  const { readFile } = await import('node:fs/promises');
  const contract = JSON.parse(await readFile(new URL('../../../../../docs/contracts/core-api.openapi.json', import.meta.url), 'utf8'));
  const schema = contract.paths['/api/hooks'].post.responses['202'].content['application/json'].schema;
  const storage = openSqliteStorage({ path: ':memory:' });
  const receiver = await startHookReceiver({ storage, port: 0, profiles });
  try {
    const response = await post(receiver.url);
    assert.equal(response.status, 202);
    const body = await response.json();
    for (const key of schema.required) assert.equal(typeof body[key], schema.properties[key].type);
    assert.equal(body.duplicate, false);
    assert.equal((await storage.listEvents('boundary-test')).items[0]?.id, body.id);
  } finally { await receiver.close(); storage.close(); }
});

test('#743/AC-1 a callback that never settles does not block persistence within bounded admission', async () => {
  const storage = openSqliteStorage({ path: ':memory:' });
  let calls = 0;
  const receiver = await startHookReceiver({ storage, port: 0, profiles, maxPending: 2, onEvent: async () => { calls++; await new Promise<void>(() => {}); } });
  try {
    assert.equal((await post(receiver.url)).status, 202);
    assert.equal((await post(receiver.url, 'PreCompact')).status, 202);
    assert.equal((await storage.listEvents('boundary-test')).items.length, 2);
    assert.equal(calls, 2);
    assert.equal((await post(receiver.url)).status, 503);
  } finally { await receiver.close(); storage.close(); }
});
