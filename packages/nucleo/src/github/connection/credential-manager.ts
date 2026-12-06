import { randomUUID } from 'node:crypto';
import { credentialIdentityKey, encodeCredentialRecord, isCredentialIdentity, type CredentialIdentity, type CredentialRecord } from './credential-record.ts';
import type { CredentialRecordStore } from './credential-record-store.ts';
import type { CredentialCoordinator } from './credential-coordinator.ts';
import { GithubAuthError, type DeviceFlowClient, type RefreshCapability } from './device-flow.ts';
import type { CredentialVault } from './vault.ts';

export type CredentialResult = { ok: true; record: CredentialRecord } | { ok: false; reason: 'missing' | 'cancelled' | 'vault_error' | 'credential_busy' | 'reauthorization_required' | 'forbidden' | 'transient' | 'invalid_identity' };
export type CredentialMutationResult = { ok: true } | { ok: false; reason: 'vault_error' | 'credential_busy' };
type Current = () => boolean;
export interface CredentialManagerOptions {
  store: CredentialRecordStore;
  coordinator: CredentialCoordinator;
  legacy: CredentialVault;
  client: Pick<DeviceFlowClient, 'user' | 'refreshToken'>;
  now?: () => number;
  allowLegacyMigration?: boolean;
  refreshSkewMs?: number;
}

/** #781 All shared writes and reads participate in one identity lock. No cached token bypasses it. */
export class CredentialManager {
  private readonly options: CredentialManagerOptions;
  private readonly now: () => number;
  private readonly flights = new Map<string, Promise<CredentialResult>>();
  private readonly rejectedLegacy = new Set<string>();
  private readonly retryAt = new Map<string, number>();
  constructor(options: CredentialManagerOptions) { this.options = options; this.now = options.now ?? Date.now; }

  async token(identity: CredentialIdentity, current: Current = () => true): Promise<CredentialResult> {
    if (!isCredentialIdentity(identity)) return { ok: false, reason: 'invalid_identity' };
    const key = credentialIdentityKey(identity);
    let flight = this.flights.get(key);
    if (!flight) {
      flight = this.exclusive(identity, async () => {
        if (!current()) return { ok: false, reason: 'cancelled' };
        const read = await this.options.store.read(identity);
        if (!read.ok) return { ok: false, reason: 'vault_error' };
        if (!current()) return { ok: false, reason: 'cancelled' };
        const loaded = read.record ? await this.finishMigration(identity, read.record, current) : await this.migrate(identity, current);
        if (!loaded.ok) return loaded;
        return this.renew(identity, loaded.record, current);
      });
      this.flights.set(key, flight);
      void flight.finally(() => { if (this.flights.get(key) === flight) this.flights.delete(key); });
    }
    const result = await flight;
    return current() ? result : { ok: false, reason: 'cancelled' };
  }

  async authorize(identity: CredentialIdentity, token: string, scopes: string[], refresh: RefreshCapability | undefined, current: Current): Promise<CredentialResult> {
    return this.exclusive(identity, async () => {
      if (!current()) return { ok: false, reason: 'cancelled' };
      const read = await this.options.store.read(identity);
      if (!read.ok) return { ok: false, reason: 'vault_error' };
      const legacy = this.options.allowLegacyMigration ? await this.options.legacy.get(identity.account) : null;
      const record: CredentialRecord = {
        ...(legacy ? { legacyCleanup: { token: legacy } } : {}),
        version: 1, identity, revision: (read.record?.revision ?? 0) + 1, updatedAt: new Date(this.now()).toISOString(), origin: 'device-flow', accessToken: token, scopes,
        ...(refresh ? { refresh: { token: refresh.token, accessExpiresAt: new Date(refresh.accessExpiresAt).toISOString(), expiresAt: new Date(refresh.expiresAt).toISOString() } } : {}),
      };
      if (!current()) return { ok: false, reason: 'cancelled' };
      if (!await this.persist(identity, record)) return { ok: false, reason: 'vault_error' };
      if (!current()) {
        // #781 Still own this identity; no newer writer can have entered. Remove only our exact successor.
        await this.options.store.remove(identity);
        return { ok: false, reason: 'cancelled' };
      }
      const cleaned = await this.finishMigration(identity, record, current);
      if (!cleaned.ok) return cleaned;
      this.retryAt.delete(credentialIdentityKey(identity));
      this.rejectedLegacy.delete(credentialIdentityKey(identity));
      return current() ? cleaned : { ok: false, reason: 'cancelled' };
    });
  }

