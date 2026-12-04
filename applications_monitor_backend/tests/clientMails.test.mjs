// Client Mails tab: query parsing, the per-client digest aggregation (run on a
// real mongod from mongodb-memory-server), Jev cost and alerts, and the relay
// that switches auto-reject through the dashboard backend. All data is made up.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

import {
  parseClientMailsQuery,
  digestStatsPipeline,
  outcomeStatsPipeline,
  clientJobFactsPipelines,
  outcomesByClient,
  inboxStateFor,
  buildRows,
  filterRows,
  sortRows,
  summarizeJevUsage,
  usageWindow,
  loadClientMailsOverview,
  clearClientMailsCache,
  relayAutoReject,
  JEV_MONTHLY_BUDGET_USD,
  MAX_RANGE_DAYS,
} from '../utils/clientMails.js';
import { countOutcomes } from '../utils/mailOutcomes.js';

const NOW = new Date('2026-12-03T10:00:00Z'); // 15:30 IST

// -- query parsing ------------------------------------------------------------

test('defaults: last 7 IST days, active clients, most mail first, page 1 of 25', () => {
  const f = parseClientMailsQuery({}, NOW);
  assert.deepEqual([f.from, f.to, f.status, f.sort, f.dir, f.page, f.pageSize], ['2026-11-27', '2026-12-03', 'active', 'mails', 'desc', 1, 25]);
  assert.equal(f.start.toISOString(), '2026-11-26T18:30:00.000Z', 'IST midnight');
  assert.equal(f.end.toISOString(), '2026-12-03T18:30:00.000Z', 'end of the last day, exclusive');
  assert.equal(parseClientMailsQuery({ sort: 'name' }, NOW).dir, 'asc');
});

test('bad input answers with a sentence, not a guess', () => {
  const bad = [
    { from: '2026-02-31' },
    { to: 'yesterday' },
    { from: '2026-12-03', to: '2026-12-01' },
    { from: '2024-01-01', to: '2026-12-01' },
    { plan: 'gold' },
    { status: 'deleted' },
    { inbox: 'maybe' },
    { autoReject: 'yes' },
    { sort: 'password' },
    { dir: 'up' },
    { search: 'x'.repeat(101) },
  ];
  for (const q of bad) assert.ok(parseClientMailsQuery(q, NOW).error, JSON.stringify(q));
  assert.match(parseClientMailsQuery({ from: '2025-01-01', to: '2026-12-01' }, NOW).error, new RegExp(String(MAX_RANGE_DAYS)));
  const f = parseClientMailsQuery({ pageSize: '1000', page: '-3', hasUseful: '1', hasRejected: 'true' }, NOW);
  assert.deepEqual([f.pageSize, f.page, f.hasUseful, f.hasRejected], [100, 1, true, true]);
});

// -- inbox state ----------------------------------------------------------------

test('inbox: an app password wins over OAuth; a failed login reads as broken', () => {
  assert.deepEqual(inboxStateFor({ appPassword: { authFailedAt: null }, oauth: {} }), { state: 'connected', kind: 'app_password' });
  assert.deepEqual(inboxStateFor({ appPassword: { authFailedAt: new Date() } }), { state: 'broken', kind: 'app_password' });
  assert.deepEqual(inboxStateFor({ oauth: {}, pollState: { authErrorAt: new Date() } }), { state: 'broken', kind: 'oauth' });
  assert.deepEqual(inboxStateFor({ oauth: {}, pollState: { authErrorAt: null } }), { state: 'connected', kind: 'oauth' });
  assert.deepEqual(inboxStateFor({}), { state: 'none', kind: '' });
});

// -- rows, filters, sort -----------------------------------------------------------

