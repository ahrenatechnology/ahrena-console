// #774: Read-only release discovery. A candidate is never permission to install or run it.
const RELEASE_API = 'https://api.github.com/repos/akitaonrails/ai-memory/releases/latest';
const ARCHES = ['aarch64', 'x86_64'];
function versionParts(value) {
  if (typeof value !== 'string' || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) throw new Error('invalid-release-version');
  return value.slice(1).split('.').map(BigInt);
}
export function releaseCandidate(release, currentVersion) {
  const current = versionParts(currentVersion);
  const next = versionParts(release?.tag_name);
  if (release.draft !== false || release.prerelease !== false) throw new Error('unstable-release');
  const difference = next.findIndex((part, i) => part !== current[i]);
  if (difference === -1 || next[difference] < current[difference]) return null;
  const version = release.tag_name;
  if (!Array.isArray(release.assets)) throw new Error('invalid-release-assets');
  const assets = ARCHES.map(arch => {
    const name = `ai-memory-macos-${arch}.tar.gz`;
    const url = `https://github.com/akitaonrails/ai-memory/releases/download/${version}/${name}`;
    const matches = release.assets.filter(asset => asset?.name === name);
    const checksums = release.assets.filter(asset => asset?.name === `${name}.sha256`);
    if (matches.length !== 1 || checksums.length !== 1) throw new Error('incomplete-release-assets');
    const archive = matches[0];
    if (archive.browser_download_url !== url || checksums[0].browser_download_url !== `${url}.sha256`) throw new Error('unexpected-release-source');
    if (typeof archive.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(archive.digest)) throw new Error('missing-release-digest');
    return { arch, url, checksumUrl: `${url}.sha256`, expectedSha256: archive.digest.slice(7) };
  });
  return { version, status: 'verification-required', assets,
    requiredChecks: ['published-checksums', 'archive-checksums', 'bridge-contract', 'hooks-and-lease', 'migration-and-rollback', 'organization-isolation'] };
}
export async function discoverRelease(currentVersion, request = fetch) {
  const response = await request(RELEASE_API, {signal: AbortSignal.timeout(15_000), headers: {Accept: 'application/vnd.github+json'}});
  if (!response.ok) throw new Error('release-discovery-failed');
  return releaseCandidate(await response.json(), currentVersion);
}
