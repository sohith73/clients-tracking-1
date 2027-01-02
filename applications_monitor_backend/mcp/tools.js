/**
 * Tools of the Claude connector: read WhatsApp groups and messages, read the client database
 * (read only, see guard.js) and send a WhatsApp message to a mirrored client group.
 * Pure functions over an injected db and WhatsApp bridge, so tests run them without a socket.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { cleanDraft, recordHistory } from '../whatsappMirror/aiDraft.js';
import { createClientFacts, factLines } from '../whatsappMirror/clientFacts.js';
import { GuardError, allowedCollections, assertCollection, assertPipeline, assertSafe, fromJson, redact } from './guard.js';

export class ToolError extends Error {}

export const SEND_TEXT_MAX = 4096;
export const DEFAULT_SENDS_PER_HOUR = 30;
/** The same text to the same group inside this window is refused, so a retry never double-sends. */
export const DUPLICATE_WINDOW_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const GROUP_PROJECTION = { webhookToken: 0, webhookId: 0, accessVersion: 0 };

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lower = (s) => String(s || '').trim().toLowerCase();
const ist = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : null);
const iso = (d) => (d ? new Date(d).toISOString() : null);

function groupView(g) {
  return {
    group_id: g.jid,
    name: g.subject || null,
    client: g.clientName || null,
    client_email: g.clientEmail || null,
    client_number: g.clientNumber ?? null,
    csm: g.csmName || null,
    mirroring: g.enabled !== false,
    messages_mirrored: g.messages || 0,
    last_message_at: iso(g.lastMessageAt),
    last_message_ist: ist(g.lastMessageAt),
    waiting_for_team_reply_since: iso(g.awaitingReplySince),
    waiting_for_team_reply_since_ist: ist(g.awaitingReplySince),
  };
}

function historyView(h) {
  return {
    at: iso(h.at),
    at_ist: ist(h.at),
    from: h.team ? 'Flashfire team' : (h.sender || 'Client'),
    text: h.text,
    ...(h.quote ? { replying_to: h.quote } : {}),
  };
}

/** A group id, or a name that matches exactly one group (subject, client name or channel). */
export async function resolveGroup(db, ref) {
  const s = String(ref || '').trim();
  if (!s) throw new ToolError('group is required: a group id (ends with @g.us) or the group or client name');
  const groups = db.collection('wa_groups');
  if (s.endsWith('@g.us')) {
    const g = await groups.findOne({ jid: s }, { projection: GROUP_PROJECTION });
    if (!g) throw new ToolError(`No mirrored WhatsApp group has the id ${s}`);
    return g;
  }
  const rx = new RegExp(escapeRegex(s), 'i');
  const found = await groups
    .find({ $or: [{ subject: rx }, { clientName: rx }, { channelName: rx }] }, { projection: GROUP_PROJECTION })
    .sort({ lastMessageAt: -1 })
    .limit(8)
    .toArray();
  if (found.length === 1) return found[0];
  if (!found.length) throw new ToolError(`No WhatsApp group matches "${s}". Use list_groups to search.`);
  const exact = found.filter((g) => lower(g.subject) === lower(s) || lower(g.clientName) === lower(s));
  if (exact.length === 1) return exact[0];
  throw new ToolError(
    `"${s}" matches ${found.length} groups: ${found.map((g) => `${g.subject || g.clientName} (${g.jid})`).join('; ')}. Pass the group id instead.`,
  );
}

export async function ensureMcpIndexes(db) {
  await db.collection('mcp_sends').createIndex({ hash: 1, at: -1 });
  await db.collection('mcp_sends').createIndex({ at: -1 });
  // Two identical sends can never be in flight at once.
  await db.collection('mcp_sends').createIndex({ hash: 1 }, { unique: true, partialFilterExpression: { status: 'sending' }, name: 'one_in_flight' });
  await db.collection('mcp_audit').createIndex({ at: 1 }, { expireAfterSeconds: 180 * 86_400, name: 'at_ttl' });
}

