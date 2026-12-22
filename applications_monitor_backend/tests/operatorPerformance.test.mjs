// Operators Performance Report: only complete applications count.
// Runs the real pipeline on a mongod from mongodb-memory-server. Made-up data.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

import { appliedDatePatterns, performancePipeline } from '../utils/operatorPerformance.js';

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
