import { createHash } from 'node:crypto';
import { checks, parseJson, MemoryReadError } from './readers.ts';

export interface MemoryAcceptanceReceipt {
  receipt_id: string;
  handoff_id: string;
  from_session_id: string | null;
  accepted_by_session: string;
  accepted_by: string;
  accepted_at: string;
  state: 'accepted';
}
export interface MemoryAcceptanceReceiptPage {
  workspace: string;
  project: string;
  session_id: string;
  receipts: MemoryAcceptanceReceipt[];
  next_cursor: string | null;
  complete: boolean;
}
export type MemoryAcceptanceReading =
  | { status: 'available'; receipts: MemoryAcceptanceReceipt[]; complete: boolean }
  | { status: 'unsupported' | 'failed' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CURSOR = /^(0|[1-9][0-9]{0,18})$/;
const SOURCE = 'ai-memory/handoff-acceptance-receipts/v1';
const check = checks('malformed-bridge');
function requireValue(condition: boolean): void { if (!condition) throw new MemoryReadError('malformed-bridge'); }
function uuid(value: unknown): string { const text = check.string(value); requireValue(UUID.test(text)); return text; }
function cursor(value: unknown): string { const text = check.string(value); requireValue(CURSOR.test(text)); return text; }

/** Mirrors ai-memory core ids.rs SessionId::from_native: UUID, otherwise UUID-v5/OID. This is a key mapping, never authentication. */
export function canonicalMemorySessionId(sessionId: string): string {
  const normalized = sessionId.replace(/^urn:uuid:/, '').replace(/^\{(.*)\}$/, '$1');
  const compact = normalized.replaceAll('-', '').toLowerCase();
  if ((UUID.test(normalized.toLowerCase()) || /^[0-9a-f]{32}$/i.test(normalized)) && /^[0-9a-f]{32}$/.test(compact)) return [compact.slice(0, 8), compact.slice(8, 12), compact.slice(12, 16), compact.slice(16, 20), compact.slice(20)].join('-');
  const bytes = createHash('sha1').update(Buffer.from('6ba7b8129dad11d180b400c04fd430c8', 'hex')).update(sessionId).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
function receipt(rawValue: unknown, sessionId: string): MemoryAcceptanceReceipt {
  const raw = check.record(rawValue);
  const acceptedSession = uuid(raw.accepted_by_session);
  requireValue(acceptedSession === sessionId);
  const at = check.string(raw.accepted_at);
  requireValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(at) && Number.isFinite(Date.parse(at)));
  return { receipt_id: cursor(raw.receipt_id), handoff_id: uuid(raw.handoff_id), from_session_id: raw.from_session_id === null ? null : uuid(raw.from_session_id),
    accepted_by_session: acceptedSession, accepted_by: check.string(raw.accepted_by), accepted_at: at, state: check.oneOf(raw.state, ['accepted']) };
}
/** Envelope proves the response belongs to the requested native session and, after page one, the pinned registered scope. */
export function readAcceptanceReceipts(text: string, expected: { workspace?: string; project?: string; sessionId: string }): MemoryAcceptanceReceiptPage {
  const raw = check.record(parseJson(text, 'malformed-bridge'));
  requireValue(raw.schema_version === 1 && raw.source === SOURCE);
  const workspace = check.string(raw.workspace);
  const project = check.string(raw.project);
  requireValue(SCOPE.test(workspace) && SCOPE.test(project));
  requireValue((expected.workspace === undefined || workspace === expected.workspace) && (expected.project === undefined || project === expected.project));
  const sessionId = uuid(raw.session_id);
  requireValue(sessionId === canonicalMemorySessionId(expected.sessionId));
  const rows = check.array(raw.receipts).map((item) => receipt(item, sessionId));
  requireValue(rows.length <= 200 && rows.every((row, i) => i === 0 || BigInt(row.receipt_id) > BigInt(rows[i - 1]!.receipt_id)));
  const next = raw.next_cursor === null ? null : cursor(raw.next_cursor);
  const complete = check.boolean(raw.complete);
  requireValue(complete === (next === null));
  requireValue(next === null || (rows.length > 0 && next === rows.at(-1)!.receipt_id));
  return { workspace, project, session_id: sessionId, receipts: rows, next_cursor: next, complete };
}
