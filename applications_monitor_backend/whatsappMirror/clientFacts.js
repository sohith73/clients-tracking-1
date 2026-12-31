/**
 * What the dashboard already knows about a WhatsApp group's client, read fresh on every use:
 * plan, onboarding stage, resume, target roles (AI summary + Notes to AI) and application counts.
 * Used by the AI draft and the signal tags so replies quote real numbers. Read only.
 */
import { appliedDatePatterns } from '../utils/operatorPerformance.js';

const COUNTED_STATUS = /applied|reject|interview|offer/i;
const SUMMARY_CHARS = 500;
const NOTES_CHARS = 300;
const IST_OFFSET_MS = 5.5 * 3600_000;

export const STATUS_LABELS = {
  resume_in_progress: 'Resume in progress',
  resume_draft_done: 'Resume draft done',
  resume_in_review: 'Resume in review with the client',
  resume_approved: 'Resume approved',
  linkedin_in_progress: 'LinkedIn in progress',
  linkedin_done: 'LinkedIn done',
  cover_letter_in_progress: 'Cover letter in progress',
  cover_letter_done: 'Cover letter done',
  applications_ready: 'Ready for applications',
  applications_in_progress: 'Applications in progress',
  completed: 'Completed',
};

const lower = (s) => String(s || '').trim().toLowerCase();
const clip = (s, max) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t;
};

/** Calendar days (IST) covering the last 7 days including today, for appliedDate strings. */
function lastWeekPatterns(nowMs) {
  const istToday = new Date(nowMs + IST_OFFSET_MS);
  const end = new Date(istToday.getUTCFullYear(), istToday.getUTCMonth(), istToday.getUTCDate());
  const start = new Date(end);
  start.setDate(start.getDate() - 6);
  return appliedDatePatterns(start, end);
}

/**
 * @param {{db: object, now?: () => number}} deps
 */
export function createClientFacts({ db, now = () => Date.now() }) {
  /**
   * @param {{clientEmail?: string, clientName?: string, clientNumber?: number, csmName?: string}} group
   */
  async function load(group) {
    const email = lower(group?.clientEmail);
    const facts = {
      email: email || null,
      name: group?.clientName || null,
      clientNumber: group?.clientNumber ?? null,
      csmName: group?.csmName || null,
    };
    if (!email) return facts;
    const jobs = db.collection('jobdbs');
    const [user, job, profile, applied7d, appliedTotal, interviews] = await Promise.all([
      db.collection('users').findOne({ email }, { projection: { planType: 1, resumeLink: 1 } }),
      db.collection('onboardingjobs')
        .find({ clientEmail: email }, { projection: { status: 1, resumeMakerName: 1, resumeMakerEmail: 1, planType: 1 } })
        .sort({ createdAt: -1 })
        .limit(1)
        .next(),
      db.collection('profiles').findOne({ email }, { projection: { aiSummary: 1, 'aiNotes.text': 1 } }),
      jobs.countDocuments({ userID: email, currentStatus: { $regex: COUNTED_STATUS }, appliedDate: { $in: lastWeekPatterns(now()) } }),
      jobs.countDocuments({ userID: email, currentStatus: { $regex: COUNTED_STATUS } }),
      jobs.countDocuments({ userID: email, currentStatus: { $regex: /interview/i } }),
    ]);
    const linked = Array.isArray(user?.resumeLink) && user.resumeLink.some((r) => String(r?.link || '').trim());
    return {
      ...facts,
      planType: user?.planType || job?.planType || null,
      onboardingJobId: job?._id ? String(job._id) : null,
      onboardingStatus: job?.status || null,
      resumeMakerName: job?.resumeMakerName || null,
      resumeLinked: linked,
      targetRoles: profile?.aiSummary ? clip(profile.aiSummary, SUMMARY_CHARS) : null,
      aiNotes: profile?.aiNotes?.text ? clip(profile.aiNotes.text, NOTES_CHARS) : null,
      applied7d,
      appliedTotal,
      interviews,
    };
  }

  return { load };
}

/** Compact "About the client" lines for a prompt. Only lines with data are kept. */
export function factLines(facts = {}) {
  const status = facts.onboardingStatus ? STATUS_LABELS[facts.onboardingStatus] || facts.onboardingStatus : null;
  return [
    facts.name ? `- Name: ${facts.name}${facts.clientNumber ? ` (client #${facts.clientNumber})` : ''}` : null,
    facts.planType ? `- Plan: ${facts.planType}` : null,
    facts.csmName ? `- CSM: ${facts.csmName}` : null,
    status ? `- Onboarding: ${status}` : null,
    facts.email ? `- Resume linked in dashboard: ${facts.resumeLinked ? 'yes' : 'no'}` : null,
    Number.isFinite(facts.applied7d) ? `- Applications: ${facts.applied7d} in the last 7 days, ${facts.appliedTotal} in total, ${facts.interviews} marked interviewing` : null,
    facts.targetRoles ? `- Target profile (AI summary, start): ${facts.targetRoles}` : null,
    facts.aiNotes ? `- Notes to AI: ${facts.aiNotes}` : null,
  ].filter(Boolean);
}
