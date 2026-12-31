/**
 * Copies new WhatsApp group messages into Discord: one private text channel per
 * group, posted through that channel's webhook. Never sends anything to WhatsApp.
 * All I/O is injected so this runs in tests without Baileys sockets or Discord.
 */
import { extractMessageContent, getContentType } from 'baileys';
import { slugify } from '../discordBot/channelPlacement.js';
import { CHANNEL_VIEWER_PERMS, VIEW_CHANNEL } from '../discordBot/discordApi.js';
import { createSerialQueue } from '../discordBot/sweepRunner.js';
import { recordHistory } from './aiDraft.js';

// Discord's per-file cap: 10 MiB on a server without boosts, more with boosts.
// Set DISCORD_WHATSAPP_MAX_UPLOAD_MB to match the server.
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const CATEGORY_MAX = 50;
const MAX_CONTENT = 2000;
const POST_CONCURRENCY = 4;
const CATEGORY_TYPE = 4;
/** View Channel + Read Message History. */
const ROLE_PERMS = '66560';
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_WEBHOOK = 10015;
const TOO_LARGE = 40005;
const VIEW_ONCE_NOTE = '[view-once media, not available to linked devices]';

function createLimiter(max) {
  let active = 0;
  const waiting = [];
  return async (fn) => {
    if (active >= max) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next(); // hand the slot over, `active` stays the same
      else active--;
    }
  };
}

/** Queues shared by every upsert of one process: order per group, one channel creation at a time, capped posts. */
export function createMirrorState() {
  return { chats: new Map(), createQueue: createSerialQueue(), limit: createLimiter(POST_CONCURRENCY), names: new Map() };
}

function chatQueue(state, jid) {
  let queue = state.chats.get(jid);
  if (!queue) {
    queue = createSerialQueue();
    state.chats.set(jid, queue);
  }
  return queue;
}

export async function ensureMirrorIndexes(db) {
  await db.collection('wa_mirrored').createIndex({ chatJid: 1, msgId: 1 }, { unique: true });
  await db.collection('wa_mirrored').createIndex({ createdAt: 1, status: 1 });
  await db.collection('wa_groups').createIndex({ jid: 1 }, { unique: true });
  await db.collection('wa_groups').createIndex({ pingDueAt: 1 }, { sparse: true });
}

/** protobuf int64 fields arrive as numbers or Long objects. */
export function toNumber(value) {
  if (value && typeof value === 'object' && typeof value.toNumber === 'function') return value.toNumber();
  return Number(value) || 0;
}

const safeError = (err) => String(err?.message || err).slice(0, 300);

const userPart = (jid) => String(jid || '').split('@')[0].split(':')[0];

