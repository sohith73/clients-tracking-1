/**
 * Operator work time: how long each operator actually worked on a day, worked
 * out from the apply timestamps the dashboard already stores.
 *
 * THE SIGNAL
 * ----------
 * Every apply an operator makes goes through the dashboard backend's
 * UpdateChanges controller. On the first move into Applied it stamps
 * `appliedDate` with the IST wall clock ("1/12/2026, 9:57:12 am", day-first,
 * second precision) and pushes "applied by <operator name>" onto `timeline`.
 * That pair is the only per-action record of human work in the shared DB:
 *
 *   - `operatorEmail` is NOT used for attribution. It is overwritten by every
 *     later status change, so a card Sonali applied and the client later moved
 *     to Interviewing reads "user@flashfirehq".
 *   - `currentStatus` loses the applier the same way ("rejected by Mail").
 *   - The timeline entry is append-only, so its first "applied by X" survives.
 *
 * Extension and autopilot pushes create cards in Saved and never apply, so
 * they never reach this data. "applied by user" is the client moving their own
 * card; it is counted under Others and never as operator time.
 *
 * THE METHOD
 * ----------
 * Last minus first overstates work because it includes lunch and every other
 * break. Instead:
 *
 *   1. Shifts. An operator's applies are split wherever two of them are at
 *      least SHIFT_GAP apart (4 h). A shift belongs to the work day it starts
 *      in, so 12:42 pm to 2:29 am the next morning is one shift on the first
 *      day. Gaps between 4 h and 8 h are rare in the data
 *      (18 of 31,553 in November), which is what makes 4 h a clean cut.
 *   2. Sessions. Inside a shift, a gap longer than IDLE_GAP (15 min) is a
 *      break. Gaps up to 15 min hold 96.7% of all consecutive-apply gaps; the
 *      per-minute count falls off steeply until about 12 min and is flat after
 *      it, so anything longer reads as time away, not time on one application.
 *   3. Handling credit. Each session starts HANDLING (2 min, the median gap
 *      between applies) before its first apply, so a lone apply counts as 2 min
 *      of work rather than zero.
 *   4. Active time is the sum of session lengths. Span is first to last apply
 *      of each shift (plus the credit). Break time is span minus active time.
 *
 * DAY WINDOW
 * ----------
 * Operators keep different hours, so the caller picks which clock hours count
 * as one work day (IST). The default is 08:00 to 03:00 the next morning. An
 * apply outside every day's window is not counted at all, neither as time nor
 * as an application. A window whose end equals its start is a full 24 h day.
 *
 * APPLICATION TIMING
 * ------------------
 * Separate from the work hours above, and never feeding them. The dashboard
 * backend stamps `opsTiming` on a job card: `firstOpenedAt` the first time an
 * operator opens it (never overwritten) and `downloadedAt` the operator's
 * latest resume download before the apply. Cards applied before that update
 * have neither. Per apply:
 *
 *   - start is downloadedAt, or firstOpenedAt when there was no download.
 *   - A start after the apply is not usable (the card was reopened later).
 *     appliedDate only has whole seconds, so a start inside the same second
 *     still counts.
 *   - took = apply minus start. Up to TIMING_LONG_MIN (60 min) is measured;
 *     longer is shown as 'long' but kept out of the median, because a card
 *     opened in the morning and applied after lunch says nothing about how
 *     long the application took.
 *
 * Everything here is pure, so it is unit tested without Mongo. loadWorkTime()
 * at the bottom does the one indexed read.
 */

export const IST_OFFSET_MS = 330 * 60 * 1000;
const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

export const WORK_TIME_DEFAULTS = Object.freeze({
  idleGapMin: 15,
  shiftGapHours: 4,
  handlingMin: 2,
  // The work day window, IST: 08:00 to 03:00 the next morning (19 h). Shifts
  // are found by gaps, not by the clock, and each one is credited to the work
  // day it STARTS in, so a night owl's 00:10 apply stays on the evening it
  // belongs to. Applies between 03:00 and 08:00 fall outside every window.
  dayStartMin: 8 * 60,
  dayWindowMin: 19 * 60,
  // Applies closer together than this are marked, not worked: nobody fills an
  // application in under 10 s, so a run of them is a batch being ticked off.
  burstGapSec: 10,
  burstMinRun: 5,
  // A session with a single apply that sits at least this far from the
  // operator's other work. Often a late fix-up rather than real work.
  loneGapMin: 60,
});

