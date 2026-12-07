// Outbound calls with backoff.
//
// n8n's own "Retry on fail" setting retries every error, including a 400 that will never succeed,
// and waits a fixed interval of at most 5 s. This retries only what can succeed later (network
// errors, 408, 429 and 5xx), backs off exponentially with jitter, honours Retry-After, and reports
// how many attempts it took.
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

export function isRetryable(status) {
  if (status === undefined || status === null) return true; // network error, timeout
  return status === 408 || status === 429 || status >= 500;
}

// "Equal jitter": half the capped exponential delay, plus a random part of the other half.
export function backoffDelay(attempt, { baseMs = 500, maxMs = 8000 } = {}, rand = Math.random) {
  const cap = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.round(cap / 2 + rand() * (cap / 2));
}

export function retryAfterMs(headers, now = Date.now()) {
  if (!headers) return null;
  const raw = Object.entries(headers).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
  if (raw === undefined) return null;
  const v = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export class RetryError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RetryError';
    this.details = details;
  }
}

// doRequest() resolves to { status, headers, body } for any HTTP status and throws only when there
// was no response at all.
export async function callWithRetry(doRequest, opts = {}) {
  const { maxTries = 5, baseMs = 500, maxMs = 8000, label = 'request' } = opts;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const rand = opts.rand ?? Math.random;
  const history = [];
  let waited = 0;
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    let res;
    let error;
    try {
      res = await doRequest(attempt);
    } catch (e) {
      error = e;
    }
    const status = res?.status;
    history.push(status ?? String(error?.code || error?.message || 'error'));
    if (res && status < 400) return { ...res, attempts: attempt, waited_ms: waited, history };
    if (!isRetryable(status) || attempt === maxTries) {
      const why = res ? `HTTP ${status}` : `${error?.code || 'network error'}: ${error?.message}`;
      throw new RetryError(`${label} failed after ${attempt} attempt${attempt > 1 ? 's' : ''}: ${why}`, {
        status: status ?? null,
        body: res?.body ?? null,
        attempts: attempt,
        waited_ms: waited,
        history,
        retryable: isRetryable(status),
      });
    }
    const delay = Math.min(maxMs, retryAfterMs(res?.headers) ?? backoffDelay(attempt, { baseMs, maxMs }, rand));
    waited += delay;
    await sleep(delay);
  }
}
