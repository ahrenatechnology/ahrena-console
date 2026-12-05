import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseCandidate, discoverRelease } from '../scripts/ai-memory-release.mjs';
import { run, AI_MEMORY_VERSION } from '../scripts/fetch-ai-memory.mjs';
const base = 'https://github.com/akitaonrails/ai-memory/releases/download/v3.7.3/';
function fixture() {
  return { tag_name: 'v3.7.3', draft: false, prerelease: false, body: 'not exported', assets: ['aarch64', 'x86_64'].flatMap(arch => {
    const name = `ai-memory-macos-${arch}.tar.gz`;
    return [{name, browser_download_url: base + name, digest: 'sha256:' + 'a'.repeat(64)}, {name: name + '.sha256', browser_download_url: base + name + '.sha256'}];
  }) };
}
// #774/AC-1 #774/AC-6
test('new stable release produces a non-promoted candidate with both architectures', () => {
  const candidate = releaseCandidate(fixture(), 'v3.5.1');
  assert.equal(candidate.version, 'v3.7.3');
  assert.equal(candidate.status, 'verification-required');
  assert.equal(candidate.assets.length, 2);
  assert.equal(candidate.body, undefined);
  assert.deepEqual(candidate.requiredChecks, ['published-checksums', 'archive-checksums', 'bridge-contract', 'hooks-and-lease', 'migration-and-rollback', 'organization-isolation']);
});
// #774/AC-2
for (const version of ['v3.7.3', 'v3.8.0', 'v4.0.0']) test(`does not downgrade or reselect ${version}`, () => assert.equal(releaseCandidate(fixture(), version), null));
// #774/AC-3
for (const [name, mutate] of [
  ['prerelease', r => {r.prerelease = true;}], ['draft', r => {r.draft = true;}],
  ['invalid version', r => {r.tag_name = 'latest';}],
  ['missing architecture', r => {r.assets.splice(2);}],
  ['duplicate archive', r => {r.assets.push(r.assets[0]);}],
  ['foreign URL', r => {r.assets[0].browser_download_url = 'https://example.org/a';}],
  ['missing digest', r => {delete r.assets[0].digest;}],
  ['invalid digest', r => {r.assets[0].digest = 'sha256:abc';}],
  ['missing checksum', r => {r.assets.splice(1, 1);}],
]) test(`rejects ${name}`, () => {const r = fixture(); mutate(r); assert.throws(() => releaseCandidate(r, 'v3.5.1'));});
// #774/AC-4
test('discovery uses the official metadata endpoint and bounded request', async () => {
  let count = 0;
  const candidate = await discoverRelease('v3.5.1', async (url, options) => {
    count++; assert.equal(url, 'https://api.github.com/repos/akitaonrails/ai-memory/releases/latest');
    assert.ok(options.signal); return {ok: true, json: async () => fixture()};
  });
  assert.equal(count, 1); assert.equal(candidate.version, 'v3.7.3');
});
test('metadata failure does not become an empty successful discovery', async () => {
  await assert.rejects(discoverRelease('v3.5.1', async () => ({ok: false})), /release-discovery-failed/);
});
// #774/AC-5
test('build check mode only reports candidate, never downloads or changes pin', async () => {
  const output = [];
  assert.equal(await run(['--check-release'], {discover: async current => {assert.equal(current, 'v3.5.1'); return releaseCandidate(fixture(), current);}, download: async () => {throw Error('binary download forbidden');}, log: text => output.push(JSON.parse(text))}), 0);
  assert.equal(output[0].candidate.status, 'verification-required');
  assert.equal(AI_MEMORY_VERSION, 'v3.5.1');
});

test('numeric versions compare components rather than strings', () => {
  const r = fixture(); r.tag_name = 'v3.10.0';
  for (const asset of r.assets) asset.browser_download_url = asset.browser_download_url.replace('v3.7.3', 'v3.10.0');
  assert.equal(releaseCandidate(r, 'v3.9.0').version, 'v3.10.0');
});
test('check mode reports no newer candidate explicitly', async () => {
  let output;
  assert.equal(await run(['--check-release'], {discover: async () => null, log: text => {output = JSON.parse(text);}}), 0);
  assert.deepEqual(output, {currentVersion: 'v3.5.1', candidate: null});
});
// #774/AC-7
test('check mode hides provider errors and does not fall through to download', async () => {
  const errors = [];
  assert.equal(await run(['--check-release'], {discover: async () => {throw Error('private upstream body');}, download: async () => assert.fail('unexpected download'), error: text => errors.push(text)}), 1);
  assert.deepEqual(errors, ['ai-memory-release: discovery failed']);
});
