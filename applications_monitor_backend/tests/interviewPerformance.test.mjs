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
} from '../utils/interviewPerformance.js';
import { makeOperatorResolver } from '../utils/operatorWorkTime.js';

const OPS = [
  { name: 'Asha', email: 'asha@flashfirehq' },
  { name: 'Ravi', email: 'ravi@flashfirehq' },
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

  assert.deepEqual(report.totals, { interviews: 3, clients: 2, attributed: 2, unattributed: 1 });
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
    report.operators.map((o) => [o.name, o.interviews, o.clients]),
    [['Asha', 1, 1], ['Ravi', 1, 1]],
  );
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
  assert.deepEqual(report.operators.map((o) => [o.name, o.interviews]), [['Ravi', 1]]);
});