export const MAX_RANGE_DAYS = 31;

/** An apply that took longer than this from its start is 'long', not measured. */
export const TIMING_LONG_MIN = 60;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// ---------------------------------------------------------------- dates -----

/** "YYYY-MM-DD" -> start of that IST day as epoch ms, or null when invalid. */
export function istDayStartMs(ymd) {
  const m = DAY_RE.exec(String(ymd || ''));
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const utc = Date.UTC(y, mo - 1, d);
  const back = new Date(utc);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return utc - IST_OFFSET_MS;
}

/** Epoch ms -> the IST calendar date it falls on, "YYYY-MM-DD". */
export function istYmd(ms) {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Epoch ms -> IST hour of day, 0-23. */
export function istHour(ms) {
  return new Date(ms + IST_OFFSET_MS).getUTCHours();
}

/** Shift a "YYYY-MM-DD" by whole days. */
export function addDays(ymd, n) {
  return istYmd(istDayStartMs(ymd) + n * DAY_MS);
}

/** Every "YYYY-MM-DD" from `from` to `to`, inclusive. */
export function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/**
 * Parse the IST wall-clock string UpdateChanges writes into appliedDate.
 *
 * It is `toLocaleString('en-IN')`, always day-first: "1/12/2026, 9:57:12 am".
 * clientApplyStats.js records that the collection has zero month-first rows,
 * and new Date() must never see it (it would read 1/12 as 12 January). An ISO
 * string is accepted too. Anything else returns null and is skipped.
 */
export function parseAppliedDateMs(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  const s = String(value ?? '').trim();
  if (!s) return null;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap])\.?m\.?$/i.exec(s);
  if (m) {
    const [day, month, year, h12, min, sec] = [m[1], m[2], m[3], m[4], m[5], m[6] || '0'].map(Number);
    if (month < 1 || month > 12 || day < 1 || day > 31 || h12 < 1 || h12 > 12 || min > 59 || sec > 59) return null;
    const hour = (h12 % 12) + (m[7].toLowerCase() === 'p' ? 12 : 0);
    const utc = Date.UTC(year, month - 1, day, hour, min, sec);
    if (new Date(utc).getUTCDate() !== day) return null; // 31/11 and friends
    return utc - IST_OFFSET_MS;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * Anchored regexes matching appliedDate on each IST day, written so Mongo can
 * turn each into a tight { appliedDate: 1 } index range.
 *
 * Padded and unpadded day and month both occur, so every spelling is its own
 * literal pattern. An optional "0?" at the front would be shorter, but it
 * leaves the regex with no fixed prefix and Mongo then walks the whole index
 * (measured: 262,399 keys examined for 4,183 matches). The lookahead stops
 * "1/12/2026" from also matching "11/12/2026"; it sits after the literal
 * prefix, so it does not widen the scan.
 */
export function appliedDayPatterns(days) {
  const out = [];
  for (const ymd of days) {
    const [y, mo, d] = ymd.split('-').map(Number);
    const dd = new Set([String(d), String(d).padStart(2, '0')]);
    const mm = new Set([String(mo), String(mo).padStart(2, '0')]);
    for (const a of dd) for (const b of mm) out.push(new RegExp(`^${a}/${b}/${y}(?=\\D)`));
  }
  return out;
}

// ---------------------------------------------------------- attribution -----

/**
 * Cards that still count as applications: Applied, Interviewing, Rejected,
 * Offer. The same rule as the Applications view (getOperationsPerformanceReport),
 * so an apply that was later deleted or removed is not counted twice as work
 * done for the client, though its click still counts toward time.
 */
export function isCountedStatus(status) {
  return /applied|reject|interview|offer/i.test(String(status || ''));
}

/** The name in the first "applied by <name>" timeline entry, or '' when absent. */
export function applierFromTimeline(timeline) {
  if (!Array.isArray(timeline)) return '';
  for (const entry of timeline) {
    const s = String(entry ?? '').trim();
    if (!/^applied\b/i.test(s)) continue;
    const m = /\bby\s+(.+)$/i.exec(s);
    return m ? m[1].trim() : '';
  }
  return '';
}

const titleCase = (s) => String(s).replace(/\b\p{L}/gu, (c) => c.toUpperCase());

/**
 * Map the free-text names in timelines to people.
 *
 * The dashboard writes whatever name the operator's session carried, so one
 * person shows up as "Sonali", "sonali" and sometimes their email. Matching is
 * case-insensitive against both the operator's name and their email's local
 * part. A name that matches nobody still gets its own row (an operator whose
 * account was removed is still a person who worked); it is just marked.
 *
 * @param {{ name?: string, email?: string }[]} operations
 * @returns {(raw: string) => { key: string, name: string, email: string|null, known: boolean, other: boolean }}
 */
export function makeOperatorResolver(operations = []) {
  const byAlias = new Map();
  for (const op of operations) {
    const email = String(op?.email || '').toLowerCase().trim();
    if (!email) continue;
    const person = { key: email, name: titleCase(String(op.name || email.split('@')[0]).trim()), email, known: true, other: false };
    for (const alias of [email, email.split('@')[0], String(op.name || '').toLowerCase().trim()]) {
      if (alias && !byAlias.has(alias)) byAlias.set(alias, person);
    }
  }
  return (raw) => {
    const alias = String(raw || '').toLowerCase().trim().replace(/\s+/g, ' ');
    if (!alias || alias === 'user') {
      return { key: 'others', name: 'Others', email: null, known: false, other: true };
    }
    const hit = byAlias.get(alias) || byAlias.get(alias.split('@')[0]);
    if (hit) return hit;
    return { key: `name:${alias}`, name: titleCase(alias), email: null, known: false, other: false };
  };
}

// ------------------------------------------------------------ sessions -----

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** Linear-interpolated quantile of an already sorted array; q = 0.5 matches median(). */
const quantileSorted = (s, q) => {
  if (!s.length) return null;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
};

const round = (x, dp = 1) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** dp) / 10 ** dp);

