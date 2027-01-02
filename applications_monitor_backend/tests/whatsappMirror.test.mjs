import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { EventEmitter } from 'node:events';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { UserModel } from '../UserModel.js';
import { DiscordApiError } from '../discordBot/discordApi.js';
import { createAuthStore } from '../whatsappMirror/authStore.js';
import { createLock } from '../whatsappMirror/lock.js';
import {
  createMirrorState, ensureMirrorIndexes, handleGroupsUpdate, handleUpsert, splitContent, webhookUsername,
} from '../whatsappMirror/mirror.js';
import { createWhatsappRouter, istDayStart } from '../whatsappMirror/routes.js';
import { createSecretBox } from '../whatsappMirror/secretBox.js';
import { createSession } from '../whatsappMirror/session.js';

const SECRET = 'test-only-secret-0123456789-abcdefghij';
const GUILD = '900000000000000001';
const NOW = Date.parse('2026-11-02T10:00:00Z');
const TS = NOW / 1000;
const quiet = { log() {}, warn() {}, error() {}, info() {}, debug() {}, trace() {}, level: 'silent', child() { return quiet; } };
let mongo, db, box;

before(async () => {
  process.env.JWT_SECRET = 'whatsapp-test-only-secret';
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongo.getUri());
  db = mongoose.connection.db;
  box = createSecretBox(SECRET);
  await ensureMirrorIndexes(db);
  await (await import('../whatsappMirror/aiDraft.js')).ensureHistoryIndexes(db);
  await createAuthStore({ db, box }).ensureIndexes();
});
after(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});
beforeEach(async () => {
  await Promise.all(['wa_auth', 'wa_auth_keys', 'wa_locks', 'wa_mirrored', 'wa_groups', 'wa_meta', 'wa_history'].map((c) => db.collection(c).deleteMany({})));
});

test('secret must be at least 32 characters', () => {
  assert.throws(() => createSecretBox(undefined));
  assert.throws(() => createSecretBox('short'));
});

test('auth store round trips, encrypts at rest, deletes and clears', async () => {
  const store = createAuthStore({ db, box, logger: quiet });
  assert.equal(await store.isLinked(), false);
  const first = await store.load();
  first.state.creds.account = { details: Buffer.from('linked') };
  await first.saveCreds();
  const again = await store.load();
  assert.equal(await store.isLinked(), true);
  assert.deepEqual(Buffer.from(again.state.creds.noiseKey.private), Buffer.from(first.state.creds.noiseKey.private));

  await store.keys.set({ session: { a: Buffer.from('plain-session-bytes') }, 'app-state-sync-key': { k: { keyData: Buffer.from('kd') } } });
  assert.equal(Buffer.from((await store.keys.get('session', ['a', 'missing'])).a).toString(), 'plain-session-bytes');
  assert.equal(Buffer.from((await store.keys.get('app-state-sync-key', ['k'])).k.keyData).toString(), 'kd');
  const disk = JSON.stringify([await db.collection('wa_auth_keys').find().toArray(), await db.collection('wa_auth').find().toArray()]);
  assert.ok(!disk.includes('plain-session-bytes'));
  assert.ok(!disk.includes(Buffer.from('plain-session-bytes').toString('base64')));
  assert.ok(!disk.includes('noiseKey'));
  assert.throws(() => createSecretBox(`${SECRET}x`).open(box.seal('v')));

  await store.keys.set({ session: { a: null } });
  assert.deepEqual(await store.keys.get('session', ['a']), {});
  await store.clear();
  assert.equal(await db.collection('wa_auth').countDocuments(), 0);
  assert.equal(await db.collection('wa_auth_keys').countDocuments(), 0);
});

test('only one holder gets the lease until it expires or is released', async () => {
  let clock = NOW;
  const a = createLock({ db, holder: 'a', now: () => clock });
  const b = createLock({ db, holder: 'b', now: () => clock });
  assert.equal(await a.acquire(), true);
  assert.equal(await b.acquire(), false);
  assert.equal(await a.acquire(), true);
  assert.equal(await b.currentHolder(), 'a');
  clock += 61_000;
  assert.equal(await b.acquire(), true);
  assert.equal(await a.renew(), false);
  await a.release(); // not the holder, must not free b's lease
  assert.equal(await a.acquire(), false);
  await b.release();
  assert.equal(await a.acquire(), true);
});

function fakeDiscord() {
  let seq = 100000;
  const channels = [];
  const calls = { posts: [], channels: [], categories: [], hooks: [], renames: [] };
  const fail = [];
  return {
    calls, channels, fail,
    async listGuildChannels() { return [...channels]; },
    async createCategory(guildId, body) {
      const cat = { id: String(seq++), type: 4, name: body.name, parent_id: null };
      channels.push(cat);
      calls.categories.push({ ...cat, permissionOverwrites: body.permissionOverwrites });
      return cat;
    },
    async createTextChannel(guildId, body) {
      const ch = { id: String(seq++), type: 0, name: body.name, parent_id: body.parentId };
      channels.push(ch);
      calls.channels.push({ ...ch, ...body });
      return ch;
    },
    async createWebhook(channelId) {
      const hook = { id: String(seq++), token: `hooktoken-${seq}` };
      calls.hooks.push({ channelId, ...hook });
      return hook;
    },
    async executeWebhook(id, token, message) {
      const err = fail.shift();
      if (err) throw err;
      calls.posts.push({ id, token, ...message });
      return { id: String(seq++) };
    },
    async renameChannel(id, name) { calls.renames.push({ id, name }); },
  };
}

function setup({ discord = fakeDiscord(), download, roleId = '700000000000000007' } = {}) {
  const downloads = [];
  const deps = {
    db, box, discord,
    state: createMirrorState(),
    config: { guildId: GUILD, categoryName: 'WhatsApp', roleId, botUserId: '800000000000000008' },
    me: { id: '911111111111:2@s.whatsapp.net', name: 'Flashfire Ops' },
    now: () => NOW,
    connectedAt: NOW,
    logger: quiet,
    sock: {
      groupMetadata: async (jid) => ({ subject: `Team ${jid.split('@')[0]}` }),
      downloadMedia: async (m) => { downloads.push(m.key.id); return download ? download(m) : Buffer.from('file-bytes'); },
    },
  };
  return { deps, discord, downloads };
}

let ids = 0;
const msg = (message, { jid = '1203@g.us', id = `M${++ids}`, ts = TS, pushName = 'Asha', fromMe = false, key = {} } = {}) => ({
  key: { remoteJid: jid, id, fromMe, participant: '919876543210@s.whatsapp.net', ...key },
  messageTimestamp: ts,
  pushName,
  message,
});
const run = (deps, messages, type = 'notify') => handleUpsert({ messages, type }, deps);

test('text goes to a new private channel through its webhook, token encrypted', async () => {
  const { deps, discord } = setup();
  await run(deps, [msg({ conversation: 'hello team' })]);
  assert.equal(discord.calls.categories[0].name, 'WhatsApp');
  const [channel] = discord.calls.channels;
  assert.equal(channel.name, 'team-1203');
  assert.equal(channel.topic, 'WhatsApp group: Team 1203');
  assert.deepEqual(channel.permissionOverwrites[0], { id: GUILD, type: 0, allow: '0', deny: '1024' });
  assert.deepEqual(channel.permissionOverwrites.at(-1), { id: '700000000000000007', type: 0, allow: '66560', deny: '0' });
  assert.equal(discord.calls.posts[0].content, 'hello team');
  assert.equal(discord.calls.posts[0].username, 'Asha (WhatsApp)');
  const group = await db.collection('wa_groups').findOne({ jid: '1203@g.us' });
  assert.equal(group.messages, 1);
  assert.notEqual(group.webhookToken, discord.calls.hooks[0].token);
  assert.equal(box.open(group.webhookToken), discord.calls.hooks[0].token);
  assert.equal((await db.collection('wa_mirrored').findOne({})).status, 'sent');
});

test('image with caption is one post with a file', async () => {
  const { deps, discord } = setup();
  await run(deps, [msg({ imageMessage: { caption: 'the screenshot', mimetype: 'image/jpeg', fileLength: 10 } })]);
  const [post] = discord.calls.posts;
  assert.equal(post.content, 'the screenshot');
  assert.equal(post.files.length, 1);
  assert.match(post.files[0].name, /^image-.*\.jpg$/);
});

