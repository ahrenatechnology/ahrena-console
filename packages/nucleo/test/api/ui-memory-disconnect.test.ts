/** Scoped disconnect UI uses fixture transport only (#742). */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { documentoFalso, ElementoFalso, instalarDomFalso, texto } from './fake-dom.ts';
instalarDomFalso();
// @ts-expect-error browser ES module
const { memoryDisconnect } = await import('../../ui/screens/memory-disconnect.js');
const doc = Object.assign(documentoFalso, { body: new ElementoFalso('body') });
const ID = 'a'.repeat(32), DIGEST = '1234567890abcdef';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach(fn => fn()); doc.body = new ElementoFalso('body'); });
const plan = (status = 'planned', digest = DIGEST) => ({ plan: { actionId: 'deactivate', planDigest: digest, disconnect: { account: { id: ID, name: 'Perfil Alfa' }, status }, notices: ['Dados preservados.', 'Sessões abertas podem manter acesso.'] } });
interface Body { accountIds: string[]; planDigest: string }
interface Options { readPlan?: () => Promise<unknown>; write?: () => Promise<unknown>; state?: string }
function harness(options: Options = {}) {
  doc.body = new ElementoFalso('body');
  const abort = new AbortController(); cleanups.push(() => abort.abort());
  const writes: { route: string; body: Body }[] = [];
  const ctx = { signal: abort.signal, onChange() {}, read: async (route: string) => {
    if (route === '/api/memory/accounts') return { accounts: [{ id: ID, name: 'Perfil Alfa' }] };
    if (route === '/api/tools') return { jobs: { recent: [{ id: 'job1', actionId: 'deactivate', toolId: 'ai-memory', state: options.state ?? 'queued' }] } };
    return options.readPlan ? options.readPlan() : plan();
  }, write: async (route: string, body: Body) => { writes.push({ route, body }); return options.write ? options.write() : { job: { id: 'job1' } }; } };
  const root = memoryDisconnect(ctx); doc.body.append(root);
  const find = (selector: string) => doc.body.querySelector(selector) as ElementoFalso;
  return { root, writes, find, open: async () => { await tick(); find(`[data-disconnect-id="${ID}"]`).click(); await tick(); } };
}
test('#742 registry is not connectivity; confirmation sends exactly the selected opaque ID and digest', async () => {
  const h = harness(); await h.open();
  assert.match(texto(h.root), /não confirma uma ligação/);
  h.find('[data-disconnect-confirm]').click(); await tick();
  assert.deepEqual(h.writes, [{ route: '/api/memory/actions/deactivate', body: { accountIds: [ID], planDigest: DIGEST } }]);
  assert.match(texto(h.root), /fila/); assert.doesNotMatch(texto(h.root), /concluído/);
});
test('#742 unsupported CLI and noop never enable confirmation', async () => {
  for (const readPlan of [async () => { throw { status: 409 }; }, async () => plan('noop'), async () => ({ plan: {} })]) {
    const h = harness({ readPlan }); await h.open();
    assert.equal(h.find('[data-disconnect-confirm]').hasAttribute('disabled'), true);
    h.find('[data-disconnect-confirm]').click(); assert.equal(h.writes.length, 0);
    cleanups.splice(0).forEach(fn => fn());
  }
});
test('#742 stale plan requires a new explicit confirmation', async () => {
  const h = harness({ write: async () => { throw { status: 409, body: { reason: 'stale-plan', plan: plan('planned', 'fedcba0987654321').plan } }; } });
  await h.open(); h.find('[data-disconnect-confirm]').click(); await tick();
  assert.match(texto(h.find('[role="dialog"]')), /plano mudou/);
  assert.equal(h.writes.length, 1);
  h.find('[data-disconnect-confirm]').click(); await tick();
  assert.equal(h.writes[1]!.body.planDigest, 'fedcba0987654321');
});
test('#742 uncertain POST blocks resend; failed jobs describe partial state rather than success', async () => {
  const h = harness({ write: async () => { throw new Error('lost response'); } });
  await h.open(); h.find('[data-disconnect-confirm]').click(); await tick();
  assert.match(texto(h.root), /pode ter sido recebido/);
  assert.equal(h.find(`[data-disconnect-id="${ID}"]`).hasAttribute('disabled'), true);
  cleanups.splice(0).forEach(fn => fn());
  const failed = harness({ state: 'failed' }); await failed.open(); failed.find('[data-disconnect-confirm]').click(); await tick();
  assert.match(texto(failed.root), /mudanças parciais/); assert.doesNotMatch(texto(failed.root), /concluído/);
});
test('#742 success is read from the exact job and does not revoke existing sessions', async () => {
  const h = harness({ state: 'succeeded' }); await h.open(); h.find('[data-disconnect-confirm]').click(); await tick();
  assert.match(texto(h.root), /concluído para novas sessões/); assert.match(texto(h.root), /sessões abertas podem manter acesso/);
});