const rowsFixture = () => buildRows({
  clients: [
    { email: 'Asha@Example.com', name: 'Asha Rao', planType: 'Executive', status: 'active', isPaused: false },
    { email: 'ben@example.com', name: 'Ben Ortiz', planType: 'prime', status: 'active', isPaused: true },
    { email: 'cara@example.com', name: 'Cara Lim', planType: 'ignite', status: 'inactive' },
    { email: 'dev@example.com', name: '', planType: 'professional', status: 'active' },
  ],
  configs: [{ clientEmail: 'asha@example.com', mailAutoRejectEnabled: true }, { clientEmail: 'ben@example.com', mailAutoRejectEnabled: false }],
  appPasswords: [{ ownerEmail: 'asha@example.com', authFailedAt: null }],
  oauth: [{ ownerEmail: 'ben@example.com' }],
  pollStates: [
    { ownerEmail: 'ben@example.com', lastSuccessAt: new Date('2026-12-01'), authErrorAt: new Date('2026-12-02') },
    { ownerEmail: 'asha@example.com', lastSuccessAt: new Date('2026-12-03T09:00:00Z') },
    { ownerEmail: 'asha@example.com', lastSuccessAt: new Date('2026-12-02T09:00:00Z') },
  ],
  stats: [
    { _id: 'asha@example.com', mails: 40, autoRejected: 2, jev: 30, unchecked: 1, lastMailAt: new Date('2026-12-03') },
    { _id: 'ben@example.com', mails: 10, jev: 8, unchecked: 0 },
  ],
  outcomes: outcomesByClient(
    [
      { ownerEmail: 'asha@example.com', category: 'interview', mails: 9, outcomes: 2 },
      { ownerEmail: 'asha@example.com', category: 'assessment', mails: 1, outcomes: 1 },
      { ownerEmail: 'asha@example.com', category: 'rejection', mails: 12, outcomes: 6, lastAts: ['2026-09-01', ...Array(5).fill('2026-11-02')].map((d) => new Date(d)) },
    ],
    [{ email: 'asha@example.com', startAt: new Date('2026-10-01'), applied: 20 }]
  ),
  jevUsdPerCall: 0.00005,
});

test('buildRows: one row per client, zeros where nothing was read, est. cost from Jev reads', () => {
  const rows = rowsFixture();
  assert.equal(rows.length, 4);
  const asha = rows.find((r) => r.email === 'asha@example.com');
  assert.deepEqual(
    [asha.plan, asha.status, asha.autoReject, asha.useful, asha.rejected, asha.jev, asha.inbox.state, asha.inbox.kind],
    ['executive', 'active', true, 3, 5, 30, 'connected', 'app_password']
  );
  assert.deepEqual([asha.rawUseful, asha.rawInterviews, asha.rawRejected, asha.appliedJobs, asha.ignoredBeforeStart], [10, 9, 12, 20, 1]);
  assert.equal(asha.inbox.lastCheckedAt.toISOString(), '2026-12-03T09:00:00.000Z', 'newest poll wins');
  assert.ok(Math.abs(asha.estCostUsd - 0.0015) < 1e-12);
  const ben = rows.find((r) => r.email === 'ben@example.com');
  assert.deepEqual([ben.status, ben.inbox.state, ben.autoReject], ['paused', 'broken', false]);
  const dev = rows.find((r) => r.email === 'dev@example.com');
  assert.deepEqual([dev.mails, dev.useful, dev.inbox.state, dev.autoReject, dev.lastMailAt], [0, 0, 'none', false, null]);
  assert.deepEqual([dev.rawUseful, dev.rawRejected, dev.appliedJobs], [0, 0, null]);
  assert.equal(rows.find((r) => r.email === 'cara@example.com').status, 'inactive');
});

test('filters: status, plan, inbox, auto-reject, has-useful, has-rejected and search combine', () => {
  const rows = rowsFixture();
  const names = (f) => filterRows(rows, { status: 'all', ...f }).map((r) => r.email).sort();
  assert.deepEqual(names({ status: 'active' }), ['asha@example.com', 'dev@example.com']);
  assert.deepEqual(names({ status: 'paused' }), ['ben@example.com']);
  assert.deepEqual(names({ status: 'inactive' }), ['cara@example.com']);
  assert.deepEqual(names({ plan: 'prime' }), ['ben@example.com']);
  assert.deepEqual(names({ inbox: 'broken' }), ['ben@example.com']);
  assert.deepEqual(names({ inbox: 'none' }), ['cara@example.com', 'dev@example.com']);
  assert.deepEqual(names({ autoReject: 'on' }), ['asha@example.com']);
  assert.equal(names({ autoReject: 'off' }).length, 3);
  assert.deepEqual(names({ hasUseful: true }), ['asha@example.com']);
  assert.deepEqual(names({ hasRejected: true }), ['asha@example.com']);
  assert.deepEqual(names({ search: 'ortiz' }), ['ben@example.com']);
  assert.deepEqual(names({ search: 'DEV@' }), ['dev@example.com']);
  assert.deepEqual(names({ search: '.*' }), [], 'search is literal, not a regex');
});

