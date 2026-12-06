import { isGithubLogin } from '../login.ts';

export interface CredentialIdentity {
  apiBase: string;
  oauthBase: string;
  clientId: string;
  account: string;
}

/** #780 inactive storage contract; no caller may serve or rotate it until #781 supplies coordination. */
export interface CredentialRecord {
  version: 1;
  identity: CredentialIdentity;
  revision: number;
  updatedAt: string;
  origin: 'device-flow';
  accessToken: string;
  scopes: string[];
  refresh?: { token: string; accessExpiresAt: string; expiresAt: string };
}

export type RecordFailure = { ok: false; reason: 'invalid_identity' | 'invalid_record' | 'identity_mismatch' };
const MAX_ENCODED = 16_384;
const TOKEN = /^[A-Za-z0-9_.-]{1,255}$/;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

/** #780 canonical HTTPS bases prevent ambiguous host/client credential binding. */
function base(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.href.replace(/\/$/, '') === value;
  } catch {
    // #780 malformed endpoint text is a validation failure, never an error response body.
    return false;
  }
}

export function isCredentialIdentity(value: unknown): value is CredentialIdentity {
  return object(value) && keys(value, ['apiBase', 'oauthBase', 'clientId', 'account']) && base(value.apiBase) && base(value.oauthBase)
    && typeof value.clientId === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(value.clientId)
    && isGithubLogin(value.account) && value.account === value.account.toLowerCase();
}

export function credentialIdentityKey(identity: CredentialIdentity): string {
  return JSON.stringify([identity.apiBase, identity.oauthBase, identity.clientId, identity.account]);
}

function instant(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time >= 0 && new Date(time).toISOString() === value;
}

function validRecord(value: unknown): value is CredentialRecord {
  if (!object(value) || !keys(value, ['version', 'identity', 'revision', 'updatedAt', 'origin', 'accessToken', 'scopes', 'refresh'])) return false;
  if (value.version !== 1 || !isCredentialIdentity(value.identity) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 || !instant(value.updatedAt) || value.origin !== 'device-flow') return false;
  if (typeof value.accessToken !== 'string' || !TOKEN.test(value.accessToken) || !Array.isArray(value.scopes) || value.scopes.length > 64 || !value.scopes.every((s) => typeof s === 'string' && /^[A-Za-z0-9:_-]{1,100}$/.test(s))) return false;
  if (!('refresh' in value)) return true;
  const r = value.refresh;
  return object(r) && keys(r, ['token', 'accessExpiresAt', 'expiresAt']) && typeof r.token === 'string' && TOKEN.test(r.token)
    && instant(r.accessExpiresAt) && instant(r.expiresAt) && r.accessExpiresAt >= value.updatedAt && r.expiresAt >= r.accessExpiresAt;
}

/** #780 allowlisted serialization is encoding, not encryption; the OS vault owns secrecy. */
export function encodeCredentialRecord(identity: CredentialIdentity, value: unknown): { ok: true; value: string } | RecordFailure {
  if (!isCredentialIdentity(identity)) return { ok: false, reason: 'invalid_identity' };
  if (!validRecord(value)) return { ok: false, reason: 'invalid_record' };
  if (credentialIdentityKey(identity) !== credentialIdentityKey(value.identity)) return { ok: false, reason: 'identity_mismatch' };
  const record: CredentialRecord = {
    version: 1, identity: { apiBase: identity.apiBase, oauthBase: identity.oauthBase, clientId: identity.clientId, account: identity.account },
    revision: value.revision, updatedAt: value.updatedAt, origin: 'device-flow', accessToken: value.accessToken, scopes: [...value.scopes],
    ...(value.refresh ? { refresh: { token: value.refresh.token, accessExpiresAt: value.refresh.accessExpiresAt, expiresAt: value.refresh.expiresAt } } : {}),
  };
  const encoded = `v1.${Buffer.from(JSON.stringify(record)).toString('base64url')}`;
  return encoded.length <= MAX_ENCODED ? { ok: true, value: encoded } : { ok: false, reason: 'invalid_record' };
}

export function decodeCredentialRecord(identity: CredentialIdentity, encoded: string): { ok: true; record: CredentialRecord } | RecordFailure {
  if (!isCredentialIdentity(identity)) return { ok: false, reason: 'invalid_identity' };
  if (encoded.length > MAX_ENCODED || !/^v1\.[A-Za-z0-9_-]+$/.test(encoded)) return { ok: false, reason: 'invalid_record' };
  try {
    const bytes = Buffer.from(encoded.slice(3), 'base64url');
    if (bytes.length > 12_288 || bytes.toString('base64url') !== encoded.slice(3)) return { ok: false, reason: 'invalid_record' };
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!validRecord(value)) return { ok: false, reason: 'invalid_record' };
    if (credentialIdentityKey(identity) !== credentialIdentityKey(value.identity)) return { ok: false, reason: 'identity_mismatch' };
    return { ok: true, record: value };
  } catch {
    // #780 decoded data and parser errors may contain credentials; return only the stable code.
    return { ok: false, reason: 'invalid_record' };
  }
}
