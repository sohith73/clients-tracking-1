// Mail outcome dedupe: the employer key, the rejection item, countOutcomes, and
// proof that the Mongo stages (outcomeKeyStages) give the same key as the JS
// functions for every fixture, on a real mongod. All data is made up.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

import {
  employerKey,
  normalizeCompany,
  normalizeDisplayName,
  normalizeJobTitle,
  normalizeSubject,
  parseSender,
  registrableDomain,
  atsHostOf,
  employerFromSenderEmail,
  employerFromAtsLocalPart,
  outcomeKey,
  outcomeCategory,
  isOutcomeMail,
  countOutcomes,
  OUTCOME_MATCH,
  outcomeKeyStages,
} from '../utils/mailOutcomes.js';

// -- employer key -------------------------------------------------------------

test('company names: lowercased, punctuation out, legal suffix words dropped', () => {
  assert.equal(normalizeCompany('Acme Technologies, Inc.'), 'acme');
  assert.equal(normalizeCompany('The Coca-Cola Company'), 'cocacola');
  assert.equal(normalizeCompany('J.P. Morgan'), 'jpmorgan');
  assert.equal(normalizeCompany('Company LLC'), '');
  assert.equal(normalizeCompany(null), '');
});

test('display names: recruiting noise, no-reply and parentheses removed; an address is not a name', () => {
  assert.equal(normalizeDisplayName('Acme Talent Acquisition Team'), 'acme');
  assert.equal(normalizeDisplayName('Rokt Recruiting (no-reply)'), 'rokt');
  assert.equal(normalizeDisplayName('No-Reply Stripe'), 'stripe');
  assert.equal(normalizeDisplayName('adam.hall@illumio.com'), '');
});

test('sender, domain and ATS parsing', () => {
  assert.deepEqual(parseSender('"Jane Doe" <Jane@Acme.com>'), { name: 'Jane Doe', email: 'jane@acme.com' });
  assert.deepEqual(parseSender('jobs@stripe.com'), { name: '', email: 'jobs@stripe.com' });
  assert.equal(registrableDomain('mail.accenture.co.uk'), 'accenture.co.uk');
  assert.equal(atsHostOf('accenture.paradox.ai'), 'paradox.ai');
  assert.equal(atsHostOf('notparadox.ai'), '', 'a suffix match must be a whole label');
  assert.equal(employerFromSenderEmail('careers@email.careers.microsoft.com'), 'microsoft');
  assert.equal(employerFromSenderEmail('no-reply@us.greenhouse-mail.io'), '', 'an ATS infra label names nobody');
  assert.equal(employerFromSenderEmail('x@nvidia.wd5.myworkdayjobs.com'), '', 'the label right next to the ATS host is the one read');
  assert.equal(employerFromAtsLocalPart('walmart@myworkday.com'), 'walmart');
  assert.equal(employerFromAtsLocalPart('notifications@myworkday.com'), '');
  assert.equal(employerFromAtsLocalPart('walmart@walmart.com'), '', 'only on an ATS host');
});

test('employer key: company, then domain, then display name, then ATS local part, then thread, then message', () => {
  assert.equal(employerKey({ verifyCompany: 'NVIDIA', fromEmail: 'nvidia@myworkday.com' }), 'nvidia');
  assert.equal(employerKey({ fromEmail: 'samuel.lim@axionray.com', from: 'Samuel Lim <samuel.lim@axionray.com>' }), 'axionray');
  assert.equal(employerKey({ fromEmail: 'recruiting@accenture.paradox.ai', from: 'Paradox <recruiting@accenture.paradox.ai>' }), 'accenture');
  assert.equal(employerKey({ fromEmail: 'no-reply@us.greenhouse-mail.io', from: 'Stripe Recruiting Team <no-reply@us.greenhouse-mail.io>' }), 'stripe');
  assert.equal(employerKey({ fromEmail: 'eino.fa.sender@workflow.mail.us2.cloud.oracle.com', from: '"JPMorgan Chase & Co. Human Resources" <eino.fa.sender@workflow.mail.us2.cloud.oracle.com>' }), 'jpmorganchase');
  assert.equal(employerKey({ fromEmail: 'thomsonreuters@myworkday.com', from: 'WorkdaySystem_DoNotReply <thomsonreuters@myworkday.com>' }), 'thomsonreuters');
  assert.equal(employerKey({ from: 'NVIDIA HR <nvidia@myworkday.com>' }), 'nvidia');
  assert.equal(employerKey({ fromEmail: 'walmart@myworkday.com', from: 'walmart@myworkday.com' }), 'walmart');
  assert.equal(employerKey({ fromEmail: 'jane.doe@gmail.com', from: 'Jane Doe <jane.doe@gmail.com>' }), 'janedoe');
  assert.equal(employerKey({ from: 'no-reply@us.greenhouse-mail.io', threadId: 'T1' }), 'thread:T1');
  assert.equal(employerKey({ from: '', messageId: '<m1@x>' }), 'message:<m1@x>');
  assert.equal(employerKey({ verifyCompany: 'NVIDIA Corporation' }), employerKey({ from: 'NVIDIA HR <nvidia@myworkday.com>' }));
});

