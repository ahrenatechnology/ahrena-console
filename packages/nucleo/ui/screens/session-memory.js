// issue 737: display only the receipt metadata validated by the core. Never render a handoff body.
import { el } from '../dom.js';

const ACCEPTED_AT = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

function receiptRow(receipt) {
  const source = receipt.from_session_id;
  const destination = receipt.accepted_by_session;
  const acceptedAt = new Date(receipt.accepted_at);
  return el('li', { class: 'sd-memory-receipt' },
    el('div', { class: 'sd-memory-flow' },
      el('span', {}, 'Origem ', el('code', {}, source ?? 'Sem sessão de origem registrada')),
      el('span', { 'aria-hidden': 'true' }, ' → '),
      el('span', {}, 'Handoff ', el('code', {}, receipt.handoff_id)),
      el('span', { 'aria-hidden': 'true' }, ' → '),
      el('span', {}, 'Sessão destino ', el('code', {}, destination))),
    el('div', { class: 'sd-memory-facts' },
      el('b', {}, 'Contexto aceito'),
      source && source !== destination ? el('span', {}, 'Continuação em nova sessão') : null,
      el('time', { datetime: receipt.accepted_at }, ACCEPTED_AT.format(acceptedAt)),
      el('span', {}, 'Evidência: AI Memory')));
}

/** The absence of a supported source is not an empty acceptance history. */
export function acceptedContextView(reading) {
  const root = el('section', { class: 'card sd-memory', 'aria-label': 'Contexto aceito' });
  if (!reading || reading.status === 'unsupported') {
    root.hidden = true;
    return root;
  }
  root.append(el('h2', {}, 'Contexto aceito'));
  if (reading.status === 'loading') {
    root.append(el('p', { role: 'status' }, 'Consultando os recibos de contexto…'));
  } else if (reading.status !== 'available') {
    root.append(el('p', { role: 'status' }, 'Não foi possível consultar os recibos de contexto.'));
  } else {
    const receipts = reading.receipts;
    if (!reading.complete) root.append(el('p', { class: 'sd-memory-note', role: 'status' }, 'Histórico parcial. Pode haver outros contextos aceitos nesta sessão.'));
    if (receipts.length) root.append(el('ul', { class: 'sd-memory-receipts' }, ...receipts.map(receiptRow)));
    else if (reading.complete) root.append(el('p', {}, 'Nenhum recibo de aceite registrado para esta sessão.'));
    root.append(el('p', { class: 'sd-memory-note' }, 'A consulta mostra os recibos disponíveis, sem reconstruir aceites antigos. O recibo confirma o aceite do contexto; não comprova a conclusão do trabalho nem a migração de uma conversa nativa.'));
  }
  return root;
}

/** Reads only this registered local session's receipt route. Remote views never use local memory. */
export function createAcceptedContextPanel(ctx, { sessionId, remote = false }) {
  const node = el('div', { class: 'sd-memory-slot' });
  let pending = null;
  let disposed = false;
  const inactive = () => disposed || ctx.signal?.aborted;
  async function read() {
    node.replaceChildren(acceptedContextView({ status: 'loading' }));
    try {
      const reading = await ctx.read(`/api/memory/sessions/${encodeURIComponent(sessionId)}/receipts`);
      if (!inactive()) node.replaceChildren(acceptedContextView(reading));
    } catch (failure) {
      // No upstream text or payload crosses into the screen, even for an unknown failure.
      if (!inactive()) node.replaceChildren(acceptedContextView({ status: 'failed' }));
    }
  }
  function refresh() {
    if (remote || inactive()) return Promise.resolve();
    pending ??= read().finally(() => { pending = null; });
    return pending;
  }
  function dispose() { disposed = true; }
  return { node, refresh, dispose };
}
