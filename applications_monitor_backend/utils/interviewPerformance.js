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
//
// Every operator is listed, zero interviews included, with the complete
// applications they made in the same range (the Applications tab's number),
// so admins see interviews per application rather than per client. Admins can
// mark an operator as left; marks live in `leftoperators`, keyed by the same
// operator key the report uses, so it works for people already removed from
// `operations` too.

import { OUTCOME_MATCH, outcomeKeyStages, normalizeCompany, normalizeJobTitle } from './mailOutcomes.js';
import { applierFromTimeline, makeOperatorResolver, isCountedStatus } from './operatorWorkTime.js';
import { appliedDatePatterns, performancePipeline } from './operatorPerformance.js';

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

/**
 * An operator no longer in `operations` shows up as "sathya@flashfirehq" on
 * one job and "Sathya" on another. Key both by the part before the @ so they
 * add up to one person, and keep the email when there is one.
 */
function mergeUnknown(person, raw) {
  if (!person || person.known || person.other) return person;
  const alias = String(raw || '').toLowerCase().trim().replace(/\s+/g, ' ');
  const local = alias.split('@')[0];
  const name = local.replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return { key: `name:${local}`, name, email: alias.includes('@') ? alias : null, known: false, other: false };
}

/** Who applied to a job: operatorEmail, else the timeline's "applied by" name. */
export function applierOf(job, resolve) {
  const email = String(job.operatorEmail || '').toLowerCase().trim();
  if (email && email !== PLACEHOLDER_OPERATOR) return mergeUnknown(resolve(email), email);
  const name = applierFromTimeline(job.timeline);
  return name ? mergeUnknown(resolve(name), name) : null;
}

/** Match each interview to the client's job at that company. Newest first. */
export function matchInterviews({ interviews = [], jobs = [], operations = [], clients = [] }) {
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
  return rows;
}

/** Emails whose complete applications the report needs: every operator, plus appliers no longer in `operations`. */
export function appliedEmailsFor(rows, operations = []) {
  const emails = new Set(operations.map((o) => String(o.email || '').toLowerCase().trim()).filter(Boolean));
  for (const r of rows) if (r.appliedBy?.email) emails.add(r.appliedBy.email);
  return [...emails];
}

/**
 * Roll the matched rows up per operator.
 * @param {object} p
 * @param {Record<string, number>} p.applied  email -> complete applications in the range
 * @param {{ key: string, leftAt: Date }[]} p.leftMarks
 */
export function summarizeInterviews({ rows = [], operations = [], applied = {}, leftMarks = [] }) {
  const resolve = makeOperatorResolver(operations);
  const people = new Map();
  const add = (p) => {
    if (!people.has(p.key)) people.set(p.key, { key: p.key, name: p.name, email: p.email || null, known: !!p.known, interviews: 0 });
    const op = people.get(p.key);
    if (!op.email && p.email) op.email = p.email;
    return op;
  };

  // Everyone on the team, so an operator with no interviews still shows as 0.
  // Admin accounts only appear when they applied to something that got one.
  for (const o of operations) {
    if (o.role === 'admin' || !o.email) continue;
    add(resolve(String(o.email).toLowerCase().trim()));
  }
  for (const r of rows) if (r.appliedBy) add(r.appliedBy).interviews++;

  const left = new Map(leftMarks.map((m) => [m.key, m.leftAt || null]));
  const operators = [...people.values()]
    .map((op) => {
      const count = op.email && Object.hasOwn(applied, op.email) ? applied[op.email] : op.email ? 0 : null;
      return {
        ...op,
        applied: count,
        // Interviews per complete application, 0..1. null when the applications are unknown (no email to count by).
        rate: count ? op.interviews / count : null,
        left: left.has(op.key),
        leftAt: left.get(op.key) || null,
      };
    })
    .sort((a, b) => b.interviews - a.interviews || (b.rate ?? -1) - (a.rate ?? -1) || (b.applied ?? -1) - (a.applied ?? -1) || a.name.localeCompare(b.name));

  const matched = rows.filter((r) => r.appliedBy).length;
  return {
    totals: {
      interviews: rows.length,
      clients: new Set(rows.map((r) => r.clientEmail)).size,
      attributed: matched,
      unattributed: rows.length - matched,
      applied: operators.reduce((sum, o) => sum + (o.applied || 0), 0),
    },
    operators,
    rows,
  };
}