// -- rejection item -------------------------------------------------------------

test('titles and subjects: requisition ids out; subjects also lose re:/fwd: and digits', () => {
  assert.equal(normalizeJobTitle('JR1990877 Senior Software Engineer - II'), 'senior software engineer ii');
  assert.equal(normalizeJobTitle('RQ232399 Data Scientist-Mid (R-12345)'), 'data scientist mid');
  assert.equal(normalizeSubject('RE: Fwd: Your application (Job number: 210813385)'), 'your application job number');
  assert.equal(normalizeSubject('Re[2]: Thank you from NVIDIA'), 'thank you from nvidia');
});

test('outcome filter and category: genuine milestones and unrefuted rejections; the verifier category wins', () => {
  assert.equal(isOutcomeMail({ category: 'interview', verifyGenuine: true }), true);
  assert.equal(isOutcomeMail({ category: 'interview', verifyGenuine: false }), false);
  assert.equal(isOutcomeMail({ category: 'rejection' }), true);
  assert.equal(isOutcomeMail({ category: 'rejection', verifyRan: true, verifyGenuine: false }), false);
  assert.equal(outcomeCategory({ category: 'interview', clientNotifyCategory: 'assessment' }), 'assessment');
  assert.equal(outcomeCategory({ category: 'rejection', clientNotifyCategory: '' }), 'rejection');
  assert.equal(outcomeKey({ category: 'newsletter', verifyCompany: 'Acme' }), '');
});

// -- countOutcomes ------------------------------------------------------------------

const START = new Date('2026-10-01T00:00:00Z');
const at = (day) => new Date(`${day}T10:00:00Z`);
const axion = (subject, day, threadId) => ({
  category: 'interview', clientNotifyCategory: 'interview', verifyGenuine: true, verifyRan: true, verifyCompany: '',
  from: 'Samuel Lim <samuel.lim@axionray.com>', fromEmail: 'samuel.lim@axionray.com', subject, date: at(day), threadId,
});

test('one Axion interview sent as 10 mails counts once', () => {
  const subjects = ['Interview invite', 'Updated invitation', 'Reminder: in one hour', 'Re: Interview', 'Rescheduled', 'Re: Re: Interview', 'Invite', 'Updated', 'Confirmed', 'Re: Confirmed'];
  const mails = subjects.map((s, i) => axion(s, `2026-11-${String(10 + i).padStart(2, '0')}`, `T${i % 3}`));
  const r = countOutcomes(mails, { startAt: START, appliedJobs: 50 });
  assert.deepEqual([r.interviews, r.rawInterviews, r.useful, r.rawUseful], [1, 10, 1, 10]);
});

test('Accenture via its paradox subdomain is one employer', () => {
  const m = (subject) => ({ category: 'interview', verifyGenuine: true, fromEmail: 'recruiting@accenture.paradox.ai', from: 'Accenture Recruiting <recruiting@accenture.paradox.ai>', subject, date: at('2026-11-05') });
  const r = countOutcomes([m('Schedule your interview'), m('Interview reminder'), m('Your interview is confirmed')], { startAt: START });
  assert.deepEqual([r.interviews, r.rawInterviews], [1, 3]);
});

