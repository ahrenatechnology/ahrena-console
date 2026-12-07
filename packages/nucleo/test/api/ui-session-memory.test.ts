import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instalarDomFalso, texto, ElementoFalso } from './fake-dom.ts';
instalarDomFalso();
// @ts-expect-error browser module, plain JavaScript
const { acceptedContextView, createAcceptedContextPanel } = await import('../../ui/screens/session-memory.js');
const receipt = (extra = {}) => ({ handoff_id: 'synthetic-handoff', from_session_id: 'synthetic-origin', accepted_by_session: 'synthetic-destination', state: 'accepted', accepted_at: '2026-12-06T12:30:00.000Z', evidence: 'ai-memory', ...extra });
const draw = (data: unknown) => acceptedContextView(data) as ElementoFalso;
test('#737/AC-2 receipt renders metadata and distinguishes context from completion', () => {
  const root = draw({ status: 'available', complete: true, receipts: [receipt({ summary: 'PRIVATE_BODY', owner_user: 'PRIVATE_OWNER' })] });
  const text = texto(root);
  for (const value of ['Contexto aceito', 'synthetic-origin', 'synthetic-handoff', 'synthetic-destination', 'AI Memory', 'Continuação em nova sessão']) assert.ok(text.includes(value), value);
  assert.ok(text.includes('não comprova a conclusão do trabalho'));
  assert.ok(!text.includes('PRIVATE_'));
  assert.equal(root.querySelector('time')?.getAttribute('datetime'), '2026-12-06T12:30:00.000Z');
  assert.equal(root.getAttribute('aria-label'), 'Contexto aceito');
});
test('#737/AC-2 same-session and unknown origins never claim a new native session', () => {
  for (const source of ['synthetic-destination', null]) {
    const text = texto(draw({ status: 'available', complete: true, receipts: [receipt({ from_session_id: source })] }));
    assert.ok(!text.includes('Continuação em nova sessão'));
    assert.ok(!text.includes('migrada'));
  }
});
test('#737/AC-2 empty, incomplete, unsupported and failed histories stay distinct', () => {
  assert.ok(texto(draw({ status: 'available', complete: true, receipts: [] })).includes('Nenhum recibo de aceite registrado para esta sessão'));
  const partial = texto(draw({ status: 'available', complete: false, receipts: [] }));
  assert.ok(partial.includes('Histórico parcial'));
  assert.ok(!partial.includes('Nenhum contexto'));
  assert.equal(draw({ status: 'unsupported' }).hidden, true);
  const failed = texto(draw({ status: 'failed', error: 'SECRET_UPSTREAM_FAILURE', receipts: [receipt()] }));
  assert.ok(failed.includes('Não foi possível consultar'));
  assert.ok(!failed.includes('SECRET_'));
  assert.ok(!failed.includes('synthetic-handoff'));
  assert.ok(texto(draw({ status: 'loading' })).includes('Consultando'));
});
test('#737/AC-2 identifiers are text, not HTML or inferred native-session navigation', () => {
  const root = draw({ status: 'available', complete: true, receipts: [receipt({ handoff_id: '<img src=x onerror=alert(1)>' })] });
  assert.ok(texto(root).includes('<img src=x onerror=alert(1)>'));
  assert.equal(root.querySelectorAll('img').length, 0);
  assert.equal(root.querySelectorAll('a').length, 0);
});

