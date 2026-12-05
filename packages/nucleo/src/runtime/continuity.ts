import { providerAccountKey, providerSessionKey, validateIdentity } from '../identity.ts';
import type { AccountIdentity, SessionIdentity } from '../identity.ts';

/** Trusted registration, never reconstructed from a destination request or Desktop index. */
export interface ContinuityBinding {
  workstream: string;
  account: AccountIdentity;
  session: SessionIdentity;
  checkout: string;
  checkpoint: string;
}
export interface ContinuityRequest {
  id: string;
  revision: number;
  source: ContinuityBinding;
  destination: AccountIdentity;
  mode: 'original' | 'native' | 'fresh';
}
export interface ContinuityState {
  binding: ContinuityBinding;
  revision: number;
  fence: number;
  pending: ContinuityRequest | null;
}
export interface ContinuityProof {
  account: AccountIdentity;
  session: SessionIdentity;
  checkout: string;
  verifiedAt: number;
  officialResume: boolean;
  historyVerified: boolean;
  /** #773 Explicit delivery receipt; opening a profile or session is insufficient. */
  checkpoint: string | null;
}
export type ContinuityResult = { ok: true; state: ContinuityState } | { ok: false; reason: string };
/** An adapter must commit with an atomic revision comparison before invoking an opener. */
export interface ContinuityStore {
  compareAndSwap(workstream: string, expectedRevision: number, next: ContinuityState): Promise<boolean>;
}
function knownAccount(a: AccountIdentity): boolean {
  return Boolean(a.organizationId && a.profileId && a.machineId && a.environmentId);
}
function sameBinding(a: ContinuityBinding, b: ContinuityBinding): boolean {
  return a.workstream === b.workstream && a.checkout === b.checkout && a.checkpoint === b.checkpoint &&
    providerAccountKey(a.account) === providerAccountKey(b.account) && providerSessionKey(a.session) === providerSessionKey(b.session);
}
export function reserveContinuity(state: ContinuityState, request: ContinuityRequest): ContinuityResult {
  if (!sameBinding(state.binding, request.source)) return { ok: false, reason: 'source_mismatch' };
  const origin = state.binding.account;
  if (!knownAccount(origin) || !knownAccount(request.destination) || origin.organizationId !== request.destination.organizationId || origin.provider !== request.destination.provider) return { ok: false, reason: 'scope_mismatch' };
  if (request.mode === 'original' && providerAccountKey(origin) !== providerAccountKey(request.destination)) return { ok: false, reason: 'origin_required' };
  if (state.pending) {
    if (state.pending.id !== request.id) return { ok: false, reason: 'lease_busy' };
    const same = state.pending.mode === request.mode && providerAccountKey(state.pending.destination) === providerAccountKey(request.destination);
    return { ok: false, reason: same ? 'reconcile_required' : 'idempotency_conflict' };
  }
  if (request.revision !== state.revision) return { ok: false, reason: 'revision_conflict' };
  return { ok: true, state: { ...structuredClone(state), pending: structuredClone(request), revision: state.revision + 1, fence: state.fence + 1 } };
}
function validSession(proof: ContinuityProof, request: ContinuityRequest): boolean {
  try { validateIdentity(proof.session); } catch { return false; }
  const a = proof.account;
  const s = proof.session;
  if (s.provider !== a.provider || s.profileId !== a.profileId || s.machineId !== a.machineId || s.environmentId !== a.environmentId) return false;
  const sameId = s.providerSessionId === request.source.session.providerSessionId;
  if (request.mode === 'fresh') return !sameId;
  return sameId && (request.mode === 'original' || (proof.officialResume && proof.historyVerified));
}
export function completeContinuity(state: ContinuityState, proof: ContinuityProof, fence: number, now: number): ContinuityResult {
  const request = state.pending;
  if (!request || fence !== state.fence) return { ok: false, reason: 'stale_fence' };
  if (!Number.isFinite(now) || !Number.isFinite(proof.verifiedAt) || now < proof.verifiedAt || now - proof.verifiedAt > 30_000) return { ok: false, reason: 'account_unverified' };
  if (providerAccountKey(proof.account) !== providerAccountKey(request.destination) || proof.checkout !== state.binding.checkout) return { ok: false, reason: 'destination_mismatch' };
  if (!validSession(proof, request)) return { ok: false, reason: 'session_unproven' };
  if (!proof.checkpoint || proof.checkpoint !== state.binding.checkpoint) return { ok: false, reason: 'checkpoint_undelivered' };
  return { ok: true, state: { ...structuredClone(state), binding: { ...structuredClone(state.binding), account: structuredClone(proof.account), session: structuredClone(proof.session) }, pending: null, revision: state.revision + 1 } };
}
/** The only launch permission is returned after durable CAS; retries require reconciliation. */
export async function claimContinuity(store: ContinuityStore, state: ContinuityState, request: ContinuityRequest): Promise<ContinuityResult> {
  const result = reserveContinuity(state, request);
  if (!result.ok) return result;
  const committed = await store.compareAndSwap(state.binding.workstream, state.revision, result.state);
  return committed ? result : { ok: false, reason: 'revision_conflict' };
}
