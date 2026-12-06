import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryHookOperation, isSqliteContention } from './persistence.ts';

const busy = (): Error => Object.assign(new Error('private database details'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
test('#743/AC-1 retries only recognized SQLite contention', async () => {
  let attempts = 0;
  assert.equal(await retryHookOperation(async () => { if (++attempts === 1) throw busy(); return true; }, Date.now() + 1000), true);
  assert.equal(attempts, 2);
  assert.equal(isSqliteContention(Object.assign(new Error(), { errcode: 5 })), false);
  assert.equal(isSqliteContention(Object.assign(new Error(), { code: 'ERR_SQLITE_ERROR', errcode: 6 })), true);
  assert.equal(isSqliteContention(Object.assign(new Error(), { code: 'ERR_SQLITE_ERROR', errcode: 517 })), true);
});
test('#743/AC-1 exhaustion and nonbusy failures are terminal', async () => {
  let attempts = 0;
  await assert.rejects(retryHookOperation(async () => { attempts++; throw busy(); }, Date.now() - 1));
  assert.equal(attempts, 1);
  attempts = 0;
  await assert.rejects(retryHookOperation(async () => { attempts++; throw new Error('other'); }, Date.now() + 1000));
  assert.equal(attempts, 1);
});

test('#743/AC-1 shared profile persistence retries under the same hook deadline', async () => {
  const { retryHookProfiles } = await import('./persistence.ts');
  let attempts = 0;
  const profiles = retryHookProfiles({ accountForFolder: async () => { if (++attempts === 1) throw busy(); return null; }, register: async () => { throw new Error('unused'); } }, Date.now() + 1000);
  assert.equal(await profiles.accountForFolder('/synthetic'), null);
  assert.equal(attempts, 2);
});

test('#743/AC-1 contention uses capped exponential jitter clipped to the remaining budget', async () => {
  let now = 0;
  const waits: number[] = [];
  await assert.rejects(retryHookOperation(async () => { throw busy(); }, 2500, {
    now: () => now,
    random: () => 0,
    sleep: async ms => { waits.push(ms); now += ms; },
  }));
  assert.deepEqual(waits, [50, 100, 200, 400, 500, 500, 500, 250]);
});
