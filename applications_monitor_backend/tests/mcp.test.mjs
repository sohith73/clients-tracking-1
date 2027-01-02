import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ensureHistoryIndexes } from '../whatsappMirror/aiDraft.js';
import { createMcpRouter } from '../mcp/router.js';

const KEY = 'test-key-0123456789abcdefghijklmnopqrstuvwxyz';
const GROUP = '120363000000000001@g.us';
const OTHER = '120363000000000002@g.us';
const OFF = '120363000000000003@g.us';
const T0 = Date.parse('2026-12-30T10:00:00Z');

let mongo;
let db;
let servers = [];
let wa;

before(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongo.getUri());
  db = mongoose.connection.db;
  await ensureHistoryIndexes(db);
});

after(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  for (const name of ['profiles', 'jobdbs', 'onboardingjobs', 'wa_groups', 'wa_history', 'wa_signals', 'users', 'dashboardtrackings', 'mcp_sends', 'mcp_audit', 'wa_auth']) {
    await db.collection(name).deleteMany({});
  }
  await db.collection('wa_groups').insertMany([
    { jid: GROUP, subject: '6118 Jigisha Executive UK', clientName: 'Jigisha Patel', clientEmail: 'jigisha@example.com', csmName: 'Sonali', messages: 4, lastMessageAt: new Date(T0), awaitingReplySince: new Date(T0 - 3600_000), webhookToken: 'wh-secret' },
    { jid: OTHER, subject: '6120 Jigar Analyst US', clientName: 'Jigar Shah', csmName: 'Adit', messages: 1, lastMessageAt: new Date(T0 - 86_400_000) },
    { jid: OFF, subject: '6200 Muted Client', clientName: 'Muted Client', enabled: false },
  ]);
  await db.collection('wa_history').insertMany([
    { jid: GROUP, msgId: 'm1', at: new Date(T0 - 7200_000), team: false, sender: 'Jigisha', text: 'Hi, these are not my roles, I want product roles' },
    { jid: GROUP, msgId: 'm2', at: new Date(T0 - 5400_000), team: true, sender: '', text: 'Noted, we will fix it today' },
    { jid: GROUP, msgId: 'm3', at: new Date(T0 - 3600_000), team: false, sender: 'Jigisha', text: 'Still seeing analyst jobs' },
    { jid: OTHER, msgId: 'o1', at: new Date(T0 - 86_400_000), team: false, sender: 'Jigar', text: 'Got an interview at Acme' },
  ]);
  await db.collection('users').insertOne({ email: 'jigisha@example.com', name: 'Jigisha Patel', password: 'hashed-pw', planType: 'Executive' });
  await db.collection('dashboardtrackings').insertOne({
    email: 'jigisha@example.com', name: 'Jigisha Patel', createdAt: new Date(T0 - 30 * 86_400_000),
    gmailCredentials: { email: 'jigisha.jobs@example.com', password: 'gmail-app-pw' },
  });
  await db.collection('wa_auth').insertOne({ _id: 'creds', data: 'baileys-keys' });
  wa = { state: 'open', sent: [], fail: null };
});

