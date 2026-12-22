// Operators Performance > Interviews (admin only): which clients got
// interviews in a date range, and which operator applied to that job.
//
// Where the data comes from:
//   maildigests  the hourly inbox scan. An interview is a mail the verifier
//                confirmed (OUTCOME_MATCH), deduped to one per client and
//                employer with the same rules as the Client Mails tab
//                (utils/mailOutcomes.js). The range is on the mail date.
//   jobdbs       the client's applied-or-later jobs. The interview is matched
//                to a job by normalized company name, then by job title.
//   operations   operator names; dashboardtrackings for client names.
//
// The job that matched says who applied: its operatorEmail, or the first
// "applied by <name>" timeline entry when operatorEmail is the default
// placeholder. An interview with no matching job is still listed ("No
// matching job"): usually something the client applied to on their own.

import { OUTCOME_MATCH, outcomeKeyStages, normalizeCompany, normalizeJobTitle } from './mailOutcomes.js';
import { applierFromTimeline, makeOperatorResolver, isCountedStatus } from './operatorWorkTime.js';

export const MAX_RANGE_DAYS = 92;
const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const PLACEHOLDER_OPERATOR = 'user@flashfirehq';
// A partial company match ("amazon" in "amazonwebservices") needs at least
// this many letters on the shorter side, so "ai" or "go" never match anything.
const MIN_PARTIAL_LEN = 4;

/** IST midnight of a YYYY-MM-DD as a Date, or null when it is not a real date. */
export function istDayStart(ymd) {
  if (!YMD.test(String(ymd || ''))) return null;
  const t = Date.parse(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== ymd) return null;
  return new Date(t - IST_OFFSET_MS);
}

const istToday = (now) => new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** Validate ?from=&to= (IST days, inclusive). Default: the current month so far. */
export function parseInterviewQuery(query = {}, now = new Date()) {
  const today = istToday(now);
  const from = query.from ? String(query.from) : `${today.slice(0, 8)}01`;
  const to = query.to ? String(query.to) : today;
  const start = istDayStart(from);
  const endDay = istDayStart(to);
  if (!start) return { error: 'from must be a real date in YYYY-MM-DD form' };
  if (!endDay) return { error: 'to must be a real date in YYYY-MM-DD form' };
  if (to < from) return { error: 'to must be on or after from' };
  if (to > today) return { error: 'to cannot be in the future' };
  const days = Math.round((endDay - start) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) return { error: `Pick at most ${MAX_RANGE_DAYS} days` };
  return { from, to, start, end: new Date(endDay.getTime() + DAY_MS) };
}

/** One row per (client, employer) interview in [start, end). */
export function interviewMailsPipeline({ start, end }) {
  return [
    { $match: { date: { $gte: start, $lt: end }, ...OUTCOME_MATCH } },
    {
      $project: {
        ownerEmail: 1, category: 1, clientNotifyCategory: 1, date: 1, from: 1, fromEmail: 1,
        verifyCompany: 1, verifyJobTitle: 1, subject: 1, threadId: 1, messageId: 1,
      },
    },
    ...outcomeKeyStages('k'),
    { $match: { k: { $regex: /^interview\|/ } } },
    { $sort: { date: 1 } },
    {
      $group: {
        _id: { o: { $toLower: '$ownerEmail' }, k: '$k' },
        firstAt: { $min: '$date' },
        lastAt: { $max: '$date' },
        mails: { $sum: 1 },
        company: { $first: '$verifyCompany' },
        title: { $first: '$verifyJobTitle' },
        subject: { $first: '$subject' },
      },
    },
    {
      $project: {
        _id: 0, clientEmail: '$_id.o', employer: { $substrCP: ['$_id.k', 10, 500] },
        firstAt: 1, lastAt: 1, mails: 1, company: 1, title: 1, subject: 1,
      },
    },
  ];
}

