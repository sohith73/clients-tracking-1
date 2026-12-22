// Operators Performance > Interviews: matching an interview to the job and the
// operator who applied. Pure rules first, then the real pipelines on a mongod
// from mongodb-memory-server. All names and data are made up.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

import {
  parseInterviewQuery,
  companyMatch,
  titleScore,
  applierOf,
  buildInterviewReport,
  loadInterviewReport,
  parseLeftBody,
  setOperatorLeft,
  LEFT_COLLECTION,
} from '../utils/interviewPerformance.js';
import { makeOperatorResolver } from '../utils/operatorWorkTime.js';

const OPS = [
  { name: 'Asha', email: 'asha@flashfirehq', role: 'operations' },
  { name: 'Ravi', email: 'ravi@flashfirehq', role: 'operations' },
];

// -- query ------------------------------------------------------------------

test('query: defaults to this month, rejects bad and oversized ranges', () => {
  const now = new Date('2026-12-22T06:00:00Z');
  const d = parseInterviewQuery({}, now);
  assert.equal(d.from, '2026-12-01');
  assert.equal(d.to, '2026-12-22');
  assert.equal(d.start.toISOString(), '2026-11-30T18:30:00.000Z'); // IST midnight
  assert.equal(d.end.toISOString(), '2026-12-22T18:30:00.000Z');
  assert.ok(parseInterviewQuery({ from: '2026-02-30' }, now).error);
  assert.ok(parseInterviewQuery({ from: '2026-12-10', to: '2026-12-09' }, now).error);
  assert.ok(parseInterviewQuery({ from: '2026-12-01', to: '2026-12-23' }, now).error);
  assert.ok(parseInterviewQuery({ from: '2026-01-01', to: '2026-12-01' }, now).error);
});

// -- rules ------------------------------------------------------------------

test('company match: exact, partial with a length floor, or none', () => {
  assert.equal(companyMatch('acme', 'acme'), 'exact');
  assert.equal(companyMatch('amazon', 'amazonwebservices'), 'partial');
  assert.equal(companyMatch('go', 'google'), null);
  assert.equal(companyMatch('acme', 'globex'), null);
  assert.equal(companyMatch('', 'acme'), null);
});

test('title score: share of interview title words found in the job title', () => {
  assert.equal(titleScore('Senior Data Engineer', 'Data Engineer, Senior (R123)'), 1);
  assert.equal(titleScore('Data Engineer', 'Data Analyst'), 0.5);
  assert.equal(titleScore('', 'Anything'), 0);
});

test('applier: operatorEmail first, the timeline when it is the placeholder', () => {
  const resolve = makeOperatorResolver(OPS);
  assert.equal(applierOf({ operatorEmail: 'Ravi@flashfirehq' }, resolve).name, 'Ravi');
  assert.equal(applierOf({ operatorEmail: 'user@flashfirehq', timeline: ['Applied by asha'] }, resolve).name, 'Asha');
  assert.equal(applierOf({ operatorEmail: 'user@flashfirehq', timeline: ['Added'] }, resolve), null);
});

test('report: best job wins, unmatched interviews stay listed, operators rolled up', () => {
  const report = buildInterviewReport({
    operations: OPS,
    clients: [{ email: 'c1@example.com', name: 'Priya N' }],
    interviews: [
      { clientEmail: 'c1@example.com', employer: 'acme', company: 'Acme Inc', title: 'Data Engineer', firstAt: new Date('2026-12-05T10:00:00Z'), lastAt: new Date('2026-12-06T10:00:00Z'), mails: 3 },
      { clientEmail: 'c1@example.com', employer: 'globex', company: 'Globex', title: 'Analyst', firstAt: new Date('2026-12-07T10:00:00Z'), lastAt: new Date('2026-12-07T10:00:00Z'), mails: 1 },
      { clientEmail: 'c2@example.com', employer: 'initech', company: 'Initech', title: '', firstAt: new Date('2026-12-08T10:00:00Z'), lastAt: new Date('2026-12-08T10:00:00Z'), mails: 1 },
    ],
    jobs: [
      // two jobs at Acme: the Data Engineer one is the better title match
      { userID: 'c1@example.com', companyName: 'ACME, Inc.', jobTitle: 'Product Manager', currentStatus: 'applied', operatorEmail: 'asha@flashfirehq' },
      { userID: 'c1@example.com', companyName: 'Acme', jobTitle: 'Senior Data Engineer', currentStatus: 'interviewing', operatorEmail: 'ravi@flashfirehq', appliedDate: '1/12/2026, 9:00:00 am' },
      // saved cards never match
      { userID: 'c1@example.com', companyName: 'Globex', jobTitle: 'Analyst', currentStatus: 'saved', operatorEmail: 'asha@flashfirehq' },
      { userID: 'c2@example.com', companyName: 'Initech LLC', jobTitle: 'QA', currentStatus: 'applied', operatorEmail: 'user@flashfirehq', timeline: ['Applied by asha'] },
    ],
  });

  assert.deepEqual(report.totals, { interviews: 3, clients: 2, attributed: 2, unattributed: 1, applied: 0 });
  const [initech, globex, acme] = report.rows; // newest first
  assert.equal(acme.appliedBy.name, 'Ravi');
  assert.equal(acme.jobTitle, 'Senior Data Engineer');
  assert.equal(acme.otherJobsAtCompany, 1);
  assert.equal(acme.clientName, 'Priya N');
  assert.equal(globex.appliedBy, null);
  assert.equal(globex.match, null);
  assert.equal(initech.appliedBy.name, 'Asha');
  assert.equal(initech.clientName, 'c2');
  assert.deepEqual(
    report.operators.map((o) => [o.name, o.interviews, o.applied, o.rate]),
    [['Asha', 1, 0, null], ['Ravi', 1, 0, null]],
  );
});

