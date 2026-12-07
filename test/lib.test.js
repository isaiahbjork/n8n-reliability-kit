import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { deriveKey, canonicalJson } from '../lib/key.js';
import { decideClaim, findExpired } from '../lib/claim.js';
import { normalizeEmail, normalizePhone, normalizeContact, planUpdate, pickMatch, createLockKey, phoneMatchAllowed } from '../lib/contact.js';
import { callWithRetry, backoffDelay, retryAfterMs, isRetryable } from '../lib/retry.js';
import { checkInvariants } from '../lib/invariant.js';
import { findSilent, formatDuration } from '../lib/heartbeat.js';
import { shapeDeadLetter, shouldAlert, alertEmail, stuckDeadLetter } from '../lib/deadletter.js';
import { digestStats, digestEmail } from '../lib/digest.js';
import { orderTotalCents, paymentChecks, toDealUpsert } from '../examples/registration.js';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

test('key: provider event id wins over everything else', () => {
  const k = deriveKey({ body: { submission_id: ' sub_1 ', x: 1 }, headers: { 'Idempotency-Key': 'abc' }, eventIdPath: 'submission_id' }, sha256);
  assert.deepEqual(k, { key: 'evt:sub_1', source: 'event_id' });
});

test('key: event id can come from a header (Shopify, Stripe-style)', () => {
  const k = deriveKey({ body: {}, headers: { 'x-shopify-event-id': '98e1' }, eventIdHeader: 'X-Shopify-Event-Id' }, sha256);
  assert.equal(k.key, 'evt:98e1');
});

test('key: Idempotency-Key header when there is no event id, and a replay keeps its stored key', () => {
  assert.equal(deriveKey({ body: { a: 1 }, headers: { 'idempotency-key': 'order-7' } }, sha256).key, 'hdr:order-7');
  assert.equal(deriveKey({ body: { a: 1 }, headers: { 'Idempotency-Key': 'sha256:abc' } }, sha256).key, 'sha256:abc');
});

test('key: payload hash ignores key order, whitespace and per-retry fields', () => {
  const a = deriveKey({ body: { email: 'a@b.co ', name: 'Ann  Lee', delivered_at: 1 }, ignore: ['delivered_at'] }, sha256);
  const b = deriveKey({ body: { name: 'Ann Lee', email: 'a@b.co', delivered_at: 2 }, ignore: ['delivered_at'] }, sha256);
  const c = deriveKey({ body: { name: 'Ann Lee', email: 'other@b.co' }, ignore: ['delivered_at'] }, sha256);
  assert.equal(a.key, b.key);
  assert.equal(a.source, 'payload_hash');
  assert.notEqual(a.key, c.key);
  assert.equal(canonicalJson({ b: [1, ' x '], a: null }), '{"a":null,"b":[1,"x"]}');
});

test('claim: of concurrent deliveries only the lowest id runs, whoever reads first', () => {
  const rows = [3, 1, 2].map((id) => ({ id, status: 'received', received_at: 't' + id }));
  assert.equal(decideClaim(rows, 1).won, true);
  const lost = decideClaim(rows, 3);
  assert.equal(lost.duplicate, true);
  assert.equal(lost.first.claim_id, 1);
});

test('claim: a duplicate of a finished delivery gets the first result back', () => {
  const rows = [{ id: 1, status: 'done', result: '{"contact_id":"51"}' }, { id: 2, status: 'received' }];
  assert.deepEqual(decideClaim(rows, 2).first.result, { contact_id: '51' });
});

test('claim: a replay after a failure runs, ordinary retries in between do not', () => {
  const rows = [
    { id: 1, status: 'failed' },
    { id: 2, status: 'duplicate' },
    { id: 3, status: 'received' },
    { id: 4, status: 'received' },
  ];
  assert.equal(decideClaim(rows, 3).won, true);
  assert.equal(decideClaim(rows, 4).won, false);
  assert.throws(() => decideClaim(rows, 9), /missing/);
});

