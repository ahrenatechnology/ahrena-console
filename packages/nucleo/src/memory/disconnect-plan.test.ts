/** The scoped preview is a capability proof, never a permissive version guess (#742). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDisconnectPlan } from './disconnect-plan.ts';
const preview = () => ({ schema_version: 1, action: 'disconnect-profile', agent: 'claude-code', scope: { config_dir: '/fixture/profile' }, status: 'planned', plan_digest: 'a'.repeat(64), operations: [{ path: 'settings.json', kind: 'rewrite' }], completed: [], reason: null, recovery_dir: null });
test('#742 accepts only the supported preview and drops unneeded fields', () => {
  assert.deepEqual(readDisconnectPlan(JSON.stringify(preview()), '/fixture/profile'), { configDir: '/fixture/profile', planDigest: 'a'.repeat(64), status: 'planned', operationCount: 1 });
});
test('#742 refuses unknown capability, mismatched root, traversal, apply output and malformed digest', () => {
  for (const patch of [{ schema_version: 2 }, { action: 'uninstall' }, { scope: { config_dir: '/neighbor' } }, { status: 'applied' }, { completed: ['settings.json'] }, { plan_digest: null }, { operations: [{ path: '../neighbor', kind: 'remove' }] }, { status: 'noop' }]) {
    assert.throws(() => readDisconnectPlan(JSON.stringify({ ...preview(), ...patch }), '/fixture/profile'));
  }
  assert.throws(() => readDisconnectPlan('unknown subcommand', '/fixture/profile'));
});
test('#742 noop requires an empty operation list and a valid digest', () => {
  const result = readDisconnectPlan(JSON.stringify({ ...preview(), status: 'noop', operations: [] }), '/fixture/profile');
  assert.equal(result.status, 'noop');
});