test('sort: by any column, both ways, ties broken by name so pages stay put', () => {
  const rows = rowsFixture();
  assert.deepEqual(sortRows(rows, 'mails', 'desc').map((r) => r.mails), [40, 10, 0, 0]);
  assert.deepEqual(sortRows(rows, 'mails', 'desc').slice(2).map((r) => r.email), ['cara@example.com', 'dev@example.com']);
  assert.deepEqual(sortRows(rows, 'name', 'asc').map((r) => r.name || r.email), ['Asha Rao', 'Ben Ortiz', 'Cara Lim', 'dev@example.com']);
  assert.deepEqual(sortRows(rows, 'plan', 'asc').map((r) => r.plan), ['ignite', 'professional', 'executive', 'prime']);
  assert.equal(sortRows(rows, 'autoReject', 'desc')[0].email, 'asha@example.com');
  assert.equal(sortRows(rows, 'cost', 'asc').at(-1).email, 'asha@example.com');
  assert.equal(sortRows(rows, 'inbox', 'asc')[0].inbox.state, 'connected');
});

test('outcomesByClient: deduped counts, raw mail counts, rule 4, and rejections capped at applied jobs', () => {
  const late = (n) => Array(n).fill(new Date('2026-11-15'));
  const m = outcomesByClient(
    [
      { ownerEmail: 'Asha@Example.com', category: 'interview', mails: 10, outcomes: 1 },
      { ownerEmail: 'asha@example.com', category: 'offer', mails: 2, outcomes: 1 },
      { ownerEmail: 'asha@example.com', category: 'rejection', mails: 2178, outcomes: 1672, lastAts: [...late(1669), ...Array(3).fill(new Date('2026-08-01'))] },
      { ownerEmail: 'ben@example.com', category: 'rejection', mails: 4, outcomes: 2, lastAts: [new Date('2026-01-01'), new Date('2026-02-01')] },
      { ownerEmail: 'ben@example.com', category: 'job-alert', mails: 9, outcomes: 9 },
    ],
    [{ email: 'asha@example.com', startAt: new Date('2026-09-01'), applied: 1101 }]
  );
  assert.deepEqual(m.get('asha@example.com'), {
    interviews: 1, assessments: 0, offers: 1, useful: 2, rejected: 1101,
    rawInterviews: 10, rawAssessments: 0, rawOffers: 2, rawUseful: 12, rawRejected: 2178,
    rejectedUncapped: 1669, ignoredBeforeStart: 3, appliedJobs: 1101,
  });
  const ben = m.get('ben@example.com');
  assert.deepEqual(
    [ben.rejected, ben.rejectedUncapped, ben.ignoredBeforeStart, ben.appliedJobs, ben.rawRejected],
    [0, 2, 0, 0, 4],
    'no job yet: rule 4 keeps the mail, but zero applied jobs caps the count'
  );
});

// -- Jev cost and alerts -------------------------------------------------------------

test('Jev cost: $0.042 per 1M input tokens, output free; range, month, weeks and a daily series', () => {
  const docs = [
    { day: '2026-12-03', model: 'jev-1.14.0', calls: 500, inputTokens: 1_000_000, outputTokens: 50_000 },
    { day: '2026-12-02', model: 'jev-1.14.0', calls: 1000, inputTokens: 2_000_000, outputTokens: 90_000 },
    { day: '2026-11-25', model: 'jev-1.14.0', calls: 100, inputTokens: 500_000, outputTokens: 1 },
  ];
  const j = summarizeJevUsage(docs, { from: '2026-12-01', to: '2026-12-03', today: '2026-12-03' });
  assert.equal(j.range.calls, 1500);
  assert.ok(Math.abs(j.range.costUsd - 0.126) < 1e-9);
  assert.ok(Math.abs(j.today.costUsd - 0.042) < 1e-9);
  assert.equal(j.month.calls, 1500, 'November is not this month');
  assert.equal(j.last7.calls, 1500);
  assert.equal(j.prev7.calls, 100);
  assert.deepEqual(j.daily.map((d) => [d.day, d.calls]), [['2026-12-01', 0], ['2026-12-02', 1000], ['2026-12-03', 500]]);
  assert.equal(j.balance.available, false, 'TypeSafe has no balance endpoint');
  assert.match(j.balance.note, /budget set in code/);
  assert.deepEqual(j.alerts, []);
});

