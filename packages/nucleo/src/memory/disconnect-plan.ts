/** Strict preview reader for the scoped upstream protocol (#742). Unknown protocols never authorize cleanup. */
import { MemoryReadError } from './readers.ts';

export interface MemoryDisconnectPlan {
  configDir: string;
  planDigest: string;
  status: 'planned' | 'noop';
  operationCount: number;
}

/** Only an untouched preview of the requested registered root can become an executable plan (#742). */
export function readDisconnectPlan(stdout: string, expectedFolder: string): MemoryDisconnectPlan {
  const reject = (): never => { throw new MemoryReadError('unsupported-format'); };
  let raw: unknown;
  try { raw = JSON.parse(stdout); } catch { return reject(); }
  if (!raw || typeof raw !== 'object') return reject();
  const value = raw as Record<string, unknown>;
  const scope = value.scope as Record<string, unknown> | null;
  if (value.schema_version !== 1 || value.action !== 'disconnect-profile' || value.agent !== 'claude-code' || !scope || scope.config_dir !== expectedFolder || !['planned', 'noop'].includes(String(value.status)) || typeof value.plan_digest !== 'string' || !/^[0-9a-f]{64}$/.test(value.plan_digest) || !Array.isArray(value.operations) || value.operations.length > 256 || !Array.isArray(value.completed) || value.completed.length !== 0 || value.reason !== null || value.recovery_dir !== null) return reject();
  for (const operation of value.operations) {
    if (!operation || typeof operation !== 'object' || !['rewrite', 'remove'].includes(operation.kind) || typeof operation.path !== 'string' || operation.path.length > 1024 || operation.path.startsWith('/') || operation.path.includes('\\') || operation.path.split('/').some((part: string) => !part || part === '.' || part === '..') || /[\u0000-\u001f\u007f]/.test(operation.path)) return reject();
  }
  if ((value.status === 'noop') !== (value.operations.length === 0)) return reject();
  return { configDir: expectedFolder, planDigest: value.plan_digest, status: value.status as 'planned' | 'noop', operationCount: value.operations.length };
}
