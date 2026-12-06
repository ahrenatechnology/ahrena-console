// Receptor HTTP dos hooks: `POST /api/hooks` em 127.0.0.1. O encaminhador do plugin
// (plugin/hooks/forward.mjs) manda o stdin do hook para cá; o receptor normaliza e grava pela porta.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { StoragePort } from '../../storage-port.ts';
import { Profiles } from '../../profiles/profiles.ts';
import type { HookProfiles } from './account.ts';
import { ingestHook, type IngestResult } from './ingest.ts';
import { InvalidHookError } from './normalize.ts';
import { randomUUID } from 'node:crypto';
import { retryHookStorage, retryHookProfiles, isSqliteContention } from './persistence.ts';

export const DEFAULT_HOOK_HOST = '127.0.0.1';
/** Mesma porta do núcleo (`AHRENA_CONSOLE_PORT`). */
export const DEFAULT_HOOK_PORT = 4720;
export const HOOKS_PATH = '/api/hooks';
export const MAX_HOOK_BODY_BYTES = 1024 * 1024;

export interface HookReceiverOptions {
  storage: StoragePort;
  host?: string;
  /** 0 escolhe uma porta livre (testes). */
  port?: number;
  /**
   * Chamado depois de cada evento gravado; é onde a máquina de estados (1.5) entra. Erros aqui não derrubam a gravação.
   * `raw` is the payload as the hook sent it: the stored event keeps `data` cut at 4000 characters, which is not enough to
   * recompute the digest of a tool call (permission requests, #618). A consumer that does not need it ignores it.
   */
  onEvent?: (result: IngestResult, raw: unknown) => void | Promise<void>;
  /** Para onde vão os erros; o padrão é `console.error`. */
  log?: (message: string) => void;
  now?: () => Date;
  /** Profiles (#109) for the sessions' account; defaults to a new one over the port. */
  profiles?: HookProfiles;
  /** #743: Operational bounds; overrides allow deterministic boundary tests. */
  persistenceTimeoutMs?: number;
  bodyTimeoutMs?: number;
  maxPending?: number;
  maxPendingBytes?: number;
}

export interface HookReceiver {
  server: Server;
  url: string;
  close(): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

export function readBody(req: IncomingMessage, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > MAX_HOOK_BODY_BYTES) return reject(new HttpError(413, 'payload grande demais'));
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      req.off('data', data);
      req.off('end', end);
      req.off('error', fail);
      req.off('aborted', aborted);
      if (error) { req.resume(); reject(error); }
      else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const data = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_HOOK_BODY_BYTES) finish(new HttpError(413, 'payload grande demais'));
      else chunks.push(chunk);
    };
    const end = (): void => finish();
    const fail = (error: Error): void => finish(error);
    const aborted = (): void => finish(new HttpError(400, 'requisição interrompida'));
    const timer = setTimeout(() => finish(new HttpError(408, 'tempo de leitura esgotado')), timeoutMs);
    req.on('data', data).once('end', end).once('error', fail).once('aborted', aborted);
  });
}

const header = (req: IncomingMessage, name: string): string | null => {
  const v = req.headers[name];
  return typeof v === 'string' && v.length > 0 ? v : null;
};

/** Rota dos hooks sem servidor próprio: o servidor da API local (src/api) a monta na mesma porta. */
export type HookRoute = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/**
 * `POST /api/hooks` e `GET /api/hooks/health`. Quem monta a rota confere `Origin` e `Host` antes
 * (decisão 0003); `startHookReceiver` faz isso para o receptor sozinho.
 */
export type HookRouteOptions = Omit<HookReceiverOptions, 'host' | 'port'>;