/** Split sorted timestamps wherever the gap is at least `gapMs` (strictly greater when `strict`). */
export function splitByGap(times, gapMs, { strict = false } = {}) {
  const groups = [];
  let cur = [];
  for (const t of times) {
    const prev = cur[cur.length - 1];
    if (cur.length && (strict ? t - prev > gapMs : t - prev >= gapMs)) {
      groups.push(cur);
      cur = [];
    }
    cur.push(t);
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/**
 * Work sessions from one shift's sorted apply times.
 * A gap longer than the idle threshold ends a session. Each session starts the
 * handling credit before its first apply.
 */
export function buildSessions(times, opts = WORK_TIME_DEFAULTS) {
  const idleMs = opts.idleGapMin * MIN_MS;
  const handlingMs = opts.handlingMin * MIN_MS;
  return splitByGap(times, idleMs, { strict: true }).map((g) => ({
    startAt: g[0] - handlingMs,
    endAt: g[g.length - 1],
    firstApplyAt: g[0],
    applies: g.length,
  }));
}

/** How many applies sit in runs of at least `minRun` applies each under `gapSec` apart. */
export function countBurstApplies(times, gapSec = WORK_TIME_DEFAULTS.burstGapSec, minRun = WORK_TIME_DEFAULTS.burstMinRun) {
  let total = 0;
  let run = 1;
  for (let i = 1; i <= times.length; i += 1) {
    if (i < times.length && times[i] - times[i - 1] < gapSec * 1000) {
      run += 1;
    } else {
      if (run >= minRun) total += run;
      run = 1;
    }
  }
  return total;
}

/** The work day an apply or shift start belongs to: its IST date, with the day starting at dayStartMin. */
export function workDayOf(ms, opts = WORK_TIME_DEFAULTS) {
  return istYmd(ms - opts.dayStartMin * MIN_MS);
}

/** True when the apply falls inside its work day's window (dayStartMin plus dayWindowMin). */
export function inDayWindow(ms, opts = WORK_TIME_DEFAULTS) {
  const sinceStart = (((ms + IST_OFFSET_MS - opts.dayStartMin * MIN_MS) % DAY_MS) + DAY_MS) % DAY_MS;
  return sinceStart < opts.dayWindowMin * MIN_MS;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_DAY_WINDOW = Object.freeze({ start: '08:00', end: '03:00' });

const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/**
 * "HH:MM" start and end (IST, 24 h) -> { dayStartMin, dayWindowMin }, or null
 * when either is malformed. An end at or before the start is the next morning;
 * an end equal to the start is a full 24 h day.
 */
export function parseDayWindow(start = DEFAULT_DAY_WINDOW.start, end = DEFAULT_DAY_WINDOW.end) {
  const a = HHMM_RE.exec(String(start));
  const b = HHMM_RE.exec(String(end));
  if (!a || !b) return null;
  const startMin = Number(a[1]) * 60 + Number(a[2]);
  const endMin = Number(b[1]) * 60 + Number(b[2]);
  const len = (endMin - startMin + 1440) % 1440;
  return { dayStartMin: startMin, dayWindowMin: len === 0 ? 1440 : len };
}

/** The window as the API reports it. */
export function describeDayWindow(opts = WORK_TIME_DEFAULTS) {
  const endMin = (opts.dayStartMin + opts.dayWindowMin) % 1440;
  return {
    start: hhmm(opts.dayStartMin),
    end: hhmm(endMin),
    hours: round(opts.dayWindowMin / 60, 2),
    overnight: opts.dayStartMin + opts.dayWindowMin > 1440,
  };
}

/**
 * One operator's row for one work day, from the applies of every shift that
 * started in it.
 *
 * Every apply click counts toward time, including cards the operator later
 * deleted: the click was still work. `applications` only counts cards that are
 * still in Applied, Interviewing, Rejected or Offer, which is the rule the
 * Applications view uses, so the two views agree on the count.
 *
 * @param {{ at: number, client: string, counted: boolean }[]} actions  sorted by `at`
 * @param {number|null} prevAt  the operator's apply just before this day's first, if any
 * @param {number|null} nextAt  the operator's apply just after this day's last, if any
 */
export function summarizeDay(actions, opts = WORK_TIME_DEFAULTS, { prevAt = null, nextAt = null } = {}) {
  const handlingMs = opts.handlingMin * MIN_MS;
  const times = actions.map((a) => a.at);
  const shifts = splitByGap(times, opts.shiftGapHours * HOUR_MS);
  const sessions = shifts.flatMap((s) => buildSessions(s, opts));
  const activeMs = sessions.reduce((sum, s) => sum + (s.endAt - s.startAt), 0);
  // Span is per shift, so two shifts on one day do not count the hours
  // between them (someone who did 1 h at 9 am and 6 h from 7 pm did not
  // work a 16 h day).
  const spanMs = shifts.reduce((sum, s) => sum + (s[s.length - 1] - s[0]) + handlingMs, 0);
  const breakMs = Math.max(0, spanMs - activeMs);
  const firstAt = times[0];
  const lastAt = times[times.length - 1];
  const gaps = [];
  for (let i = 1; i < times.length; i += 1) gaps.push(times[i] - times[i - 1]);

  const byHour = new Array(24).fill(0);
  for (const t of times) byHour[istHour(t)] += 1;
  const peakCount = Math.max(...byHour);
  const peakHour = byHour.indexOf(peakCount);

  // Lone applies: one apply with nothing else from the operator within
  // loneGapMin either side. Often a late fix-up, not a stretch of work. The
  // neighbours may sit outside this day, hence prevAt / nextAt.
  const loneMs = opts.loneGapMin * MIN_MS;
  let loneApplies = 0;
  times.forEach((t, i) => {
    const before = i > 0 ? times[i - 1] : prevAt;
    const after = i < times.length - 1 ? times[i + 1] : nextAt;
    if (before == null && after == null) return; // their only apply: nothing to compare against
    if ((before == null || t - before >= loneMs) && (after == null || after - t >= loneMs)) loneApplies += 1;
  });

  const burstApplies = countBurstApplies(times, opts.burstGapSec, opts.burstMinRun);
  const applyClicks = times.length;
  const applications = actions.filter((a) => a.counted !== false).length;
  const activeMin = activeMs / MIN_MS;
  const flags = [];
  if (burstApplies > 0) flags.push({ kind: 'bursts', count: burstApplies });
  if (loneApplies > 0) flags.push({ kind: 'lone', count: loneApplies });
  if (shifts.length > 1) flags.push({ kind: 'shifts', count: shifts.length });
  if (istYmd(lastAt) !== istYmd(firstAt)) flags.push({ kind: 'past-midnight' });

  return {
    applications,
    applyClicks,
    deletedAfterApply: applyClicks - applications,
    clients: new Set(actions.map((a) => a.client).filter(Boolean)).size,
    firstAt: new Date(firstAt).toISOString(),
    lastAt: new Date(lastAt).toISOString(),
    spanHours: round(spanMs / HOUR_MS, 2),
    activeHours: round(activeMs / HOUR_MS, 2),
    breakHours: round(breakMs / HOUR_MS, 2),
    idlePct: round(spanMs > 0 ? (100 * breakMs) / spanMs : 0, 0),
    shifts: shifts.length,
    sessionCount: sessions.length,
    longestSessionMin: round(Math.max(...sessions.map((s) => (s.endAt - s.startAt) / MIN_MS)), 0),
    minutesPerApp: round(applications > 0 ? activeMin / applications : null, 1),
    appsPerActiveHour: round(activeMin > 0 ? applications / (activeMin / 60) : null, 1),
    medianGapMin: round(gaps.length ? median(gaps) / MIN_MS : null, 1),
    peakHour,
    peakHourApps: peakCount,
    burstApplies,
    loneApplies,
    flags,
    sessions: sessions.map((s) => ({
      startAt: new Date(s.startAt).toISOString(),
      endAt: new Date(s.endAt).toISOString(),
      applies: s.applies,
    })),
  };
}

// -------------------------------------------------------------- timing -----

/** A Date, ISO string or epoch ms -> epoch ms, or null. */
function toMs(v) {
  if (v == null || v === '') return null;
  const t = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

const isoOrNull = (ms) => (ms == null ? null : new Date(ms).toISOString());

/**
 * How long one apply took from its start. See APPLICATION TIMING above.
 *
 * @param {{ at: number, openedAt?: number|null, downloadedAt?: number|null }} a
 * @returns {{ tookMin: number|null, status: 'measured'|'long'|'no-start' }}
 */
export function classifyApplyTiming(a, longMin = TIMING_LONG_MIN) {
  const start = a.downloadedAt ?? a.openedAt ?? null;
  // appliedDate is truncated to the second, so allow the rest of that second.
  if (start == null || start > a.at + 999) return { tookMin: null, status: 'no-start' };
  const tookMin = Math.max(0, a.at - start) / MIN_MS;
  return { tookMin, status: tookMin <= longMin ? 'measured' : 'long' };
}

/**
 * Timing for one operator's day. `timing` is always there; `applyTimes` is the
 * per-apply list when `withList`, else null (multi-day ranges stay small).
 *
 * @param {{ at: number, client?: string, openedAt?: number|null, downloadedAt?: number|null, company?: string, title?: string, jobId?: string }[]} items
 */
export function summarizeTiming(items, { withList = false, longMin = TIMING_LONG_MIN } = {}) {
  const sorted = [...items].sort((x, y) => x.at - y.at);
  const classified = sorted.map((a) => ({ a, ...classifyApplyTiming(a, longMin) }));
  const measuredMins = classified.filter((c) => c.status === 'measured').map((c) => c.tookMin).sort((x, y) => x - y);
  const timing = {
    measured: measuredMins.length,
    long: classified.filter((c) => c.status === 'long').length,
    noStart: classified.filter((c) => c.status === 'no-start').length,
    medianMin: round(quantileSorted(measuredMins, 0.5), 1),
    p75Min: round(quantileSorted(measuredMins, 0.75), 1),
    fastest: round(measuredMins.length ? measuredMins[0] : null, 1),
    slowest: round(measuredMins.length ? measuredMins[measuredMins.length - 1] : null, 1),
  };
  const applyTimes = withList
    ? classified.map(({ a, tookMin, status }) => ({
        appliedAt: new Date(a.at).toISOString(),
        openedAt: isoOrNull(a.openedAt ?? null),
        downloadedAt: isoOrNull(a.downloadedAt ?? null),
        tookMin: round(tookMin, 1),
        status,
        company: a.company || '',
        title: a.title || '',
        client: a.client || '',
        jobId: a.jobId || '',
      }))
    : null;
  return { timing, applyTimes };
}

/**
 * The whole report from resolved apply actions.
 *
 * `actions` should cover one day either side of the range, so a shift that
 * started the evening before is recognised (and left out) and a shift that
 * runs past midnight on the last day is kept whole.
 *
 * Timing fields (openedAt, downloadedAt as epoch ms; company, title, jobId)
 * are optional on each action; without them every apply is 'no-start'.
 * Per-apply lists are only built when the range is a single day.
 *
 * @param {{ person: ReturnType<ReturnType<typeof makeOperatorResolver>>, at: number, client: string, counted?: boolean, openedAt?: number|null, downloadedAt?: number|null, company?: string, title?: string, jobId?: string }[]} actions
 * @param {{ from: string, to: string }} range  work days, inclusive
 */
export function computeWorkTime(actions, { from, to }, opts = WORK_TIME_DEFAULTS) {
  const shiftGapMs = opts.shiftGapHours * HOUR_MS;
  const days = daysBetween(from, to);
  const dayIndex = new Map(days.map((d, i) => [d, i]));
  const perDay = days.map((date) => ({ date, rows: [], clients: new Set(), others: { applications: 0, clients: new Set() } }));

  const people = new Map();
  for (const a of actions) {
    if (!Number.isFinite(a.at)) continue;
    // Outside the chosen hours: not part of any work day.
    if (!inDayWindow(a.at, opts)) continue;
    if (a.person.other) {
      // Client self-applies and unattributed applies: counted, never timed.
      const i = dayIndex.get(workDayOf(a.at, opts));
      if (i == null || a.counted === false) continue;
      perDay[i].others.applications += 1;
      if (a.client) {
        perDay[i].others.clients.add(a.client);
        perDay[i].clients.add(a.client);
      }
      continue;
    }
    if (!people.has(a.person.key)) people.set(a.person.key, { person: a.person, items: [] });
    people.get(a.person.key).items.push({
      at: a.at,
      client: a.client,
      counted: a.counted !== false,
      openedAt: toMs(a.openedAt),
      downloadedAt: toMs(a.downloadedAt),
      company: a.company,
      title: a.title,
      jobId: a.jobId,
    });
  }

  for (const { person, items } of people.values()) {
    items.sort((x, y) => x.at - y.at);
    // Shifts across the whole fetched window, so midnight is never a boundary.
    const shifts = [];
    let cur = [];
    for (const it of items) {
      if (cur.length && it.at - cur[cur.length - 1].at >= shiftGapMs) {
        shifts.push(cur);
        cur = [];
      }
      cur.push(it);
    }
    if (cur.length) shifts.push(cur);

    const byDate = new Map();
    shifts.forEach((s, si) => {
      const date = workDayOf(s[0].at, opts);
      if (!dayIndex.has(date)) return;
      if (!byDate.has(date)) byDate.set(date, { items: [], firstShift: si, lastShift: si });
      const g = byDate.get(date);
      g.items.push(...s);
      g.lastShift = si;
    });

    for (const [date, g] of byDate) {
      const before = shifts[g.firstShift - 1];
      const after = shifts[g.lastShift + 1];
      const row = summarizeDay(g.items, opts, {
        prevAt: before ? before[before.length - 1].at : null,
        nextAt: after ? after[0].at : null,
      });
      if (!person.known) row.flags.push({ kind: 'not-in-list' });
      const day = perDay[dayIndex.get(date)];
      for (const it of g.items) if (it.client) day.clients.add(it.client);
      const { timing, applyTimes } = summarizeTiming(g.items, { withList: from === to });
      day.rows.push({ key: person.key, name: person.name, email: person.email, known: person.known, date, ...row, timing, applyTimes });
    }
  }

  const outDays = perDay.map((d) => {
    d.rows.sort((a, b) => b.applications - a.applications || a.name.localeCompare(b.name));
    const others = { applications: d.others.applications, clients: d.others.clients.size };
    return { date: d.date, rows: d.rows, others, totals: dayTotals(d.rows, others, d.clients.size) };
  });

  return {
    from,
    to,
    timezone: 'Asia/Kolkata',
    method: {
      source: 'appliedDate + first "applied by" timeline entry on jobdbs',
      idleGapMin: opts.idleGapMin,
      shiftGapHours: opts.shiftGapHours,
      handlingMin: opts.handlingMin,
      dayStartHour: Math.floor(opts.dayStartMin / 60),
      dayWindow: describeDayWindow(opts),
      burstGapSec: opts.burstGapSec,
      burstMinRun: opts.burstMinRun,
      loneGapMin: opts.loneGapMin,
    },
    days: outDays,
    summary: summarizeRange(outDays),
  };
}

function dayTotals(rows, others, clients) {
  const applications = rows.reduce((s, r) => s + r.applications, 0);
  const activeHours = rows.reduce((s, r) => s + r.activeHours, 0);
  return {
    operators: rows.length,
    applications,
    applyClicks: rows.reduce((s, r) => s + r.applyClicks, 0),
    breakHours: round(rows.reduce((s, r) => s + r.breakHours, 0), 2),
    applicationsWithOthers: applications + others.applications,
    clients,
    activeHours: round(activeHours, 2),
    spanHours: round(rows.reduce((s, r) => s + r.spanHours, 0), 2),
    appsPerActiveHour: round(activeHours > 0 ? applications / activeHours : null, 1),
    minutesPerApp: round(applications > 0 ? (activeHours * 60) / applications : null, 1),
  };
}

/** Per-operator totals and per-day averages across every day in the range they worked. */
export function summarizeRange(days) {
  const byKey = new Map();
  for (const d of days) {
    for (const r of d.rows) {
      if (!byKey.has(r.key)) {
        byKey.set(r.key, { key: r.key, name: r.name, email: r.email, known: r.known, daysWorked: 0, applications: 0, applyClicks: 0, deletedAfterApply: 0, clients: 0, activeHours: 0, spanHours: 0, breakHours: 0, sessionCount: 0, burstApplies: 0, loneApplies: 0 });
      }
      const s = byKey.get(r.key);
      s.daysWorked += 1;
      s.applications += r.applications;
      s.applyClicks += r.applyClicks;
      s.deletedAfterApply += r.deletedAfterApply;
      s.clients = Math.max(s.clients, r.clients);
      s.activeHours += r.activeHours;
      s.spanHours += r.spanHours;
      s.breakHours += r.breakHours;
      s.sessionCount += r.sessionCount;
      s.burstApplies += r.burstApplies;
      s.loneApplies += r.loneApplies;
    }
  }
  return [...byKey.values()]
    .map((s) => ({
      ...s,
      activeHours: round(s.activeHours, 2),
      spanHours: round(s.spanHours, 2),
      breakHours: round(s.breakHours, 2),
      avgApplicationsPerDay: round(s.applications / s.daysWorked, 1),
      avgActiveHoursPerDay: round(s.activeHours / s.daysWorked, 2),
      avgSpanHoursPerDay: round(s.spanHours / s.daysWorked, 2),
      appsPerActiveHour: round(s.activeHours > 0 ? s.applications / s.activeHours : null, 1),
      minutesPerApp: round(s.applications > 0 ? (s.activeHours * 60) / s.applications : null, 1),
    }))
    .sort((a, b) => b.applications - a.applications || a.name.localeCompare(b.name));
}

// --------------------------------------------------------------- query -----

/**
 * Validate ?from=&to= (work days, YYYY-MM-DD) and ?start=&end= (the day
 * window, HH:MM IST, default 08:00 to 03:00). Defaults to the current work
 * day, which at 2 am is still yesterday. The range is capped so a request can
 * never pull a quarter of applies into memory.
 */
export function parseWorkTimeQuery(query = {}, now = new Date()) {
  const dayWindow = parseDayWindow(query.start || DEFAULT_DAY_WINDOW.start, query.end || DEFAULT_DAY_WINDOW.end);
  if (!dayWindow) return { error: 'start and end must be times in HH:MM form, for example 08:00 and 03:00' };
  const opts = { ...WORK_TIME_DEFAULTS, ...dayWindow };
  const today = workDayOf(now.getTime(), opts);
  const from = query.from ? String(query.from) : today;
  const to = query.to ? String(query.to) : from;
  if (istDayStartMs(from) == null) return { error: 'from must be a real date in YYYY-MM-DD form' };
  if (istDayStartMs(to) == null) return { error: 'to must be a real date in YYYY-MM-DD form' };
  if (to < from) return { error: 'to must be on or after from' };
  if (to > today) return { error: 'to cannot be in the future' };
  const span = daysBetween(from, to).length;
  if (span > MAX_RANGE_DAYS) return { error: `Pick at most ${MAX_RANGE_DAYS} days` };
  return { from, to, opts };
}

/**
 * Read the applies for the range (plus a day either side) and build the report.
 *
 * The match is a set of anchored regexes on appliedDate, which the
 * { appliedDate: 1 } index in ensureDbIndexes.js serves as bounded index range
 * scans. Only small fields come back: the four the work hours need, plus the
 * company, title, job id and the four opsTiming stamps for application
 * timing. Never the description or the rest of the job.
 *
 * @param {import('mongodb').Db} db
 */
export async function loadWorkTime(db, { from, to }, opts = WORK_TIME_DEFAULTS) {
  const fetchDays = daysBetween(addDays(from, -1), addDays(to, 1));
  const [docs, operations] = await Promise.all([
    db.collection('jobdbs')
      .aggregate([
        { $match: { appliedDate: { $in: appliedDayPatterns(fetchDays) } } },
        // Ship only the first "applied by" entry, not the whole timeline.
        {
          $project: {
            _id: 0,
            appliedDate: 1,
            userID: 1,
            currentStatus: 1,
            companyName: 1,
            jobTitle: 1,
            jobID: 1,
            'opsTiming.firstOpenedAt': 1,
            'opsTiming.openedBy': 1,
            'opsTiming.downloadedAt': 1,
            'opsTiming.downloadedBy': 1,
            timeline: {
              $slice: [
                {
                  $filter: {
                    input: { $cond: [{ $isArray: '$timeline' }, '$timeline', []] },
                    as: 't',
                    cond: { $regexMatch: { input: { $toString: '$$t' }, regex: /^\s*applied\b/i } },
                  },
                },
                1,
              ],
            },
          },
        },
      ])
      .toArray(),
    db.collection('operations').find({}, { projection: { _id: 0, name: 1, email: 1 } }).toArray(),
  ]);
  const resolve = makeOperatorResolver(operations);
  const actions = [];
  let unparsed = 0;
  for (const d of docs) {
    const at = parseAppliedDateMs(d.appliedDate);
    if (at == null) {
      unparsed += 1;
      continue;
    }
    actions.push({
      person: resolve(applierFromTimeline(d.timeline)),
      at,
      client: String(d.userID || '').toLowerCase(),
      counted: isCountedStatus(d.currentStatus),
      openedAt: toMs(d.opsTiming?.firstOpenedAt),
      downloadedAt: toMs(d.opsTiming?.downloadedAt),
      company: String(d.companyName || ''),
      title: String(d.jobTitle || ''),
      jobId: String(d.jobID || ''),
    });
  }
  const report = computeWorkTime(actions, { from, to }, opts);
  return { success: true, ...report, skipped: { unparsedDates: unparsed } };
}

/** Express handler. Admin-only gating is done by the route's middleware. */
export function createWorkTimeHandler(getDb) {
  return async (req, res) => {
    const parsed = parseWorkTimeQuery(req.query);
    if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
    try {
      return res.json(await loadWorkTime(getDb(), { from: parsed.from, to: parsed.to }, parsed.opts));
    } catch (error) {
      console.error('Error in operator work time:', error);
      return res.status(500).json({ success: false, error: 'Could not load operator work time' });
    }
  };
}
