// The chaos run: the same messy webhook traffic into the typical build and into the kit, then a
// count of what each one left in its CRM.
//
//   node scripts/chaos.mjs                  200 submissions, the full run (about 2.5 minutes)
//   node scripts/chaos.mjs --submissions 40 --no-outage --assert    the CI end-to-end test
//
// Needs the stack from `npm run up -- --fast`.
//
// What goes wrong on purpose (seeded, so every run sends the same traffic):
// - 30% of submissions are delivered twice, 0.3 to 8 s apart (provider retries);
// - 20% come from an older form embed with no submission id, and each delivery has a new delivered_at;
// - some people submit twice with a new phone or company, and for some of them the first submission
//   arrives after the second;
// - emails and phones arrive in different spellings ("Dana.W@Example.com ", "(415) 555-0142");
// - 2% were charged an amount that doesn't match seats, price and coupon;
// - 5% of CRM calls answer 500, and the CRM is down (503) for 12 s in the middle;
// - the nightly sync is switched off 15 s in, which raises no error anywhere.
import fs from 'node:fs';
import path from 'node:path';
import { connect, root, rows } from './lib-n8n.mjs';
import { normalizeEmail, normalizePhone } from '../lib/contact.js';
import { orderTotalCents } from '../examples/registration.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? dflt : process.argv[i + 1];
};
const flag = (name) => process.argv.includes('--' + name);
const N = Number(arg('submissions', 200));
const SEED = Number(arg('seed', 7));
const SPREAD_MS = Number(arg('spread', Math.max(10000, N * 500)));
const OUTAGE = !flag('no-outage');
const ASSERT = flag('assert');
const N8N = `http://localhost:${process.env.N8N_PORT || 45678}`;
const STANDINS = `http://localhost:${process.env.STANDINS_PORT || 45710}`;
const MAILPIT = `http://localhost:${process.env.MAILPIT_PORT || 45725}`;

// ---------------------------------------------------------------- traffic
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const FIRST = ['Dana', 'Marcus', 'Priya', 'Owen', 'Lucia', 'Theo', 'Hana', 'Jonah', 'Amara', 'Felix', 'Noor', 'Callum', 'Rosa', 'Idris', 'Maren', 'Silas', 'Tessa', 'Ravi', 'Elena', 'Bram', 'Wren', 'Kofi', 'Ines', 'Arlo', 'Yara', 'Declan', 'Mei', 'Tomas', 'Esme', 'Jalen'];
const LAST = ['Whitfield', 'Okafor', 'Lindqvist', 'Moreau', 'Castellano', 'Brennan', 'Sato', 'Halvorsen', 'Adeyemi', 'Kowalski', 'Ferreira', 'Nakamura', 'Ashworth', 'Delacroix', 'Mbeki', 'Varga', 'Quinlan', 'Rasmussen', 'Patel', 'Oyelaran'];
const COMPANIES = ['Larkspur Dental', 'Northgate Freight', 'Copperline Studio', 'Briar & Vale Law', 'Fieldstone Roofing', 'Harbor Pediatrics', 'Juniper Analytics', 'Kestrel Logistics', 'Mapleton Vet Clinic', 'Orchard Lane Bakery', 'Pinecrest Hydraulics', 'Quarry Hill Builders', 'Saltmarsh Outfitters', 'Tidewater Insurance', 'Upland Coffee Roasters', 'Westbrook Property Group'];
const WORKSHOPS = [
  ['Automation workshop', 24900],
  ['n8n for operations teams', 19900],
  ['CRM cleanup clinic', 14900],
];
const variant = (email) => pick([email, email.toUpperCase(), ' ' + email + ' ', email.replace(/^./, (c) => c.toUpperCase())]);
const phoneVariant = (digits) => pick([`(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`, `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`, `+1 ${digits}`, `1${digits}`, digits]);

