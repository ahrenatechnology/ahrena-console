import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, stat, statfs } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { credentialIdentityKey, isCredentialIdentity, type CredentialIdentity } from './credential-record.ts';

export type CoordinationFailure = 'invalid_identity' | 'unsafe_path' | 'unsupported_filesystem' | 'credential_busy' | 'cancelled' | 'operation_failed' | 'coordination_failed';
export type CoordinationResult<T> = { ok: true; value: T } | { ok: false; reason: CoordinationFailure };
export interface CredentialCoordinator {
  withExclusive<T>(identity: CredentialIdentity, operation: () => Promise<T>, options?: { signal?: AbortSignal; waitMs?: number }): Promise<CoordinationResult<T>>;
}
interface CoordinatorOptions {
  /** #781 Fixture seam only. Production callers must use the OS-user root. */
  root?: string;
  verifyFilesystem?: (directory: string) => Promise<boolean>;
  waitMs?: number;
  retryMs?: number;
  now?: () => number;
  delay?: (milliseconds: number) => Promise<void>;
}
type PathResult = { ok: true; path: string; snapshot: Stats } | { ok: false; reason: CoordinationFailure };

/** #781 No environment override: every installation of this OS user uses the same domain. */
export function credentialCoordinationRoot(): string {
  return join(userInfo().homedir, '.ahrena-console', 'credential-coordination', 'v1');
}

function code(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}
function busy(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'errcode' in error && typeof error.errcode === 'number' && (error.errcode & 255) === 5;
}
function sameFile(left: Stats, right: Stats): boolean { return left.dev === right.dev && left.ino === right.ino; }
function safeOwner(info: Stats, uid: number): boolean { return info.uid === uid || info.uid === 0; }
function safeAncestor(info: Stats, uid: number): boolean {
  // #781 Root-owned sticky temporary directories permit fixtures without allowing a peer to replace their root.
  return info.isDirectory() && safeOwner(info, uid) && ((info.mode & 0o022) === 0 || (info.uid === 0 && (info.mode & 0o1000) !== 0));
}
function privateDirectory(info: Stats, uid: number): boolean { return info.isDirectory() && info.uid === uid && (info.mode & 0o7777) === 0o700; }
function privateFile(info: Stats, uid: number): boolean { return info.isFile() && info.uid === uid && info.nlink === 1 && (info.mode & 0o7777) === 0o600; }

async function ensureDirectory(path: string): Promise<Stats> {
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (code(error) !== 'EEXIST') throw error; }
  return lstat(path);
}
async function validateDirectories(root: string, managedParent: string, uid: number): Promise<boolean> {
  if (!isAbsolute(root) || resolve(root) !== root) return false;
  let current = parse(root).root;
  if (!safeAncestor(await lstat(current), uid)) return false;
  for (const component of root.slice(current.length).split('/')) {
    current = join(current, component);
    const info = await ensureDirectory(current);
    const managed = current === root || current === managedParent;
    if (!(managed ? privateDirectory(info, uid) : safeAncestor(info, uid))) return false;
  }
  return true;
}

/** #781 Bounded, shell-free Darwin metadata command. Neither raw output nor errors leave this adapter. */
function metadata(bin: string, args: string[], input?: string): Promise<string | null> {
  return new Promise((done) => {
    const child = execFile(bin, args, { timeout: 3_000, maxBuffer: 64 * 1024, encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' } }, (error, stdout) => done(error ? null : stdout));
    child.stdin?.on('error', () => undefined); // #781 Exiting before stdin is read is handled by the command result.
    child.stdin?.end(input ?? '');
  });
}
type MetadataRunner = (bin: string, args: string[], input?: string) => Promise<string | null>;
interface FilesystemOptions {
  platform?: NodeJS.Platform;
  run?: MetadataRunner;
  deviceStat?: (path: string) => Promise<{ dev: number; rdev: number }>;
  filesystemType?: (path: string) => Promise<number>;
}
async function darwinFilesystem(directory: string, options: FilesystemOptions): Promise<boolean> {
  const run = options.run ?? metadata;
  const deviceStat = options.deviceStat ?? stat;
  const listing = await run('/bin/df', ['-P', directory]);
  if (listing === null || listing.length > 64 * 1024) return false;
  const rows = listing.trim().split('\n');
  if (!rows || rows.length !== 2) return false;
  const device = rows[1]?.trim().split(/\s+/)[0];
  if (!device || !/^\/dev\/disk[0-9]+(?:s[0-9]+)*$/.test(device)) return false;
  const plist = await run('/usr/sbin/diskutil', ['info', '-plist', device]);
  if (plist === null || plist.length > 64 * 1024) return false;
  const json = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], plist);
  if (json === null || json.length > 64 * 1024) return false;
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null || !('FilesystemType' in parsed) || !('DeviceNode' in parsed)) return false;
  if (parsed.FilesystemType !== 'apfs' || parsed.DeviceNode !== device) return false;
  return (await deviceStat(directory)).dev === (await deviceStat(device)).rdev;
}
export async function verifyCredentialFilesystem(directory: string, options: FilesystemOptions = {}): Promise<boolean> {
  try {
    const platform = options.platform ?? process.platform;
    if (platform === 'darwin') return await darwinFilesystem(directory, options);
    if (platform !== 'linux') return false;
    const type = options.filesystemType ? await options.filesystemType(directory) : (await statfs(directory)).type;
    return [0xef53, 0x58465342, 0x9123683e, 0x01021994].includes(type);
  } catch {
    // #781 Unsupported metadata, malformed output, and unavailable commands all fail closed.
    return false;
  }
}

