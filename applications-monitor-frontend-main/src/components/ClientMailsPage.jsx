// Client Mails (admin only): per client, how many inbox mails the hourly scan
// read, how many were useful (interview, assessment, offer) or rejections,
// how many Jev read and what it cost, plus the switch that lets a rejection
// mail move the matching job card to Rejected.
//
// Useful and Rejected count outcomes, not mails: one interview that sent ten
// mails is one interview, and rejections never exceed the jobs applied to.
// The mail count behind each number is the grey "from N mails" line.
//
// One call loads the whole view: GET /api/client-mails/overview (server side:
// applications_monitor_backend/utils/clientMails.js). The switch is
// POST /api/client-mails/:email/auto-reject, which goes through the dashboard
// backend so its catch-up on older rejections runs. Filters live in the URL so
// a view can be shared or reloaded. Dates are IST days; the default is the
// last 7 days.

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import toast from 'react-hot-toast';
import { apiFetch, isAbortError } from '../utils/apiClient';

const PAGE_SIZE = 25;
const SEARCH_DEBOUNCE_MS = 300;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BAR_COLOR = '#0d9488'; // teal-600, validated for contrast on white
const FIELD = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800';

const PLAN_OPTIONS = [
  { value: 'ignite', label: 'Ignite' },
  { value: 'professional', label: 'Professional' },
  { value: 'executive', label: 'Executive' },
  { value: 'prime', label: 'Prime' },
];
const PLAN_LABEL = Object.fromEntries(PLAN_OPTIONS.map((o) => [o.value, o.label]));

const STATUS_OPTIONS = [
  { value: 'active', label: 'Active' },
  { value: 'paused', label: 'Paused' },
  { value: 'inactive', label: 'Inactive' },
  { value: 'all', label: 'All clients' },
];

const INBOX = {
  connected: { label: 'Connected', cls: 'bg-emerald-100 text-emerald-800' },
  broken: { label: 'Login failing', cls: 'bg-red-100 text-red-800' },
  none: { label: 'Not connected', cls: 'bg-slate-100 text-slate-600' },
};
const INBOX_KIND = { app_password: 'App password', oauth: 'Google sign-in' };

const COLUMNS = [
  { key: 'name', label: 'Client', sortable: true },
  { key: 'plan', label: 'Plan', sortable: true },
  { key: 'inbox', label: 'Inbox', sortable: true },
  { key: 'mails', label: 'All mails', sortable: true, num: true },
  { key: 'useful', label: 'Useful', sortable: true, num: true },
  { key: 'rejected', label: 'Rejected', sortable: true, num: true },
  { key: 'jev', label: 'Read by Jev', sortable: true, num: true },
  { key: 'cost', label: 'Jev cost', sortable: true, num: true },
  { key: 'lastMailAt', label: 'Last mail', sortable: true },
  { key: 'autoReject', label: 'Auto-reject', sortable: true },
];

/** "YYYY-MM-DD" of the IST day containing `d`. */
function istDay(d = new Date()) {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function shiftDay(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

function fmtDay(day, withYear = true) {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC',
  });
}

function fmtWhen(v) {
  if (!v) return { day: '', time: '' };
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return { day: '', time: '' };
  return {
    isToday: istDay(d) === istDay(),
    day: d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }),
    time: d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }),
  };
}

const fmtInt = (n) => (Number(n) || 0).toLocaleString('en-IN');

/** "from 1,301 mails" when the outcome count hides repeat mails, else null. */
function fromMails(raw, shown) {
  const r = Number(raw) || 0;
  return r > (Number(shown) || 0) ? `from ${fmtInt(r)} mail${r === 1 ? '' : 's'}` : null;
}