const T0 = Date.parse('2026-12-06T15:00:00Z');
const people = [];
const submissions = [];
const repeaters = Math.round(N * 0.175);
const nPeople = N - repeaters;
for (let p = 0; p < nPeople; p++) {
  const first = pick(FIRST);
  const last = pick(LAST);
  const domain = pick(['example.com', 'example.org', 'example.net']);
  const email = `${first}.${last}${p}@${domain}`.toLowerCase();
  const digits = '415555' + String(1000 + p).padStart(4, '0');
  people.push({ id: p, first, last, email, digits, company: pick(COMPANIES) });
}
let seq = 0;
function makeSubmission(person, at, overrides = {}) {
  const [workshop, unit] = pick(WORKSHOPS);
  const seats = 1 + Math.floor(rand() * 5);
  const coupon = seats >= 3 && rand() < 0.5 ? 'TEAM10' : rand() < 0.2 ? 'EARLY50' : null;
  const sub = {
    submission_id: null,
    form: 'workshop-signup',
    workshop,
    submitted_at: new Date(at).toISOString(),
    name: `${person.first} ${person.last}`,
    email: variant(person.email),
    phone: phoneVariant(overrides.digits ?? person.digits),
    company: overrides.company ?? person.company,
    seats,
    unit_price_cents: unit,
    coupon,
    amount_paid_cents: 0,
  };
  sub.amount_paid_cents = orderTotalCents(sub);
  seq++;
  if (rand() < 0.8) sub.submission_id = 'sub_' + String(10000 + seq);
  else delete sub.submission_id;
  return sub;
}
for (const person of people) {
  const at = T0 + Math.floor(rand() * SPREAD_MS);
  submissions.push({ person: person.id, sub: makeSubmission(person, at), sendAt: at - T0 });
}
// Repeat submitters: a second form with a new phone or company, 1-20 s after the first.
const repeatIds = [...people].sort(() => rand() - 0.5).slice(0, repeaters).map((p) => p.id);
for (const pid of repeatIds) {
  const person = people[pid];
  const firstSub = submissions.find((s) => s.person === pid);
  const gap = 1000 + Math.floor(rand() * 19000);
  const changes = rand() < 0.5 ? { digits: '628555' + String(2000 + pid).padStart(4, '0') } : { company: pick(COMPANIES.filter((c) => c !== person.company)) };
  const at = Date.parse(firstSub.sub.submitted_at) + gap;
  const s2 = { person: pid, sub: makeSubmission(person, at, changes), sendAt: at - T0, latest: true };
  submissions.push(s2);
  // For about a third of them the first form arrives after the second (a provider's retry queue).
  if (rand() < 0.35) firstSub.sendAt = s2.sendAt + 300 + Math.floor(rand() * 3000);
}
// Payment mismatches: about 2%, the coupon recorded but the full price charged.
const mismatched = new Set();
for (const s of submissions) {
  if (mismatched.size >= Math.max(1, Math.round(N * 0.02))) break;
  if (s.sub.seats >= 2 && !s.latest && rand() < 0.1) {
    s.sub.coupon = 'TEAM10';
    s.sub.amount_paid_cents = s.sub.seats * s.sub.unit_price_cents;
    mismatched.add(s.sub);
  }
}
// Deliveries: every submission once, 30% twice.
const deliveries = [];
for (const s of submissions) {
  deliveries.push({ s, at: s.sendAt, attempt: 1 });
  if (rand() < 0.3) deliveries.push({ s, at: s.sendAt + 300 + Math.floor(rand() * 7700), attempt: 2 });
}
deliveries.sort((a, b) => a.at - b.at);

