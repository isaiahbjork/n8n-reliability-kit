// "It didn't run" is the failure nobody gets an error for. Every scheduled workflow writes a
// heartbeat when it succeeds; the monitor compares each one with the cadence it should keep.
//
// A schedule row: { workflow, cadence_seconds, grace_seconds, last_success_at, last_alert_at,
// watch_since, enabled }. One alert per silence: after alerting, the monitor stays quiet until the
// workflow succeeds again.
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

export function findSilent(schedules, now = Date.now(), timeZone = 'UTC') {
  const silent = [];
  for (const s of schedules) {
    if (s.enabled === false || !Number(s.cadence_seconds)) continue;
    const base = Date.parse(s.last_success_at || s.watch_since || s.createdAt);
    if (Number.isNaN(base)) throw new Error(`schedule "${s.workflow}" has no last_success_at or watch_since`);
    const due = base + (Number(s.cadence_seconds) + Number(s.grace_seconds)) * 1000;
    if (now <= due) continue;
    if (s.last_alert_at && Date.parse(s.last_alert_at) > base) continue;
    const overdue = Math.round((now - due) / 1000);
    silent.push({
      id: s.id,
      workflow: s.workflow,
      last_success_at: s.last_success_at || null,
      overdue_seconds: overdue,
      message: describeSilence(s, now, timeZone, overdue),
    });
  }
  return silent;
}

export function describeSilence(s, now, timeZone, overdueSeconds) {
  const cadence = Number(s.cadence_seconds);
  const since = s.last_success_at
    ? `hasn't succeeded since ${formatTime(Date.parse(s.last_success_at), now, timeZone, cadence < 120)}`
    : `hasn't succeeded since monitoring started at ${formatTime(Date.parse(s.watch_since || s.createdAt), now, timeZone, cadence < 120)}`;
  return `${s.workflow} ${since}. It should run every ${formatDuration(cadence)}; it is ${formatDuration(overdueSeconds)} past its ${formatDuration(Number(s.grace_seconds))} grace period.`;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function formatTime(ts, now, timeZone = 'UTC', withSeconds = false) {
  const opts = { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  if (withSeconds) opts.second = '2-digit';
  const day = (t) => new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(t);
  const clock = new Intl.DateTimeFormat('en-GB', opts).format(ts);
  const zone = timeZone === 'UTC' ? 'UTC' : timeZone;
  if (day(ts) === day(now)) return `${clock} ${zone}`;
  const date = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(ts);
  return `${date}, ${clock} ${zone}`;
}