test('voice notes are .ogg, documents keep their name', async () => {
  const { deps, discord } = setup();
  await run(deps, [
    msg({ audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } }),
    msg({ documentWithCaptionMessage: { message: { documentMessage: { fileName: 'resume.pdf', caption: 'cv' } } } }),
  ]);
  assert.match(discord.calls.posts[0].files[0].name, /\.ogg$/);
  assert.equal(discord.calls.posts[1].files[0].name, 'resume.pdf');
  assert.equal(discord.calls.posts[1].content, 'cv');
});

test('a document over 20 MiB is not downloaded, only described', async () => {
  const { deps, discord, downloads } = setup();
  const fileLength = { toNumber: () => 25 * 1024 * 1024 };
  await run(deps, [msg({ documentMessage: { fileName: 'big.zip', fileLength } })]);
  assert.equal(downloads.length, 0);
  assert.equal(discord.calls.posts[0].content, '[attachment too large for Discord: big.zip, 25.0 MB]');
  assert.equal(discord.calls.posts[0].files, undefined);
});

test('a download failure still posts the note and counts as failed', async () => {
  const { deps, discord } = setup({ download: () => { throw new Error('410 gone'); } });
  await run(deps, [msg({ imageMessage: { caption: 'c' } })]);
  assert.match(discord.calls.posts[0].content, /^c\n\[attachment could not be downloaded/);
  assert.equal((await db.collection('wa_mirrored').findOne({})).status, 'failed');
});

test('Discord refusing the upload size falls back to text', async () => {
  const discord = fakeDiscord();
  discord.fail.push(new DiscordApiError('too big', { status: 413 }));
  const { deps } = setup({ discord });
  await run(deps, [msg({ imageMessage: { caption: 'c', mimetype: 'image/png' } })]);
  assert.equal(discord.calls.posts.length, 1);
  assert.match(discord.calls.posts[0].content, /too large for Discord/);
});

test('view-once media is announced, never downloaded', async () => {
  const { deps, discord, downloads } = setup();
  await run(deps, [
    msg({ viewOnceMessageV2: { message: { imageMessage: {} } } }),
    { key: { remoteJid: '1203@g.us', id: 'VO', isViewOnce: true }, messageTimestamp: TS },
  ]);
  assert.equal(downloads.length, 0);
  assert.equal(discord.calls.posts.length, 2);
  for (const p of discord.calls.posts) assert.equal(p.content, '[view-once media, not available to linked devices]');
});

test('replies carry a quote line and own messages use the account name', async () => {
  const { deps, discord } = setup();
  await run(deps, [
    msg({ conversation: 'first' }),
    msg({ extendedTextMessage: { text: 'agreed', contextInfo: { participant: '919876543210@s.whatsapp.net', quotedMessage: { conversation: 'q'.repeat(200) } } } }, { fromMe: true }),
  ]);
  assert.equal(discord.calls.posts[1].content, `> replying to Asha: ${'q'.repeat(80)}\nagreed`);
  assert.equal(discord.calls.posts[1].username, 'Flashfire Ops (WhatsApp)');
});

test('the same message twice posts once, for notify and append', async () => {
  const { deps, discord } = setup();
  const m = msg({ conversation: 'once' });
  await run(deps, [m, m]);
  await run(deps, [m], 'append');
  assert.equal(discord.calls.posts.length, 1);
});

test('non-group, old, reaction, protocol and empty messages are ignored', async () => {
  const { deps, discord } = setup();
  await run(deps, [
    msg({ conversation: 'dm' }, { jid: '919876543210@s.whatsapp.net' }),
    msg({ conversation: 'status' }, { jid: 'status@broadcast' }),
    msg({ conversation: 'news' }, { jid: '1@newsletter' }),
    msg({ conversation: 'old' }, { ts: TS - 61 }),
    msg({ reactionMessage: { text: 'x' } }),
    msg({ protocolMessage: { type: 0 } }),
    msg({ senderKeyDistributionMessage: {} }),
    msg(undefined),
  ]);
  await run(deps, [msg({ conversation: 'history' })], 'other');
  assert.equal(discord.calls.posts.length, 0);
  assert.equal(await db.collection('wa_mirrored').countDocuments(), 0);
  await run(deps, [msg({ conversation: 'just inside' }, { ts: TS - 59 })], 'append');
  assert.equal(discord.calls.posts.length, 1);
});

test('a disabled group is skipped', async () => {
  const { deps, discord } = setup();
  await db.collection('wa_groups').insertOne({ jid: '1203@g.us', enabled: false });
  await run(deps, [msg({ conversation: 'secret' })]);
  assert.equal(discord.calls.posts.length, 0);
  assert.equal(discord.calls.channels.length, 0);
  assert.equal((await db.collection('wa_mirrored').findOne({})).status, 'skipped');
});

test('long text is split in order', async () => {
  const { deps, discord } = setup();
  const text = `${'a'.repeat(1900)}\n${'b'.repeat(1900)}\n${'c'.repeat(500)}`;
  await run(deps, [msg({ conversation: text })]);
  assert.equal(discord.calls.posts.length, 3);
  assert.ok(discord.calls.posts.every((p) => p.content.length <= 2000));
  assert.equal(discord.calls.posts.map((p) => p.content).join('\n'), text);
  assert.equal(splitContent('x'.repeat(4001)).join('').length, 4001);
  assert.ok(splitContent(`${'x'.repeat(1999)}\u{1F600}`).every((p) => p.isWellFormed()));
});

test('webhook names never contain reserved words and fit 80 characters', () => {
  for (const name of ['Discord Mod', 'CLYDE', 'diSCORDclyde', 'x'.repeat(200)]) {
    const out = webhookUsername(name);
    assert.ok(out.length <= 80);
    assert.doesNotMatch(out, /discord|clyde/i);
    assert.match(out, / \(WhatsApp\)$/);
  }
  assert.equal(webhookUsername(''), 'Unknown (WhatsApp)');
});

test('concurrent messages create one channel and keep order', async () => {
  const { deps, discord } = setup();
  await Promise.all([run(deps, [msg({ conversation: '1' })]), run(deps, [msg({ conversation: '2' })])]);
  assert.equal(discord.calls.channels.length, 1);
  assert.equal(discord.calls.hooks.length, 1);
  assert.deepEqual(discord.calls.posts.map((p) => p.content), ['1', '2']);
});

test('a full category rolls over to "WhatsApp 2", and two groups do not create it twice', async () => {
  const { deps, discord } = setup();
  discord.channels.push({ id: '500000', type: 4, name: 'WhatsApp' });
  for (let i = 0; i < 50; i++) discord.channels.push({ id: `6000${i + 10}`, type: 0, name: `c${i}`, parent_id: '500000' });
  await run(deps, [msg({ conversation: 'a' }, { jid: '1@g.us' }), msg({ conversation: 'b' }, { jid: '2@g.us' })]);
  assert.deepEqual(discord.calls.categories.map((c) => c.name), ['WhatsApp 2']);
  assert.ok(discord.calls.channels.every((c) => c.parentId === discord.calls.categories[0].id));
});

test('a deleted webhook is recreated on the same channel, a deleted channel from scratch', async () => {
  const { deps, discord } = setup();
  await run(deps, [msg({ conversation: 'a' })]);
  discord.fail.push(new DiscordApiError('gone', { status: 404, code: 10015 }));
  await run(deps, [msg({ conversation: 'b' })]);
  assert.equal(discord.calls.hooks.length, 2);
  assert.equal(discord.calls.channels.length, 1);
  discord.fail.push(new DiscordApiError('gone', { status: 404, code: 10003 }));
  await run(deps, [msg({ conversation: 'c' })]);
  assert.equal(discord.calls.channels.length, 2);
  assert.deepEqual(discord.calls.posts.map((p) => p.content), ['a', 'b', 'c']);
});

test('a failed post is recorded on the message and the group', async () => {
  const discord = fakeDiscord();
  discord.fail.push(new DiscordApiError('Discord POST failed with 403', { status: 403 }));
  const { deps } = setup({ discord });
  await run(deps, [msg({ conversation: 'a' })]);
  assert.equal((await db.collection('wa_mirrored').findOne({})).status, 'failed');
  assert.match((await db.collection('wa_groups').findOne({})).lastError, /403/);
});

test('a subject change renames the channel only when the slug changes', async () => {
  const { deps, discord } = setup();
  await run(deps, [msg({ conversation: 'a' })]);
  await handleGroupsUpdate([{ id: '1203@g.us', subject: 'TEAM 1203!' }], deps);
  assert.equal(discord.calls.renames.length, 0);
  await handleGroupsUpdate([{ id: '1203@g.us', subject: 'Placements' }, { id: '9@g.us', subject: 'unknown' }], deps);
  assert.deepEqual(discord.calls.renames.map((r) => r.name), ['placements']);
});

// ---- session state machine with a fake socket ----
function fakeSocket() {
  const sock = {
    ev: new EventEmitter(),
    user: { id: '911:1@s.whatsapp.net', name: 'Ops' },
    ended: false,
    end: async () => { sock.ended = true; },
    logout: async () => {},
    requestPairingCode: async () => 'ABCD1234',
    sent: [],
    sendMessage: async (jid, content) => { sock.sent.push({ jid, content }); return { key: { id: `OUT${sock.sent.length}` } }; },
  };
  return sock;
}
const tick = () => new Promise((r) => setTimeout(r, 60));
const closeWith = (statusCode) => ({ connection: 'close', lastDisconnect: { error: { message: 'closed', output: { statusCode } } } });

function makeSession(overrides = {}) {
  const sockets = [];
  const authStore = createAuthStore({ db, box, logger: quiet });
  const session = createSession({
    enabled: true,
    authStore,
    lock: createLock({ db }),
    makeSocket: () => { const s = fakeSocket(); sockets.push(s); return s; },
    onEvent: async () => {},
    logger: quiet,
    ...overrides,
  });
  return { session, sockets, authStore };
}
async function link(authStore) {
  const auth = await authStore.load();
  auth.state.creds.account = { details: Buffer.from('x') };
  await auth.saveCreds();
}

test('session: disabled refuses to connect with 503', async () => {
  const { session } = makeSession({ enabled: false });
  assert.equal(session.getStatus().state, 'disabled');
  await assert.rejects(session.connect(), { status: 503 });
});

test('session: QR, pairing code, open, then conflicting connect is 409', async () => {
  const { session, sockets } = makeSession();
  await assert.rejects(session.requestPairingCode('919876543210'), { status: 409 });
  await session.connect();
  sockets[0].ev.emit('connection.update', { qr: 'qr-data' });
  await tick();
  assert.equal(session.getStatus().state, 'qr');
  assert.match(session.getStatus().qrDataUrl, /^data:image\/png/);
  assert.equal(await session.requestPairingCode('919876543210'), 'ABCD1234');
  sockets[0].ev.emit('connection.update', { connection: 'open' });
  await tick();
  assert.equal(session.getStatus().state, 'open');
  assert.equal(session.getStatus().qrDataUrl, null);
  assert.equal(session.getStatus().me.name, 'Ops');
  await assert.rejects(session.connect(), { status: 409 });
  await session.close();
  assert.equal(await db.collection('wa_locks').countDocuments(), 0);
});

test('session: sendText works only on an open socket', async () => {
  const { session, sockets } = makeSession();
  await session.connect();
  await assert.rejects(session.sendText('1@g.us', 'hi'), { status: 503, message: 'WhatsApp is not connected' });
  sockets[0].ev.emit('connection.update', { connection: 'open' });
  await tick();
  assert.deepEqual(await session.sendText('1@g.us', 'hi'), { id: 'OUT1' });
  assert.deepEqual(sockets[0].sent, [{ jid: '1@g.us', content: { text: 'hi' } }]);
  await session.close();
  await assert.rejects(session.sendText('1@g.us', 'hi'), { status: 503 });
});

test('session: logged out clears the stored session, replaced does not reconnect', async () => {
  const { session, sockets, authStore } = makeSession();
  await link(authStore);
  await session.autoStart();
  sockets[0].ev.emit('connection.update', closeWith(440));
  await tick();
  assert.equal(session.getStatus().state, 'conflict');
  assert.equal(await authStore.isLinked(), true);
  assert.equal(sockets.length, 1);

  await session.connect();
  sockets[1].ev.emit('connection.update', closeWith(401));
  await tick();
  assert.equal(session.getStatus().state, 'logged_out');
  assert.equal(await authStore.isLinked(), false);
  assert.equal(sockets.length, 2);
  await session.close();
});

test('session: restart required reconnects, expired QR does not', async () => {
  const { session, sockets } = makeSession();
  await session.connect();
  sockets[0].ev.emit('connection.update', closeWith(515));
  await tick();
  assert.equal(sockets.length, 2);
  sockets[1].ev.emit('connection.update', closeWith(408));
  await tick();
  assert.equal(session.getStatus().state, 'logged_out');
  assert.equal(sockets.length, 2);
  await session.close();
});

test('session: a lease held elsewhere gives 409 and conflict', async () => {
  await createLock({ db, holder: 'other-host' }).acquire();
  const { session, sockets } = makeSession();
  await assert.rejects(session.connect(), { status: 409 });
  assert.equal(session.getStatus().state, 'conflict');
  assert.equal(session.getStatus().lockHolder, 'other-host');
  await assert.rejects(session.logout(), { status: 409 });
  assert.equal(sockets.length, 0);
});

// ---- routes ----
async function withServer(session, fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/whatsapp', createWhatsappRouter({ getSession: () => session, getDb: () => db, getGuildId: () => GUILD, logger: quiet }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    await fn(`http://127.0.0.1:${server.address().port}/api/whatsapp`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
async function call(base, user, path, method = 'GET', body) {
  const headers = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${jwt.sign({ userId: user._id }, process.env.JWT_SECRET)}`;
  const res = await fetch(base + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, ...(await res.json()) };
}

test('routes: auth, validation, disabled, status and groups', async () => {
  const [admin, employee] = await UserModel.create([
    { email: 'wa-admin@example.test', password: 'x', role: 'admin' },
    { email: 'wa-bda@example.test', password: 'x', role: 'bda' },
  ]);
  const { session } = makeSession({ enabled: false });
  await db.collection('wa_groups').insertMany([
    { jid: 'old@g.us', subject: 'Old', lastMessageAt: new Date(NOW - 1000), webhookToken: 'sealed' },
    { jid: 'new@g.us', subject: 'New', discordChannelId: '123456', lastMessageAt: new Date(NOW) },
  ]);
  await db.collection('wa_mirrored').insertMany([
    { chatJid: 'new@g.us', msgId: '1', status: 'sent', createdAt: new Date() },
    { chatJid: 'new@g.us', msgId: '2', status: 'failed', createdAt: new Date() },
    { chatJid: 'new@g.us', msgId: '3', status: 'sent', createdAt: new Date(istDayStart().getTime() - 1) },
  ]);
  await withServer(session, async (base) => {
    assert.equal((await call(base, null, '/status')).status, 401);
    assert.equal((await call(base, employee, '/status')).status, 403);
    assert.equal((await call(base, employee, '/connect', 'POST')).status, 403);

    const status = await call(base, admin, '/status');
    assert.equal(status.state, 'disabled');
    assert.deepEqual(status.stats, { groups: 2, mirroredToday: 1, failedToday: 1 });

    assert.equal((await call(base, admin, '/connect', 'POST')).status, 503);
    assert.equal((await call(base, admin, '/logout', 'POST')).status, 503);
    assert.equal((await call(base, admin, '/pairing-code', 'POST', { phone: '12ab' })).status, 400);
    assert.equal((await call(base, admin, '/pairing-code', 'POST', { phone: '+91 98765 43210' })).status, 503);

    const { groups } = await call(base, admin, '/groups');
    assert.deepEqual(groups.map((g) => g.jid), ['new@g.us', 'old@g.us']);
    assert.equal(groups[0].discordChannelUrl, `https://discord.com/channels/${GUILD}/123456`);
    assert.ok(!('webhookToken' in groups[1]));

    const off = await call(base, admin, `/groups/${encodeURIComponent('new@g.us')}`, 'PATCH', { enabled: false });
    assert.equal(off.group.enabled, false);
    assert.equal((await call(base, admin, '/groups/new@g.us', 'PATCH', { enabled: 'no' })).status, 400);
    assert.equal((await call(base, admin, '/groups/none@g.us', 'PATCH', { enabled: true })).status, 404);
  });
});

