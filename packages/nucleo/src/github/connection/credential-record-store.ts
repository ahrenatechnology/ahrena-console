import { createHash } from 'node:crypto';
import { credentialIdentityKey, decodeCredentialRecord, encodeCredentialRecord, isCredentialIdentity, type CredentialIdentity, type CredentialRecord, type RecordFailure } from './credential-record.ts';
import { runCommand, type CommandResult, type RunCommand } from './run-command.ts';

export const CREDENTIAL_RECORD_SERVICE = 'dev.ahrena.console.github.credentials.v1';
type StoreFailure = RecordFailure | { ok: false; reason: 'read_failed' | 'write_failed' | 'verification_failed' | 'remove_failed' };
type ReadResult = { ok: true; record: CredentialRecord | null } | StoreFailure;
type WriteResult = { ok: true } | StoreFailure;

/** #780 replace is a whole-record write, not CAS; #781 must serialize all participating writers. */
export interface CredentialRecordStore {
  listIdentities?(): Promise<{ ok: true; identities: CredentialIdentity[] } | StoreFailure>;
  read(identity: CredentialIdentity): Promise<ReadResult>;
  replace(identity: CredentialIdentity, record: CredentialRecord): Promise<WriteResult>;
  remove(identity: CredentialIdentity): Promise<WriteResult>;
}

export class MemoryCredentialRecordStore implements CredentialRecordStore {
  private readonly values = new Map<string, string>();
  async listIdentities(): Promise<{ ok: true; identities: CredentialIdentity[] }> {
    const identities: CredentialIdentity[] = [];
    for (const value of this.values.values()) {
      const identity = recordIdentity(value);
      if (identity) identities.push(identity);
    }
    return { ok: true, identities };
  }
  async read(identity: CredentialIdentity): Promise<ReadResult> {
    if (!isCredentialIdentity(identity)) return { ok: false, reason: 'invalid_identity' };
    const value = this.values.get(credentialIdentityKey(identity));
    return value === undefined ? { ok: true, record: null } : decodeCredentialRecord(identity, value);
  }
  async replace(identity: CredentialIdentity, record: CredentialRecord): Promise<WriteResult> {
    const encoded = encodeCredentialRecord(identity, record);
    if (!encoded.ok) return encoded;
    this.values.set(credentialIdentityKey(identity), encoded.value);
    return { ok: true };
  }
  async remove(identity: CredentialIdentity): Promise<WriteResult> {
    if (!isCredentialIdentity(identity)) return { ok: false, reason: 'invalid_identity' };
    this.values.delete(credentialIdentityKey(identity));
    return { ok: true };
  }
}

export interface OsCredentialRecordStoreOptions {
  kind: 'keychain' | 'secret-service';
  run?: RunCommand;
}

/** #780 deliberately not constructed by chooseVault: this adapter remains inactive until #781. */
export class OsCredentialRecordStore implements CredentialRecordStore {
  private readonly kind: 'keychain' | 'secret-service';
  private readonly run: RunCommand;
  constructor({ kind, run = runCommand }: OsCredentialRecordStoreOptions) { this.kind = kind; this.run = run; }

