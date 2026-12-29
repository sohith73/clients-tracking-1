/**
 * Finds the dashboard client behind a WhatsApp group, read-only.
 *
 * Group names carry the client number ("Flashfire 5972 GB PRM2708" -> 5972), so the number is
 * tried first: dashboardtrackings, then onboardingjobs. When no number matches, the client's
 * full name in the subject is the fallback.
 *
 * From the client it collects the CSM (onboardingjobs.csmName / csmEmail, and the portal user's
 * discordUserId when set), the dashboard manager, and the client's onboarding Discord channel
 * (discord_client_threads, written by the onboarding bot).
 */
import { normalize } from './notify.js';

/** Standalone 3-6 digit numbers in the subject, in order. "PRM2708" is not standalone, "5972" is. */
export function numbersInSubject(subject) {
  const out = [];
  const re = /(?:^|[^a-z0-9])(\d{3,6})(?=[^a-z0-9]|$)/gi;
  for (const m of String(subject || '').matchAll(re)) {
    const n = String(Number(m[1]));
    if (!out.includes(n)) out.push(n);
  }
  return out;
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

const NAME_TTL_MS = 10 * 60_000;
const lower = (s) => String(s || '').trim().toLowerCase();
const numberQuery = (n) => ({ $in: [Number(n), String(n)] });

/**
 * @param {{db: object, now?: () => number}} deps
 */
export function createClientLookup({ db, now = () => Date.now() }) {
  let named = null;
  let namedAt = 0;
  async function namedClients() {
    if (named && now() - namedAt < NAME_TTL_MS) return named;
    named = await db
      .collection('users')
      .find({ name: { $exists: true, $nin: [null, '', ' '] } }, { projection: { name: 1, email: 1 } })
      .toArray();
    namedAt = now();
    return named;
  }

  async function emailForNumber(n) {
    const tracking = await db.collection('dashboardtrackings').findOne({ clientNumber: numberQuery(n) }, { projection: { email: 1 } });
    if (tracking?.email) return lower(tracking.email);
    const job = await db
      .collection('onboardingjobs')
      .find({ clientNumber: numberQuery(n) }, { projection: { clientEmail: 1 } })
      .sort({ createdAt: -1 })
      .limit(1)
      .next();
    return job?.clientEmail ? lower(job.clientEmail) : null;
  }

  /**
   * @param {string} subject
   * @returns {Promise<null|{email: string, name: string|null, userId: string|null, clientNumber: number|null,
   *   csmName: string|null, csmEmail: string|null, csmDiscordUserId: string|null, dashboardManager: string|null,
   *   onboardingChannelId: string|null}>}
   */
  async function lookup(subject) {
    let email = null;
    let clientNumber = null;
    for (const n of numbersInSubject(subject)) {
      email = await emailForNumber(n);
      if (email) {
        clientNumber = Number(n);
        break;
      }
    }
    if (!email) email = lower(matchClient(subject, await namedClients())?.email) || null;
    if (!email) return null;

    const [user, job, tracking] = await Promise.all([
      db.collection('users').findOne({ email }, { projection: { name: 1, email: 1, dashboardManager: 1 } }),
      db.collection('onboardingjobs')
        .find({ clientEmail: email }, { projection: { csmName: 1, csmEmail: 1, clientNumber: 1 } })
        .sort({ createdAt: -1 })
        .limit(1)
        .next(),
      clientNumber === null ? db.collection('dashboardtrackings').findOne({ email }, { projection: { clientNumber: 1 } }) : null,
    ]);
    const csmEmail = lower(job?.csmEmail) || null;
    const [csm, thread] = await Promise.all([
      csmEmail ? db.collection('tracking_portal_users').findOne({ email: csmEmail }, { projection: { name: 1, discordUserId: 1 } }) : null,
      user?._id ? db.collection('discord_client_threads').findOne({ userId: String(user._id) }, { projection: { threadId: 1 } }) : null,
    ]);
    const discordUserId = String(csm?.discordUserId || '').trim();
    return {
      email,
      name: user?.name?.trim() || null,
      userId: user?._id ? String(user._id) : null,
      clientNumber: clientNumber ?? tracking?.clientNumber ?? job?.clientNumber ?? null,
      csmName: job?.csmName?.trim() || csm?.name?.trim() || null,
      csmEmail,
      csmDiscordUserId: /^\d{5,25}$/.test(discordUserId) ? discordUserId : null,
      dashboardManager: user?.dashboardManager?.trim() || null,
      onboardingChannelId: thread?.threadId ? String(thread.threadId) : null,
    };
  }

  return { lookup };
}
