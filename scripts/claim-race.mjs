// Sends the same delivery six times at once, eight rounds, to the kit's example webhook and checks
// that exactly one copy per round is accepted (202) and the rest are answered as duplicates (200).
//
//   node scripts/claim-race.mjs        (after npm run up)
const N8N = `http://localhost:${process.env.N8N_PORT || 45678}`;
const ROUNDS = 8;
const COPIES = 6;
let bad = 0;
for (let round = 1; round <= ROUNDS; round++) {
  const id = `race_${Date.now()}_${round}`;
  const body = JSON.stringify({
    submission_id: id,
    workshop: 'CRM cleanup clinic',
    submitted_at: new Date().toISOString(),
    name: 'Race Check',
    email: `${id}@example.com`,
    phone: '415 555 0199',
    company: 'Race Check Co',
    seats: 1,
    unit_price_cents: 14900,
    amount_paid_cents: 14900,
  });
  const codes = await Promise.all(
    Array.from({ length: COPIES }, () =>
      fetch(`${N8N}/webhook/form-kit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }).then((r) => r.status),
    ),
  );
  const accepted = codes.filter((c) => c === 202).length;
  const duplicates = codes.filter((c) => c === 200).length;
  if (accepted !== 1 || duplicates !== COPIES - 1) bad++;
  console.log(`round ${round}: ${accepted} accepted, ${duplicates} duplicates  [${codes.join(' ')}]`);
}
console.log(bad ? `FAIL: ${bad} of ${ROUNDS} rounds` : `PASS: one winner in each of ${ROUNDS} rounds of ${COPIES} parallel copies`);
process.exit(bad ? 1 : 0);