export function createHookRoute(opts: HookRouteOptions): HookRoute {
  for (const value of [opts.persistenceTimeoutMs, opts.bodyTimeoutMs, opts.maxPending, opts.maxPendingBytes]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new RangeError('hook limits must be positive finite integers');
  }
  const log = opts.log ?? ((m: string) => console.error(`[ahrena-console hooks] ${m}`));
  const now = opts.now ?? (() => new Date());
  const profiles = opts.profiles ?? new Profiles({ storage: opts.storage });
  // Uma gravação por vez: os hooks de uma sessão chegam em rajada e a leitura-e-gravação da sessão
  // não pode intercalar.
  let admitted = 0;
  let reservedBytes = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0];
    if (path === `${HOOKS_PATH}/health` && req.method === 'GET') return send(res, 200, { ok: true });
    if (path !== HOOKS_PATH) return send(res, 404, { error: 'não encontrado' });
    if (req.method !== 'POST') return send(res, 405, { error: 'use POST' });
    // Exigir JSON obriga um navegador a fazer preflight (que não respondemos), mais uma barreira.
    if (!/^application\/json\b/i.test(header(req, 'content-type') ?? '')) {
      return send(res, 415, { error: 'content-type precisa ser application/json' });
    }

    // #743: Reserve a full body slot even for chunked/lying readers, before allocating their buffers.
    if (admitted >= (opts.maxPending ?? 32) || reservedBytes + MAX_HOOK_BODY_BYTES > (opts.maxPendingBytes ?? 32 * MAX_HOOK_BODY_BYTES)) {
      res.setHeader('retry-after', '1');
      return send(res, 503, { error: 'fila de hooks cheia', reason: 'hook_queue_full' });
    }
    admitted++;
    reservedBytes += MAX_HOOK_BODY_BYTES;
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(await readBody(req, opts.bodyTimeoutMs));
      } catch (err) {
        if (err instanceof HttpError) return send(res, err.status, { error: err.message });
        return send(res, 400, { error: 'JSON inválido' });
      }

      const receivedAt = now().toISOString();
      const deliveryId = header(req, 'x-ahrena-delivery-id') ?? randomUUID();
      try {
        const result = await serial(async () => {
          const deadline = Date.now() + (opts.persistenceTimeoutMs ?? 30_000);
          const result = await ingestHook(retryHookStorage(opts.storage, deadline), raw, {
            receivedAt,
            firedAt: header(req, 'x-ahrena-hook-at'),
            deliveryId,
            profiles: retryHookProfiles(profiles, deadline),
          });
          if (!res.destroyed) send(res, 202, { id: result.event.id, duplicate: !result.appended });
          return result;
        });
        if (result.appended && opts.onEvent) {
          // #743: callback completion cannot hold persistence; admission bounds callbacks retaining payloads.
          try { await opts.onEvent(result, raw); }
          catch { log(`operation=onEvent correlationId=${randomUUID()} reason=callback_failed`); }
        }
      } catch (err) {
        if (err instanceof InvalidHookError) return send(res, 400, { error: err.message });
        const busy = isSqliteContention(err);
        const correlationId = randomUUID();
        log(`operation=persist_hook correlationId=${correlationId} reason=${busy ? 'contention_exhausted' : 'storage_failed'}`);
        if (!res.destroyed) {
          if (busy) res.setHeader('retry-after', '1');
          send(res, busy ? 503 : 500, { error: 'falha ao gravar', reason: busy ? 'hook_contention_exhausted' : 'hook_storage_failed', correlationId });
        }
      }
    } finally {
      admitted--;
      reservedBytes -= MAX_HOOK_BODY_BYTES;
    }
  };
}

/** Contra CSRF e DNS rebinding (decisão 0003): nada de navegador, e o Host tem de ser o nosso. */
export function allowedLocalRequest(req: IncomingMessage, port: number): boolean {
  const host = header(req, 'host');
  return !header(req, 'origin') && (host === `127.0.0.1:${port}` || host === `localhost:${port}`);
}

export function startHookReceiver(opts: HookReceiverOptions): Promise<HookReceiver> {
  const log = opts.log ?? ((m: string) => console.error(`[ahrena-console hooks] ${m}`));
  const route = createHookRoute(opts);
  let port = 0;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allowedLocalRequest(req, port)) return send(res, 403, { error: 'origem não permitida' });
    return route(req, res);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('operation=receive_hook reason=unexpected_failure');
      if (!res.headersSent) send(res, 500, { error: 'erro interno' });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? DEFAULT_HOOK_PORT, opts.host ?? DEFAULT_HOOK_HOST, () => {
      server.off('error', reject);
      const { address, port: bound } = server.address() as AddressInfo;
      port = bound;
      resolve({
        server,
        url: `http://${address}:${bound}`,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
            server.closeAllConnections();
          }),
      });
    });
  });
}
