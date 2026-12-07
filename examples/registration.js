// The example flow's own logic: a paid workshop sign-up form (Jotform/Typeform-style webhook with
// the payment already taken) that becomes a CRM contact and a deal.
//
// Self-contained: inlined into the example's Code nodes by build-workflows.mjs and imported by the
// tests and the chaos script.

export const COUPONS = {
  TEAM10: { percent: 10 },
  EARLY50: { amount_cents: 5000 },
};

// What the order should have cost, in integer cents. Percent discounts round half up to the cent.
export function orderTotalCents(sub) {
  const seats = Number(sub.seats);
  const unit = Number(sub.unit_price_cents);
  if (!Number.isInteger(seats) || seats < 1) throw new Error(`seats must be a whole number of at least 1, got ${JSON.stringify(sub.seats)}`);
  if (!Number.isInteger(unit) || unit < 0) throw new Error(`unit_price_cents must be whole cents, got ${JSON.stringify(sub.unit_price_cents)}`);
  const gross = seats * unit;
  const code = String(sub.coupon ?? '').trim().toUpperCase();
  if (!code) return gross;
  const c = COUPONS[code];
  if (!c) throw new Error(`unknown coupon ${JSON.stringify(sub.coupon)}`);
  const off = c.percent ? Math.floor((gross * c.percent) / 100 + 0.5) : Math.min(gross, c.amount_cents);
  return gross - off;
}

export function paymentChecks(sub) {
  return [{ name: 'amount_paid_cents', expected: orderTotalCents(sub), actual: Number(sub.amount_paid_cents) }];
}

export function toContact(sub) {
  const [first = '', ...rest] = String(sub.name ?? '').trim().split(/\s+/);
  return { email: sub.email, phone: sub.phone, first_name: first, last_name: rest.join(' '), company: sub.company, event_at: sub.submitted_at };
}

// HubSpot's batch upsert takes a unique property as the id, so a second delivery of the same
// submission updates the same deal instead of adding one.
export function toDealUpsert(sub, key, contactId) {
  const seats = Number(sub.seats);
  return {
    inputs: [
      {
        idProperty: 'kit_submission_key',
        id: key,
        properties: {
          dealname: `${sub.workshop || 'Workshop'} · ${sub.company || sub.name} · ${seats} seat${seats === 1 ? '' : 's'}`,
          amount: (Number(sub.amount_paid_cents) / 100).toFixed(2),
          dealstage: 'closedwon',
          kit_submission_key: key,
          kit_contact_id: String(contactId),
          contact_email: String(sub.email ?? '').trim(),
          submitted_at: sub.submitted_at,
        },
      },
    ],
  };
}