/**
 * @param {object} deps
 * @param {() => object} deps.getDb
 * @param {{status: () => object, sendText: (jid: string, text: string) => Promise<{id: string}>}} deps.whatsapp
 * @param {{sendsPerHour?: number, sendEnabled?: boolean, collections?: Set<string>}} [deps.config]
 */
export function createTools({ getDb, whatsapp, config = {}, now = () => Date.now(), logger = console }) {
  const collections = config.collections || allowedCollections();
  const sendsPerHour = config.sendsPerHour > 0 ? config.sendsPerHour : DEFAULT_SENDS_PER_HOUR;
  const db = () => {
    const d = getDb();
    if (!d) throw new ToolError('The database is not connected yet, try again in a moment');
    return d;
  };
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const jsonObject = z.record(z.string(), z.any());

  const tools = [
    {
      name: 'whatsapp_status',
      title: 'WhatsApp connection status',
      description: 'Is the Flashfire WhatsApp number connected, which number is linked, and how many client groups are waiting for a team reply.',
      annotations: readOnly,
      inputSchema: {},
      async run() {
        const s = whatsapp.status();
        const groups = db().collection('wa_groups');
        const [total, waiting] = await Promise.all([
          groups.countDocuments(),
          groups.countDocuments({ awaitingReplySince: { $ne: null }, enabled: { $ne: false } }),
        ]);
        return {
          connected: s.state === 'open',
          state: s.state,
          linked_number: s.me?.id ? String(s.me.id).split(':')[0].split('@')[0] : null,
          linked_name: s.me?.name || null,
          connected_since: iso(s.connectedAt),
          last_event_at: iso(s.lastEventAt),
          last_error: s.lastError || null,
          can_send: s.state === 'open' && config.sendEnabled !== false,
          groups_total: total,
          groups_waiting_for_reply: waiting,
        };
      },
    },
    {
      name: 'list_groups',
      title: 'List WhatsApp client groups',
      description:
        'Lists the client WhatsApp groups the Flashfire number is in. Search by group, client or CSM name. '
        + 'Set waiting_for_reply to see groups where the client wrote last and the team has not replied yet (oldest first).',
      annotations: readOnly,
      inputSchema: {
        query: z.string().max(100).optional().describe('Part of the group name, client name or CSM name'),
        waiting_for_reply: z.boolean().optional().describe('Only groups waiting for a team reply'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 25'),
      },
      async run({ query, waiting_for_reply: waiting, limit = 25 }) {
        const filter = {};
        if (query) {
          const rx = new RegExp(escapeRegex(query), 'i');
          filter.$or = [{ subject: rx }, { clientName: rx }, { csmName: rx }, { channelName: rx }];
        }
        if (waiting) Object.assign(filter, { awaitingReplySince: { $ne: null }, enabled: { $ne: false } });
        const rows = await db()
          .collection('wa_groups')
          .find(filter, { projection: GROUP_PROJECTION })
          .sort(waiting ? { awaitingReplySince: 1 } : { lastMessageAt: -1 })
          .limit(limit)
          .toArray();
        return { count: rows.length, groups: rows.map(groupView) };
      },
    },
    {
      name: 'read_messages',
      title: 'Read a WhatsApp group',
      description:
        'Reads the stored conversation of one client group, oldest to newest: client messages and team replies as text '
        + '(media shows as [Image], [Document] and so on). Messages are kept for 90 days.',
      annotations: readOnly,
      inputSchema: {
        group: z.string().min(1).describe('Group id (ends with @g.us) or the group or client name'),
        limit: z.number().int().min(1).max(200).optional().describe('How many of the latest messages. Default 50'),
        before: z.string().optional().describe('ISO date: only messages before this time, to page back'),
        since: z.string().optional().describe('ISO date: only messages from this time on'),
      },
      async run({ group, limit = 50, before, since }) {
        const g = await resolveGroup(db(), group);
        const at = {};
        if (before) at.$lt = parseDate(before, 'before');
        if (since) at.$gte = parseDate(since, 'since');
        const rows = await db()
          .collection('wa_history')
          .find({ jid: g.jid, ...(Object.keys(at).length ? { at } : {}) })
          .sort({ at: -1 })
          .limit(limit)
          .toArray();
        rows.reverse();
        return {
          group: groupView(g),
          count: rows.length,
          messages: rows.map(historyView),
          ...(rows.length === limit ? { older: `More messages exist. Call again with before=${iso(rows[0].at)}` } : {}),
        };
      },
    },
    {
      name: 'search_messages',
      title: 'Search WhatsApp messages',
      description: 'Finds messages containing some text across all client groups (or one group), newest first.',
      annotations: readOnly,
      inputSchema: {
        text: z.string().min(2).max(200).describe('Words to look for, case does not matter'),
        group: z.string().optional().describe('Limit to one group: id or name'),
        from: z.enum(['client', 'team', 'any']).optional().describe('Default any'),
        days: z.number().int().min(1).max(90).optional().describe('How far back. Default 30'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 40'),
      },
      async run({ text, group, from = 'any', days = 30, limit = 40 }) {
        const filter = { text: new RegExp(escapeRegex(text), 'i'), at: { $gte: new Date(now() - days * DAY_MS) } };
        if (group) filter.jid = (await resolveGroup(db(), group)).jid;
        if (from !== 'any') filter.team = from === 'team';
        const rows = await db().collection('wa_history').find(filter).sort({ at: -1 }).limit(limit).toArray();
        const names = await groupNames(db(), rows.map((r) => r.jid));
        return {
          count: rows.length,
          matches: rows.map((r) => ({ group_id: r.jid, group: names.get(r.jid) || null, ...historyView(r) })),
        };
      },
    },
    {
      name: 'client_overview',
      title: 'Client overview for a group',
      description:
        'Everything the dashboard knows about the client behind a WhatsApp group: plan, onboarding stage, resume, '
        + 'target roles from the AI summary, Notes to AI, applications (last 7 days and total), interviews, and open signals '
        + '(role complaints, unhappy, resume approval) picked up from their messages.',
      annotations: readOnly,
      inputSchema: { group: z.string().min(1).describe('Group id or the group or client name') },
      async run({ group }) {
        const g = await resolveGroup(db(), group);
        const facts = await createClientFacts({ db: db(), now }).load(g);
        const signals = await db()
          .collection('wa_signals')
          .find({ jid: g.jid, at: { $gte: new Date(now() - 30 * DAY_MS) } })
          .sort({ at: -1 })
          .limit(20)
          .toArray();
        return {
          group: groupView(g),
          client: redact(facts),
          summary_lines: factLines(facts),
          signals_last_30_days: signals.map(signalView),
        };
      },
    },
    {
      name: 'list_signals',
      title: 'Client signals',
      description:
        'Signals the bot picked up from client messages: role_mismatch (wrong job roles), resume_approved, resume_changes, '
        + 'interview_update, unhappy, no_applications. Each has the client quote. Good for "who is unhappy this week".',
      annotations: readOnly,
      inputSchema: {
        type: z.enum(['role_mismatch', 'resume_approved', 'resume_changes', 'interview_update', 'unhappy', 'no_applications']).optional(),
        status: z.enum(['open', 'applied', 'any']).optional().describe('Default open'),
        days: z.number().int().min(1).max(90).optional().describe('Default 14'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 40'),
      },
      async run({ type, status = 'open', days = 14, limit = 40 }) {
        const filter = { at: { $gte: new Date(now() - days * DAY_MS) } };
        if (type) filter.type = type;
        if (status !== 'any') filter.status = status;
        const rows = await db().collection('wa_signals').find(filter).sort({ at: -1 }).limit(limit).toArray();
        const names = await groupNames(db(), rows.map((r) => r.jid));
        return { count: rows.length, signals: rows.map((r) => ({ group_id: r.jid, group: names.get(r.jid) || null, ...signalView(r) })) };
      },
    },
    {
      name: 'send_whatsapp_message',
      title: 'Send a WhatsApp message',
      description:
        'Sends a text message from the Flashfire WhatsApp number into one client group. Only groups the number is already in. '
        + 'Before calling this, show the user the exact group and text and get a clear yes. Write like a person on the team: '
        + 'short, warm, professional, no em dashes, no markdown. The same text to the same group is refused for 10 minutes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        group: z.string().min(1).describe('Group id (preferred) or the exact group or client name'),
        text: z.string().min(1).max(SEND_TEXT_MAX).describe('The message, exactly as the client should see it'),
      },
      async run({ group, text }) {
        if (config.sendEnabled === false) throw new ToolError('Sending is turned off on the server (WHATSAPP_MCP_SEND=false)');
        const d = db();
        const g = await resolveGroup(d, group);
        if (g.enabled === false) throw new ToolError(`Mirroring is off for "${g.subject}". Turn it on in the portal before messaging this group.`);
        if (whatsapp.status().state !== 'open') throw new ToolError('WhatsApp is not connected right now. Check whatsapp_status.');
        const clean = cleanDraft(text);
        if (!clean) throw new ToolError('The message is empty');
        const sends = d.collection('mcp_sends');
        const at = now();
        const lastHour = await sends.countDocuments({ status: 'sent', at: { $gte: new Date(at - 3600_000) } });
        if (lastHour >= sendsPerHour) throw new ToolError(`Send limit reached: ${sendsPerHour} messages in the last hour. Try later.`);
        const hash = createHash('sha256').update(`${g.jid}\n${clean}`).digest('hex');
        const dup = await sends.findOne({ hash, status: { $in: ['sending', 'sent'] }, at: { $gte: new Date(at - DUPLICATE_WINDOW_MS) } });
        if (dup) {
          const mins = Math.max(1, Math.round((at - new Date(dup.at).getTime()) / 60_000));
          throw new ToolError(`This exact message was already sent to "${g.subject}" ${mins} min ago, so it was not sent again.`);
        }
        let id;
        try {
          ({ insertedId: id } = await sends.insertOne({ jid: g.jid, group: g.subject || null, text: clean, hash, status: 'sending', at: new Date(at) }));
        } catch (err) {
          if (err?.code === 11000) throw new ToolError('The same message is being sent right now, so it was not sent twice.');
          throw err;
        }
        let sent;
        try {
          sent = await whatsapp.sendText(g.jid, clean);
        } catch (err) {
          const reason = String(err?.message || err).slice(0, 200);
          await sends.updateOne({ _id: id }, { $set: { status: 'failed', error: reason } });
          throw new ToolError(`WhatsApp did not take the message: ${reason}`);
        }
        await sends.updateOne({ _id: id }, { $set: { status: 'sent', msgId: sent?.id || null, sentAt: new Date(now()) } });
        // The mirror records it too when WhatsApp echoes it back; the write is keyed on the message id so it lands once.
        if (sent?.id) await recordHistory(d, { jid: g.jid, msgId: sent.id, at, team: true, sender: '', text: clean }, logger);
        return { sent: true, group: g.subject || null, group_id: g.jid, text: clean, message_id: sent?.id || null, at_ist: ist(at) };
      },
    },
    {
      name: 'db_collections',
      title: 'Database collections',
      description:
        'Lists the readable collections of the client tracking database with document counts and the field names of one sample document. '
        + 'Start here before db_find or db_aggregate. Key ones: dashboardtrackings (clients: plan, status, CSM, payments), '
        + 'users (client dashboard accounts), profiles (AI summary, Notes to AI), jobdbs (jobs per client: userID = client email, currentStatus, appliedDate), '
        + 'onboardingjobs (onboarding board), tracking_portal_users (team members), wa_groups, wa_history, wa_signals.',
      annotations: readOnly,
      inputSchema: {},
      async run() {
        const d = db();
        const existing = new Set((await d.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
        const names = [...collections].filter((n) => existing.has(n)).sort();
        const rows = await Promise.all(names.map(async (name) => {
          const [count, sample] = await Promise.all([
            d.collection(name).estimatedDocumentCount(),
            d.collection(name).findOne({}, { sort: { _id: -1 } }),
          ]);
          return { collection: name, approx_documents: count, fields: sample ? Object.keys(redact(sample)).slice(0, 60) : [] };
        }));
        return { collections: rows, note: 'Read only. Password, token and secret fields are hidden and cannot be queried.' };
      },
    },
    {
      name: 'db_find',
      title: 'Find documents',
      description:
        'Runs a read-only MongoDB find on one collection. filter, projection and sort are MongoDB JSON; dates as {"$date":"2026-12-01T00:00:00Z"}, '
        + 'ids as {"$oid":"..."}. $where and $expr are not allowed. Returns at most 100 documents.',
      annotations: readOnly,
      inputSchema: {
        collection: z.string().min(1),
        filter: jsonObject.optional(),
        projection: jsonObject.optional().describe('Pick fields, e.g. {"name":1,"email":1}. Strongly recommended on big documents'),
        sort: jsonObject.optional(),
        limit: z.number().int().min(1).max(100).optional().describe('Default 20'),
        skip: z.number().int().min(0).max(10_000).optional(),
      },
      async run({ collection, filter = {}, projection, sort, limit = 20, skip = 0 }) {
        assertCollection(collection, collections);
        for (const [part, value] of [['filter', filter], ['projection', projection], ['sort', sort]]) assertSafe(value, collections, part);
        const rows = await db()
          .collection(collection)
          .find(fromJson(filter), { projection: projection || undefined, sort: sort || undefined, limit, skip, maxTimeMS: 15_000 })
          .toArray();
        return { count: rows.length, documents: rows.map(redact) };
      },
    },
    {
      name: 'db_count',
      title: 'Count documents',
      description: 'Counts documents in one collection that match a MongoDB filter (same rules as db_find).',
      annotations: readOnly,
      inputSchema: { collection: z.string().min(1), filter: jsonObject.optional() },
      async run({ collection, filter = {} }) {
        assertCollection(collection, collections);
        assertSafe(filter, collections, 'filter');
        return { count: await db().collection(collection).countDocuments(fromJson(filter), { maxTimeMS: 15_000 }) };
      },
    },
    {
      name: 'db_aggregate',
      title: 'Aggregate',
      description:
        'Runs a read-only MongoDB aggregation on one collection, for group-bys and reports. Allowed stages: $match $group $sort $limit $skip '
        + '$project $count $unwind $addFields $set $unset $lookup (readable collections only) $sortByCount $bucket $bucketAuto $facet $replaceRoot $sample. '
        + 'Returns at most 200 rows.',
      annotations: readOnly,
      inputSchema: {
        collection: z.string().min(1),
        pipeline: z.array(jsonObject).min(1).max(20),
        limit: z.number().int().min(1).max(200).optional().describe('Default 50'),
      },
      async run({ collection, pipeline, limit = 50 }) {
        assertCollection(collection, collections);
        assertPipeline(pipeline, collections);
        const rows = await db()
          .collection(collection)
          .aggregate([...fromJson(pipeline), { $limit: limit }], { maxTimeMS: 20_000, allowDiskUse: false })
          .toArray();
        return { count: rows.length, rows: rows.map(redact) };
      },
    },
  ];
  return tools;
}

function signalView(s) {
  return {
    type: s.type,
    status: s.status || 'open',
    at: iso(s.at),
    at_ist: ist(s.at),
    quote: s.quote || null,
    details: s.details || null,
    ...(s.note ? { suggested_note: s.note } : {}),
  };
}

async function groupNames(db, jids) {
  const unique = [...new Set(jids)];
  if (!unique.length) return new Map();
  const rows = await db.collection('wa_groups').find({ jid: { $in: unique } }, { projection: { jid: 1, subject: 1 } }).toArray();
  return new Map(rows.map((r) => [r.jid, r.subject || null]));
}

function parseDate(value, name) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ToolError(`${name} must be an ISO date like 2026-12-30T10:00:00Z`);
  return d;
}

export const isUserError = (err) => err instanceof ToolError || err instanceof GuardError;
