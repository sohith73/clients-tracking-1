/**
 * Buttons on a signal tag that change the dashboard. Nothing changes until a CSM, team lead or
 * admin with a linked Discord account clicks, and every change records who clicked.
 *
 *   wa:notes:<signalId>    appends the suggested line to profiles.aiNotes and marks the AI summary
 *                          stale, so the dashboard's 30 minute sweep rebuilds it
 *   wa:approve:<signalId>  moves the onboarding job to resume_approved through the same code as the
 *                          onboarding board (LinkedIn assignment and notifications included)
 */
import mongoose from 'mongoose';
import { APPROVE_PREFIX, NOTES_PREFIX } from './buttons.js';

const EPHEMERAL = 64;
const MAX_NOTES_CHARS = 4000;
const STAFF_ROLES = ['admin', 'team_lead', 'csm'];
const APPROVABLE = ['resume_in_progress', 'resume_draft_done', 'resume_in_review'];
const { ObjectId } = mongoose.Types;

const safeError = (err) => String(err?.message || err).slice(0, 300);
const ephemeral = (content) => ({ body: { type: 4, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } } });
/** Visible to the channel, so the team sees what changed and who did it. Mentions do not ping. */
const visible = (content) => ({ body: { type: 4, data: { content: content.slice(0, 2000), allowed_mentions: { parse: [] } } } });

/**
 * @param {{db: object, patchOnboardingJob: (req: object, res: object) => Promise<unknown>, now?: () => number, logger?: Console}} deps
 */
export function createActionHandler({ db, patchOnboardingJob, now = () => Date.now(), logger = console }) {
  async function staffFor(discordUserId) {
    if (!/^\d{5,25}$/.test(discordUserId)) return null;
    const user = await db.collection('tracking_portal_users').findOne(
      { discordUserId, isActive: true },
      { projection: { email: 1, name: 1, role: 1, roles: 1 } },
    );
    if (!user) return null;
    const ok = STAFF_ROLES.includes(user.role) || (Array.isArray(user.roles) && user.roles.includes('csm'));
    return ok ? user : null;
  }

  /** Loads the signal and checks the click came from the channel the tag was posted in. */
  async function signalFor(id, type, channelId) {
    if (!ObjectId.isValid(id)) return { error: 'Not supported.' };
    const signal = await db.collection('wa_signals').findOne({ _id: new ObjectId(id) });
    if (!signal || signal.type !== type) return { error: 'This button is out of date.' };
    const group = await db.collection('wa_groups').findOne({ jid: signal.jid }, { projection: { discordChannelId: 1, clientName: 1 } });
    if (!group || group.discordChannelId !== channelId) return { error: 'This button does not belong to a WhatsApp group in this channel.' };
    return { signal, group };
  }

  async function addNote({ signal, group }, staff, clickerId) {
    if (signal.status !== 'open') return ephemeral(`Already added to Notes to AI${signal.appliedBy ? ` by ${signal.appliedBy}` : ''}.`);
    if (!signal.note) return ephemeral('There is no suggested note on this tag.');
    const email = String(signal.clientKey || '');
    if (!email.includes('@')) return ephemeral('This group is not matched to a dashboard client, so there is no profile to update.');
    const profile = await db.collection('profiles').findOne({ email }, { projection: { 'aiNotes.text': 1 } });
    if (!profile) return ephemeral(`No dashboard profile for ${email}.`);
    const current = String(profile.aiNotes?.text || '').trim();
    if (current.includes(signal.note)) return ephemeral('That note is already in Notes to AI.');
    const text = current ? `${current}\n${signal.note}` : signal.note;
    if (text.length > MAX_NOTES_CHARS) return ephemeral(`Notes to AI would go over ${MAX_NOTES_CHARS} characters. Edit it on the AI Summaries page instead.`);
    const at = new Date(now());
    await db.collection('profiles').updateOne(
      { email },
      { $set: { 'aiNotes.text': text, 'aiNotes.updatedAt': at, 'aiNotes.updatedBy': `${staff.email} (WhatsApp bot)`.slice(0, 80), summaryStale: true } },
    );
    // Every open role complaint is handled by this note; the count starts again from zero.
    await db.collection('wa_signals').updateMany(
      { clientKey: email, type: 'role_mismatch', status: 'open' },
      { $set: { status: 'applied', appliedBy: staff.email, appliedAt: at } },
    );
    return visible(`<@${clickerId}> added to Notes to AI for **${group.clientName || email}**: "${signal.note}". The AI summary rebuilds on the next sweep (about 30 minutes).`);
  }

  async function approve({ signal, group }, staff, clickerId) {
    if (signal.status !== 'open') return ephemeral(`Already handled${signal.appliedBy ? ` by ${signal.appliedBy}` : ''}.`);
    if (!signal.onboardingJobId || !ObjectId.isValid(signal.onboardingJobId)) return ephemeral('No onboarding job found for this client.');
    const job = await db.collection('onboardingjobs').findOne({ _id: new ObjectId(signal.onboardingJobId) }, { projection: { status: 1 } });
    if (!job) return ephemeral('No onboarding job found for this client.');
    if (!APPROVABLE.includes(job.status)) return ephemeral(`Onboarding is already at ${String(job.status).replace(/_/g, ' ')}, nothing to change.`);

    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    await patchOnboardingJob(
      {
        params: { id: signal.onboardingJobId },
        body: { status: 'resume_approved' },
        user: { email: staff.email, name: staff.name || staff.email, role: staff.role, roles: staff.roles || [] },
      },
      res,
    );
    if (res.statusCode >= 400) return ephemeral(`The dashboard refused the change: ${String(res.body?.error || res.statusCode).slice(0, 200)}`);
    await db.collection('wa_signals').updateOne(
      { _id: signal._id },
      { $set: { status: 'applied', appliedBy: staff.email, appliedAt: new Date(now()) } },
    );
    return visible(`<@${clickerId}> marked the resume approved for **${group.clientName || signal.clientKey}**. The LinkedIn step starts as usual.`);
  }

  /** @returns {Promise<null | {body: object}>} null when the click is not ours. */
  async function handle(interaction) {
    const customId = String(interaction?.data?.custom_id ?? '');
    if (interaction?.type !== 3) return null;
    const kind = customId.startsWith(NOTES_PREFIX) ? 'notes' : customId.startsWith(APPROVE_PREFIX) ? 'approve' : null;
    if (!kind) return null;
    try {
      const clickerId = String(interaction.member?.user?.id ?? interaction.user?.id ?? '');
      const staff = await staffFor(clickerId);
      if (!staff) return ephemeral('Only a CSM, team lead or admin with a linked Discord account can do this.');
      const id = customId.slice((kind === 'notes' ? NOTES_PREFIX : APPROVE_PREFIX).length);
      const found = await signalFor(id, kind === 'notes' ? 'role_mismatch' : 'resume_approved', String(interaction.channel_id ?? ''));
      if (found.error) return ephemeral(found.error);
      return kind === 'notes' ? await addNote(found, staff, clickerId) : await approve(found, staff, clickerId);
    } catch (err) {
      logger.error(`[whatsapp] ${kind} button failed: ${safeError(err)}`);
      return ephemeral('Something went wrong, please try again.');
    }
  }

  return { handle };
}