async function start({ tokens = KEY, config = {} } = {}) {
  const whatsapp = {
    status: () => ({ state: wa.state, me: { id: '447700900000:5@s.whatsapp.net', name: 'Flashfire' } }),
    sendText: async (jid, text) => {
      if (wa.fail) throw new Error(wa.fail);
      wa.sent.push({ jid, text });
      return { id: `SENT${wa.sent.length}` };
    },
  };
  const app = express();
  app.use('/mcp', express.json(), createMcpRouter({ getDb: () => db, whatsapp, tokens, config, now: () => T0, logger: { error() {}, warn() {} } }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}/mcp`;
}

async function connect(url, key = KEY) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return client;
}

const call = async (client, name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  return res.isError ? { error: text } : JSON.parse(text);
};

test('no key configured, a short key or a wrong key keeps the connector closed', async () => {
  for (const tokens of ['', 'too-short']) {
    const res = await fetch(await start({ tokens }), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 503);
  }
  const url = await start();
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-key-wrong-key-wrong-key-wrong' }, body: '{}' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /^Bearer/);
  await assert.rejects(connect(url, 'nope'));
  const get = await fetch(url, { headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(get.status, 405);
});

test('lists every tool, and only the send tool is marked as a write', async () => {
  const client = await connect(await start({ tokens: `old-key-that-is-long-enough-000000000, ${KEY}` }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'client_overview', 'db_aggregate', 'db_collections', 'db_count', 'db_find', 'list_groups', 'list_signals',
    'read_messages', 'search_messages', 'send_whatsapp_message', 'whatsapp_status',
  ]);
  const writes = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
  assert.deepEqual(writes, ['send_whatsapp_message']);
  await client.close();
});

test('status, groups waiting for a reply, and a conversation in order', async () => {
  const client = await connect(await start());
  const status = await call(client, 'whatsapp_status');
  assert.equal(status.connected, true);
  assert.equal(status.linked_number, '447700900000');
  assert.equal(status.groups_waiting_for_reply, 1);

  const waiting = await call(client, 'list_groups', { waiting_for_reply: true });
  assert.deepEqual(waiting.groups.map((g) => g.group_id), [GROUP]);
  assert.equal(waiting.groups[0].csm, 'Sonali');
  assert.equal(JSON.stringify(waiting).includes('wh-secret'), false);

  const convo = await call(client, 'read_messages', { group: 'Jigisha' });
  assert.deepEqual(convo.messages.map((m) => m.from), ['Jigisha', 'Flashfire team', 'Jigisha']);
  assert.equal(convo.messages[2].text, 'Still seeing analyst jobs');

  const paged = await call(client, 'read_messages', { group: GROUP, limit: 1 });
  assert.equal(paged.messages[0].text, 'Still seeing analyst jobs');
  assert.match(paged.older, /before=/);

  const ambiguous = await call(client, 'read_messages', { group: 'Jig' });
  assert.match(ambiguous.error, /matches 2 groups/);

  const found = await call(client, 'search_messages', { text: 'interview', days: 7 });
  assert.equal(found.count, 1);
  assert.equal(found.matches[0].group, '6120 Jigar Analyst US');
  await client.close();
});

test('client overview joins the dashboard facts and open signals', async () => {
  await db.collection('profiles').insertOne({ email: 'jigisha@example.com', aiSummary: 'Product manager, fintech, London', aiNotes: { text: 'No analyst roles' } });
  await db.collection('onboardingjobs').insertOne({ clientEmail: 'jigisha@example.com', status: 'applications_in_progress', createdAt: new Date(T0) });
  await db.collection('jobdbs').insertMany([
    { userID: 'jigisha@example.com', currentStatus: 'applied', appliedDate: '29/12/2026' },
    { userID: 'jigisha@example.com', currentStatus: 'interviewing', appliedDate: '01/12/2026' },
  ]);
  await db.collection('wa_signals').insertOne({ jid: GROUP, type: 'role_mismatch', status: 'open', at: new Date(T0 - 3600_000), quote: 'these are not my roles', note: 'Client wants product roles, not analyst.' });
  const client = await connect(await start());
  const view = await call(client, 'client_overview', { group: '6118' });
  assert.equal(view.group.client_email, 'jigisha@example.com');
  assert.equal(view.client.planType, 'Executive');
  assert.equal(view.client.onboardingStatus, 'applications_in_progress');
  assert.equal(view.client.appliedTotal, 2);
  assert.equal(view.client.interviews, 1);
  assert.ok(view.summary_lines.some((l) => l.includes('Notes to AI: No analyst roles')));
  assert.equal(view.signals_last_30_days[0].type, 'role_mismatch');
  assert.equal(view.signals_last_30_days[0].suggested_note, 'Client wants product roles, not analyst.');
  const open = await call(client, 'list_signals', { type: 'role_mismatch' });
  assert.equal(open.signals[0].group, '6118 Jigisha Executive UK');
  await client.close();
});

test('database reads hide secrets and refuse anything that could leak or write', async () => {
  const client = await connect(await start());
  const cols = await call(client, 'db_collections');
  assert.ok(cols.collections.some((c) => c.collection === 'users'));
  assert.equal(cols.collections.some((c) => c.collection === 'wa_auth'), false);

  const users = await call(client, 'db_find', { collection: 'users', filter: { email: 'jigisha@example.com' } });
  assert.equal(users.documents[0].password, '[hidden]');
  assert.equal(users.documents[0].planType, 'Executive');

  const clients = await call(client, 'db_find', { collection: 'dashboardtrackings', filter: { createdAt: { $gte: { $date: '2026-11-01T00:00:00Z' } } } });
  assert.equal(clients.count, 1);
  assert.equal(clients.documents[0].gmailCredentials.password, '[hidden]');
  assert.equal(clients.documents[0].gmailCredentials.email, 'jigisha.jobs@example.com');

  const refused = [
    ['db_find', { collection: 'wa_auth' }, /not readable/],
    ['db_find', { collection: 'users', filter: { password: { $regex: '^h' } } }, /protected field/],
    ['db_find', { collection: 'dashboardtrackings', filter: { 'gmailCredentials.password': 'x' } }, /protected field/],
    ['db_find', { collection: 'users', filter: { $where: 'true' } }, /\$where is not allowed/],
    ['db_count', { collection: 'users', filter: { $expr: { $eq: ['$password', 'x'] } } }, /not allowed/],
    ['db_aggregate', { collection: 'users', pipeline: [{ $match: {} }, { $out: 'stolen' }] }, /not allowed/],
    ['db_aggregate', { collection: 'dashboardtrackings', pipeline: [{ $project: { kv: { $objectToArray: '$gmailCredentials' } } }] }, /not allowed/],
    ['db_aggregate', { collection: 'users', pipeline: [{ $group: { _id: '$password' } }] }, /protected field/],
    ['db_aggregate', { collection: 'users', pipeline: [{ $lookup: { from: 'wa_auth', pipeline: [], as: 'x' } }] }, /not readable/],
  ];
  for (const [tool, args, pattern] of refused) {
    const res = await call(client, tool, args);
    assert.match(res.error || '', pattern, `${tool} ${JSON.stringify(args)}`);
  }
  assert.equal(await db.listCollections({ name: 'stolen' }).hasNext(), false);

  const byPlan = await call(client, 'db_aggregate', { collection: 'users', pipeline: [{ $group: { _id: '$planType', n: { $sum: 1 } } }] });
  assert.deepEqual(byPlan.rows, [{ _id: 'Executive', n: 1 }]);
  assert.equal((await call(client, 'db_count', { collection: 'wa_history', filter: { team: false } })).count, 3);
  await client.close();
});

test('sending writes once, cleans dashes, records history and refuses repeats', async () => {
  const client = await connect(await start());
  const ok = await call(client, 'send_whatsapp_message', { group: GROUP, text: 'Hi Jigisha \u2014 we have switched you to product roles.' });
  assert.equal(ok.sent, true);
  assert.equal(ok.text, 'Hi Jigisha, we have switched you to product roles.');
  assert.deepEqual(wa.sent, [{ jid: GROUP, text: ok.text }]);
  const hist = await db.collection('wa_history').findOne({ jid: GROUP, msgId: 'SENT1' });
  assert.equal(hist.team, true);
  assert.equal((await db.collection('mcp_sends').findOne({ msgId: 'SENT1' })).status, 'sent');

  const again = await call(client, 'send_whatsapp_message', { group: GROUP, text: 'Hi Jigisha \u2014 we have switched you to product roles.' });
  assert.match(again.error, /already sent/);
  assert.equal(wa.sent.length, 1);

  assert.match((await call(client, 'send_whatsapp_message', { group: OFF, text: 'hello' })).error, /Mirroring is off/);
  assert.match((await call(client, 'send_whatsapp_message', { group: 'Jig', text: 'hello' })).error, /matches 2 groups/);
  assert.match((await call(client, 'send_whatsapp_message', { group: '999@g.us', text: 'hello' })).error, /No mirrored WhatsApp group/);

  wa.fail = 'socket closed';
  assert.match((await call(client, 'send_whatsapp_message', { group: OTHER, text: 'hello there' })).error, /did not take the message: socket closed/);
  assert.equal((await db.collection('mcp_sends').findOne({ jid: OTHER })).status, 'failed');
  wa.fail = null;

  wa.state = 'connecting';
  assert.match((await call(client, 'send_whatsapp_message', { group: OTHER, text: 'hello there' })).error, /not connected/);

  const audit = await db.collection('mcp_audit').find({ tool: 'send_whatsapp_message' }).toArray();
  assert.equal(audit.length, 7);
  assert.equal(audit.filter((a) => a.ok).length, 1);
  await client.close();
});

test('the hourly send limit and the off switch hold', async () => {
  const limited = await connect(await start({ config: { sendsPerHour: 1 } }));
  assert.equal((await call(limited, 'send_whatsapp_message', { group: GROUP, text: 'first' })).sent, true);
  assert.match((await call(limited, 'send_whatsapp_message', { group: OTHER, text: 'second' })).error, /Send limit reached: 1/);
  await limited.close();

  const off = await connect(await start({ config: { sendEnabled: false } }));
  assert.match((await call(off, 'send_whatsapp_message', { group: OTHER, text: 'third' })).error, /turned off/);
  assert.equal((await call(off, 'whatsapp_status')).can_send, false);
  assert.equal(wa.sent.length, 1);
  await off.close();
});