// ── Tagging and routing: client number, onboarding channel, CSM, reply pings ──

const { createNotifier, managerHandle, parseHandles, parseManagerMap, resolveHandle } = await import('../whatsappMirror/notify.js');
const { createClientLookup, matchClient, numbersInSubject } = await import('../whatsappMirror/clientLookup.js');

const MEMBERS = [
  ['111111111111111111', 'sohith73'], ['222222222222222222', 'ajrocks5711'], ['333333333333333333', 'adit_89917'],
  ['444444444444444444', 'pranjal_2001'], ['555555555555555555', 'pranav_112299'],
  ['666666666666666666', 'sonali16'], ['777777777777777777', 'subhangisharma0966'], ['888888888888888888', 'sarah_ali'],
].map(([id, username]) => ({ user: { id, username } }));
// sohith73 is in the server but no longer a default watcher.
const W = MEMBERS.slice(1, 5).map((m) => m.user.id);
const SARAH = '888888888888888888';
const SUBHANGI = '777777777777777777';
const PRANJAL = '444444444444444444';
const ONBOARDING = '990000000000005972';
const SUBJECT = 'Flashfire 5972 GB PRM2708';
let ASHA_ID;

function taggingSetup({ members = MEMBERS, teamNumbers = [], subject = SUBJECT, signals = null } = {}) {
  const base = setup();
  const d = base.discord;
  d.calls.grants = [];
  d.calls.messages = [];
  d.live = new Set([ONBOARDING]);
  d.listGuildMembers = async () => members;
  d.grantChannelAccess = async (channelId, ids) => { d.calls.grants.push({ channelId, ids }); };
  d.postMessage = async (channelId, body) => { d.calls.messages.push({ channelId, ...body }); return { id: '1' }; };
  d.getChannel = async (id) => {
    if (d.live.has(id) || d.channels.some((c) => c.id === id)) return { id };
    throw new DiscordApiError('Unknown Channel', { status: 404, code: 10003 });
  };
  let clock = NOW;
  base.deps.now = () => clock;
  base.deps.clients = createClientLookup({ db, now: () => clock });
  base.deps.notifier = createNotifier({
    db, discord: d, logger: quiet, now: () => clock, config: { guildId: GUILD, teamNumbers, appUrl: 'https://ct.example' },
    signals: signals ? signals(() => clock) : null,
  });
  base.tick = (ms) => { clock += ms; };
  // The CSM is tagged after the 5 minute quiet window, by the timer that calls sendDuePings.
  base.flush = async () => { clock += 5 * 60_000; return base.deps.notifier.sendDuePings(); };
  base.deps.sock.groupMetadata = async () => ({ subject });
  return base;
}
const linkOnboarding = () => db.collection('discord_client_threads').insertOne({ userId: String(ASHA_ID), threadId: ONBOARDING, clientEmail: 'asha@example.com' });