test('contact: emails and phones normalize to one form', () => {
  assert.equal(normalizeEmail('  Dana.W@Example.COM '), 'dana.w@example.com');
  assert.equal(normalizeEmail('not an email'), '');
  assert.equal(normalizePhone('(415) 555-0142'), '+14155550142');
  assert.equal(normalizePhone('1-415-555-0142'), '+14155550142');
  assert.equal(normalizePhone('+44 20 7946 0958'), '+442079460958');
  assert.equal(normalizePhone('555-0142'), '');
  assert.throws(() => normalizeContact({ email: 'x', phone: '12' }), /neither/);
  assert.equal(createLockKey(normalizeContact({ email: 'A@B.co', first_name: "o'neil" })), 'create:a@b.co');
  assert.equal(normalizeContact({ email: 'a@b.co', first_name: "o'neil", last_name: 'mary-ann' }).lastname, 'Mary-Ann');
});

test('contact: a newer event updates changed fields, an older one only fills blanks', () => {
  const existing = { email: 'a@b.co', phone: '+14155550142', firstname: 'Ann', company: '', kit_last_event_at: '2026-12-01T10:00:00.000Z' };
  const newer = normalizeContact({ email: 'a@b.co', phone: '415 555 0199', first_name: 'Ann', company: 'Lark', event_at: '2026-12-02T10:00:00Z' });
  assert.deepEqual(planUpdate(existing, newer), { stale: false, patch: { phone: '+14155550199', company: 'Lark', kit_last_event_at: '2026-12-02T10:00:00.000Z' } });
  const older = normalizeContact({ email: 'a@b.co', phone: '415 555 0100', first_name: 'Annie', company: 'Old Co', event_at: '2026-11-30T10:00:00Z' });
  assert.deepEqual(planUpdate(existing, older), { stale: true, patch: { company: 'Old Co' } });
  const same = normalizeContact({ email: 'a@b.co', phone: '+14155550142', first_name: 'Ann', event_at: '2026-12-01T10:00:00Z' });
  assert.deepEqual(planUpdate(existing, same).patch, {});
  assert.equal(pickMatch([{ id: '12' }, { id: '9' }]).id, '9');
});

test('retry: retries 5xx with growing waits, then returns the attempts it took', async () => {
  const statuses = [503, 500, 200];
  const waits = [];
  const res = await callWithRetry(async () => ({ status: statuses.shift(), headers: {}, body: 'ok' }), {
    sleep: async (ms) => waits.push(ms),
    rand: () => 0.5,
    baseMs: 400,
  });
  assert.equal(res.attempts, 3);
  assert.deepEqual(waits, [300, 600]);
  assert.deepEqual(res.history, [503, 500, 200]);
});

test('retry: a 4xx is not retried, and the error carries the status and body', async () => {
  let calls = 0;
  await assert.rejects(
    callWithRetry(async () => (calls++, { status: 400, body: { message: 'bad email' } }), { sleep: async () => {}, label: 'create contact' }),
    (e) => e.details.status === 400 && e.details.attempts === 1 && /create contact failed after 1 attempt: HTTP 400/.test(e.message),
  );
  assert.equal(calls, 1);
});

test('retry: honours Retry-After and gives up after maxTries', async () => {
  const waits = [];
  await assert.rejects(
    callWithRetry(async () => ({ status: 429, headers: { 'Retry-After': '2' } }), { sleep: async (ms) => waits.push(ms), maxTries: 3 }),
    (e) => e.details.attempts === 3 && e.details.waited_ms === 4000,
  );
  assert.deepEqual(waits, [2000, 2000]);
  assert.equal(retryAfterMs({ 'retry-after': 'Wed, 21 Oct 2026 07:28:05 GMT' }, Date.parse('Wed, 21 Oct 2026 07:28:00 GMT')), 5000);
  assert.equal(backoffDelay(10, { baseMs: 500, maxMs: 8000 }, () => 1), 8000);
  assert.equal(isRetryable(undefined), true);
  assert.equal(isRetryable(404), false);
});

