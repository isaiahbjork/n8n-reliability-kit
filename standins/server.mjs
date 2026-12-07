// Local stand-ins for the services the example flows call. No dependencies.
//
//   /naive/crm/v3/...  and  /kit/crm/v3/...   two separate HubSpot-shaped CRM accounts, one per flow
//   POST /_chaos       failure injection for both: { fail_rate, outage_ms, latency_ms, search_lag_ms }
//   GET  /_stats       live counts for the console;  GET /_dump  every record;  POST /_reset
//   POST /_progress    the chaos script reports what it has sent and what the kit has done
//   GET  /             the console page (standins/console.html)
//
// Like HubSpot, search is eventually consistent: a new contact shows up in search results only after
// search_lag_ms (1 s by default). Unlike HubSpot, the CRM does not reject a second contact with the
// same email; many CRMs (Pipedrive, Close, Salesforce leads) don't either, and that is the case the
// kit has to handle.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.STANDINS_PORT || 45710);

const chaos = { fail_rate: 0, outage_until: 0, latency_ms: 0, search_lag_ms: 1000 };
let progress = {};
const tenants = {};
const tenant = (name) => (tenants[name] ??= { seq: 100, contacts: new Map(), deals: new Map(), served: { ok: 0, failed: 0 } });

const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const error = (status, message, category) => ({ status, body: { status: 'error', message, category, correlationId: crypto.randomUUID() } });

function record(t, props) {
  const id = String(++t.seq);
  const at = now();
  return { id, properties: { ...props, hs_object_id: id, createdate: at, lastmodifieddate: at }, createdAt: at, updatedAt: at, archived: false };
}

function matches(rec, filters) {
  return filters.every((f) => {
    const v = rec.properties[f.propertyName];
    if (f.operator === 'EQ') return String(v ?? '').toLowerCase() === String(f.value ?? '').toLowerCase();
    if (f.operator === 'HAS_PROPERTY') return v !== undefined && v !== '';
    throw new Error(`operator ${f.operator} is not supported by this stand-in`);
  });
}

function crm(t, method, parts, body) {
  const [, , objects, type, idOrAction, action] = parts; // crm v3 objects <type> ...
  if (objects !== 'objects' || !['contacts', 'deals'].includes(type)) return error(404, 'Unknown object type', 'OBJECT_NOT_FOUND');
  const store = type === 'contacts' ? t.contacts : t.deals;
  if (method === 'POST' && !idOrAction) {
    if (!body?.properties) return error(400, 'properties is required', 'VALIDATION_ERROR');
    const rec = record(t, body.properties);
    store.set(rec.id, rec);
    return { status: 201, body: rec };
  }
  if (method === 'GET' && !idOrAction) {
    const all = [...store.values()].filter((r) => !r.archived);
    return { status: 200, body: { results: all.slice(0, Number(body?.limit) || 10), total: all.length } };
  }
  if (method === 'POST' && idOrAction === 'search') {
    const lag = Date.now() - chaos.search_lag_ms;
    const groups = body?.filterGroups ?? [];
    const results = [...store.values()].filter(
      (r) => !r.archived && Date.parse(r.createdAt) <= lag && (groups.length === 0 || groups.some((g) => matches(r, g.filters ?? []))),
    );
    return { status: 200, body: { total: results.length, results: results.slice(0, body?.limit ?? 10) } };
  }
  if (method === 'POST' && idOrAction === 'batch' && action === 'upsert') {
    const results = [];
    for (const input of body?.inputs ?? []) {
      if (!input.idProperty || !input.id) return error(400, 'idProperty and id are required', 'VALIDATION_ERROR');
      const found = [...store.values()].find((r) => r.properties[input.idProperty] === input.id);
      if (found) {
        Object.assign(found.properties, input.properties, { lastmodifieddate: now() });
        found.updatedAt = now();
        results.push({ ...found, new: false });
      } else {
        const rec = record(t, { ...input.properties, [input.idProperty]: input.id });
        store.set(rec.id, rec);
        results.push({ ...rec, new: true });
      }
    }
    return { status: 200, body: { status: 'COMPLETE', results } };
  }
  if (method === 'PATCH' && idOrAction) {
    const rec = store.get(idOrAction);
    if (!rec) return error(404, `Object ${idOrAction} not found`, 'OBJECT_NOT_FOUND');
    Object.assign(rec.properties, body?.properties ?? {}, { lastmodifieddate: now() });
    rec.updatedAt = now();
    return { status: 200, body: rec };
  }
  if (method === 'GET' && idOrAction) {
    const rec = store.get(idOrAction);
    return rec ? { status: 200, body: rec } : error(404, `Object ${idOrAction} not found`, 'OBJECT_NOT_FOUND');
  }
  return error(405, `${method} not supported here`, 'METHOD_NOT_ALLOWED');
}

