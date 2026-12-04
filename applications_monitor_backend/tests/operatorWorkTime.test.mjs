// Operators Performance > Work time: the session maths, and the endpoint on a
// real mongod from mongodb-memory-server. All names and data are made up.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import express from 'express';

import {
  WORK_TIME_DEFAULTS,
  MAX_RANGE_DAYS,
  parseAppliedDateMs,
  appliedDayPatterns,
  applierFromTimeline,
  makeOperatorResolver,
  buildSessions,
  countBurstApplies,
  computeWorkTime,
  parseWorkTimeQuery,
  isCountedStatus,
  workDayOf,
  inDayWindow,
  parseDayWindow,
  createWorkTimeHandler,
  classifyApplyTiming,
  summarizeTiming,
} from '../utils/operatorWorkTime.js';

const MIN = 60 * 1000;
/** Epoch ms for an IST wall-clock time, e.g. ist('2026-12-01', '09:57'). */
const ist = (day, hhmm, ss = 0) => Date.parse(`${day}T${hhmm}:${String(ss).padStart(2, '0')}+05:30`);
/** The string UpdateChanges writes into appliedDate for that instant. */
const appliedString = (ms) => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

const OPS = [
  { name: 'Asha', email: 'asha@flashfirehq' },
  { name: 'ravi', email: 'ravi@flashfirehq' },
];
const resolve = makeOperatorResolver(OPS);
const act = (name, at, client = 'c1@example.com', counted = true) => ({ person: resolve(name), at, client, counted });
const rowFor = (report, day, name) => report.days.find((d) => d.date === day).rows.find((r) => r.name === name);

// -- parsing ------------------------------------------------------------------

test('appliedDate: day-first en-IN, including 12 am and 12 pm', () => {
  assert.equal(parseAppliedDateMs('1/12/2026, 9:57:12 am'), ist('2026-12-01', '09:57', 12));
  assert.equal(parseAppliedDateMs('01/12/2026, 10:34:00 pm'), ist('2026-12-01', '22:34'));
  assert.equal(parseAppliedDateMs('2/12/2026, 12:05:00 am'), ist('2026-12-02', '00:05'));
  assert.equal(parseAppliedDateMs('2/12/2026, 12:05:00 pm'), ist('2026-12-02', '12:05'));
  // Round trip with the exact writer the dashboard uses.
  const t = ist('2026-12-01', '13:15', 42);
  assert.equal(parseAppliedDateMs(appliedString(t)), t);
  assert.equal(parseAppliedDateMs('2026-12-01T08:00:00.000Z'), Date.parse('2026-12-01T08:00:00.000Z'));
  for (const bad of ['', null, 'yesterday', '31/11/2026, 1:00:00 pm', '1/13/2026, 1:00:00 pm', '1/12/2026, 13:00:00 pm']) {
    assert.equal(parseAppliedDateMs(bad), null, String(bad));
  }
});

test('day patterns match padded and unpadded forms, never a neighbouring day', () => {
  const pats = appliedDayPatterns(['2026-12-01']);
  const hit = (s) => pats.some((p) => p.test(s));
  assert.ok(hit('1/12/2026, 9:57:12 am'));
  assert.ok(hit('01/12/2026, 9:57:12 am'));
  assert.ok(!hit('11/12/2026, 9:57:12 am'));
  assert.ok(!hit('1/1/2026, 9:57:12 am'));
  assert.ok(!hit('21/12/2026, 9:57:12 am'));
  // Every pattern has a literal prefix, or Mongo scans the whole index.
  for (const p of pats) assert.match(p.source, /^\^\d/);
});

// -- attribution ----------------------------------------------------------------

test('the applier is the first "applied by" entry, not whoever touched the card last', () => {
  assert.equal(applierFromTimeline(['Added', 'saved', 'applied by Asha', 'interviewing by user']), 'Asha');
  assert.equal(applierFromTimeline(['Added', 'Applied by ravi ', 'applied by Asha']), 'ravi');
  assert.equal(applierFromTimeline(['Added', 'saved']), '');
  assert.equal(applierFromTimeline(null), '');
});