/** Small dollar amounts keep 4 decimals so a $0.0004 day does not read as $0.00. */
function usd(n) {
  const v = Number(n) || 0;
  if (v === 0) return '$0';
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

function tokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}k`;
  return String(v);
}

function Stat({ label, value, sub, tone = 'text-slate-900' }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
      <p className="text-xs text-slate-500">{label}</p>
      <p className={`text-xl font-bold tabular-nums ${tone}`}>{value}</p>
      {sub ? <p className="text-xs text-slate-500">{sub}</p> : null}
    </div>
  );
}

const ALERT_STYLE = {
  error: 'border-red-200 bg-red-50 text-red-800',
  warn: 'border-amber-200 bg-amber-50 text-amber-900',
  info: 'border-sky-200 bg-sky-50 text-sky-900',
};
const ALERT_ICON = { error: '!', warn: '!', info: 'i' };

function Alerts({ alerts }) {
  if (!alerts?.length) return null;
  return (
    <ul className="mt-3 space-y-2">
      {alerts.map((a) => (
        <li key={a.code} role={a.level === 'error' ? 'alert' : 'status'}
          className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${ALERT_STYLE[a.level] || ALERT_STYLE.info}`}>
          <span aria-hidden="true" className="mt-0.5 flex h-4 w-4 flex-none items-center justify-center rounded-full bg-current text-[10px] font-bold">
            <span className="text-white">{ALERT_ICON[a.level] || 'i'}</span>
          </span>
          <span><span className="font-semibold">{a.level === 'error' ? 'Action needed: ' : 'Heads up: '}</span>{a.message}</span>
        </li>
      ))}
    </ul>
  );
}

function CostTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const d = payload[0].payload;
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs shadow-md">
      <p className="text-sm font-bold tabular-nums text-slate-900">{usd(d.costUsd)}</p>
      <p className="text-slate-500">{fmtDay(d.day)}</p>
      <p className="mt-1 tabular-nums text-slate-600">{fmtInt(d.calls)} calls · {tokens(d.inputTokens)} tokens</p>
      {d.failed ? <p className="tabular-nums text-red-700">{fmtInt(d.failed)} failed</p> : null}
    </div>
  );
}

function trendText(last7, prev7) {
  if (!prev7?.costUsd) return last7?.costUsd ? 'No spend the week before' : 'No spend yet';
  const pct = Math.round(((last7.costUsd - prev7.costUsd) / prev7.costUsd) * 100);
  if (pct === 0) return 'Same as the week before';
  return `${pct > 0 ? 'Up' : 'Down'} ${Math.abs(pct)}% on the week before`;
}

