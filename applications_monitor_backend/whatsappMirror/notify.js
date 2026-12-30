/**
 * Who gets pulled into each mirrored WhatsApp channel, and who is pinged when a client writes.
 *
 * - Watchers (the core team) get access to every channel and are tagged once when it is set up.
 * - The client's CSM (see clientLookup.js) is mapped to a Discord user ("sonali" -> sonali16)
 *   and gets access too.
 * - Client messages are mirrored at once, but the CSM is tagged only after a quiet window
 *   (5 min after the client's latest message, 15 min at most after the first). A team reply in
 *   that window cancels the tag. The tag says "please reply to this client on WhatsApp", cc's the
 *   reply pings (Pranjal), carries an "AI draft" button, and repeats after the cooldown while the
 *   client is still waiting. A message from the company number (or a team number) is the reply.
 *
 * Discord usernames are resolved to user IDs from the guild member list. A raw numeric ID works too.
 */

import { resolveCsmDiscordId } from '../discordBot/csmMatch.js';

export const DEFAULT_WATCHERS = ['ajrocks5711', 'adit89917', 'pranjal_2001', 'pranav_112299'];
/** CSMs never tagged for WhatsApp (no WhatsApp access). Their clients' pings go to the reply pings instead. */
export const DEFAULT_EXCLUDED = ['sarah_ali'];
export const DEFAULT_REPLY_PINGS = ['pranjal_2001'];
export const DEFAULT_MANAGERS = [
  { key: 'sonali', handle: 'sonali16' },
  { key: 'subhangi', handle: 'subhangisharma0966' },
];
export const DEFAULT_PING_COOLDOWN_MS = 30 * 60_000;
/** Quiet time after the client's latest message before the CSM is tagged. */
export const DEFAULT_PING_DELAY_MS = 5 * 60_000;
/** A client who keeps writing is still answered: tag at most this long after the burst began. */
export const DEFAULT_PING_MAX_DELAY_MS = 15 * 60_000;
/** custom_id of the "AI draft" button: wa:draft:<wa_groups _id>. */
export const DRAFT_PREFIX = 'wa:draft:';

const MEMBER_TTL_MS = 30 * 60_000;
/** How long to wait before retrying a setup that could not resolve everyone. */
const SETUP_RETRY_MS = 30 * 60_000;
const ID_RE = /^\d{5,25}$/;
const PING_RETRIES = 3;
const PING_RETRY_MS = 2 * 60_000;

const safeError = (err) => String(err?.message || err).slice(0, 300);