test('alerts: failing calls today, budget nearly or fully spent, and a daily spike', () => {
  const day = (o) => ({ day: '2026-12-03', model: 'jev-1.14.0', calls: 0, inputTokens: 0, ...o });
  const failing = summarizeJevUsage([day({ model: 'jev-latest', callsFailed: 4, lastFailure: 'Jev HTTP 401: invalid key', lastFailureAt: new Date() })], { from: '2026-12-03', to: '2026-12-03', today: '2026-12-03' });
  assert.equal(failing.alerts[0].code, 'jev_failing');
  assert.match(failing.alerts[0].message, /failed 4 times today.*top up TypeSafe credit.*HTTP 401/);

  const tokensFor = (usd) => (usd / 0.042) * 1_000_000;
  const near = summarizeJevUsage([day({ day: '2026-12-01', calls: 10, inputTokens: tokensFor(JEV_MONTHLY_BUDGET_USD * 0.85) })], { from: '2026-12-01', to: '2026-12-03', today: '2026-12-03' });
  assert.deepEqual(near.alerts.map((a) => a.code), ['budget_near']);
  const over = summarizeJevUsage([day({ calls: 10, inputTokens: tokensFor(JEV_MONTHLY_BUDGET_USD + 1) })], { from: '2026-12-03', to: '2026-12-03', today: '2026-12-03' });
  assert.deepEqual(over.alerts.map((a) => a.code), ['budget_spent', 'daily_spike']);
});

test('usage window covers the range, the month and the last two weeks', () => {
  assert.deepEqual(usageWindow({ from: '2026-12-02', to: '2026-12-03', today: '2026-12-03' }), { lo: '2026-11-20', hi: '2026-12-03' });
  assert.deepEqual(usageWindow({ from: '2026-10-01', to: '2026-10-31', today: '2026-12-03' }), { lo: '2026-10-01', hi: '2026-12-03' });
});

// -- the real aggregation on a real mongod ------------------------------------------------