beforeEach(async () => {
  await Promise.all(['users', 'dashboardtrackings', 'onboardingjobs', 'tracking_portal_users', 'discord_client_threads', 'profiles', 'jobdbs', 'wa_signals'].map((c) => db.collection(c).deleteMany({})));
  const { insertedIds } = await db.collection('users').insertMany([
    { name: 'Asha Rao', email: 'asha@example.com', dashboardManager: 'Sonali' },
    { name: 'Ravi Kumar', email: 'ravi@example.com', dashboardManager: 'Subhangi Sharma' },
  ]);
  ASHA_ID = insertedIds[0];
  await db.collection('dashboardtrackings').insertOne({ email: 'asha@example.com', clientNumber: 5972 });
  await db.collection('onboardingjobs').insertOne({ clientEmail: 'asha@example.com', csmName: 'Subhangi Sharma', csmEmail: 'subhangi@flashfirehq.com', createdAt: new Date(NOW) });
});

test('handles, manager map and username resolution', () => {
  assert.deepEqual(parseHandles('', ['a']), ['a']);
  assert.deepEqual(parseHandles('@x, y  z,x'), ['x', 'y', 'z']);
  assert.deepEqual(parseManagerMap('Sonali:sonali16, bad, subhangi:@subhangisharma0966'), [
    { key: 'sonali', handle: 'sonali16' }, { key: 'subhangi', handle: 'subhangisharma0966' },
  ]);
  assert.equal(resolveHandle('adit89917', MEMBERS), '333333333333333333');
  assert.equal(resolveHandle('123456789012345678', []), '123456789012345678');
  assert.equal(resolveHandle('nobody', MEMBERS), null);
  assert.equal(managerHandle('Sonali Gupta', parseManagerMap('sonali:sonali16')), 'sonali16');
  assert.equal(managerHandle('subhangisharma', parseManagerMap('subhangi:x')), 'x');
  assert.equal(managerHandle('Someone Else', parseManagerMap('sonali:sonali16')), null);
});

test('client number comes from standalone digits; the full name is the fallback and refuses ties', async () => {
  assert.deepEqual(numbersInSubject('Flashfire 5972 GB PRM2708'), ['5972']);
  assert.deepEqual(numbersInSubject('flashfire-57110-t 0042'), ['57110', '42']);
  assert.deepEqual(numbersInSubject('Team chat'), []);
  const users = [{ name: 'Asha Rao' }, { name: 'Asha' }, { name: 'Raj' }];
  assert.equal(matchClient('Flashfire x Asha Rao', users).name, 'Asha Rao');
  assert.equal(matchClient('Raj group', users), null);
  assert.equal(matchClient('Asha Rao and Ravi Kumar', [{ name: 'Asha Rao' }, { name: 'Ravi Kumar' }]), null);

  const lookup = createClientLookup({ db });
  const byNumber = await lookup.lookup(SUBJECT);
  assert.equal(byNumber.email, 'asha@example.com');
  assert.equal(byNumber.clientNumber, 5972);
  assert.equal(byNumber.csmName, 'Subhangi Sharma');
  assert.equal(byNumber.onboardingChannelId, null);
  assert.equal((await lookup.lookup('Flashfire x Ravi Kumar')).email, 'ravi@example.com');
  assert.equal(await lookup.lookup('Flashfire 9999 nobody'), null);
});

