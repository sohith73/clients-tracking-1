/**
 * Tells team members apart from clients, so only client messages reach Discord.
 *
 * A client sits in their own group; the team sits in many. Anyone who is a participant of
 * at least `minGroups` of the company number's groups counts as team. The company number
 * itself and WHATSAPP_TEAM_NUMBERS always count as team.
 *
 * WhatsApp identifies a person by a phone-number JID and, newer, by a LID. Both are kept,
 * compared by their user part (the digits before "@" and ":").
 */

export const DEFAULT_MIN_GROUPS = 3;
const REFRESH_MS = 30 * 60_000;
/** After a failed fetch, wait this long before asking WhatsApp again. */
const RETRY_MS = 5 * 60_000;

const safeError = (err) => String(err?.message || err).slice(0, 300);

export const userPart = (jid) => String(jid || '').split('@')[0].split(':')[0];

function participantIds(p) {
  return [p?.id, p?.lid, p?.phoneNumber].map(userPart).filter(Boolean);
}

/**
 * @param {Record<string, {participants?: Array<{id: string, lid?: string, phoneNumber?: string}>}>|object[]} groups
 * @returns {{ids: Set<string>, counts: Map<string, number>}} every id (phone and LID) of anyone in at least `minGroups` groups
 */
export function detectTeam(groups, minGroups = DEFAULT_MIN_GROUPS) {
  const list = Object.values(groups || {});
  // Union phone and LID ids seen together anywhere, so one person is one person in every group.
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  for (const g of list) {
    for (const p of g?.participants || []) {
      const ids = participantIds(p);
      ids.forEach(add);
      for (const id of ids.slice(1)) parent.set(find(id), find(ids[0]));
    }
  }

  const perPerson = new Map();
  for (const g of list) {
    const people = new Set((g?.participants || []).map((p) => participantIds(p)[0]).filter(Boolean).map(find));
    for (const person of people) perPerson.set(person, (perPerson.get(person) || 0) + 1);
  }
  const counts = new Map([...parent.keys()].map((id) => [id, perPerson.get(find(id)) || 0]));
  const ids = new Set([...counts].filter(([, n]) => n >= minGroups).map(([id]) => id));
  return { ids, counts };
}

/**
 * @param {{db?: object, minGroups?: number, manualNumbers?: string[], now?: () => number, logger?: Console}} opts
 */
export function createTeamDetector({ db, minGroups = DEFAULT_MIN_GROUPS, manualNumbers = [], now = () => Date.now(), logger = console } = {}) {
  const manual = new Set(manualNumbers.map((n) => String(n).replace(/\D/g, '')).filter(Boolean));
  let team = new Set();
  let refreshedAt = 0;
  let failedAt = 0;
  let inflight = null;

  async function refresh(fetchGroups) {
    const groups = await fetchGroups();
    const { ids, counts } = detectTeam(groups, minGroups);
    team = ids;
    refreshedAt = now();
    if (db) {
      const members = [...ids].map((id) => ({ id, groups: counts.get(id) })).sort((a, b) => b.groups - a.groups);
      await db.collection('wa_meta').updateOne(
        { _id: 'team' },
        { $set: { members, minGroups, groups: Object.keys(groups || {}).length, refreshedAt: new Date(refreshedAt) } },
        { upsert: true },
      );
    }
  }

  /** Refreshes the team list when stale. Never throws: on failure the last known list stays. */
  async function ensureFresh(fetchGroups) {
    if (!fetchGroups) return;
    const t = now();
    if (refreshedAt && t - refreshedAt < REFRESH_MS) return;
    if (failedAt && t - failedAt < RETRY_MS) return;
    inflight ??= refresh(fetchGroups)
      .catch((err) => {
        failedAt = now();
        logger.error(`[whatsapp] team detection failed: ${safeError(err)}`);
      })
      .finally(() => { inflight = null; });
    await inflight;
  }

  /**
   * @param {{key: {fromMe?: boolean, participant?: string, participantAlt?: string}}} msg
   * @param {() => Promise<object>} [fetchGroups] sock.groupFetchAllParticipating
   */
  async function isTeam(msg, fetchGroups) {
    if (msg?.key?.fromMe) return true;
    const ids = [msg?.key?.participant, msg?.key?.participantAlt].map(userPart).filter(Boolean);
    if (ids.some((id) => manual.has(id))) return true;
    await ensureFresh(fetchGroups);
    return ids.some((id) => team.has(id));
  }

  return { isTeam, size: () => team.size };
}