test('retry: a network error is retried', async () => {
  let n = 0;
  const res = await callWithRetry(async () => {
    if (n++ === 0) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return { status: 201, body: {} };
  }, { sleep: async () => {} });
  assert.equal(res.attempts, 2);
  assert.deepEqual(res.history, ['ECONNRESET', 201]);
});

test('invariant: exact match in cents passes; a mismatch reports both values', () => {
  assert.equal(checkInvariants([{ name: 'total', expected: 12900, actual: 12900 }]).ok, true);
  const r = checkInvariants([{ name: 'amount_paid_cents', expected: 67230, actual: 74700 }]);
  assert.equal(r.ok, false);
  assert.equal(r.message, 'amount_paid_cents: expected 67230, got 74700 (off by +7470)');
});

test('registration: totals in cents with coupons', () => {
  assert.equal(orderTotalCents({ seats: 3, unit_price_cents: 24900, coupon: 'team10' }), 67230);
  assert.equal(orderTotalCents({ seats: 1, unit_price_cents: 24900, coupon: 'EARLY50' }), 19900);
  assert.equal(orderTotalCents({ seats: 2, unit_price_cents: 333, coupon: 'TEAM10' }), 599);
  assert.throws(() => orderTotalCents({ seats: 1, unit_price_cents: 100, coupon: 'FREE' }), /unknown coupon/);
  assert.equal(paymentChecks({ seats: 3, unit_price_cents: 24900, coupon: 'TEAM10', amount_paid_cents: 74700 })[0].expected, 67230);
  const deal = toDealUpsert({ seats: 1, amount_paid_cents: 24900, company: 'Lark', workshop: 'Intro' }, 'evt:sub_1', '7').inputs[0];
  assert.equal(deal.id, 'evt:sub_1');
  assert.equal(deal.properties.amount, '249.00');
  assert.equal(deal.properties.dealname, 'Intro · Lark · 1 seat');
});

test('heartbeat: alerts once per silence, with when it last worked', () => {
  const now = Date.parse('2026-12-07T03:10:00Z');
  const rows = [
    { id: 1, workflow: 'Nightly CRM sync', cadence_seconds: 86400, grace_seconds: 1800, last_success_at: '2026-12-05T02:00:04Z' },
    { id: 2, workflow: 'Hourly export', cadence_seconds: 3600, grace_seconds: 600, last_success_at: '2026-12-07T03:00:00Z' },
    { id: 3, workflow: 'Off', cadence_seconds: 60, grace_seconds: 0, last_success_at: '2026-01-01T00:00:00Z', enabled: false },
  ];
  const silent = findSilent(rows, now);
  assert.equal(silent.length, 1);
  assert.equal(
    silent[0].message,
    'Nightly CRM sync hasn\'t succeeded since Dec 5, 02:00 UTC. It should run every 24 h; it is 24 h 40 min past its 30 min grace period.',
  );
  rows[0].last_alert_at = '2026-12-07T02:45:00Z';
  assert.equal(findSilent(rows, now).length, 0);
  assert.equal(formatDuration(45), '45 s');
});

test('dead letter: joins the error with the stored delivery; invariant failures are held, not replayed', () => {
  const trig = { execution: { id: 812, lastNodeExecuted: 'Upsert deal', error: { message: 'create deal failed after 5 attempts: HTTP 503' } }, workflow: { id: 'w1', name: 'Form to CRM' } };
  const claim = { id: 40, key: 'evt:sub_9', payload: '{"a":1}', headers: '{}', webhook: 'form-to-crm' };
  const dl = shapeDeadLetter(trig, claim);
  assert.equal(dl.kind, 'error');
  assert.equal(dl.replayable, true);
  assert.equal(dl.node, 'Upsert deal');
  const held = shapeDeadLetter({ ...trig, execution: { ...trig.execution, error: { message: 'Invariant failed: amount_paid_cents: expected 1, got 2' } } }, claim);
  assert.equal(held.kind, 'invariant');
  assert.equal(held.replayable, false);
  assert.equal(held.claim_status, 'held');
  assert.equal(dl.claim_status, 'failed');
  assert.equal(decideClaim([{ id: 1, status: 'held' }, { id: 2, status: 'received' }], 2).first.status, 'held');
  assert.match(alertEmail(held).subject, /stopped before changing anything/);
});