test('operators: everyone listed with zero, rate per application, left marks, unknown appliers merged', () => {
  const ops = [...OPS, { name: 'Meera', email: 'meera@flashfirehq', role: 'operations' }, { name: 'Boss', email: 'boss@flashfirehq', role: 'admin' }];
  const iv = (clientEmail, employer, day) => ({ clientEmail, employer, company: employer, title: '', firstAt: new Date(`2026-12-${day}T10:00:00Z`), lastAt: new Date(`2026-12-${day}T10:00:00Z`), mails: 1 });
  const report = buildInterviewReport({
    operations: ops,
    interviews: [iv('c1@example.com', 'acme', '05'), iv('c1@example.com', 'globex', '06'), iv('c2@example.com', 'hooli', '07'), iv('c2@example.com', 'initech', '08')],
    jobs: [
      { userID: 'c1@example.com', companyName: 'Acme', currentStatus: 'applied', operatorEmail: 'asha@flashfirehq' },
      { userID: 'c1@example.com', companyName: 'Globex', currentStatus: 'applied', operatorEmail: 'asha@flashfirehq' },
      // Sathya is no longer in operations: once by email, once by timeline name. One person.
      { userID: 'c2@example.com', companyName: 'Hooli', currentStatus: 'applied', operatorEmail: 'Sathya@flashfirehq' },
      { userID: 'c2@example.com', companyName: 'Initech', currentStatus: 'applied', operatorEmail: 'user@flashfirehq', timeline: ['Applied by Sathya'] },
    ],
    applied: { 'asha@flashfirehq': 400, 'ravi@flashfirehq': 250, 'sathya@flashfirehq': 100 },
    leftMarks: [{ key: 'name:sathya', leftAt: new Date('2026-12-10T00:00:00Z') }],
  });
  assert.deepEqual(
    report.operators.map((o) => [o.key, o.interviews, o.applied, o.rate, o.left]),
    [
      ['name:sathya', 2, 100, 0.02, true],
      ['asha@flashfirehq', 2, 400, 0.005, false],
      ['ravi@flashfirehq', 0, 250, 0, false],
      ['meera@flashfirehq', 0, 0, null, false],
    ],
  );
  const sathya = report.operators[0];
  assert.equal(sathya.name, 'Sathya');
  assert.equal(sathya.email, 'sathya@flashfirehq');
  assert.equal(sathya.known, false);
  assert.ok(!report.operators.some((o) => o.key === 'boss@flashfirehq'), 'admins with nothing applied stay out');
  assert.equal(report.totals.applied, 750);
});

test('left body: key must look like an operator key, left must be a boolean', () => {
  assert.deepEqual(parseLeftBody({ key: ' Asha@FlashfireHQ ', name: 'Asha', left: true }), { key: 'asha@flashfirehq', name: 'Asha', left: true });
  assert.deepEqual(parseLeftBody({ key: 'name:sathya', left: false }), { key: 'name:sathya', name: '', left: false });
  assert.ok(parseLeftBody({ key: 'asha@flashfirehq', left: 'yes' }).error);
  assert.ok(parseLeftBody({ key: '', left: true }).error);
  assert.ok(parseLeftBody({ key: '$where', left: true }).error);
  assert.ok(parseLeftBody({ key: { $ne: null }, left: true }).error);
});

// -- real pipelines ---------------------------------------------------------