let mongo;
let db;
before(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongo.getUri());
  db = mongoose.connection.db;
});
after(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const ist = (day, hh = 12) => new Date(Date.parse(`${day}T${String(hh).padStart(2, '0')}:00:00+05:30`));
let seq = 0;
const digest = (o) => ({
  messageId: `<m${(seq += 1)}@mail.example>`, threadId: '', from: '', fromEmail: '', subject: '',
  ownerEmail: 'asha@example.com', gmailEmail: 'asha@gmail.example', category: 'other', date: ist('2026-12-02'),
  aiTriageRan: false, aiTriageReason: '', aiTriageError: '', aiTriageSkipped: '', verifyRan: false, verifyGenuine: false, autoRejectStatus: '', ...o,
});

let jobSeq = 0;
const job = (userID, day, currentStatus) => ({
  // One second apart: ObjectIds made from the same second would collide.
  _id: mongoose.Types.ObjectId.createFromTime(Math.floor(ist(day).getTime() / 1000) + (jobSeq += 1)),
  userID, currentStatus, dateAdded: '1/10/2026, 12:00:00 pm',
});

beforeEach(async () => {
  clearClientMailsCache();
  for (const c of ['maildigests', 'dashboardtrackings', 'clientreminderconfigs', 'mailapppasswords', 'gmailusers', 'gmailpollstates', 'aiusagedailies', 'jobdbs']) {
    await db.collection(c).deleteMany({});
  }
  await db.collection('maildigests').createIndex({ date: 1 });
  await db.collection('jobdbs').createIndex({ userID: 1 });
  await db.collection('jobdbs').createIndex({ userID: 1, currentStatus: 1 });
  await db.collection('jobdbs').createIndex({ userID: 1, _id: -1 });
  // Both clients started before the range and applied to a handful of jobs.
  await db.collection('jobdbs').insertMany([
    ...['applied', 'Applied', 'interviewing', 'rejected', 'saved'].map((currentStatus) => job('asha@example.com', '2026-10-01', currentStatus)),
    job('ben@example.com', '2026-10-01', 'applied'),
  ]);
  await db.collection('dashboardtrackings').insertMany([
    { email: 'asha@example.com', name: 'Asha Rao', planType: 'executive', status: 'active', isPaused: false, gmailCredentials: { email: 'x', password: 'never-read' } },
    { email: 'ben@example.com', name: 'Ben Ortiz', planType: 'prime', status: 'active' },
  ]);
  await db.collection('clientreminderconfigs').insertOne({ clientEmail: 'asha@example.com', mailAutoRejectEnabled: true });
  await db.collection('mailapppasswords').insertOne({ ownerEmail: 'asha@example.com', gmailEmail: 'asha@gmail.example', passwordEnc: 'sealed', authFailedAt: null });
  await db.collection('gmailusers').insertOne({ email: 'ben@gmail.example', ownerEmail: 'ben@example.com', refreshToken: 'secret-token' });
  await db.collection('maildigests').insertMany([
    digest({ category: 'interview', verifyRan: true, verifyGenuine: true, aiTriageRan: true, aiTriageModel: 'jev-1.14.0', aiTriageReason: 'jev: interview (0.97)' }),
    digest({ category: 'interview', verifyRan: true, verifyGenuine: false }), // verifier threw it out: not useful
    digest({ category: 'assessment', verifyRan: true, verifyGenuine: true }),
    digest({ category: 'offer', verifyRan: true, verifyGenuine: true }),
    digest({ category: 'rejection', verifyRan: true, verifyGenuine: true, autoRejectStatus: 'applied' }),
    digest({ category: 'rejection' }), // unverified rejection still counts
    digest({ category: 'rejection', verifyRan: true, verifyGenuine: false }), // verifier said not a rejection
    digest({ category: 'job-alert', aiTriageRan: true, aiTriageReason: 'jev: none (0.99)' }), // older digest, no model field
    digest({ category: 'job-application', aiTriageRan: true, aiTriageModel: 'gpt-4o-mini-2024-07-18', aiTriageReason: 'auto-ack' }), // read before Jev-only
    digest({ category: 'other', aiTriageError: 'Jev timeout after 15000ms' }), // not checked
    digest({ category: 'newsletter', aiTriageSkipped: 'marketing:newsletter', aiTriageError: '' }),
    digest({ category: 'interview', verifyRan: true, verifyGenuine: true, date: ist('2026-11-20') }), // outside the range
    digest({ ownerEmail: 'ben@example.com', gmailEmail: 'ben@gmail.example', category: 'rejection', date: ist('2026-11-27', 0) }), // first minute of the range (IST)
    digest({ ownerEmail: 'ben@example.com', gmailEmail: 'ben@gmail.example', category: 'offer', verifyGenuine: true, date: ist('2026-12-04', 0) }), // tomorrow IST
  ]);
  await db.collection('aiusagedailies').insertMany([
    { day: '2026-12-02', source: 'mail-triage', model: 'jev-1.14.0', calls: 2, inputTokens: 2_000_000, outputTokens: 10 },
    { day: '2026-12-02', source: 'mail-verify', model: 'gpt-4o-mini-2024-07-18', calls: 9, inputTokens: 9_000_000 },
    { day: '2026-12-03', source: 'mail-triage', model: 'jev-latest', calls: 0, callsFailed: 2, lastFailure: 'Jev HTTP 503: overloaded', lastFailureAt: NOW },
  ]);
});

test('aggregation: useful, rejected, Jev and not-checked counts per client over IST days', async () => {
  const f = parseClientMailsQuery({ status: 'all', sort: 'name' }, NOW);
  const r = await loadClientMailsOverview(db, f, { now: NOW.getTime() });
  assert.equal(r.success, true);
  assert.deepEqual(r.range, { from: '2026-11-27', to: '2026-12-03', days: 7 });
  const [asha, ben] = r.rows;
  assert.equal(asha.email, 'asha@example.com');
  assert.deepEqual(
    { mails: asha.mails, useful: asha.useful, interviews: asha.interviews, assessments: asha.assessments, offers: asha.offers, rejected: asha.rejected, autoRejected: asha.autoRejected, jev: asha.jev, unchecked: asha.unchecked },
    { mails: 11, useful: 3, interviews: 1, assessments: 1, offers: 1, rejected: 2, autoRejected: 1, jev: 2, unchecked: 1 }
  );
  assert.deepEqual([asha.autoReject, asha.inbox.state, asha.inbox.kind], [true, 'connected', 'app_password']);
  assert.deepEqual([ben.mails, ben.rejected, ben.inbox.state, ben.autoReject], [1, 1, 'connected', false]);
  assert.deepEqual(
    [asha.rawUseful, asha.rawRejected, asha.appliedJobs, ben.appliedJobs],
    [3, 2, 4, 1],
    'saved jobs are not applied'
  );
  assert.deepEqual(r.totals, { clients: 2, mails: 12, useful: 3, rawUseful: 3, rejected: 3, rawRejected: 3, autoRejected: 1, jev: 2, unchecked: 1, autoRejectOn: 1 });

  // Jev: only mail-triage rows on a jev model are priced; 2M tokens = $0.084.
  assert.equal(r.jev.range.calls, 2);
  assert.ok(Math.abs(r.jev.range.costUsd - 0.084) < 1e-9);
  assert.ok(Math.abs(asha.estCostUsd - 0.084) < 1e-9, '2 Jev reads x $0.042 a call');
  assert.equal(r.jev.today.failed, 2);
  assert.deepEqual(r.jev.alerts.map((a) => a.code), ['jev_failing']);

  // Nothing secret leaves the database.
  const wire = JSON.stringify(r);
  for (const secret of ['never-read', 'secret-token', 'sealed', 'gmailCredentials', 'passwordEnc', 'refreshToken']) {
    assert.equal(wire.includes(secret), false, secret);
  }
});

test('aggregation: filters and paging run on the server, totals cover every page', async () => {
  const one = await loadClientMailsOverview(db, parseClientMailsQuery({ status: 'all', pageSize: '1' }, NOW), { now: NOW.getTime() });
  assert.deepEqual([one.total, one.totalPages, one.rows.length, one.rows[0].email], [2, 2, 1, 'asha@example.com']);
  assert.equal(one.totals.mails, 12);
  const p2 = await loadClientMailsOverview(db, parseClientMailsQuery({ status: 'all', pageSize: '1', page: '9' }, NOW), { now: NOW.getTime() });
  assert.deepEqual([p2.page, p2.rows[0].email], [2, 'ben@example.com'], 'a page past the end lands on the last page');
  const useful = await loadClientMailsOverview(db, parseClientMailsQuery({ status: 'all', hasUseful: '1' }, NOW), { now: NOW.getTime() });
  assert.deepEqual(useful.rows.map((x) => x.email), ['asha@example.com']);
  const off = await loadClientMailsOverview(db, parseClientMailsQuery({ status: 'all', autoReject: 'off' }, NOW), { now: NOW.getTime() });
  assert.deepEqual(off.rows.map((x) => x.email), ['ben@example.com']);
});

test('aggregation: both digest reads are index range scans on maildigests.date; job facts use userID', async () => {
  const f = parseClientMailsQuery({}, NOW);
  for (const pipeline of [digestStatsPipeline(f), outcomeStatsPipeline(f)]) {
    const plan = JSON.stringify(await db.collection('maildigests').aggregate(pipeline).explain('queryPlanner'));
    assert.match(plan, /"stage":"IXSCAN"/);
    assert.match(plan, /"indexName":"date_1"/);
    assert.doesNotMatch(plan, /COLLSCAN/);
  }
  // Job documents are big; every job read must be answered from an index alone.
  for (const [name, pipeline] of Object.entries(clientJobFactsPipelines(['asha@example.com'], f.end))) {
    const ex = await db.command({ explain: { aggregate: 'jobdbs', pipeline, cursor: {} }, verbosity: 'executionStats' });
    const plan = JSON.stringify(ex);
    assert.match(plan, /"totalDocsExamined":0/, `${name} fetches no job document`);
    assert.doesNotMatch(plan, /COLLSCAN/, name);
  }
});

// -- dedupe, cap and start guard through the real pipeline ---------------------------------

const cara = (o) => digest({ ownerEmail: 'cara@example.com', gmailEmail: 'cara@gmail.example', date: ist('2026-11-10'), ...o });
const caraMails = () => [
  // One Axion interview: 10 mails (invite, updates, reminder, replies) on 3 threads.
  ...['Interview invite', 'Updated invitation', 'Reminder: starts in one hour', 'Re: Interview', 'Rescheduled', 'Re: Re: Interview', 'Invite', 'Updated', 'Confirmed', 'Re: Confirmed']
    .map((subject, i) => cara({ category: 'interview', verifyRan: true, verifyGenuine: true, from: 'Samuel Lim <samuel.lim@axionray.com>', fromEmail: 'samuel.lim@axionray.com', subject, threadId: `ax${i % 3}`, date: ist(`2026-11-${10 + i}`) })),
  // Accenture interview through its paradox subdomain, twice.
  ...[1, 2].map((i) => cara({ category: 'interview', verifyRan: true, verifyGenuine: true, from: 'Accenture <recruiting@accenture.paradox.ai>', fromEmail: 'recruiting@accenture.paradox.ai', subject: `Interview ${i}` })),
  // The same NVIDIA rejection three times, and a second NVIDIA job.
  ...[1, 2, 3].map(() => cara({ category: 'rejection', verifyRan: true, verifyGenuine: true, verifyCompany: 'NVIDIA', verifyJobTitle: 'JR2019187 Principal Developer, AI Networking', from: 'NVIDIA HR <nvidia@myworkday.com>', fromEmail: 'nvidia@myworkday.com', subject: 'Thank you from NVIDIA' })),
  cara({ category: 'rejection', verifyRan: true, verifyGenuine: true, verifyCompany: 'NVIDIA', verifyJobTitle: 'JR2015536 Senior Manager, JAX', from: 'NVIDIA HR <nvidia@myworkday.com>', fromEmail: 'nvidia@myworkday.com', subject: 'Thank you from NVIDIA' }),
  // Three more employers rejected her: 5 distinct rejections against 4 applied jobs.
  ...['walmart', 'intel', 'chewy'].map((t) => cara({ category: 'rejection', from: `${t}@myworkday.com`, fromEmail: `${t}@myworkday.com`, subject: `Your ${t} application` })),
  // Mail from before she started with Flashfire (her first job is 2026-11-01):
  // the rejection is her own old application, the offer still counts.
  cara({ category: 'rejection', verifyCompany: 'Globex', verifyJobTitle: 'Analyst', date: ist('2026-10-20') }),
  cara({ category: 'offer', verifyRan: true, verifyGenuine: true, verifyCompany: 'Initech', date: ist('2026-10-25') }),
];

test('pipeline to row: a past range leaves out jobs added after it', async () => {
  await db.collection('dashboardtrackings').insertOne({ email: 'cara@example.com', name: 'Cara Lim', planType: 'executive', status: 'active' });
  await db.collection('maildigests').insertMany(caraMails());
  await db.collection('jobdbs').insertMany([job('cara@example.com', '2026-11-01', 'applied'), job('cara@example.com', '2026-11-02', 'rejected'), job('cara@example.com', '2026-12-01', 'applied')]);
  const f = parseClientMailsQuery({ from: '2026-10-15', to: '2026-11-30', status: 'all', search: 'cara' }, NOW);
  const [row] = (await loadClientMailsOverview(db, f, { now: NOW.getTime() })).rows;
  assert.deepEqual([row.appliedJobs, row.rejected], [2, 2]);
});

test('pipeline to row: repeats collapse, the start guard and the applied cap hold, raw counts ride along', async () => {
  await db.collection('dashboardtrackings').insertOne({ email: 'cara@example.com', name: 'Cara Lim', planType: 'executive', status: 'active' });
  const mails = caraMails();
  await db.collection('maildigests').insertMany(mails);
  await db.collection('jobdbs').insertMany([
    ...['applied', 'applied', 'interviewing', 'rejected'].map((st) => job('cara@example.com', '2026-11-01', st)),
    job('cara@example.com', '2026-12-20', 'applied'), // after the range ends: not in the cap
  ]);
  const f = parseClientMailsQuery({ from: '2026-10-15', to: '2026-11-30', status: 'all', search: 'cara' }, NOW);
  const r = await loadClientMailsOverview(db, f, { now: NOW.getTime() });
  const [row] = r.rows;
  assert.deepEqual(
    {
      interviews: row.interviews, offers: row.offers, useful: row.useful, rejected: row.rejected, rejectedUncapped: row.rejectedUncapped,
      appliedJobs: row.appliedJobs, ignoredBeforeStart: row.ignoredBeforeStart, rawInterviews: row.rawInterviews, rawOffers: row.rawOffers,
      rawUseful: row.rawUseful, rawRejected: row.rawRejected, mails: row.mails,
    },
    {
      interviews: 2, offers: 1, useful: 3, rejected: 4, rejectedUncapped: 5,
      appliedJobs: 4, ignoredBeforeStart: 1, rawInterviews: 12, rawOffers: 1,
      rawUseful: 13, rawRejected: 8, mails: 21,
    }
  );
  assert.deepEqual([r.totals.useful, r.totals.rawUseful, r.totals.rejected, r.totals.rawRejected], [3, 13, 4, 8]);

  // The Mongo pipeline and the pure function agree on the same mails.
  const pure = countOutcomes(mails, { startAt: ist('2026-11-01'), appliedJobs: 4 });
  for (const k of ['interviews', 'assessments', 'offers', 'useful', 'rejected', 'rejectedUncapped', 'ignoredBeforeStart', 'rawUseful', 'rawRejected']) {
    assert.equal(row[k], pure[k], k);
  }
});

test('pipeline to row: a client with no job card keeps every mail, and zero applied jobs caps rejections at zero', async () => {
  await db.collection('dashboardtrackings').insertOne({ email: 'cara@example.com', name: 'Cara Lim', planType: 'executive', status: 'active' });
  await db.collection('maildigests').insertMany(caraMails());
  const r = await loadClientMailsOverview(db, parseClientMailsQuery({ from: '2026-10-15', to: '2026-11-30', status: 'all', search: 'cara' }, NOW), { now: NOW.getTime() });
  const [row] = r.rows;
  assert.deepEqual(
    [row.useful, row.rejected, row.rejectedUncapped, row.appliedJobs, row.ignoredBeforeStart, row.rawRejected, row.mails],
    [3, 0, 6, 0, 0, 8, 21]
  );
});

// -- the auto-reject relay -------------------------------------------------------------------

const fakeDashboard = (status, body) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init: { ...init, body: JSON.parse(init.body) } });
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  return { fetchImpl, calls };
};
const relay = (fetchImpl, o = {}) => relayAutoReject({ baseUrl: 'https://dash.example/', opsKey: 'k1', email: 'asha@example.com', enabled: true, updatedBy: 'admin@x.com', fetchImpl, ...o });

