// Checks that must hold before a run is allowed to change anything outside n8n.
//
// Each check is { name, expected, actual }. Numbers compare exactly (use integer cents), so
// 129.00 and 128.99 never pass as "close enough". A failed check stops the run with both values.
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

export function checkInvariants(checks) {
  if (!Array.isArray(checks)) throw new Error('checks must be an array of { name, expected, actual }');
  const failed = [];
  for (const c of checks) {
    if (!c || !c.name) throw new Error('every check needs a name');
    if (!Object.is(c.expected, c.actual)) {
      const diff = typeof c.expected === 'number' && typeof c.actual === 'number' ? c.actual - c.expected : null;
      failed.push({ name: c.name, expected: c.expected, actual: c.actual, diff });
    }
  }
  return { ok: failed.length === 0, failed, message: failed.map(describe).join('; ') };
}

function describe(f) {
  const off = f.diff === null ? '' : ` (off by ${f.diff > 0 ? '+' : ''}${f.diff})`;
  return `${f.name}: expected ${JSON.stringify(f.expected)}, got ${JSON.stringify(f.actual)}${off}`;
}
