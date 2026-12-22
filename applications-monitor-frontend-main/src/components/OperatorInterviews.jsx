// Operators Performance > Interviews (admin only).
//
// Interviews clients got in a date range, from the hourly inbox scan (one per
// client and employer, the Client Mails rules), and the operator who applied
// to that job. One request per range:
// GET /api/operations/interview-performance?from=&to=. Matching an interview
// to a job (company, then title) happens server side, in
// applications_monitor_backend/utils/interviewPerformance.js.
//
// Every operator is listed, zero interviews included, with their complete
// applications in the same range and interviews per application. "Mark as
// left" moves someone into the collapsed "Left operators" list
// (PUT /api/operations/interview-performance/left). The interview list renders
// in pages as you scroll, so a long range stays quick.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch, isAbortError } from '../utils/apiClient';

const TZ = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60 * 1000;
const UNMATCHED = '__unmatched__';
const PAGE = 25;

const istToday = () => new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);

function shiftDay(day, delta) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

const PRESETS = [
  { key: 'month', label: 'This month' },
  { key: 'last-month', label: 'Last month' },
  { key: '30', label: 'Last 30 days' },
];

function rangeFor(preset) {
  const today = istToday();
  if (preset === '30') return { from: shiftDay(today, -29), to: today };
  if (preset === 'last-month') {
    const firstThisMonth = `${today.slice(0, 8)}01`;
    const lastDay = shiftDay(firstThisMonth, -1);
    return { from: `${lastDay.slice(0, 8)}01`, to: lastDay };
  }
  return { from: `${today.slice(0, 8)}01`, to: today };
}

/** "5 Dec" in IST from an ISO stamp. */
const fmtDay = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: TZ });

/** appliedDate is day-first en-IN ("1/12/2026, 9:00:00 am"): show "1 Dec". */
function fmtApplied(value) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(String(value || ''));
  if (!m) return '-';
  const d = new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])));
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** "0.48%" and "1 in 208" for interviews per complete application. */
function rateParts(op) {
  if (op.rate == null) return { pct: '-', oneIn: '' };
  return {
    pct: `${(op.rate * 100).toFixed(2)}%`,
    oneIn: op.interviews ? `1 in ${Math.round(op.applied / op.interviews).toLocaleString()}` : '',
  };
}

const smallButton =
  'whitespace-nowrap rounded-md border border-slate-200 px-2.5 py-1 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed';

