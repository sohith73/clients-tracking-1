// Operators Performance > Work time (admin only).
//
// How long each operator actually worked, from the time they marked each
// card Applied: work hours leave out breaks (any gap over 15 min), and a shift
// that runs past midnight stays on the day it started. One request per view:
// GET /api/operations/work-time?from=&to=&start=&end=. A work day is the
// chosen IST window (default 08:00 to 03:00 next morning); applies outside it
// are not counted. The maths is server side, in
// applications_monitor_backend/utils/operatorWorkTime.js.

import React, { useEffect, useMemo, useState } from 'react';
import { apiFetch, getCached, isAbortError } from '../utils/apiClient';

const TZ = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60 * 1000;
const MIN_MS = 60 * 1000;
const DEFAULT_START = '08:00';
const DEFAULT_END = '03:00';
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** Window from start/end "HH:MM": end <= start runs into the next morning. */
function makeWindow(start, end) {
  const startMin = toMinutes(start);
  const endMin = toMinutes(end);
  const lengthMin = endMin > startMin ? endMin - startMin : endMin - startMin + 24 * 60;
  return { start, end, startMin, lengthMin, overnight: endMin <= startMin };
}

/** The work day "now" is in: the IST date of (now - start time). */
function currentWorkDay(startMin, now = Date.now()) {
  return new Date(now + IST_OFFSET_MS - startMin * MIN_MS).toISOString().slice(0, 10);
}

function shiftDay(day, delta) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function prettyDay(day) {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** "1 Dec 9:57 am" in IST. */
function fmtStamp(iso) {
  const d = new Date(iso);
  const day = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: TZ });
  const time = d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ }).toLowerCase();
  return `${day} ${time}`;
}

function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ }).toLowerCase();
}

function fmtHourLabel(h) {
  const hh = ((h % 24) + 24) % 24;
  const suffix = hh < 12 ? 'am' : 'pm';
  return `${hh % 12 === 0 ? 12 : hh % 12} ${suffix}`;
}

/** Minutes after midnight as "8 am" or "8:30 am". */
function fmtClock(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  const label = fmtHourLabel(h);
  return mm ? label.replace(' ', `:${String(mm).padStart(2, '0')} `) : label;
}

/** "8 am to 3 am next day" */
function describeWindow(w) {
  const endText = fmtClock(w.startMin + w.lengthMin);
  return `${fmtClock(w.startMin)} to ${endText}${w.overnight ? ' next day' : ''}`;
}

const fmtHours = (h) => (h == null ? '-' : `${h.toFixed(1)} h`);
const fmtNum = (n, dp = 1) => (n == null ? '-' : Number(n).toFixed(dp));

const PRESETS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'week', label: 'Last 7 days' },
];

function rangeFor(preset, pickedDay, startMin) {
  const today = currentWorkDay(startMin);
  if (preset === 'yesterday') return { from: shiftDay(today, -1), to: shiftDay(today, -1) };
  if (preset === 'week') return { from: shiftDay(today, -6), to: today };
  if (preset === 'day' && pickedDay) return { from: pickedDay, to: pickedDay };
  return { from: today, to: today };
}

// ---------------------------------------------------------------- columns ----

const DAY_COLUMNS = [
  { key: 'name', label: 'Intern', align: 'left', sort: (r) => r.name.toLowerCase() },
  { key: 'applications', label: 'Applications', align: 'right', sort: (r) => r.applications },
  { key: 'clients', label: 'Clients', align: 'right', sort: (r) => r.clients },
  { key: 'firstAt', label: 'First', align: 'left', sort: (r) => r.firstAt },
  { key: 'lastAt', label: 'Last', align: 'left', sort: (r) => r.lastAt },
  { key: 'activeHours', label: 'Work hours', align: 'right', sort: (r) => r.activeHours, hint: 'Time spent applying. Any gap over 15 min counts as a break.' },
  { key: 'minutesPerApp', label: 'Min per app', align: 'right', sort: (r) => r.minutesPerApp ?? Infinity, hint: 'Work hours divided by applications.' },
  { key: 'appsPerActiveHour', label: 'Apps per hour', align: 'right', sort: (r) => r.appsPerActiveHour ?? -1 },
  { key: 'spanHours', label: 'First to last', align: 'right', sort: (r) => r.spanHours, hint: 'First to last apply of each shift, breaks included.' },
  { key: 'breakHours', label: 'Breaks', align: 'right', sort: (r) => r.breakHours },
  { key: 'sessionCount', label: 'Sessions', align: 'right', sort: (r) => r.sessionCount },
];