  async disconnect(identity: CredentialIdentity): Promise<CredentialMutationResult> {
    const result = await this.options.coordinator.withExclusive(identity, async (): Promise<CredentialMutationResult> => {
      const removed = await this.options.store.remove(identity);
      if (!removed.ok) return { ok: false as const, reason: 'vault_error' };
      try { if (this.options.allowLegacyMigration) await this.options.legacy.delete(identity.account); }
      catch { return { ok: false as const, reason: 'vault_error' }; }
      return { ok: true as const };
    });
    return result.ok ? result.value : { ok: false, reason: 'credential_busy' };
  }

  /** #781 account switching retires only the credential that this connection actually replaced. */
  async retire(identity: CredentialIdentity, expectedToken: string): Promise<CredentialMutationResult> {
    const result = await this.options.coordinator.withExclusive(identity, async (): Promise<CredentialMutationResult> => {
      const read = await this.options.store.read(identity);
      if (!read.ok) return { ok: false, reason: 'vault_error' };
      if (read.record && read.record.accessToken !== expectedToken) return { ok: true };
      if (read.record && !(await this.options.store.remove(identity)).ok) return { ok: false, reason: 'vault_error' };
      try {
        if (this.options.allowLegacyMigration && await this.options.legacy.get(identity.account) === expectedToken) await this.options.legacy.delete(identity.account);
      } catch { return { ok: false, reason: 'vault_error' }; }
      return { ok: true };
    });
    return result.ok ? result.value : { ok: false, reason: 'credential_busy' };
  }

  async reconcileRejection(identity: CredentialIdentity, rejected: string, current: Current = () => true): Promise<CredentialResult> {
    return this.exclusive(identity, async () => {
      const read = await this.options.store.read(identity);
      if (!current()) return { ok: false, reason: 'cancelled' };
      if (!read.ok) return { ok: false, reason: 'vault_error' };
      if (!read.record) { this.rejectedLegacy.add(credentialIdentityKey(identity)); return { ok: false, reason: 'reauthorization_required' }; }
      if (read.record.accessToken !== rejected) return this.renew(identity, read.record, current);
      const terminal: CredentialRecord = { ...read.record, revision: read.record.revision + 1, lifecycle: { kind: 'reauthorization-required', reason: 'rejected' } };
      if (!await this.persist(identity, terminal)) return { ok: false, reason: 'vault_error' };
      return { ok: false, reason: 'reauthorization_required' };
    });
  }

  private async exclusive(identity: CredentialIdentity, operation: () => Promise<CredentialResult>): Promise<CredentialResult> {
    const result = await this.options.coordinator.withExclusive(identity, operation);
    return result.ok ? result.value : { ok: false, reason: result.reason === 'invalid_identity' ? 'invalid_identity' : result.reason === 'cancelled' ? 'cancelled' : 'credential_busy' };
  }

  private async persist(identity: CredentialIdentity, record: CredentialRecord): Promise<boolean> {
    const expected = encodeCredentialRecord(identity, record);
    if (!expected.ok) return false;
    // #781 A failed write can still have reached the vault. Only exact readback establishes success.
    await this.options.store.replace(identity, record);
    const read = await this.options.store.read(identity);
    if (!read.ok || !read.record) return false;
    const actual = encodeCredentialRecord(identity, read.record);
    return actual.ok && actual.value === expected.value;
  }

