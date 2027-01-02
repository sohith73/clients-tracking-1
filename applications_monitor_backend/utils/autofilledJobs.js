// Which job cards were applied to with the FlashFire Auto Apply extension.
//
// The extension attaches the resume itself, so the operator never presses
// Download on the card and `downloaded` stays false. It logs every application
// in `speedyapplyapplications` (written by the dashboard backend, one row per
// application: client, page link, company, job title, time). A card belongs to
// one of those rows when it is the same client, at most MATCH_DAYS apart, and
//   - the same link, or
//   - the same company and job title (the card often holds a LinkedIn or
//     JobRight link while the form was on the employer's site).

import { normalizeCompany, normalizeJobTitle } from './mailOutcomes.js';
import { parseAppliedDateMs } from './operatorWorkTime.js';

export const APPLICATIONS_COLLECTION = 'speedyapplyapplications';
export const MATCH_DAYS = 7;
const MATCH_MS = MATCH_DAYS * 24 * 60 * 60 * 1000;
// Job cards cut the title at this length (JobModel in the dashboard backend).
const CARD_TITLE_MAX = 50;

// Says where the click came from, not which job it is. Same idea as
// Utils/jobLinkKey.js in the dashboard backend.
const TRACKING_PARAM = /^(utm_.*|gh_src|lever[-_]source|ashby_jid_source|ref|refid|refer+er|source|src|trk|trackingid|fbclid|gclid|msclkid|mc_cid|mc_eid|_ga|_gl)$/i;
// The form and the thank-you page sit under the posting: /jobs/12/confirmation,
// /acme/<id>/apply, /acme/<id>/thanks. The log holds whichever was on screen.
const FORM_PAGE = /^(apply|application|applications|applymanually|autofillwithresume|usemylastapplication|form|confirmation|application_submitted|submitted|applied|success|thanks|thank-?you|jobconfirmation)$/i;

/** One key for a posting, its form and its thank-you page. '' when the link names no job. */
export function postingKey(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    return '';
  }
  if (!/^https?:$/.test(url.protocol)) return '';
  const path = url.pathname.split('/').filter(Boolean);
  while (path.length && FORM_PAGE.test(path[path.length - 1])) path.pop();
  const query = [...url.searchParams].filter(([k]) => !TRACKING_PARAM.test(k)).map(([k, v]) => `${k}=${v}`).sort().join('&');
  if (!path.length && !query) return ''; // just a website
  return `${url.host.toLowerCase().replace(/^www\./, '')}/${path.join('/')}${query ? `?${query}` : ''}`;
}

function sameJobName(card, app) {
  if (!card.company || card.company !== app.company || !card.title || !app.title) return false;
  return card.title === app.title || (card.titleCut && app.title.startsWith(card.title));
}

const lower = (v) => String(v || '').toLowerCase().trim();

/** The cards (job documents) that one of the logged applications belongs to. */
export function autofilledCards(cards, applications) {
  const byClient = new Map();
  for (const a of applications) {
    const client = lower(a.clientEmail);
    if (!byClient.has(client)) byClient.set(client, []);
    byClient.get(client).push({
      at: new Date(a.appliedAt).getTime(),
      link: postingKey(a.url),
      company: normalizeCompany(a.company),
      title: normalizeJobTitle(a.jobTitle),
    });
  }
  return cards.filter((c) => {
    const apps = byClient.get(lower(c.userID));
    const at = parseAppliedDateMs(c.appliedDate);
    if (!apps || at == null) return false;
    const link = postingKey(c.joblink);
    const card = {
      company: normalizeCompany(c.companyName),
      title: normalizeJobTitle(c.jobTitle),
      titleCut: String(c.jobTitle || '').length >= CARD_TITLE_MAX,
    };
    return apps.some((a) => Math.abs(a.at - at) <= MATCH_MS && ((link && link === a.link) || sameJobName(card, a)));
  });
}

/** Read the log for these cards and return the ones applied to with the extension. */
export async function findAutofilledCards(db, cards) {
  const times = cards.map((c) => parseAppliedDateMs(c.appliedDate)).filter((t) => t != null);
  if (!times.length) return [];
  // Not Math.min(...times): a long range can hold more cards than a call takes arguments.
  const first = times.reduce((a, b) => Math.min(a, b));
  const last = times.reduce((a, b) => Math.max(a, b));
  const applications = await db
    .collection(APPLICATIONS_COLLECTION)
    .find(
      {
        clientEmail: { $in: [...new Set(cards.map((c) => lower(c.userID)))] },
        appliedAt: { $gte: new Date(first - MATCH_MS), $lte: new Date(last + MATCH_MS) },
      },
      { projection: { _id: 0, clientEmail: 1, url: 1, company: 1, jobTitle: 1, appliedAt: 1 } },
    )
    .toArray();
  return autofilledCards(cards, applications);
}
