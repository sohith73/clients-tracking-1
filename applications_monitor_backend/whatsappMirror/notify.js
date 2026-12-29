/**
 * Who gets pulled into each mirrored WhatsApp channel, and who is pinged when a client writes.
 *
 * - Watchers (the core team) get access to every channel and are tagged once when it is set up.
 * - The client's dashboard manager is found by matching the group subject to a client name,
 *   then mapped to a Discord username ("sonali" -> sonali16), and gets access too.
 * - When a client message arrives, the manager and the reply pings (Pranjal) are tagged with
 *   "please reply to this client on WhatsApp", once per unanswered burst, again after the cooldown.
 *   A message from the company number (or a listed team number) counts as the reply.
 *
 * Discord usernames are resolved to user IDs from the guild member list. A raw numeric ID works too.
 */

export const DEFAULT_WATCHERS = ['sohith73', 'ajrocks5711', 'adit89917', 'pranjal_2001', 'pranav_112299'];
export const DEFAULT_REPLY_PINGS = ['pranjal_2001'];
export const DEFAULT_MANAGERS = [
  { key: 'sonali', handle: 'sonali16' },
  { key: 'subhangi', handle: 'subhangisharma0966' },
];
export const DEFAULT_PING_COOLDOWN_MS = 30 * 60_000;

const MEMBER_TTL_MS = 30 * 60_000;
const CLIENT_TTL_MS = 10 * 60_000;
/** How long to wait before retrying a setup that could not resolve everyone. */
const SETUP_RETRY_MS = 30 * 60_000;
const ID_RE = /^\d{5,25}$/;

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

/**
 * The client whose full name appears in the group subject ("Flashfire x Asha Rao" -> Asha Rao).
 * A shorter name inside a longer one ("Asha" in "Asha Rao") gives way to the longer one;
 * two different clients in one subject return null rather than a guess.
 */
export function matchClient(subject, users) {
  const words = new Set(normalize(subject).split(' ').filter(Boolean));
  if (!words.size) return null;
  const hits = [];
  for (const u of users || []) {
    const tokens = normalize(u?.name).split(' ').filter(Boolean);
    if (!tokens.length) continue;
    // A one-word name must be long enough not to hit common words.
    if (tokens.length === 1 && tokens[0].length < 4) continue;
    if (tokens.every((t) => words.has(t))) hits.push({ u, tokens });
  }
  const kept = hits.filter((h) => !hits.some((o) => o.tokens.length > h.tokens.length && h.tokens.every((t) => o.tokens.includes(t))));
  const names = new Set(kept.map((h) => h.tokens.join(' ')));
  return names.size === 1 ? kept[0].u : null;
}

/** "Sonali Gupta" -> sonali16 using the manager map, or null. */
export function managerHandle(managerName, managers) {
  const words = normalize(managerName).split(' ').filter(Boolean);
  if (!words.length) return null;
  const hit = (managers || []).find((m) => words.includes(m.key) || compact(managerName).startsWith(m.key.replace(/ /g, '')));
  return hit ? hit.handle : null;
}

const mention = (id) => `<@${id}>`;
const userNumber = (jid) => String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');

/**
 * @param {{db: object, discord: object, logger?: Console, now?: () => number, config: {
 *   guildId: string, watchers?: string[], replyPings?: string[], managers?: Array<{key: string, handle: string}>,
 *   teamNumbers?: string[], pingCooldownMs?: number}}} deps
 */
export function createNotifier({ db, discord, logger = console, now = () => Date.now(), config }) {
  const watchers = config.watchers || DEFAULT_WATCHERS;
  const replyPings = config.replyPings || DEFAULT_REPLY_PINGS;
  const managers = config.managers || DEFAULT_MANAGERS;
  const teamNumbers = new Set(config.teamNumbers || []);
  const cooldownMs = config.pingCooldownMs ?? DEFAULT_PING_COOLDOWN_MS;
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

  let clients = null;
  let clientsAt = 0;
  async function clientList() {
    if (clients && now() - clientsAt < CLIENT_TTL_MS) return clients;
    clients = await db
      .collection('users')
      .find({ dashboardManager: { $exists: true, $nin: [null, '', ' '] } }, { projection: { name: 1, email: 1, dashboardManager: 1 } })
      .toArray();
    clientsAt = now();
    return clients;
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

  /** Client and manager for the group, matched once and kept on the group document. */
  async function clientFor(group) {
    if (group.clientMatchedAt) return group;
    const client = matchClient(group.subject, await clientList());
    const set = {
      clientMatchedAt: new Date(now()),
      clientName: client?.name || null,
      clientEmail: client?.email || null,
      dashboardManager: client?.dashboardManager?.trim() || null,
    };
    await groups().updateOne({ jid: group.jid }, { $set: set });
    return { ...group, ...set };
  }

  async function managerId(group) {
    const handle = managerHandle(group.dashboardManager, managers);
    if (!handle) return { id: null, handle: null };
    const { ids } = await resolveAll([handle]);
    return { id: ids[0] || null, handle };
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

    const group = await clientFor(groupDoc);
    const watch = await resolveAll(watchers);
    const manager = await managerId(group);
    const ids = [...new Set([...watch.ids, manager.id].filter(Boolean))];
    const missing = [...watch.missing, ...(manager.handle && !manager.id ? [manager.handle] : [])];

    if (ids.length) await discord.grantChannelAccess(group.discordChannelId, ids);
    if (!group.introPostedAt && ids.length) {
      const lines = [
        `New WhatsApp group mirrored here: **${group.subject || group.jid}**`,
        group.clientName ? `Client: ${group.clientName}` : 'Client: not matched to a dashboard client',
        manager.id ? `Dashboard manager: ${mention(manager.id)}` : `Dashboard manager: ${group.dashboardManager || 'unknown'}`,
        `Team: ${watch.ids.map(mention).join(' ')}`,
      ];
      await discord.postMessage(group.discordChannelId, { content: lines.join('\n'), allowedUserIds: ids });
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
   * Called after a message was mirrored. A team message marks the group answered;
   * a client message tags the manager and the reply pings, at most once per cooldown.
   */
  async function onMessage(msg, groupDoc, discordMessageId, { team = false } = {}) {
    if (!groupDoc?.discordChannelId) return;
    const at = now();
    if (team || isTeam(msg)) {
      if (groupDoc.awaitingReplySince) await groups().updateOne({ jid: groupDoc.jid }, { $set: { awaitingReplySince: null } });
      return;
    }
    const lastPing = groupDoc.lastPingAt ? new Date(groupDoc.lastPingAt).getTime() : 0;
    const waiting = Boolean(groupDoc.awaitingReplySince);
    if (waiting && at - lastPing < cooldownMs) return;

    const group = await clientFor(groupDoc);
    const manager = await managerId(group);
    const pings = await resolveAll(replyPings);
    const ids = [...new Set([manager.id, ...pings.ids].filter(Boolean))];
    const link = discordMessageId ? ` https://discord.com/channels/${config.guildId}/${group.discordChannelId}/${discordMessageId}` : '';
    const note = manager.id ? '' : `\n(Dashboard manager not matched${group.dashboardManager ? `: ${group.dashboardManager}` : ''})`;
    const content = `${ids.map(mention).join(' ')} please reply to this client on WhatsApp.${link}${note}`.trim();
    await discord.postMessage(group.discordChannelId, { content, allowedUserIds: ids });
    await groups().updateOne(
      { jid: group.jid },
      { $set: { lastPingAt: new Date(at), awaitingReplySince: groupDoc.awaitingReplySince || new Date(at) } },
    );
  }

  return { ensureAccess, onMessage, version };
}
