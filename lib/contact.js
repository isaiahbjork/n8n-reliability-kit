// Contact matching for "upsert, never blind create".
//
// Match on normalized email first, then on phone in E.164. An incoming record only overwrites a
// field when it is at least as new as the last event that wrote the contact, so a late retry of an
// old form can't undo a newer one. Older records may still fill fields that are empty.
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

export const FIELDS = ['email', 'phone', 'firstname', 'lastname', 'company'];

export function normalizeEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(email) ? email : '';
}

// US/Canada numbers by default; anything already written with a + is kept if it has 8-15 digits.
export function normalizePhone(value) {
  const raw = String(value ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? '+' + digits : '';
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  return '';
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
// Re-case a name only when it was typed all lower or all upper; "McDonald" and "van der Berg" stay.
const title = (s) => {
  const t = clean(s);
  if (t !== t.toLowerCase() && t !== t.toUpperCase()) return t;
  return t.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (c) => c.toUpperCase());
};

export function normalizeContact(input) {
  const contact = {
    email: normalizeEmail(input.email),
    phone: normalizePhone(input.phone),
    firstname: title(input.firstname ?? input.first_name),
    lastname: title(input.lastname ?? input.last_name),
    company: clean(input.company),
    event_at: new Date(input.event_at ?? input.submitted_at ?? Date.now()).toISOString(),
  };
  if (!contact.email && !contact.phone) throw new Error('contact has neither a valid email nor a valid phone');
  return contact;
}

// The key two deliveries for the same person would both try to create under.
export function createLockKey(contact) {
  return 'create:' + (contact.email || contact.phone);
}

// What to PATCH on an existing CRM contact. Returns { patch, stale } where an empty patch means
// nothing to write.
export function planUpdate(existingProps, contact) {
  const last = existingProps.kit_last_event_at ? Date.parse(existingProps.kit_last_event_at) : -Infinity;
  const at = Date.parse(contact.event_at);
  const stale = at < last;
  const patch = {};
  for (const f of FIELDS) {
    const next = contact[f];
    if (!next) continue;
    const cur = existingProps[f] ?? '';
    if (stale ? !cur : cur !== next) patch[f] = next;
  }
  if (at > last) patch.kit_last_event_at = contact.event_at;
  return { patch, stale };
}

export function createProps(contact) {
  const props = { kit_last_event_at: contact.event_at };
  for (const f of FIELDS) if (contact[f]) props[f] = contact[f];
  return props;
}

// A phone match is a fallback for a person who gave no email or whose record has none. When both
// sides have an email and they differ, a shared number (an office line) is not the same person.
export function phoneMatchAllowed(existingProps, contact) {
  const theirs = normalizeEmail(existingProps?.email);
  return !contact.email || !theirs || theirs === contact.email;
}

// Several CRM records can already match (duplicates made before the kit was installed). Use the
// oldest one, the same record a person would keep when merging.
export function pickMatch(results) {
  if (!results?.length) return null;
  return [...results].sort((a, b) => Number(a.id) - Number(b.id))[0];
}
