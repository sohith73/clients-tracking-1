// Client Mails tab (admin only): per client, how many inbox mails the hourly
// scan read, how many were useful (interview, assessment, offer) or
// rejections, how many Jev read, what Jev cost, and the mail auto-reject
// switch. Everything here is read from collections the dashboard backend
// writes; this service never writes them. The auto-reject switch is changed
// through the dashboard backend (POST /operations/reminders/auto-reject) so
// its catch-up on the off-to-on flip runs there.
//
// Where the numbers come from:
//   maildigests        one doc per mail the scan read (dashboard backend
//                      src/services/mailPollWorker.js). Grouped per client in
//                      Mongo, so no digest ever leaves the database.
//   aiusagedailies     per IST day, source and model: Jev calls, tokens, and
//                      failed calls (Utils/aiUsage.js there).
//   dashboardtrackings name, plan, status, paused.
//   clientreminderconfigs  mailAutoRejectEnabled.
//   mailapppasswords / gmailusers / gmailpollstates  inbox connection.
//
// The client list is small (hundreds), so the join, filters, sort and paging
// run here in JS over one row per client. The digests are the big side
// (~1.5k a day) and only their per-client group result is read.

import { escapeRegex, istDayStart, istDayString } from './notificationsLog.js';

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;
export const MAX_SEARCH_LENGTH = 100;
export const MAX_RANGE_DAYS = 366;
export const DEFAULT_RANGE_DAYS = 7;

export const PLANS = ['ignite', 'professional', 'executive', 'prime'];
export const STATUSES = ['active', 'paused', 'inactive', 'all'];
export const INBOX_STATES = ['connected', 'broken', 'none'];
export const SORT_FIELDS = ['name', 'plan', 'mails', 'useful', 'rejected', 'jev', 'unchecked', 'cost', 'lastMailAt', 'autoReject', 'inbox'];
export const USEFUL_CATEGORIES = ['interview', 'assessment', 'offer'];

// TypeSafe Jev price: "$42 / Btok, $0.042 / Mtok. You pay per input token.
// Output tokens are free." (docs.typesafe.ai/models, checked 2026-12-03). The
// dashboard backend's Utils/aiRateCard.js carries the same number; keep both
// in step if TypeSafe changes it.
export const JEV_INPUT_USD_PER_MILLION = 0.042;

// TypeSafe's API has no balance, credit or usage endpoint (its OpenAPI spec
// lists only GET /v1/models and POST /v1/systemone), so the tab compares spend
// with these budgets instead. Set in code on purpose: a budget is a decision
// the team reviews in a diff, not a per-server setting. Typical spend in
// Dec 2026 was about 1M input tokens a day, roughly $0.05 a day.
export const JEV_MONTHLY_BUDGET_USD = 5;
export const JEV_DAILY_ALERT_USD = 0.5;
export const JEV_BUDGET_WARN_RATIO = 0.8;

const DAY_MS = 24 * 60 * 60 * 1000;
const JEV_MODEL_RE = /^jev/i;
const TRIAGE_SOURCE = 'mail-triage';

export const BALANCE_NOTE =
  "TypeSafe does not offer a balance or usage API, so this shows spend against a budget set in code. Check the real balance at console.typesafe.ai.";