function normEmail(e) {
  return String(e ?? '').trim().toLowerCase();
}

function stats() {
  const out = {};
  for (const [name, t] of Object.entries(tenants)) {
    const byEmail = new Map();
    for (const c of t.contacts.values()) {
      const k = normEmail(c.properties.email) || c.properties.phone;
      byEmail.set(k, (byEmail.get(k) ?? 0) + 1);
    }
    const dupContacts = [...byEmail.values()].reduce((n, v) => n + (v - 1), 0);
    out[name] = {
      contacts: t.contacts.size,
      people: byEmail.size,
      duplicate_contacts: dupContacts,
      deals: t.deals.size,
      crm_errors: t.served.failed,
      crm_calls: t.served.ok + t.served.failed,
    };
  }
  return { at: now(), chaos: { ...chaos, outage: Date.now() < chaos.outage_until }, tenants: out, progress };
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { __invalid: text.slice(0, 200) };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', ...headers });
    res.end(JSON.stringify(body));
  };
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/console')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(here, 'console.html')));
    }
    if (url.pathname === '/_stats') return send(200, stats());
    if (url.pathname === '/_dump') {
      const dump = {};
      for (const [n, t] of Object.entries(tenants)) dump[n] = { contacts: [...t.contacts.values()], deals: [...t.deals.values()], served: t.served };
      return send(200, dump);
    }
    if (url.pathname === '/_reset' && req.method === 'POST') {
      for (const k of Object.keys(tenants)) delete tenants[k];
      progress = {};
      Object.assign(chaos, { fail_rate: 0, outage_until: 0, latency_ms: 0, search_lag_ms: 1000 });
      return send(200, { ok: true });
    }
    if (url.pathname === '/_chaos' && req.method === 'POST') {
      const b = (await readBody(req)) ?? {};
      if (b.fail_rate !== undefined) chaos.fail_rate = Number(b.fail_rate);
      if (b.latency_ms !== undefined) chaos.latency_ms = Number(b.latency_ms);
      if (b.search_lag_ms !== undefined) chaos.search_lag_ms = Number(b.search_lag_ms);
      if (b.outage_ms !== undefined) chaos.outage_until = Date.now() + Number(b.outage_ms);
      return send(200, stats().chaos);
    }
    if (url.pathname === '/_progress' && req.method === 'POST') {
      Object.assign(progress, (await readBody(req)) ?? {});
      return send(200, { ok: true });
    }
    const parts = url.pathname.split('/').filter(Boolean); // [tenant, 'crm', 'v3', 'objects', type, ...]
    if (parts[1] === 'crm' && parts[2] === 'v3') {
      const t = tenant(parts[0]);
      const body = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req);
      if (chaos.latency_ms) await sleep(chaos.latency_ms * (0.5 + Math.random()));
      if (Date.now() < chaos.outage_until) {
        t.served.failed++;
        const e = error(503, 'Service temporarily unavailable', 'SERVICE_UNAVAILABLE');
        return send(e.status, e.body);
      }
      if (Math.random() < chaos.fail_rate) {
        t.served.failed++;
        const e = error(500, 'Internal error', 'INTERNAL_ERROR');
        return send(e.status, e.body);
      }
      const r = crm(t, req.method, parts.slice(1), body);
      if (r.status < 400) t.served.ok++;
      else t.served.failed++;
      return send(r.status, r.body);
    }
    send(404, { status: 'error', message: `no stand-in at ${url.pathname}` });
  } catch (e) {
    send(500, { status: 'error', message: e.message });
  }
});

server.listen(PORT, () => console.log(`stand-ins on http://localhost:${PORT}`));