test('name variants merge into one person; unknown names keep their own row', () => {
  const a = resolve('Asha');
  assert.equal(resolve('asha'), a);
  assert.equal(resolve('ASHA'), a);
  assert.equal(resolve('asha@flashfirehq'), a);
  assert.equal(a.name, 'Asha');
  assert.equal(resolve('Ravi').name, 'Ravi', 'display name is capitalised even when stored lowercase');
  assert.deepEqual(resolve('Meera'), { key: 'name:meera', name: 'Meera', email: null, known: false, other: false });
  assert.equal(resolve('user').other, true, 'the client moving their own card is not operator work');
  assert.equal(resolve('').other, true);
});

test('counted statuses follow the Applications view', () => {
  for (const s of ['applied by Asha', 'interviewing by user', 'rejected by Mail', 'offer by user']) assert.ok(isCountedStatus(s), s);
  for (const s of ['deleted by Asha', 'removed by ravi', 'saved', '']) assert.ok(!isCountedStatus(s), s);
});

// -- sessions -------------------------------------------------------------------

test('a gap over 15 min starts a new session; 15 min exactly does not', () => {
  const t0 = ist('2026-12-01', '10:00');
  const s = buildSessions([t0, t0 + 15 * MIN, t0 + 15 * MIN + 16 * MIN]);
  assert.equal(s.length, 2);
  assert.deepEqual(s.map((x) => x.applies), [2, 1]);
});

test('each session is credited the handling time, so a lone apply is 2 min, not zero', () => {
  const t0 = ist('2026-12-01', '10:00');
  const [s] = buildSessions([t0]);
  assert.equal(s.endAt - s.startAt, WORK_TIME_DEFAULTS.handlingMin * MIN);
});

test('active hours leave out breaks; span does not', () => {
  // 10:00-11:00 every 3 min, lunch, 12:00-13:00 every 3 min.
  const times = [];
  for (let m = 0; m <= 60; m += 3) times.push(ist('2026-12-01', '10:00') + m * MIN);
  for (let m = 0; m <= 60; m += 3) times.push(ist('2026-12-01', '12:00') + m * MIN);
  const r = computeWorkTime(times.map((t) => act('Asha', t)), { from: '2026-12-01', to: '2026-12-01' });
  const row = rowFor(r, '2026-12-01', 'Asha');
  assert.equal(row.applications, 42);
  assert.equal(row.sessionCount, 2);
  assert.equal(row.activeHours, round2((2 * 62) / 60));
  assert.equal(row.spanHours, round2(182 / 60));
  assert.equal(row.breakHours, round2(58 / 60));
  assert.equal(row.minutesPerApp, round1(124 / 42));
  assert.equal(row.medianGapMin, 3);
  assert.equal(row.peakHour, 10);
});

const round1 = (x) => Math.round(x * 10) / 10;
const round2 = (x) => Math.round(x * 100) / 100;

// -- midnight and shifts -------------------------------------------------------

test('a shift past midnight is one row on the day it started', () => {
  // 12:42 pm to 2:29 am next morning, applies every 10 min.
  const start = ist('2026-12-01', '12:42');
  const end = ist('2026-12-02', '02:29');
  const times = [];
  for (let t = start; t < end; t += 10 * MIN) times.push(t);
  times.push(end);
  const r = computeWorkTime(times.map((t) => act('Asha', t)), { from: '2026-12-01', to: '2026-12-02' });
  const row = rowFor(r, '2026-12-01', 'Asha');
  assert.equal(row.applications, times.length);
  assert.equal(row.firstAt, new Date(start).toISOString());
  assert.equal(row.lastAt, new Date(end).toISOString());
  assert.ok(row.flags.some((f) => f.kind === 'past-midnight'));
  assert.equal(r.days[1].rows.length, 0, 'nothing leaks into the next day');
});

test('default day is 8 am to 3 am: 00:10 belongs to the evening before, 08:30 to the new day', () => {
  assert.equal(workDayOf(ist('2026-12-02', '00:10')), '2026-12-01');
  assert.equal(workDayOf(ist('2026-12-02', '07:59')), '2026-12-01');
  assert.equal(workDayOf(ist('2026-12-02', '08:00')), '2026-12-02');
  const r = computeWorkTime(
    [act('Asha', ist('2026-12-02', '00:10')), act('Asha', ist('2026-12-02', '00:14')), act('ravi', ist('2026-12-02', '08:30'))],
    { from: '2026-12-01', to: '2026-12-02' },
  );
  assert.equal(rowFor(r, '2026-12-01', 'Asha').applications, 2);
  assert.equal(rowFor(r, '2026-12-02', 'Ravi').applications, 1);
});