/** "YYYY-MM-DD" n days after `day` (n may be negative). */
export function shiftDay(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to`, both included. */
export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}

const oneOf = (value, allowed) => (allowed.includes(value) ? value : null);
const flag = (v) => v === '1' || v === 'true' || v === 'yes';

/**
 * Validate the query string. Returns { error } (answer 400) or the parsed
 * filters. Dates are IST calendar days; both default to the last 7 days.
 */
export function parseClientMailsQuery(q = {}, now = new Date()) {
  const today = istDayString(now);
  const to = String(q.to || '').trim() || today;
  const endDay = istDayStart(to);
  if (!endDay) return { error: 'to must be a date like 2026-12-01' };
  const from = String(q.from || '').trim() || shiftDay(to, -(DEFAULT_RANGE_DAYS - 1));
  const start = istDayStart(from);
  if (!start) return { error: 'from must be a date like 2026-12-01' };
  if (from > to) return { error: 'from must be on or before to' };
  if (daysBetween(from, to) > MAX_RANGE_DAYS) return { error: `Pick a range of ${MAX_RANGE_DAYS} days or fewer` };

  const search = String(q.search || '').trim();
  if (search.length > MAX_SEARCH_LENGTH) return { error: `search must be ${MAX_SEARCH_LENGTH} characters or fewer` };

  const plan = q.plan ? oneOf(String(q.plan), PLANS) : '';
  if (plan === null) return { error: `plan must be one of ${PLANS.join(', ')}` };
  const status = q.status ? oneOf(String(q.status), STATUSES) : 'active';
  if (status === null) return { error: `status must be one of ${STATUSES.join(', ')}` };
  const inbox = q.inbox ? oneOf(String(q.inbox), INBOX_STATES) : '';
  if (inbox === null) return { error: `inbox must be one of ${INBOX_STATES.join(', ')}` };
  const autoReject = q.autoReject ? oneOf(String(q.autoReject), ['on', 'off']) : '';
  if (autoReject === null) return { error: 'autoReject must be on or off' };
  const sort = q.sort ? oneOf(String(q.sort), SORT_FIELDS) : 'mails';
  if (sort === null) return { error: `sort must be one of ${SORT_FIELDS.join(', ')}` };
  const dir = q.dir ? oneOf(String(q.dir), ['asc', 'desc']) : (sort === 'name' || sort === 'plan' ? 'asc' : 'desc');
  if (dir === null) return { error: 'dir must be asc or desc' };

  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(q.pageSize, 10) || DEFAULT_PAGE_SIZE));

  return {
    from,
    to,
    today,
    start,
    end: new Date(endDay.getTime() + DAY_MS),
    search,
    plan,
    status,
    inbox,
    autoReject,
    hasUseful: flag(q.hasUseful),
    hasRejected: flag(q.hasRejected),
    sort,
    dir,
    page,
    pageSize,
  };
}

const isJevRead = {
  $and: [
    { $eq: ['$aiTriageRan', true] },
    {
      $or: [
        { $regexMatch: { input: { $ifNull: ['$aiTriageModel', ''] }, regex: '^jev', options: 'i' } },
        // Digests from before aiTriageModel existed: Jev's reason reads "jev: interview (0.97)".
        { $regexMatch: { input: { $ifNull: ['$aiTriageReason', ''] }, regex: '^jev:' } },
      ],
    },
  ],
};

const count = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });
const usefulAs = (category) => ({ $and: [{ $eq: ['$category', category] }, { $eq: ['$verifyGenuine', true] }] });

/**
 * One group per client over the date range. Served by maildigests' { date: 1 }
 * index (range scan); the fields read are all on the digest, so no lookups.
 *
 *   useful     interview / assessment / offer the verifier confirmed
 *   rejected   rejection mails, minus the ones the verifier threw out
 *   jev        mails Jev read (triage ran on Jev)
 *   unchecked  mails Jev could not read within the 12 h retry window
 */
export function digestStatsPipeline({ start, end }) {
  return [
    { $match: { date: { $gte: start, $lt: end } } },
    {
      $group: {
        _id: '$ownerEmail',
        mails: { $sum: 1 },
        interviews: count(usefulAs('interview')),
        assessments: count(usefulAs('assessment')),
        offers: count(usefulAs('offer')),
        rejected: count({
          $and: [
            { $eq: ['$category', 'rejection'] },
            { $not: [{ $and: [{ $eq: ['$verifyRan', true] }, { $eq: ['$verifyGenuine', false] }] }] },
          ],
        }),
        autoRejected: count({ $eq: ['$autoRejectStatus', 'applied'] }),
        jev: count(isJevRead),
        unchecked: count({
          $and: [
            { $ne: ['$aiTriageRan', true] },
            { $gt: [{ $ifNull: ['$aiTriageError', ''] }, ''] },
            { $eq: [{ $ifNull: ['$aiTriageSkipped', ''] }, ''] },
          ],
        }),
        lastMailAt: { $max: '$date' },
      },
    },
  ];
}

/**
 * Inbox connection for one client, the way the dashboard backend's scan sees
 * it (src/services/mailbox/mailboxRegistry.js): an app password wins over
 * OAuth. "broken" means connected once but the last login failed.
 */
export function inboxStateFor({ appPassword, oauth, pollState }) {
  if (appPassword) return { state: appPassword.authFailedAt ? 'broken' : 'connected', kind: 'app_password' };
  if (oauth) return { state: pollState?.authErrorAt ? 'broken' : 'connected', kind: 'oauth' };
  return { state: 'none', kind: '' };
}

const lc = (s) => String(s || '').toLowerCase().trim();

function clientStatus(c) {
  if (c.status !== 'active') return 'inactive';
  return c.isPaused === true ? 'paused' : 'active';
}

/** One row per tracked client, with zeros where no mail was read. */
export function buildRows({ clients = [], configs = [], appPasswords = [], oauth = [], pollStates = [], stats = [], jevUsdPerCall = 0 }) {
  const byEmail = (docs, field) => {
    const m = new Map();
    for (const d of docs) {
      const k = lc(d[field]);
      if (k && !m.has(k)) m.set(k, d);
    }
    return m;
  };
  const cfg = byEmail(configs, 'clientEmail');
  const app = byEmail(appPasswords, 'ownerEmail');
  const oa = byEmail(oauth, 'ownerEmail');
  const st = byEmail(stats.map((s) => ({ ...s, email: s._id })), 'email');
  // A client can have more than one poll state (one per mailbox); keep the newest success.
  const poll = new Map();
  for (const p of pollStates) {
    const k = lc(p.ownerEmail);
    const prev = poll.get(k);
    if (!prev || new Date(p.lastSuccessAt || 0) > new Date(prev.lastSuccessAt || 0)) poll.set(k, p);
  }

  return clients.map((c) => {
    const email = lc(c.email);
    const s = st.get(email) || {};
    const p = poll.get(email) || null;
    const inbox = inboxStateFor({ appPassword: app.get(email), oauth: oa.get(email), pollState: p });
    const jev = s.jev || 0;
    const interviews = s.interviews || 0;
    const assessments = s.assessments || 0;
    const offers = s.offers || 0;
    return {
      email,
      name: c.name || '',
      clientNumber: c.clientNumber ?? null,
      plan: lc(c.planType),
      status: clientStatus(c),
      inbox: { ...inbox, lastCheckedAt: p?.lastSuccessAt || null },
      autoReject: cfg.get(email)?.mailAutoRejectEnabled === true,
      mails: s.mails || 0,
      useful: interviews + assessments + offers,
      interviews,
      assessments,
      offers,
      rejected: s.rejected || 0,
      autoRejected: s.autoRejected || 0,
      jev,
      unchecked: s.unchecked || 0,
      estCostUsd: jev * jevUsdPerCall,
      lastMailAt: s.lastMailAt || null,
    };
  });
}

export function filterRows(rows, f) {
  const rx = f.search ? new RegExp(escapeRegex(f.search), 'i') : null;
  return rows.filter((r) => {
    if (f.status && f.status !== 'all' && r.status !== f.status) return false;
    if (f.plan && r.plan !== f.plan) return false;
    if (f.inbox && r.inbox.state !== f.inbox) return false;
    if (f.autoReject === 'on' && !r.autoReject) return false;
    if (f.autoReject === 'off' && r.autoReject) return false;
    if (f.hasUseful && r.useful === 0) return false;
    if (f.hasRejected && r.rejected === 0) return false;
    if (rx && !rx.test(r.name) && !rx.test(r.email)) return false;
    return true;
  });
}

const PLAN_ORDER = Object.fromEntries(PLANS.map((p, i) => [p, i]));
const INBOX_ORDER = { connected: 0, broken: 1, none: 2 };
const SORT_VALUE = {
  name: (r) => (r.name || r.email).toLowerCase(),
  plan: (r) => PLAN_ORDER[r.plan] ?? 99,
  cost: (r) => r.estCostUsd,
  lastMailAt: (r) => (r.lastMailAt ? new Date(r.lastMailAt).getTime() : 0),
  autoReject: (r) => (r.autoReject ? 1 : 0),
  inbox: (r) => INBOX_ORDER[r.inbox.state] ?? 9,
};

/** Stable sort; ties fall back to the client name so pages never shuffle. */
export function sortRows(rows, sort = 'mails', dir = 'desc') {
  const get = SORT_VALUE[sort] || ((r) => r[sort] ?? 0);
  const sign = dir === 'asc' ? 1 : -1;
  const name = SORT_VALUE.name;
  return [...rows].sort((a, b) => {
    const x = get(a);
    const y = get(b);
    if (x < y) return -sign;
    if (x > y) return sign;
    return name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0;
  });
}

export function totalsFor(rows) {
  const t = { clients: rows.length, mails: 0, useful: 0, rejected: 0, autoRejected: 0, jev: 0, unchecked: 0, autoRejectOn: 0 };
  for (const r of rows) {
    t.mails += r.mails;
    t.useful += r.useful;
    t.rejected += r.rejected;
    t.autoRejected += r.autoRejected;
    t.jev += r.jev;
    t.unchecked += r.unchecked;
    if (r.autoReject) t.autoRejectOn += 1;
  }
  return t;
}

const jevCost = (inputTokens) => (Math.max(0, Number(inputTokens) || 0) / 1_000_000) * JEV_INPUT_USD_PER_MILLION;

/** The aiusagedailies query for Jev triage rows between two IST days. */
export function jevUsageFilter(fromDay, toDay) {
  return { day: { $gte: fromDay, $lte: toDay }, source: TRIAGE_SOURCE, model: JEV_MODEL_RE };
}

/**
 * Jev spend for the range, today, this month and the last two weeks, plus the
 * alerts the tab shows. `docs` are aiusagedailies rows from jevUsageFilter
 * covering at least min(from, month start, today-13) .. max(to, today).
 */
export function summarizeJevUsage(docs = [], { from, to, today }) {
  const byDay = new Map();
  for (const d of docs) {
    const day = String(d.day);
    const cur = byDay.get(day) || { day, calls: 0, inputTokens: 0, outputTokens: 0, failed: 0, lastFailure: '', lastFailureAt: null };
    cur.calls += d.calls || 0;
    cur.inputTokens += d.inputTokens || 0;
    cur.outputTokens += d.outputTokens || 0;
    cur.failed += d.callsFailed || 0;
    if (d.lastFailureAt && (!cur.lastFailureAt || new Date(d.lastFailureAt) > new Date(cur.lastFailureAt))) {
      cur.lastFailureAt = d.lastFailureAt;
      cur.lastFailure = d.lastFailure || '';
    }
    byDay.set(day, cur);
  }
  const span = (a, b) => {
    const out = { calls: 0, inputTokens: 0, outputTokens: 0, failed: 0, costUsd: 0 };
    for (const v of byDay.values()) {
      if (v.day < a || v.day > b) continue;
      out.calls += v.calls;
      out.inputTokens += v.inputTokens;
      out.outputTokens += v.outputTokens;
      out.failed += v.failed;
    }
    out.costUsd = jevCost(out.inputTokens);
    return out;
  };

  const daily = [];
  for (let d = from; d <= to; d = shiftDay(d, 1)) {
    const v = byDay.get(d) || { calls: 0, inputTokens: 0, outputTokens: 0, failed: 0 };
    daily.push({ day: d, calls: v.calls, inputTokens: v.inputTokens, failed: v.failed, costUsd: jevCost(v.inputTokens) });
  }

  const range = span(from, to);
  const todayUsage = span(today, today);
  const monthStart = `${today.slice(0, 8)}01`;
  const month = span(monthStart, today);
  const last7 = span(shiftDay(today, -6), today);
  const prev7 = span(shiftDay(today, -13), shiftDay(today, -7));
  const lastFailure = [...byDay.values()]
    .filter((v) => v.lastFailureAt)
    .sort((a, b) => new Date(b.lastFailureAt) - new Date(a.lastFailureAt))[0] || null;

  const alerts = [];
  if (todayUsage.failed > 0) {
    alerts.push({
      level: 'error',
      code: 'jev_failing',
      message:
        `Jev failed ${todayUsage.failed} time${todayUsage.failed === 1 ? '' : 's'} today. ` +
        'Mails it could not read wait for the next hourly check. If this keeps up, top up TypeSafe credit or check the API key.' +
        (lastFailure?.lastFailure ? ` Last error: ${lastFailure.lastFailure}` : ''),
    });
  }
  const monthRatio = month.costUsd / JEV_MONTHLY_BUDGET_USD;
  if (monthRatio >= 1) {
    alerts.push({ level: 'error', code: 'budget_spent', message: `Jev spend this month is over the $${JEV_MONTHLY_BUDGET_USD} budget. Top up TypeSafe credit before it runs out.` });
  } else if (monthRatio >= JEV_BUDGET_WARN_RATIO) {
    alerts.push({ level: 'warn', code: 'budget_near', message: `Jev spend this month has used ${Math.round(monthRatio * 100)}% of the $${JEV_MONTHLY_BUDGET_USD} budget. Plan a TypeSafe top-up.` });
  }
  if (todayUsage.costUsd >= JEV_DAILY_ALERT_USD) {
    alerts.push({ level: 'warn', code: 'daily_spike', message: `Jev spend today is over $${JEV_DAILY_ALERT_USD}, well above a normal day.` });
  }

  return {
    rate: { inputUsdPerMillion: JEV_INPUT_USD_PER_MILLION, outputUsdPerMillion: 0 },
    balance: { available: false, note: BALANCE_NOTE },
    budget: { monthlyUsd: JEV_MONTHLY_BUDGET_USD, dailyAlertUsd: JEV_DAILY_ALERT_USD, monthUsedRatio: monthRatio },
    range,
    today: todayUsage,
    month,
    last7,
    prev7,
    daily,
    lastFailure: lastFailure ? { at: lastFailure.lastFailureAt, message: lastFailure.lastFailure } : null,
    alerts,
  };
}

/** Days the usage query must cover so every figure in summarizeJevUsage is complete. */
export function usageWindow({ from, to, today }) {
  const monthStart = `${today.slice(0, 8)}01`;
  const lo = [from, monthStart, shiftDay(today, -13)].sort()[0];
  const hi = [to, today].sort()[1];
  return { lo, hi };
}

// Digest groups are the only costly read (~0.5 s for 30 days on 44k digests,
// measured Dec 2026). Paging, sorting and most filters reuse the same group,
// so it is cached briefly per date range.
const STATS_TTL_MS = 60_000;
const STATS_MAX_KEYS = 20;
const statsCache = new Map();

export function clearClientMailsCache() {
  statsCache.clear();
}

async function digestStats(db, f, now) {
  const key = `${f.from}|${f.to}`;
  const hit = statsCache.get(key);
  if (hit && hit.exp > now) return hit.rows;
  const rows = await db.collection('maildigests').aggregate(digestStatsPipeline(f), { allowDiskUse: false }).toArray();
  if (statsCache.size >= STATS_MAX_KEYS) statsCache.delete(statsCache.keys().next().value);
  statsCache.set(key, { rows, exp: now + STATS_TTL_MS });
  return rows;
}

/**
 * Everything the tab shows for one set of filters, in one response.
 * Only non-secret fields are projected: no passwords, tokens or gmailCredentials.
 */
export async function loadClientMailsOverview(db, f, { now = Date.now() } = {}) {
  const win = usageWindow(f);
  const [clients, configs, appPasswords, oauth, pollStates, stats, usageDocs] = await Promise.all([
    db.collection('dashboardtrackings')
      .find({}, { projection: { _id: 0, email: 1, name: 1, planType: 1, status: 1, isPaused: 1, clientNumber: 1 } }).toArray(),
    db.collection('clientreminderconfigs')
      .find({}, { projection: { _id: 0, clientEmail: 1, mailAutoRejectEnabled: 1 } }).toArray(),
    db.collection('mailapppasswords')
      .find({}, { projection: { _id: 0, ownerEmail: 1, authFailedAt: 1 } }).toArray(),
    db.collection('gmailusers')
      .find({ refreshToken: { $exists: true, $ne: '' } }, { projection: { _id: 0, ownerEmail: 1 } }).toArray(),
    db.collection('gmailpollstates')
      .find({}, { projection: { _id: 0, ownerEmail: 1, lastSuccessAt: 1, authErrorAt: 1 } }).toArray(),
    digestStats(db, f, now),
    db.collection('aiusagedailies')
      .find(jevUsageFilter(win.lo, win.hi), { projection: { _id: 0, day: 1, calls: 1, inputTokens: 1, outputTokens: 1, callsFailed: 1, lastFailure: 1, lastFailureAt: 1 } }).toArray(),
  ]);

  const jev = summarizeJevUsage(usageDocs, f);
  const jevUsdPerCall = jev.range.calls ? jev.range.costUsd / jev.range.calls : 0;
  const all = buildRows({ clients, configs, appPasswords, oauth, pollStates, stats, jevUsdPerCall });
  const filtered = sortRows(filterRows(all, f), f.sort, f.dir);
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / f.pageSize));
  const page = Math.min(f.page, totalPages);

  return {
    success: true,
    range: { from: f.from, to: f.to, days: daysBetween(f.from, f.to) },
    page,
    pageSize: f.pageSize,
    total,
    totalPages,
    sort: f.sort,
    dir: f.dir,
    rows: filtered.slice((page - 1) * f.pageSize, page * f.pageSize),
    totals: totalsFor(filtered),
    jev: { ...jev, estUsdPerCall: jevUsdPerCall },
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const isClientEmail = (s) => EMAIL_RE.test(String(s || '').trim());

/**
 * Switch mail auto-reject for one client through the dashboard backend, which
 * owns the setting and runs the catch-up when it goes from off to on. Server
 * to server with the ops key, so the key never reaches a browser.
 *
 * Never throws. Returns { status, body } in this service's response shape:
 *   200 { success: true, clientEmail, autoReject, catchUp: "started" | null }
 *   400 passed through from the dashboard (bad input)
 *   502 the dashboard refused the ops key, failed, or could not be reached
 *   504 the dashboard did not answer in time
 */
export async function relayAutoReject({ baseUrl, opsKey, email, enabled, updatedBy = '', fetchImpl = fetch, timeoutMs = 15000 }) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/operations/reminders/auto-reject`;
  let resp;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ops-key': opsKey },
      body: JSON.stringify({ clientEmail: email, enabled, updatedBy }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return timedOut
      ? { status: 504, body: { success: false, error: 'The dashboard took too long to answer. Try again.' } }
      : { status: 502, body: { success: false, error: 'Could not reach the dashboard backend. Try again.' } };
  }
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401) {
    return { status: 502, body: { success: false, error: 'The dashboard refused this portal (OPS_SECRET_KEY must match on both services).' } };
  }
  if (resp.status === 400) {
    return { status: 400, body: { success: false, error: data.message || 'The dashboard rejected the request.' } };
  }
  if (!resp.ok || data.success !== true) {
    return { status: 502, body: { success: false, error: data.message || `The dashboard answered ${resp.status}. Try again.` } };
  }
  return {
    status: 200,
    body: {
      success: true,
      clientEmail: data.data?.clientEmail || email,
      autoReject: data.data?.mailAutoRejectEnabled === true,
      catchUp: data.data?.autoRejectBackfill === 'started' ? 'started' : null,
    },
  };
}
