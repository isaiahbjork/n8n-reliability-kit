// Loads the kit into a running n8n.
//
//   node scripts/provision.mjs                 local stack: owner account (first run), empty tables,
//                                              SMTP to the Mailpit container, every workflow incl. examples
//   node scripts/provision.mjs --fast          same, with the chaos run's schedules (sync every 20 s,
//                                              monitor every 10 s)
//   node scripts/provision.mjs --production --smtp-credential "Postmark SMTP"
//                                              your own n8n: creates missing tables and keeps their rows,
//                                              updates the Kit workflows in place (same ids, so error-workflow
//                                              settings elsewhere keep working), imports no examples
//
// N8N_URL, N8N_OWNER_EMAIL and N8N_OWNER_PASSWORD say where and as whom. The replay and digest
// webhooks require an X-Kit-Key header: KIT_ADMIN_KEY if set, otherwise a random key saved in
// .run/admin-key (local only, git-ignored).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { connect, root, tables } from './lib-n8n.mjs';

const args = process.argv.slice(2);
const FAST = args.includes('--fast');
const PRODUCTION = args.includes('--production');
const KEEP_DATA = PRODUCTION || args.includes('--keep-data');
const smtpName = args.includes('--smtp-credential') ? args[args.indexOf('--smtp-credential') + 1] : null;
if (PRODUCTION && !smtpName) throw new Error('--production needs --smtp-credential "<name of an SMTP credential in your n8n>"');
if (PRODUCTION && FAST) throw new Error('--fast is for the local chaos run, not --production');

const n8n = await connect();
const { api, project } = n8n;
const load = (f) => JSON.parse(fs.readFileSync(path.join(root, 'workflows', f), 'utf8'));
fs.mkdirSync(path.join(root, '.run'), { recursive: true });

// ---- data tables
const schema = load('tables.json');
const existing = await tables(n8n);
const tableIds = {};
for (const [name, cols] of Object.entries(schema)) {
  const found = existing.find((t) => t.name === name);
  if (found && KEEP_DATA) {
    // Keep the rows; add any column a newer version of the kit needs.
    const have = new Set((await api('GET', `/projects/${project.id}/data-tables/${found.id}/columns`)).map((c) => c.name));
    for (const col of cols.filter((c) => !have.has(c.name))) {
      await api('POST', `/projects/${project.id}/data-tables/${found.id}/columns`, col);
    }
    tableIds[name] = found.id;
    continue;
  }
  if (found) await api('DELETE', `/projects/${project.id}/data-tables/${found.id}`);
  const t = await api('POST', `/projects/${project.id}/data-tables`, { name, columns: cols });
  tableIds[name] = t.id;
}

// ---- credentials
const creds = await api('GET', '/credentials');
let smtp;
if (smtpName) {
  smtp = creds.find((c) => c.name === smtpName && c.type === 'smtp');
  if (!smtp) throw new Error(`no SMTP credential named "${smtpName}" in this n8n`);
} else {
  smtp =
    creds.find((c) => c.name === 'Mailpit SMTP (local)') ??
    (await api('POST', '/credentials', {
      name: 'Mailpit SMTP (local)',
      type: 'smtp',
      data: { user: '', password: '', host: process.env.SMTP_HOST || 'relkit-mailpit', port: 1025, secure: false, disableStartTls: true },
    }));
}
const keyFile = path.join(root, '.run', 'admin-key');
const adminKey =
  process.env.KIT_ADMIN_KEY ||
  (fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : crypto.randomBytes(24).toString('hex'));
if (!process.env.KIT_ADMIN_KEY) fs.writeFileSync(keyFile, adminKey + '\n', { mode: 0o600 });
const adminCredData = { name: 'X-Kit-Key', value: adminKey };
let adminCred = creds.find((c) => c.name === 'Kit admin key (X-Kit-Key)');
if (adminCred) await api('PATCH', `/credentials/${adminCred.id}`, { name: adminCred.name, type: 'httpHeaderAuth', data: adminCredData });
else adminCred = await api('POST', '/credentials', { name: 'Kit admin key (X-Kit-Key)', type: 'httpHeaderAuth', data: adminCredData });

