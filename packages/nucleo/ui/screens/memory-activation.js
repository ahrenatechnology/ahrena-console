// Issue 742: approved account-selection wireframe. Local activation only; no inferred account wiring or individual uninstall.
// Every selection gets a fresh core plan. Closing, selecting again, and leaving invalidate in-flight reads.
import { el, icon } from '../dom.js';

const PLAN = '/api/memory/plan?action=activate';
const ID = /^[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{16}$/;
const INDIVIDUAL_UNAVAILABLE = 'O desligamento individual de contas está indisponível: ainda não há suporte seguro para preservar as outras contas e o serviço compartilhado.';
const STATUS = {
  loading: 'Lendo o estado da memória…',
  stopped: 'A memória está parada. Revise as contas e o plano antes de ativar.',
  running: 'A memória está rodando. A ativação não está disponível enquanto o serviço está em execução.',
  unavailable: 'Esta versão do console não traz o ai-memory.',
  failed: 'Não deu para ler o estado da memória agora.',
};
const button = (label, onClick, attrs = {}) => el('button', { type: 'button', class: 'btn outline', onClick, ...attrs }, label);

// Project only what the dialog uses. Paths and setup payloads never become controls or request fields.
function activationPlan(value) {
  const p = value?.plan;
  if (!p || p.actionId !== 'activate' || !DIGEST.test(p.planDigest ?? '') || !Array.isArray(p.accounts) || !p.accounts.length || p.accounts.length > 64 || !Array.isArray(p.consent) || !p.consent.length || !p.consent.every(s => typeof s === 'string') || !Array.isArray(p.steps)) return null;
  if (!p.accounts.every(a => a && ID.test(a.id ?? '') && typeof a.name === 'string' && typeof a.selected === 'boolean') || new Set(p.accounts.map(a => a.id)).size !== p.accounts.length) return null;
  if (!p.steps.every(s => Array.isArray(s.display) && s.display.every(v => typeof v === 'string'))) return null;
  return { planDigest: p.planDigest, accounts: p.accounts.map(a => ({ id: a.id, name: a.name, selected: a.selected })), consent: [...p.consent], steps: p.steps.map(s => [...s.display]) };
}

/** Mounted once by the existing Agent Config memory tab; `ctx` supplies the same local API transport as other screens. */
export function memoryActivation(ctx) {
  const card = el('section', { class: 'card ma-card', 'aria-label': 'Memória entre sessões' });
  let status = 'loading', statusRequest = 0, dialog = null, job = null, jobNotice = null, poll = null, submissionPending = false, submissionUnknown = false;
  let styleLink = document.head.querySelector('link[data-screen="memory-activation"]');
  if (!styleLink) {
    styleLink = el('link', { rel: 'stylesheet', href: '/ui/screens/memory-activation.css', 'data-screen': 'memory-activation' });
    document.head.append(styleLink);
  }
  const alive = () => !ctx.signal.aborted;

  function paint() {
    if (!alive()) return;
    const active = card.contains(document.activeElement) ? document.activeElement?.getAttribute?.('data-memory-open') : null;
    card.replaceChildren(...[
      el('h2', {}, icon('book-open'), 'Memória entre sessões'),
      el('p', {}, 'ai-memory · neste computador · separado dos arquivos de memória nativa listados abaixo'),
      el('p', { role: 'status' }, STATUS[status]),
      status === 'stopped' && !job && !submissionPending && !submissionUnknown ? button('Ativar a memória', open, { 'data-memory-open': '', class: 'btn filled' }) : button('Atualizar estado', refresh, { 'data-memory-refresh': '' }),
      jobNotice ? el('p', { role: 'status', class: 'ma-notice' }, jobNotice) : null,
      el('p', { class: 'ma-unavailable' }, INDIVIDUAL_UNAVAILABLE),
    ].filter(Boolean));
    if (active !== null) card.querySelector('[data-memory-open]')?.focus?.();
  }

  async function refresh() {
    const request = ++statusRequest;
    try {
      const result = await ctx.read('/api/memory');
      if (!alive() || request !== statusRequest) return;
      status = ['running', 'stopped', 'unavailable', 'failed'].includes(result?.state) ? result.state : 'failed';
    } catch {
      if (!alive() || request !== statusRequest) return;
      status = 'failed';
    }
    paint();
  }

  function close() {
    if (!dialog) return;
    dialog.request++;
    dialog.root.remove();
    document.removeEventListener('keydown', onKey);
    dialog = null;
    if (alive()) card.querySelector('[data-memory-open]')?.focus?.();
  }

  function onKey(event) {
    if (!dialog) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.key !== 'Tab') return;
    const controls = [...dialog.root.querySelectorAll('button, input, summary')].filter(n => !n.hasAttribute('disabled'));
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && (document.activeElement === first || !dialog.root.contains(document.activeElement))) { event.preventDefault(); last?.focus?.(); }
    else if (!event.shiftKey && (document.activeElement === last || !dialog.root.contains(document.activeElement))) { event.preventDefault(); first?.focus?.(); }
  }

  function open() {
    if (!alive() || status !== 'stopped' || job || submissionPending || submissionUnknown || dialog) return;
    const root = el('div', { class: 'ma-overlay' });
    dialog = { root, request: 0, phase: 'loading', accounts: [], ids: undefined, plan: null, error: null, notice: null };
    document.body.append(root);
    document.addEventListener('keydown', onKey);
    paintDialog();
    loadPlan(dialog);
  }

  function paintDialog(focusId = null) {
    const d = dialog;
    if (!d || !alive()) return;
    const focusKey = focusId ?? document.activeElement?.getAttribute?.('data-account-id');
    const busy = d.phase === 'loading' || d.phase === 'sending';
    const valid = d.phase === 'ready' && d.plan && d.ids?.length > 0;
    const rows = d.accounts.map(account => {
      const input = el('input', { type: 'checkbox', checked: d.ids?.includes(account.id), disabled: d.phase === 'sending', 'data-account-id': account.id });
      input.addEventListener('change', () => {
        if (dialog !== d || d.phase === 'sending') return;
        d.ids = d.accounts.filter(a => a.id === account.id ? input.checked : d.ids.includes(a.id)).map(a => a.id);
        d.notice = null;
        loadPlan(d, account.id);
      });
      return el('label', { class: 'ma-account' }, input, el('span', {}, account.name));
    });
    const body = el('section', { class: 'card ma-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'memory-activation-title', 'aria-describedby': 'memory-activation-description', 'aria-busy': busy ? 'true' : 'false' },
      el('h2', { id: 'memory-activation-title', tabindex: '-1' }, 'Ativar a memória'),
      el('p', { id: 'memory-activation-description' }, 'Escolha as contas do Claude Code que vão compartilhar memória.'),
      d.accounts.length ? el('fieldset', { class: 'ma-accounts' }, el('legend', {}, `Contas deste computador · ${d.ids?.length ?? 0} de ${d.accounts.length} selecionadas`), ...rows) : null,
      d.notice ? el('p', { role: 'status', class: 'ma-notice' }, d.notice) : null,
      d.phase === 'loading' ? el('p', { role: 'status' }, 'Lendo as contas e o plano de ativação…') : null,
      d.phase === 'empty-selection' ? el('p', { role: 'status' }, 'Selecione pelo menos uma conta para continuar.') : null,
      d.error ? el('div', { class: 'ma-notice', role: 'alert' }, el('p', {}, d.error), button(d.phase === 'no-accounts' ? 'Atualizar lista' : 'Tentar de novo', () => loadPlan(d), { 'data-memory-retry': '' }), d.accounts.length ? button('Recarregar contas', () => { d.ids = undefined; loadPlan(d); }) : null) : null,
      valid ? el('section', { class: 'ma-consent', 'data-memory-consent': '', 'aria-label': 'Consentimento para captura e compartilhamento' }, el('h3', {}, 'Uma memória compartilhada'), ...d.plan.consent.slice(0, 3).map(line => el('p', {}, line))) : null,
      valid ? el('details', { class: 'ma-plan' }, el('summary', {}, 'Ver plano de ativação e política de captura'), ...d.plan.consent.slice(3).map(line => el('p', {}, line)), el('ol', {}, ...d.plan.steps.map(argv => el('li', {}, el('code', {}, argv.join(' ')))))) : null,
      el('p', { class: 'ma-unavailable' }, 'Desmarcar uma conta não remove uma ligação anterior. ', INDIVIDUAL_UNAVAILABLE),
      el('div', { class: 'ma-actions' }, button(d.phase === 'sending' ? 'Fechar' : 'Cancelar', close, { 'data-memory-close': '' }), button(d.phase === 'sending' ? 'Enviando…' : 'Confirmar', confirm, { class: 'btn filled', disabled: !valid, 'data-memory-confirm': '' })),
    );
    d.root.replaceChildren(body);
    const focus = focusKey ? d.root.querySelector(`[data-account-id="${focusKey}"]`) : null;
    (focus ?? d.root.querySelector('#memory-activation-title'))?.focus?.();
  }

  async function loadPlan(d, focusId = null) {
    if (dialog !== d || !alive() || d.phase === 'sending') return;
    const request = ++d.request;
    d.plan = null; d.error = null;
    if (d.ids?.length === 0) { d.phase = 'empty-selection'; paintDialog(focusId); return; }
    d.phase = 'loading'; paintDialog(focusId);
    const route = d.ids === undefined ? PLAN : `${PLAN}&accountIds=${encodeURIComponent(d.ids.join(','))}`;
    try {
      const next = activationPlan(await ctx.read(route));
      if (dialog !== d || !alive() || request !== d.request) return;
      if (!next) throw new Error('invalid plan');
      d.plan = next; d.accounts = next.accounts; d.ids = next.accounts.filter(a => a.selected).map(a => a.id);
      d.phase = d.ids.length ? 'ready' : 'empty-selection';
    } catch (error) {
      if (dialog !== d || !alive() || request !== d.request) return;
      d.phase = error?.body?.reason === 'no-accounts' ? 'no-accounts' : 'error';
      d.error = typeof error?.body?.error === 'string' ? error.body.error : 'Não deu para ler o plano. Nada foi ativado. Tente de novo.';
    }
    paintDialog(focusId);
  }

  async function confirm() {
    const d = dialog;
    if (!d || d.phase !== 'ready' || !d.plan || !d.ids?.length || !alive()) return;
    const body = { planDigest: d.plan.planDigest, accountIds: [...d.ids] };
    submissionPending = true;
    d.phase = 'sending'; paintDialog(); paint();
    try {
      const answer = await ctx.write('/api/memory/actions/activate', body);
      if (!alive()) return;
      if (!answer?.job || typeof answer.job.id !== 'string') throw new Error('unknown result');
      submissionPending = false;
      job = answer.job;
      jobNotice = 'Ativação na fila. A confirmação foi recebida; o resultado ainda será acompanhado.';
      if (dialog === d) close();
      paint(); followJob();
    } catch (error) {
      submissionPending = false;
      if (!alive()) return;
      if (!error?.status || error.status >= 500) {
        submissionUnknown = true;
        jobNotice = 'Não foi possível confirmar o resultado do envio. A ativação pode estar em andamento; atualize o estado. Não reenvie a ativação enquanto o resultado não for conhecido.';
        if (dialog === d) close();
        paint(); refresh();
        return;
      }
      if (dialog !== d) { paint(); refresh(); return; }
      const next = error?.body?.reason === 'stale-plan' ? activationPlan({ plan: error.body.plan }) : null;
      if (next) {
        d.plan = next; d.accounts = next.accounts; d.ids = next.accounts.filter(a => a.selected).map(a => a.id);
        d.phase = d.ids.length ? 'ready' : 'empty-selection';
        d.notice = 'O plano mudou. Confira as contas, o consentimento e os passos antes de confirmar novamente.';
      } else {
        d.plan = null; d.phase = 'error';
        d.error = error?.status ? (error.body?.error ?? 'A ativação foi recusada. Revise o plano antes de tentar novamente.') : 'Não foi possível confirmar o resultado do envio. A ativação pode estar em andamento; atualize o estado antes de tentar novamente.';
      }
      paintDialog();
    }
  }

  async function followJob() {
    clearTimeout(poll);
    if (!job || !alive()) return;
    const currentId = job.id;
    try {
      const answer = await ctx.read('/api/tools');
      if (!alive() || job?.id !== currentId) return;
      const jobs = answer?.jobs;
      const found = [jobs?.current, ...(jobs?.queue ?? []), ...(jobs?.recent ?? [])].find(j => j?.id === currentId && j.toolId === 'ai-memory' && j.actionId === 'activate');
      if (!found) { submissionUnknown = true; jobNotice = 'O resultado da ativação não está mais na fila visível. Atualize o estado da memória.'; job = null; }
      else if (found.state === 'succeeded') { jobNotice = 'Ativação concluída. O estado das ligações de cada conta ainda não está disponível.'; job = null; refresh(); }
      else if (found.state === 'failed' || found.state === 'canceled' || found.state === 'timed-out') { jobNotice = 'Falhou, excedeu o tempo limite ou foi cancelada a ativação. Passos já concluídos não foram desfeitos; revise o estado antes de tentar novamente.'; job = null; refresh(); }
      else { jobNotice = found.state === 'queued' ? 'Ativação na fila.' : 'Ativação em andamento…'; }
    } catch {
      if (!alive() || job?.id !== currentId) return;
      jobNotice = 'Não deu para acompanhar a ativação. O resultado ainda não foi confirmado.';
    }
    paint();
    if (job && alive()) poll = setTimeout(followJob, 2000);
  }
  ctx.onChange?.(changes => { if (changes?.some(c => c.type === 'tools')) job ? followJob() : refresh(); });
  ctx.signal.addEventListener('abort', () => { clearTimeout(poll); close(); styleLink.remove(); });
  paint(); refresh();
  return card;
}
