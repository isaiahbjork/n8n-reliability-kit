// Which idempotency key a delivery gets.
//
// In order of preference:
//   1. the provider's own event id (Stripe `id`, Shopify `X-Shopify-Event-Id`, a form's `submission_id`)
//   2. an `Idempotency-Key` header sent by the caller
//   3. a SHA-256 of the payload in canonical form (object keys sorted, strings trimmed and
//      whitespace collapsed), minus fields that change on every retry (`ignore`)
//
// Self-contained on purpose: build-workflows.mjs inlines this file into a Code node, and the unit
// tests import it as is. Hashing is passed in (`sha256`) so the same code runs in both places.

export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value.trim().replace(/\s+/g, ' '));
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}

export function readPath(obj, path) {
  if (!path) return undefined;
  let cur = obj;
  for (const part of String(path).split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === want) return Array.isArray(v) ? v[0] : v;
  return undefined;
}

function withoutFields(body, ignore) {
  if (!ignore?.length || body === null || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...body };
  for (const f of ignore) delete out[f];
  return out;
}

export function deriveKey({ body, headers, eventIdPath, eventIdHeader, ignore = [] }, sha256) {
  const fromBody = readPath(body, eventIdPath);
  if (fromBody !== undefined && fromBody !== null && String(fromBody).trim() !== '') {
    return { key: 'evt:' + String(fromBody).trim(), source: 'event_id' };
  }
  const fromEventHeader = eventIdHeader ? headerValue(headers, eventIdHeader) : undefined;
  if (fromEventHeader && String(fromEventHeader).trim() !== '') {
    return { key: 'evt:' + String(fromEventHeader).trim(), source: 'event_id' };
  }
  const header = headerValue(headers, 'idempotency-key');
  if (header && String(header).trim() !== '') {
    const v = String(header).trim();
    // A replay re-sends the key it was first stored under, prefix included.
    return { key: /^(evt|hdr|sha256):/.test(v) ? v : 'hdr:' + v, source: 'header' };
  }
  if (typeof sha256 !== 'function') throw new Error('deriveKey needs a sha256 function to hash the payload');
  return { key: 'sha256:' + sha256(canonicalJson(withoutFields(body, ignore))), source: 'payload_hash' };
}