test('applies between 3 am and 8 am fall outside the default window and are not counted', () => {
  assert.equal(inDayWindow(ist('2026-12-02', '02:59')), true);
  assert.equal(inDayWindow(ist('2026-12-02', '03:00')), false);
  assert.equal(inDayWindow(ist('2026-12-02', '07:59')), false);
  assert.equal(inDayWindow(ist('2026-12-02', '08:00')), true);
  const r = computeWorkTime(
    [
      act('Asha', ist('2026-12-02', '02:50')),
      act('Asha', ist('2026-12-02', '03:05')), // outside
      act('Asha', ist('2026-12-02', '05:00')), // outside
      act('user', ist('2026-12-02', '06:00')), // outside, Others too
      act('Asha', ist('2026-12-02', '09:00')),
    ],
    { from: '2026-12-01', to: '2026-12-02' },
  );
  assert.equal(rowFor(r, '2026-12-01', 'Asha').applications, 1);
  assert.equal(rowFor(r, '2026-12-02', 'Asha').applications, 1);
  assert.equal(r.days[0].others.applications + r.days[1].others.applications, 0);
  assert.deepEqual(r.method.dayWindow, { start: '08:00', end: '03:00', hours: 19, overnight: true });
});

test('a custom window: 5 am to 5 am is a full day, and a daytime window drops the evening', () => {
  assert.deepEqual(parseDayWindow('05:00', '05:00'), { dayStartMin: 300, dayWindowMin: 1440 });
  assert.deepEqual(parseDayWindow('09:30', '18:00'), { dayStartMin: 570, dayWindowMin: 510 });
  for (const bad of [['8:00', '03:00'], ['08:00', '24:00'], ['08:60', '03:00'], ['x', 'y']]) {
    assert.equal(parseDayWindow(...bad), null, bad.join('-'));
  }
  const fullDay = { ...WORK_TIME_DEFAULTS, ...parseDayWindow('05:00', '05:00') };
  assert.equal(workDayOf(ist('2026-12-02', '04:59'), fullDay), '2026-12-01');
  assert.equal(inDayWindow(ist('2026-12-02', '04:59'), fullDay), true);
  const office = { ...WORK_TIME_DEFAULTS, ...parseDayWindow('09:30', '18:00') };
  const r = computeWorkTime(
    [act('Asha', ist('2026-12-01', '10:00')), act('Asha', ist('2026-12-01', '19:00'))],
    { from: '2026-12-01', to: '2026-12-01' },
    office,
  );
  assert.equal(rowFor(r, '2026-12-01', 'Asha').applications, 1);
  assert.equal(r.method.dayWindow.overnight, false);
});

test('a shift that started the day before the range is left out, not cut in half', () => {
  const times = [ist('2026-11-30', '21:00'), ist('2026-11-30', '23:30'), ist('2026-12-01', '01:00'), ist('2026-12-01', '03:00')];
  const r = computeWorkTime(times.map((t) => act('Asha', t)), { from: '2026-12-01', to: '2026-12-01' });
  assert.equal(r.days[0].rows.length, 0);
});

test('two shifts on one day: span counts each shift, not the hours between them', () => {
  const times = [ist('2026-12-01', '09:00'), ist('2026-12-01', '09:10'), ist('2026-12-01', '19:00'), ist('2026-12-01', '19:10')];
  const r = computeWorkTime(times.map((t) => act('Asha', t)), { from: '2026-12-01', to: '2026-12-01' });
  const row = rowFor(r, '2026-12-01', 'Asha');
  assert.equal(row.shifts, 2);
  assert.equal(row.spanHours, round2(24 / 60));
  assert.ok(row.flags.some((f) => f.kind === 'shifts' && f.count === 2));
});

// -- outliers -------------------------------------------------------------------

