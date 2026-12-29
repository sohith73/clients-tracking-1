/** Admin API for the WhatsApp mirror, mounted at /api/whatsapp. */
import { Router } from 'express';
import { requireActiveUser, verifyAdmin } from '../attendance/requireActiveUser.js';
import { MirrorError } from './session.js';

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;

export const istDayStart = (now = Date.now()) => new Date(Math.floor((now + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS);

/**
 * @param {{getSession: () => object, getDb: () => object, getGuildId: () => string, logger?: Console}} deps
 */
export function createWhatsappRouter({ getSession, getDb, getGuildId, logger = console }) {
  const router = Router();
  router.use(requireActiveUser, verifyAdmin);

  async function status() {
    const db = getDb();
    const since = { createdAt: { $gte: istDayStart() } };
    const [groups, mirroredToday, failedToday] = await Promise.all([
      db.collection('wa_groups').countDocuments(),
      db.collection('wa_mirrored').countDocuments({ ...since, status: 'sent' }),
      db.collection('wa_mirrored').countDocuments({ ...since, status: 'failed' }),
    ]);
    return { success: true, ...getSession().getStatus(), stats: { groups, mirroredToday, failedToday } };
  }

  const view = (g) => ({
    jid: g.jid,
    subject: g.subject || null,
    discordChannelId: g.discordChannelId || null,
    discordChannelUrl: g.discordChannelId ? `https://discord.com/channels/${getGuildId()}/${g.discordChannelId}` : null,
    enabled: g.enabled !== false,
    messages: g.messages || 0,
    lastMessageAt: g.lastMessageAt || null,
    lastError: g.lastError || null,
    clientName: g.clientName || null,
    clientNumber: g.clientNumber ?? null,
    csmName: g.csmName || null,
    channelSource: g.channelSource || null,
    dashboardManager: g.dashboardManager || null,
    awaitingReplySince: g.awaitingReplySince || null,
    accessMissing: g.accessMissing || [],
  });

  router.get('/status', async (req, res) => res.json(await status()));

  router.post('/connect', async (req, res) => {
    await getSession().connect();
    res.status(202).json(await status());
  });

  router.post('/pairing-code', async (req, res) => {
    const phone = String(req.body?.phone ?? '').replace(/[\s+]/g, '');
    if (!/^\d{10,15}$/.test(phone)) {
      return res.status(400).json({ success: false, error: 'Enter the phone number with country code, 10 to 15 digits' });
    }
    res.json({ success: true, pairingCode: await getSession().requestPairingCode(phone) });
  });

  router.post('/logout', async (req, res) => {
    await getSession().logout();
    res.json(await status());
  });

  router.get('/groups', async (req, res) => {
    const groups = await getDb()
      .collection('wa_groups')
      .find({}, { projection: { webhookToken: 0 } })
      .sort({ lastMessageAt: -1 })
      .toArray();
    res.json({ success: true, groups: groups.map(view) });
  });

  /** Who counts as team (their messages are not mirrored), from the last detection run. */
  router.get('/team', async (req, res) => {
    const doc = await getDb().collection('wa_meta').findOne({ _id: 'team' });
    res.json({
      success: true,
      team: { members: doc?.members || [], minGroups: doc?.minGroups ?? null, groups: doc?.groups ?? 0, refreshedAt: doc?.refreshedAt || null },
    });
  });

  router.patch('/groups/:jid', async (req, res) => {
    const { jid } = req.params;
    const enabled = req.body?.enabled;
    if (!jid.endsWith('@g.us') || typeof enabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'A group id and enabled (true or false) are required' });
    }
    const group = await getDb().collection('wa_groups').findOneAndUpdate({ jid }, { $set: { enabled } }, { returnDocument: 'after' });
    if (!group) return res.status(404).json({ success: false, error: 'Group not found' });
    res.json({ success: true, group: view(group) });
  });

  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof MirrorError) return res.status(err.status).json({ success: false, error: err.message });
    logger.error(`[whatsapp] ${req.method} ${req.path} failed: ${String(err?.message || err).slice(0, 300)}`);
    res.status(500).json({ success: false, error: 'WhatsApp mirror request failed' });
  });

  return router;
}