// ---- workflows
const KIT = [
  'kit-idempotent-intake.json',
  'kit-upsert-contact.json',
  'kit-guarded-call.json',
  'kit-heartbeat.json',
  'kit-dead-letter.json',
  'kit-replay.json',
  'kit-heartbeat-monitor.json',
  'kit-daily-digest.json',
];
const EXAMPLES = ['example-form-to-crm-typical.json', 'example-form-to-crm-kit.json', 'example-nightly-sync.json'];
const order = PRODUCTION ? KIT : [...KIT, ...EXAMPLES];
const current = await api('GET', '/workflows');
if (!PRODUCTION) {
  for (const w of current) {
    if (!/^(Kit|Example) · /.test(w.name)) continue;
    if (w.active) await api('POST', `/workflows/${w.id}/deactivate`, {}).catch(() => {});
    await api('POST', `/workflows/${w.id}/archive`, {}).catch(() => {});
    await api('DELETE', `/workflows/${w.id}`).catch(() => {});
  }
}

const ids = {};
const saved = {};
for (const f of order) {
  const wf = load(f);
  for (const n of wf.nodes) {
    if (n.type === 'n8n-nodes-base.emailSend') n.credentials = { smtp: { id: smtp.id, name: smtp.name } };
    if (n.type === 'n8n-nodes-base.webhook' && n.parameters.authentication === 'headerAuth') {
      n.credentials = { httpHeaderAuth: { id: adminCred.id, name: adminCred.name } };
    }
    if (n.type === 'n8n-nodes-base.executeWorkflow') {
      const target = n.parameters.workflowId.cachedResultName;
      if (!ids[target]) throw new Error(`${wf.name}: sub-workflow "${target}" must be imported before it`);
      n.parameters.workflowId.value = ids[target];
      n.parameters.workflowId.cachedResultUrl = `/workflow/${ids[target]}`;
    }
    if (FAST && n.type === 'n8n-nodes-base.scheduleTrigger') {
      if (wf.name === 'Kit · Heartbeat monitor') n.parameters.rule = { interval: [{ field: 'seconds', secondsInterval: 10 }] };
      if (wf.name === 'Example · Nightly CRM sync') n.parameters.rule = { interval: [{ field: 'seconds', secondsInterval: 20 }] };
    }
  }
  const isTop = !wf.nodes.some((n) => n.type === 'n8n-nodes-base.executeWorkflowTrigger' || n.type === 'n8n-nodes-base.errorTrigger');
  if (isTop && wf.name !== 'Example · Form to CRM (typical build)' && ids['Kit · Dead letter']) {
    wf.settings.errorWorkflow = ids['Kit · Dead letter'];
  }
  const prior = PRODUCTION ? current.find((w) => w.name === wf.name) : null;
  if (prior) {
    const full = await api('GET', `/workflows/${prior.id}`);
    saved[wf.name] = await api('PATCH', `/workflows/${prior.id}`, { name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: wf.settings, versionId: full.versionId });
  } else {
    saved[wf.name] = await api('POST', '/workflows', wf);
  }
  ids[wf.name] = saved[wf.name].id;
}

// ---- schedule registry for the example nightly sync (once a day; every 20 s with --fast)
const now = new Date().toISOString();
if (!PRODUCTION) {
  const rows = await api('GET', `/projects/${project.id}/data-tables/${tableIds.kit_schedules}/rows?take=10`);
  if (!rows.data.some((r) => r.workflow === 'Example · Nightly CRM sync')) {
    await api('POST', `/projects/${project.id}/data-tables/${tableIds.kit_schedules}/insert`, {
      data: [{ workflow: 'Example · Nightly CRM sync', cadence_seconds: FAST ? 20 : 86400, grace_seconds: FAST ? 10 : 1800, watch_since: now, enabled: true }],
      returnType: 'count',
    });
  }
}

// ---- publish, sub-workflows first: n8n 3 only runs published sub-workflows
for (const name of Object.keys(saved)) {
  await api('POST', `/workflows/${saved[name].id}/activate`, { versionId: saved[name].versionId });
}

const out = { base: n8n.base, fast: FAST, production: PRODUCTION, workflows: ids, tables: tableIds, project: project.id, provisioned_at: now };
fs.writeFileSync(path.join(root, '.run', 'provisioned.json'), JSON.stringify(out, null, 2));
console.log(`provisioned ${Object.keys(ids).length} workflows and ${Object.keys(tableIds).length} tables${FAST ? ' (fast schedules)' : ''}${PRODUCTION ? ' (production: data kept, no examples)' : ''}`);
if (!process.env.KIT_ADMIN_KEY) console.log('replay and digest webhooks need header X-Kit-Key (the key is in .run/admin-key)');
if (!PRODUCTION) console.log(`editor: ${n8n.base}/workflow/${ids['Example · Form to CRM (with the kit)']}`);
