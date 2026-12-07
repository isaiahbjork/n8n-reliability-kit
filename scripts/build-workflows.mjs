// Generates workflows/*.json from code. The logic that matters lives in lib/*.js and
// examples/*.js; this script inlines those files into Code nodes, so n8n runs exactly the code the
// unit tests cover.
//
//   node scripts/build-workflows.mjs
//
// The JSON holds no credentials and no ids from any n8n instance. Execute Workflow nodes name the
// sub-workflow they call (cachedResultName); scripts/provision.mjs fills in the ids on import.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
// Stable ids, so a rebuild only changes what changed.
const stableId = (...parts) => {
  const h = crypto.createHash('sha1').update(parts.join('\u0000')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// ------------------------------------------------------------------ inlining
function inline(...files) {
  return files
    .map((f) => {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      const body = src
        .split('\n')
        .filter((l) => !/^import\s/.test(l))
        .map((l) => l.replace(/^export (?=(async )?function|const|class)/, ''))
        .join('\n')
        .trim();
      return `// ---- ${f} (inlined by scripts/build-workflows.mjs; edit the file, not this node)\n${body}`;
    })
    .join('\n\n');
}
const script = (libs, body) => `${inline(...libs)}\n\n// ---- this node\n${body.trim()}\n`;

// ------------------------------------------------------------------ node helpers
const X = 280;
const Y = 200;
const at = (col, row) => [col * X, row * Y];

function node(name, type, typeVersion, parameters, pos, extra = {}) {
  return { id: uuid(), name, type, typeVersion, position: at(...pos), parameters, ...extra };
}
const code = (name, jsCode, pos, extra) => node(name, 'n8n-nodes-base.code', 2, { jsCode }, pos, extra);
const trigger = (pos) =>
  node('When called by another workflow', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' }, pos);

const TABLES = JSON.parse(fs.readFileSync(path.join(root, 'workflows/tables.json'), 'utf8'));
const tableRef = (table) => ({ __rl: true, mode: 'name', value: table });
function schemaFor(table, cols) {
  return cols.map((c) => {
    const def = TABLES[table].find((x) => x.name === c);
    if (!def) throw new Error(`table ${table} has no column ${c}`);
    return { id: c, displayName: c, required: false, defaultMatch: false, display: true, type: def.type, readOnly: false, removed: false };
  });
}
const columns = (table, value) => ({
  mappingMode: 'defineBelow',
  value,
  matchingColumns: [],
  schema: schemaFor(table, Object.keys(value)),
  attemptToConvertTypes: false,
  convertFieldsToString: false,
});
const filters = (conds) => ({
  conditions: conds.map(([keyName, condition, keyValue]) => ({ keyName, condition, keyValue })),
});

const dtInsert = (name, table, value, pos, extra) =>
  node(name, 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'insert', dataTableId: tableRef(table), columns: columns(table, value), options: {} }, pos, extra);
const dtGet = (name, table, conds, pos, extra = {}) =>
  node(
    name,
    'n8n-nodes-base.dataTable',
    1.1,
    {
      resource: 'row',
      operation: 'get',
      dataTableId: tableRef(table),
      matchType: 'allConditions',
      filters: filters(conds),
      returnAll: true,
      orderBy: true,
      orderByColumn: 'id',
      orderByDirection: 'ASC',
    },
    pos,
    { alwaysOutputData: true, ...extra },
  );
const dtUpdate = (name, table, conds, value, pos, extra = {}) =>
  node(
    name,
    'n8n-nodes-base.dataTable',
    1.1,
    { resource: 'row', operation: 'update', dataTableId: tableRef(table), matchType: 'allConditions', filters: filters(conds), columns: columns(table, value), options: {} },
    pos,
    extra,
  );
const dtUpsert = (name, table, conds, value, pos, extra = {}) =>
  node(
    name,
    'n8n-nodes-base.dataTable',
    1.1,
    { resource: 'row', operation: 'upsert', dataTableId: tableRef(table), matchType: 'allConditions', filters: filters(conds), columns: columns(table, value), options: {} },
    pos,
    extra,
  );

const ifTrue = (name, leftValue, pos) =>
  node(
    name,
    'n8n-nodes-base.if',
    2.2,
    {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [{ id: uuid(), leftValue, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
        combinator: 'and',
      },
      looseTypeValidation: true,
      options: {},
    },
    pos,
  );

// Set node in JSON mode: runs in n8n's main process, so it is cheaper than a Code node.
const setJson = (name, jsonOutput, pos) => node(name, 'n8n-nodes-base.set', 3.4, { mode: 'raw', jsonOutput, options: {} }, pos);

const callSub = (name, subName, pos) =>
  node(
    name,
    'n8n-nodes-base.executeWorkflow',
    1.2,
    {
      workflowId: { __rl: true, mode: 'list', value: '', cachedResultName: subName },
      workflowInputs: { mappingMode: 'defineBelow', value: {}, matchingColumns: [], schema: [], attemptToConvertTypes: false, convertFieldsToString: true },
      mode: 'once',
      options: { waitForSubWorkflow: true },
    },
    pos,
  );

const email = (name, { subject, html, text }, pos) =>
  node(
    name,
    'n8n-nodes-base.emailSend',
    2.1,
    {
      fromEmail: '={{ $env.KIT_ALERT_FROM }}',
      toEmail: '={{ $env.KIT_ALERT_TO }}',
      subject,
      emailFormat: 'both',
      text,
      html,
      options: { appendAttribution: false },
    },
    pos,
  );

const sticky = (content, pos, width, height, color = 7) =>
  node(`Note: ${content.split('\n')[0].replace(/^#+\s*/, '')}`, 'n8n-nodes-base.stickyNote', 1, { content, width, height, color }, pos);

function workflow(name, nodes, edges, settings = {}) {
  const connections = {};
  for (const [from, to, output = 0] of edges) {
    const src = (connections[from] ??= { main: [] });
    while (src.main.length <= output) src.main.push([]);
    src.main[output].push({ node: to, type: 'main', index: 0 });
  }
  for (const n of nodes) {
    n.id = stableId(name, n.name);
    if (n.webhookId) n.webhookId = stableId('webhook', name, n.name);
    for (const c of n.parameters?.conditions?.conditions ?? []) c.id = stableId('cond', name, n.name);
  }
  const names = new Set(nodes.map((n) => n.name));
  if (names.size !== nodes.length) throw new Error(`${name}: two nodes share a name`);
  for (const [from, to] of edges) {
    if (!names.has(from) || !names.has(to)) throw new Error(`${name}: edge ${from} -> ${to} names a missing node`);
  }
  return { name, nodes, connections, settings: { executionOrder: 'v1', saveManualExecutions: true, ...settings }, pinData: {}, meta: { templateCredsSetupCompleted: true } };
}

// Sub-workflows keep their failed runs but not their successful ones: the parent's execution
// already shows each call's time and output, and a busy webhook would otherwise write five
// execution records per delivery.
const SUB_SETTINGS = { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all', callerPolicy: 'workflowsFromSameOwner' };

// ------------------------------------------------------------------ names
export const WF = {
  intake: 'Kit · Idempotent intake',
  upsert: 'Kit · Upsert contact',
  guarded: 'Kit · Guarded call',
  deadLetter: 'Kit · Dead letter',
  replay: 'Kit · Replay',
  heartbeat: 'Kit · Heartbeat',
  monitor: 'Kit · Heartbeat monitor',
  digest: 'Kit · Daily digest',
  naive: 'Example · Form to CRM (typical build)',
  kit: 'Example · Form to CRM (with the kit)',
  nightly: 'Example · Nightly CRM sync',
};

// ------------------------------------------------------------------ 1. idempotent intake
function intake() {
  const nodes = [
    trigger([0, 0]),
    code(
      'Derive key',
      script(
        ['lib/key.js'],
        `
// Input: { body, headers, webhook, execution_id, scope, key: { eventIdPath, eventIdHeader, ignore } }
const crypto = require('crypto');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
// Headers worth keeping for a replay. Auth headers and proxy headers are never stored.
const keep = (k) => /^(content-type|user-agent|idempotency-key|x-(?!forwarded|real-ip)[a-z0-9-]+)$/.test(k.toLowerCase());
const d = $input.first().json;
const cfg = d.key ?? {};
const k = deriveKey({ body: d.body, headers: d.headers, eventIdPath: cfg.eventIdPath, eventIdHeader: cfg.eventIdHeader, ignore: cfg.ignore }, sha256);
const headers = Object.fromEntries(Object.entries(d.headers ?? {}).filter(([name]) => keep(name)));
return [{ json: {
  key: k.key,
  key_source: k.source,
  scope: d.scope || 'default',
  execution_id: String(d.execution_id ?? ''),
  webhook: d.webhook ?? '',
  payload: JSON.stringify(d.body ?? null),
  headers: JSON.stringify(headers),
  received_at: new Date().toISOString(),
} }];`,
      ),
      [1, 0],
    ),
    dtInsert(
      'Claim key',
      'kit_keys',
      {
        key: '={{ $json.key }}',
        scope: '={{ $json.scope }}',
        status: 'received',
        execution_id: '={{ $json.execution_id }}',
        webhook: '={{ $json.webhook }}',
        payload: '={{ $json.payload }}',
        headers: '={{ $json.headers }}',
        received_at: '={{ $json.received_at }}',
        result: '',
      },
      [2, 0],
    ),
    dtGet('Read claims for this key', 'kit_keys', [['key', 'eq', '={{ $json.key }}']], [3, 0]),
    code(
      'Decide',
      script(
        ['lib/claim.js'],
        `
const mine = $('Claim key').first().json;
const rows = $input.all().map((i) => i.json).filter((r) => r.id !== undefined);
const leaseSeconds = Number($('When called by another workflow').first().json.key?.leaseSeconds) || 600;
const d = decideClaim(rows, mine.id, { leaseSeconds });
return [{ json: {
  key: mine.key,
  key_source: $('Derive key').first().json.key_source,
  claim_id: mine.id,
  duplicate: d.duplicate,
  deliveries: d.deliveries,
  first: d.first,
} }];`,
      ),
      [4, 0],
    ),
    dtUpdate(
      'Record the decision',
      'kit_keys',
      [['id', 'eq', '={{ $json.claim_id }}']],
      { status: "={{ $json.duplicate ? 'duplicate' : 'processing' }}" },
      [5, 0],
    ),
    setJson('Return the decision', "={{ JSON.stringify($('Decide').first().json) }}", [6, 0]),
    sticky(
      `## Idempotent intake
Call this first, right after the Webhook.

**Key**: the provider's event id, else an \`Idempotency-Key\` header, else a SHA-256 of the normalized payload.

**Claim**: Data Tables have no unique index, so every delivery inserts a row and reads back all rows for its key. The lowest live id wins; every reader sees the same order.

Returns \`duplicate: true\` with the first delivery's status and result, or \`duplicate: false\` with a \`claim_id\` the caller marks done.`,
      [1, -1.45],
      720,
      200,
    ),
  ];
  const edges = [
    ['When called by another workflow', 'Derive key'],
    ['Derive key', 'Claim key'],
    ['Claim key', 'Read claims for this key'],
    ['Read claims for this key', 'Decide'],
    ['Decide', 'Record the decision'],
    ['Record the decision', 'Return the decision'],
  ];
  return workflow(WF.intake, nodes, edges, SUB_SETTINGS);
}

// ------------------------------------------------------------------ 2. upsert contact
function upsert() {
  const CALLER = `const crm = makeCaller(this.helpers, { base: $env.KIT_CRM_BASE, token: $env.KIT_CRM_TOKEN });`;
  const libs = ['lib/retry.js', 'lib/http.js', 'lib/contact.js'];
  const nodes = [
    trigger([0, 0]),
    code(
      'Normalize',
      script(
        ['lib/contact.js'],
        `
// Input: { contact: { email, phone, first_name, last_name, company, event_at }, execution_id }
const d = $input.first().json;
const contact = normalizeContact(d.contact ?? {});
return [{ json: { contact, lock_key: createLockKey(contact), execution_id: String(d.execution_id ?? '') } }];`,
      ),
      [1, 0],
    ),
    code(
      'Find by email, then phone',
      script(
        libs,
        `
${CALLER}
const d = $input.first().json;
const c = d.contact;
const search = async (prop, value) =>
  (await crm.call('POST', '/crm/v3/objects/contacts/search', {
    filterGroups: [{ filters: [{ propertyName: prop, operator: 'EQ', value }] }],
    properties: [...FIELDS, 'kit_last_event_at'],
    limit: 10,
  }, 'search contacts by ' + prop)).body.results;
let match = null;
let matched_by = null;
if (c.email) { match = pickMatch(await search('email', c.email)); if (match) matched_by = 'email'; }
if (!match && c.phone) {
  match = pickMatch((await search('phone', c.phone)).filter((r) => phoneMatchAllowed(r.properties, c)));
  if (match) matched_by = 'phone';
}
return [{ json: { ...d, match, matched_by, retries: crm.retries } }];`,
      ),
      [2, 0],
    ),
    ifTrue('Found?', '={{ !!$json.match }}', [3, 0]),
    dtInsert(
      'Claim the create',
      'kit_keys',
      {
        key: "={{ $('Normalize').first().json.lock_key }}",
        scope: 'lock',
        status: 'received',
        execution_id: "={{ $('Normalize').first().json.execution_id }}",
        webhook: '',
        payload: '',
        headers: '',
        received_at: '={{ $now.toISO() }}',
        result: '',
      },
      [4, 1],
    ),
    dtGet('Read create claims', 'kit_keys', [['key', 'eq', '={{ $json.key }}']], [5, 1]),
    code(
      'Decide create',
      script(
        ['lib/claim.js'],
        `
// Two deliveries for one new person can both miss in search (CRM search lags a second or two).
// Only the first claim creates; the other waits for its contact id and updates that contact.
const mine = $('Claim the create').first().json;
const rows = $input.all().map((i) => i.json).filter((r) => r.id !== undefined);
const d = decideClaim(rows, mine.id);
return [{ json: { claim_id: mine.id, create: d.won, winner: d.first } }];`,
      ),
      [6, 1],
    ),
    ifTrue('Create here?', '={{ $json.create }}', [7, 1]),
    code(
      'Create contact',
      script(
        libs,
        `
${CALLER}
const c = $('Normalize').first().json.contact;
const res = await crm.call('POST', '/crm/v3/objects/contacts', { properties: createProps(c) }, 'create contact');
const prior = $('Find by email, then phone').first().json.retries;
return [{ json: { contact_id: String(res.body.id), action: 'created', matched_by: null, stale: false, retries: prior + crm.retries } }];`,
      ),
      [8, 0.4],
    ),
    dtUpdate(
      'Record contact id',
      'kit_keys',
      [['id', 'eq', "={{ $('Decide create').first().json.claim_id }}"]],
      { status: 'done', result: '={{ JSON.stringify({ contact_id: $json.contact_id }) }}' },
      [9, 0.4],
    ),
    code('Created', `return [{ json: $('Create contact').first().json }];`, [10, 0.4]),
    dtUpdate('Release my claim', 'kit_keys', [['id', 'eq', "={{ $('Decide create').first().json.claim_id }}"]], { status: 'duplicate' }, [8, 1.8]),
    ifTrue('Winner done?', "={{ $('Decide create').first().json.winner?.status === 'done' }}", [9, 1.8]),
    code('Use its contact', `return [{ json: { contact_id: $('Decide create').first().json.winner.result.contact_id } }];`, [10, 1.4]),
    node('Wait 3 s', 'n8n-nodes-base.wait', 1.1, { resume: 'timeInterval', amount: 3, unit: 'seconds' }, [10, 2.4], { webhookId: uuid() }),
    dtGet('Read the winner again', 'kit_keys', [['id', 'eq', "={{ $('Decide create').first().json.winner.claim_id }}"]], [11, 2.4]),
    code(
      'Its contact id',
      `
const w = $input.first().json;
const id = w.status === 'done' ? JSON.parse(w.result || '{}').contact_id : null;
if (!id) throw new Error('another delivery is still creating this contact (claim ' + w.id + ', status ' + w.status + '); this run goes to dead letters and can be replayed');
return [{ json: { contact_id: id } }];`,
      [12, 2.4],
    ),
    code(
      'Update existing contact',
      script(
        libs,
        `
${CALLER}
const c = $('Normalize').first().json.contact;
const d = $input.first().json;
// Read the record itself: search results can lag behind recent updates.
const id = d.match?.id ?? d.contact_id;
const existing = (await crm.call('GET', '/crm/v3/objects/contacts/' + encodeURIComponent(id) + '?properties=' + [...FIELDS, 'kit_last_event_at'].join(','), undefined, 'read contact')).body;
const { patch, stale } = planUpdate(existing.properties ?? {}, c);
if (Object.keys(patch).length) await crm.call('PATCH', '/crm/v3/objects/contacts/' + encodeURIComponent(existing.id), { properties: patch }, 'update contact');
const prior = $('Find by email, then phone').first().json.retries;
const action = !Object.keys(patch).length ? 'unchanged' : stale ? 'filled blanks (older event)' : 'updated';
return [{ json: { contact_id: String(existing.id), action, matched_by: d.matched_by ?? 'create claim', stale, retries: prior + crm.retries } }];`,
      ),
      [13, -0.6],
    ),
    sticky(
      `## Upsert, never blind create
Match on normalized email, then phone (E.164). An older event never overwrites a newer one; it can only fill blanks.

Two deliveries for one **new** person can both miss in search, because CRM search lags. Only the first to claim the create makes the contact; the other uses its id.`,
      [1, -1.7],
      760,
      150,
    ),
  ];
  const edges = [
    ['When called by another workflow', 'Normalize'],
    ['Normalize', 'Find by email, then phone'],
    ['Find by email, then phone', 'Found?'],
    ['Found?', 'Update existing contact', 0],
    ['Found?', 'Claim the create', 1],
    ['Claim the create', 'Read create claims'],
    ['Read create claims', 'Decide create'],
    ['Decide create', 'Create here?'],
    ['Create here?', 'Create contact', 0],
    ['Create here?', 'Release my claim', 1],
    ['Create contact', 'Record contact id'],
    ['Record contact id', 'Created'],
    ['Release my claim', 'Winner done?'],
    ['Winner done?', 'Use its contact', 0],
    ['Winner done?', 'Wait 3 s', 1],
    ['Use its contact', 'Update existing contact'],
    ['Wait 3 s', 'Read the winner again'],
    ['Read the winner again', 'Its contact id'],
    ['Its contact id', 'Update existing contact'],
  ];
  return workflow(WF.upsert, nodes, edges, SUB_SETTINGS);
}

// ------------------------------------------------------------------ 3. guarded call
function guarded() {
  const nodes = [
    trigger([0, 0]),
    code(
      'Check invariants',
      script(
        ['lib/invariant.js'],
        `
// Input: { label, checks: [{ name, expected, actual }], request: { method, url, body, auth_env } | null,
//          retry: { maxTries, baseMs, maxMs } }
const d = $input.first().json;
return [{ json: { ...d, check: checkInvariants(d.checks ?? []) } }];`,
      ),
      [1, 0],
    ),
    ifTrue('Checks pass?', '={{ $json.check.ok }}', [2, 0]),
    node('Stop: invariant failed', 'n8n-nodes-base.stopAndError', 1, { errorMessage: '=Invariant failed: {{ $json.check.message }}' }, [3, 1]),
    code(
      'Call with backoff',
      script(
        ['lib/retry.js', 'lib/http.js'],
        `
const d = $input.first().json;
if (!d.request) return [{ json: { label: d.label, checked: d.checks?.length ?? 0, attempts: 0, retries: 0 } }];
const r = d.request;
const caller = makeCaller(this.helpers, { token: r.auth_env ? $env[r.auth_env] : '', retry: d.retry ?? {} });
const res = await caller.call(r.method || 'POST', r.url, r.body, d.label);
// HubSpot's batch endpoints answer 207 when some inputs failed; that is a failure here.
if (res.status === 207 || res.body?.errors?.length) throw new Error(d.label + ' partly failed: ' + JSON.stringify(res.body?.errors ?? res.body).slice(0, 300));
return [{ json: { label: d.label, status: res.status, body: res.body, attempts: res.attempts, retries: res.attempts - 1, waited_ms: res.waited_ms } }];`,
      ),
      [3, -0.5],
    ),
    sticky(
      `## Guarded call
1. **Invariants first.** Every check must hold before anything outside n8n changes; a failed check stops the run with both values, e.g. \`amount_paid_cents: expected 67230, got 74700\`.
2. **Then the call**, retried only when it can succeed later (network, 408, 429, 5xx) with exponential backoff, jitter and Retry-After.`,
      [0.6, -1.15],
      620,
      150,
    ),
  ];
  const edges = [
    ['When called by another workflow', 'Check invariants'],
    ['Check invariants', 'Checks pass?'],
    ['Checks pass?', 'Call with backoff', 0],
    ['Checks pass?', 'Stop: invariant failed', 1],
  ];
  return workflow(WF.guarded, nodes, edges, SUB_SETTINGS);
}

// ------------------------------------------------------------------ 4. dead letter (error workflow)
function deadLetter() {
  const ERR_ID = "={{ String($('Error Trigger').first().json.execution.id) }}";
  const nodes = [
    node('Error Trigger', 'n8n-nodes-base.errorTrigger', 1, {}, [0, 0]),
    dtGet('Find the stored delivery', 'kit_keys', [['execution_id', 'eq', ERR_ID]], [1, 0]),
    code(
      'Shape dead letter',
      script(
        ['lib/deadletter.js'],
        `
const t = $('Error Trigger').first().json;
const rows = $input.all().map((i) => i.json).filter((r) => r.id !== undefined);
const claim = rows.filter((r) => r.scope !== 'lock').sort((a, b) => a.id - b.id)[0] ?? null;
return [{ json: shapeDeadLetter(t, claim) }];`,
      ),
      [2, 0],
    ),
    dtUpdate(
      'Fail or hold the claim',
      'kit_keys',
      [
        ['execution_id', 'eq', ERR_ID],
        ['status', 'neq', 'done'],
      ],
      { status: "={{ $('Shape dead letter').first().json.claim_status }}" },
      [3, 0],
      { alwaysOutputData: true, executeOnce: true },
    ),
    dtInsert(
      'Store dead letter',
      'kit_dead_letters',
      Object.fromEntries(
        ['workflow', 'workflow_id', 'node', 'error', 'kind', 'execution_id', 'key', 'payload', 'headers', 'webhook', 'replayable', 'status']
          .map((c) => [c, `={{ $('Shape dead letter').first().json.${c} }}`])
          .concat([
            ['alerted', false],
            ['replay_note', ''],
          ]),
      ),
      [4, 0],
      { executeOnce: true },
    ),
    dtGet(
      'Recent alerts here',
      'kit_dead_letters',
      [
        ['workflow', 'eq', "={{ $('Store dead letter').first().json.workflow }}"],
        ['node', 'eq', "={{ $('Store dead letter').first().json.node }}"],
        ['alerted', 'eq', '={{ true }}'],
      ],
      [5, 0],
      { executeOnce: true },
    ),
    code(
      'One email per window',
      script(
        ['lib/deadletter.js'],
        `
const dl = $('Store dead letter').first().json;
const recent = $input.all().map((i) => i.json).filter((r) => r.id !== undefined);
if (!shouldAlert(recent, dl)) return [];
const replayUrl = ($env.KIT_PUBLIC_BASE || 'http://localhost:5678') + '/webhook/kit-replay';
return [{ json: { id: dl.id, ...alertEmail(dl, { n8nBase: $env.KIT_PUBLIC_BASE || '', replayUrl, keyHeader: 'X-Kit-Key' }) } }];`,
      ),
      [6, 0],
    ),
    email('Alert email', { subject: '={{ $json.subject }}', html: '={{ $json.html }}', text: '={{ $json.text }}' }, [7, 0]),
    dtUpdate('Mark alerted', 'kit_dead_letters', [['id', 'eq', "={{ $('One email per window').first().json.id }}"]], { alerted: true }, [8, 0]),
    sticky(
      `## Dead letters
Set this as the **error workflow** of every workflow that uses the intake.

The Error Trigger knows which execution failed but not its input; the intake stored the input under that execution id. Together they are enough to replay the run with its original key.

At most one email per workflow and node every 15 minutes; the rest wait for the digest.`,
      [0.6, -1.3],
      760,
      180,
    ),
  ];
  const edges = [
    ['Error Trigger', 'Find the stored delivery'],
    ['Find the stored delivery', 'Shape dead letter'],
    ['Shape dead letter', 'Fail or hold the claim'],
    ['Fail or hold the claim', 'Store dead letter'],
    ['Store dead letter', 'Recent alerts here'],
    ['Recent alerts here', 'One email per window'],
    ['One email per window', 'Alert email'],
    ['Alert email', 'Mark alerted'],
  ];
  return workflow(WF.deadLetter, nodes, edges);
}

// ------------------------------------------------------------------ 5. replay
function replay() {
  const nodes = [
    node(
      'POST /webhook/kit-replay',
      'n8n-nodes-base.webhook',
      2.1,
      { httpMethod: 'POST', path: 'kit-replay', authentication: 'headerAuth', responseMode: 'lastNode', responseData: 'allEntries', options: {} },
      [0, 0],
      { webhookId: uuid() },
    ),
    dtGet('Open dead letters', 'kit_dead_letters', [['status', 'eq', 'open']], [1, 0]),
    code(
      'Pick',
      `
// {}                                      replays every open dead letter that can be replayed
// { "ids": [12, 13] }                     replays those
// { "ids": [14], "release": true }        releases a delivery held by a failed check and replays it
// ... "payload": { ... }                  (one id only) sends a corrected record instead
const body = $('POST /webhook/kit-replay').first().json.body ?? {};
const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
const release = body.release === true;
if (release && ids.length !== 1) throw new Error('release one dead letter at a time: {"ids":[N],"release":true}');
if (body.payload && ids.length !== 1) throw new Error('a corrected payload goes with exactly one id');
const rows = $input.all().map((i) => i.json).filter((r) => r.id !== undefined);
const pick = rows
  .filter((r) => (ids.length ? ids.includes(r.id) : r.replayable))
  .filter((r) => r.replayable || (release && r.kind === 'invariant'));
return pick.map((r) => ({ json: {
  id: r.id,
  key: r.key,
  release: release && r.kind === 'invariant',
  url: ($env.KIT_SELF_BASE || 'http://localhost:5678') + '/webhook/' + r.webhook,
  headers: { ...JSON.parse(r.headers || '{}'), 'Idempotency-Key': r.key, 'X-Kit-Replay': String(r.id) },
  payload: body.payload ? JSON.stringify(body.payload) : r.payload,
} }));`,
      [2, 0],
    ),
    ifTrue('Release a held claim?', '={{ $json.release }}', [3, 0]),
    dtUpdate(
      'Release the held claim',
      'kit_keys',
      [
        ['key', 'eq', "={{ $('Pick').first().json.key }}"],
        ['status', 'eq', 'held'],
      ],
      { status: 'released' },
      [4, -0.8],
      { alwaysOutputData: true, executeOnce: true },
    ),
    setJson('The picked dead letter', "={{ JSON.stringify($('Pick').first().json) }}", [5, -0.8]),
    node(
      'Re-post with its original key',
      'n8n-nodes-base.httpRequest',
      4.2,
      {
        method: 'POST',
        url: '={{ $json.url }}',
        sendHeaders: true,
        specifyHeaders: 'json',
        jsonHeaders: '={{ JSON.stringify($json.headers) }}',
        sendBody: true,
        specifyBody: 'json',
        jsonBody: '={{ $json.payload }}',
        options: { response: { response: { fullResponse: true, neverError: true } } },
      },
      [6, 0],
    ),
    code(
      'Results',
      `
// The HTTP node answers in the order it was given; a release run carries exactly one item.
const picked = $('Pick').all().filter((i) => !$('Pick').first().json.release || i.json.id === $('Pick').first().json.id);
return $input.all().map((r, n) => ({ json: { id: picked[n].json.id, key: picked[n].json.key, status: r.json.statusCode, ok: r.json.statusCode >= 200 && r.json.statusCode < 300 } }));`,
      [7, 0],
    ),
    dtUpdate(
      'Mark replayed',
      'kit_dead_letters',
      [['id', 'eq', '={{ $json.id }}']],
      { status: "={{ $json.ok ? 'replayed' : 'open' }}", replay_note: "={{ 'HTTP ' + $json.status + ' at ' + $now.toISO() }}" },
      [8, 0],
    ),
    code(
      'Summary',
      `
const sent = $('Results').all().map((i) => i.json);
return [{ json: { replayed: sent.filter((s) => s.ok).length, still_open: sent.filter((s) => !s.ok).length, sent } }];`,
      [9, 0],
      { executeOnce: true },
    ),
    sticky(
      `## Replay
Re-posts each stored payload to the webhook it first came in on, with its original key in \`Idempotency-Key\`. The intake treats the failed claim as dead, so the replay runs; if the first run did get through after all, the duplicate check stops it. A replay can't create a second record. Only a 2xx answer closes the dead letter.`,
      [0.6, -1.1],
      700,
      150,
    ),
  ];
  const edges = [
    ['POST /webhook/kit-replay', 'Open dead letters'],
    ['Open dead letters', 'Pick'],
    ['Pick', 'Release a held claim?'],
    ['Release a held claim?', 'Release the held claim', 0],
    ['Release a held claim?', 'Re-post with its original key', 1],
    ['Release the held claim', 'The picked dead letter'],
    ['The picked dead letter', 'Re-post with its original key'],
    ['Re-post with its original key', 'Results'],
    ['Results', 'Mark replayed'],
    ['Mark replayed', 'Summary'],
  ];
  return workflow(WF.replay, nodes, edges);
}

// ------------------------------------------------------------------ 6. heartbeat
function heartbeat() {
  const nodes = [
    trigger([0, 0]),
    dtUpsert(
      'Record success',
      'kit_schedules',
      [['workflow', 'eq', '={{ $json.workflow }}']],
      { workflow: '={{ $json.workflow }}', last_success_at: '={{ $now.toISO() }}' },
      [1, 0],
    ),
    sticky(
      `## Heartbeat
Call this as the **last** node of every scheduled workflow, with \`{ workflow: $workflow.name }\`. It runs only if everything before it succeeded.`,
      [0, -0.95],
      520,
      110,
    ),
  ];
  return workflow(WF.heartbeat, nodes, [['When called by another workflow', 'Record success']], SUB_SETTINGS);
}

// ------------------------------------------------------------------ 7. heartbeat monitor
function monitor() {
  const nodes = [
    node('Every 15 minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'minutes', minutesInterval: 15 }] } }, [0, 0]),
    dtGet('Read schedules', 'kit_schedules', [['enabled', 'eq', '={{ true }}']], [1, 0]),
    code(
      'Find silent schedules',
      script(
        ['lib/heartbeat.js'],
        `
const rows = $input.all().map((i) => i.json).filter((r) => r.id !== undefined);
return findSilent(rows, Date.now(), $env.GENERIC_TIMEZONE || 'UTC').map((s) => ({ json: s }));`,
      ),
      [2, 0],
    ),
    email(
      'Silence alert',
      {
        subject: "=[n8n] {{ $json.workflow }} hasn't run",
        text: '={{ $json.message }}',
        html: `=<div style="font:14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:620px;color:#111"><p style="margin:0 0 4px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#b42318">Silent schedule</p><h2 style="margin:0 0 12px;font-size:20px;font-weight:600">{{ $json.workflow }} hasn't run</h2><p style="margin:0">{{ $json.message }}</p><p style="margin:14px 0 0;color:#667;font-size:12px">No error was raised: a workflow that never starts can't fail. This alert comes from the heartbeat it should have written. One alert per silence; the next one comes only after it succeeds and goes quiet again.</p></div>`,
      },
      [3, 0],
    ),
    dtUpdate('Mark alerted', 'kit_schedules', [['id', 'eq', "={{ $('Find silent schedules').item.json.id }}"]], { last_alert_at: '={{ $now.toISO() }}' }, [4, 0]),
    // A run that dies after the 202 (an n8n restart) leaves its claim in flight and the provider
    // won't retry. Past the lease, the claim becomes a dead letter with its payload.
    dtGet(
      'Claims in flight',
      'kit_keys',
      ['done', 'duplicate', 'failed', 'held', 'released'].map((st) => ['status', 'neq', st]),
      [1, 1.4],
      { executeOnce: true },
    ),
    code(
      'Past their lease',
      script(
        ['lib/claim.js', 'lib/deadletter.js'],
        `
const rows = $input.all().map((i) => i.json).filter((r) => r.id !== undefined);
return findExpired(rows, Date.now(), 600).map((claim) => ({ json: stuckDeadLetter(claim, 600) }));`,
      ),
      [2, 1.4],
    ),
    dtInsert(
      'Store as dead letters',
      'kit_dead_letters',
      Object.fromEntries(
        ['workflow', 'workflow_id', 'node', 'error', 'kind', 'execution_id', 'key', 'payload', 'headers', 'webhook', 'replayable', 'status']
          .map((c) => [c, `={{ $('Past their lease').item.json.${c} }}`])
          .concat([
            ['alerted', true],
            ['replay_note', ''],
          ]),
      ),
      [3, 1.4],
    ),
    dtUpdate('Fail the stuck claims', 'kit_keys', [['id', 'eq', "={{ $('Past their lease').item.json.claim_id }}"]], { status: 'failed' }, [4, 1.4]),
    code(
      'One email for all of them',
      `
const stuck = $('Past their lease').all().map((i) => i.json);
const list = stuck.map((d) => '<li><code>' + d.key + '</code> on ' + d.webhook + '</li>').join('');
return [{ json: {
  subject: '[n8n] ' + stuck.length + ' run' + (stuck.length === 1 ? '' : 's') + ' stopped mid-run; moved to dead letters',
  text: stuck.map((d) => d.key + ': ' + d.error).join('\\n') + '\\n\\nReplay them with POST /webhook/kit-replay and header X-Kit-Key.',
  html: '<div style="font:14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:620px;color:#111"><p style="margin:0 0 4px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#b42318">Stopped mid-run</p><h2 style="margin:0 0 12px;font-size:20px;font-weight:600">' + stuck.length + ' accepted deliveries never finished</h2><p style="margin:0">Their webhooks were answered, so the sender won\\'t retry. Each is now a dead letter with its payload:</p><ul>' + list + '</ul><p style="margin:12px 0 0">Replay them with <code style="white-space:nowrap">POST /webhook/kit-replay</code> and the <code style="white-space:nowrap">X-Kit-Key</code> header.</p></div>',
} }];`,
      [5, 1.4],
      { executeOnce: true },
    ),
    email('Stuck runs alert', { subject: '={{ $json.subject }}', html: '={{ $json.html }}', text: '={{ $json.text }}' }, [6, 1.4]),
  ];
  const edges = [
    ['Every 15 minutes', 'Read schedules'],
    ['Read schedules', 'Find silent schedules'],
    ['Find silent schedules', 'Silence alert'],
    ['Silence alert', 'Mark alerted'],
    ['Every 15 minutes', 'Claims in flight'],
    ['Claims in flight', 'Past their lease'],
    ['Past their lease', 'Store as dead letters'],
    ['Store as dead letters', 'Fail the stuck claims'],
    ['Fail the stuck claims', 'One email for all of them'],
    ['One email for all of them', 'Stuck runs alert'],
  ];
  return workflow(WF.monitor, nodes, edges);
}

// ------------------------------------------------------------------ 8. daily digest
function digest() {
  const nodes = [
    node('Every day at 08:00', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'days', triggerAtHour: 8 }] } }, [0, -0.5]),
    node(
      'POST /webhook/kit-digest',
      'n8n-nodes-base.webhook',
      2.1,
      { httpMethod: 'POST', path: 'kit-digest', authentication: 'headerAuth', responseMode: 'lastNode', options: {} },
      [0, 0.5],
      { webhookId: uuid() },
    ),
    dtGet('Deliveries, last 24 h', 'kit_keys', [['createdAt', 'gte', '={{ $now.minus({ hours: 24 }).toISO() }}']], [1, 0], { executeOnce: true }),
    dtGet('Dead letters', 'kit_dead_letters', [], [2, 0], { executeOnce: true }),
    dtGet('Schedules', 'kit_schedules', [], [3, 0], { executeOnce: true }),
    code(
      'Build digest',
      script(
        ['lib/heartbeat.js', 'lib/digest.js'],
        `
const rows = (name) => $(name).all().map((i) => i.json).filter((r) => r.id !== undefined);
const stats = digestStats({
  keys: rows('Deliveries, last 24 h'),
  deadLetters: rows('Dead letters'),
  schedules: rows('Schedules'),
  timeZone: $env.GENERIC_TIMEZONE || 'UTC',
});
const t = stats.top_failure;
const wantsExplanation = Boolean(t && $env.ANTHROPIC_API_KEY);
return [{ json: { stats, wantsExplanation } }];`,
      ),
      [4, 0],
    ),
    ifTrue('Explain the top failure?', '={{ $json.wantsExplanation }}', [5, 0]),
    node(
      'Ask Claude (two lines)',
      'n8n-nodes-base.httpRequest',
      4.2,
      {
        method: 'POST',
        url: 'https://api.anthropic.com/v1/messages',
        sendHeaders: true,
        headerParameters: {
          parameters: [
            { name: 'x-api-key', value: '={{ $env.ANTHROPIC_API_KEY }}' },
            { name: 'anthropic-version', value: '2023-06-01' },
          ],
        },
        sendBody: true,
        specifyBody: 'json',
        jsonBody: `={{ JSON.stringify({
  model: $env.KIT_EXPLAIN_MODEL || 'claude-haiku-5-5',
  max_tokens: 1024,
  output_config: { effort: 'low' },
  system: 'You help the person who maintains these n8n workflows. In at most two sentences, say what failed and the most likely cause, using only the workflow name, node name, error text and count given. If the cause is not clear from that, say what to check first. No preamble, no markdown, no fixes beyond that.',
  messages: [{ role: 'user', content: JSON.stringify($json.stats.top_failure) }]
}) }}`,
        options: { timeout: 20000 },
      },
      [6, -0.5],
      { onError: 'continueRegularOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 },
    ),
    code(
      'Compose email',
      script(
        ['lib/heartbeat.js', 'lib/digest.js'],
        `
const { stats } = $('Build digest').first().json;
const r = $input.first().json;
// Haiku 5.5 thinks before it answers; thinking blocks are skipped and only the text is used.
const explanation = Array.isArray(r.content) ? r.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim() || null : null;
const usage = r.usage ? { model: r.model, input_tokens: r.usage.input_tokens, output_tokens: r.usage.output_tokens, stop_reason: r.stop_reason } : null;
return [{ json: { stats, explanation, usage, ...digestEmail(stats, { explanation }) } }];`,
      ),
      [7, 0],
    ),
    email('Digest email', { subject: '={{ $json.subject }}', html: '={{ $json.html }}', text: '={{ $json.text }}' }, [8, 0]),
    code('Done', `const c = $('Compose email').first().json;\nreturn [{ json: { subject: c.subject, stats: c.stats, explanation: c.explanation, usage: c.usage } }];`, [9, 0]),
  ];
  const edges = [
    ['Every day at 08:00', 'Deliveries, last 24 h'],
    ['POST /webhook/kit-digest', 'Deliveries, last 24 h'],
    ['Deliveries, last 24 h', 'Dead letters'],
    ['Dead letters', 'Schedules'],
    ['Schedules', 'Build digest'],
    ['Build digest', 'Explain the top failure?'],
    ['Explain the top failure?', 'Ask Claude (two lines)', 0],
    ['Explain the top failure?', 'Compose email', 1],
    ['Ask Claude (two lines)', 'Compose email'],
    ['Compose email', 'Digest email'],
    ['Digest email', 'Done'],
  ];
  return workflow(WF.digest, nodes, edges);
}

// ------------------------------------------------------------------ examples
function naive() {
  const B = "$('Webhook').item.json.body";
  const nodes = [
    node('Webhook', 'n8n-nodes-base.webhook', 2.1, { httpMethod: 'POST', path: 'form-typical', responseMode: 'onReceived', options: {} }, [0, 0], { webhookId: uuid() }),
    node(
      'Create contact',
      'n8n-nodes-base.httpRequest',
      4.2,
      {
        method: 'POST',
        url: '={{ $env.KIT_CRM_TYPICAL_BASE }}/crm/v3/objects/contacts',
        sendBody: true,
        specifyBody: 'json',
        jsonBody: `={{ JSON.stringify({ properties: { email: ${B}.email, phone: ${B}.phone, firstname: ${B}.name.split(' ')[0], lastname: ${B}.name.split(' ').slice(1).join(' '), company: ${B}.company } }) }}`,
        options: {},
      },
      [1, 0],
    ),
    node(
      'Create deal',
      'n8n-nodes-base.httpRequest',
      4.2,
      {
        method: 'POST',
        url: '={{ $env.KIT_CRM_TYPICAL_BASE }}/crm/v3/objects/deals',
        sendBody: true,
        specifyBody: 'json',
        jsonBody: `={{ JSON.stringify({ properties: { dealname: (${B}.workshop || 'Workshop') + ' · ' + (${B}.company || ${B}.name) + ' · ' + ${B}.seats + ' seats', amount: (${B}.amount_paid_cents / 100).toFixed(2), dealstage: 'closedwon', contact_email: ${B}.email, submitted_at: ${B}.submitted_at } }) }}`,
        options: {},
      },
      [2, 0],
    ),
    sticky(
      `## The typical build
Webhook → create contact → create deal. The way most first versions look, in n8n or as a Zap. No key, no lookup, no retries, no error workflow.

It gets the same traffic as the kit in \`npm run chaos\`.`,
      [0, -1.05],
      560,
      130,
    ),
  ];
  return workflow(WF.naive, nodes, [
    ['Webhook', 'Create contact'],
    ['Create contact', 'Create deal'],
  ]);
}

function kitExample() {
  const SUB = "$('Webhook').first().json.body";
  const nodes = [
    node('Webhook', 'n8n-nodes-base.webhook', 2.1, { httpMethod: 'POST', path: 'form-kit', responseMode: 'responseNode', options: {} }, [0, 0], { webhookId: uuid() }),
    // The form sends submission_id; the older embed doesn't, so those are keyed by a hash of the
    // payload without delivered_at, which changes on every retry.
    setJson(
      'Intake input',
      "={{ JSON.stringify({ body: $json.body, headers: $json.headers, webhook: 'form-kit', execution_id: String($execution.id), scope: 'form', key: { eventIdPath: 'submission_id', ignore: ['delivered_at'] } }) }}",
      [1, 0],
    ),
    callSub('Idempotent intake', WF.intake, [2, 0]),
    ifTrue('Seen before?', '={{ $json.duplicate }}', [3, 0]),
    node(
      'Already handled (200)',
      'n8n-nodes-base.respondToWebhook',
      1.1,
      { respondWith: 'json', responseBody: '={{ JSON.stringify({ duplicate: true, key: $json.key, first: $json.first }) }}', options: { responseCode: 200 } },
      [4, -1],
    ),
    node(
      'Accepted (202)',
      'n8n-nodes-base.respondToWebhook',
      1.1,
      { respondWith: 'json', responseBody: '={{ JSON.stringify({ accepted: true, key: $json.key }) }}', options: { responseCode: 202 } },
      [4, 1],
    ),
    code(
      'Payment checks',
      script(
        ['examples/registration.js'],
        `
const sub = ${SUB};
return [{ json: { label: 'amount paid', checks: paymentChecks(sub), request: null } }];`,
      ),
      [5, 1],
    ),
    callSub('Check amount paid', WF.guarded, [6, 1]),
    code(
      'Contact from form',
      script(['examples/registration.js'], `return [{ json: { contact: toContact(${SUB}), execution_id: String($execution.id) } }];`),
      [7, 1],
    ),
    callSub('Upsert contact', WF.upsert, [8, 1]),
    code(
      'Deal request',
      script(
        ['examples/registration.js'],
        `
const key = $('Idempotent intake').first().json.key;
return [{ json: {
  label: 'upsert deal',
  request: {
    method: 'POST',
    url: $env.KIT_CRM_BASE + '/crm/v3/objects/deals/batch/upsert',
    body: toDealUpsert(${SUB}, key, $json.contact_id),
    auth_env: 'KIT_CRM_TOKEN',
  },
} }];`,
      ),
      [9, 1],
    ),
    callSub('Upsert deal', WF.guarded, [10, 1]),
    code(
      'Run result',
      `
const contact = $('Upsert contact').first().json;
const deal = $json;
return [{ json: { result: JSON.stringify({
  contact_id: contact.contact_id,
  contact_action: contact.action,
  deal_id: deal.body?.results?.[0]?.id ?? null,
  retries: (contact.retries || 0) + (deal.retries || 0),
}) } }];`,
      [11, 1],
    ),
    dtUpdate('Mark done', 'kit_keys', [['id', 'eq', "={{ $('Idempotent intake').first().json.claim_id }}"]], { status: 'done', result: '={{ $json.result }}' }, [12, 1]),
    sticky(
      `## Form to CRM, with the kit
1. **Intake**: claim the delivery's key; a repeat gets 200 with the first result and stops.
2. **Ack fast** (202), then work: providers retry slow webhooks, which is where many duplicates come from.
3. **Check** the amount paid before anything is written.
4. **Upsert** the contact (email, then phone), then **upsert** the deal by the delivery key.
5. **Mark done.** Any failure lands in *Kit · Dead letter* with the payload, ready to replay.`,
      [5, -1.25],
      980,
      170,
    ),
  ];
  const edges = [
    ['Webhook', 'Intake input'],
    ['Intake input', 'Idempotent intake'],
    ['Idempotent intake', 'Seen before?'],
    ['Seen before?', 'Already handled (200)', 0],
    ['Seen before?', 'Accepted (202)', 1],
    ['Accepted (202)', 'Payment checks'],
    ['Payment checks', 'Check amount paid'],
    ['Check amount paid', 'Contact from form'],
    ['Contact from form', 'Upsert contact'],
    ['Upsert contact', 'Deal request'],
    ['Deal request', 'Upsert deal'],
    ['Upsert deal', 'Run result'],
    ['Run result', 'Mark done'],
  ];
  return workflow(WF.kit, nodes, edges);
}

function nightly() {
  const nodes = [
    node('Every night at 02:00', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'cronExpression', expression: '0 2 * * *' }] } }, [0, 0]),
    node(
      'Read CRM contacts',
      'n8n-nodes-base.httpRequest',
      4.2,
      { method: 'GET', url: '={{ $env.KIT_CRM_BASE }}/crm/v3/objects/contacts?limit=1', options: {} },
      [1, 0],
      { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 },
    ),
    code('Heartbeat input', `return [{ json: { workflow: $workflow.name, contacts: $json.total ?? null } }];`, [2, 0]),
    callSub('Heartbeat', WF.heartbeat, [3, 0]),
    sticky(
      `## A scheduled workflow with a heartbeat
Stands in for any nightly sync. The last node records a success; *Kit · Heartbeat monitor* alerts if it goes quiet, including when the workflow is switched off and no error is ever raised.`,
      [0, -1.05],
      640,
      130,
    ),
  ];
  return workflow(WF.nightly, nodes, [
    ['Every night at 02:00', 'Read CRM contacts'],
    ['Read CRM contacts', 'Heartbeat input'],
    ['Heartbeat input', 'Heartbeat'],
  ]);
}

// ------------------------------------------------------------------ write
const files = {
  'kit-idempotent-intake.json': intake(),
  'kit-upsert-contact.json': upsert(),
  'kit-guarded-call.json': guarded(),
  'kit-dead-letter.json': deadLetter(),
  'kit-replay.json': replay(),
  'kit-heartbeat.json': heartbeat(),
  'kit-heartbeat-monitor.json': monitor(),
  'kit-daily-digest.json': digest(),
  'example-form-to-crm-typical.json': naive(),
  'example-form-to-crm-kit.json': kitExample(),
  'example-nightly-sync.json': nightly(),
};
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [f, wf] of Object.entries(files)) {
    const text = JSON.stringify(wf, null, 2) + '\n';
    if (/sk-ant-/.test(text)) throw new Error(`${f} contains something that looks like an API key`);
    fs.writeFileSync(path.join(root, 'workflows', f), text);
  }
  console.log(Object.entries(files).map(([f, w]) => `${f.padEnd(36)} ${w.nodes.filter((n) => !n.type.endsWith('stickyNote')).length} nodes`).join('\n'));
}
