// What the error workflow stores for a failed run, and when it emails about it.
//
// The Error Trigger gives the failed execution's id, workflow, last node and error, but not its
// input. The intake stored the input when it claimed the delivery, so the dead letter joins the two:
// enough to see what failed and to post the same payload again with the same key.
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

export const INVARIANT_PREFIX = 'Invariant failed';

export function shapeDeadLetter(trigger, claim) {
  const exec = trigger.execution ?? {};
  const err = exec.error ?? {};
  // n8n appends the Code node's line number ("... [line 61]"); it means nothing to the reader.
  const message = String(err.message || 'unknown error').replace(/\s*\[line \d+\]\s*$/, '').slice(0, 2000);
  const kind = message.startsWith(INVARIANT_PREFIX) ? 'invariant' : 'error';
  return {
    workflow: trigger.workflow?.name ?? 'unknown workflow',
    workflow_id: String(trigger.workflow?.id ?? ''),
    node: err.node?.name || exec.lastNodeExecuted || '',
    error: message,
    kind,
    execution_id: String(exec.id ?? ''),
    key: claim?.key ?? '',
    claim_id: claim?.id ?? null,
    payload: claim?.payload ?? '',
    headers: claim?.headers ?? '',
    webhook: claim?.webhook ?? '',
    // A failed invariant fails the same way on replay until a person fixes the source record.
    replayable: Boolean(claim?.payload) && kind === 'error',
    // A failed claim lets the provider's own retry (or a replay) run again. A held one keeps
    // blocking retries of the same delivery, which would only fail the same check again.
    claim_status: kind === 'invariant' ? 'held' : 'failed',
    status: 'open',
  };
}

// A claim that never finished or failed: its run stopped without reaching the error workflow (an
// n8n restart mid-run, say). It has its payload, so it can be replayed like any other failure.
export function stuckDeadLetter(claim, leaseSeconds = 600) {
  return {
    workflow: `Webhook ${claim.webhook || '(unknown)'}`,
    workflow_id: '',
    node: '(stopped mid-run)',
    error: `Claimed at ${new Date(claim.received_at || claim.createdAt).toISOString()} and still ${claim.status} after ${Math.round(leaseSeconds / 60)} minutes: the run stopped without reaching the error workflow`,
    kind: 'stuck',
    execution_id: String(claim.execution_id ?? ''),
    key: claim.key,
    claim_id: claim.id,
    payload: claim.payload ?? '',
    headers: claim.headers ?? '',
    webhook: claim.webhook ?? '',
    replayable: Boolean(claim.payload),
    claim_status: 'failed',
    status: 'open',
  };
}

// One email per workflow and node per window; everything else waits for the digest.
export function shouldAlert(recent, dl, now = Date.now(), windowMs = 15 * 60 * 1000) {
  return !recent.some(
    (r) => r.alerted && r.workflow === dl.workflow && r.node === dl.node && now - Date.parse(r.createdAt) < windowMs,
  );
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function alertEmail(dl, { n8nBase = '', replayUrl = '', keyHeader = 'X-Kit-Key' } = {}) {
  const what = dl.kind === 'invariant' ? 'stopped before changing anything' : 'failed after its retries';
  const subject = `[n8n] ${dl.workflow} ${what} at "${dl.node}"`;
  const id = dl.id ?? '<id>';
  const next =
    dl.kind === 'invariant'
      ? `Nothing was written to the CRM, and retries of this delivery are held. Once the record is right, release and replay it: POST ${replayUrl} with header ${keyHeader} and {"ids":[${id}],"release":true}, adding "payload": {...} to send the corrected record.`
      : dl.replayable
        ? `Replay it once the cause is fixed: POST ${replayUrl} with header ${keyHeader} and {"ids":[${id}]}. The replay keeps its original key, so it cannot create a second record.`
        : 'There is no stored payload for this run, so it cannot be replayed. Open the execution to see its input.';
  const execLink = n8nBase && dl.workflow_id && dl.execution_id ? `${n8nBase}/workflow/${dl.workflow_id}/executions/${dl.execution_id}` : '';
  const row = (k, v) =>
    `<tr><td style="padding:6px 12px 6px 0;color:#667;vertical-align:top;white-space:nowrap">${k}</td><td style="padding:6px 0;color:#111">${v}</td></tr>`;
  const html = `<div style="font:14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:620px;color:#111">
<p style="margin:0 0 4px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:${dl.kind === 'invariant' ? '#9a5b00' : '#b42318'}">${dl.kind === 'invariant' ? 'Held for a person' : 'Dead letter'}</p>
<h2 style="margin:0 0 14px;font-size:20px;font-weight:600">${esc(dl.workflow)} ${what}</h2>
<table style="border-collapse:collapse;font-size:14px">
${row('Node', esc(dl.node))}
${row('Error', `<code style="font-size:13px">${esc(dl.error)}</code>`)}
${row('Key', `<code style="font-size:13px">${esc(dl.key) || '(none)'}</code>`)}
${row('Execution', execLink ? `<a href="${esc(execLink)}">#${esc(dl.execution_id)}</a>` : '#' + esc(dl.execution_id))}
</table>
<p style="margin:16px 0 0">${esc(next).replace(keyHeader, `<code style="white-space:nowrap">${keyHeader}</code>`).replace(esc(replayUrl) || '\u0000', `<code style="white-space:nowrap">${esc(replayUrl)}</code>`)}</p>
<p style="margin:16px 0 0;color:#667;font-size:12px">More failures at this node in the next 15 minutes go to the daily digest instead of your inbox.</p>
</div>`;
  const text = `${dl.workflow} ${what} at "${dl.node}"\nError: ${dl.error}\nKey: ${dl.key || '(none)'}\nExecution: ${execLink || dl.execution_id}\n\n${next}\n`;
  return { subject, html, text };
}