/** Discord rejects webhook names containing "discord" or "clyde". */
export function webhookUsername(sender) {
  const clean = String(sender || 'Unknown')
    .replace(/discord/gi, (m) => `${m.slice(0, 4)}0${m.slice(5)}`)
    .replace(/clyde/gi, (m) => `${m.slice(0, 4)}3`)
    .replace(/```|[\u0000-\u001f\u007f]/g, ' ')
    .trim() || 'Unknown';
  const suffix = ' (WhatsApp)';
  return `${clean.slice(0, 80 - suffix.length).trim()}${suffix}`;
}

export function splitContent(text, max = MAX_CONTENT) {
  const parts = [];
  let rest = String(text || '');
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    // Do not cut a surrogate pair (emoji) in half.
    if (cut === max && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut -= 1;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

const MEDIA_TYPES = {
  imageMessage: { label: 'image', ext: 'jpg' },
  videoMessage: { label: 'video', ext: 'mp4' },
  ptvMessage: { label: 'video', ext: 'mp4' },
  audioMessage: { label: 'audio', ext: 'm4a' },
  documentMessage: { label: 'document', ext: 'bin' },
  stickerMessage: { label: 'sticker', ext: 'webp' },
};

function fileName(type, media, msgId) {
  const { label, ext } = MEDIA_TYPES[type];
  if (type === 'documentMessage' && media.fileName) return String(media.fileName).replace(/[\\/\u0000-\u001f]/g, '_').slice(-100);
  const id = String(msgId).replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'file';
  if (type === 'audioMessage' && (media.ptt || /ogg/i.test(media.mimetype || ''))) return `voice-${id}.ogg`;
  const sub = /^[\w-]+\/([a-z0-9]{2,5})\b/i.exec(media.mimetype || '')?.[1]?.replace('jpeg', 'jpg').replace('mpeg', 'mp3').replace('quicktime', 'mov');
  return `${label}-${id}.${sub || ext}`;
}

function plainText(content) {
  if (!content) return '';
  const type = getContentType(content);
  if (type === 'conversation') return content.conversation || '';
  if (type === 'extendedTextMessage') return content.extendedTextMessage?.text || '';
  return content[type]?.caption || (MEDIA_TYPES[type] ? `[${MEDIA_TYPES[type].label}]` : '');
}

/**
 * What a message would look like in Discord, or null when there is nothing to mirror
 * (protocol, reaction, system and undecryptable messages).
 */
export function parseMessage(msg) {
  if (msg.key?.isViewOnce) return { text: VIEW_ONCE_NOTE, media: null, context: null };
  if (!msg.message) return null;
  const raw = msg.message.ephemeralMessage?.message || msg.message;
  const content = extractMessageContent(msg.message);
  const type = getContentType(content);
  if (!type) return null;
  const body = content[type];
  const viewOnce = raw.viewOnceMessage || raw.viewOnceMessageV2 || raw.viewOnceMessageV2Extension || body?.viewOnce;
  if (viewOnce) return { text: VIEW_ONCE_NOTE, media: null, context: body?.contextInfo || null };
  const context = body?.contextInfo || null;
  if (MEDIA_TYPES[type]) return { text: body.caption || '', media: { type, body }, context };

  let text = '';
  if (type === 'conversation') text = content.conversation;
  else if (type === 'extendedTextMessage') text = body.text;
  else if (type === 'contactMessage') text = `[contact: ${body.displayName || 'unnamed'}]`;
  else if (type === 'locationMessage') text = `[location: https://maps.google.com/?q=${body.degreesLatitude},${body.degreesLongitude}]`;
  else if (type.startsWith('pollCreationMessage')) text = `[poll] ${body.name || ''}\n${(body.options || []).map((o) => `- ${o.optionName}`).join('\n')}`;
  return text ? { text, media: null, context } : null;
}

function participantJid(key) {
  const alt = key?.participantAlt;
  return alt && alt.endsWith('@s.whatsapp.net') ? alt : key?.participant || alt || '';
}

function senderName(msg, deps) {
  if (msg.key.fromMe) return deps.me?.name || userPart(deps.me?.id) || 'Company number';
  const jid = participantJid(msg.key);
  return msg.pushName || userPart(jid) || 'Unknown';
}

function quoteLine(context, deps) {
  if (!context?.quotedMessage) return '';
  const jid = context.participant || '';
  const isMe = jid && userPart(jid) === userPart(deps.me?.id);
  const name = (isMe && deps.me?.name) || deps.state.names.get(jid) || userPart(jid) || 'someone';
  const excerpt = plainText(extractMessageContent(context.quotedMessage)).replace(/\s+/g, ' ').slice(0, 80);
  return `> replying to ${name}: ${excerpt}`;
}

function rememberName(msg, state) {
  if (!msg.pushName || msg.key.fromMe) return;
  for (const jid of [msg.key.participant, msg.key.participantAlt]) {
    if (jid) state.names.set(jid, msg.pushName);
  }
  while (state.names.size > 2000) state.names.delete(state.names.keys().next().value);
}

export function channelSlug(subject, jid) {
  return slugify(subject).slice(0, 90).replace(/-+$/, '') || `group-${userPart(jid).slice(-6)}`;
}

function overwrites({ guildId, roleId, botUserId }) {
  const list = [{ id: guildId, type: 0, allow: '0', deny: VIEW_CHANNEL }];
  // Without its own allow the bot (unless Administrator) could not see the channel it just hid.
  if (/^\d{5,25}$/.test(botUserId || '')) list.push({ id: botUserId, type: 1, allow: CHANNEL_VIEWER_PERMS, deny: '0' });
  if (/^\d{5,25}$/.test(roleId || '')) list.push({ id: roleId, type: 0, allow: ROLE_PERMS, deny: '0' });
  return list;
}

/** First "WhatsApp", "WhatsApp 2", ... category with room, created when all are full. */
async function findCategory(deps) {
  const { discord, config } = deps;
  const base = config.categoryName;
  const channels = await discord.listGuildChannels(config.guildId);
  const numbered = channels
    .filter((c) => c.type === CATEGORY_TYPE)
    .map((c) => {
      const name = String(c.name).trim().toLowerCase();
      if (name === base.toLowerCase()) return { id: c.id, index: 1 };
      if (!name.startsWith(`${base.toLowerCase()} `)) return null;
      const index = Number(name.slice(base.length + 1));
      return Number.isInteger(index) && index >= 2 ? { id: c.id, index } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.index - b.index);
  const room = numbered.find((cat) => channels.filter((c) => c.parent_id === cat.id).length < CATEGORY_MAX);
  if (room) return room.id;
  const next = numbered.length ? numbered[numbered.length - 1].index + 1 : 1;
  const created = await discord.createCategory(config.guildId, {
    name: next === 1 ? base : `${base} ${next}`,
    permissionOverwrites: overwrites(config),
  });
  return created.id;
}

const CLIENT_RECHECK_MS = 30 * 60_000;

/**
 * Matches the group to a dashboard client and, when the client has an onboarding channel,
 * moves the group there. Re-checked every CLIENT_RECHECK_MS until it lands in an onboarding
 * channel, so a client or channel made later is picked up. Best effort: a lookup failure
 * keeps the current channel.
 */
async function routeToClient(doc, deps) {
  if (!deps.clients) return doc;
  if (doc.channelSource === 'onboarding' && doc.clientCheckedAt) return doc;
  const checked = doc.clientCheckedAt ? new Date(doc.clientCheckedAt).getTime() : 0;
  if (checked && deps.now() - checked < CLIENT_RECHECK_MS) return doc;

  const groups = deps.db.collection('wa_groups');
  let client = null;
  try {
    client = await deps.clients.lookup(doc.subject);
  } catch (err) {
    deps.logger.error(`[whatsapp] client lookup failed (${doc.jid}): ${safeError(err)}`);
  }
  const set = {
    clientCheckedAt: new Date(deps.now()),
    clientName: client?.name || null,
    clientEmail: client?.email || null,
    clientNumber: client?.clientNumber ?? null,
    csmName: client?.csmName || null,
    csmDiscordUserId: client?.csmDiscordUserId || null,
    dashboardManager: client?.dashboardManager || null,
  };
  const target = client?.onboardingChannelId;
  if (target && target !== doc.discordChannelId) {
    let usable = false;
    try {
      usable = Boolean(await deps.discord.getChannel(target));
    } catch (err) {
      if (err?.status !== 404) throw err;
      deps.logger.warn(`[whatsapp] onboarding channel ${target} is gone, keeping the WhatsApp channel (${doc.jid})`);
    }
    if (usable) {
      const old = doc.channelSource !== 'onboarding' ? doc.discordChannelId : null;
      Object.assign(set, { discordChannelId: target, channelSource: 'onboarding', channelName: '' });
      await groups.updateOne({ jid: doc.jid }, { $set: set, $unset: { webhookId: '', webhookToken: '', accessVersion: '', introPostedAt: '' } });
      if (old) {
        try {
          await deps.discord.postMessage(old, { content: `This WhatsApp group now posts in the client's onboarding channel <#${target}>.` });
        } catch (err) {
          deps.logger.warn(`[whatsapp] could not leave a moved note in ${old}: ${safeError(err)}`);
        }
      }
      const next = { ...doc, ...set };
      delete next.webhookId;
      delete next.webhookToken;
      delete next.accessVersion;
      delete next.introPostedAt;
      return next;
    }
  }
  // A newly found CSM needs access to the channel: let the notifier run its setup again.
  const csmChanged = (doc.csmName || null) !== set.csmName || (doc.csmDiscordUserId || null) !== set.csmDiscordUserId;
  await groups.updateOne({ jid: doc.jid }, { $set: set, ...(csmChanged ? { $unset: { accessVersion: '' } } : {}) });
  const next = { ...doc, ...set };
  if (csmChanged) delete next.accessVersion;
  return next;
}

/**
 * The group's channel and webhook, created on first use. The client's onboarding channel is
 * used when there is one; otherwise a channel under the WhatsApp category. Each step is saved
 * as soon as it succeeds, so a crash or failure never leads to a second channel on retry.
 * Call only from the group's own queue.
 */
export async function ensureChannel(jid, deps) {
  const groups = deps.db.collection('wa_groups');
  let doc = await groups.findOneAndUpdate(
    { jid },
    { $setOnInsert: { jid, enabled: true, messages: 0, createdAt: new Date(deps.now()) } },
    { upsert: true, returnDocument: 'after' },
  );
  if (!doc.subject) {
    const subject = (await deps.sock.groupMetadata(jid))?.subject || userPart(jid);
    await groups.updateOne({ jid }, { $set: { subject } });
    doc = { ...doc, subject };
  }
  doc = await routeToClient(doc, deps);
  if (doc.discordChannelId && doc.webhookId && doc.webhookToken) return doc;

  let { discordChannelId, channelName } = doc;
  const { subject } = doc;
  if (!discordChannelId) {
    channelName = channelSlug(subject, jid);
    const channel = await deps.state.createQueue.run(async () =>
      deps.discord.createTextChannel(deps.config.guildId, {
        name: channelName,
        topic: `WhatsApp group: ${subject}`,
        parentId: await findCategory(deps),
        permissionOverwrites: overwrites(deps.config),
      }),
    );
    discordChannelId = channel.id;
    await groups.updateOne({ jid }, { $set: { discordChannelId, channelName, channelSource: 'whatsapp' } });
  }
  const hook = await deps.discord.createWebhook(discordChannelId, { name: 'WhatsApp mirror' });
  const update = { webhookId: hook.id, webhookToken: deps.box.seal(hook.token) };
  await groups.updateOne({ jid }, { $set: update });
  return { ...doc, discordChannelId, channelName, ...update };
}

/** Posts one Discord message, rebuilding a deleted webhook or channel once. */
async function post(jid, payload, deps) {
  const groups = deps.db.collection('wa_groups');
  for (let attempt = 0; ; attempt++) {
    try {
      const group = await ensureChannel(jid, deps);
      const token = deps.box.open(group.webhookToken);
      return await deps.state.limit(() => deps.discord.executeWebhook(group.webhookId, token, payload, { wait: true }));
    } catch (err) {
      const gone = err?.status === 404 && (err.code === UNKNOWN_CHANNEL || err.code === UNKNOWN_WEBHOOK);
      if (!gone || attempt > 1) throw err;
      // First try a new webhook on the same channel; if the channel is gone too, start over.
      const unset = { webhookId: '', webhookToken: '' };
      // A new channel needs its access and intro set up again.
      if (err.code === UNKNOWN_CHANNEL || attempt > 0) {
        Object.assign(unset, { discordChannelId: '', channelName: '', channelSource: '', accessVersion: '', introPostedAt: '' });
      }
      deps.logger.warn(`[whatsapp] Discord ${err.code} for ${jid}, recreating`);
      await groups.updateOne({ jid }, { $unset: unset });
    }
  }
}

async function loadAttachment(msg, media, deps) {
  const name = fileName(media.type, media.body, msg.key.id);
  const tooLarge = (bytes) => ({ note: `[attachment too large for Discord: ${name}, ${(bytes / 1024 / 1024).toFixed(1)} MB]` });
  const declared = toNumber(media.body.fileLength);
  if (declared > (deps.config?.maxAttachmentBytes || MAX_ATTACHMENT_BYTES)) return tooLarge(declared);
  try {
    const data = await deps.sock.downloadMedia(msg);
    if (data.length > (deps.config?.maxAttachmentBytes || MAX_ATTACHMENT_BYTES)) return tooLarge(data.length);
    return { file: { name, data, contentType: media.body.mimetype || undefined }, tooLarge: tooLarge(data.length).note };
  } catch (err) {
    deps.logger.error(`[whatsapp] media download failed (${msg.key.remoteJid} ${msg.key.id}): ${safeError(err)}`);
    return { note: `[attachment could not be downloaded: ${name}]`, error: `media download failed: ${safeError(err)}` };
  }
}

async function mirrorOne(msg, parsed, deps) {
  const jid = msg.key.remoteJid;
  const mirrored = deps.db.collection('wa_mirrored');
  const groups = deps.db.collection('wa_groups');
  const key = { chatJid: jid, msgId: msg.key.id };
  try {
    await mirrored.insertOne({ ...key, status: 'pending', createdAt: new Date(deps.now()) });
  } catch (err) {
    if (err?.code === 11000) return;
    throw err;
  }

  try {
    const group = await groups.findOne({ jid }, { projection: { enabled: 1 } });
    if (group?.enabled === false) {
      await mirrored.updateOne(key, { $set: { status: 'skipped' } });
      return;
    }
    const notify = async (label, fn) => {
      if (!deps.notifier) return;
      try {
        await fn(deps.notifier);
      } catch (err) {
        // Tagging is best effort: the message itself is already handled.
        deps.logger.error(`[whatsapp] ${label} failed (${jid}): ${safeError(err)}`);
        await groups.updateOne({ jid }, { $set: { lastError: `${label}: ${safeError(err)}` } });
      }
    };
    // Only client messages go to Discord. A team message still counts as the reply.
    const team = deps.team
      ? await deps.team.isTeam(msg, deps.sock.fetchAllGroups)
      : Boolean(msg.key.fromMe || deps.notifier?.isTeam?.(msg));
    // Both sides are kept as text so the AI draft sees the whole conversation.
    const label = parsed.media ? `[${MEDIA_TYPES[parsed.media.type].label}]` : '';
    await recordHistory(deps.db, {
      jid,
      msgId: msg.key.id,
      at: toNumber(msg.messageTimestamp) * 1000 || deps.now(),
      team,
      sender: team ? '' : senderName(msg, deps),
      text: [label, parsed.text].filter(Boolean).join(' '),
      quote: quoteLine(parsed.context, deps).replace(/^> replying to /, ''),
    }, deps.logger);
    if (team && deps.team) {
      await mirrored.updateOne(key, { $set: { status: 'skipped', reason: 'team' } });
      await notify('reply ping', async (n) => n.onMessage(msg, await groups.findOne({ jid }), null, { team: true }));
      return;
    }
    const channelGroup = await ensureChannel(jid, deps);
    await notify('channel access', (n) => n.ensureAccess(channelGroup));

    const attachment = parsed.media ? await loadAttachment(msg, parsed.media, deps) : {};
    const text = [quoteLine(parsed.context, deps), parsed.text, attachment.note].filter(Boolean).join('\n');
    const username = webhookUsername(senderName(msg, deps));
    const chunks = splitContent(text);
    if (!chunks.length) chunks.push('');

    let first;
    for (let i = 0; i < chunks.length; i++) {
      const files = i === 0 && attachment.file ? [attachment.file] : undefined;
      let sent;
      try {
        sent = await post(jid, { content: chunks[i], username, files }, deps);
      } catch (err) {
        // The server's upload limit can be lower than ours; keep the text at least.
        if (!files || (err?.status !== 413 && err?.code !== TOO_LARGE)) throw err;
        sent = await post(jid, { content: [chunks[i], attachment.tooLarge].filter(Boolean).join('\n').slice(0, MAX_CONTENT), username }, deps);
      }
      first ??= sent;
    }

    const at = new Date(deps.now());
    await mirrored.updateOne(key, {
      $set: { status: attachment.error ? 'failed' : 'sent', discordMessageId: first?.id || null, ...(attachment.error ? { error: attachment.error } : {}) },
    });
    await groups.updateOne({ jid }, { $inc: { messages: 1 }, $set: { lastMessageAt: at, lastError: attachment.error || null } });
    await notify('reply ping', async (n) => n.onMessage(msg, await groups.findOne({ jid }), first?.id, { text: parsed.text }));
  } catch (err) {
    const error = safeError(err);
    deps.logger.error(`[whatsapp] mirror failed (${jid} ${msg.key.id}): ${error}`);
    await mirrored.updateOne(key, { $set: { status: 'failed', error } });
    await groups.updateOne({ jid }, { $set: { lastError: error } });
  }
}

/**
 * @param {{messages: object[], type: string}} upsert Baileys `messages.upsert` payload
 * @param {{db: object, discord: object, box: object, state: ReturnType<typeof createMirrorState>,
 *   sock: {groupMetadata: Function, downloadMedia: Function}, config: {guildId: string, categoryName: string, roleId?: string, botUserId?: string},
 *   me?: {id?: string, name?: string}, now: () => number, connectedAt: number|Date, logger: Console,
 *   notifier?: ReturnType<typeof import('./notify.js').createNotifier>,
 *   team?: ReturnType<typeof import('./team.js').createTeamDetector>,
 *   clients?: ReturnType<typeof import('./clientLookup.js').createClientLookup>}} deps
 */
export async function handleUpsert({ messages, type }, deps) {
  if (type !== 'notify' && type !== 'append') return;
  const since = Math.floor(new Date(deps.connectedAt).getTime() / 1000) - 60;
  const jobs = [];
  // Enqueue synchronously so arrival order is kept per group.
  for (const msg of messages || []) {
    const jid = msg.key?.remoteJid;
    if (!jid?.endsWith('@g.us') || !msg.key.id) continue;
    if (toNumber(msg.messageTimestamp) < since) continue;
    rememberName(msg, deps.state);
    let parsed;
    try {
      parsed = parseMessage(msg);
    } catch (err) {
      deps.logger.error(`[whatsapp] unreadable message (${jid} ${msg.key.id}): ${safeError(err)}`);
      continue;
    }
    if (!parsed) continue;
    jobs.push(chatQueue(deps.state, jid).run(() => mirrorOne(msg, parsed, deps)));
  }
  const results = await Promise.allSettled(jobs);
  for (const r of results) {
    if (r.status === 'rejected') deps.logger.error(`[whatsapp] mirror bookkeeping failed: ${safeError(r.reason)}`);
  }
}

/** Keeps the stored subject and the channel name in step with WhatsApp renames. */
export async function handleGroupsUpdate(updates, deps) {
  const groups = deps.db.collection('wa_groups');
  await Promise.all((updates || []).filter((u) => u.id && u.subject).map((u) =>
    chatQueue(deps.state, u.id).run(async () => {
      const doc = await groups.findOne({ jid: u.id });
      if (!doc) return;
      // A new name can point at a different client number, so match again on the next message.
      await groups.updateOne({ jid: u.id }, { $set: { subject: u.subject }, $unset: { clientCheckedAt: '' } });
      // The onboarding bot owns the name of a client's onboarding channel.
      if (doc.channelSource === 'onboarding') return;
      const slug = channelSlug(u.subject, u.id);
      if (!doc.discordChannelId || slug === doc.channelName) return;
      try {
        await deps.discord.renameChannel(doc.discordChannelId, slug);
        await groups.updateOne({ jid: u.id }, { $set: { channelName: slug } });
      } catch (err) {
        deps.logger.error(`[whatsapp] channel rename failed (${u.id}): ${safeError(err)}`);
        await groups.updateOne({ jid: u.id }, { $set: { lastError: safeError(err) } });
      }
    }),
  ));
}