test('a run of 5+ applies under 10 s apart is flagged as burst marking', () => {
  const t0 = ist('2026-12-01', '10:00');
  const burst = [0, 3, 6, 9, 12, 15].map((s) => t0 + s * 1000);
  assert.equal(countBurstApplies(burst), 6);
  assert.equal(countBurstApplies(burst.slice(0, 4)), 0, 'four quick applies is not a batch');
  assert.equal(countBurstApplies([t0, t0 + 3000, t0 + 6000, t0 + 9000, t0 + 60000, t0 + 63000]), 0);
  const r = computeWorkTime(burst.map((t) => act('Asha', t)), { from: '2026-12-01', to: '2026-12-01' });
  assert.deepEqual(rowFor(r, '2026-12-01', 'Asha').flags.find((f) => f.kind === 'bursts'), { kind: 'bursts', count: 6 });
});

test('one apply an hour away from everything else is flagged as lone', () => {
  const times = [ist('2026-12-01', '10:00'), ist('2026-12-01', '10:03'), ist('2026-12-01', '10:06'), ist('2026-12-01', '13:30')];
  const r = computeWorkTime(times.map((t) => act('Asha', t)), { from: '2026-12-01', to: '2026-12-01' });
  const row = rowFor(r, '2026-12-01', 'Asha');
  assert.equal(row.loneApplies, 1);
  assert.equal(row.sessionCount, 2);
});

test('deleted cards add time but not applications; client self-applies go to Others', () => {
  const t0 = ist('2026-12-01', '10:00');
  const r = computeWorkTime(
    [act('Asha', t0), act('Asha', t0 + 2 * MIN, 'c1@example.com', false), act('user', t0, 'c9@example.com'), act('Ravi', t0, 'c2@example.com')],
    { from: '2026-12-01', to: '2026-12-01' },
  );
  const row = rowFor(r, '2026-12-01', 'Asha');
  assert.deepEqual([row.applications, row.applyClicks, row.deletedAfterApply], [1, 2, 1]);
  assert.equal(row.activeHours, round2(4 / 60));
  assert.deepEqual(r.days[0].others, { applications: 1, clients: 1 });
  assert.equal(r.days[0].totals.clients, 3);
  assert.equal(r.days[0].totals.applications, 2);
  assert.equal(r.days[0].totals.applicationsWithOthers, 3);
});

test('range summary: totals and per-day averages across days worked', () => {
  const acts = [];
  for (const day of ['2026-12-01', '2026-12-02']) for (let m = 0; m < 30; m += 3) acts.push(act('Asha', ist(day, '10:00') + m * MIN));
  acts.push(act('Ravi', ist('2026-12-02', '11:00')));
  const r = computeWorkTime(acts, { from: '2026-12-01', to: '2026-12-02' });
  const asha = r.summary.find((s) => s.name === 'Asha');
  assert.equal(asha.daysWorked, 2);
  assert.equal(asha.applications, 20);
  assert.equal(asha.avgApplicationsPerDay, 10);
  assert.equal(r.summary.find((s) => s.name === 'Ravi').daysWorked, 1);
});

// -- application timing --------------------------------------------------------

/** An apply with opsTiming stamps, as minutes before the apply. */
const timed = (name, at, { openedMinBefore = null, downloadedMinBefore = null, company = 'Acme', title = 'Analyst' } = {}) => ({
  ...act(name, at),
  openedAt: openedMinBefore == null ? null : new Date(at - openedMinBefore * MIN),
  downloadedAt: downloadedMinBefore == null ? null : new Date(at - downloadedMinBefore * MIN),
  company,
  title,
});

test('timing: up to 60 min is measured, over is long, no stamps is no-start', () => {
  const at = ist('2026-12-01', '10:00');
  assert.deepEqual(classifyApplyTiming({ at, downloadedAt: at - 4 * MIN }), { tookMin: 4, status: 'measured' });
  assert.deepEqual(classifyApplyTiming({ at, downloadedAt: at - 60 * MIN }), { tookMin: 60, status: 'measured' });
  assert.equal(classifyApplyTiming({ at, openedAt: at - 61 * MIN }).status, 'long');
  assert.deepEqual(classifyApplyTiming({ at }), { tookMin: null, status: 'no-start' });
  assert.deepEqual(classifyApplyTiming({ at, openedAt: null, downloadedAt: null }), { tookMin: null, status: 'no-start' });
});