export function normalize(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Username compare ignoring case and separators, so "adit 89917" finds "adit_89917" or "adit89917". */
const compact = (s) => normalize(s).replace(/ /g, '');

/** "a, b c" -> ['a', 'b', 'c']; unset or blank -> fallback. */
export function parseHandles(value, fallback = []) {
  if (value === undefined || value === null || !String(value).trim()) return [...fallback];
  return [...new Set(String(value).split(/[\s,]+/).map((s) => s.trim().replace(/^@/, '')).filter(Boolean))];
}

/** "sonali:sonali16, subhangi:subhangisharma0966" -> [{key, handle}]; unset or blank -> fallback. */
export function parseManagerMap(value, fallback = []) {
  if (value === undefined || value === null || !String(value).trim()) return fallback.map((m) => ({ ...m }));
  return String(value)
    .split(',')
    .map((pair) => pair.split(':').map((s) => s.trim()))
    .filter(([key, handle]) => key && handle)
    .map(([key, handle]) => ({ key: normalize(key), handle: handle.replace(/^@/, '') }));
}

/** Digits only, for comparing WhatsApp numbers in any format. */
export function parseNumbers(value) {
  return [...new Set(String(value || '').split(/[\s,]+/).map((s) => s.replace(/\D/g, '')).filter((s) => s.length >= 8))];
}

/** Discord user ID for a username (or a raw ID), or null when no single member matches. */
export function resolveHandle(handle, members) {
  const raw = String(handle || '').trim();
  if (ID_RE.test(raw)) return raw;
  const want = compact(raw);
  if (!want) return null;
  const hits = (members || []).filter((m) => m?.user?.id && compact(m.user.username) === want);
  return hits.length === 1 ? hits[0].user.id : null;
}

/** "Sonali Gupta" -> sonali16 using the manager map, or null. */
export function managerHandle(managerName, managers) {
  const words = normalize(managerName).split(' ').filter(Boolean);
  if (!words.length) return null;
  const hit = (managers || []).find((m) => words.includes(m.key) || compact(managerName).startsWith(m.key.replace(/ /g, '')));
  return hit ? hit.handle : null;
}

const mention = (id) => `<@${id}>`;

export function draftButton(groupId) {
  return [{ type: 1, components: [{ type: 2, style: 2, label: 'AI draft', custom_id: `${DRAFT_PREFIX}${groupId}` }] }];
}
const userNumber = (jid) => String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');

/**
 * @param {{db: object, discord: object, logger?: Console, now?: () => number, config: {
 *   guildId: string, watchers?: string[], replyPings?: string[], managers?: Array<{key: string, handle: string}>,
 *   teamNumbers?: string[], pingCooldownMs?: number, pingDelayMs?: number, pingMaxDelayMs?: number,
 *   excluded?: string[], draftButton?: boolean}}} deps
 */
export function createNotifier({ db, discord, logger = console, now = () => Date.now(), config }) {
  const watchers = config.watchers || DEFAULT_WATCHERS;
  const replyPings = config.replyPings || DEFAULT_REPLY_PINGS;
  const managers = config.managers || DEFAULT_MANAGERS;
  const excluded = config.excluded || DEFAULT_EXCLUDED;
  const teamNumbers = new Set(config.teamNumbers || []);
  const cooldownMs = config.pingCooldownMs ?? DEFAULT_PING_COOLDOWN_MS;
  const delayMs = config.pingDelayMs ?? DEFAULT_PING_DELAY_MS;
  const maxDelayMs = Math.max(delayMs, config.pingMaxDelayMs ?? DEFAULT_PING_MAX_DELAY_MS);
  const withButton = config.draftButton !== false;
  // Changing who is watched re-runs the setup on every channel, once.
  const version = JSON.stringify([watchers, managers]);
  const groups = () => db.collection('wa_groups');

  let members = null;
  let membersAt = 0;
  async function guildMembers() {
    if (members && now() - membersAt < MEMBER_TTL_MS) return members;
    try {
      members = (await discord.listGuildMembers(config.guildId, { limit: 5000 })) || [];
      membersAt = now();
    } catch (err) {
      logger.error(`[whatsapp] member list failed: ${safeError(err)}`);
      members ??= [];
    }
    return members;
  }

  /** Resolves handles to IDs, reporting the ones that are not in the guild. */
  async function resolveAll(handles) {
    const list = await guildMembers();
    const ids = [];
    const missing = [];
    for (const h of handles) {
      const id = resolveHandle(h, list);
      if (id) ids.push(id);
      else missing.push(h);
    }
    return { ids: [...new Set(ids)], missing };
  }

  /**
   * The client's CSM as a Discord user. In order: the portal user's discordUserId, the name map
   * (Sonali -> sonali16, Subhangi -> subhangisharma0966), then a unique name match in the server.
   * The CSM comes from onboardingjobs; the dashboard manager is the fallback when there is none.
   */
  async function managerId(group) {
    const found = await findManager(group);
    if (!found.id || !excluded.length) return found;
    const skip = new Set((await resolveAll(excluded)).ids);
    return skip.has(found.id) ? { id: null, handle: null, name: found.name, excluded: true } : found;
  }

  async function findManager(group) {
    if (group.csmDiscordUserId) return { id: group.csmDiscordUserId, handle: null, name: group.csmName };
    const name = group.csmName || group.dashboardManager || '';
    if (!name) return { id: null, handle: null, name: null };
    const handle = managerHandle(name, managers);
    if (handle) {
      const { ids } = await resolveAll([handle]);
      return { id: ids[0] || null, handle, name };
    }
    const byName = resolveCsmDiscordId({ portalUser: null, members: await guildMembers(), fallbackName: name });
    return { id: byName.userId, handle: null, name };
  }

  /**
   * Gives watchers and the manager access to the channel and tags them once.
   * Cheap when already done: only reads fields on the group document it is given.
   */
  async function ensureAccess(groupDoc) {
    if (!groupDoc?.discordChannelId) return groupDoc;
    if (groupDoc.accessVersion === version) return groupDoc;
    const checked = groupDoc.accessCheckedAt ? new Date(groupDoc.accessCheckedAt).getTime() : 0;
    if (groupDoc.accessVersion && now() - checked < SETUP_RETRY_MS) return groupDoc;

    const group = groupDoc;
    const watch = await resolveAll(watchers);
    const manager = await managerId(group);
    const ids = [...new Set([...watch.ids, manager.id].filter(Boolean))];
    const missing = [...watch.missing, ...(manager.handle && !manager.id ? [manager.handle] : [])];

    if (ids.length) await discord.grantChannelAccess(group.discordChannelId, ids);
    if (!group.introPostedAt && ids.length) {
      const client = group.clientName
        ? `${group.clientName}${group.clientNumber ? ` (#${group.clientNumber})` : ''}`
        : 'not matched to a dashboard client';
      // Only the CSM is tagged. The team still gets access silently, and is tagged only when there is no CSM to tag.
      const lines = [
        `WhatsApp group linked here: **${group.subject || group.jid}**`,
        `Client: ${client}`,
        manager.id
          ? `CSM: ${mention(manager.id)}`
          : `CSM: ${manager.name || 'unknown'} (${manager.excluded ? 'not tagged for WhatsApp' : 'not found on Discord'})`,
        // `Team: ${watch.ids.map(mention).join(' ')}`,
      ];
      if (!manager.id && watch.ids.length) lines.push(`Team: ${watch.ids.map(mention).join(' ')}`);
      const tagged = manager.id ? [manager.id] : watch.ids;
      await discord.postMessage(group.discordChannelId, { content: lines.join('\n'), allowedUserIds: tagged });
    }
    const set = {
      accessCheckedAt: new Date(now()),
      accessUserIds: ids,
      // Anyone missing (not in the server yet) is retried after SETUP_RETRY_MS.
      accessVersion: missing.length ? `partial:${version}` : version,
      accessMissing: missing,
    };
    if (ids.length && !group.introPostedAt) set.introPostedAt = new Date(now());
    await groups().updateOne({ jid: group.jid }, { $set: set });
    if (missing.length) logger.warn(`[whatsapp] not in the Discord server: ${missing.join(', ')}`);
    return { ...group, ...set };
  }

  const isTeam = (msg) => {
    if (msg.key?.fromMe) return true;
    return [msg.key?.participant, msg.key?.participantAlt].some((jid) => teamNumbers.has(userNumber(jid)));
  };

  /**
   * Called after a message was mirrored. A team message marks the group answered and cancels a
   * pending tag. A client message schedules the tag (sent by sendDuePings), pushing it back while
   * the client keeps writing, never past maxDelayMs after the first message of the burst.
   */
  async function onMessage(msg, groupDoc, discordMessageId, { team = false } = {}) {
    if (!groupDoc?.jid) return;
    const at = now();
    if (team || isTeam(msg)) {
      if (groupDoc.awaitingReplySince || groupDoc.pingDueAt) {
        await groups().updateOne(
          { jid: groupDoc.jid },
          { $set: { awaitingReplySince: null }, $unset: { pingDueAt: '', pingBurstAt: '', pingMessageId: '' } },
        );
      }
      return;
    }
    if (!groupDoc.discordChannelId) return;
    const lastPing = groupDoc.lastPingAt ? new Date(groupDoc.lastPingAt).getTime() : 0;
    if (groupDoc.awaitingReplySince && at - lastPing < cooldownMs) return;

    const burstAt = groupDoc.pingDueAt && groupDoc.pingBurstAt ? new Date(groupDoc.pingBurstAt).getTime() : at;
    const set = { pingDueAt: new Date(Math.min(at + delayMs, burstAt + maxDelayMs)) };
    if (burstAt === at) Object.assign(set, { pingBurstAt: new Date(at), pingMessageId: discordMessageId || null });
    await groups().updateOne({ jid: groupDoc.jid }, { $set: set });
  }

  /** Posts the tag for one group whose quiet window is over. */
  async function sendPing(group, burstAt, discordMessageId) {
    const manager = await managerId(group);
    const cc = (await resolveAll(replyPings)).ids.filter((id) => id !== manager.id);
    const ids = [...new Set([manager.id, ...cc].filter(Boolean))];
    const link = discordMessageId ? ` https://discord.com/channels/${config.guildId}/${group.discordChannelId}/${discordMessageId}` : '';
    // With no CSM to tag, the reply pings are asked directly instead of being cc'd.
    const lead = manager.id ? [manager.id] : cc;
    const rest = manager.id ? cc : [];
    const who = lead.length ? `${lead.map(mention).join(' ')} please` : 'Please';
    const ccLine = rest.length ? ` cc ${rest.map(mention).join(' ')}` : '';
    const note = manager.id || manager.excluded ? '' : `\n(CSM not found on Discord${manager.name ? `: ${manager.name}` : ''})`;
    const content = `${who} reply to this client on WhatsApp.${ccLine}${link}${note}`;
    await discord.postMessage(group.discordChannelId, {
      content,
      allowedUserIds: ids,
      ...(withButton && group._id ? { components: draftButton(String(group._id)) } : {}),
    });
    await groups().updateOne(
      { jid: group.jid },
      { $set: { lastPingAt: new Date(now()), awaitingReplySince: group.awaitingReplySince || new Date(burstAt) } },
    );
  }

  /**
   * Sends every tag whose window is over. Each group is claimed atomically, so two runs (or two
   * servers) never tag twice. Run on a timer. Returns how many were sent.
   */
  async function sendDuePings() {
    let sent = 0;
    for (;;) {
      const claimed = await groups().findOneAndUpdate(
        { pingDueAt: { $lte: new Date(now()) } },
        { $unset: { pingDueAt: '', pingBurstAt: '', pingMessageId: '' } },
        { sort: { pingDueAt: 1 }, returnDocument: 'before' },
      );
      if (!claimed) return sent;
      if (!claimed.discordChannelId || claimed.enabled === false) continue;
      const burstAt = claimed.pingBurstAt ? new Date(claimed.pingBurstAt).getTime() : now();
      try {
        await sendPing(claimed, burstAt, claimed.pingMessageId);
        if (claimed.pingRetries) await groups().updateOne({ jid: claimed.jid }, { $unset: { pingRetries: '' } });
        sent++;
      } catch (err) {
        logger.error(`[whatsapp] reply ping failed (${claimed.jid}): ${safeError(err)}`);
        // Put it back for a later run, a few times, unless a newer message already rescheduled it.
        const retries = (claimed.pingRetries || 0) + 1;
        const retry = retries <= PING_RETRIES
          ? { pingDueAt: new Date(now() + PING_RETRY_MS), pingBurstAt: new Date(burstAt), pingMessageId: claimed.pingMessageId || null, pingRetries: retries }
          : { pingRetries: 0 };
        await groups().updateOne(
          { jid: claimed.jid, pingDueAt: { $exists: false } },
          { $set: { lastError: `reply ping: ${safeError(err)}`, ...retry } },
        );
      }
    }
  }

  return { ensureAccess, onMessage, sendDuePings, isTeam, version };
}