// ---------------------------------------------------------------- helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = async (url, opts = {}) => {
  const r = await fetch(url, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) } });
  const t = await r.text();
  try {
    return { status: r.status, body: JSON.parse(t) };
  } catch {
    return { status: r.status, body: t };
  }
};
const post = (url, body, headers = {}) => j(url, { method: 'POST', body: JSON.stringify(body ?? {}), headers });
const ADMIN = { 'X-Kit-Key': process.env.KIT_ADMIN_KEY || fs.readFileSync(path.join(root, '.run', 'admin-key'), 'utf8').trim() };
const progress = (p) => post(`${STANDINS}/_progress`, p).catch(() => {});
const log = (...a) => console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1).padStart(5)}s]`, ...a);

const n8n = await connect({ base: N8N });
const prov = JSON.parse(fs.readFileSync(path.join(root, '.run/provisioned.json'), 'utf8'));
if (!prov.fast) throw new Error('provision with --fast first: PROVISION_ARGS=--fast npm run up');
const nightlyId = prov.workflows['Example · Nightly CRM sync'];
let startedAt = Date.now();

async function kitCounts() {
  const [keys, dl] = await Promise.all([rows(n8n, 'kit_keys'), rows(n8n, 'kit_dead_letters')]);
  const forms = keys.filter((k) => k.scope === 'form');
  return {
    keys: forms,
    deadLetters: dl,
    inFlight: forms.filter((k) => k.status === 'received' || k.status === 'processing').length,
    duplicatesBlocked: forms.filter((k) => k.status === 'duplicate').length,
    dlqOpen: dl.filter((d) => d.status === 'open').length,
    dlqHeld: dl.filter((d) => d.status === 'open' && d.kind === 'invariant').length,
    replayed: dl.filter((d) => d.status === 'replayed').length,
  };
}
async function waitQuiet(label, maxMs = 120000) {
  const t = Date.now();
  let quietSince = null;
  while (Date.now() - t < maxMs) {
    const c = await kitCounts();
    await progress({ dlq_open: c.dlqOpen, dlq_held: c.dlqHeld, replayed: c.replayed, duplicates_blocked: c.duplicatesBlocked, in_flight: c.inFlight });
    if (c.inFlight === 0) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince > 4000) return c;
    } else quietSince = null;
    await sleep(1000);
  }
  throw new Error(`${label}: runs still in flight after ${maxMs / 1000} s`);
}

// ---------------------------------------------------------------- run
await post(`${STANDINS}/_reset`);
await fetch(`${MAILPIT}/api/v1/messages`, { method: 'DELETE' });
console.log(`traffic: ${submissions.length} submissions from ${people.length} people, ${deliveries.length} deliveries, ${mismatched.size} payment mismatches`);

// The nightly sync must have succeeded at least once before it is switched off.
for (let i = 0; ; i++) {
  const sched = (await rows(n8n, 'kit_schedules'))[0];
  if (sched?.last_success_at) break;
  if (i > 60) throw new Error('the nightly sync never wrote a heartbeat; is the stack provisioned with --fast?');
  await sleep(1000);
}

await post(`${STANDINS}/_chaos`, { fail_rate: 0.05, search_lag_ms: 1000 });
startedAt = Date.now();
await progress({ phase: 'traffic', started_at: new Date(startedAt).toISOString(), total: deliveries.length, sent: 0, submissions: submissions.length, outage_at: null, schedule_off_at: null, silent_alert_at: null });
log(`sending; CRM fails 5% of calls${OUTAGE ? ', and goes down for 12 s at 25 s' : ''}`);

const acks = { typical: [], kit: [] };
const statuses = { typical: {}, kit: {} };
let sent = 0;
const timers = [];
const switchOffAt = Math.min(15000, SPREAD_MS / 3);
let scheduleOffAt = null;
timers.push(
  sleep(switchOffAt).then(async () => {
    await n8n.api('POST', `/workflows/${nightlyId}/deactivate`, {});
    scheduleOffAt = Date.now();
    await progress({ schedule_off_at: new Date(scheduleOffAt).toISOString() });
    log('nightly sync switched off (no error is raised for this)');
  }),
);
if (OUTAGE) {
  timers.push(
    sleep(25000).then(async () => {
      await post(`${STANDINS}/_chaos`, { outage_ms: 12000 });
      await progress({ outage_at: new Date().toISOString() });
      log('CRM down for 12 s');
    }),
  );
}
// Live counters for the console while traffic is going out.
let polling = false;
let alertSeenAt = null;
const ticker = setInterval(async () => {
  if (polling) return;
  polling = true;
  try {
    const c = await kitCounts();
    const update = { dlq_open: c.dlqOpen, dlq_held: c.dlqHeld, replayed: c.replayed, duplicates_blocked: c.duplicatesBlocked, in_flight: c.inFlight };
    if (!alertSeenAt) {
      const list = (await j(`${MAILPIT}/api/v1/messages?limit=50`)).body.messages ?? [];
      const m = list.find((x) => /hasn't run/.test(x.Subject));
      if (m) update.silent_alert_at = alertSeenAt = m.Created;
    }
    await progress(update);
  } catch {
    // the next tick tries again
  } finally {
    polling = false;
  }
}, 2000);
const sends = deliveries.map((d) =>
  sleep(d.at).then(async () => {
    const body = { ...d.s.sub, delivered_at: new Date().toISOString() };
    const send = async (flow, url) => {
      const t = performance.now();
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        await r.text();
        acks[flow].push(performance.now() - t);
        statuses[flow][r.status] = (statuses[flow][r.status] ?? 0) + 1;
      } catch (e) {
        statuses[flow][e.code || 'error'] = (statuses[flow][e.code || 'error'] ?? 0) + 1;
      }
    };
    await Promise.all([send('typical', `${N8N}/webhook/form-typical`), send('kit', `${N8N}/webhook/form-kit`)]);
    sent++;
    if (sent % 10 === 0 || sent === deliveries.length) await progress({ sent });
  }),
);
await Promise.all([...sends, ...timers]);
clearInterval(ticker);
log(`all ${deliveries.length} deliveries sent to both flows`);
await progress({ phase: 'settling', sent });
const settled = await waitQuiet('after traffic');
await post(`${STANDINS}/_chaos`, { fail_rate: 0 });
log(`settled: ${settled.dlqOpen} dead letters (${settled.dlqHeld} held by the payment check)`);
const beforeReplay = await (await fetch(`${STANDINS}/_dump`)).json();

// Silent schedule: wait for the heartbeat alert.
let silentAlert = null;
for (let i = 0; i < 120 && !silentAlert; i++) {
  const list = (await j(`${MAILPIT}/api/v1/messages?limit=200`)).body.messages ?? [];
  silentAlert = list.find((m) => /hasn't run/.test(m.Subject));
  if (!silentAlert) await sleep(1000);
}
if (silentAlert) {
  await progress({ silent_alert_at: silentAlert.Created });
  log(`silence alert: "${silentAlert.Subject}"`);
}

await progress({ phase: 'replay' });
const replay = await post(`${N8N}/webhook/kit-replay`, {}, ADMIN);
const replaySummary = Array.isArray(replay.body) ? replay.body[0] : replay.body;
await progress({ replay_at: new Date().toISOString(), replay_count: replaySummary?.replayed ?? 0 });
log(`replay: re-posted ${replaySummary?.replayed ?? 0} dead letters`);
await sleep(2000);
const afterReplay = await waitQuiet('after replay');
// A person fixes one held registration (charges the right amount) and releases it.
let release = null;
const held = afterReplay.deadLetters.find((d) => d.status === 'open' && d.kind === 'invariant');
if (held) {
  const fixed = JSON.parse(held.payload);
  fixed.amount_paid_cents = orderTotalCents(fixed);
  const dealsBefore = (await (await fetch(`${STANDINS}/_stats`)).json()).tenants.kit?.deals ?? 0;
  const r = await post(`${N8N}/webhook/kit-replay`, { ids: [held.id], release: true, payload: fixed }, ADMIN);
  await sleep(2000);
  await waitQuiet('after release');
  const dealsAfter = (await (await fetch(`${STANDINS}/_stats`)).json()).tenants.kit?.deals ?? 0;
  release = { dead_letter: held.id, key: held.key, answer: Array.isArray(r.body) ? r.body[0] : r.body, deals_added: dealsAfter - dealsBefore };
  log(`released held ${held.key} with the corrected amount: ${release.deals_added} deal added`);
}
await progress({ phase: 'digest' });
const digest = await post(`${N8N}/webhook/kit-digest`, {}, ADMIN);
const digestBody = Array.isArray(digest.body) ? digest.body[0] : digest.body;
await progress({ digest_at: new Date().toISOString(), dlq_open: afterReplay.dlqOpen, dlq_held: afterReplay.dlqHeld, replayed: afterReplay.replayed });
log(`digest: ${digestBody?.subject ?? JSON.stringify(digest.body).slice(0, 200)}`);

// ---------------------------------------------------------------- score
const dump = await (await fetch(`${STANDINS}/_dump`)).json();
const personOf = new Map();
for (const p of people) {
  personOf.set(p.email, p.id);
  personOf.set('+1' + p.digits, p.id);
}
for (const s of submissions) personOf.set(normalizePhone(s.sub.phone), s.person);
const identity = (email, submittedAt) => normalizeEmail(email) + '|' + submittedAt;
const expected = submissions.filter((s) => !mismatched.has(s.sub));
const latestByPerson = new Map();
for (const s of submissions) {
  if (mismatched.has(s.sub)) continue;
  const cur = latestByPerson.get(s.person);
  if (!cur || s.sub.submitted_at > cur.sub.submitted_at) latestByPerson.set(s.person, s);
}

function score(state) {
  const contactsByPerson = new Map();
  for (const c of state?.contacts ?? []) {
    const pid = personOf.get(normalizeEmail(c.properties.email)) ?? personOf.get(normalizePhone(c.properties.phone));
    if (pid === undefined) continue;
    (contactsByPerson.get(pid) ?? contactsByPerson.set(pid, []).get(pid)).push(c);
  }
  const dealIds = new Map();
  let wrongAmount = 0;
  for (const d of state?.deals ?? []) {
    const id = identity(d.properties.contact_email, d.properties.submitted_at);
    dealIds.set(id, (dealIds.get(id) ?? 0) + 1);
    // A deal for a mismatched registration at the amount that was wrongly charged. (A held one that
    // a person released with the corrected amount is right.)
    if ([...mismatched].some((m) => identity(m.email, m.submitted_at) === id && Number(d.properties.amount) === m.amount_paid_cents / 100)) wrongAmount++;
  }
  const lost = expected.filter((s) => !dealIds.has(identity(s.sub.email, s.sub.submitted_at))).length;
  const duplicateDeals = [...dealIds.values()].reduce((n, v) => n + v - 1, 0);
  const duplicateContacts = [...contactsByPerson.values()].reduce((n, cs) => n + cs.length - 1, 0);
  // Stale: the record you'd open (the most recently written one) doesn't show the person's latest form.
  let stale = 0;
  for (const [pid, s] of latestByPerson) {
    const cs = contactsByPerson.get(pid);
    if (!cs) continue;
    const shown = [...cs].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    if (normalizePhone(shown.properties.phone) !== normalizePhone(s.sub.phone) || shown.properties.company !== s.sub.company) stale++;
  }
  return {
    contacts: state?.contacts?.length ?? 0,
    duplicate_contacts: duplicateContacts,
    deals: state?.deals?.length ?? 0,
    duplicate_deals: duplicateDeals,
    lost_submissions: lost,
    wrong_amount_deals: wrongAmount,
    stale_contacts: stale,
  };
}
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]) : null;
};
const retries = afterReplay.keys.reduce((n, k) => {
  try {
    return n + (JSON.parse(k.result || '{}').retries || 0);
  } catch {
    return n;
  }
}, 0);
const report = {
  run_at: new Date(startedAt).toISOString(),
  seed: SEED,
  traffic: {
    submissions: submissions.length,
    people: people.length,
    deliveries: deliveries.length,
    delivered_twice: deliveries.filter((d) => d.attempt === 2).length,
    without_submission_id: submissions.filter((s) => !s.sub.submission_id).length,
    first_form_arrived_after_second: submissions.filter((s) => !s.latest && repeatIds.includes(s.person) && s.sendAt > (submissions.find((x) => x.latest && x.person === s.person)?.sendAt ?? Infinity)).length,
    payment_mismatches: mismatched.size,
    crm_fail_rate: 0.05,
    crm_outage_seconds: OUTAGE ? 12 : 0,
    crm_errors_served: { typical: dump.typical?.served.failed ?? 0, kit: dump.kit?.served.failed ?? 0 },
  },
  typical: { ...score(dump.typical), ack_ms_p50: pct(acks.typical, 50), ack_ms_p95: pct(acks.typical, 95), http: statuses.typical },
  kit: {
    before_replay: score(beforeReplay.kit),
    ...score(dump.kit),
    ack_ms_p50: pct(acks.kit, 50),
    ack_ms_p95: pct(acks.kit, 95),
    http: statuses.kit,
    duplicates_blocked: afterReplay.duplicatesBlocked,
    retries,
    dead_letters: afterReplay.deadLetters.length,
    dead_letters_replayed: afterReplay.replayed,
    held_for_a_person: afterReplay.dlqHeld,
    alert_emails: ((await j(`${MAILPIT}/api/v1/messages?limit=200`)).body.messages ?? []).filter((m) => /^\[n8n\] /.test(m.Subject) && !/hasn't run/.test(m.Subject)).length,
  },
  silent_schedule: {
    cadence_seconds: 20,
    grace_seconds: 10,
    monitor_every_seconds: 10,
    switched_off_at: scheduleOffAt ? new Date(scheduleOffAt).toISOString() : null,
    alert_at: silentAlert?.Created ?? null,
    seconds_to_alert: silentAlert && scheduleOffAt ? Math.round((Date.parse(silentAlert.Created) - scheduleOffAt) / 100) / 10 : null,
    alert_subject: silentAlert?.Subject ?? null,
  },
  release,
  digest: { subject: digestBody?.subject ?? null, explanation: digestBody?.explanation ?? null, usage: digestBody?.usage ?? null },
};
await progress({ phase: 'done', done_at: new Date().toISOString(), final: { typical: report.typical, kit: report.kit } });
fs.mkdirSync(path.join(root, 'executions'), { recursive: true });
const out = path.join(root, 'executions', ASSERT ? 'e2e-report.json' : 'chaos-report.json');
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');

const row = (label, a, b) => `| ${label} | ${a} | ${b} |`;
console.log(
  [
    '',
    '| | typical build | with the kit |',
    '|---|---|---|',
    row('Duplicate contacts', report.typical.duplicate_contacts, report.kit.duplicate_contacts),
    row('Duplicate deals', report.typical.duplicate_deals, report.kit.duplicate_deals),
    row('Submissions lost', report.typical.lost_submissions, `${report.kit.before_replay.lost_submissions} before replay, ${report.kit.lost_submissions} after`),
    row('Deals with a wrong amount', report.typical.wrong_amount_deals, report.kit.wrong_amount_deals),
    row('Contacts showing older data', report.typical.stale_contacts, report.kit.stale_contacts),
    row('Ack time p50 / p95 (ms)', `${report.typical.ack_ms_p50} / ${report.typical.ack_ms_p95}`, `${report.kit.ack_ms_p50} / ${report.kit.ack_ms_p95}`),
    '',
    `Switched-off schedule alerted after ${report.silent_schedule.seconds_to_alert ?? 'n/a'} s (cadence 20 s, grace 10 s, monitor every 10 s).`,
    `Report: ${path.relative(root, out)}`,
  ].join('\n'),
);

if (ASSERT) {
  const k = report.kit;
  const failures = [];
  if (k.duplicate_contacts) failures.push(`${k.duplicate_contacts} duplicate contacts`);
  if (k.duplicate_deals) failures.push(`${k.duplicate_deals} duplicate deals`);
  if (k.lost_submissions) failures.push(`${k.lost_submissions} lost submissions`);
  if (k.wrong_amount_deals) failures.push(`${k.wrong_amount_deals} deals with a wrong amount`);
  if (k.stale_contacts) failures.push(`${k.stale_contacts} contacts showing older data`);
  if (!report.silent_schedule.alert_at) failures.push('no alert for the switched-off schedule');
  if (release && release.deals_added !== 1) failures.push(`releasing a held registration added ${release.deals_added} deals, not 1`);
  if (failures.length) {
    console.error('FAIL: ' + failures.join(', '));
    process.exit(1);
  }
  console.log(`PASS: no duplicates, nothing lost, no wrong amounts, no stale contacts, silent schedule alerted${release ? ', held registration released' : ''}`);
}