  private async renew(identity: CredentialIdentity, record: CredentialRecord, current: Current): Promise<CredentialResult> {
    if (!current()) return { ok: false, reason: 'cancelled' };
    if (record.lifecycle) return { ok: false, reason: record.lifecycle.kind === 'reauthorization-required' && record.lifecycle.reason === 'forbidden' ? 'forbidden' : 'reauthorization_required' };
    if (!record.refresh || Date.parse(record.refresh.accessExpiresAt) > this.now() + (this.options.refreshSkewMs ?? 60_000)) return { ok: true, record };
    if (Date.parse(record.refresh.expiresAt) <= this.now() || !this.options.client.refreshToken) return { ok: false, reason: 'reauthorization_required' };
    const operationId = randomUUID();
    const pending: CredentialRecord = { ...record, revision: record.revision + 1, lifecycle: { kind: 'rotation-pending', operationId, sourceRevision: record.revision } };
    if (!await this.persist(identity, pending)) return { ok: false, reason: 'vault_error' };
    if (!current()) return { ok: false, reason: 'cancelled' };
    const refreshed = await this.options.client.refreshToken(record.refresh.token);
    if (!current()) return { ok: false, reason: 'cancelled' };
    if (!refreshed.ok) {
      if (refreshed.reason === 'forbidden' || refreshed.reason === 'rejected') {
        const terminal: CredentialRecord = { ...pending, revision: pending.revision + 1, lifecycle: { kind: 'reauthorization-required', reason: refreshed.reason === 'forbidden' ? 'forbidden' : 'rejected' } };
        if (!await this.persist(identity, terminal)) return { ok: false, reason: 'vault_error' };
        return { ok: false, reason: refreshed.reason === 'forbidden' ? 'forbidden' : 'reauthorization_required' };
      }
      // #781 Even a transient HTTP result does not prove that the single-use token survived. Never replay.
      return { ok: false, reason: 'reauthorization_required' };
    }
    let user;
    try { user = await this.options.client.user(refreshed.token); }
    catch { return { ok: false, reason: 'reauthorization_required' }; }
    if (!current()) return { ok: false, reason: 'cancelled' };
    if (user.login.toLowerCase() !== identity.account) return { ok: false, reason: 'reauthorization_required' };
    const successor: CredentialRecord = {
      version: 1, identity, revision: pending.revision + 1, updatedAt: new Date(this.now()).toISOString(), origin: 'device-flow', accessToken: refreshed.token, scopes: refreshed.scopes,
      refresh: { token: refreshed.refresh.token, accessExpiresAt: new Date(refreshed.refresh.accessExpiresAt).toISOString(), expiresAt: new Date(refreshed.refresh.expiresAt).toISOString() }, lastRotationId: operationId,
    };
    if (!await this.persist(identity, successor)) return { ok: false, reason: 'vault_error' };
    return current() ? { ok: true, record: successor } : { ok: false, reason: 'cancelled' };
  }

  private async migrate(identity: CredentialIdentity, current: Current): Promise<CredentialResult> {
    const key = credentialIdentityKey(identity);
    if (this.rejectedLegacy.has(key)) return { ok: false, reason: 'reauthorization_required' };
    if ((this.retryAt.get(key) ?? 0) > this.now()) return { ok: false, reason: 'transient' };
    let token: string | null;
    try { token = await this.options.legacy.get(identity.account); }
    catch { return { ok: false, reason: 'vault_error' }; }
    if (!token) return { ok: false, reason: 'missing' };
    if (!current()) return { ok: false, reason: 'cancelled' };
    const record: CredentialRecord = { version: 1, identity, revision: 1, updatedAt: new Date(this.now()).toISOString(), origin: 'legacy', accessToken: token, scopes: [] };
    if (!this.options.allowLegacyMigration) return { ok: true, record }; // #781 compatibility only; never assigned refresh capability
    let user;
    try { user = await this.options.client.user(token); }
    catch (error) {
      this.retryAt.set(key, this.now() + 30_000);
      if (error instanceof GithubAuthError && error.status === 401) { this.rejectedLegacy.add(key); return { ok: false, reason: 'reauthorization_required' }; }
      return { ok: false, reason: 'transient' };
    }
    if (!current()) return { ok: false, reason: 'cancelled' };
    if (user.login.toLowerCase() !== identity.account) return { ok: false, reason: 'reauthorization_required' };
    const migrating: CredentialRecord = { ...record, scopes: user.scopes, legacyCleanup: { token } };
    if (!await this.persist(identity, migrating)) return { ok: false, reason: 'vault_error' };
    return this.finishMigration(identity, migrating, current);
  }

  private async finishMigration(identity: CredentialIdentity, record: CredentialRecord, current: Current): Promise<CredentialResult> {
    if (!record.legacyCleanup) return { ok: true, record };
    if (!this.options.allowLegacyMigration) return { ok: false, reason: 'vault_error' };
    const expected = typeof record.legacyCleanup === 'object' ? record.legacyCleanup.token : record.accessToken;
    if (!current()) return { ok: false, reason: 'cancelled' };
    try {
      const legacy = await this.options.legacy.get(identity.account);
      if (legacy !== null && legacy !== expected) return { ok: false, reason: 'vault_error' };
      if (legacy !== null) await this.options.legacy.delete(identity.account);
    } catch { return { ok: false, reason: 'vault_error' }; }
    if (!current()) return { ok: false, reason: 'cancelled' };
    const ready = { ...record, revision: record.revision + 1, legacyCleanup: false };
    return await this.persist(identity, ready) ? { ok: true, record: ready } : { ok: false, reason: 'vault_error' };
  }
}