function OperatorRow({ op, rank, totalInterviews, filter, setFilter, onLeft, busy }) {
  const { pct, oneIn } = rateParts(op);
  return (
    <tr className={filter === op.key ? 'bg-indigo-50' : 'hover:bg-slate-50'}>
      <td className="px-4 py-3 text-sm font-semibold text-slate-900">{rank}</td>
      <td className="px-4 py-3 text-sm font-medium text-slate-900">
        {op.name}
        {op.email && <div className="text-xs text-slate-500">{op.email}</div>}
        {op.left && op.leftAt && <div className="text-xs text-slate-400">Left on {fmtDay(op.leftAt)}</div>}
      </td>
      <td className="px-4 py-3 text-sm text-slate-700 text-right tabular-nums">{op.applied == null ? '-' : op.applied.toLocaleString()}</td>
      <td className={`px-4 py-3 text-sm font-bold text-right tabular-nums ${op.interviews ? 'text-slate-900' : 'text-slate-400'}`}>{op.interviews}</td>
      <td className="px-4 py-3 text-sm text-right tabular-nums">
        <div className={op.interviews ? 'text-slate-900 font-semibold' : 'text-slate-400'}>{pct}</div>
        {oneIn && <div className="text-xs text-slate-500">{oneIn}</div>}
      </td>
      <td className="px-4 py-3 text-sm text-slate-600 text-right tabular-nums">
        {totalInterviews ? `${((op.interviews / totalInterviews) * 100).toFixed(1)}%` : '-'}
      </td>
      <td className="px-4 py-3">
        <div className="flex justify-end gap-2">
          {op.interviews > 0 && (
            <button
              type="button"
              aria-pressed={filter === op.key}
              onClick={() => setFilter(filter === op.key ? '' : op.key)}
              className={`${smallButton} text-indigo-700 hover:bg-indigo-50`}
            >
              {filter === op.key ? 'Show all' : 'Show interviews'}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => onLeft(op, !op.left)}
            aria-label={op.left ? `Mark ${op.name} as active` : `Mark ${op.name} as left`}
            className={`${smallButton} ${op.left ? 'text-emerald-700 hover:bg-emerald-50' : 'text-slate-500 hover:bg-slate-100'}`}
          >
            {busy ? 'Saving...' : op.left ? 'Mark active' : 'Mark as left'}
          </button>
        </div>
      </td>
    </tr>
  );
}

// Shared by the active and the left table, so their columns line up.
function OperatorTableHead() {
  return (
    <>
      <colgroup>
        <col className="w-20" />
        <col />
        <col className="w-28" />
        <col className="w-28" />
        <col className="w-36" />
        <col className="w-24" />
        <col className="w-72" />
      </colgroup>
      <thead className="bg-slate-50">
      <tr>
        <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-700 uppercase">Rank</th>
        <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-700 uppercase">Operator</th>
        <th scope="col" className="px-4 py-3 text-right text-xs font-semibold text-slate-700 uppercase" title="Complete applications in this range, the Applications tab's number">Applied</th>
        <th scope="col" className="px-4 py-3 text-right text-xs font-semibold text-slate-700 uppercase">Interviews</th>
        <th scope="col" className="px-4 py-3 text-right text-xs font-semibold text-slate-700 uppercase" title="Interviews per complete application in this range">Interview rate</th>
        <th scope="col" className="px-4 py-3 text-right text-xs font-semibold text-slate-700 uppercase">Share</th>
        <th scope="col" className="px-4 py-3"><span className="sr-only">Actions</span></th>
      </tr>
      </thead>
    </>
  );
}

function StatCard({ label, value, sub, tone }) {
  return (
    <div className={`rounded-xl border p-5 ${tone}`}>
      <div className="text-sm font-semibold mb-1">{label}</div>
      <div className="text-3xl font-bold">{value.toLocaleString()}</div>
      {sub && <div className="text-xs mt-1 opacity-80">{sub}</div>}
    </div>
  );
}

function MatchBadge({ row }) {
  if (!row.match) {
    return (
      <span title="No applied job at this company on the client's board. Usually something the client applied to themselves." className="inline-flex whitespace-nowrap rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-semibold text-slate-500">
        No matching job
      </span>
    );
  }
  if (row.match === 'partial') {
    return (
      <span title="The company names only partly match (for example Amazon and Amazon Web Services). Worth a glance." className="inline-flex whitespace-nowrap rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700">
        Partial match
      </span>
    );
  }
  return null;
}

export default function OperatorInterviews() {
  const [preset, setPreset] = useState('month');
  const [range, setRange] = useState(() => rangeFor('month'));
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [actionError, setActionError] = useState('');
  const [shown, setShown] = useState(PAGE);
  const sentinel = useRef(null);

  useEffect(() => {
    const ctrl = new AbortController();
    const params = new URLSearchParams(range);
    setLoading(true);
    setError('');
    apiFetch(`/api/operations/interview-performance?${params}`, { signal: ctrl.signal })
      .then((res) => setData(res))
      .catch((err) => {
        if (isAbortError(err)) return;
        setData(null);
        setError(err.message || 'Could not load the interview report');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [range]);

  const pickPreset = (key) => {
    setPreset(key);
    setRange(rangeFor(key));
    setFilter('');
  };
  const setDay = (field) => (e) => {
    const value = e.target.value;
    if (!value) return;
    setPreset('custom');
    setRange((r) => ({ ...r, [field]: value }));
  };

  // Keyed on the rows array itself, so marking someone left does not reset the scroll.
  const allRows = data?.rows;
  const rows = useMemo(() => {
    const all = allRows || [];
    if (!filter) return all;
    if (filter === UNMATCHED) return all.filter((r) => !r.appliedBy);
    return all.filter((r) => r.appliedBy?.key === filter);
  }, [allRows, filter]);

  const totals = data?.totals || { interviews: 0, clients: 0, attributed: 0, unattributed: 0, applied: 0 };
  const operators = useMemo(() => data?.operators || [], [data]);
  const active = useMemo(() => operators.filter((o) => !o.left), [operators]);
  const leftOps = useMemo(() => operators.filter((o) => o.left), [operators]);
  const filterLabel = filter === UNMATCHED ? 'No matching job' : operators.find((o) => o.key === filter)?.name;

  // A new range or filter starts the list from the top again.
  useEffect(() => setShown(PAGE), [rows]);

  // Infinite scroll: render the next page when the end of the list comes near.
  const hasMore = shown < rows.length;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore) return undefined;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setShown((n) => n + PAGE);
      },
      { rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, shown]);

  const markLeft = useCallback(async (op, left) => {
    setBusyKey(op.key);
    setActionError('');
    try {
      const res = await apiFetch('/api/operations/interview-performance/left', { method: 'PUT', body: { key: op.key, name: op.name, left } });
      setData((d) => d && { ...d, operators: d.operators.map((o) => (o.key === op.key ? { ...o, left: res.left, leftAt: res.leftAt } : o)) });
    } catch (err) {
      setActionError(`Could not update ${op.name}: ${err.message || 'request failed'}`);
    } finally {
      setBusyKey('');
    }
  }, []);

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6">
        <div className="flex flex-wrap items-end gap-4">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-1" role="group" aria-label="Date range">
            {PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                aria-pressed={preset === p.key}
                onClick={() => pickPreset(p.key)}
                className={`px-3 py-1.5 rounded-md text-sm font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
                  preset === p.key ? 'bg-white text-indigo-700 shadow-sm border border-slate-200' : 'text-slate-600 hover:text-slate-900 border border-transparent'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <label className="text-sm font-semibold text-slate-700">
            From
            <input type="date" value={range.from} max={range.to} onChange={setDay('from')} className="mt-1 block rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </label>
          <label className="text-sm font-semibold text-slate-700">
            To
            <input type="date" value={range.to} min={range.from} max={istToday()} onChange={setDay('to')} className="mt-1 block rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </label>
        </div>
        <p className="mt-3 text-xs text-slate-500">
          From the clients' inbox scan: one interview per client and company, dated by its first mail. Matched to the client's applied job at that company to find who applied.
        </p>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error}
        </div>
      )}

      {loading && !data && (
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-10 flex items-center justify-center">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-indigo-600" />
          <span className="ml-4 text-slate-600">Loading interviews...</span>
        </div>
      )}

      {data && (
        <div className={loading ? 'opacity-60 transition-opacity' : ''}>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
            <StatCard label="Interviews" value={totals.interviews} sub="One per client and company" tone="bg-indigo-50 border-indigo-200 text-indigo-900" />
            <StatCard label="Clients" value={totals.clients} sub="Got at least one interview" tone="bg-emerald-50 border-emerald-200 text-emerald-900" />
            <StatCard
              label="Applied by an operator"
              value={totals.attributed}
              sub={totals.applied && totals.attributed ? `1 per ${Math.round(totals.applied / totals.attributed).toLocaleString()} complete applications` : 'Matched to a Flashfire application'}
              tone="bg-sky-50 border-sky-200 text-sky-900"
            />
            <StatCard label="No matching job" value={totals.unattributed} sub="No applied job at that company" tone="bg-slate-50 border-slate-200 text-slate-800" />
          </div>

          {totals.interviews === 0 ? (
            <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-12 text-center">
              <p className="text-slate-600 font-medium">No interviews in this range</p>
              <p className="text-slate-400 text-sm mt-2">Pick a wider range, or check the Client Mails tab for inbox connections.</p>
            </div>
          ) : (
            <>
              <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6 mb-6">
                <h3 className="text-lg font-semibold text-slate-900 mb-1">Interviews by operator</h3>
                <p className="text-xs text-slate-500 mb-4">Applied is complete applications in this range. Interview rate is interviews per complete application.</p>
                {actionError && (
                  <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                    {actionError}
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[56rem] table-fixed">
                    <OperatorTableHead />
                    <tbody className="divide-y divide-slate-200">
                      {active.map((op, i) => (
                        <OperatorRow
                          key={op.key}
                          op={op}
                          rank={`#${i + 1}`}
                          totalInterviews={totals.interviews}
                          filter={filter}
                          setFilter={setFilter}
                          onLeft={markLeft}
                          busy={busyKey === op.key}
                        />
                      ))}
                      {totals.unattributed > 0 && (
                        <tr className={filter === UNMATCHED ? 'bg-indigo-50' : 'hover:bg-slate-50'}>
                          <td className="px-4 py-3 text-sm text-slate-400">-</td>
                          <td className="px-4 py-3 text-sm font-medium text-slate-500">No matching job</td>
                          <td className="px-4 py-3 text-sm text-slate-400 text-right">-</td>
                          <td className="px-4 py-3 text-sm font-bold text-slate-500 text-right tabular-nums">{totals.unattributed}</td>
                          <td className="px-4 py-3 text-sm text-slate-400 text-right">-</td>
                          <td className="px-4 py-3 text-sm text-slate-400 text-right tabular-nums">{((totals.unattributed / totals.interviews) * 100).toFixed(1)}%</td>
                          <td className="px-4 py-3">
                            <div className="flex justify-end">
                              <button
                                type="button"
                                aria-pressed={filter === UNMATCHED}
                                onClick={() => setFilter(filter === UNMATCHED ? '' : UNMATCHED)}
                                className={`${smallButton} text-indigo-700 hover:bg-indigo-50`}
                              >
                                {filter === UNMATCHED ? 'Show all' : 'Show interviews'}
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {leftOps.length > 0 && (
                  <details className="group mt-4 rounded-lg border border-slate-200">
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-lg px-4 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">
                      <span>
                        Left operators <span className="font-normal text-slate-500">({leftOps.length})</span>
                      </span>
                      <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 text-slate-500 transition-transform group-open:rotate-180">
                        <path fill="currentColor" d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.4z" />
                      </svg>
                    </summary>
                    <div className="overflow-x-auto border-t border-slate-200">
                      <table className="w-full min-w-[56rem] table-fixed">
                        <OperatorTableHead />
                        <tbody className="divide-y divide-slate-200">
                          {leftOps.map((op) => (
                            <OperatorRow
                              key={op.key}
                              op={op}
                              rank="-"
                              totalInterviews={totals.interviews}
                              filter={filter}
                              setFilter={setFilter}
                              onLeft={markLeft}
                              busy={busyKey === op.key}
                            />
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                )}
              </div>

              <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                  <h3 className="text-lg font-semibold text-slate-900">
                    Interviews{filterLabel ? `: ${filterLabel}` : ''}{' '}
                    <span className="text-sm font-normal text-slate-500">({rows.length})</span>
                  </h3>
                  {filter && (
                    <button type="button" onClick={() => setFilter('')} className="text-sm font-semibold text-indigo-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded">
                      Clear filter
                    </button>
                  )}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead className="bg-slate-50">
                      <tr>
                        <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-700 uppercase">Interview</th>
                        <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-700 uppercase">Client</th>
                        <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-700 uppercase">Company and role</th>
                        <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-700 uppercase">Applied by</th>
                        <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-700 uppercase">Applied on</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {rows.slice(0, shown).map((r) => (
                        <tr key={`${r.clientEmail}|${r.company}|${r.firstAt}`} className="hover:bg-slate-50 align-top">
                          <td className="px-4 py-3 text-sm text-slate-900 whitespace-nowrap">
                            {fmtDay(r.firstAt)}
                            {r.mails > 1 && <div className="text-xs text-slate-500">{r.mails} mails</div>}
                          </td>
                          <td className="px-4 py-3 text-sm">
                            <div className="font-medium text-slate-900">{r.clientName}</div>
                            <div className="text-xs text-slate-500">{r.clientEmail}</div>
                          </td>
                          <td className="px-4 py-3 text-sm">
                            <div className="font-medium text-slate-900">{r.company}</div>
                            <div className="text-xs text-slate-600">{r.jobTitle || r.interviewTitle || '-'}</div>
                            {r.otherJobsAtCompany > 0 && (
                              <div className="text-[11px] text-slate-400">+{r.otherJobsAtCompany} other application{r.otherJobsAtCompany === 1 ? '' : 's'} here</div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-sm">
                            {r.appliedBy ? (
                              <div className="font-semibold text-slate-900">{r.appliedBy.name}</div>
                            ) : null}
                            <MatchBadge row={r} />
                          </td>
                          <td className="px-4 py-3 text-sm text-slate-700 whitespace-nowrap">{r.appliedBy ? fmtApplied(r.appliedDate) : '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {rows.length > PAGE && (
                  <div ref={sentinel} className="mt-4 flex items-center justify-center gap-3 text-sm text-slate-500">
                    <span>
                      Showing {Math.min(shown, rows.length)} of {rows.length}
                    </span>
                    {hasMore && (
                      <button type="button" onClick={() => setShown((n) => n + PAGE)} className={`${smallButton} text-indigo-700 hover:bg-indigo-50`}>
                        Show more
                      </button>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