test('with an onboarding channel the group posts there, no WhatsApp channel is made', async () => {
  await linkOnboarding();
  const { deps, discord } = taggingSetup();
  await run(deps, [msg({ conversation: 'I just got notice for login' }, { jid: '6001@g.us' })]);
  assert.equal(discord.calls.channels.length, 0);
  assert.equal(discord.calls.hooks[0].channelId, ONBOARDING);
  assert.equal(discord.calls.posts[0].content, 'I just got notice for login');
  const intro = discord.calls.messages.find((m) => /linked here/.test(m.content));
  assert.equal(intro.channelId, ONBOARDING);
  assert.match(intro.content, /Client: Asha Rao \(#5972\)/);
  assert.match(intro.content, new RegExp(`CSM: <@${SUBHANGI}>`));
  // Only the CSM is tagged; the team gets access without a tag.
  assert.equal(/Team:/.test(intro.content), false);
  assert.deepEqual(intro.allowedUserIds, [SUBHANGI]);
  assert.deepEqual(discord.calls.grants[0], { channelId: ONBOARDING, ids: [...W, SUBHANGI] });
  const group = await db.collection('wa_groups').findOne({ jid: '6001@g.us' });
  assert.equal(group.channelSource, 'onboarding');
  assert.equal(group.clientNumber, 5972);
});

test('a WhatsApp channel moves to the onboarding channel once it exists, and is never renamed there', async () => {
  const { deps, discord, tick } = taggingSetup();
  const jid = '6002@g.us';
  await run(deps, [msg({ conversation: 'first' }, { jid })]);
  const waChannel = discord.calls.channels[0].id;
  assert.equal((await db.collection('wa_groups').findOne({ jid })).channelSource, 'whatsapp');

  await linkOnboarding();
  tick(10 * 60_000);
  await run(deps, [msg({ conversation: 'not yet' }, { jid })]);
  assert.equal(discord.calls.hooks.length, 1); // re-checked only every 30 min

  tick(21 * 60_000);
  await run(deps, [msg({ conversation: 'moved' }, { jid })]);
  assert.equal(discord.calls.hooks.at(-1).channelId, ONBOARDING);
  assert.equal(discord.calls.posts.at(-1).content, 'moved');
  assert.match(discord.calls.messages.find((m) => m.channelId === waChannel && /now posts in/.test(m.content)).content, new RegExp(`<#${ONBOARDING}>`));
  assert.equal(discord.calls.messages.filter((m) => /linked here/.test(m.content) && m.channelId === ONBOARDING).length, 1);

  await handleGroupsUpdate([{ id: jid, subject: 'Flashfire 5972 renamed' }], deps);
  assert.equal(discord.calls.renames.length, 0);
});

test('client message tags the CSM with Pranjal in cc after the quiet window, once per burst, again after cooldown', async () => {
  await linkOnboarding();
  const { deps, discord, tick, flush } = taggingSetup({ teamNumbers: ['918888888888'] });
  const jid = '6003@g.us';
  const pings = () => discord.calls.messages.filter((m) => /reply to this client/.test(m.content));
  await run(deps, [msg({ conversation: 'q1' }, { jid }), msg({ conversation: 'q2' }, { jid })]);
  assert.equal((await db.collection('wa_groups').findOne({ jid })).lastError, null);
  assert.equal(discord.calls.posts.length, 2); // mirrored at once
  assert.equal(pings().length, 0); // tagged only after 5 quiet minutes
  tick(4 * 60_000);
  assert.equal(await deps.notifier.sendDuePings(), 0);
  tick(60_000);
  assert.equal(await deps.notifier.sendDuePings(), 1);
  assert.equal(await deps.notifier.sendDuePings(), 0); // claimed once
  assert.equal(pings().length, 1);
  assert.ok(pings()[0].content.startsWith(`<@${SUBHANGI}> please reply to this client on WhatsApp. cc <@${PRANJAL}> https://discord.com/channels/`));
  assert.deepEqual(pings()[0].allowedUserIds, [SUBHANGI, PRANJAL]);
  const group = await db.collection('wa_groups').findOne({ jid });
  assert.deepEqual(pings()[0].components, [{ type: 1, components: [{ type: 2, style: 2, label: 'AI draft', custom_id: `wa:draft:${group._id}` }] }]);
  assert.equal(new Date(group.awaitingReplySince).getTime(), NOW);

  tick(10 * 60_000);
  await run(deps, [msg({ conversation: 'hello?' }, { jid })]);
  await flush();
  assert.equal(pings().length, 1); // still inside the 30 min cooldown
  tick(21 * 60_000);
  await run(deps, [msg({ conversation: 'still there?' }, { jid })]);
  await flush();
  assert.equal(pings().length, 2);

  await run(deps, [msg({ conversation: 'on it' }, { jid, key: { participant: '918888888888@s.whatsapp.net' } })]);
  assert.equal((await db.collection('wa_groups').findOne({ jid })).awaitingReplySince, null);
  tick(60_000);
  await run(deps, [msg({ conversation: 'thanks' }, { jid })]);
  await flush();
  assert.equal(pings().length, 3);
  await run(deps, [msg({ conversation: 'from us' }, { jid, fromMe: true })]);
  await flush();
  assert.equal(pings().length, 3);
});

test('a team reply inside the quiet window cancels the tag; a chatty client is tagged within 15 minutes', async () => {
  await linkOnboarding();
  const { deps, discord, tick } = taggingSetup({ teamNumbers: ['918888888888'] });
  const pings = () => discord.calls.messages.filter((m) => /reply to this client/.test(m.content));
  await run(deps, [msg({ conversation: 'is my resume done?' }, { jid: '6010@g.us' })]);
  tick(2 * 60_000);
  await run(deps, [msg({ conversation: 'yes, sharing it now' }, { jid: '6010@g.us', key: { participant: '918888888888@s.whatsapp.net' } })]);
  tick(10 * 60_000);
  assert.equal(await deps.notifier.sendDuePings(), 0);
  assert.equal(pings().length, 0);
  assert.equal((await db.collection('wa_groups').findOne({ jid: '6010@g.us' })).pingDueAt, undefined);

  // Each message pushes the tag back 5 minutes, but never past 15 minutes after the first.
  const jid = '6011@g.us';
  for (let i = 0; i < 5; i++) {
    await run(deps, [msg({ conversation: `msg ${i}` }, { jid, id: `chatty-${i}` })]);
    tick(4 * 60_000);
    if (i < 3) assert.equal(await deps.notifier.sendDuePings(), 0, `no tag after message ${i}`);
  }
  assert.equal(await deps.notifier.sendDuePings(), 1);
  const ping = pings().at(-1);
  const firstMirrored = await db.collection('wa_mirrored').findOne({ chatJid: jid, msgId: 'chatty-0' });
  assert.ok(ping.content.endsWith(`/${firstMirrored.discordMessageId}`)); // links the first unanswered message
});

test('the CSM portal discordUserId wins; with no Discord match the ping still goes to Pranjal', async () => {
  await db.collection('tracking_portal_users').insertOne({ email: 'subhangi@flashfirehq.com', name: 'Subhangi', discordUserId: '123450000000000001' });
  const a = taggingSetup();
  await run(a.deps, [msg({ conversation: 'hi' }, { jid: '6004@g.us' })]);
  await a.flush();
  assert.ok(a.discord.calls.messages.at(-1).content.startsWith('<@123450000000000001> please reply'));

  await db.collection('tracking_portal_users').deleteMany({});
  const b = taggingSetup({ members: MEMBERS.filter((m) => m.user.username !== 'subhangisharma0966') });
  await run(b.deps, [msg({ conversation: 'hello' }, { jid: '6005@g.us' })]);
  await b.flush();
  const ping = b.discord.calls.messages.at(-1);
  assert.equal(ping.content.split('\n')[0].startsWith(`<@${PRANJAL}> please reply to this client on WhatsApp.`), true);
  assert.match(ping.content, /CSM not found on Discord: Subhangi Sharma/);
  assert.deepEqual((await db.collection('wa_groups').findOne({ jid: '6005@g.us' })).accessMissing, ['subhangisharma0966']);
});

test('an excluded CSM (Sarah) is never tagged: Pranjal is asked directly', async () => {
  await db.collection('onboardingjobs').updateOne({ clientEmail: 'asha@example.com' }, { $set: { csmName: 'Sara Ali', csmEmail: 'sara@flashfirehq.com' } });
  await db.collection('tracking_portal_users').insertOne({ email: 'sara@flashfirehq.com', name: 'Sara Ali', discordUserId: SARAH });
  await linkOnboarding();
  const { deps, discord, flush } = taggingSetup();
  await run(deps, [msg({ conversation: 'Should I put my linkedin from my previous email?' }, { jid: '6007@g.us' })]);
  const intro = discord.calls.messages.find((m) => /linked here/.test(m.content));
  assert.match(intro.content, /CSM: Sara Ali \(not tagged for WhatsApp\)/);
  assert.equal(intro.allowedUserIds.includes(SARAH), false);
  // With no CSM to tag, the team is tagged instead, sohith73 not among them.
  assert.match(intro.content, new RegExp(`Team: ${W.map((id) => `<@${id}>`).join(' ')}`));
  assert.deepEqual(intro.allowedUserIds, W);
  assert.equal(intro.content.includes('111111111111111111'), false);
  await flush();
  const ping = discord.calls.messages.at(-1);
  assert.equal(ping.content.startsWith(`<@${PRANJAL}> please reply to this client on WhatsApp. https://discord.com/channels/`), true);
  assert.equal(ping.content.includes('CSM not found'), false);
  assert.deepEqual(ping.allowedUserIds, [PRANJAL]);
});

test('a Discord failure while tagging never drops the mirrored message', async () => {
  const { deps, discord, flush } = taggingSetup();
  discord.postMessage = async () => { throw new Error('Missing Access'); };
  await run(deps, [msg({ conversation: 'hello' }, { jid: '6006@g.us' })]);
  assert.equal(await flush(), 0);
  const group = await db.collection('wa_groups').findOne({ jid: '6006@g.us' });
  assert.match(group.lastError, /Missing Access/);
  assert.equal(discord.calls.posts.length, 1);
});

// ── AI draft button ──

const { cleanDraft, createDraftHandler, buildPrompt, mergeTurns } = await import('../whatsappMirror/aiDraft.js');
const APP_ID = '800000000000000008';

function fakeOpenAi(reply = 'Hi Asha, your resume is ready \u2014 I will share it today.') {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    if (String(url).includes('openai.com')) {
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: reply } }] }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}
const click = (groupId, channelId, extra = {}) => ({
  type: 3, token: 'interaction-token-1', channel_id: channelId,
  member: { user: { id: SUBHANGI } }, data: { custom_id: `wa:draft:${groupId}` }, ...extra,
});