test('relay: one POST to the dashboard with the ops key; the catch-up result comes back', async () => {
  const { fetchImpl, calls } = fakeDashboard(200, { success: true, data: { clientEmail: 'asha@example.com', mailAutoRejectEnabled: true, autoRejectBackfill: 'started' } });
  const r = await relay(fetchImpl);
  assert.deepEqual(r, { status: 200, body: { success: true, clientEmail: 'asha@example.com', autoReject: true, catchUp: 'started' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://dash.example/operations/reminders/auto-reject');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['x-ops-key'], 'k1');
  assert.deepEqual(calls[0].init.body, { clientEmail: 'asha@example.com', enabled: true, updatedBy: 'admin@x.com' });

  const offR = await relay(fakeDashboard(200, { success: true, data: { clientEmail: 'asha@example.com', mailAutoRejectEnabled: false, autoRejectBackfill: null } }).fetchImpl, { enabled: false });
  assert.deepEqual(offR.body, { success: true, clientEmail: 'asha@example.com', autoReject: false, catchUp: null });
});

test('relay: ops key refused, dashboard errors, timeouts and network failures map to clear status codes', async () => {
  assert.equal((await relay(fakeDashboard(401, { message: 'unauthorized' }).fetchImpl)).status, 502);
  const bad = await relay(fakeDashboard(400, { success: false, message: 'enabled must be true or false' }).fetchImpl);
  assert.deepEqual(bad, { status: 400, body: { success: false, error: 'enabled must be true or false' } });
  assert.equal((await relay(fakeDashboard(500, { success: false, message: 'Failed to save the auto-reject setting' }).fetchImpl)).status, 502);
  const timeout = await relay(async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; });
  assert.equal(timeout.status, 504);
  const down = await relay(async () => { throw new Error('ECONNREFUSED'); });
  assert.equal(down.status, 502);
  assert.equal(down.body.success, false);
});