test('an interview and an assessment from one employer are two outcomes', () => {
  const r = countOutcomes([axion('Interview', '2026-11-01'), { ...axion('Take-home', '2026-11-02'), clientNotifyCategory: 'assessment' }], { startAt: START });
  assert.deepEqual([r.interviews, r.assessments, r.useful], [1, 1, 2]);
});

const nvidiaRejection = (title, day = '2026-11-03') => ({
  category: 'rejection', verifyRan: true, verifyGenuine: true, verifyCompany: 'NVIDIA', verifyJobTitle: title,
  from: 'NVIDIA HR <nvidia@myworkday.com>', fromEmail: 'nvidia@myworkday.com', subject: 'Thank you from NVIDIA', date: at(day),
});

test('the same rejection sent again counts once; two NVIDIA titles count twice', () => {
  const same = countOutcomes([nvidiaRejection('JR1001 Data Engineer'), nvidiaRejection('JR1001 Data Engineer', '2026-11-09'), nvidiaRejection('Data Engineer', '2026-11-20')], { startAt: START });
  assert.deepEqual([same.rejected, same.rawRejected], [1, 3]);
  const two = countOutcomes([nvidiaRejection('JR2015536 Senior Manager, JAX'), nvidiaRejection('JR2019187 Principal Developer, AI Networking')], { startAt: START });
  assert.deepEqual([two.rejected, two.rawRejected], [2, 2]);
});

test('rejections without a title dedupe on the normalized subject', () => {
  const m = (subject) => ({ category: 'rejection', fromEmail: 'noreply@mail.amazon.jobs', from: 'Amazon <noreply@mail.amazon.jobs>', subject, date: at('2026-11-04') });
  const r = countOutcomes([m('Amazon application: Status update'), m('Re: Amazon application: Status update'), m('Amazon application 2: Status update')], { startAt: START });
  assert.deepEqual([r.rejected, r.rawRejected], [1, 3]);
});

test('rejections are capped at the jobs the client applied to; the uncapped count stays visible', () => {
  const mails = ['A', 'B', 'C', 'D', 'E'].map((t) => nvidiaRejection(`Engineer ${t}`));
  const r = countOutcomes(mails, { startAt: START, appliedJobs: 3 });
  assert.deepEqual([r.rejected, r.rejectedUncapped, r.rawRejected, r.appliedJobs], [3, 5, 5, 3]);
  assert.equal(countOutcomes(mails, { startAt: START }).rejected, 5, 'no cap when the applied count is unknown');
});

test('rejection mail from before the client started with Flashfire is ignored; milestones are not', () => {
  const r = countOutcomes(
    [nvidiaRejection('Old Job', '2026-09-20'), nvidiaRejection('New Job', '2026-10-05'), axion('Old interview', '2026-09-01')],
    { startAt: START, appliedJobs: 10 }
  );
  assert.deepEqual([r.rejected, r.interviews, r.ignoredBeforeStart, r.rawRejected], [1, 1, 1, 2]);
  const again = countOutcomes([nvidiaRejection('Old Job', '2026-09-20'), nvidiaRejection('Old Job', '2026-10-02')], { startAt: START });
  assert.equal(again.rejected, 1, 'a repeat after the start still counts');
  assert.equal(countOutcomes([nvidiaRejection('X', '2026-01-01')], { startAt: null }).rejected, 1, 'no job yet: the mail is kept');
});

// -- Mongo parity -------------------------------------------------------------------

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

