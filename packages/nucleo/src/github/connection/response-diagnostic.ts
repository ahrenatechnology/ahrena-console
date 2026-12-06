export type GithubResponseDiagnostic = 'rate-limit-primary' | 'rate-limit-secondary' | 'rate-limit' | 'sso-required' | 'sso-partial-results' | 'forbidden';
const MAX_DIAGNOSTIC_BYTES = 8192;
const DIAGNOSTIC_DEADLINE_MS = 100;

/** #781 REST signals are diagnostics only: they never authorize token changes or request replay. */
export async function githubResponseDiagnostic(response: Response): Promise<GithubResponseDiagnostic | null> {
  const throttledStatus = response.status === 403 || response.status === 429;
  if (throttledStatus && response.headers.get('x-ratelimit-remaining')?.trim() === '0') return 'rate-limit-primary';
  const directive = response.headers.get('x-github-sso')?.split(';', 1)[0];
  const sso = directive && directive.length <= 32 ? directive.trim().toLowerCase() : undefined;
  if (response.status === 403 && sso === 'required') return 'sso-required';
  if (sso === 'partial-results' && (response.ok || response.status === 403)) return 'sso-partial-results';
  if (!throttledStatus) return null;
  if (await secondaryLimit(response)) return 'rate-limit-secondary';
  const retryAfter = response.headers.get('retry-after')?.trim() ?? '';
  if (response.status === 429 || /^\d{1,10}$/.test(retryAfter)) return 'rate-limit';
  return 'forbidden';
}

/** #781 inspect a bounded clone; never log upstream text or consume the caller's response. */
async function secondaryLimit(response: Response): Promise<boolean> {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') return false;
  const length = response.headers.get('content-length');
  if (length && /^\d+$/.test(length) && Number(length) > MAX_DIAGNOSTIC_BYTES) return false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    reader = response.clone().body?.getReader();
    if (!reader) return false;
    const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), DIAGNOSTIC_DEADLINE_MS); });
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    for (;;) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part === null) return false;
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_DIAGNOSTIC_BYTES) return false;
      text += decoder.decode(part.value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    return typeof body === 'object' && body !== null && 'message' in body && typeof body.message === 'string' && /secondary rate limit/i.test(body.message);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    // #781 tee cancellation may wait for the caller's original branch; do not await it here.
    void reader?.cancel().catch(() => undefined);
  }
}