test('every message, client and team, is stored; the AI draft sends client facts, the waiting messages and the chat', async () => {
  await linkOnboarding();
  await db.collection('users').updateOne({ email: 'asha@example.com' }, { $set: { planType: 'Executive' } });
  await db.collection('onboardingjobs').updateOne({ clientEmail: 'asha@example.com' }, { $set: { status: 'resume_in_review' } });
  await db.collection('profiles').insertOne({ email: 'asha@example.com', aiSummary: 'Data Analyst, SQL and Power BI, 3 years.', aiNotes: { text: 'Remote only.' } });
  await db.collection('jobdbs').insertMany([
    { userID: 'asha@example.com', currentStatus: 'applied', appliedDate: '1/11/2026, 3:00:00 pm' },
    { userID: 'asha@example.com', currentStatus: 'interviewing', appliedDate: '30/10/2026, 9:00:00 am' },
    { userID: 'asha@example.com', currentStatus: 'applied', appliedDate: '1/9/2026, 9:00:00 am' },
    { userID: 'asha@example.com', currentStatus: 'saved' },
    { userID: 'ravi@example.com', currentStatus: 'applied', appliedDate: '1/11/2026, 3:00:00 pm' },
  ]);
  const { deps, discord, flush, tick } = taggingSetup({ teamNumbers: ['918888888888'] });
  deps.team = createTeamDetector({ db, minGroups: 3, manualNumbers: ['918888888888'], now: () => NOW, logger: quiet });
  deps.sock.fetchAllGroups = async () => ({});
  const jid = '6020@g.us';
  const teammate = { participant: '918888888888@s.whatsapp.net' };
  await run(deps, [msg({ conversation: 'Hi, any update on my resume?' }, { jid, ts: TS })]);
  await run(deps, [msg({ conversation: 'Working on it, will update soon' }, { jid, key: teammate, ts: TS + 60 })]);
  await run(deps, [
    msg({ conversation: 'Can I get it today?' }, { jid, ts: TS + 3600 }),
    msg({ conversation: 'I have an interview Friday' }, { jid, ts: TS + 3660 }),
  ]);
  tick(60 * 60_000);
  await flush();
  assert.equal(discord.calls.posts.length, 3); // the team reply is stored but not posted
  const history = await db.collection('wa_history').find({ jid }).sort({ at: 1 }).toArray();
  assert.deepEqual(history.map((h) => [h.team, h.text]), [
    [false, 'Hi, any update on my resume?'], [true, 'Working on it, will update soon'],
    [false, 'Can I get it today?'], [false, 'I have an interview Friday'],
  ]);

  const group = await db.collection('wa_groups').findOne({ jid });
  const ai = fakeOpenAi();
  const handler = createDraftHandler({ db, applicationId: APP_ID, apiKey: 'sk-test', fetchImpl: ai.fetchImpl, now: () => NOW + 2 * 3600_000, logger: quiet });
  assert.equal(handler.handle({ type: 3, data: { custom_id: 'onb:resume:abc' } }), null); // not ours
  const res = handler.handle(click(group._id, ONBOARDING));
  assert.deepEqual(res.body, { type: 5, data: { flags: 64 } }); // answered at once, only the clicker sees it
  await res.after();
  const [openai, edit] = ai.calls;
  assert.equal(openai.body.model, 'gpt-4o-mini');
  assert.match(openai.body.messages[0].content, /Never use em dashes/);
  assert.equal(openai.body.messages[1].content, [
    [
      'About the client:', '- Name: Asha Rao (client #5972)', '- Plan: Executive', '- CSM: Subhangi Sharma',
      '- Onboarding: Resume in review with the client', '- Resume linked in dashboard: no',
      '- Applications: 2 in the last 7 days, 3 in total, 1 marked interviewing',
      '- Target profile (AI summary, start): Data Analyst, SQL and Power BI, 3 years.', '- Notes to AI: Remote only.',
    ].join('\n'),
    'Now: 2 Nov 17:30 IST',
    'Earlier chat, oldest first:\n"""\n[2 Nov 15:30] Client (Asha): Hi, any update on my resume?\n[2 Nov 15:31] Flashfire team: Working on it, will update soon\n"""',
    // Two client messages a minute apart are one turn.
    'Waiting for a reply:\n"""\n[2 Nov 16:30] Client (Asha): Can I get it today? / I have an interview Friday\n"""',
  ].join('\n\n'));
  assert.equal(edit.url, `https://discord.com/api/v10/webhooks/${APP_ID}/interaction-token-1/messages/@original`);
  assert.equal(edit.init.method, 'PATCH');
  assert.equal(edit.body.content, 'AI draft, check it before sending:\n```\nHi Asha, your resume is ready, I will share it today.\n```');
  assert.deepEqual(edit.body.allowed_mentions, { parse: [] });

  // A double click within a few seconds does not call OpenAI twice.
  const again = createDraftHandler({ db, applicationId: APP_ID, apiKey: 'sk-test', fetchImpl: ai.fetchImpl, now: () => NOW, logger: quiet });
  again.handle(click(group._id, ONBOARDING));
  assert.match(again.handle(click(group._id, ONBOARDING)).body.data.content, /Already writing/);
});