test('timing: a start after the apply counts as no start', () => {
  const at = ist('2026-12-01', '10:00');
  assert.equal(classifyApplyTiming({ at, openedAt: at + 5 * MIN }).status, 'no-start');
  assert.equal(classifyApplyTiming({ at, downloadedAt: at + 2000 }).status, 'no-start');
  // appliedDate has whole seconds, so a download inside the same second is fine.
  assert.deepEqual(classifyApplyTiming({ at, downloadedAt: at + 400 }), { tookMin: 0, status: 'measured' });
});

test('timing: the resume download is preferred over the first card open', () => {
  const at = ist('2026-12-01', '10:00');
  assert.equal(classifyApplyTiming({ at, openedAt: at - 50 * MIN, downloadedAt: at - 3 * MIN }).tookMin, 3);
  // Open alone is the fallback.
  assert.equal(classifyApplyTiming({ at, openedAt: at - 7 * MIN }).tookMin, 7);
  // A download after the apply is not used, even when the open was before.
  assert.equal(classifyApplyTiming({ at, openedAt: at - 7 * MIN, downloadedAt: at + 5 * MIN }).status, 'no-start');
});

test('timing: day row summary and the per-apply list for a single day', () => {
  const t0 = ist('2026-12-01', '10:00');
  const acts = [
    timed('Asha', t0, { downloadedMinBefore: 2 }),
    timed('Asha', t0 + 3 * MIN, { openedMinBefore: 10, downloadedMinBefore: 4 }),
    timed('Asha', t0 + 6 * MIN, { openedMinBefore: 6 }),
    timed('Asha', t0 + 9 * MIN, { downloadedMinBefore: 8 }),
    timed('Asha', t0 + 12 * MIN, { openedMinBefore: 90 }),
    act('Asha', t0 + 15 * MIN),
  ];
  const r = computeWorkTime(acts, { from: '2026-12-01', to: '2026-12-01' });
  const row = rowFor(r, '2026-12-01', 'Asha');
  assert.deepEqual(row.timing, { measured: 4, long: 1, noStart: 1, medianMin: 5, p75Min: 6.5, fastest: 2, slowest: 8 });
  assert.equal(row.applyTimes.length, 6);
  assert.deepEqual(row.applyTimes.map((x) => x.status), ['measured', 'measured', 'measured', 'measured', 'long', 'no-start']);
  assert.deepEqual(row.applyTimes[1], {
    appliedAt: new Date(t0 + 3 * MIN).toISOString(),
    openedAt: new Date(t0 + 3 * MIN - 10 * MIN).toISOString(),
    downloadedAt: new Date(t0 + 3 * MIN - 4 * MIN).toISOString(),
    tookMin: 4,
    status: 'measured',
    company: 'Acme',
    title: 'Analyst',
    client: 'c1@example.com',
    jobId: '',
  });
  assert.deepEqual(row.applyTimes[5], { appliedAt: new Date(t0 + 15 * MIN).toISOString(), openedAt: null, downloadedAt: null, tookMin: null, status: 'no-start', company: '', title: '', client: 'c1@example.com', jobId: '' });
});

test('timing: no measured applies gives nulls, not zeros', () => {
  const { timing } = summarizeTiming([{ at: ist('2026-12-01', '10:00') }], { withList: true });
  assert.deepEqual(timing, { measured: 0, long: 0, noStart: 1, medianMin: null, p75Min: null, fastest: null, slowest: null });
});

test('timing: applyTimes is null for a multi-day range, timing is still there', () => {
  const r = computeWorkTime([timed('Asha', ist('2026-12-01', '10:00'), { downloadedMinBefore: 3 })], { from: '2026-12-01', to: '2026-12-02' });
  const row = rowFor(r, '2026-12-01', 'Asha');
  assert.equal(row.applyTimes, null);
  assert.equal(row.timing.measured, 1);
  assert.equal(row.timing.medianMin, 3);
});

