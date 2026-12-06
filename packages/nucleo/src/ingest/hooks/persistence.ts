import { setTimeout as delay } from 'node:timers/promises';
import type { HookStorage } from './ingest.ts';
import type { HookProfiles } from './account.ts';

export function isSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_SQLITE_ERROR' || !('errcode' in error)) return false;
  return typeof error.errcode === 'number' && [5, 6].includes(error.errcode & 255);
}

/** A failed operation is retried, never the ingestion or its already committed projections. */
export async function retryHookOperation<T>(operation: () => Promise<T>, deadline: number): Promise<T> {
  for (;;) {
    try { return await operation(); }
    catch (error) {
      if (!isSqliteContention(error) || Date.now() >= deadline) throw error;
      await delay(Math.min(100, deadline - Date.now()));
      if (Date.now() >= deadline) throw error;
    }
  }
}

export function retryHookStorage(storage: HookStorage, deadline: number): HookStorage {
  return {
    getSession: (...args) => retryHookOperation(() => storage.getSession(...args), deadline),
    putSession: (...args) => retryHookOperation(() => storage.putSession(...args), deadline),
    appendEvent: (...args) => retryHookOperation(() => storage.appendEvent(...args), deadline),
    getPlan: (...args) => retryHookOperation(() => storage.getPlan(...args), deadline),
    putPlan: (...args) => retryHookOperation(() => storage.putPlan(...args), deadline),
    putPlanRecord: (...args) => retryHookOperation(() => storage.putPlanRecord(...args), deadline),
    listContextMeters: (...args) => retryHookOperation(() => storage.listContextMeters(...args), deadline),
    putContextMeter: (...args) => retryHookOperation(() => storage.putContextMeter(...args), deadline),
    getAccount: (...args) => retryHookOperation(() => storage.getAccount(...args), deadline),
    putAccount: (...args) => retryHookOperation(() => storage.putAccount(...args), deadline),
    listAccounts: (...args) => retryHookOperation(() => storage.listAccounts(...args), deadline),
  };
}

export function retryHookProfiles(profiles: HookProfiles, deadline: number): HookProfiles {
  return {
    accountForFolder: (...args) => retryHookOperation(() => profiles.accountForFolder(...args), deadline),
    register: (...args) => retryHookOperation(() => profiles.register(...args), deadline),
  };
}
