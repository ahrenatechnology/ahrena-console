import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openSqliteStorage } from '../adapters/sqlite/sqlite-storage.ts';
import { SqliteWorkExecutionRuns } from '../github/work-execution-runs.ts';
import { SqliteWorkQueue } from '../github/work-queue-store.ts';
import { executionKeyOfPrompt, type ExecutionRun } from '../github/work-execution.ts';
import type { WorkIssueResult } from '../github/work-issue-service.ts';
import { session, trustOf } from '../../test/fixtures.ts';
import { WorkQueuePuller } from './work-queue-puller.ts';

const A = 'acme/app#629';
const B = 'acme/app#630';
const NOW = '2026-12-06T12:00:00.000Z';

function issue(key: string): WorkIssueResult {
  return {
    key, repo: 'acme/app', number: Number(key.split('#')[1]), type: 'User Story',
    title: 'Synthetic issue', state: 'OPEN', url: '', labels: [], milestone: null,
    projectStatus: null, body: '', comments: [], commentsTotal: 0, parents: [],
    subIssues: [{ key: 'acme/app#631', repo: 'acme/app', number: 631, title: 'Step', url: '', state: 'OPEN', type: 'Plan' }],
    plan: { count: 1, steps: [{ number: 631, title: 'Step', url: '', state: 'OPEN' }] },
    pullRequest: null, fetchedAt: Date.parse(NOW), stale: false, staleReason: null, trusted: true,
  };
}

async function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'queue-629-'));
  const storage = openSqliteStorage({ path: ':memory:' });
  t.after(async () => { await storage.close(); rmSync(folder, { recursive: true, force: true }); });
  await storage.putSession(session({ id: '11111111-1111-4111-8111-111111111111', cwd: folder, updatedAt: NOW }));
  const queue = new SqliteWorkQueue(storage.db);
  const runs = new SqliteWorkExecutionRuns(storage.db);
  const opened: string[] = [];
  const logs: string[] = [];
  let failWrites = true;
  let saves = 0;
  let attempted: ExecutionRun | null = null;
  const puller = new WorkQueuePuller({
    queue: {
      list: () => queue.list(), positions: () => queue.positions(), stopped: () => queue.stopped(),
      enqueue: (...args) => queue.enqueue(...args), reorder: (...args) => queue.reorder(...args),
      markFailed: (...args) => queue.markFailed(...args), clearStop: () => queue.clearStop(),
      remove: async (key) => { if (failWrites && key === A) throw new Error('synthetic write failure'); return queue.remove(key); },
    },
    runs: {
      get: (key) => runs.get(key), all: () => runs.all(),
      save: async (run) => {
        saves++;
        if (run.key === A) { attempted = run; if (failWrites) throw new Error('synthetic write failure'); }
        await runs.save(run);
      },
    },
    running: { runningCount: async () => (await runs.all()).filter((run) => run.state === 'booting').length },
    columns: { columnOf: async () => null }, trust: trustOf('acme'),
    issues: { issue: async (key) => issue(key) }, storage,
    git: async () => 'git@github.com:acme/app.git', isThrowaway: () => false,
    openTerminal: async (request) => { opened.push(executionKeyOfPrompt(request.prompt)!); return 'opened'; },
    now: () => Date.parse(NOW), limit: () => 5, log: (line) => logs.push(line),
  });
  return {
    queue, runs, puller, opened, logs, saves: () => saves,
    recover: () => { failWrites = false; },
    record: async () => { assert.ok(attempted); await runs.save(attempted); },
  };
}

test('#629/AC-1 Given two run writes and removal fail, concurrent later pulls never open the issue again', async (t) => {
  const f = await fixture(t);
  await f.queue.enqueue(A, 'terminal', NOW);
  await f.puller.trigger();
  assert.equal(f.saves(), 2);
  assert.deepEqual((await f.queue.list()).map((entry) => entry.key), [A]);
  assert.equal(await f.runs.get(A), null);
  await Promise.all([f.puller.trigger(), f.puller.trigger(), f.puller.trigger()]);
  await f.puller.trigger();
  assert.deepEqual(f.opened, [A]);
  assert.equal(await f.queue.stopped(), null);
});

test('an unrecorded opening does not block distinct items while its removal still fails', async (t) => {
  const f = await fixture(t);
  await f.queue.enqueue(A, 'terminal', NOW);
  await f.queue.enqueue(B, 'terminal', NOW);
  await f.puller.trigger();
  await f.puller.trigger();
  assert.deepEqual(f.opened, [A, B]);
  assert.equal((await f.runs.get(B))?.origin, 'queue');
});

test('successful removal does not forget an unrecorded opening when the item is requeued', async (t) => {
  const f = await fixture(t);
  await f.queue.enqueue(A, 'terminal', NOW);
  await f.puller.trigger();
  f.recover();
  await f.puller.trigger();
  assert.deepEqual(await f.queue.list(), []);
  await f.queue.enqueue(A, 'terminal', NOW);
  await f.puller.trigger();
  assert.deepEqual(f.opened, [A]);
});

test('a confirmed run releases the memory guard so a later expired run can be retried', async (t) => {
  const f = await fixture(t);
  await f.queue.enqueue(A, 'terminal', NOW);
  await f.puller.trigger();
  f.recover();
  await f.record();
  await f.puller.trigger();
  assert.deepEqual(f.opened, [A]);
  const run = await f.runs.get(A);
  assert.ok(run);
  await f.runs.save({ ...run, state: 'expired', finishedAt: NOW });
  await f.queue.enqueue(A, 'terminal', NOW);
  await f.puller.trigger();
  assert.deepEqual(f.opened, [A, A]);
});

test('an old expired run cannot release the guard for a new unrecorded opening', async (t) => {
  const f = await fixture(t);
  await f.runs.save({ key: A, target: 'terminal', startedAt: '2026-12-01T12:00:00.000Z', state: 'expired', sessionId: null, finishedAt: '2026-12-01T12:10:00.000Z', origin: 'queue' });
  await f.queue.enqueue(A, 'terminal', NOW);
  await f.puller.trigger();
  await f.puller.trigger();
  f.recover();
  await f.puller.trigger();
  await f.queue.enqueue(A, 'terminal', NOW);
  await f.puller.trigger();
  assert.deepEqual(f.opened, [A]);
});
