// Pulls the saved executions of the example flows (and the kit's own workflows) out of local n8n
// and writes executions/executions.json: per run, its status, the path through the nodes with
// per-node milliseconds, and what it did.
//
//   node scripts/export-executions.mjs
import fs from 'node:fs';
import path from 'node:path';
import { connect, root, unflatten } from './lib-n8n.mjs';

const n8n = await connect();
const prov = JSON.parse(fs.readFileSync(path.join(root, '.run/provisioned.json'), 'utf8'));
const LIMIT = Number(process.env.LIMIT || 1000);

async function list(workflowId) {
  const out = [];
  let cursor;
  while (out.length < LIMIT) {
    const filter = encodeURIComponent(JSON.stringify({ workflowId }));
    const page = await n8n.api('GET', `/executions?filter=${filter}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    const results = page.results ?? page;
    if (!results.length) break;
    out.push(...results);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return out.reverse();
}

const first = (rd, name) => rd[name]?.[0]?.data?.main?.flat()?.[0]?.json;

async function exportWorkflow(name, describe) {
  const id = prov.workflows[name];
  const runs = [];
  for (const e of await list(id)) {
    const full = await n8n.api('GET', `/executions/${e.id}`);
    const d = unflatten(full.data);
    const rd = d.resultData.runData;
    const t0 = Date.parse(full.startedAt);
    const nodes = Object.entries(rd)
      .map(([node, rs]) => ({ node, start: rs[0].startTime, ms: rs.reduce((a, x) => a + (x.executionTime || 0), 0), status: rs.at(-1).executionStatus }))
      .sort((a, b) => a.start - b.start);
    runs.push({
      execution_id: e.id,
      status: full.status,
      started: full.startedAt,
      ms: new Date(full.stoppedAt) - t0,
      ...describe(rd, t0, d),
      error: d.resultData.error ? { node: d.resultData.lastNodeExecuted, message: d.resultData.error.message } : undefined,
      path: nodes.map((n) => `${n.node} (${n.ms} ms${n.status && n.status !== 'success' ? ', ' + n.status : ''})`),
    });
  }
  return runs;
}

const kitRuns = await exportWorkflow('Example · Form to CRM (with the kit)', (rd, t0) => {
  const intake = first(rd, 'Idempotent intake');
  const ackNode = rd['Accepted (202)'] ?? rd['Already handled (200)'];
  const result = first(rd, 'Run result')?.result;
  return {
    key: intake?.key,
    outcome: !intake ? 'failed before the intake' : intake.duplicate ? `duplicate (first run ${intake.first?.status})` : result ? 'processed' : 'accepted, then failed',
    ack_ms: ackNode ? ackNode[0].startTime - t0 : null,
    result: result ? JSON.parse(result) : undefined,
  };
});
const typicalRuns = await exportWorkflow('Example · Form to CRM (typical build)', (rd) => ({
  outcome: rd['Create deal']?.[0]?.executionStatus === 'success' ? 'contact and deal created' : 'failed',
}));
const deadLetterRuns = await exportWorkflow('Kit · Dead letter', (rd) => {
  const dl = first(rd, 'Shape dead letter');
  return { failed_workflow: dl?.workflow, failed_node: dl?.node, kind: dl?.kind, key: dl?.key, emailed: Boolean(rd['Alert email']) };
});
const other = {};
for (const name of ['Kit · Replay', 'Kit · Daily digest', 'Kit · Heartbeat monitor']) {
  other[name] = (await exportWorkflow(name, () => ({}))).filter((r) => name !== 'Kit · Heartbeat monitor' || r.path.length > 3);
}

const count = (rs, f) => rs.reduce((m, r) => ((m[f(r)] = (m[f(r)] ?? 0) + 1), m), {});
const pct = (xs, p) => {
  const s = xs.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null;
};
const summary = {
  exported_at: new Date().toISOString(),
  n8n: '3.4.4',
  note: 'Real executions from a local n8n run of scripts/chaos.mjs. Per-node times are n8n\'s own executionTime; an Execute Workflow node\'s time includes its sub-workflow.',
  kit: {
    runs: kitRuns.length,
    outcomes: count(kitRuns, (r) => r.outcome),
    ack_ms_p50: pct(kitRuns.map((r) => r.ack_ms), 50),
    ack_ms_p95: pct(kitRuns.map((r) => r.ack_ms), 95),
    run_ms_p50: pct(kitRuns.map((r) => r.ms), 50),
  },
  typical: { runs: typicalRuns.length, outcomes: count(typicalRuns, (r) => r.outcome) },
  dead_letters: { runs: deadLetterRuns.length, emailed: deadLetterRuns.filter((r) => r.emailed).length },
};
const out = { summary, kit: kitRuns, typical: typicalRuns, dead_letter: deadLetterRuns, ...other };
const text = JSON.stringify(out, null, 2) + '\n';
if (/sk-ant-/.test(text)) throw new Error('an execution contains something that looks like an API key; not writing it');
fs.writeFileSync(path.join(root, 'executions/executions.json'), text);
console.log(JSON.stringify(summary, null, 2));
