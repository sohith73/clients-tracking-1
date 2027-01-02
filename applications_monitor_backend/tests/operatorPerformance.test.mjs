// Operators Performance Report: only complete applications count.
// Runs the real pipeline on a mongod from mongodb-memory-server. Made-up data.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

import { appliedDatePatterns, loadPerformance, performancePipeline } from '../utils/operatorPerformance.js';
import { postingKey } from '../utils/autofilledJobs.js';

let mongod;
let jobs;

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  jobs = mongoose.connection.collection('jobs');
});

after(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

const job = (operatorEmail, appliedDate, currentStatus, downloaded) => ({
  operatorEmail,
  appliedDate,
  currentStatus,
  ...(downloaded === undefined ? {} : { downloaded }),
});

test('appliedDatePatterns: one pattern per day, padded or not, no bleed into the next number', () => {
  const patterns = appliedDatePatterns(new Date(2026, 11, 1), new Date(2026, 11, 3, 23, 59));
  assert.equal(patterns.length, 3);
  assert.ok(patterns[0].test('1/12/2026, 9:57:12 am'));
  assert.ok(patterns[0].test('01/12/2026, 9:57:12 am'));
  assert.ok(!patterns[0].test('11/12/2026, 9:57:12 am'));
  assert.ok(!patterns[0].test('1/12/20261'));
});

test('complete and incomplete are counted separately; saved cards are neither', async () => {
  await jobs.deleteMany({});
  await jobs.insertMany([
    // asha: 3 complete, 2 incomplete, 1 saved (never counts)
    job('asha@flashfirehq', '1/12/2026, 9:00:00 am', 'applied', true),
    job('asha@flashfirehq', '1/12/2026, 9:05:00 am', 'Rejected', true),
    job('asha@flashfirehq', '2/12/2026, 10:00:00 am', 'interviewing', true),
    job('asha@flashfirehq', '2/12/2026, 10:05:00 am', 'applied', false),
    job('asha@flashfirehq', '2/12/2026, 10:06:00 am', 'applied'),
    job('asha@flashfirehq', '2/12/2026, 10:07:00 am', 'saved', true),
    // ravi: only incomplete work
    job('ravi@flashfirehq', '1/12/2026, 11:00:00 am', 'offer', false),
    // outside the range and not an operator in scope
    job('asha@flashfirehq', '4/12/2026, 9:00:00 am', 'applied', true),
    job('other@flashfirehq', '1/12/2026, 9:00:00 am', 'applied', true),
  ]);

  const rows = await jobs
    .aggregate(
      performancePipeline({
        operatorEmails: ['asha@flashfirehq', 'ravi@flashfirehq'],
        datePatterns: appliedDatePatterns(new Date(2026, 11, 1), new Date(2026, 11, 2, 23, 59)),
      }),
    )
    .toArray();

  const byEmail = Object.fromEntries(rows.map((r) => [r.operatorEmail, [r.completedCount, r.incompleteCount]]));
  // [complete, incomplete]; the saved card is neither.
  assert.deepEqual(byEmail, { 'asha@flashfirehq': [3, 2], 'ravi@flashfirehq': [0, 1] });
});

test('postingKey: a posting, its form and its thank-you page are one job; a bare website is none', () => {
  const same = (a, b) => assert.equal(postingKey(a), postingKey(b));
  same('https://boards.greenhouse.io/acme/jobs/123?gh_src=x', 'https://boards.greenhouse.io/acme/jobs/123/confirmation');
  same('https://jobs.lever.co/acme/0f-1/', 'https://jobs.lever.co/acme/0f-1/thanks');
  same('https://jobs.ashbyhq.com/acme/0f-1', 'https://jobs.ashbyhq.com/acme/0f-1/application?utm_source=li');
  // A company called "Applied" keeps its name in the key.
  assert.notEqual(postingKey('https://jobs.lever.co/applied/1/thanks'), postingKey('https://jobs.lever.co/applied/2/thanks'));
  assert.notEqual(postingKey('https://acme.com/careers?gh_jid=1'), postingKey('https://acme.com/careers?gh_jid=2'));
  for (const bad of ['https://www.google.com', 'https://acme.com/thank-you', 'www.google.com', 'mailto:a@b.c', '', null]) assert.equal(postingKey(bad), '');
});

test('loadPerformance: a job applied to with the extension is complete without a download', async () => {
  const db = mongoose.connection.db;
  const card = (over) => ({
    operatorEmail: 'asha@flashfirehq', userID: 'C1@example.com', currentStatus: 'applied by Asha', downloaded: false,
    appliedDate: '29/12/2026, 11:30:00 pm', joblink: '', companyName: 'unknown', jobTitle: 'x', ...over,
  });
  const app = (over) => ({
    clientEmail: 'c1@example.com', entryId: String(Math.random()), operatorEmail: 'asha@flashfirehq', url: '', company: '', jobTitle: '',
    source: 'autofill', appliedAt: new Date('2026-12-29T17:55:00Z'), ...over,
  });
  const longTitle = 'Senior Software Engineer, Payments Platform and Risk Infrastructure';
  await db.collection('jobdbs').insertMany([
    card({ downloaded: true }), // complete already
    card({ joblink: 'https://jobs.lever.co/acme/a1?lever-source=LinkedIn' }), // same link
    card({ joblink: 'https://jobright.ai/jobs/info/9', companyName: 'Globex, Inc.', jobTitle: 'Data Engineer' }), // same company and title
    card({ companyName: 'Initech', jobTitle: longTitle.slice(0, 50) }), // the card's title was cut
    card({ downloaded: true, joblink: 'https://jobs.lever.co/acme/b2' }), // downloaded AND autofilled: counted once
    // Still incomplete:
    card({ companyName: 'Globex', jobTitle: 'Data Analyst' }), // another job at that company
    card({ userID: 'c2@example.com', joblink: 'https://jobs.lever.co/acme/a1' }), // another client
    card({ joblink: 'https://jobs.lever.co/acme/old' }), // the extension applied weeks earlier
    card({ operatorEmail: 'ravi@flashfirehq' }), // never autofilled
    card({ currentStatus: 'saved', joblink: 'https://jobs.lever.co/acme/a1' }), // not applied: never counts
  ]);
  await db.collection('speedyapplyapplications').insertMany([
    app({ url: 'https://jobs.lever.co/acme/a1/thanks' }),
    app({ url: 'https://careers.globex.com/thank-you', company: 'Globex', jobTitle: 'Data Engineer' }),
    app({ url: 'https://initech.com/apply/7', company: 'Initech', jobTitle: longTitle }),
    app({ url: 'https://jobs.lever.co/acme/b2/thanks' }),
    app({ url: 'https://jobs.lever.co/acme/old/thanks', appliedAt: new Date('2026-12-10T10:00:00Z') }),
  ]);

  const query = { operatorEmails: ['asha@flashfirehq', 'ravi@flashfirehq'], datePatterns: appliedDatePatterns(new Date(2026, 11, 28), new Date(2027, 0, 1)) };
  const counts = (rows) => Object.fromEntries(rows.map((r) => [r.operatorEmail, [r.completedCount, r.incompleteCount]]));
  assert.deepEqual(counts(await loadPerformance(db, query)), { 'asha@flashfirehq': [5, 3], 'ravi@flashfirehq': [0, 1] });

  // No extension log at all: the numbers are the download counts, as before.
  await db.collection('speedyapplyapplications').deleteMany({});
  assert.deepEqual(counts(await loadPerformance(db, query)), { 'asha@flashfirehq': [2, 6], 'ravi@flashfirehq': [0, 1] });
});