/** The applied-or-later jobs of these clients, small fields only (served by { userID, currentStatus }). */
export function clientJobsPipeline(clientEmails) {
  return [
    { $match: { userID: { $in: clientEmails }, currentStatus: { $regex: /appl|reject|interview|offer/i } } },
    {
      $project: {
        _id: 0, userID: 1, companyName: 1, jobTitle: 1, currentStatus: 1, operatorEmail: 1, appliedDate: 1,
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
  ];
}

const titleWords = (t) => new Set(normalizeJobTitle(t).split(' ').filter((w) => w.length > 1));

/** Share of the interview title's words that the job title also has (0..1). */
export function titleScore(interviewTitle, jobTitle) {
  const a = titleWords(interviewTitle);
  if (!a.size) return 0;
  const b = titleWords(jobTitle);
  let hit = 0;
  for (const w of a) if (b.has(w)) hit++;
  return hit / a.size;
}

/** exact, partial (one company key contains the other) or null. */
export function companyMatch(employer, companyKey) {
  if (!employer || !companyKey) return null;
  if (employer === companyKey) return 'exact';
  const [short, long] = employer.length <= companyKey.length ? [employer, companyKey] : [companyKey, employer];
  return short.length >= MIN_PARTIAL_LEN && long.includes(short) ? 'partial' : null;
}

/** Who applied to a job: operatorEmail, else the timeline's "applied by" name. */
export function applierOf(job, resolve) {
  const email = String(job.operatorEmail || '').toLowerCase().trim();
  if (email && email !== PLACEHOLDER_OPERATOR) return resolve(email);
  const name = applierFromTimeline(job.timeline);
  return name ? resolve(name) : null;
}

/**
 * Match interviews to jobs and roll them up per operator. Pure: the loader
 * does the reads, this does the rest, so it is tested without a database.
 */
export function buildInterviewReport({ interviews = [], jobs = [], operations = [], clients = [] }) {
  const resolve = makeOperatorResolver(operations);
  const clientName = new Map(clients.map((c) => [String(c.email || '').toLowerCase(), c.name || '']));

  const jobsByClient = new Map();
  for (const job of jobs) {
    if (!isCountedStatus(job.currentStatus)) continue;
    const key = String(job.userID || '').toLowerCase();
    if (!jobsByClient.has(key)) jobsByClient.set(key, []);
    jobsByClient.get(key).push({ ...job, companyKey: normalizeCompany(job.companyName) });
  }

  const rows = interviews.map((iv) => {
    const candidates = [];
    for (const job of jobsByClient.get(iv.clientEmail) || []) {
      const match = companyMatch(iv.employer, job.companyKey);
      if (match) candidates.push({ job, match, score: titleScore(iv.title, job.jobTitle) });
    }
    // Exact company beats partial, then the closer title.
    candidates.sort((a, b) => (a.match === b.match ? b.score - a.score : a.match === 'exact' ? -1 : 1));
    const best = candidates[0] || null;
    const person = best ? applierOf(best.job, resolve) : null;
    return {
      clientEmail: iv.clientEmail,
      clientName: clientName.get(iv.clientEmail) || iv.clientEmail.split('@')[0],
      company: iv.company || best?.job.companyName || iv.employer,
      interviewTitle: iv.title || '',
      firstAt: iv.firstAt,
      lastAt: iv.lastAt,
      mails: iv.mails,
      match: best ? best.match : null,
      jobTitle: best?.job.jobTitle || '',
      appliedDate: best?.job.appliedDate || null,
      jobStatus: best?.job.currentStatus || '',
      otherJobsAtCompany: Math.max(0, candidates.length - 1),
      appliedBy: person && !person.other ? { key: person.key, name: person.name, email: person.email, known: person.known } : null,
    };
  });
  rows.sort((a, b) => new Date(b.firstAt) - new Date(a.firstAt));

  const byOperator = new Map();
  for (const r of rows) {
    if (!r.appliedBy) continue;
    const op = byOperator.get(r.appliedBy.key) || { ...r.appliedBy, interviews: 0, clients: new Set() };
    op.interviews++;
    op.clients.add(r.clientEmail);
    byOperator.set(r.appliedBy.key, op);
  }
  const operators = [...byOperator.values()]
    .map((op) => ({ ...op, clients: op.clients.size }))
    .sort((a, b) => b.interviews - a.interviews || a.name.localeCompare(b.name));

  const matched = rows.filter((r) => r.appliedBy).length;
  return {
    totals: {
      interviews: rows.length,
      clients: new Set(rows.map((r) => r.clientEmail)).size,
      attributed: matched,
      unattributed: rows.length - matched,
    },
    operators,
    rows,
  };
}

/** @param {import('mongodb').Db} db */
export async function loadInterviewReport(db, { from, to, start, end }) {
  const interviews = await db.collection('maildigests').aggregate(interviewMailsPipeline({ start, end })).toArray();
  const clientEmails = [...new Set(interviews.map((i) => i.clientEmail).filter(Boolean))];
  const [jobs, operations, clients] = await Promise.all([
    clientEmails.length ? db.collection('jobdbs').aggregate(clientJobsPipeline(clientEmails)).toArray() : [],
    db.collection('operations').find({}, { projection: { _id: 0, email: 1, name: 1 } }).toArray(),
    clientEmails.length
      ? db.collection('dashboardtrackings').find({ email: { $in: clientEmails } }, { projection: { _id: 0, email: 1, name: 1 } }).toArray()
      : [],
  ]);
  return { success: true, from, to, ...buildInterviewReport({ interviews, jobs, operations, clients }) };
}

export function createInterviewHandler(getDb) {
  return async (req, res) => {
    const parsed = parseInterviewQuery(req.query);
    if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
    try {
      return res.json(await loadInterviewReport(getDb(), parsed));
    } catch (error) {
      console.error('Error in operator interview report:', error);
      return res.status(500).json({ success: false, error: 'Could not load the interview report' });
    }
  };
}
