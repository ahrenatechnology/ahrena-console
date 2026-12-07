// #742: the approved activation wireframe through the existing DOM harness and injected API; no real activation.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { documentoFalso, ElementoFalso, instalarDomFalso, texto } from './fake-dom.ts';
instalarDomFalso();
// @ts-expect-error browser ES module
const { memoryActivation } = await import('../../ui/screens/memory-activation.js');
interface ActivationBody { accountIds: string[]; planDigest: string }
interface QueueJob { id: string; toolId: string; actionId: string; state: string; output?: string[] }
interface HarnessOptions {
  status?: string;
  jobs?: { current: QueueJob | null; queue: QueueJob[]; recent: QueueJob[] };
  readPlan?: (route: string) => unknown;
  write?: (route: string, body: ActivationBody) => Promise<unknown>;
}
const testDocument = Object.assign(documentoFalso, { body: new ElementoFalso('body') });
const A = 'a'.repeat(32), B = 'b'.repeat(32);
const plan = (ids = [A, B], digest = '1234567890abcdef') => ({ actionId: 'activate', planDigest: digest, accounts: [A, B].map((id, i) => ({ id, name: ['Pessoal', 'Projeto Alfa'][i], selected: ids.includes(id), dir: '/never-submit' })), consent: [`Contas selecionadas: ${ids.map(id => id === A ? 'Pessoal' : 'Projeto Alfa').join(', ')}.`], steps: [{ display: ['ai-memory', 'setup', '--yes'], account: 0 }] });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach(fn => fn()); testDocument.body = new ElementoFalso('body'); });
function harness(options: HarnessOptions = {}) {
  testDocument.body = new ElementoFalso('body');
  const abort = new AbortController(); cleanups.push(() => abort.abort());
  const reads: string[] = [], writes: { route: string; body: ActivationBody }[] = [];
  const ctx = { signal: abort.signal, onChange() {}, read: async (route: string) => {
    reads.push(route);
    if (route === '/api/memory/accounts') return { accounts: [] };
    if (route === '/api/memory') return { state: options.status ?? 'stopped' };
    if (route === '/api/tools') return { jobs: options.jobs ?? { current: null, queue: [], recent: [] } };
    if (options.readPlan) return options.readPlan(route);
    const ids = new URL(route, 'http://localhost').searchParams.get('accountIds');
    return { plan: plan(ids === null ? [A, B] : ids.split(',')) };
  }, write: async (route: string, body: ActivationBody) => { writes.push({ route, body }); return options.write ? options.write(route, body) : { job: { id: 'j1', toolId: 'ai-memory', actionId: 'activate', state: 'queued' } }; } };
  const card = memoryActivation(ctx); testDocument.body.append(card);
  const find = (selector: string) => testDocument.body.querySelector(selector) as ElementoFalso;
  return { card, reads, writes, find, abort, open: async () => { await tick(); find('[data-memory-open]').click(); await tick(); } };
}
function choose(h: ReturnType<typeof harness>, id: string, checked: boolean) { const node = h.find(`[data-account-id="${id}"]`); Object.assign(node, { checked }); node.dispatchEvent({ type: 'change', target: node }); }
test('opens all registry accounts and sends only selected IDs and the displayed digest', async () => {
  const h = harness(); await h.open();
  assert.equal(h.find(`[data-account-id="${A}"]`).hasAttribute('checked'), true);
  choose(h, B, false); await tick();
  assert.match(texto(h.find('[data-memory-consent]')), /Pessoal/);
  assert.doesNotMatch(texto(h.find('[data-memory-consent]')), /Projeto Alfa/);
  h.find('[data-memory-confirm]').click(); await tick();
  assert.deepEqual(h.writes, [{ route: '/api/memory/actions/activate', body: { accountIds: [A], planDigest: '1234567890abcdef' } }]);
  assert.match(texto(h.card), /fila/);
});
test('empty selection disables confirmation without requesting an empty plan', async () => {
  const h = harness(); await h.open(); choose(h, A, false); choose(h, B, false); await tick();
  assert.equal(h.find('[data-memory-confirm]').hasAttribute('disabled'), true);
  assert.match(texto(h.find('[role="dialog"]')), /pelo menos uma conta/);
  h.find('[data-memory-confirm]').click(); assert.equal(h.writes.length, 0);
  assert.equal(h.reads.some(r => r.endsWith('accountIds=')), false);
});
test('a late plan cannot replace the newer selection or enable an empty selection', async () => {
  let resolve: (v: unknown) => void = () => {};
  const h = harness({ readPlan: (route: string) => route.includes('accountIds') ? new Promise(r => { resolve = r; }) : { plan: plan() } });
  await h.open(); choose(h, B, false); choose(h, A, false);
  resolve({ plan: plan([A]) }); await tick();
  assert.equal(h.find('[data-memory-confirm]').hasAttribute('disabled'), true);
});
test('a stale digest displays the replacement consent and waits for another explicit confirmation', async () => {
  const h = harness({ write: async () => { throw { status: 409, body: { reason: 'stale-plan', plan: plan([A], 'fedcba0987654321') } }; } });
  await h.open(); h.find('[data-memory-confirm]').click(); await tick();
  assert.equal(h.writes.length, 1); assert.match(texto(h.find('[role="dialog"]')), /plano mudou/);
  h.find('[data-memory-confirm]').click(); await tick();
  assert.deepEqual(h.writes[1].body, { accountIds: [A], planDigest: 'fedcba0987654321' });
});
test('plan failure offers retry, preserving the selection', async () => {
  let fail = true;
  const h = harness({ readPlan: (route: string) => { if (route.includes('accountIds') && fail) throw new Error('offline'); return { plan: plan(route.includes('accountIds') ? [A] : [A, B]) }; } });
  await h.open(); choose(h, B, false); await tick();
  assert.equal(h.find('[data-memory-confirm]').hasAttribute('disabled'), true);
  fail = false; h.find('[data-memory-retry]').click(); await tick();
  assert.equal(h.find('[data-memory-confirm]').hasAttribute('disabled'), false);
  assert.equal(h.find(`[data-account-id="${B}"]`).hasAttribute('checked'), false);
});
test('no registry accounts has an update action and no confirmation', async () => {
  const h = harness({ readPlan: () => { throw { body: { reason: 'no-accounts', error: 'Nenhuma conta encontrada.' } }; } });
  await h.open(); assert.match(texto(h.find('[role="dialog"]')), /Nenhuma conta/);
  assert.equal(h.find('[data-memory-confirm]').hasAttribute('disabled'), true);
});
test('running and unavailable states never offer activation or a per-account uninstall', async () => {
  for (const status of ['running', 'unavailable']) { const h = harness({ status }); await tick(); assert.equal(h.find('[data-memory-open]'), null); assert.match(texto(h.card), /não confirma uma ligação/); assert.equal(h.writes.length, 0); h.abort.abort(); h.card.remove(); }
});
test('closing and reopening ignores the old request; closing restores focus', async () => {
  let resolve: (v: unknown) => void = () => {}; let n = 0;
  const h = harness({ readPlan: () => ++n === 1 ? new Promise(r => { resolve = r; }) : { plan: plan([B]) } });
  await h.open(); h.find('[data-memory-close]').click();
  assert.equal(documentoFalso.activeElement, h.find('[data-memory-open]'));
  h.find('[data-memory-open]').click(); await tick(); resolve({ plan: plan([A]) }); await tick();
  assert.equal(h.find(`[data-account-id="${B}"]`).hasAttribute('checked'), true);
  assert.equal(h.find(`[data-account-id="${A}"]`).hasAttribute('checked'), false);
});
test('job failure and success come from the queue instead of the accepted POST', async () => {
  const job = { id: 'j1', toolId: 'ai-memory', actionId: 'activate', state: 'failed', output: ['Falhou no passo 2.'] };
  const h = harness({ jobs: { current: null, queue: [], recent: [job] } }); await h.open(); h.find('[data-memory-confirm]').click(); await tick(); await tick();
  assert.match(texto(h.card), /Falhou/); assert.doesNotMatch(texto(h.card), /Ativação concluída/);
});
test('a lost POST response never offers an automatic or immediate retry as if nothing ran', async () => {
  const h = harness({ write: async () => { throw { status: 0, timedOut: true }; } }); await h.open(); h.find('[data-memory-confirm]').click(); await tick();
  assert.equal(h.writes.length, 1); assert.equal(h.find('[data-memory-open]'), null);
  assert.match(texto(h.card), /pode estar em andamento/); assert.doesNotMatch(texto(h.card), /Nada foi ativado/);
});
test('closing while a POST is pending cannot offer a second activation', async () => {
  let resolve: (v: unknown) => void = () => {};
  const h = harness({ write: () => new Promise(r => { resolve = r; }) }); await h.open(); h.find('[data-memory-confirm]').click(); h.find('[data-memory-close]').click();
  assert.equal(h.find('[data-memory-open]'), null);
  resolve({ job: { id: 'j1', toolId: 'ai-memory', actionId: 'activate', state: 'queued' } }); await tick(); assert.equal(h.writes.length, 1);
});
test('timed-out queue jobs terminate tracking without reporting success', async () => {
  const h = harness({ jobs: { current: null, queue: [], recent: [{ id: 'j1', toolId: 'ai-memory', actionId: 'activate', state: 'timed-out' }] } }); await h.open(); h.find('[data-memory-confirm]').click(); await tick(); await tick();
  assert.match(texto(h.card), /tempo limite/); assert.equal(h.find('[data-memory-open]') !== null, true);
});
test('Escape closes and Tab wraps inside the dialog', async () => {
  const h = harness(); await h.open(); const last = h.find('[data-memory-confirm]'); last.focus(); let prevented = false;
  documentoFalso.dispatchEvent({ type: 'keydown', key: 'Tab', preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(documentoFalso.activeElement, h.find(`[data-account-id="${A}"]`));
  documentoFalso.dispatchEvent({ type: 'keydown', key: 'Escape' }); assert.equal(h.find('[role="dialog"]'), null);
});
test('invalid plan fields cannot enable confirmation and HTML in account labels is inert text', async () => {
  const h = harness({ readPlan: () => ({ plan: { ...plan(), planDigest: 'bad' } }) }); await h.open(); assert.equal(h.find('[data-memory-confirm]').hasAttribute('disabled'), true);
  h.abort.abort(); h.card.remove();
  const safe = plan(); safe.accounts[0].name = '<img src=x onerror=alert(1)>';
  const h2 = harness({ readPlan: () => ({ plan: safe }) }); await h2.open(); assert.match(texto(h2.find('[role="dialog"]')), /<img/); assert.equal(h2.find('img'), null);
});
test('Agent Config memory tab mounts the activation card alongside native memory without changing navigation', async () => {
  Object.assign(globalThis, { location: { search: '?tab=memory', pathname: '/ui/agent-config' } });
  const css = new ElementoFalso('link'); css.setAttribute('data-screen', 'agent-config'); documentoFalso.head.append(css); cleanups.push(() => css.remove());
  const abort = new AbortController(); cleanups.push(() => abort.abort());
  const area = new ElementoFalso('main');
  // @ts-expect-error browser ES module
  const { mount } = await import('../../ui/screens/agent-config.js');
  await mount(area, { signal: abort.signal, title() {}, onRestart() {}, onChange() {}, read: async (route: string) => route === '/api/memory' ? { state: 'stopped' } : { projects: [], project: null, memory: [{ name: 'MEMORY.md', kind: 'auto', scope: 'user', path: '/fixture/MEMORY.md' }], summary: { memory: { total: 1, user: 1, project: 0 } } } });
  await tick(); assert.match(texto(area), /Memória entre sessões/); assert.match(texto(area), /MEMORY.md/);
  assert.ok(area.querySelector('[data-memory-open]')); assert.equal(globalThis.location.pathname, '/ui/agent-config');
});
test('only success of the exact accepted job reports completed activation', async () => {
  const h = harness({ jobs: { current: null, queue: [], recent: [{ id: 'j1', toolId: 'ai-memory', actionId: 'activate', state: 'succeeded' }] } }); await h.open(); h.find('[data-memory-confirm]').click(); await tick(); await tick();
  assert.match(texto(h.card), /Ativação concluída/);
});

test('initial heading focus traps backward and forward Tab, then cycles between boundary controls', async () => {
  const h = harness(); await h.open();
  const heading = h.find('#memory-activation-title'), first = h.find(`[data-account-id="${A}"]`), last = h.find('[data-memory-confirm]');
  assert.equal(documentoFalso.activeElement, heading);
  const pressTab = (shiftKey: boolean) => {
    let prevented = false;
    documentoFalso.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  };
  pressTab(true); assert.equal(documentoFalso.activeElement, last);
  pressTab(false); assert.equal(documentoFalso.activeElement, first);
  pressTab(true); assert.equal(documentoFalso.activeElement, last);
  heading.focus(); pressTab(false); assert.equal(documentoFalso.activeElement, first);
});