let mongod;
before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
after(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

test('loader: verified interview mails, deduped per employer, matched to the applier', async () => {
  const db = mongoose.connection.db;
  await db.collection('operations').insertMany(OPS.map((o) => ({ ...o })));
  await db.collection('dashboardtrackings').insertOne({ email: 'c1@example.com', name: 'Priya N' });
  const mail = (o) => ({ ownerEmail: 'C1@example.com', category: 'interview', verifyGenuine: true, fromEmail: 'talent@acme.com', from: 'Acme Talent', ...o });
  await db.collection('maildigests').insertMany([
    mail({ date: new Date('2026-12-05T05:00:00Z'), verifyCompany: 'Acme Inc', verifyJobTitle: 'Data Engineer' }),
    mail({ date: new Date('2026-12-06T05:00:00Z'), verifyCompany: 'Acme', verifyJobTitle: 'Data Engineer' }), // same interview, reminder
    mail({ date: new Date('2026-12-06T06:00:00Z'), verifyCompany: 'Globex', verifyGenuine: false }), // verifier threw it out
    mail({ date: new Date('2026-12-06T07:00:00Z'), verifyCompany: 'Initech', category: 'rejection' }), // not an interview
    mail({ date: new Date('2026-11-20T05:00:00Z'), verifyCompany: 'Hooli' }), // outside the range
  ]);
  await db.collection('jobdbs').insertMany([
    { userID: 'c1@example.com', companyName: 'Acme', jobTitle: 'Data Engineer', currentStatus: 'applied', operatorEmail: 'ravi@flashfirehq', appliedDate: '1/12/2026, 9:00:00 am', timeline: ['Added', 'Applied by ravi'], jobDescription: 'long text' },
  ]);

  const parsed = parseInterviewQuery({ from: '2026-12-01', to: '2026-12-21' }, new Date('2026-12-22T06:00:00Z'));
  const report = await loadInterviewReport(db, parsed);
  assert.equal(report.totals.interviews, 1);
  const [row] = report.rows;
  assert.equal(row.clientEmail, 'c1@example.com');
  assert.equal(row.clientName, 'Priya N');
  assert.equal(row.mails, 2);
  assert.equal(row.match, 'exact');
  assert.equal(row.appliedBy.name, 'Ravi');
  assert.deepEqual(report.operators.map((o) => [o.name, o.interviews]), [['Ravi', 1], ['Asha', 0]]);
});

test('loader: complete applications in the range per operator, and left marks round trip', async () => {
  const db = mongoose.connection.db;
  await db.collection('jobdbs').insertMany([
    { userID: 'c9@example.com', companyName: 'X', currentStatus: 'applied', downloaded: true, operatorEmail: 'asha@flashfirehq', appliedDate: '3/12/2026, 10:00:00 am' },
    { userID: 'c9@example.com', companyName: 'Y', currentStatus: 'rejected', downloaded: true, operatorEmail: 'asha@flashfirehq', appliedDate: '21/12/2026, 10:00:00 am' },
    { userID: 'c9@example.com', companyName: 'Z', currentStatus: 'applied', downloaded: false, operatorEmail: 'asha@flashfirehq', appliedDate: '4/12/2026, 10:00:00 am' }, // incomplete
    { userID: 'c9@example.com', companyName: 'W', currentStatus: 'applied', downloaded: true, operatorEmail: 'asha@flashfirehq', appliedDate: '30/11/2026, 10:00:00 am' }, // before the range
  ]);
  const t0 = new Date('2026-12-15T09:00:00Z');
  assert.deepEqual(await setOperatorLeft(db, { key: 'asha@flashfirehq', name: 'Asha', left: true }, 'boss@flashfirehq', t0), { key: 'asha@flashfirehq', left: true, leftAt: t0 });
  // marking again keeps the first date
  const again = await setOperatorLeft(db, { key: 'asha@flashfirehq', name: 'Asha', left: true }, 'boss@flashfirehq', new Date('2026-12-16T09:00:00Z'));
  assert.equal(again.leftAt.toISOString(), t0.toISOString());
  assert.equal(await db.collection(LEFT_COLLECTION).countDocuments(), 1);

  const parsed = parseInterviewQuery({ from: '2026-12-01', to: '2026-12-21' }, new Date('2026-12-22T06:00:00Z'));
  let report = await loadInterviewReport(db, parsed);
  const asha = report.operators.find((o) => o.key === 'asha@flashfirehq');
  assert.equal(asha.applied, 2);
  assert.equal(asha.left, true);
  assert.equal(new Date(asha.leftAt).toISOString(), t0.toISOString());
  // Ravi's one job (from the test above) was never downloaded: incomplete, so 0.
  const ravi = report.operators.find((o) => o.key === 'ravi@flashfirehq');
  assert.deepEqual([ravi.interviews, ravi.applied, ravi.rate], [1, 0, null]);

  await setOperatorLeft(db, { key: 'asha@flashfirehq', name: 'Asha', left: false }, 'boss@flashfirehq');
  report = await loadInterviewReport(db, parsed);
  assert.equal(report.operators.find((o) => o.key === 'asha@flashfirehq').left, false);
  assert.equal(await db.collection(LEFT_COLLECTION).countDocuments(), 0);
});
