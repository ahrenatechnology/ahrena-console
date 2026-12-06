import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSqliteStorage } from '../../adapters/sqlite/sqlite-storage.ts';
import { ingestHook, type HookStorage } from './ingest.ts';
import { retryHookStorage } from './persistence.ts';

test('#743/AC-2 accepts the narrow hook storage boundary and keeps delivery deduplication', async () => {
  const store = openSqliteStorage({ path: ':memory:' });
  const storage: HookStorage = retryHookStorage(store, Date.now() + 1000);
  try {
    const payload = { hook_event_name: 'Stop', session_id: 'narrow-port' };
    const options = { receivedAt: '2026-12-06T00:00:00Z', deliveryId: 'same-delivery' };
    assert.equal((await ingestHook(storage, payload, options)).appended, true);
    assert.equal((await ingestHook(storage, payload, options)).appended, false);
    assert.equal((await store.listEvents('narrow-port')).items.length, 1);
  } finally { store.close(); }
});