/** #781 A dedicated SQLite writer transaction holds OS ownership across the awaited callback.
 * The database has no application tables and is never removed, renamed, or reclaimed.
 * SQLite opens by path: hostile replacement by the same OS user is outside ADR0028.
 */
export class SharedCredentialCoordinator implements CredentialCoordinator {
  private readonly root: string;
  private readonly managedParent: string;
  private readonly verifyFilesystem: (directory: string) => Promise<boolean>;
  private readonly waitMs: number;
  private readonly retryMs: number;
  private readonly now: () => number;
  private readonly delay: (milliseconds: number) => Promise<void>;
  private verifiedDevice: number | undefined;
  constructor(options: CoordinatorOptions = {}) {
    this.root = options.root ?? credentialCoordinationRoot();
    this.managedParent = options.root ? this.root : dirname(this.root);
    this.verifyFilesystem = options.verifyFilesystem ?? verifyCredentialFilesystem;
    this.waitMs = bounded(options.waitMs, 5_000, 60_000);
    this.retryMs = bounded(options.retryMs, 25, 1_000);
    this.now = options.now ?? (() => performance.now());
    this.delay = options.delay ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }
  async withExclusive<T>(identity: CredentialIdentity, operation: () => Promise<T>, options: { signal?: AbortSignal; waitMs?: number } = {}): Promise<CoordinationResult<T>> {
    if (!isCredentialIdentity(identity)) return { ok: false, reason: 'invalid_identity' };
    if (options.signal?.aborted) return { ok: false, reason: 'cancelled' };
    const prepared = await this.prepare(identity);
    if (!prepared.ok) return prepared;
    let database: DatabaseSync | undefined;
    try {
      database = new DatabaseSync(prepared.path);
      database.exec('PRAGMA busy_timeout=0');
      const after = await lstat(prepared.path);
      if (!sameFile(prepared.snapshot, after) || !privateFile(after, userInfo().uid)) return { ok: false, reason: 'unsafe_path' };
      const acquired = await this.acquire(database, options);
      if (acquired) return { ok: false, reason: acquired };
      return await runOperation(database, operation);
    } catch {
      return { ok: false, reason: 'coordination_failed' };
    } finally {
      // #781 runOperation closes acquired handles and reports cleanup failures. This covers pre-acquisition exits.
      try { if (database?.isOpen) database.close(); }
      catch { return { ok: false, reason: 'coordination_failed' }; }
    }
  }
  private async prepare(identity: CredentialIdentity): Promise<PathResult> {
    try {
      const uid = userInfo().uid;
      if (!await validateDirectories(this.root, this.managedParent, uid)) return { ok: false, reason: 'unsafe_path' };
      const directory = await lstat(this.root);
      if (this.verifiedDevice !== directory.dev) {
        this.verifiedDevice = undefined;
        if (!await this.verifyFilesystem(this.root)) return { ok: false, reason: 'unsupported_filesystem' };
        this.verifiedDevice = directory.dev;
      }
      const key = createHash('sha256').update(credentialIdentityKey(identity)).digest('hex');
      const path = join(this.root, `${key}.sqlite`);
      const snapshot = await ensureFile(path);
      if (!privateFile(snapshot, uid)) return { ok: false, reason: 'unsafe_path' };
      return { ok: true, path, snapshot };
    } catch {
      return { ok: false, reason: 'unsafe_path' };
    }
  }
  private async acquire(database: DatabaseSync, options: { signal?: AbortSignal; waitMs?: number }): Promise<CoordinationFailure | undefined> {
    const start = this.now();
    const waitMs = bounded(options.waitMs, this.waitMs, 60_000);
    for (;;) {
      if (options.signal?.aborted) return 'cancelled';
      try { database.exec('BEGIN IMMEDIATE'); return undefined; } catch (error) { if (!busy(error)) return 'coordination_failed'; }
      const remaining = waitMs - (this.now() - start);
      if (remaining <= 0) return 'credential_busy';
      await this.delay(Math.min(this.retryMs, remaining));
    }
  }
}
function bounded(value: number | undefined, fallback: number, maximum: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.min(value, maximum) : fallback;
}
async function ensureFile(path: string): Promise<Stats> {
  let handle;
  try { handle = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if (code(error) !== 'EEXIST') throw error;
    handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
  }
  try {
    const snapshot = await handle.stat();
    if (!sameFile(snapshot, await lstat(path))) throw new Error('unsafe_path');
    return snapshot;
  } finally { await handle.close(); }
}
async function runOperation<T>(database: DatabaseSync, operation: () => Promise<T>): Promise<CoordinationResult<T>> {
  let result: CoordinationResult<T>;
  try { result = { ok: true, value: await operation() }; }
  catch { result = { ok: false, reason: 'operation_failed' }; }
  try { database.exec('ROLLBACK'); database.close(); }
  catch { return { ok: false, reason: 'coordination_failed' }; }
  return result;
}