const R = { category: 'rejection' };
const I = { category: 'interview', verifyGenuine: true };
const PARITY = [
  { ...I, verifyCompany: 'Acme Technologies, Inc.' },
  { ...I, fromEmail: 'samuel.lim@axionray.com', from: 'Samuel Lim <samuel.lim@axionray.com>' },
  { ...I, fromEmail: 'recruiting@accenture.paradox.ai', from: 'Paradox <recruiting@accenture.paradox.ai>' },
  { ...I, clientNotifyCategory: 'Assessment', fromEmail: 'no-reply@hackerrankforwork.com', from: 'Walmart via HackerRank <no-reply@hackerrankforwork.com>' },
  { category: 'offer', verifyGenuine: true, from: '  "The Talent Team at Globex LLC"   <talent@globex.example>  ' },
  { ...I, from: 'Rokt Recruiting (no-reply) <x@ats.rippling.com>' },
  { ...I, from: 'No-Reply Stripe <a@us.greenhouse-mail.io>' },
  { ...I, from: 'snoreply xno-reply_noreply <a@us.greenhouse-mail.io>', threadId: 'T7' },
  { ...I, from: '(unclosed Acme <a@greenhouse.io>' },
  { ...I, from: 'x@nvidia.wd5.myworkdayjobs.com', threadId: 'T8' },
  { ...I, fromEmail: 'hr@mg2.lever.co', from: '', threadId: 'T9' },
  { ...R, verifyCompany: 'NVIDIA', verifyJobTitle: 'JR2015536 Senior Manager, Software Engineering - JAX', subject: 'Thank you from NVIDIA' },
  { ...R, verifyCompany: '', fromEmail: 'walmart@myworkday.com', from: 'walmart@myworkday.com', subject: 'RE: Fwd: Walmart application R-2049771' },
  { ...R, fromEmail: 'notifications@myworkday.com', from: 'notifications@myworkday.com', threadId: 'T1', subject: 'Re[3]: FW: status' },
  { ...R, fromEmail: 'thomsonreuters@myworkday.com', from: 'WorkdaySystem_DoNotReply <thomsonreuters@myworkday.com>', subject: 'Thomson Reuters Application Update: Lead Engineer' },
  { ...R, fromEmail: 'eino.fa.sender@workflow.mail.us2.cloud.oracle.com', from: 'JPMorganChase Human Resources <eino.fa.sender@workflow.mail.us2.cloud.oracle.com>', subject: 'Your job application status (Job number: 210813385)' },
  { ...R, fromEmail: 'a@x.homegroup.org.uk', from: '"Homegroup" <a@x.homegroup.org.uk>', verifyJobTitle: 'Data Scientist-Mid (R-12345)' },
  { ...R, fromEmail: 'Jane.Doe@Gmail.com', from: 'Jane Doe <jane.doe@gmail.com>', subject: 'Update 12345 on role abc123def' },
  { ...R, from: 'Recruiting', messageId: '<m1@x>', subject: '' },
  { ...R, from: 'jobs@stripe.com', subject: 'Re: Stripe | Software Engineer, Payments #4411' },
  { ...R, fromEmail: '  ', from: 'Careers <careers@Talent.SAIC.com>', verifyJobTitle: 'REQ-2026-1234 Senior AI Integration Specialist & Prompt Engineer' },
  { ...R, fromEmail: 'x@.greenhouse.io', from: '', threadId: 'T3' },
  { ...R, verifyCompany: 'Company LLC', from: 'Acme Co <rh@acme.co.uk>', verifyJobTitle: 'Engineer 3 / id:12345 / data-abc1234 role' },
  { ...R, verifyCompany: null, verifyJobTitle: null, from: null, fromEmail: null, subject: null, threadId: null, messageId: 'mid-only' },
  { ...R, from: 'Jobs <jobs@acme.com>', subject: '2026-1234: Fwd: role, #99 jr2018424 Analyst' },
];

test('parity: Mongo computes the same outcome key as the JS functions for every fixture', async () => {
  const coll = db.collection('parity');
  await coll.deleteMany({});
  await coll.insertMany(PARITY.map((d, i) => ({ i, verifyGenuine: false, verifyRan: false, date: new Date(), ...d })));
  const rows = await coll.aggregate([{ $match: OUTCOME_MATCH }, ...outcomeKeyStages('k'), { $sort: { i: 1 } }]).toArray();
  assert.equal(rows.length, PARITY.length);
  const docs = await coll.find({}).sort({ i: 1 }).toArray();
  for (const r of rows) {
    assert.ok(r.k, `fixture ${r.i} has a key`);
    assert.equal(r.k, outcomeKey(docs[r.i]), `fixture ${r.i}: ${JSON.stringify(PARITY[r.i])}`);
    assert.equal(Object.keys(r).some((k) => k.startsWith('_ok')), false, 'temporary fields are removed');
  }
});