function JevCard({ jev, rangeText, error }) {
  const tableId = useId();
  if (error) return null; // the page-level error already says what failed
  if (!jev) return <div className="h-64 animate-pulse rounded-xl bg-slate-100" aria-hidden="true" />;
  const monthPct = Math.min(100, Math.round((jev.budget.monthUsedRatio || 0) * 100));
  const barTone = monthPct >= 100 ? 'bg-red-500' : monthPct >= 80 ? 'bg-amber-500' : 'bg-teal-600';
  const weeks = [];
  for (let i = 0; i < jev.daily.length; i += 7) {
    const chunk = jev.daily.slice(i, i + 7);
    weeks.push({
      from: chunk[0].day,
      to: chunk[chunk.length - 1].day,
      calls: chunk.reduce((a, d) => a + d.calls, 0),
      costUsd: chunk.reduce((a, d) => a + d.costUsd, 0),
    });
  }
  const showDays = jev.daily.length <= 31;
  return (
    <section aria-labelledby="jev-title" className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
        <h2 id="jev-title" className="text-sm font-semibold text-slate-500">Jev spend, {rangeText}</h2>
        <p className="text-xs text-slate-500">
          ${jev.rate.inputUsdPerMillion} per 1M input tokens, output free · about {usd(jev.estUsdPerCall * 1000)} per 1,000 mails
        </p>
      </div>

      <Alerts alerts={jev.alerts} />

      <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-5">
        <Stat label="Spend in range" value={usd(jev.range.costUsd)} sub={`${fmtInt(jev.range.calls)} calls · ${tokens(jev.range.inputTokens)} tokens`} />
        <Stat label="Today" value={usd(jev.today.costUsd)} sub={`${fmtInt(jev.today.calls)} calls`} />
        <Stat label="Last 7 days" value={usd(jev.last7.costUsd)} sub={trendText(jev.last7, jev.prev7)} />
        <Stat label="Failed calls in range" value={fmtInt(jev.range.failed)}
          tone={jev.range.failed ? 'text-red-700' : 'text-slate-900'}
          sub={jev.range.failed ? 'Held and retried each hour' : 'None'} />
        <div className="col-span-2 rounded-lg border border-slate-200 bg-white px-3 py-2 lg:col-span-1">
          <p className="text-xs text-slate-500">This month vs budget</p>
          <p className="text-xl font-bold tabular-nums text-slate-900">
            {usd(jev.month.costUsd)} <span className="text-sm font-semibold text-slate-500">of ${jev.budget.monthlyUsd}</span>
          </p>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-100" role="progressbar"
            aria-label="Share of the monthly Jev budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={monthPct}>
            <div className={`h-full rounded-full ${barTone}`} style={{ width: `${Math.max(monthPct, monthPct > 0 ? 2 : 0)}%` }} />
          </div>
        </div>
      </div>

      <div className="mt-4">
        <p className="mb-1 text-xs font-semibold text-slate-500">{showDays ? 'Spend per day' : 'Spend per week'}</p>
        <div className="h-40">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={showDays ? jev.daily : weeks.map((w) => ({ ...w, day: w.from }))} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} barCategoryGap={2}>
              <CartesianGrid vertical={false} stroke="#f1f5f9" />
              <XAxis dataKey="day" tickLine={false} axisLine={{ stroke: '#e2e8f0' }} tick={{ fontSize: 11, fill: '#64748b' }}
                tickFormatter={(d) => fmtDay(d, false)} minTickGap={16} />
              <YAxis tickLine={false} axisLine={false} width={52} tick={{ fontSize: 11, fill: '#64748b' }} tickFormatter={usd} allowDecimals />
              <Tooltip content={<CostTooltip />} cursor={{ fill: '#f1f5f9' }} />
              <Bar dataKey="costUsd" fill={BAR_COLOR} radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer text-xs font-semibold text-blue-700 hover:underline">Show the numbers</summary>
          <div className="mt-2 max-h-56 overflow-y-auto rounded-lg border border-slate-200">
            <table className="w-full text-left text-xs" aria-describedby={tableId}>
              <caption id={tableId} className="sr-only">Jev spend per {showDays ? 'day' : 'week'}</caption>
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th scope="col" className="px-3 py-1.5 font-semibold">{showDays ? 'Day' : 'Week from'}</th>
                  <th scope="col" className="px-3 py-1.5 text-right font-semibold">Calls</th>
                  <th scope="col" className="px-3 py-1.5 text-right font-semibold">Spend</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 tabular-nums text-slate-700">
                {(showDays ? jev.daily : weeks.map((w) => ({ ...w, day: w.from }))).map((d) => (
                  <tr key={d.day}>
                    <td className="px-3 py-1.5">{fmtDay(d.day)}</td>
                    <td className="px-3 py-1.5 text-right">{fmtInt(d.calls)}</td>
                    <td className="px-3 py-1.5 text-right">{usd(d.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </div>
      <p className="mt-3 text-xs text-slate-500">
        {jev.balance.note} Alerts fire when Jev calls fail, when this month passes 80% of the budget, or when a day passes {usd(jev.budget.dailyAlertUsd)}.
      </p>
    </section>
  );
}

function SortHeader({ col, sort, dir, onSort }) {
  const active = sort === col.key;
  const ariaSort = active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none';
  return (
    <th scope="col" aria-sort={col.sortable ? ariaSort : undefined}
      className={`whitespace-nowrap px-3 py-2.5 font-semibold ${col.num ? 'text-right' : ''}`}>
      {col.sortable ? (
        <button type="button" onClick={() => onSort(col.key)}
          className={`inline-flex items-center gap-1 uppercase tracking-wide hover:text-slate-800 ${active ? 'text-slate-900' : ''} ${col.num ? 'flex-row-reverse' : ''}`}>
          {col.label}
          <span aria-hidden="true" className={`text-[10px] ${active ? 'opacity-100' : 'opacity-30'}`}>
            {active && dir === 'asc' ? '▲' : '▼'}
          </span>
        </button>
      ) : col.label}
    </th>
  );
}

function SkeletonRows() {
  return Array.from({ length: 6 }).map((_, i) => (
    <tr key={i} aria-hidden="true">
      {COLUMNS.map((c) => (
        <td key={c.key} className="px-3 py-3"><div className="h-4 animate-pulse rounded bg-slate-100" /></td>
      ))}
    </tr>
  ));
}

function Switch({ on, busy, label, onChange }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={busy} onClick={onChange}
      className={`relative inline-flex h-6 w-11 flex-none items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-60 ${on ? 'bg-teal-600' : 'bg-slate-300'}`}>
      <span aria-hidden="true" className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${on ? 'translate-x-5' : 'translate-x-0.5'}`} />
    </button>
  );
}

function Row({ row, busy, onToggle }) {
  const last = fmtWhen(row.lastMailAt);
  const checked = fmtWhen(row.inbox.lastCheckedAt);
  const inbox = INBOX[row.inbox.state] || INBOX.none;
  const usefulParts = [
    row.interviews ? `${row.interviews} interview${row.interviews === 1 ? '' : 's'}` : '',
    row.assessments ? `${row.assessments} assessment${row.assessments === 1 ? '' : 's'}` : '',
    row.offers ? `${row.offers} offer${row.offers === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  const who = row.name || row.email;
  const usefulFrom = fromMails(row.rawUseful, row.useful);
  const rejectedFrom = fromMails(row.rawRejected, row.rejected);
  const capped = row.appliedJobs != null && row.rejectedUncapped > row.rejected;
  return (
    <tr className="hover:bg-slate-50">
      <td className="px-3 py-2.5 align-top">
        <p className="truncate text-sm font-medium text-slate-900" title={who}>{who}</p>
        {row.name ? <p className="truncate text-xs text-slate-500" title={row.email}>{row.email}</p> : null}
        {row.status !== 'active' ? (
          <span className="mt-0.5 inline-block rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
            {row.status === 'paused' ? 'Paused' : 'Inactive'}
          </span>
        ) : null}
      </td>
      <td className="px-3 py-2.5 align-top text-sm text-slate-700">{PLAN_LABEL[row.plan] || row.plan || '-'}</td>
      <td className="px-3 py-2.5 align-top">
        <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${inbox.cls}`}>{inbox.label}</span>
        {row.inbox.state !== 'none' ? (
          <>
            <p className="mt-0.5 truncate text-xs text-slate-500">{INBOX_KIND[row.inbox.kind] || ''}</p>
            {checked.day ? <p className="truncate text-xs text-slate-500">Checked {checked.isToday ? checked.time : checked.day}</p> : null}
          </>
        ) : null}
      </td>
      <td className="px-3 py-2.5 text-right align-top text-sm font-semibold tabular-nums text-slate-900">{fmtInt(row.mails)}</td>
      <td className="px-3 py-2.5 text-right align-top">
        <p className={`text-sm font-semibold tabular-nums ${row.useful ? 'text-emerald-700' : 'text-slate-400'}`}>{fmtInt(row.useful)}</p>
        {usefulParts.map((part) => <p key={part} className="text-xs text-slate-500">{part}</p>)}
        {usefulFrom ? <p className="text-xs tabular-nums text-slate-400">{usefulFrom}</p> : null}
      </td>
      <td className="px-3 py-2.5 text-right align-top">
        <p className={`text-sm font-semibold tabular-nums ${row.rejected ? 'text-rose-700' : 'text-slate-400'}`}>{fmtInt(row.rejected)}</p>
        {rejectedFrom ? <p className="text-xs tabular-nums text-slate-400">{rejectedFrom}</p> : null}
        {capped ? (
          <p className="text-xs tabular-nums text-amber-700" title={`${fmtInt(row.rejectedUncapped)} different rejections, but only ${fmtInt(row.appliedJobs)} jobs applied to by the end of this range`}>
            max {fmtInt(row.appliedJobs)} applied
          </p>
        ) : null}
        {row.autoRejected ? <p className="text-xs text-slate-500">{fmtInt(row.autoRejected)} card{row.autoRejected === 1 ? '' : 's'} moved</p> : null}
      </td>
      <td className="px-3 py-2.5 text-right align-top">
        <p className="text-sm tabular-nums text-slate-700">{fmtInt(row.jev)}</p>
        {row.unchecked ? <p className="text-xs font-semibold text-amber-700">{fmtInt(row.unchecked)} not checked</p> : null}
      </td>
      <td className="px-3 py-2.5 text-right align-top text-sm tabular-nums text-slate-700">
        {row.jev ? usd(row.estCostUsd) : <span className="text-slate-400">-</span>}
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 align-top">
        {last.day ? (
          <>
            <p className="text-sm text-slate-900">{last.day}</p>
            <p className="text-xs text-slate-500">{last.time}</p>
          </>
        ) : <span className="text-sm text-slate-400">None</span>}
      </td>
      <td className="px-3 py-2.5 align-top">
        <div className="flex items-center gap-2">
          <Switch on={row.autoReject} busy={busy} label={`Auto-reject from mail for ${who}`} onChange={() => onToggle(row)} />
          <span className={`text-xs font-semibold ${row.autoReject ? 'text-teal-700' : 'text-slate-500'}`}>
            {busy ? 'Saving' : row.autoReject ? 'On' : 'Off'}
          </span>
        </div>
      </td>
    </tr>
  );
}

function ConfirmOn({ row, onCancel, onConfirm }) {
  const ref = useRef(null);
  useEffect(() => {
    const d = ref.current;
    if (row && d && !d.open) d.showModal();
    if (!row && d?.open) d.close();
  }, [row]);
  return (
    <dialog ref={ref} onCancel={(e) => { e.preventDefault(); onCancel(); }} aria-labelledby="confirm-title"
      className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-xl border border-slate-200 p-0 shadow-xl backdrop:bg-slate-900/40">
      {row ? (
        <div className="p-5">
          <h2 id="confirm-title" className="text-base font-bold text-slate-900">Turn on auto-reject for {row.name || row.email}?</h2>
          <p className="mt-2 text-sm text-slate-600">
            When a rejection mail clearly names one of this client's applied jobs, that job card moves to Rejected.
            Rejections already in their inbox are checked too, right after you turn it on. Nobody gets an email.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={onCancel} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">
              Cancel
            </button>
            <button type="button" onClick={onConfirm} autoFocus className="rounded-lg bg-teal-600 px-3 py-2 text-sm font-semibold text-white hover:bg-teal-700">
              Turn on
            </button>
          </div>
        </div>
      ) : null}
    </dialog>
  );
}

function ClientMailsView() {
  const [params, setParams] = useSearchParams();
  const today = istDay();
  const defaultFrom = shiftDay(today, -6);
  const from = params.get('from') || defaultFrom;
  const to = params.get('to') || today;
  const q = params.get('q') || '';
  const plan = params.get('plan') || '';
  const status = params.get('status') || 'active';
  const inbox = params.get('inbox') || '';
  const autoReject = params.get('autoReject') || '';
  const hasUseful = params.get('hasUseful') === '1';
  const hasRejected = params.get('hasRejected') === '1';
  const sort = params.get('sort') || 'mails';
  const dir = params.get('dir') || (sort === 'name' || sort === 'plan' ? 'asc' : 'desc');
  const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);

  const [searchText, setSearchText] = useState(q);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(() => new Set());
  const [confirmRow, setConfirmRow] = useState(null);
  const abortRef = useRef(null);

  const setFilter = useCallback((patch) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined || v === false || v === '') next.delete(k);
        else next.set(k, v);
      }
      if (!('page' in patch)) next.delete('page');
      return next;
    }, { replace: true });
  }, [setParams]);

  useEffect(() => {
    if (searchText.trim() === q) return undefined;
    const t = setTimeout(() => setFilter({ q: searchText.trim() || null }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [searchText, q, setFilter]);
  useEffect(() => { setSearchText(q); }, [q]);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setLoading(true);
    const qs = new URLSearchParams({ from, to, status, sort, dir, page: String(page), pageSize: String(PAGE_SIZE) });
    if (q) qs.set('search', q);
    if (plan) qs.set('plan', plan);
    if (inbox) qs.set('inbox', inbox);
    if (autoReject) qs.set('autoReject', autoReject);
    if (hasUseful) qs.set('hasUseful', '1');
    if (hasRejected) qs.set('hasRejected', '1');
    try {
      setData(await apiFetch(`/api/client-mails/overview?${qs}`, { signal: ctl.signal }));
      setError('');
    } catch (e) {
      if (!isAbortError(e)) setError(e.message || 'Could not load client mails');
    } finally {
      if (!ctl.signal.aborted) setLoading(false);
    }
  }, [from, to, status, sort, dir, page, q, plan, inbox, autoReject, hasUseful, hasRejected]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const save = useCallback(async (row, enabled) => {
    setBusy((s) => new Set(s).add(row.email));
    try {
      const res = await apiFetch(`/api/client-mails/${encodeURIComponent(row.email)}/auto-reject`, { method: 'POST', body: { enabled } });
      setData((d) => (d ? {
        ...d,
        rows: d.rows.map((r) => (r.email === row.email ? { ...r, autoReject: res.autoReject } : r)),
        totals: { ...d.totals, autoRejectOn: d.totals.autoRejectOn + (res.autoReject === row.autoReject ? 0 : res.autoReject ? 1 : -1) },
      } : d));
      const who = row.name || row.email;
      toast.success(res.autoReject
        ? `Auto-reject is on for ${who}.${res.catchUp === 'started' ? ' Checking their earlier rejections now.' : ''}`
        : `Auto-reject is off for ${who}.`);
    } catch (e) {
      toast.error(e.message || 'Could not save. Try again.');
    } finally {
      setBusy((s) => {
        const n = new Set(s);
        n.delete(row.email);
        return n;
      });
    }
  }, []);

  const onToggle = (row) => {
    if (row.autoReject) save(row, false);
    else setConfirmRow(row);
  };

  const onSort = (key) => {
    if (key === sort) setFilter({ sort: key, dir: dir === 'asc' ? 'desc' : 'asc' });
    else setFilter({ sort: key, dir: null });
  };

  const rows = data?.rows || [];
  const total = data?.total || 0;
  const totalPages = data?.totalPages || 1;
  const shownPage = data?.page || page;
  const first = total === 0 ? 0 : (shownPage - 1) * PAGE_SIZE + 1;
  const last = Math.min(shownPage * PAGE_SIZE, total);
  const t = data?.totals;
  const isDefault = from === defaultFrom && to === today && !q && !plan && status === 'active' && !inbox && !autoReject && !hasUseful && !hasRejected;
  const rangeText = from === to
    ? (from === today ? 'today' : fmtDay(from))
    : `${fmtDay(from)} to ${to === today ? 'today' : fmtDay(to)}`;

  const clear = () => { setSearchText(''); setParams({}, { replace: true }); };
  const goPage = (p) => setFilter({ page: p > 1 ? String(p) : null });
  const setDates = (f, tt) => setFilter({ from: f || null, to: tt || null });

  const presets = [
    { label: 'Today', f: today, t: today },
    { label: 'Last 7 days', f: defaultFrom, t: today },
    { label: 'Last 30 days', f: shiftDay(today, -29), t: today },
    { label: 'This month', f: `${today.slice(0, 8)}01`, t: today },
  ];

  const toggles = [
    { key: 'hasUseful', label: 'Has useful mail', on: hasUseful },
    { key: 'hasRejected', label: 'Has rejections', on: hasRejected },
  ];

  return (
    <div className="mx-auto max-w-[1400px] px-4 py-6">
      <h1 className="text-xl font-bold text-slate-900">Client Mails</h1>
      <p className="mt-1 text-sm text-slate-500">
        What the hourly inbox check found for each client: useful mail (interview, assessment, offer), rejections, and what Jev read and cost.
        Useful and Rejected count each outcome once, however many mails it took. Times are IST.
      </p>

      <div className="mt-4"><JevCard jev={data?.jev} rangeText={rangeText} error={error && !data ? error : ''} /></div>

      <div className={`grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6 ${t || !error ? 'mt-4' : ''}`} aria-live="polite">
        {t ? (
          <>
            <Stat label="Clients" value={fmtInt(t.clients)} sub={`${fmtInt(t.autoRejectOn)} with auto-reject on`} />
            <Stat label="All mails" value={fmtInt(t.mails)} />
            <Stat label="Useful" value={fmtInt(t.useful)} tone="text-emerald-700" sub={fromMails(t.rawUseful, t.useful)} />
            <Stat label="Rejected" value={fmtInt(t.rejected)} tone="text-rose-700" sub={(
              <>
                {fromMails(t.rawRejected, t.rejected) ? <span className="block">{fromMails(t.rawRejected, t.rejected)}</span> : null}
                <span className="block">{fmtInt(t.autoRejected)} cards moved</span>
              </>
            )} />
            <Stat label="Read by Jev" value={fmtInt(t.jev)} />
            <Stat label="Not checked" value={fmtInt(t.unchecked)} tone={t.unchecked ? 'text-amber-700' : 'text-slate-900'}
              sub={t.unchecked ? 'Jev failed for 12 hours' : 'Every mail was read'} />
          </>
        ) : error ? null : Array.from({ length: 6 }).map((_, i) => <div key={i} className="h-[74px] animate-pulse rounded-lg bg-slate-100" aria-hidden="true" />)}
      </div>

      <div className="mt-5 flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <label htmlFor="cm-search" className="mb-1 block text-xs font-semibold text-slate-600">Client</label>
          <input id="cm-search" type="search" value={searchText} onChange={(e) => setSearchText(e.target.value)}
            placeholder="Search name or email" className={`${FIELD} w-full`} autoComplete="off" />
        </div>
        <div>
          <label htmlFor="cm-status" className="mb-1 block text-xs font-semibold text-slate-600">Status</label>
          <select id="cm-status" value={status} onChange={(e) => setFilter({ status: e.target.value === 'active' ? null : e.target.value })} className={FIELD}>
            {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="cm-plan" className="mb-1 block text-xs font-semibold text-slate-600">Plan</label>
          <select id="cm-plan" value={plan} onChange={(e) => setFilter({ plan: e.target.value || null })} className={FIELD}>
            <option value="">All plans</option>
            {PLAN_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="cm-inbox" className="mb-1 block text-xs font-semibold text-slate-600">Inbox</label>
          <select id="cm-inbox" value={inbox} onChange={(e) => setFilter({ inbox: e.target.value || null })} className={FIELD}>
            <option value="">Any</option>
            <option value="connected">Connected</option>
            <option value="broken">Login failing</option>
            <option value="none">Not connected</option>
          </select>
        </div>
        <div>
          <label htmlFor="cm-ar" className="mb-1 block text-xs font-semibold text-slate-600">Auto-reject</label>
          <select id="cm-ar" value={autoReject} onChange={(e) => setFilter({ autoReject: e.target.value || null })} className={FIELD}>
            <option value="">On or off</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </div>
        <div>
          <label htmlFor="cm-from" className="mb-1 block text-xs font-semibold text-slate-600">From</label>
          <input id="cm-from" type="date" value={from} max={to} onChange={(e) => setDates(e.target.value, to)} className={FIELD} />
        </div>
        <div>
          <label htmlFor="cm-to" className="mb-1 block text-xs font-semibold text-slate-600">To</label>
          <input id="cm-to" type="date" value={to} min={from} max={today} onChange={(e) => setDates(from, e.target.value)} className={FIELD} />
        </div>
        <button type="button" onClick={clear} disabled={isDefault && !searchText}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm hover:bg-slate-50 disabled:opacity-40">
          Reset
        </button>
      </div>

      <div className="mt-3 flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div role="group" aria-label="Only clients with" className="flex flex-wrap gap-1.5">
          {toggles.map((c) => (
            <button key={c.key} type="button" aria-pressed={c.on} onClick={() => setFilter({ [c.key]: c.on ? null : '1' })}
              className={`rounded-full px-3 py-1 text-xs font-semibold ${c.on ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {c.label}
            </button>
          ))}
        </div>
        <div role="group" aria-label="Date range" className="flex flex-wrap gap-1.5">
          {presets.map((p) => {
            const active = from === p.f && to === p.t;
            return (
              <button key={p.label} type="button" aria-pressed={active} onClick={() => setDates(p.f === defaultFrom && p.t === today ? null : p.f, p.t === today ? null : p.t)}
                className={`rounded-lg border px-2.5 py-1 text-xs font-semibold ${active ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'}`}>
                {p.label}
              </button>
            );
          })}
        </div>
      </div>

      {error ? (
        <div role="alert" className="mt-4 flex flex-wrap items-center gap-3 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">
          <span>{error}</span>
          <button type="button" onClick={load} className="rounded-md bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-700">Retry</button>
        </div>
      ) : null}

      <div className="mt-4 overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm" aria-busy={loading}>
        <table className="w-full min-w-[1212px] table-fixed border-collapse text-left">
          <caption className="sr-only">Client mails, {rangeText}</caption>
          <colgroup>
            <col />
            <col className="w-[7.5rem]" />
            <col className="w-[9.5rem]" />
            <col className="w-[6.5rem]" />
            <col className="w-[8.5rem]" />
            <col className="w-[9.5rem]" />
            <col className="w-[7.5rem]" />
            <col className="w-[6.5rem]" />
            <col className="w-[7rem]" />
            <col className="w-[9rem]" />
          </colgroup>
          <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>{COLUMNS.map((c) => <SortHeader key={c.key} col={c} sort={sort} dir={dir} onSort={onSort} />)}</tr>
          </thead>
          <tbody className={`divide-y divide-slate-100 ${loading && data ? 'opacity-60' : ''}`}>
            {loading && !data ? <SkeletonRows /> : rows.map((r) => <Row key={r.email} row={r} busy={busy.has(r.email)} onToggle={onToggle} />)}
          </tbody>
        </table>
        {!loading && !error && data && rows.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <p className="font-semibold text-slate-700">No clients match these filters for {rangeText}</p>
            {!isDefault ? (
              <button type="button" onClick={clear} className="mt-2 text-sm font-semibold text-blue-700 hover:underline">Reset filters</button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className={`mt-3 flex flex-col gap-2 text-sm text-slate-600 sm:flex-row sm:items-center sm:justify-between ${loading && data ? 'opacity-60' : ''}`}>
        <p aria-live="polite">{data ? (total === 0 ? 'Showing 0 of 0' : `Showing ${first}-${last} of ${total} clients`) : ''}</p>
        <div className="flex items-center gap-2">
          <button type="button" disabled={shownPage <= 1 || loading} onClick={() => goPage(shownPage - 1)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 hover:bg-slate-50 disabled:opacity-40">Previous</button>
          <span className="tabular-nums">Page {shownPage} of {totalPages}</span>
          <button type="button" disabled={shownPage >= totalPages || loading} onClick={() => goPage(shownPage + 1)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 hover:bg-slate-50 disabled:opacity-40">Next</button>
        </div>
      </div>

      <ConfirmOn row={confirmRow} onCancel={() => setConfirmRow(null)}
        onConfirm={() => { const r = confirmRow; setConfirmRow(null); save(r, true); }} />
    </div>
  );
}

export default function ClientMailsPage() {
  let role = '';
  try {
    role = JSON.parse(localStorage.getItem('user') || '{}').role;
  } catch (e) {
    console.warn('[Client Mails] could not read the saved user', e);
  }
  // The API enforces admin too; this keeps other roles off an empty page.
  if (role !== 'admin') return <Navigate to="/" replace />;
  return <ClientMailsView />;
}

