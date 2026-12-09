import { el } from '../dom.js';

const ID = /^[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{16}$/;
const button = (text, onClick, attrs = {}) => el('button', { type: 'button', class: 'btn outline', onClick, ...attrs }, text);
const UNSUPPORTED = 'O desligamento seguro não está disponível para este perfil nesta instalação. O perfil padrão e instalações por plugin ainda não são suportados.';

function preview(value, id) {
  const plan = value?.plan, scope = plan?.disconnect;
  if (plan?.actionId !== 'deactivate' || !DIGEST.test(plan.planDigest ?? '') || scope?.account?.id !== id || typeof scope.account.name !== 'string' || !['planned', 'noop'].includes(scope.status) || !Array.isArray(plan.notices) || !plan.notices.every(n => typeof n === 'string')) return null;
  return { planDigest: plan.planDigest, name: scope.account.name, status: scope.status, notices: [...plan.notices] };
}

export function memoryDisconnect(ctx) {
  const root = el('section', { 'aria-label': 'Desligamento por perfil' });
  let accounts = [], listError = false, loading = true, listRequest = 0, dialog = null, job = null, pending = false, uncertain = false, notice = '', poll = null, opener = null;
  const alive = () => !ctx.signal.aborted;
  function paint() {
    if (!alive()) return;
    root.replaceChildren(...[el('h3', {}, 'Perfis registrados'),
      el('p', {}, 'Esta lista vem do registro do console. Ela não confirma uma ligação à memória nem identifica o dono ou a organização dos dados.'),
      loading ? el('p', { role: 'status' }, 'Lendo os perfis…') : null,
      listError ? el('p', { role: 'alert' }, 'Não deu para ler os perfis. Atualize a lista.') : null,
      !loading && !listError && !accounts.length ? el('p', {}, 'Nenhum perfil registrado.') : null,
      ...accounts.map(a => el('div', { class: 'ma-account' }, el('span', {}, a.name), button('Desligar deste perfil', () => open(a), { 'data-disconnect-id': a.id, disabled: pending || uncertain || !!job }))),
      notice ? el('p', { role: 'status' }, notice) : null,
      button('Atualizar perfis', load, { disabled: pending, 'data-disconnect-refresh': '' })].filter(Boolean));
  }
  async function load() {
    const request = ++listRequest;
    loading = true; paint();
    try {
      const result = await ctx.read('/api/memory/accounts');
      if (!alive() || request !== listRequest) return;
      if (!Array.isArray(result?.accounts) || !result.accounts.every(a => ID.test(a?.id ?? '') && typeof a.name === 'string') || new Set(result.accounts.map(a => a.id)).size !== result.accounts.length) throw new Error('invalid registry');
      accounts = result.accounts.map(a => ({ id: a.id, name: a.name })); listError = false;
    } catch { if (!alive() || request !== listRequest) return; listError = true; accounts = []; }
    loading = false; paint();
  }
  function close() {
    if (!dialog) return;
    dialog.request++; dialog.root.remove(); dialog = null;
    document.removeEventListener('keydown', key);
    root.querySelector(`[data-disconnect-id="${opener}"]`)?.focus?.();
  }
  function key(event) {
    if (!dialog) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.key !== 'Tab') return;
    const controls = [...dialog.root.querySelectorAll('button')].filter(n => !n.hasAttribute('disabled'));
    const outside = !controls.includes(document.activeElement);
    if (event.shiftKey && (outside || document.activeElement === controls[0])) { event.preventDefault(); controls.at(-1)?.focus?.(); }
    else if (!event.shiftKey && (outside || document.activeElement === controls.at(-1))) { event.preventDefault(); controls[0]?.focus?.(); }
  }
  function open(account) {
    if (!alive() || dialog || pending || uncertain || job) return;
    opener = account.id;
    dialog = { account, root: el('div', { class: 'ma-overlay' }), request: 0, plan: null, phase: 'loading', message: '' };
    document.body.append(dialog.root); document.addEventListener('keydown', key); readPlan(dialog);
  }
  function paintDialog() {
    const d = dialog;
    if (!d || !alive()) return;
    const ready = d.phase === 'ready' && d.plan?.status === 'planned';
    d.root.replaceChildren(el('section', { class: 'card ma-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'memory-disconnect-title', 'aria-busy': d.phase === 'loading' || d.phase === 'sending' ? 'true' : 'false' },
      el('h2', { id: 'memory-disconnect-title', tabindex: '-1' }, 'Desligar deste perfil'), el('p', {}, d.account.name),
      d.phase === 'loading' ? el('p', { role: 'status' }, 'Lendo a prévia segura…') : null,
      d.message ? el('p', { role: d.phase === 'error' ? 'alert' : 'status' }, d.message) : null,
      ...(d.plan?.notices ?? []).map(n => el('p', {}, n)),
      d.plan?.status === 'noop' ? el('p', { role: 'status' }, 'Nenhuma ligação removível foi encontrada neste perfil. Nenhuma alteração será enviada.') : null,
      d.phase === 'error' ? button('Revisar de novo', () => readPlan(d), { 'data-disconnect-retry': '' }) : null,
      el('div', { class: 'ma-actions' }, button('Fechar', close), button(d.phase === 'sending' ? 'Enviando…' : 'Confirmar', confirm, { class: 'btn filled', disabled: !ready, 'data-disconnect-confirm': '' }))));
    d.root.querySelector('#memory-disconnect-title')?.focus?.();
  }
  async function readPlan(d) {
    if (dialog !== d || !alive() || pending) return;
    const request = ++d.request;
    d.plan = null; d.phase = 'loading'; d.message = ''; paintDialog();
    try {
      const next = preview(await ctx.read(`/api/memory/plan?action=deactivate&accountIds=${encodeURIComponent(d.account.id)}`), d.account.id);
      if (!alive() || dialog !== d || request !== d.request) return;
      if (!next) throw new Error('unsupported preview');
      d.plan = next; d.phase = 'ready';
    } catch { if (!alive() || dialog !== d || request !== d.request) return; d.phase = 'error'; d.message = UNSUPPORTED; }
    paintDialog();
  }
  async function confirm() {
    const d = dialog;
    if (!alive() || !d || d.phase !== 'ready' || d.plan?.status !== 'planned' || pending || uncertain || job) return;
    pending = true; d.phase = 'sending'; paintDialog(); paint();
    try {
      const result = await ctx.write('/api/memory/actions/deactivate', { accountIds: [d.account.id], planDigest: d.plan.planDigest });
      if (!alive()) return;
      if (typeof result?.job?.id !== 'string') throw new Error('unknown submission');
      pending = false; job = result.job; notice = 'Desligamento na fila. O resultado ainda não foi confirmado.';
      if (dialog === d) close();
      paint(); follow();
    } catch (error) {
      pending = false;
      if (!alive()) return;
      if (!error?.status || error.status >= 500) {
        uncertain = true; notice = 'O envio pode ter sido recebido. Não reenvie enquanto o resultado não for conhecido.';
        if (dialog === d) close();
      } else if (dialog === d) {
        const next = error.body?.reason === 'stale-plan' ? preview({ plan: error.body.plan }, d.account.id) : null;
        d.plan = next; d.phase = next ? 'ready' : 'error';
        d.message = next ? 'O plano mudou. Revise a prévia antes de confirmar de novo.' : UNSUPPORTED;
        paintDialog();
      }
      paint();
    }
  }
  async function follow() {
    clearTimeout(poll);
    if (!alive() || !job) return;
    const id = job.id;
    try {
      const result = await ctx.read('/api/tools');
      if (!alive() || job?.id !== id) return;
      const jobs = result?.jobs;
      const found = [jobs?.current, ...(jobs?.queue ?? []), ...(jobs?.recent ?? [])].find(j => j?.id === id && j.toolId === 'ai-memory' && j.actionId === 'deactivate');
      if (!found) { uncertain = true; job = null; notice = 'O resultado não está na fila visível. Não reenvie sem conferir o que ocorreu.'; }
      else if (found.state === 'succeeded') { job = null; notice = 'Desligamento concluído para novas sessões. Os dados e as outras contas foram preservados; sessões abertas podem manter acesso.'; }
      else if (['failed', 'timed-out', 'canceled'].includes(found.state)) { job = null; notice = 'O desligamento falhou ou foi interrompido. Pode haver mudanças parciais. Revise uma nova prévia; a recuperação deve seguir o diagnóstico do ai-memory.'; }
      else notice = found.state === 'queued' ? 'Desligamento na fila.' : 'Desligamento em andamento…';
    } catch { if (!alive() || job?.id !== id) return; notice = 'Não deu para acompanhar o desligamento. O resultado ainda não foi confirmado.'; }
    paint(); if (job && alive()) poll = setTimeout(follow, 2000);
  }
  ctx.onChange?.(changes => { if (job && changes?.some(c => c.type === 'tools')) follow(); });
  ctx.signal.addEventListener('abort', () => { clearTimeout(poll); close(); });
  load(); return root;
}