test('#737/AC-2 local detail reads the receipt route and never infers a project from cwd', async () => {
  const paths: string[] = [];
  const panel = createAcceptedContextPanel({ read: async (path: string) => { paths.push(path); return { status: 'available', complete: true, receipts: [receipt()] }; } }, { sessionId: 'console:synthetic' });
  await panel.refresh();
  assert.deepEqual(paths, ['/api/memory/sessions/console%3Asynthetic/receipts']);
  assert.ok(texto(panel.node).includes('synthetic-handoff'));
});
test('#737/AC-2 remote views and aborted screens never query local memory', async () => {
  let reads = 0;
  const read = async () => { reads++; return { status: 'unsupported' }; };
  await createAcceptedContextPanel({ read }, { sessionId: 'synthetic', remote: true }).refresh();
  await createAcceptedContextPanel({ read, signal: AbortSignal.abort() }, { sessionId: 'synthetic' }).refresh();
  assert.equal(reads, 0);
});
test('#737/AC-2 read failure drops old receipts and exposes no upstream error', async () => {
  let failed = false;
  const panel = createAcceptedContextPanel({ read: async () => { if (failed) throw new Error('PRIVATE_UPSTREAM'); return { status: 'available', complete: true, receipts: [receipt()] }; } }, { sessionId: 'synthetic' });
  await panel.refresh();
  failed = true;
  await panel.refresh();
  assert.ok(texto(panel.node).includes('Não foi possível consultar'));
  assert.ok(!texto(panel.node).includes('PRIVATE_'));
  assert.ok(!texto(panel.node).includes('synthetic-handoff'));
});
test('#737/AC-2 repeated refreshes share one in-flight read', async () => {
  let finish: (value: unknown) => void = () => {};
  let count = 0;
  const panel = createAcceptedContextPanel({ read: () => { count++; return new Promise((resolve) => { finish = resolve; }); } }, { sessionId: 'synthetic' });
  const pending = Array.from({ length: 20 }, () => panel.refresh());
  assert.equal(count, 1);
  finish({ status: 'available', complete: true, receipts: [receipt()] });
  await Promise.all(pending);
  assert.ok(texto(panel.node).includes('synthetic-handoff'));
});
test('#737/AC-2 late responses cannot mutate a disposed panel', async () => {
  let finish: (value: unknown) => void = () => {};
  let count = 0;
  const panel = createAcceptedContextPanel({ read: () => { count++; return new Promise((resolve) => { finish = resolve; }); } }, { sessionId: 'synthetic' });
  const pending = panel.refresh();
  panel.dispose();
  const before = texto(panel.node);
  finish({ status: 'available', complete: true, receipts: [receipt()] });
  await pending;
  await panel.refresh();
  assert.equal(texto(panel.node), before);
  assert.equal(count, 1);
});

test('#737/AC-2 ordinary session events do not poll receipts; explicit refresh does', async (t) => {
  // @ts-expect-error browser module, plain JavaScript
  const detail = await import('../../ui/screens/session-detail.js');
  Object.assign(globalThis, { location: { search: '', hash: '#agents', pathname: '/ui/sessions/synthetic' }, history: { state: null, replaceState() {} } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners: ((changes: { sessionId: string }[]) => void)[] = [];
  let reads = 0;
  const header = { session: { id: 'synthetic', title: 'Synthetic', status: 'completed', startedAt: '2026-12-06T12:00:00Z', since: '2026-12-06T12:00:00Z', attention: null }, counts: { agents: 0, events: 0 }, endedAt: '2026-12-06T12:00:00Z' };
  const area = new ElementoFalso('main');
  const stop = await detail.mount(area, { params: { id: 'synthetic' }, read: async (path: string) => {
    if (path.endsWith('/receipts')) { reads++; return { status: 'unsupported' }; }
    if (path === '/api/sessions/synthetic') return header;
    throw new Error('Synthetic missing tab data');
  }, title() {}, onChange: (listener: (changes: { sessionId: string }[]) => void) => listeners.push(listener), onRestart() {}, write() {} });
  try {
    assert.equal(reads, 1);
    for (let i = 0; i < 10; i++) {
      listeners.forEach((listener) => listener([{ sessionId: 'synthetic' }]));
      t.mock.timers.tick(400);
      await Promise.resolve(); await Promise.resolve();
    }
    assert.equal(reads, 1);
    area.querySelector('.sd-refresh')!.dispatchEvent({ type: 'click' });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.equal(reads, 2);
  } finally { stop(); }
});