test('a long chat is trimmed to a budget: waiting messages first, then the newest earlier turns', () => {
  const at = (min) => new Date(NOW + min * 60_000);
  const history = [];
  for (let i = 0; i < 100; i++) {
    history.push({ at: at(i * 30), team: i % 2 === 1, sender: 'Asha', text: `message ${i} ${'x'.repeat(200)}` });
  }
  history.push({ at: at(3001), team: false, sender: 'Asha', text: 'final question?', quote: 'Flashfire Ops: your plan starts Monday' });
  const prompt = buildPrompt(history, { now: NOW });
  assert.ok(prompt.length < 10_000, `prompt is ${prompt.length} chars`);
  assert.match(prompt, /older turns left out/);
  assert.match(prompt, /message 99 /); // newest earlier turn kept
  assert.equal(/message 0 /.test(prompt), false); // oldest dropped
  assert.match(prompt, /Waiting for a reply:\n"""\n\[[^\]]+\] Client \(Asha\): \(replying to Flashfire Ops: your plan starts Monday\) final question\?/);
  assert.equal(mergeTurns([{ at: at(0), team: false, text: 'a' }, { at: at(30), team: false, text: 'b' }]).length, 2); // far apart, two turns
});

test('AI draft refuses a button from another channel, missing setup, and reports OpenAI failures', async () => {
  const { insertedId } = await db.collection('wa_groups').insertOne({ jid: '6021@g.us', discordChannelId: ONBOARDING });
  const ai = fakeOpenAi();
  const noKey = createDraftHandler({ db, applicationId: APP_ID, apiKey: '', fetchImpl: ai.fetchImpl, logger: quiet });
  assert.match(noKey.handle(click(insertedId, ONBOARDING)).body.data.content, /OPENAI_API_KEY/);
  const noApp = createDraftHandler({ db, applicationId: '', apiKey: 'sk', fetchImpl: ai.fetchImpl, logger: quiet });
  assert.match(noApp.handle(click(insertedId, ONBOARDING)).body.data.content, /DISCORD_APPLICATION_ID/);

  const h = createDraftHandler({ db, applicationId: APP_ID, apiKey: 'sk', fetchImpl: ai.fetchImpl, logger: quiet });
  await h.handle(click(insertedId, '990000000000000001')).after();
  assert.match(ai.calls.at(-1).body.content, /does not belong/);
  assert.equal(ai.calls.some((c) => c.url.includes('openai')), false);

  await h.handle(click(insertedId, ONBOARDING, { member: { user: { id: PRANJAL } } })).after();
  assert.match(ai.calls.at(-1).body.content, /No client messages/);

  await db.collection('wa_history').insertOne({ jid: '6021@g.us', msgId: 'x', at: new Date(NOW), team: false, sender: 'Asha', text: 'hello' });
  const broken = createDraftHandler({
    db, applicationId: APP_ID, apiKey: 'sk', logger: quiet,
    fetchImpl: async (url, init) => {
      if (String(url).includes('openai')) return { ok: false, status: 429, json: async () => ({ error: { message: 'rate limit' } }) };
      ai.calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    },
  });
  await broken.handle(click(insertedId, ONBOARDING)).after();
  assert.match(ai.calls.at(-1).body.content, /Could not write a draft/);
});

test('draft text cleanup', () => {
  assert.equal(cleanDraft('Sure \u2014 done\u2013today \u201cok\u201d it\u2019s fine\u2026'), 'Sure, done, today "ok" it\'s fine...');
  assert.equal(cleanDraft('"Hi Asha, all set."'), 'Hi Asha, all set.');
  assert.equal(cleanDraft('a ``` b'), "a ''' b");
});

// ── Client signals: roles, resume approval, complaints, and the buttons that act on them ──

const { createSignalEngine, validateSignals, suggestedNote, URGENT_RE, ensureSignalIndexes } = await import('../whatsappMirror/signals.js');
const { createActionHandler } = await import('../whatsappMirror/actions.js');
const { createClientFacts } = await import('../whatsappMirror/clientFacts.js');

/** Fake OpenAI for the classifier: returns the next queued answer for each call. */
function fakeClassifier(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const next = answers.shift() || { signals: [] };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(next) } }] }) };
  };
  return { calls, fetchImpl };
}
const errors = [];
const errLog = { ...quiet, error: (m) => errors.push(String(m)) };
const engineWith = (ai) => (clock) => createSignalEngine({
  db, apiKey: "sk-test", fetchImpl: ai.fetchImpl, now: clock, logger: errLog, facts: createClientFacts({ db, now: clock }),
});
const CSM_CLICKER = '123450000000000009';
const signalClick = (customId, channelId = ONBOARDING, clicker = CSM_CLICKER) => ({
  type: 3, channel_id: channelId, member: { user: { id: clicker } }, data: { custom_id: customId },
});
const tags = (discord) => discord.calls.messages.filter((m) => /reply to this client/.test(m.content));
const buttonIds = (m) => (m.components?.[0]?.components || []).map((b) => b.custom_id);

test('signals keep only known types with a quote the client really wrote', () => {
  const burst = [{ text: 'These are not my roles! I want data analyst jobs.' }, { text: 'Resume looks good, go ahead' }];
  const out = validateSignals({
    signals: [
      { type: 'role_mismatch', quote: 'these are not my roles', roles_wanted: 'Data Analyst' },
      { type: 'role_mismatch', quote: 'not my roles' }, // same type twice, first wins
      { type: 'resume_approved', quote: 'I approve everything' }, // invented quote
      { type: 'make_coffee', quote: 'go ahead' }, // unknown type
      { type: 'resume_approved', quote: 'Resume looks good' },
    ],
  }, burst);
  assert.deepEqual(out.map((s) => [s.type, s.quote]), [['role_mismatch', 'these are not my roles'], ['resume_approved', 'Resume looks good']]);
  assert.equal(out[0].details.rolesWanted, 'Data Analyst');
  assert.equal(validateSignals(null, burst).length, 0);
  assert.equal(suggestedNote({ rolesWanted: 'Data Analyst', rolesNotWanted: 'Data Engineer' }, '30 Dec'), 'Client wants Data Analyst roles, not Data Engineer (said on WhatsApp, 30 Dec).');
  assert.equal(suggestedNote({}, '30 Dec'), null);
  assert.ok(URGENT_RE.test('I want a refund now'));
  assert.ok(URGENT_RE.test('very disappointed with this'));
  assert.equal(URGENT_RE.test('can you cancel the interview call? I mean reschedule'), true); // the model decides; this only skips the wait
  assert.equal(URGENT_RE.test('thanks, all good'), false);
});

test('job roles: the first complaint is noted, the second within 14 days flags the AI summary with a Notes to AI button', async () => {
  await ensureSignalIndexes(db);
  await linkOnboarding();
  await db.collection('profiles').insertOne({ email: 'asha@example.com', aiNotes: { text: 'Remote only.' } });
  await db.collection('tracking_portal_users').insertOne({ email: 'subhangi@flashfirehq.com', name: 'Subhangi', role: 'csm', isActive: true, discordUserId: CSM_CLICKER });
  const ai = fakeClassifier([
    { signals: [{ type: 'role_mismatch', quote: 'these jobs are not my roles', roles_wanted: 'Data Analyst', roles_not_wanted: 'Data Engineer' }] },
    { signals: [{ type: 'role_mismatch', quote: 'again wrong roles', roles_wanted: 'Data Analyst', roles_not_wanted: 'Data Engineer' }] },
  ]);
  const { deps, discord, flush, tick } = taggingSetup({ teamNumbers: ['918888888888'], signals: engineWith(ai) });
  const jid = '6030@g.us';
  await run(deps, [msg({ conversation: 'Hi, these jobs are not my roles' }, { jid })]);
  await flush();
  assert.equal(ai.calls.length, 1);
  assert.equal(ai.calls[0].response_format.type, 'json_object');
  assert.match(ai.calls[0].messages[1].content, /Waiting for a reply:\n"""\n\[[^\]]+\] Client \(Asha\): Hi, these jobs are not my roles/);
  const first = tags(discord).at(-1);
  assert.match(first.content, /Job roles: Asha says the roles are off: "these jobs are not my roles"\. A second time within 14 days/);
  assert.deepEqual(buttonIds(first).length, 1); // AI draft only

  // Team answers, then the client complains again three days later.
  await run(deps, [msg({ conversation: 'Sorry, fixing it' }, { jid, ts: TS + 600, key: { participant: '918888888888@s.whatsapp.net' } })]);
  tick(3 * 86400_000);
  await run(deps, [msg({ conversation: 'again wrong roles, please check' }, { jid, ts: TS + 3 * 86400 + 600 })]);
  await flush();
  const second = tags(discord).at(-1);
  assert.match(second.content, /\*\*Job roles:\*\* Asha has said the roles are wrong 2 times in 14 days: "these jobs are not my roles" \(2 Nov\), "again wrong roles" \(5 Nov\)\. Please check the AI summary: https:\/\/ct\.example\/ai-summaries/);
  assert.match(second.content, /Suggested Notes to AI: "Client wants Data Analyst roles, not Data Engineer \(said on WhatsApp, 5 Nov\)\."/);
  const notesId = buttonIds(second).find((id) => id.startsWith('wa:notes:'));
  assert.ok(notesId);

  const patched = [];
  const actions = createActionHandler({ db, patchOnboardingJob: async (req) => patched.push(req), now: () => NOW, logger: quiet });
  assert.equal(await actions.handle({ type: 3, data: { custom_id: 'wa:draft:x' } }), null); // not ours
  assert.match((await actions.handle(signalClick(notesId, ONBOARDING, PRANJAL))).body.data.content, /Only a CSM, team lead or admin/);
  assert.match((await actions.handle(signalClick(notesId, '990000000000000001'))).body.data.content, /does not belong/);
  const done = await actions.handle(signalClick(notesId));
  assert.equal(done.body.data.flags, undefined); // visible to the channel
  assert.match(done.body.data.content, new RegExp(`<@${CSM_CLICKER}> added to Notes to AI for \\*\\*Asha Rao\\*\\*`));
  const profile = await db.collection('profiles').findOne({ email: 'asha@example.com' });
  assert.equal(profile.aiNotes.text, 'Remote only.\nClient wants Data Analyst roles, not Data Engineer (said on WhatsApp, 5 Nov).');
  assert.equal(profile.aiNotes.updatedBy, 'subhangi@flashfirehq.com (WhatsApp bot)');
  assert.equal(profile.summaryStale, true);
  assert.equal(await db.collection('wa_signals').countDocuments({ type: 'role_mismatch', status: 'open' }), 0); // count starts again
  assert.match((await actions.handle(signalClick(notesId))).body.data.content, /Already added to Notes to AI by subhangi@flashfirehq\.com/);
  assert.equal(patched.length, 0);
});