test('dead letter: one alert email per workflow and node per window', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const dl = { workflow: 'Form to CRM', node: 'Upsert deal' };
  const recent = [{ workflow: 'Form to CRM', node: 'Upsert deal', alerted: true, createdAt: '2026-12-07T09:50:00Z' }];
  assert.equal(shouldAlert(recent, dl, now), false);
  assert.equal(shouldAlert(recent, { ...dl, node: 'Upsert contact' }, now), true);
  assert.equal(shouldAlert(recent, dl, now + 6 * 60 * 1000), true);
});

test('digest: counts deliveries, blocked duplicates, retries and open dead letters', () => {
  const now = Date.parse('2026-12-07T08:00:00Z');
  const at = '2026-12-07T07:00:00Z';
  const keys = [
    { scope: 'form', status: 'done', createdAt: at, result: '{"retries":2}' },
    { scope: 'form', status: 'done', createdAt: at, result: '{"retries":0}' },
    { scope: 'form', status: 'duplicate', createdAt: at },
    { scope: 'form', status: 'failed', createdAt: at },
    { scope: 'lock', status: 'done', createdAt: at },
    { scope: 'form', status: 'done', createdAt: '2026-12-05T07:00:00Z' },
  ];
  const deadLetters = [
    { status: 'open', kind: 'error', workflow: 'F', node: 'N', error: 'E', createdAt: at, updatedAt: at },
    { status: 'open', kind: 'invariant', workflow: 'F', node: 'Check', error: 'I', createdAt: at, updatedAt: at },
    { status: 'replayed', kind: 'error', workflow: 'F', node: 'N', error: 'E', createdAt: at, updatedAt: at },
  ];
  const schedules = [{ workflow: 'Nightly', cadence_seconds: 86400, grace_seconds: 1800, last_success_at: '2026-12-07T02:00:00Z' }];
  const s = digestStats({ keys, deadLetters, schedules, now });
  assert.deepEqual(
    [s.deliveries, s.processed, s.duplicates_blocked, s.failed, s.retries, s.dead_letters.open, s.dead_letters.open_held, s.dead_letters.replayed],
    [4, 2, 1, 1, 2, 2, 1, 1],
  );
  assert.equal(s.schedules[0].ok, true);
  const held = [1, 2, 3].map((n) => ({ status: 'open', kind: 'invariant', workflow: 'F', node: 'Check', error: 'expected ' + n, createdAt: at, updatedAt: at }));
  const top = digestStats({ keys, deadLetters: [...deadLetters, ...held], schedules, now }).top_failure;
  assert.equal(top.count, 4);
  assert.equal(top.node, 'Check');
  assert.equal(top.other_errors.length, 3);
  assert.match(digestEmail(s).subject, /4 deliveries, 1 duplicates blocked, 2 open dead letters/);
});

test('http: calls go through the retry loop with the token from the environment', async () => {
  const { makeCaller } = await import('../lib/http.js');
  const seen = [];
  const statuses = [502, 200];
  const helpers = { httpRequest: async (o) => (seen.push(o), { statusCode: statuses.shift(), headers: {}, body: { ok: true } }) };
  const c = makeCaller(helpers, { base: 'http://crm.local/', token: 't0k', retry: { sleep: async () => {} } });
  const r = await c.call('POST', '/crm/v3/objects/contacts', { properties: {} }, 'create contact');
  assert.equal(r.attempts, 2);
  assert.equal(c.retries, 1);
  assert.equal(seen[0].url, 'http://crm.local/crm/v3/objects/contacts');
  assert.equal(seen[0].headers.Authorization, 'Bearer t0k');
  await assert.rejects(makeCaller(helpers).call('GET', '/x', null, 'read'), /no base URL/);
});

