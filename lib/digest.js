// The daily health digest: what came in, what was blocked, what failed and what is still waiting.
//
// Inputs are rows read from the kit's Data Tables. Uses findSilent() from heartbeat.js, which
// build-workflows.mjs inlines into the same Code node.
//
// Self-contained apart from that: inlined by build-workflows.mjs and imported by the tests.

import { findSilent, formatTime } from './heartbeat.js';

const parse = (t) => {
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
};

export function digestStats({ keys, deadLetters, schedules, now = Date.now(), windowHours = 24, timeZone = 'UTC', leaseSeconds = 600 }) {
  const from = now - windowHours * 3600 * 1000;
  const inWindow = (r) => Date.parse(r.createdAt) >= from && Date.parse(r.createdAt) <= now;
  const deliveries = keys.filter((r) => r.scope !== 'lock' && inWindow(r));
  const count = (s) => deliveries.filter((r) => r.status === s).length;
  const retries = deliveries.reduce((n, r) => n + (Number(parse(r.result)?.retries) || 0), 0);

  // Group open failures by where they happened, not by exact text: "expected 89640, got 99600" and
  // "expected 71640, got 79600" are the same problem.
  const open = deadLetters.filter((d) => d.status === 'open');
  const groups = new Map();
  for (const d of [...open].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    const k = `${d.workflow}\u0000${d.node}\u0000${d.kind}`;
    const g = groups.get(k) ?? { workflow: d.workflow, node: d.node, kind: d.kind, count: 0, error: d.error, other_errors: [] };
    g.count++;
    if (d.error !== g.error && g.other_errors.length < 3 && !g.other_errors.includes(d.error)) g.other_errors.push(d.error);
    groups.set(k, g);
  }
  const top = [...groups.values()].sort((a, b) => b.count - a.count)[0] ?? null;

  const silent = new Map(findSilent(schedules, now, timeZone).map((s) => [s.workflow, s]));
  return {
    window_hours: windowHours,
    from: new Date(from).toISOString(),
    to: new Date(now).toISOString(),
    deliveries: deliveries.length,
    processed: count('done'),
    duplicates_blocked: count('duplicate'),
    failed: count('failed'),
    in_flight: count('received') + count('processing'),
    // Claimed but never finished or failed: the run died without reaching the error workflow.
    stuck: keys.filter((r) => ['received', 'processing'].includes(r.status) && now - new Date(r.received_at || r.createdAt).getTime() > leaseSeconds * 1000).length,
    retries,
    dead_letters: {
      new: deadLetters.filter(inWindow).length,
      open: open.length,
      open_held: open.filter((d) => d.kind === 'invariant').length,
      replayed: deadLetters.filter((d) => d.status === 'replayed' && Date.parse(d.updatedAt) >= from).length,
    },
    top_failure: top,
    schedules: schedules
      .filter((s) => s.enabled !== false)
      .map((s) => ({
        workflow: s.workflow,
        ok: !silent.has(s.workflow) && !(s.last_alert_at && Date.parse(s.last_alert_at) > Date.parse(s.last_success_at || 0)),
        last_success_at: s.last_success_at || null,
        last_success: s.last_success_at ? formatTime(Date.parse(s.last_success_at), now, timeZone, Number(s.cadence_seconds) < 120) : 'never',
      })),
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const fmt = (n) => Number(n).toLocaleString('en-US');

export function digestEmail(stats, { explanation = null, title = 'n8n health' } = {}) {
  const dl = stats.dead_letters;
  const quiet = stats.schedules.filter((s) => !s.ok);
  const subject =
    `[${title}] ${fmt(stats.deliveries)} deliveries, ${fmt(stats.duplicates_blocked)} duplicates blocked, ` +
    `${dl.open} open dead letter${dl.open === 1 ? '' : 's'}` +
    (quiet.length ? `, ${quiet.length} silent schedule${quiet.length === 1 ? '' : 's'}` : '');
  const cell = (label, value, note = '') =>
    `<td style="padding:12px 16px;border:1px solid #e6e6ea;vertical-align:top"><div style="font-size:12px;color:#667">${label}</div><div style="font-size:22px;font-weight:600;margin-top:2px">${value}</div>${note ? `<div style="font-size:12px;color:#667;margin-top:2px">${note}</div>` : ''}</td>`;
  const scheduleRows = stats.schedules
    .map(
      (s) =>
        `<tr><td style="padding:6px 12px 6px 0">${esc(s.workflow)}</td><td style="padding:6px 12px 6px 0;color:${s.ok ? '#067647' : '#b42318'}">${s.ok ? 'on time' : 'silent'}</td><td style="padding:6px 0;color:#667">last success ${esc(s.last_success)}</td></tr>`,
    )
    .join('');
  const top = stats.top_failure;
  const html = `<div style="font:14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:640px;color:#111">
<p style="margin:0 0 4px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#667">Daily digest · last ${stats.window_hours} h</p>
<h2 style="margin:0 0 16px;font-size:20px;font-weight:600">${fmt(stats.processed)} processed, ${fmt(stats.duplicates_blocked)} duplicates blocked, ${dl.open} waiting</h2>
<table style="border-collapse:collapse;width:100%;font-size:14px"><tr>
${cell('Deliveries', fmt(stats.deliveries))}${cell('Duplicates blocked', fmt(stats.duplicates_blocked), 'same key seen before')}${cell('Retries', fmt(stats.retries), 'outbound calls that needed another try')}
</tr><tr>
${cell('Failed runs', fmt(stats.failed), stats.stuck ? `<span style="color:#b42318">${stats.stuck} claims stuck in flight</span>` : dl.open_held ? `plus ${dl.open_held} held by a check` : 'each one is a dead letter')}${cell('Dead letters open', fmt(dl.open), dl.open_held ? `${dl.open_held} held by a check` : 'none held by a check')}${cell('Replayed', fmt(dl.replayed), 'with their original keys')}
</tr></table>
${top ? `<h3 style="margin:22px 0 6px;font-size:15px">Most common open failure (${top.count}×)</h3><p style="margin:0"><b>${esc(top.workflow)}</b> at <b>${esc(top.node)}</b><br><code style="font-size:13px">${esc(top.error)}</code></p>` : ''}
${explanation ? `<div style="margin:12px 0 0;padding:10px 14px;background:#f6f6f8;border-left:3px solid #8a8a99"><div style="font-size:12px;color:#667;margin-bottom:2px">Likely cause, from the error text (Claude)</div>${esc(explanation)}</div>` : ''}
<h3 style="margin:22px 0 6px;font-size:15px">Schedules</h3>
<table style="border-collapse:collapse;font-size:14px">${scheduleRows || '<tr><td>No scheduled workflows registered.</td></tr>'}</table>
</div>`;
  const text = [
    subject,
    '',
    `Deliveries ${stats.deliveries} · processed ${stats.processed} · duplicates blocked ${stats.duplicates_blocked} · retries ${stats.retries}`,
    `Failed ${stats.failed}${stats.stuck ? ` (${stats.stuck} claims stuck in flight)` : ''} · dead letters open ${dl.open} (${dl.open_held} held by a check) · replayed ${dl.replayed}`,
    top ? `Most common open failure (${top.count}x): ${top.workflow} at ${top.node}: ${top.error}` : '',
    explanation ? `Likely cause (Claude): ${explanation}` : '',
    ...stats.schedules.map((s) => `${s.workflow}: ${s.ok ? 'on time' : 'SILENT'}, last success ${s.last_success}`),
  ]
    .filter((l) => l !== null)
    .join('\n');
  return { subject, html, text };
}