test('timing never changes work hours or applications', () => {
  // The same fixture as "active hours leave out breaks", with and without stamps.
  const times = [];
  for (let m = 0; m <= 60; m += 3) times.push(ist('2026-12-01', '10:00') + m * MIN);
  for (let m = 0; m <= 60; m += 3) times.push(ist('2026-12-01', '12:00') + m * MIN);
  const range = { from: '2026-12-01', to: '2026-12-01' };
  const plain = computeWorkTime(times.map((t) => act('Asha', t)), range);
  const stamped = computeWorkTime(times.map((t, i) => timed('Asha', t, i % 3 === 0 ? { downloadedMinBefore: 2 } : i % 3 === 1 ? { openedMinBefore: 120 } : {})), range);
  const strip = (row) => {
    const { timing, applyTimes, ...rest } = row;
    assert.ok(timing && applyTimes);
    return rest;
  };
  assert.deepEqual(strip(rowFor(stamped, '2026-12-01', 'Asha')), strip(rowFor(plain, '2026-12-01', 'Asha')));
  const row = rowFor(stamped, '2026-12-01', 'Asha');
  assert.equal(row.activeHours, round2((2 * 62) / 60));
  assert.equal(row.applications, 42);
  assert.deepEqual(stamped.days[0].totals, plain.days[0].totals);
  assert.deepEqual(stamped.summary, plain.summary);
});

// -- query ---------------------------------------------------------------------

test('query: defaults to the current work day, which before 8 am IST is still yesterday', () => {
  const range = (q, at) => {
    const { from, to } = parseWorkTimeQuery(q, new Date(at));
    return { from, to };
  };
  assert.deepEqual(range({}, ist('2026-12-03', '15:00')), { from: '2026-12-03', to: '2026-12-03' });
  assert.deepEqual(range({}, ist('2026-12-03', '02:00')), { from: '2026-12-02', to: '2026-12-02' });
  assert.deepEqual(range({}, ist('2026-12-03', '07:30')), { from: '2026-12-02', to: '2026-12-02' });
  assert.deepEqual(range({ start: '05:00', end: '05:00' }, ist('2026-12-03', '07:30')), { from: '2026-12-03', to: '2026-12-03' });
  assert.deepEqual(range({ from: '2026-11-26', to: '2026-12-02' }, ist('2026-12-03', '15:00')), { from: '2026-11-26', to: '2026-12-02' });
  const { opts } = parseWorkTimeQuery({}, new Date(ist('2026-12-03', '15:00')));
  assert.deepEqual([opts.dayStartMin, opts.dayWindowMin], [480, 1140]);
});

test('query: bad input gets a sentence back', () => {
  const now = new Date(ist('2026-12-03', '15:00'));
  for (const q of [{ start: '8am' }, { end: '25:00' }, { from: '2026-02-31' }, { from: 'today' }, { from: '2026-12-02', to: '2026-12-01' }, { from: '2026-12-04' }, { from: '2026-10-01', to: '2026-12-01' }]) {
    assert.ok(parseWorkTimeQuery(q, now).error, JSON.stringify(q));
  }
  assert.match(parseWorkTimeQuery({ from: '2026-10-01', to: '2026-12-01' }, now).error, new RegExp(String(MAX_RANGE_DAYS)));
});

// -- the route -------------------------------------------------------------------

