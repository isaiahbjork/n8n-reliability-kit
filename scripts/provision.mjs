// Loads the kit into a running n8n: owner account (first run only), the three Data Tables, an SMTP
// credential for the local mail catcher, every workflow in workflows/, the sub-workflow ids, the
// error workflow, and activation.
//
//   node scripts/provision.mjs            production schedules (nightly sync 02:00, monitor every 15 min)
//   node scripts/provision.mjs --fast     the chaos run's schedules (sync every 20 s, monitor every 10 s)
//
// Re-runnable: it replaces earlier copies of the kit's workflows and empties its tables.
import fs from 'node:fs';
import path from 'node:path';
import { connect, root, tables } from './lib-n8n.mjs';

const FAST = process.argv.includes('--fast');
const KEEP_DATA = process.argv.includes('--keep-data');
const n8n = await connect();
const { api, project } = n8n;
const load = (f) => JSON.parse(fs.readFileSync(path.join(root, 'workflows', f), 'utf8'));

// ---- data tables
const schema = load('tables.json');
const existing = await tables(n8n);
const tableIds = {};
for (const [name, cols] of Object.entries(schema)) {
  const found = existing.find((t) => t.name === name);
  if (found && KEEP_DATA) {
    tableIds[name] = found.id;
    continue;
  }
  if (found) await api('DELETE', `/projects/${project.id}/data-tables/${found.id}`);
  const t = await api('POST', `/projects/${project.id}/data-tables`, { name, columns: cols });
  tableIds[name] = t.id;
}

// ---- SMTP credential pointing at the Mailpit container
const creds = await api('GET', '/credentials');
const smtp =
  creds.find((c) => c.name === 'Mailpit SMTP (local)') ??
  (await api('POST', '/credentials', {
    name: 'Mailpit SMTP (local)',
    type: 'smtp',
    data: { user: '', password: '', host: process.env.SMTP_HOST || 'relkit-mailpit', port: 1025, secure: false, disableStartTls: true },
  }));

// ---- workflows
for (const w of await api('GET', '/workflows')) {
  if (!/^(Kit|Example) · /.test(w.name)) continue;
  if (w.active) await api('POST', `/workflows/${w.id}/deactivate`, {}).catch(() => {});
  await api('POST', `/workflows/${w.id}/archive`, {}).catch(() => {});
  await api('DELETE', `/workflows/${w.id}`).catch(() => {});
}

const order = [
  'kit-idempotent-intake.json',
  'kit-upsert-contact.json',
  'kit-guarded-call.json',
  'kit-heartbeat.json',
  'kit-dead-letter.json',
  'kit-replay.json',
  'kit-heartbeat-monitor.json',
  'kit-daily-digest.json',
  'example-form-to-crm-typical.json',
  'example-form-to-crm-kit.json',
  'example-nightly-sync.json',
];
const ids = {};
const created = {};
for (const f of order) {
  const wf = load(f);
  for (const n of wf.nodes) {
    if (n.type === 'n8n-nodes-base.emailSend') n.credentials = { smtp: { id: smtp.id, name: smtp.name } };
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
  const c = await api('POST', '/workflows', wf);
  ids[wf.name] = c.id;
  created[wf.name] = c;
}

// ---- schedule registry: the nightly sync is expected once a day (every 20 s in --fast)
const now = new Date().toISOString();
const scheduleRows = await api('GET', `/projects/${project.id}/data-tables/${tableIds.kit_schedules}/rows?take=10`);
if (!scheduleRows.data.some((r) => r.workflow === 'Example · Nightly CRM sync')) await api('POST', `/projects/${project.id}/data-tables/${tableIds.kit_schedules}/insert`, {
  data: [
    {
      workflow: 'Example · Nightly CRM sync',
      cadence_seconds: FAST ? 20 : 86400,
      grace_seconds: FAST ? 10 : 1800,
      watch_since: now,
      enabled: true,
    },
  ],
  returnType: 'count',
});

// ---- publish everything, sub-workflows first: n8n 3 only runs published sub-workflows
for (const name of Object.keys(created)) {
  const w = created[name];
  await api('POST', `/workflows/${w.id}/activate`, { versionId: w.versionId });
}

const out = { base: n8n.base, fast: FAST, workflows: ids, tables: tableIds, project: project.id, provisioned_at: now };
fs.mkdirSync(path.join(root, '.run'), { recursive: true });
fs.writeFileSync(path.join(root, '.run', 'provisioned.json'), JSON.stringify(out, null, 2));
console.log(`provisioned ${Object.keys(ids).length} workflows and ${Object.keys(tableIds).length} tables${FAST ? ' (fast schedules)' : ''}`);
console.log(`editor: ${n8n.base}/workflow/${ids['Example · Form to CRM (with the kit)']}`);
