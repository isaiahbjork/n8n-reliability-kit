// Which delivery of a key gets to run.
//
// n8n Data Tables have no unique index, so a delivery cannot "insert if absent". Instead every
// delivery inserts a claim row first and then reads all rows for its key. SQLite hands out ids in
// insert order, so every reader sees the same order and the lowest live id wins. Rows that failed
// (sent to the dead-letter table) or lost an earlier claim are not live, which is what lets a retry
// or replay of a failed delivery run again while retries of a running, finished or held one stay
// blocked.
//
// Self-contained: build-workflows.mjs inlines this file into a Code node; the tests import it.

export const NOT_LIVE = ['failed', 'duplicate'];

export function decideClaim(rows, myId) {
  const mine = rows.find((r) => r.id === myId);
  if (!mine) throw new Error(`claim row ${myId} is missing from the rows read back for its key`);
  const live = rows.filter((r) => !NOT_LIVE.includes(r.status)).sort((a, b) => a.id - b.id);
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