test('the route is admin only', () => {
  const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(src, /app\.get\('\/api\/operations\/work-time', verifyToken, verifyAdmin, createWorkTimeHandler\(/);
});

let mongo;
let server;
let base;
before(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.get('/work-time', createWorkTimeHandler(() => mongoose.connection.db));
  server = await new Promise((resolveListen) => {
    const s = app.listen(0, () => resolveListen(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

const db = () => mongoose.connection.db;
const job = (applierName, ms, o = {}) => ({
  userID: 'c1@example.com',
  appliedDate: appliedString(ms),
  currentStatus: `applied by ${applierName}`,
  timeline: ['Added', 'saved', `applied by ${applierName}`],
  operatorEmail: 'user@flashfirehq', // overwritten by a later change: must not matter
  jobDescription: 'x'.repeat(2000),
  ...o,
});

beforeEach(async () => {
  await db().collection('jobdbs').deleteMany({});
  await db().collection('operations').deleteMany({});
  await db().collection('operations').insertMany(OPS.map((o) => ({ ...o, password: 'not-a-real-hash', role: 'operations' })));
});

test('endpoint: one call returns the day, merged names, no job payload', async () => {
  const t0 = ist('2026-12-01', '09:57');
  await db().collection('jobdbs').insertMany([
    job('Asha', t0),
    job('asha', t0 + 3 * MIN, { userID: 'c2@example.com' }),
    job('Asha', t0 + 6 * MIN, { currentStatus: 'interviewing by user', timeline: ['Added', 'applied by Asha', 'interviewing by user'] }),
    job('Asha', t0 + 7 * MIN, { currentStatus: 'deleted by Asha', timeline: ['Added', 'applied by Asha', 'deleted by Asha'] }),
    job('user', t0 + 8 * MIN, { userID: 'c3@example.com' }),
    job('Ravi', ist('2026-11-30', '10:00')), // outside the day
  ]);
  const res = await fetch(`${base}/work-time?from=2026-12-01&to=2026-12-01`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.days.length, 1);
  const [day] = body.days;
  assert.equal(day.rows.length, 1);
  const row = day.rows[0];
  assert.deepEqual([row.name, row.applications, row.applyClicks, row.clients], ['Asha', 3, 4, 2]);
  assert.equal(row.firstAt, new Date(t0).toISOString());
  assert.deepEqual(day.others, { applications: 1, clients: 1 });
  assert.equal(body.method.idleGapMin, 15);
  assert.deepEqual(body.method.dayWindow, { start: '08:00', end: '03:00', hours: 19, overnight: true });
  assert.ok(!JSON.stringify(body).includes('xxxxxxxx'), 'job descriptions never leave the server');
});

test('endpoint: start and end change which applies count', async () => {
  await db().collection('jobdbs').insertMany([
    job('Asha', ist('2026-12-01', '09:00')),
    job('Asha', ist('2026-12-01', '20:00')),
  ]);
  const all = await (await fetch(`${base}/work-time?from=2026-12-01&to=2026-12-01`)).json();
  assert.equal(all.days[0].rows[0].applications, 2);
  const office = await (await fetch(`${base}/work-time?from=2026-12-01&to=2026-12-01&start=08:30&end=18:00`)).json();
  assert.equal(office.days[0].rows[0].applications, 1);
  assert.equal(office.method.dayWindow.end, '18:00');
  const bad = await fetch(`${base}/work-time?from=2026-12-01&start=8`);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /HH:MM/);
});

test('endpoint: opsTiming comes through as per-apply timing on a single day only', async () => {
  const t0 = ist('2026-12-01', '10:00');
  await db().collection('jobdbs').insertMany([
    job('Asha', t0, { companyName: 'Acme', jobTitle: 'Data Analyst', jobID: 'j1', opsTiming: { firstOpenedAt: new Date(t0 - 9 * MIN), openedBy: 'Asha', downloadedAt: new Date(t0 - 4 * MIN), downloadedBy: 'Asha' } }),
    job('Asha', t0 + 5 * MIN, { companyName: 'Beta', jobTitle: 'Engineer', jobID: 'j2' }),
  ]);
  const one = await (await fetch(`${base}/work-time?from=2026-12-01&to=2026-12-01`)).json();
  const row = one.days[0].rows[0];
  assert.deepEqual([row.timing.measured, row.timing.noStart, row.timing.medianMin], [1, 1, 4]);
  assert.equal(row.applyTimes[0].company, 'Acme');
  assert.equal(row.applyTimes[0].title, 'Data Analyst');
  assert.equal(row.applyTimes[0].jobId, 'j1');
  assert.equal(row.applyTimes[0].downloadedAt, new Date(t0 - 4 * MIN).toISOString());
  assert.equal(row.applyTimes[1].status, 'no-start');
  const many = await (await fetch(`${base}/work-time?from=2026-11-30&to=2026-12-01`)).json();
  const mrow = many.days.find((d) => d.date === '2026-12-01').rows[0];
  assert.equal(mrow.applyTimes, null);
  assert.equal(mrow.timing.measured, 1);
});

test('endpoint: 400 with a message for a bad range', async () => {
  const res = await fetch(`${base}/work-time?from=2026-12-02&to=2026-12-01`);
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.success, false);
  assert.match(body.error, /on or after/);
});