/** Pure end to end: match, then summarize. The loader does the reads. */
export function buildInterviewReport({ interviews = [], jobs = [], operations = [], clients = [], applied = {}, leftMarks = [] }) {
  const rows = matchInterviews({ interviews, jobs, operations, clients });
  return summarizeInterviews({ rows, operations, applied, leftMarks });
}

/** Complete applications per operator email for IST days from..to (the Applications tab's count). */
export async function loadAppliedCounts(db, emails, { from, to }) {
  if (!emails.length) return {};
  // Noon UTC keeps getDate() on the same calendar day in any server time zone.
  const datePatterns = appliedDatePatterns(new Date(`${from}T12:00:00Z`), new Date(`${to}T12:00:00Z`));
  const out = await db.collection('jobdbs').aggregate(performancePipeline({ operatorEmails: emails, datePatterns }), { allowDiskUse: true }).toArray();
  const applied = {};
  for (const r of out) {
    const email = String(r.operatorEmail || '').toLowerCase();
    applied[email] = (applied[email] || 0) + (r.completedCount || 0);
  }
  return applied;
}

/** @param {import('mongodb').Db} db */
export async function loadInterviewReport(db, { from, to, start, end }) {
  const interviews = await db.collection('maildigests').aggregate(interviewMailsPipeline({ start, end })).toArray();
  const clientEmails = [...new Set(interviews.map((i) => i.clientEmail).filter(Boolean))];
  const [jobs, operations, clients, leftMarks] = await Promise.all([
    clientEmails.length ? db.collection('jobdbs').aggregate(clientJobsPipeline(clientEmails)).toArray() : [],
    db.collection('operations').find({}, { projection: { _id: 0, email: 1, name: 1, role: 1 } }).toArray(),
    clientEmails.length
      ? db.collection('dashboardtrackings').find({ email: { $in: clientEmails } }, { projection: { _id: 0, email: 1, name: 1 } }).toArray()
      : [],
    db.collection(LEFT_COLLECTION).find({}, { projection: { _id: 0, key: 1, leftAt: 1 } }).toArray(),
  ]);
  const rows = matchInterviews({ interviews, jobs, operations, clients });
  const applied = await loadAppliedCounts(db, appliedEmailsFor(rows, operations), { from, to });
  return { success: true, from, to, ...summarizeInterviews({ rows, operations, applied, leftMarks }) };
}

// ------------------------------------------------------------ left marks ---

export const LEFT_COLLECTION = 'leftoperators';
// The report's operator keys: an email, or "name:<name>" for someone not in operations.
const OPERATOR_KEY = /^(name:)?[a-z0-9][a-z0-9._%+@ -]{0,119}$/;

/** Validate { key, name, left } for PUT /api/operations/interview-performance/left. */
export function parseLeftBody(body = {}) {
  const key = String(body.key || '').toLowerCase().trim();
  if (!OPERATOR_KEY.test(key)) return { error: 'key must be an operator key from the report' };
  if (typeof body.left !== 'boolean') return { error: 'left must be true or false' };
  const name = String(body.name || '').trim().slice(0, 120);
  return { key, name, left: body.left };
}

/** Mark (left: true) or unmark an operator as having left. Idempotent. */
export async function setOperatorLeft(db, { key, name, left }, by, now = new Date()) {
  const col = db.collection(LEFT_COLLECTION);
  if (!left) {
    await col.deleteOne({ key });
    return { key, left: false, leftAt: null };
  }
  await col.createIndex({ key: 1 }, { unique: true });
  // $setOnInsert keeps the first date if two admins mark the same person.
  await col.updateOne(
    { key },
    { $setOnInsert: { key, leftAt: now }, $set: { name, markedBy: by || null, updatedAt: now } },
    { upsert: true },
  );
  const doc = await col.findOne({ key }, { projection: { _id: 0, leftAt: 1 } });
  return { key, left: true, leftAt: doc?.leftAt || now };
}

export function createLeftHandler(getDb) {
  return async (req, res) => {
    const parsed = parseLeftBody(req.body);
    if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
    try {
      const result = await setOperatorLeft(getDb(), parsed, req.user?.email);
      return res.json({ success: true, ...result });
    } catch (error) {
      console.error('Error marking operator left:', error);
      return res.status(500).json({ success: false, error: 'Could not update the operator' });
    }
  };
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
