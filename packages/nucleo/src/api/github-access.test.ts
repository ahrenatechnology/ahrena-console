import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferredGithubAccess } from './github-access.ts';
import { GithubConnection, GithubNotConnectedError, MemoryVault } from '../github/connection/index.ts';
import { GithubGraphqlSource, type GithubAccess } from '../github/github-source.ts';
import { MemoryInstallationSettings } from '../settings/installation-settings.ts';
import { createFakeGithub, DEMO_GITHUB_DATA } from '../simulator/fake-github.ts';

test('#636 work reads use the watched transport and stop after a rejected credential', async () => {
  const token = 'gho_synthetic_636';
  const gh = createFakeGithub(DEMO_GITHUB_DATA, { auth: { clientId: 'test-client-id', token, login: 'dev-sintetico', scopes: ['repo', 'read:org', 'project'] } });
  const connection = new GithubConnection({ vault: new MemoryVault({ 'dev-sintetico': token }), settings: new MemoryInstallationSettings(), clientId: 'test-client-id', fetch: gh.fetch, apiUrl: 'http://fake-api.test', env: {}, ghInstalled: () => false });
  let access: GithubAccess | null = null;
  const source = new GithubGraphqlSource(deferredGithubAccess(() => access));
  await assert.rejects(source.issue('exemplo-labs/vitrine-demo#1'), GithubNotConnectedError);
  assert.equal(await connection.connected(), true);
  let reads = 0;
  access = { token: () => connection.token(), fetch: connection.watchRejections(async () => { reads++; return Response.json({ message: 'Bad credentials' }, { status: 401 }); }), credentialRefused: () => connection.credentialRefused() };
  await assert.rejects(source.issue('exemplo-labs/vitrine-demo#1'));
  assert.equal(connection.credentialRefused(), true);
  assert.equal(await connection.connected(), false);
  for (let cycle = 0; cycle < 3; cycle++) {
    await assert.rejects(source.issue('exemplo-labs/vitrine-demo#1'), GithubNotConnectedError);
  }
  assert.equal(reads, 1, 'later work reads cannot reach GitHub after rejection');
});