const AVG_COLUMNS = [
  { key: 'name', label: 'Intern', align: 'left', sort: (r) => r.name.toLowerCase() },
  { key: 'daysWorked', label: 'Days worked', align: 'right', sort: (r) => r.daysWorked },
  { key: 'applications', label: 'Applications', align: 'right', sort: (r) => r.applications },
  { key: 'avgApplicationsPerDay', label: 'Apps per day', align: 'right', sort: (r) => r.avgApplicationsPerDay },
  { key: 'avgActiveHoursPerDay', label: 'Work hours per day', align: 'right', sort: (r) => r.avgActiveHoursPerDay },
  { key: 'avgSpanHoursPerDay', label: 'First to last per day', align: 'right', sort: (r) => r.avgSpanHoursPerDay },
  { key: 'minutesPerApp', label: 'Min per app', align: 'right', sort: (r) => r.minutesPerApp ?? Infinity },
  { key: 'appsPerActiveHour', label: 'Apps per hour', align: 'right', sort: (r) => r.appsPerActiveHour ?? -1 },
  { key: 'deletedAfterApply', label: 'Deleted after apply', align: 'right', sort: (r) => r.deletedAfterApply },
];

function useSorted(rows, columns, initial = { key: 'applications', dir: 'desc' }) {
  const [sort, setSort] = useState(initial);
  const sorted = useMemo(() => {
    const col = columns.find((c) => c.key === sort.key) || columns[0];
    const out = [...rows].sort((a, b) => {
      const x = col.sort(a);
      const y = col.sort(b);
      if (x < y) return sort.dir === 'asc' ? -1 : 1;
      if (x > y) return sort.dir === 'asc' ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    return out;
  }, [rows, columns, sort]);
  const toggle = (key) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' ? 'asc' : 'desc' }));
  return { sorted, sort, toggle };
}

function SortHeader({ col, sort, onSort }) {
  const active = sort.key === col.key;
  const ariaSort = active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
  return (
    <th scope="col" aria-sort={ariaSort} className={`px-3 py-3 text-xs font-semibold text-slate-700 uppercase whitespace-nowrap ${col.align === 'right' ? 'text-right' : 'text-left'}`}>
      <button
        type="button"
        onClick={() => onSort(col.key)}
        title={col.hint || undefined}
        className={`inline-flex items-center gap-1 uppercase rounded hover:text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${col.align === 'right' ? 'flex-row-reverse' : ''}`}
      >
        <span>{col.label}</span>
        <span aria-hidden="true" className={`text-[10px] ${active ? 'text-indigo-600' : 'text-slate-300'}`}>
          {active && sort.dir === 'asc' ? '▲' : '▼'}
        </span>
      </button>
    </th>
  );
}

// ------------------------------------------------------------------ flags ----

const FLAG_STYLE = {
  bursts: 'bg-amber-50 text-amber-700 border-amber-200',
  lone: 'bg-slate-50 text-slate-600 border-slate-200',
  shifts: 'bg-slate-50 text-slate-600 border-slate-200',
  'past-midnight': 'bg-indigo-50 text-indigo-700 border-indigo-200',
  'not-in-list': 'bg-rose-50 text-rose-700 border-rose-200',
};

function flagText(f) {
  switch (f.kind) {
    case 'bursts':
      return { label: `${f.count} in bursts`, title: `${f.count} applications were marked in runs of 5 or more, under 10 seconds apart. Usually applied earlier and ticked off together, so the time they took is not in the timestamps.` };
    case 'lone':
      return { label: `${f.count} lone`, title: `${f.count} application${f.count === 1 ? '' : 's'} with nothing else within an hour either side. Often a quick fix, not a work session.` };
    case 'shifts':
      return { label: `${f.count} shifts`, title: 'Worked in separate blocks at least 4 hours apart. Each block is counted on its own.' };
    case 'past-midnight':
      return { label: 'Past midnight', title: 'This shift ran past midnight. It stays on the day it started.' };
    case 'not-in-list':
      return { label: 'Not in list', title: 'This name has no operator account in the portal. Their applications still count.' };
    default:
      return { label: f.kind, title: '' };
  }
}

function Flags({ flags }) {
  if (!flags?.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {flags.map((f) => {
        const t = flagText(f);
        return (
          <span key={f.kind} title={t.title} className={`inline-flex items-center whitespace-nowrap rounded-full border px-1.5 py-px text-[10px] font-semibold ${FLAG_STYLE[f.kind] || FLAG_STYLE.lone}`}>
            {t.label}
          </span>
        );
      })}
    </div>
  );
}

// --------------------------------------------------------------- timeline ----

/** Tick offsets in hours: every 3 h, plus the window end. */
function windowTicks(lengthH) {
  const ticks = [];
  for (let t = 0; t < lengthH - 1.5; t += 3) ticks.push(t);
  ticks.push(lengthH);
  return ticks;
}

/** Sessions on a bar covering the row's work day window. */
function SessionTimeline({ row, win }) {
  const dayStart = Date.parse(`${row.date}T00:00:00Z`) - IST_OFFSET_MS + win.startMin * MIN_MS;
  const lengthH = win.lengthMin / 60;
  const span = win.lengthMin * MIN_MS;
  const pct = (iso) => Math.min(100, Math.max(0, ((Date.parse(iso) - dayStart) / span) * 100));
  const ticks = windowTicks(lengthH);
  return (
    <div>
      <div className="relative h-7 rounded-md bg-slate-100 border border-slate-200" role="img" aria-label={`${row.sessionCount} work sessions between ${fmtTime(row.firstAt)} and ${fmtTime(row.lastAt)}`}>
        {ticks.slice(1, -1).map((t) => (
          <span key={t} aria-hidden="true" className="absolute top-0 bottom-0 w-px bg-slate-200" style={{ left: `${(t / lengthH) * 100}%` }} />
        ))}
        {row.sessions.map((s) => {
          const left = pct(s.startAt);
          const width = Math.max(0.35, pct(s.endAt) - left);
          return (
            <span
              key={s.startAt}
              title={`${fmtTime(s.startAt)} to ${fmtTime(s.endAt)}, ${s.applies} marked applied`}
              className="absolute top-1 bottom-1 rounded bg-indigo-500"
              style={{ left: `${left}%`, width: `${width}%` }}
            />
          );
        })}
      </div>
      <div className="relative mt-1 h-4 text-[10px] text-slate-400" aria-hidden="true">
        {ticks.map((t) => (
          <span
            key={t}
            className={`absolute whitespace-nowrap ${t === 0 ? '' : t === lengthH ? '-translate-x-full' : '-translate-x-1/2'}`}
            style={{ left: `${(t / lengthH) * 100}%` }}
          >
            {fmtClock(win.startMin + t * 60)}
          </span>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------- apply timing ----

const TIMING_VISIBLE_ROWS = 15;

/** Minutes as "4.2 min" or, past an hour, "1 h 12 min". */
function fmtTook(min) {
  if (min == null) return '-';
  if (min < 60) return `${fmtNum(min)} min`;
  const h = Math.floor(min / 60);
  const m = Math.round(min - h * 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

const fmtTimeOrDash = (iso) => (iso ? fmtTime(iso) : '-');

function timingSummary(t) {
  const parts = [];
  if (t.medianMin != null) parts.push(`Median ${fmtNum(t.medianMin)} min from resume download to applied`);
  parts.push(`${t.measured} measured`);
  if (t.long) parts.push(`${t.long} over 1 h`);
  if (t.noStart) parts.push(`${t.noStart} with no start recorded`);
  return parts.join(' · ');
}

const TIMING_ROW_STYLE = {
  measured: 'text-slate-700',
  long: 'bg-amber-50 text-amber-800',
  'no-start': 'text-slate-400',
};

/**
 * How long each apply took from resume download (or first card open). Shown
 * apart from work hours and never changes them.
 */
function ApplyTiming({ row, timingLive }) {
  const [showAll, setShowAll] = useState(false);
  const t = row.timing;
  const heading = <h4 className="text-sm font-semibold text-slate-800">Application timing</h4>;

  if (!timingLive || !t) {
    return (
      <section aria-label="Application timing" className="space-y-1">
        {heading}
        <p className="text-xs text-slate-500">Timing starts once the dashboard update is live; older applications have no open or download time.</p>
      </section>
    );
  }

  const list = row.applyTimes;
  const visible = list && !showAll ? list.slice(0, TIMING_VISIBLE_ROWS) : list;
  const th = 'px-3 py-2 text-left text-[11px] font-semibold uppercase text-slate-500 whitespace-nowrap';
  const td = 'px-3 py-1.5 text-xs tabular-nums whitespace-nowrap';

  return (
    <section aria-label="Application timing" className="space-y-2">
      {heading}
      <p className="text-xs text-slate-600 tabular-nums">{timingSummary(t)}</p>
      {list ? (
        list.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full">
              <thead className="bg-slate-50">
                <tr>
                  <th scope="col" className={th}>Applied</th>
                  <th scope="col" className={th}>Opened</th>
                  <th scope="col" className={th}>Resume downloaded</th>
                  <th scope="col" className={`${th} text-right`}>Took</th>
                  <th scope="col" className={th}>Job</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visible.map((a, i) => (
                  <tr key={`${a.appliedAt}-${a.jobId || i}`} className={TIMING_ROW_STYLE[a.status] || TIMING_ROW_STYLE.measured}>
                    <td className={td}>{fmtTime(a.appliedAt)}</td>
                    <td className={td}>{fmtTimeOrDash(a.openedAt)}</td>
                    <td className={td}>{fmtTimeOrDash(a.downloadedAt)}</td>
                    <td className={`${td} text-right font-medium`} title={a.status === 'long' ? 'Over 1 h, so it is left out of the median' : undefined}>
                      {a.status === 'no-start' ? 'not recorded' : fmtTook(a.tookMin)}
                    </td>
                    <td className="px-3 py-1.5 text-xs max-w-xs truncate" title={[a.company, a.title].filter(Boolean).join(', ')}>
                      {a.company || a.title ? (
                        <>
                          <span className="font-medium">{a.company || '-'}</span>
                          {a.title ? <span className={a.status === 'no-start' ? '' : 'text-slate-500'}>, {a.title}</span> : null}
                        </>
                      ) : (
                        '-'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {list.length > TIMING_VISIBLE_ROWS && (
              <div className="border-t border-slate-100 px-3 py-2">
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  aria-expanded={showAll}
                  className="text-xs font-medium text-indigo-700 rounded hover:text-indigo-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                >
                  {showAll ? `Show first ${TIMING_VISIBLE_ROWS}` : `Show all ${list.length}`}
                </button>
              </div>
            )}
          </div>
        )
      ) : (
        <p className="text-xs text-slate-400">Pick a single day to see each application.</p>
      )}
    </section>
  );
}

function RowDetails({ row, win, timingLive }) {
  const facts = [
    ['Longest session', `${row.longestSessionMin} min`],
    ['Median gap between applies', row.medianGapMin == null ? '-' : `${fmtNum(row.medianGapMin)} min`],
    ['Busiest hour', `${fmtHourLabel(row.peakHour)} (${row.peakHourApps})`],
    ['Idle share of first to last', `${row.idlePct}%`],
    ['Apply clicks', `${row.applyClicks}${row.deletedAfterApply ? ` (${row.deletedAfterApply} deleted after)` : ''}`],
  ];
  return (
    <div className="px-4 py-4 space-y-4">
      <SessionTimeline row={row} win={win} />
      <ApplyTiming row={row} timingLive={timingLive} />
      <dl className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {facts.map(([k, v]) => (
          <div key={k} className="rounded-lg border border-slate-200 bg-white px-3 py-2">
            <dt className="text-[11px] text-slate-500">{k}</dt>
            <dd className="text-sm font-semibold text-slate-900 tabular-nums">{v}</dd>
          </div>
        ))}
      </dl>
      <ol className="flex flex-wrap gap-1.5" aria-label="Sessions">
        {row.sessions.map((s) => (
          <li key={s.startAt} className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-600 tabular-nums">
            {fmtTime(s.startAt)} to {fmtTime(s.endAt)} <span className="text-slate-400">· {s.applies} marked</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

// ------------------------------------------------------------------ tables ----

function DayTable({ day, win, timingLive }) {
  const { sorted, sort, toggle } = useSorted(day.rows, DAY_COLUMNS);
  const [open, setOpen] = useState(() => new Set());
  const flip = (key) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  const t = day.totals;
  const cell = 'px-3 py-3 text-sm tabular-nums whitespace-nowrap';

  if (day.rows.length === 0 && day.others.applications === 0) {
    return <p className="px-4 py-8 text-center text-sm text-slate-500">No applications on this day.</p>;
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead className="bg-slate-50">
          <tr>
            {DAY_COLUMNS.map((c) => (
              <SortHeader key={c.key} col={c} sort={sort} onSort={toggle} />
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {sorted.map((r) => {
            const isOpen = open.has(r.key);
            const detailId = `wt-${day.date}-${r.key}`.replace(/[^a-zA-Z0-9-]/g, '-');
            return (
              <React.Fragment key={r.key}>
                <tr className={isOpen ? 'bg-indigo-50/40' : 'hover:bg-slate-50'}>
                  <td className="px-3 py-3 text-sm align-top">
                    <button
                      type="button"
                      onClick={() => flip(r.key)}
                      aria-expanded={isOpen}
                      aria-controls={detailId}
                      className="inline-flex items-center gap-1.5 font-medium text-slate-900 rounded hover:text-indigo-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                    >
                      <svg aria-hidden="true" className={`w-3.5 h-3.5 text-slate-400 transition-transform ${isOpen ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M9 5l7 7-7 7" />
                      </svg>
                      {r.name}
                    </button>
                    <Flags flags={r.flags} />
                  </td>
                  <td className={`${cell} text-right font-bold text-slate-900 align-top`}>{r.applications}</td>
                  <td className={`${cell} text-right text-slate-700 align-top`}>{r.clients}</td>
                  <td className={`${cell} text-slate-700 align-top`}>{fmtStamp(r.firstAt)}</td>
                  <td className={`${cell} text-slate-700 align-top`}>{fmtStamp(r.lastAt)}</td>
                  <td className={`${cell} text-right font-semibold text-slate-900 align-top`}>{fmtHours(r.activeHours)}</td>
                  <td className={`${cell} text-right text-slate-700 align-top`}>{fmtNum(r.minutesPerApp)}</td>
                  <td className={`${cell} text-right text-slate-700 align-top`}>{fmtNum(r.appsPerActiveHour)}</td>
                  <td className={`${cell} text-right text-slate-500 align-top`}>{fmtHours(r.spanHours)}</td>
                  <td className={`${cell} text-right text-slate-500 align-top`}>{fmtHours(r.breakHours)}</td>
                  <td className={`${cell} text-right text-slate-500 align-top`}>{r.sessionCount}</td>
                </tr>
                {isOpen && (
                  <tr id={detailId} className="bg-slate-50/70">
                    <td colSpan={DAY_COLUMNS.length} className="p-0">
                      <RowDetails row={r} win={win} timingLive={timingLive} />
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
          {day.others.applications > 0 && (
            <tr>
              <td className="px-3 py-3 text-sm text-slate-600" title="Cards the client moved to Applied themselves. Counted, not timed.">
                <span className="pl-5">Others</span>
                <span className="block pl-5 text-[11px] text-slate-400 whitespace-nowrap">By the client</span>
              </td>
              <td className={`${cell} text-right font-bold text-slate-700`}>{day.others.applications}</td>
              <td className={`${cell} text-right text-slate-600`}>{day.others.clients}</td>
              <td colSpan={DAY_COLUMNS.length - 3} className="px-3 py-3 text-xs text-slate-400">Not timed</td>
            </tr>
          )}
        </tbody>
        <tfoot className="bg-slate-50 border-t-2 border-slate-200">
          <tr>
            <th scope="row" className="px-3 py-3 text-left text-sm font-semibold text-slate-900">
              <span className="pl-5">Total</span>
              <span className="block pl-5 text-[11px] font-normal text-slate-500">{t.operators} working</span>
            </th>
            <td className={`${cell} text-right font-bold text-slate-900`}>{t.applicationsWithOthers}</td>
            <td className={`${cell} text-right font-semibold text-slate-900`}>{t.clients}</td>
            <td className={cell} />
            <td className={cell} />
            <td className={`${cell} text-right font-bold text-slate-900`}>{fmtHours(t.activeHours)}</td>
            <td className={`${cell} text-right font-semibold text-slate-900`}>{fmtNum(t.minutesPerApp)}</td>
            <td className={`${cell} text-right font-semibold text-slate-900`}>{fmtNum(t.appsPerActiveHour)}</td>
            <td className={`${cell} text-right text-slate-600`}>{fmtHours(t.spanHours)}</td>
            <td className={`${cell} text-right text-slate-600`}>{fmtHours(t.breakHours)}</td>
            <td className={cell} />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function AveragesTable({ summary }) {
  const { sorted, sort, toggle } = useSorted(summary, AVG_COLUMNS);
  const cell = 'px-3 py-3 text-sm tabular-nums whitespace-nowrap text-right';
  if (summary.length === 0) return <p className="px-4 py-8 text-center text-sm text-slate-500">No applications in these days.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead className="bg-slate-50">
          <tr>
            {AVG_COLUMNS.map((c) => (
              <SortHeader key={c.key} col={c} sort={sort} onSort={toggle} />
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {sorted.map((r) => (
            <tr key={r.key} className="hover:bg-slate-50">
              <td className="px-3 py-3 text-sm font-medium text-slate-900">{r.name}</td>
              <td className={`${cell} text-slate-700`}>{r.daysWorked}</td>
              <td className={`${cell} font-bold text-slate-900`}>{r.applications}</td>
              <td className={`${cell} text-slate-700`}>{fmtNum(r.avgApplicationsPerDay)}</td>
              <td className={`${cell} font-semibold text-slate-900`}>{fmtHours(r.avgActiveHoursPerDay)}</td>
              <td className={`${cell} text-slate-500`}>{fmtHours(r.avgSpanHoursPerDay)}</td>
              <td className={`${cell} text-slate-700`}>{fmtNum(r.minutesPerApp)}</td>
              <td className={`${cell} text-slate-700`}>{fmtNum(r.appsPerActiveHour)}</td>
              <td className={`${cell} text-slate-500`}>{r.deletedAfterApply}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StatCard({ label, value, hint, tone }) {
  const tones = {
    blue: 'from-blue-50 to-blue-100 border-blue-200 text-blue-700 text-blue-900 text-blue-600',
    green: 'from-green-50 to-green-100 border-green-200 text-green-700 text-green-900 text-green-600',
    indigo: 'from-indigo-50 to-indigo-100 border-indigo-200 text-indigo-700 text-indigo-900 text-indigo-600',
    slate: 'from-slate-50 to-slate-100 border-slate-200 text-slate-700 text-slate-900 text-slate-600',
  };
  const [from, to, border, labelC, valueC, hintC] = tones[tone].split(' ');
  return (
    <div className={`bg-gradient-to-br ${from} ${to} rounded-xl p-5 border ${border}`}>
      <div className={`text-sm font-semibold ${labelC} mb-1`}>{label}</div>
      <div className={`text-3xl font-bold ${valueC} tabular-nums`}>{value}</div>
      {hint ? <div className={`text-xs ${hintC} mt-1`}>{hint}</div> : null}
    </div>
  );
}

// -------------------------------------------------------------------- page ----

export default function OperatorWorkTime() {
  const [preset, setPreset] = useState('today');
  const [pickedDay, setPickedDay] = useState('');
  const [weekView, setWeekView] = useState('days');
  const [state, setState] = useState({ status: 'loading', data: null, key: '', error: '' });
  // Raw input text, and the last complete HH:MM used for fetching.
  const [startRaw, setStartRaw] = useState(DEFAULT_START);
  const [endRaw, setEndRaw] = useState(DEFAULT_END);
  const [winInput, setWinInput] = useState({ start: DEFAULT_START, end: DEFAULT_END });
  const [win, setWin] = useState(() => makeWindow(DEFAULT_START, DEFAULT_END));

  // Short debounce so stepping through hours does not fire a request each time.
  useEffect(() => {
    if (winInput.start === win.start && winInput.end === win.end) return undefined;
    const id = setTimeout(() => setWin(makeWindow(winInput.start, winInput.end)), 400);
    return () => clearTimeout(id);
  }, [winInput, win.start, win.end]);

  const onTimeChange = (which, value) => {
    (which === 'start' ? setStartRaw : setEndRaw)(value);
    if (HHMM.test(value)) setWinInput((w) => ({ ...w, [which]: value }));
  };
  const isDefaultWindow = startRaw === DEFAULT_START && endRaw === DEFAULT_END && win.start === DEFAULT_START && win.end === DEFAULT_END;
  const resetWindow = () => {
    setStartRaw(DEFAULT_START);
    setEndRaw(DEFAULT_END);
    setWinInput({ start: DEFAULT_START, end: DEFAULT_END });
    setWin(makeWindow(DEFAULT_START, DEFAULT_END));
  };

  const { from, to } = rangeFor(preset, pickedDay, win.startMin);
  const isRange = from !== to;
  const path = `/api/operations/work-time?from=${from}&to=${to}&start=${win.start}&end=${win.end}`;

  useEffect(() => {
    const ctrl = new AbortController();
    setState((s) => ({ ...s, status: 'loading', error: '' }));
    // Past days do not change; today does, so it is cached only briefly. The
    // request itself is not aborted: getCached shares one in-flight promise per
    // key, and aborting it would hand the next caller (StrictMode's second
    // effect, or a quick click back) an already-cancelled request. A stale
    // answer is dropped below instead.
    const ttl = to < currentWorkDay(win.startMin) ? 10 * 60_000 : 30_000;
    getCached(path, () => apiFetch(path), { ttl })
      .then((data) => {
        if (!ctrl.signal.aborted) setState({ status: 'ready', data, key: path, error: '' });
      })
      .catch((err) => {
        if (isAbortError(err) || ctrl.signal.aborted) return;
        const msg = err.status === 403 ? 'Only admins can see work time.' : err.message || 'Could not load work time.';
        setState({ status: 'error', data: null, key: '', error: msg });
      });
    return () => ctrl.abort();
  }, [path, to, win.startMin]);

  const data = state.data && state.key === path ? state.data : null;
  const daysDesc = data ? [...data.days].reverse() : [];
  // Until the dashboard stamps card opens and downloads, no apply has a start,
  // so every timing section says so once instead of a row of zeros.
  const timingLive = Boolean(data?.days.some((d) => d.rows.some((r) => r.timing && r.timing.measured + r.timing.long > 0)));

  // The server's window wins when it reports one.
  const serverWin = data?.method?.dayWindow;
  const shownWin = serverWin && HHMM.test(serverWin.start) && HHMM.test(serverWin.end) ? makeWindow(serverWin.start, serverWin.end) : win;
  const windowText = describeWindow(shownWin);

  const headline = useMemo(() => {
    if (!data) return null;
    const apps = data.days.reduce((s, d) => s + d.totals.applicationsWithOthers, 0);
    const hours = data.days.reduce((s, d) => s + d.totals.activeHours, 0);
    const opApps = data.days.reduce((s, d) => s + d.totals.applications, 0);
    return {
      apps,
      hours,
      perHour: hours > 0 ? opApps / hours : null,
      minPerApp: opApps > 0 ? (hours * 60) / opApps : null,
      operators: data.summary.length,
    };
  }, [data]);

  const btn = (active) =>
    `px-4 py-2 rounded-lg text-sm font-medium border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
      active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
    }`;

  return (
    <>
      <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6 mb-6">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-wrap gap-2" role="group" aria-label="Date range">
            {PRESETS.map((p) => (
              <button key={p.key} type="button" aria-pressed={preset === p.key} onClick={() => setPreset(p.key)} className={btn(preset === p.key)}>
                {p.label}
              </button>
            ))}
          </div>
          <label className="flex flex-col text-xs font-semibold text-slate-600">
            <span className="mb-1">Pick a day</span>
            <input
              type="date"
              value={preset === 'day' ? pickedDay : ''}
              max={currentWorkDay(win.startMin)}
              onChange={(e) => {
                setPickedDay(e.target.value);
                setPreset(e.target.value ? 'day' : 'today');
              }}
              className="px-3 py-2 border border-slate-300 rounded-lg text-sm font-normal text-slate-800 bg-white shadow-sm focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
            />
          </label>
          <div className="flex flex-wrap items-end gap-3" role="group" aria-label="Work day window, IST">
            {[
              ['start', 'Day starts', startRaw],
              ['end', 'Day ends', endRaw],
            ].map(([which, label, value]) => (
              <label key={which} className="flex flex-col text-xs font-semibold text-slate-600">
                <span className="mb-1">{label}</span>
                <input
                  type="time"
                  step={60}
                  required
                  value={value}
                  aria-invalid={!HHMM.test(value)}
                  onChange={(e) => onTimeChange(which, e.target.value)}
                  className="px-3 py-2 border border-slate-300 rounded-lg text-sm font-normal text-slate-800 bg-white shadow-sm focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </label>
            ))}
            {!isDefaultWindow && (
              <button
                type="button"
                onClick={resetWindow}
                className="px-3 py-2 rounded-lg text-sm font-medium text-slate-600 border border-transparent hover:bg-slate-100 hover:text-slate-900 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
              >
                Reset
              </button>
            )}
          </div>
          {isRange && (
            <div className="ml-auto flex gap-2" role="group" aria-label="Week view">
              <button type="button" aria-pressed={weekView === 'days'} onClick={() => setWeekView('days')} className={btn(weekView === 'days')}>
                Per day
              </button>
              <button type="button" aria-pressed={weekView === 'avg'} onClick={() => setWeekView('avg')} className={btn(weekView === 'avg')}>
                Averages
              </button>
            </div>
          )}
        </div>
        <p className="mt-4 text-sm text-slate-600">
          {isRange ? `${prettyDay(from)} to ${prettyDay(to)}` : prettyDay(from)}
          <span className="text-slate-400"> · work day runs {windowText}, IST</span>
        </p>
      </div>

      {state.status === 'error' && (
        <div role="alert" className="bg-red-50 border border-red-200 rounded-lg p-4 mb-6 text-sm text-red-700">
          {state.error}
        </div>
      )}

      {state.status === 'loading' && !data && (
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6 mb-6">
          <div className="flex items-center justify-center" role="status">
            <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-indigo-600" />
            <span className="ml-4 text-slate-600">Loading work time...</span>
          </div>
        </div>
      )}

      {data && headline && (
        <div className={state.status === 'loading' ? 'opacity-60 transition-opacity' : 'transition-opacity'} aria-busy={state.status === 'loading'}>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            <StatCard tone="blue" label="Applications" value={headline.apps.toLocaleString()} hint={isRange ? 'In these days' : 'On this day'} />
            <StatCard tone="green" label="Work hours" value={`${headline.hours.toFixed(1)} h`} hint={`${headline.operators} ${headline.operators === 1 ? 'person' : 'people'} working`} />
            <StatCard tone="indigo" label="Apps per hour" value={fmtNum(headline.perHour)} hint="Team, per work hour" />
            <StatCard tone="slate" label="Min per app" value={fmtNum(headline.minPerApp)} hint="Team average" />
          </div>

          {isRange && weekView === 'avg' ? (
            <div className="bg-white rounded-lg shadow-sm border border-slate-200 mb-6">
              <h3 className="px-6 pt-5 pb-3 text-lg font-semibold text-slate-900">Averages per day worked</h3>
              <AveragesTable summary={data.summary} />
            </div>
          ) : (
            daysDesc.map((d) => (
              <div key={d.date} className="bg-white rounded-lg shadow-sm border border-slate-200 mb-6">
                <div className="px-6 pt-5 pb-3 flex items-baseline justify-between gap-4">
                  <h3 className="text-lg font-semibold text-slate-900">{prettyDay(d.date)}</h3>
                  {d.rows.length > 0 && <p className="text-xs text-slate-500">Click a name to see their sessions</p>}
                </div>
                <DayTable day={d} win={shownWin} timingLive={timingLive} />
              </div>
            ))
          )}

          <details className="bg-white rounded-lg shadow-sm border border-slate-200 mb-6 group">
            <summary className="cursor-pointer select-none px-6 py-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">
              How work hours are worked out
            </summary>
            <div className="px-6 pb-5 text-sm text-slate-600 space-y-2">
              <p>Each application is timed by when the card was moved to Applied, and credited to the person named on that move.</p>
              <p>
                A gap of more than {data.method.idleGapMin} min between applications is a break. Each run of work gets {data.method.handlingMin} min added for the first application, so one application on its own still counts as some work.
              </p>
              <p>
                Each work day runs {windowText}, IST. Applications marked outside that window are not counted at all, in hours or in totals.
              </p>
              <p>
                A gap of {data.method.shiftGapHours} hours or more starts a new shift. A shift counts on the work day it starts in, so a shift that runs past midnight inside the window stays on that day.
              </p>
              <p>Applications only count cards still in Applied, Interviewing, Rejected or Offer, the same as the Applications view. Cards deleted right after applying still count toward time.</p>
              <p>
                Application timing, under each person&apos;s sessions, is how long each application took: from the resume download to Applied, or from the first time the card was opened when there was no download. Anything over 1 hour is shown but left out of the median, since the card most likely sat open through a break. Timing is separate and does not change work hours.
              </p>
              <p className="text-slate-500">
                What this cannot see: time spent before marking (an intern who applies to ten jobs and then marks them all at once shows up as a burst), and work that never ends in an apply.
              </p>
            </div>
          </details>
        </div>
      )}
    </>
  );
}
