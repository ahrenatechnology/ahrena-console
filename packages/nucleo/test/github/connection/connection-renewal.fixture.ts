// #781 synthetic OS-vault executor shared by child-process acceptance fixtures. Never production storage.
import { mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { OsCredentialRecordStore, CREDENTIAL_RECORD_SERVICE } from '../../../src/github/connection/credential-record-store.ts';
import { SharedCredentialCoordinator } from '../../../src/github/connection/credential-coordinator.ts';
import { GithubConnection } from '../../../src/github/connection/connection.ts';
import { MemoryVault } from '../../../src/github/connection/vault.ts';
import { MemoryInstallationSettings } from '../../../src/settings/installation-settings.ts';
import { GITHUB_OAUTH_CLIENT_ID } from '../../../src/github/connection/device-flow.ts';
import type { CredentialIdentity } from '../../../src/github/connection/credential-record.ts';

export const FIXTURE_NOW = Date.parse('2026-12-06T12:00:00.000Z');
export const FIXTURE_IDENTITY: CredentialIdentity = { apiBase: 'https://api.github.com', oauthBase: 'https://github.com', clientId: GITHUB_OAUTH_CLIENT_ID, account: 'fixture-user' };
export const OLD_ACCESS = 'gho_runtime_old_sentinel';
export const NEW_ACCESS = 'gho_runtime_new_sentinel';
export const OLD_REFRESH = 'ghr_runtime_old_sentinel';
export const NEW_REFRESH = 'ghr_runtime_new_sentinel';

export function fixtureStore(root: string, kind: 'keychain' | 'secret-service' = 'secret-service'): OsCredentialRecordStore {
  return new OsCredentialRecordStore({ kind, run: async (_bin, args, options) => {
    const directory = join(root, 'synthetic-vault');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const key = args[args.indexOf(kind === 'keychain' ? '-a' : 'account') + 1];
    const success = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'store' || args[0] === '-i') {
      const actualKey = args[0] === '-i' ? /-a "([a-f0-9]+)"/.exec(options?.input ?? '')?.[1] : key;
      const value = args[0] === '-i' ? /-w "([^"]+)"/.exec(options?.input ?? '')?.[1] : options?.input;
      if (!actualKey || !value) return { code: 2, stdout: '', stderr: '' };
      await writeFile(join(directory, actualKey), value, { mode: 0o600 });
      return success();
    }
    if (args[0] === 'search' || args[0] === 'dump-keychain') {
      const keys = await readdir(directory);
      return success(keys.map((k) => kind === 'keychain' ? `keychain: fixture\nclass: "genp"\n    "svce"<blob>="${CREDENTIAL_RECORD_SERVICE}"\n    "acct"<blob>="${k}"` : `attribute.account = ${k}`).join('\n'));
    }
    if (args[0] === 'clear' || args[0] === 'delete-generic-password') { await rm(join(directory, key), { force: true }); return success(); }
    try { return success(await readFile(join(directory, key), 'utf8')); }
    catch { return { code: kind === 'keychain' ? 44 : 1, stdout: '', stderr: '' }; }
  } });
}

export function fixtureConnection(root: string, options: { onRefresh?: () => Promise<void>; store?: OsCredentialRecordStore; legacy?: MemoryVault; settings?: MemoryInstallationSettings; logs?: string[]; noRefresh?: boolean; timers?: (() => void)[]; userLogin?: (token: string) => string } = {}): { connection: GithubConnection; store: OsCredentialRecordStore; settings: MemoryInstallationSettings } {
  const store = options.store ?? fixtureStore(root);
  const settings = options.settings ?? new MemoryInstallationSettings();
  settings.set('github.login', FIXTURE_IDENTITY.account);
  const connection = new GithubConnection({
    vault: options.legacy ?? new MemoryVault(), recordStore: store, coordinator: new SharedCredentialCoordinator({ root: join(root, 'locks') }), settings,
    now: () => FIXTURE_NOW, ...(options.timers ? { setTimer: (fn: () => void) => { options.timers!.push(fn); return fn; }, clearTimer: () => undefined } : {}), env: { NODE_TEST_CONTEXT: 'fixture' }, ghInstalled: () => false, log: (line) => options.logs?.push(line),
    fetch: async (url, init) => {
      if (String(url).endsWith('/login/device/code')) return Response.json({ device_code: 'fixture-device', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
      if (String(url).endsWith('/login/oauth/access_token')) {
        if (new URLSearchParams(String(init?.body)).get('grant_type') !== 'refresh_token' && options.noRefresh) return Response.json({ access_token: NEW_ACCESS, scope: 'repo,read:org,project' });
        await options.onRefresh?.();
        return Response.json({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, scope: 'repo,read:org,project', expires_in: 28800, refresh_token_expires_in: 15897600 });
      }
      if (String(url).endsWith('/user')) return Response.json({ login: options.userLogin?.(new Headers(init?.headers).get('authorization')?.replace(/^bearer /, '') ?? '') ?? FIXTURE_IDENTITY.account }, { headers: { 'x-oauth-scopes': 'repo,read:org,project' } });
      return Response.json([]);
    },
  });
  return { connection, store, settings };
}

if (process.argv[2] === 'child') {
  const keepAlive = setInterval(() => undefined, 1000);
  const root = process.argv[3];
  const checkpoint = process.argv[4];
  const store = fixtureStore(root);
  const replace = store.replace.bind(store);
  store.replace = async (identity, record) => {
    if (checkpoint === 'before-ready' && record.accessToken === NEW_ACCESS) { process.send?.({ checkpoint }); await new Promise(() => undefined); }
    const result = await replace(identity, record);
    if (checkpoint === 'after-ready' && record.accessToken === NEW_ACCESS) { process.send?.({ checkpoint }); await new Promise(() => undefined); }
    if (checkpoint === 'after-intent' && record.lifecycle?.kind === 'rotation-pending') { process.send?.({ checkpoint }); await new Promise(() => undefined); }
    return result;
  };
  const { connection } = fixtureConnection(root, { store, onRefresh: async () => {
    process.send?.({ refresh: true });
    if (checkpoint === 'during-post') { process.send?.({ checkpoint }); await new Promise(() => undefined); }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } });
  try { const token = await connection.token(); process.send?.({ ready: token === NEW_ACCESS }); }
  catch { process.send?.({ unavailable: true }); }
  await connection.idle(); connection.close(); clearInterval(keepAlive); process.disconnect?.();
}