test('resume approved on WhatsApp gives a button that moves onboarding through the board code', async () => {
  await ensureSignalIndexes(db);
  await linkOnboarding();
  await db.collection('onboardingjobs').updateOne({ clientEmail: 'asha@example.com' }, { $set: { status: 'resume_in_review' } });
  await db.collection('tracking_portal_users').insertOne({ email: 'lead@flashfirehq.com', name: 'Lead', role: 'team_lead', isActive: true, discordUserId: CSM_CLICKER });
  const ai = fakeClassifier([{ signals: [{ type: 'resume_approved', quote: 'Resume looks good, go ahead' }] }]);
  const { deps, discord, flush } = taggingSetup({ signals: engineWith(ai) });
  await run(deps, [msg({ conversation: 'Resume looks good, go ahead' }, { jid: '6031@g.us' })]);
  await flush();
  const tag = tags(discord).at(-1);
  assert.match(tag.content, /\*\*Resume:\*\* Asha approved it on WhatsApp: "Resume looks good, go ahead"/);
  const approveId = buttonIds(tag).find((id) => id.startsWith('wa:approve:'));
  assert.ok(approveId);

  const patched = [];
  const job = await db.collection('onboardingjobs').findOne({ clientEmail: 'asha@example.com' });
  const actions = createActionHandler({
    db, now: () => NOW, logger: quiet,
    patchOnboardingJob: async (req, res) => {
      patched.push(req);
      await db.collection('onboardingjobs').updateOne({ _id: job._id }, { $set: { status: 'resume_approved' } });
      return res.status(200).json({ ok: true });
    },
  });
  const done = await actions.handle(signalClick(approveId));
  assert.match(done.body.data.content, /marked the resume approved for \*\*Asha Rao\*\*/);
  assert.deepEqual(patched[0].params, { id: String(job._id) });
  assert.deepEqual(patched[0].body, { status: 'resume_approved' });
  assert.deepEqual(patched[0].user, { email: 'lead@flashfirehq.com', name: 'Lead', role: 'team_lead', roles: [] });
  assert.match((await actions.handle(signalClick(approveId))).body.data.content, /Already handled/);

  // A refusal from the board is shown, nothing is marked.
  await db.collection('onboardingjobs').updateOne({ _id: job._id }, { $set: { status: 'resume_draft_done' } });
  await db.collection('wa_signals').updateMany({}, { $set: { status: 'open' } });
  const refusing = createActionHandler({ db, logger: quiet, patchOnboardingJob: async (req, res) => res.status(400).json({ error: 'Invalid status transition' }) });
  assert.match((await refusing.handle(signalClick(approveId))).body.data.content, /refused the change: Invalid status transition/);
  assert.equal((await db.collection('wa_signals').findOne({ type: 'resume_approved' })).status, 'open');
});

test('a complaint skips the quiet window and the cooldown, and tags the CSM and Pranjal together', async () => {
  await ensureSignalIndexes(db);
  await linkOnboarding();
  const ai = fakeClassifier([
    { signals: [{ type: 'no_applications', quote: 'when will you apply' }] },
    { signals: [{ type: 'unhappy', quote: 'I want a refund' }] },
  ]);
  await db.collection('jobdbs').insertOne({ userID: 'asha@example.com', currentStatus: 'applied', appliedDate: '1/11/2026, 3:00:00 pm' });
  const { deps, discord, flush, tick } = taggingSetup({ signals: engineWith(ai) });
  const jid = '6032@g.us';
  await run(deps, [msg({ conversation: 'when will you apply for me?' }, { jid })]);
  await flush();
  assert.match(tags(discord).at(-1).content, /\*\*Applications:\*\* 1 applied in the last 7 days, 1 in total\. Client: "when will you apply"/);

  tick(60_000); // inside the 30 minute cooldown
  await run(deps, [msg({ conversation: 'This is useless, I want a refund' }, { jid, ts: TS + 360 })]);
  assert.equal(await deps.notifier.sendDuePings(), 1, errors.join('; ')); // no 5 minute wait
  const urgent = tags(discord).at(-1);
  assert.ok(urgent.content.startsWith(`<@${SUBHANGI}> <@${PRANJAL}> please reply to this client on WhatsApp now.`));
  assert.match(urgent.content, /\*\*Unhappy client:\*\* "I want a refund"/);
  assert.deepEqual(urgent.allowedUserIds, [SUBHANGI, PRANJAL]);

  // A second complaint right away waits like any message: one urgent tag per cooldown.
  tick(60_000);
  await run(deps, [msg({ conversation: 'refund please' }, { jid })]);
  assert.equal(await deps.notifier.sendDuePings(), 0);
});

test('with no OpenAI key or a classifier error the plain tag still goes out', async () => {
  const broken = (clock) => createSignalEngine({
    db, apiKey: 'sk', now: clock, logger: quiet,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ error: { message: 'down' } }) }),
  });
  const { deps, discord, flush } = taggingSetup({ signals: broken });
  await run(deps, [msg({ conversation: 'hello' }, { jid: '6033@g.us' })]);
  await flush();
  const tag = tags(discord).at(-1);
  assert.equal(tag.content.split('\n').length, 1);
  assert.equal(buttonIds(tag).length, 1);
  const noKey = createSignalEngine({ db, apiKey: '', logger: quiet });
  assert.equal(await noKey.analyze({ jid: '6033@g.us' }, NOW), null);
});

// ── Client messages only: team detected by group membership ──

const { createTeamDetector, detectTeam } = await import('../whatsappMirror/team.js');

const P = (n, extra = {}) => ({ id: `${n}@s.whatsapp.net`, ...extra });
const GROUPS = {
  'g1@g.us': { participants: [P('911000000001'), P('912000000002', { lid: '55500002@lid' }), P('919000000001')] },
  'g2@g.us': { participants: [P('911000000001'), P('912000000002'), P('919000000002')] },
  'g3@g.us': { participants: [P('911000000001'), { id: '55500002@lid', phoneNumber: '912000000002@s.whatsapp.net' }, P('919000000003')] },
  'g4@g.us': { participants: [P('911000000001'), P('919000000004'), P('919000000004')] },
};

test('team = in at least N groups, counted once per group, phone and LID both kept', () => {
  const { ids, counts } = detectTeam(GROUPS, 3);
  assert.deepEqual([...ids].sort(), ['55500002', '911000000001', '912000000002']);
  assert.equal(counts.get('919000000004'), 1); // listed twice in one group, still one group
  assert.equal(detectTeam(GROUPS, 5).ids.size, 0);
});

test('detector: company number, manual numbers and detected team; refresh is cached and failures keep the last list', async () => {
  let clock = NOW;
  let calls = 0;
  let fail = false;
  const fetchGroups = async () => { calls++; if (fail) throw new Error('timed out'); return GROUPS; };
  const t = createTeamDetector({ db, minGroups: 3, manualNumbers: ['+91 98765 43210'], now: () => clock, logger: quiet });
  const from = (participant, extra = {}) => ({ key: { participant, ...extra } });
  assert.equal(await t.isTeam(from('', { fromMe: true }), fetchGroups), true);
  assert.equal(await t.isTeam(from('919876543210@s.whatsapp.net'), fetchGroups), true);
  assert.equal(calls, 0); // decided without asking WhatsApp
  assert.equal(await t.isTeam(from('911000000001:3@s.whatsapp.net'), fetchGroups), true);
  assert.equal(await t.isTeam(from('55500002@lid'), fetchGroups), true);
  assert.equal(await t.isTeam(from('919000000001@s.whatsapp.net'), fetchGroups), false);
  assert.equal(calls, 1);
  const meta = await db.collection('wa_meta').findOne({ _id: 'team' });
  assert.equal(meta.groups, 4);
  assert.equal(meta.members[0].groups, 4);

  clock += 31 * 60_000;
  fail = true;
  assert.equal(await t.isTeam(from('911000000001@s.whatsapp.net'), fetchGroups), true); // last list kept
  assert.equal(calls, 2);
  await t.isTeam(from('919000000001@s.whatsapp.net'), fetchGroups);
  assert.equal(calls, 2); // no retry storm right after a failure
});

test('team messages are hidden from Discord but still mark the client as answered', async () => {
  const { deps, discord, flush } = taggingSetup();
  deps.team = createTeamDetector({ db, minGroups: 3, now: () => NOW, logger: quiet });
  deps.sock.fetchAllGroups = async () => GROUPS;
  const jid = '5004@g.us';
  const teammate = { participant: '911000000001@s.whatsapp.net' };

  // A team message first creates nothing.
  await run(deps, [msg({ conversation: 'Hi, welcome to Flashfire' }, { jid, pushName: 'Ops', key: teammate })]);
  assert.equal(discord.calls.channels.length, 0);
  assert.equal((await db.collection('wa_mirrored').findOne({ chatJid: jid })).reason, 'team');

  await run(deps, [msg({ conversation: 'when will you apply?' }, { jid, key: { participant: '919000000001@s.whatsapp.net' } })]);
  assert.equal(discord.calls.posts.length, 1);
  assert.equal(discord.calls.posts[0].content, 'when will you apply?');
  await flush();
  assert.ok((await db.collection('wa_groups').findOne({ jid })).awaitingReplySince);

  await run(deps, [
    msg({ conversation: 'today' }, { jid, key: teammate }),
    msg({ conversation: 'from the company number' }, { jid, fromMe: true }),
  ]);
  assert.equal(discord.calls.posts.length, 1);
  assert.equal((await db.collection('wa_groups').findOne({ jid })).awaitingReplySince, null);
  assert.equal((await db.collection('wa_groups').findOne({ jid })).messages, 1);
});