test('claim: a claim left in flight past its lease stops blocking the key', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const rows = [
    { id: 1, status: 'processing', received_at: '2026-12-07T09:40:00Z' },
    { id: 2, status: 'received', received_at: '2026-12-07T10:00:00Z' },
  ];
  assert.equal(decideClaim(rows, 2, { now }).won, true);
  assert.equal(decideClaim(rows, 2, { now, leaseSeconds: 3600 }).won, false);
  const finished = [{ id: 1, status: 'done', received_at: '2026-12-07T09:00:00Z' }, rows[1]];
  assert.equal(decideClaim(finished, 2, { now }).won, false, 'a finished claim never expires');
  const released = [{ id: 1, status: 'released' }, rows[1]];
  assert.equal(decideClaim(released, 2, { now }).won, true);
});

test('contact: a shared phone does not merge two people with different emails', () => {
  const c = normalizeContact({ email: 'b@office.co', phone: '415 555 0100' });
  assert.equal(phoneMatchAllowed({ email: 'a@office.co', phone: '+14155550100' }, c), false);
  assert.equal(phoneMatchAllowed({ email: '', phone: '+14155550100' }, c), true);
  assert.equal(phoneMatchAllowed({ email: 'B@Office.co' }, c), true);
  assert.equal(phoneMatchAllowed({ email: 'a@office.co' }, normalizeContact({ phone: '415 555 0100' })), true);
});

test('contact: names typed in mixed case keep their casing', () => {
  assert.equal(normalizeContact({ email: 'a@b.co', last_name: 'McDonald' }).lastname, 'McDonald');
  assert.equal(normalizeContact({ email: 'a@b.co', last_name: 'MCDONALD' }).lastname, 'Mcdonald');
  assert.equal(normalizeContact({ email: 'a@b.co', first_name: 'anne-marie' }).firstname, 'Anne-Marie');
});

test('dead letter: drops the line number n8n appends to Code node errors', () => {
  const dl = shapeDeadLetter({ execution: { id: 1, error: { message: 'search contacts by email failed after 5 attempts: HTTP 503 [line 61]' } }, workflow: { name: 'F' } }, null);
  assert.equal(dl.error, 'search contacts by email failed after 5 attempts: HTTP 503');
  assert.match(alertEmail({ ...dl, kind: 'invariant', id: 7 }, { replayUrl: 'http://n8n/webhook/kit-replay' }).text, /"ids":\[7\],"release":true/);
});

test('digest: counts claims stuck in flight past the lease', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const keys = [
    { scope: 'form', status: 'processing', received_at: '2026-12-07T09:30:00Z', createdAt: '2026-12-07T09:30:00Z' },
    { scope: 'form', status: 'processing', received_at: '2026-12-07T09:59:00Z', createdAt: '2026-12-07T09:59:00Z' },
  ];
  assert.equal(digestStats({ keys, deadLetters: [], schedules: [], now }).stuck, 1);
});

test('stuck claims: past the lease, delivery claims become replayable dead letters; locks and finished ones do not', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const rows = [
    { id: 1, scope: 'form', status: 'processing', key: 'evt:a', webhook: 'form-kit', payload: '{"a":1}', received_at: '2026-12-07T09:30:00Z', execution_id: '77' },
    { id: 2, scope: 'lock', status: 'received', key: 'create:a@b.co', received_at: '2026-12-07T09:30:00Z' },
    { id: 3, scope: 'form', status: 'processing', key: 'evt:b', received_at: '2026-12-07T09:58:00Z' },
    { id: 4, scope: 'form', status: 'done', key: 'evt:c', received_at: '2026-12-07T08:00:00Z' },
  ];
  const stuck = findExpired(rows, now);
  assert.deepEqual(stuck.map((r) => r.id), [1]);
  const dl = stuckDeadLetter(stuck[0]);
  assert.equal(dl.kind, 'stuck');
  assert.equal(dl.replayable, true);
  assert.equal(dl.claim_status, 'failed');
  assert.equal(dl.workflow, 'Webhook form-kit');
  assert.match(dl.error, /still processing after 10 minutes/);
});