  async listIdentities(): Promise<{ ok: true; identities: CredentialIdentity[] } | StoreFailure> {
    const result = await this.exec(this.kind === 'keychain' ? ['dump-keychain'] : ['search', '--all', 'service', CREDENTIAL_RECORD_SERVICE]);
    if (!result || (result.code !== 0 && !this.missing(result))) return { ok: false, reason: 'read_failed' };
    const keys = new Set<string>();
    if (this.kind === 'keychain') {
      for (const item of result.stdout.split(/^keychain: /m)) {
        if (!/^class: "genp"$/m.test(item)) continue;
        const service = /^\s*"svce"<blob>="([^"]*)"/m.exec(item)?.[1];
        const key = /^\s*"acct"<blob>="([a-f0-9]{64})"/m.exec(item)?.[1];
        if (service === CREDENTIAL_RECORD_SERVICE && key) keys.add(key);
      }
    } else {
      for (const line of `${result.stdout}\n${result.stderr}`.split('\n')) {
        const key = /^attribute\.account = ([a-f0-9]{64})$/.exec(line.trim())?.[1];
        if (key) keys.add(key);
      }
    }
    const identities: CredentialIdentity[] = [];
    for (const key of keys) {
      const raw = await this.rawReadKey(key);
      if (!raw.ok || raw.value === null) return { ok: false, reason: 'read_failed' };
      const identity = recordIdentity(raw.value);
      if (!identity || this.key(identity) !== key) return { ok: false, reason: 'invalid_record' };
      identities.push(identity);
    }
    return { ok: true, identities };
  }

  async read(identity: CredentialIdentity): Promise<ReadResult> {
    if (!isCredentialIdentity(identity)) return { ok: false, reason: 'invalid_identity' };
    const result = await this.rawRead(identity);
    if (!result.ok) return result;
    return result.value === null ? { ok: true, record: null } : decodeCredentialRecord(identity, result.value);
  }

  async replace(identity: CredentialIdentity, record: CredentialRecord): Promise<WriteResult> {
    const encoded = encodeCredentialRecord(identity, record);
    if (!encoded.ok) return encoded;
    const key = this.key(identity);
    const args = this.kind === 'keychain' ? ['-i'] : ['store', '--label=Ahrena Console GitHub credentials v1', 'service', CREDENTIAL_RECORD_SERVICE, 'account', key];
    const input = this.kind === 'keychain' ? `add-generic-password -U -s "${CREDENTIAL_RECORD_SERVICE}" -a "${key}" -w "${encoded.value}"\n` : encoded.value;
    const written = await this.exec(args, input);
    if (!written || written.code !== 0) return { ok: false, reason: 'write_failed' };
    const verified = await this.rawRead(identity);
    return verified.ok && verified.value === encoded.value ? { ok: true } : { ok: false, reason: 'verification_failed' };
  }

  async remove(identity: CredentialIdentity): Promise<WriteResult> {
    if (!isCredentialIdentity(identity)) return { ok: false, reason: 'invalid_identity' };
    const args = this.kind === 'keychain' ? ['delete-generic-password', '-s', CREDENTIAL_RECORD_SERVICE, '-a', this.key(identity)] : ['clear', 'service', CREDENTIAL_RECORD_SERVICE, 'account', this.key(identity)];
    const result = await this.exec(args);
    return result && (result.code === 0 || this.missing(result)) ? { ok: true } : { ok: false, reason: 'remove_failed' };
  }

  private key(identity: CredentialIdentity): string { return createHash('sha256').update(credentialIdentityKey(identity)).digest('hex'); }
  private missing(result: CommandResult): boolean {
    return this.kind === 'keychain' ? result.code === 44 : result.code === 1 && result.stdout === '' && result.stderr.trim() === '';
  }
  private async rawRead(identity: CredentialIdentity): Promise<{ ok: true; value: string | null } | StoreFailure> {
    return this.rawReadKey(this.key(identity));
  }
  private async rawReadKey(key: string): Promise<{ ok: true; value: string | null } | StoreFailure> {
    const args = this.kind === 'keychain' ? ['find-generic-password', '-s', CREDENTIAL_RECORD_SERVICE, '-a', key, '-w'] : ['lookup', 'service', CREDENTIAL_RECORD_SERVICE, 'account', key];
    const result = await this.exec(args);
    if (!result) return { ok: false, reason: 'read_failed' };
    if (this.missing(result)) return { ok: true, value: null };
    if (result.code !== 0) return { ok: false, reason: 'read_failed' };
    return { ok: true, value: result.stdout.replace(/\r?\n$/, '') };
  }
  private async exec(args: string[], input?: string): Promise<CommandResult | null> {
    try { return await this.run(this.kind === 'keychain' ? '/usr/bin/security' : 'secret-tool', args, { input }); }
    catch {
      // #780 tool errors can contain stdin or stdout; callers receive operation codes only.
      return null;
    }
  }
}

/** #781 Enumeration projects validated identity only; encoded credentials never leave the adapter. */
function recordIdentity(encoded: string): CredentialIdentity | null {
  try {
    if (encoded.length > 16_384 || !/^v1\.[A-Za-z0-9_-]+$/.test(encoded)) return null;
    const value: unknown = JSON.parse(Buffer.from(encoded.slice(3), 'base64url').toString('utf8'));
    if (!value || typeof value !== 'object' || !('identity' in value) || !isCredentialIdentity(value.identity)) return null;
    return decodeCredentialRecord(value.identity, encoded).ok ? value.identity : null;
  } catch { return null; }
}
