// Which delivery of a key gets to run.
//
// n8n Data Tables have no unique index, so a delivery cannot "insert if absent". Instead every
// delivery inserts a claim row first and then reads all rows for its key. SQLite hands out ids in
// insert order, so every reader sees the same order and the lowest live id wins. Rows that failed
// (sent to the dead-letter table), lost an earlier claim, or were released by a person are not live,
// which is what lets a retry or replay of a failed delivery run again while retries of a running,
// finished or held one stay blocked.
//
// A claim still `received` or `processing` after its lease (10 minutes by default) is not live
// either: the run that made it died without reaching the error workflow (an n8n restart, say), and
// it must not block its key for good.
//
// Self-contained: build-workflows.mjs inlines this file into a Code node; the tests import it.

export const NOT_LIVE = ['failed', 'duplicate', 'released'];
const IN_FLIGHT = ['received', 'processing'];

export function isExpired(row, now, leaseSeconds) {
  if (!IN_FLIGHT.includes(row.status)) return false;
  const at = new Date(row.received_at || row.createdAt).getTime();
  return Number.isFinite(at) && now - at > leaseSeconds * 1000;
}

export function decideClaim(rows, myId, { now = Date.now(), leaseSeconds = 600 } = {}) {
  const mine = rows.find((r) => r.id === myId);
  if (!mine) throw new Error(`claim row ${myId} is missing from the rows read back for its key`);
  const live = rows
    .filter((r) => !NOT_LIVE.includes(r.status) && (r.id === myId || !isExpired(r, now, leaseSeconds)))
    .sort((a, b) => a.id - b.id);
  const first = live[0];
  const won = first.id === myId;
  return {
    won,
    duplicate: !won,
    deliveries: rows.length,
    first: won
      ? null
      : { claim_id: first.id, status: first.status, received_at: first.received_at, result: parseResult(first.result) },
  };
}

function parseResult(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// Delivery claims (not create locks) still in flight after their lease. The webhook already got a
// 2xx, so the provider won't send them again: the heartbeat monitor moves them to dead letters.
export function findExpired(rows, now = Date.now(), leaseSeconds = 600) {
  return rows.filter((r) => r.scope !== 'lock' && isExpired(r, now, leaseSeconds));
}
