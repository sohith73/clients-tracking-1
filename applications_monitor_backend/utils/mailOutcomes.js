// Mail outcomes: turn inbox mails (maildigests) into hiring outcomes.
//
// One interview arrives as the invite, an updated invite, reminders and a
// reschedule, and some companies send the same rejection again and again, so a
// count of mails over-states what happened. The rules are shared with the
// dashboard backend (Utils/mailOutcomeKey.js there) and kept identical:
//
//   1. Employer key, first that applies:
//        a. verifyCompany, normalized (lowercase, punctuation out, the words
//           inc llc ltd corp corporation co company technologies the dropped).
//        b. the sender's registrable domain, when it is neither an ATS nor free
//           mail. For an ATS subdomain (accenture.paradox.ai) the label left of
//           the ATS host ("accenture").
//        c. the sender display name, normalized, recruiting noise words removed.
//        d. for an ATS sender, the address local part when it is not generic
//           (walmart@myworkday.com -> "walmart").
//        e. threadId, then messageId.
//   2. Interview / assessment / offer: one outcome per (client, employer,
//      category) inside the selected range.
//   3. Rejection: one per (client, employer, normalized verifyJobTitle) when a
//      title exists, else (client, employer, normalized subject).
//   4. Rejection mails dated before the client's first Flashfire job are not
//      counted (a newly connected inbox holds the client's own older
//      applications). A client with no job yet keeps them.
//
// The Client Mails tab adds one rule of its own: rejections shown never exceed
// the jobs the client applied to (see clientMails.js).
//
// Every function below has a Mongo twin in outcomeKeyStages, so the tab dedupes
// inside the database. The two agree on every ASCII input (parity test in
// tests/mailOutcomes.test.mjs). Mongo cannot fold accents and lowercases ASCII
// only, so an accented company name can key differently in Mongo than here;
// employer names in client mail are ASCII in practice.

export const USEFUL_CATEGORIES = ['interview', 'assessment', 'offer'];
export const REJECTION_CATEGORY = 'rejection';

// Hosts that send mail on behalf of many employers. A sender on one of these
// says nothing about WHICH employer, except through a subdomain
// (accenture.paradox.ai) or, failing a display name, its local part.
export const ATS_DOMAINS = [
  'greenhouse.io', 'greenhouse-mail.io', 'lever.co', 'ashbyhq.com', 'myworkday.com', 'myworkdayjobs.com',
  'workday.com', 'icims.com', 'smartrecruiters.com', 'jobvite.com', 'paradox.ai', 'successfactors.com',
  'taleo.net', 'oraclecloud.com', 'cloud.oracle.com', 'bamboohr.com', 'workablemail.com', 'workable.com', 'breezy.hr',
  'recruitee.com', 'jazzhr.com', 'applytojob.com', 'rippling.com', 'dover.com', 'gem.com', 'linkedin.com',
  'indeed.com',
  // Assessment, video-interview and scheduling platforms.
  'hackerrank.com', 'hackerrankforwork.com', 'codility.com', 'coderbyte.com', 'codesignal.com', 'hirevue.com',
  'modernhire.com', 'criteriacorp.com', 'testgorilla.com', 'candidate.fyi', 'karat.com', 'goodtime.io',
  'calendly.com',
];

export const FREE_MAIL_DOMAINS = ['gmail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com'];

// Words that are part of a company's legal name, not its identity.
const COMPANY_SUFFIX_WORDS = new Set(['inc', 'llc', 'ltd', 'corp', 'corporation', 'co', 'company', 'technologies', 'the']);

// Words a recruiting team puts in its display name ("Acme Talent Acquisition Team").
const DISPLAY_NOISE_WORDS = new Set(['recruiting', 'recruitment', 'careers', 'talent', 'acquisition', 'team', 'hr', 'hiring', 'jobs', 'noreply', 'notifications', 'workdaysystem', 'donotreply', 'human', 'resources', 'via']);

// A subdomain left of an ATS host that names the ATS's own infrastructure.
const ATS_INFRA_LABELS = new Set([
  'ats', 'app', 'apply', 'mail', 'email', 'mailer', 'send', 'notify', 'notifications', 'noreply', 'no-reply',
  'jobs', 'careers', 'hire', 'talent', 'recruiting', 'www', 'us', 'eu', 'uk', 'ca', 'au', 'in', 'workflow',
]);
const ATS_INFRA_LABEL_SRC = '^(?:wd\\d+|em\\d*|mg\\d*|e\\d+|s\\d+|us\\d+|eu\\d+|ap\\d+|mail\\d+|bounce\\w*|\\d+)$';
const ATS_INFRA_LABEL_RX = new RegExp(ATS_INFRA_LABEL_SRC);

// Local parts on an ATS host that name no employer.
const GENERIC_LOCAL_PARTS = new Set([
  'noreply', 'no-reply', 'donotreply', 'do-not-reply', 'notifications', 'notification', 'careers', 'jobs',
  'recruiting', 'recruitment', 'talent', 'hr', 'hiring', 'info', 'mail', 'team', 'support',
]);

// Second-level labels that make a three-label registrable domain (acme.co.uk).
const SECOND_LEVEL_LABELS = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu', 'ltd', 'plc']);

// Requisition ids: R46524, JR2018424, REQ-12345, #12345, 2026-1234.
const REQ_ID_SRC = '(?:^|[\\s(\\[#:,-])(?:req(?:uisition)?|jr|r|job|id)?[\\s#:-]*[a-z]{0,3}\\d{3,}[\\w-]*';
const REQ_ID_RX = new RegExp(REQ_ID_SRC, 'gi');
const REPLY_PREFIXES_SRC = '^(?:\\s*(?:re|fw|fwd|aw|sv|tr)\\s*(?:\\[\\d+\\])?\\s*:\\s*)*';

// Longest first, so the most specific ATS host wins.
const ATS_BY_LENGTH = [...ATS_DOMAINS].sort((a, b) => b.length - a.length);

/** Lowercase, accents folded, anything that is not a letter or digit turned into a space. */
function words(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** Rule 1a: "The Coca-Cola Company" -> "cocacola", "Acme, Inc." -> "acme". "" when nothing is left. */
export function normalizeCompany(name) {
  return words(name).filter((w) => !COMPANY_SUFFIX_WORDS.has(w)).join('');
}

/** Rule 1c: "Acme Talent Acquisition Team" -> "acme", "Rokt Recruiting" -> "rokt". */
export function normalizeDisplayName(name) {
  const raw = String(name || '').trim();
  // A display name that is just an address ("adam.hall@illumio.com") is not a name.
  if (!raw || raw.includes('@')) return '';
  const cleaned = raw.replace(/\bno-?reply\b/gi, ' ').replace(/\(\s*[^)]*\)/g, ' ');
  return words(cleaned).filter((w) => !DISPLAY_NOISE_WORDS.has(w) && !COMPANY_SUFFIX_WORDS.has(w)).join('');
}

/** '"Jane Doe" <Jane@Acme.com>' -> { name: "Jane Doe", email: "jane@acme.com" } */
export function parseSender(from, fromEmail = '') {
  const s = String(from || '').trim();
  const m = s.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  const name = m ? m[1].replace(/^"+|"+$/g, '').trim() : '';
  const email = String(fromEmail || (m ? m[2] : s.includes('@') ? s : '')).trim().toLowerCase();
  return { name, email };
}

/** "mail.accenture.co.uk" -> "accenture.co.uk" */
export function registrableDomain(host) {
  const labels = String(host || '').toLowerCase().replace(/\.+$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const tld = labels[labels.length - 1];
  const sld = labels[labels.length - 2];
  const take = tld.length === 2 && SECOND_LEVEL_LABELS.has(sld) ? 3 : 2;
  return labels.slice(-take).join('.');
}

/** The ATS host a sender host sits on ("accenture.paradox.ai" -> "paradox.ai"), or "". */
export function atsHostOf(host) {
  const h = String(host || '');
  return ATS_BY_LENGTH.find((d) => h === d || h.endsWith(`.${d}`)) || '';
}

/** Rule 1b: the employer a sender address names, or "" (free mail, or an ATS host with no employer subdomain). */
export function employerFromSenderEmail(email) {
  const host = String(email || '').toLowerCase().split('@')[1] || '';
  if (!host || !host.includes('.')) return '';
  const ats = atsHostOf(host);
  if (ats) {
    const left = host.slice(0, host.length - ats.length).replace(/\.$/, '');
    if (!left) return '';
    const label = left.split('.').pop();
    if (!label || ATS_INFRA_LABELS.has(label) || ATS_INFRA_LABEL_RX.test(label)) return '';
    return normalizeCompany(label);
  }
  const reg = registrableDomain(host);
  if (FREE_MAIL_DOMAINS.includes(reg)) return '';
  return normalizeCompany(reg.split('.')[0]);
}

/** Rule 1d: "walmart@myworkday.com" -> "walmart"; generic local parts and non-ATS hosts -> "". */
export function employerFromAtsLocalPart(email) {
  const [local, host = ''] = String(email || '').toLowerCase().split('@');
  if (!host || !host.includes('.') || !atsHostOf(host)) return '';
  if (GENERIC_LOCAL_PARTS.has(local)) return '';
  return normalizeCompany(local);
}

/** Rule 1: who the outcome is with. */
export function employerKey(d = {}) {
  const company = normalizeCompany(d.verifyCompany);
  if (company) return company;
  const { name, email } = parseSender(d.from, d.fromEmail);
  const domain = employerFromSenderEmail(email);
  if (domain) return domain;
  const display = normalizeDisplayName(name);
  if (display) return display;
  const local = employerFromAtsLocalPart(email);
  if (local) return local;
  if (d.threadId) return `thread:${d.threadId}`;
  if (d.messageId) return `message:${d.messageId}`;
  return d._id != null ? `digest:${String(d._id)}` : '';
}

/** Rule 3 (title): "Senior Data Engineer (R12345)" -> "senior data engineer" */
export function normalizeJobTitle(title) {
  return words(String(title || '').replace(REQ_ID_RX, ' ')).join(' ');
}

/** Rule 3 (subject): "RE: Fwd: Your application #4411 - Data Engineer!" -> "your application data engineer" */
export function normalizeSubject(subject) {
  let s = String(subject || '').trim();
  for (;;) {
    const next = s.replace(/^\s*(?:re|fw|fwd|aw|sv|tr)\s*(?:\[\d+\])?\s*:\s*/i, '');
    if (next === s) break;
    s = next;
  }
  return words(s.replace(REQ_ID_RX, ' ').replace(/\d+/g, ' ')).join(' ');
}

/** The category an outcome counts under: the verifier's client category, else the rules category. */
export function outcomeCategory(d = {}) {
  return String(d.clientNotifyCategory || d.category || '').toLowerCase();
}

/**
 * The tab's filter for mails that are outcomes at all (unchanged): interview /
 * assessment / offer the verifier confirmed, and rejections it did not throw out.
 */
export function isOutcomeMail(d = {}) {
  if (USEFUL_CATEGORIES.includes(d.category)) return d.verifyGenuine === true;
  if (d.category === REJECTION_CATEGORY) return !(d.verifyRan === true && d.verifyGenuine === false);
  return false;
}

/** Mongo $match for isOutcomeMail. */
export const OUTCOME_MATCH = {
  $or: [
    { category: REJECTION_CATEGORY, $nor: [{ verifyRan: true, verifyGenuine: false }] },
    { category: { $in: USEFUL_CATEGORIES }, verifyGenuine: true },
  ],
};

/** Outcome key within one client ("interview|acme", "rejection|nvidia|title:data engineer"), or "". */
export function outcomeKey(d = {}) {
  const cat = outcomeCategory(d);
  const employer = employerKey(d);
  if (!employer) return '';
  if (USEFUL_CATEGORIES.includes(cat)) return `${cat}|${employer}`;
  if (cat === REJECTION_CATEGORY) {
    const title = normalizeJobTitle(d.verifyJobTitle);
    return title ? `${cat}|${employer}|title:${title}` : `${cat}|${employer}|subject:${normalizeSubject(d.subject)}`;
  }
  return '';
}

/** Rule 4: a rejection mail older than the client's first job. No usable date keeps the mail. */
export function predatesFirstJob(d, firstJobAt) {
  const first = firstJobAt ? new Date(firstJobAt).getTime() : NaN;
  const t = d?.date ? new Date(d.date).getTime() : NaN;
  return Number.isFinite(first) && Number.isFinite(t) && t < first;
}

const PLURAL = { interview: 'interviews', assessment: 'assessments', offer: 'offers' };
const RAW = { interview: 'rawInterviews', assessment: 'rawAssessments', offer: 'rawOffers', rejection: 'rawRejected' };

/**
 * Count ONE client's outcomes in a set of mails (the range is the caller's).
 * Same result as the tab's Mongo pipeline; this is the reference.
 *
 * @param {Array} mails  digests
 * @param {Object} [o]
 * @param {Date|null} [o.startAt]       the client's first job (rule 4); null keeps every mail
 * @param {number|null} [o.appliedJobs] caps the rejections; null = no cap
 */
export function countOutcomes(mails = [], { startAt = null, appliedJobs = null } = {}) {
  const out = {
    interviews: 0, assessments: 0, offers: 0, useful: 0, rejected: 0,
    rawInterviews: 0, rawAssessments: 0, rawOffers: 0, rawUseful: 0, rawRejected: 0,
    rejectedUncapped: 0, ignoredBeforeStart: 0, appliedJobs: null,
  };
  const kept = new Map(); // outcome key -> has a mail that counts
  for (const d of mails) {
    if (!isOutcomeMail(d)) continue;
    const key = outcomeKey(d);
    if (!key) continue;
    const cat = key.slice(0, key.indexOf('|'));
    out[RAW[cat]] += 1;
    const counts = !(cat === REJECTION_CATEGORY && predatesFirstJob(d, startAt));
    kept.set(key, kept.get(key) === true || counts);
  }
  for (const [key, counts] of kept) {
    if (!counts) {
      out.ignoredBeforeStart += 1;
      continue;
    }
    const cat = key.slice(0, key.indexOf('|'));
    if (cat === REJECTION_CATEGORY) out.rejectedUncapped += 1;
    else out[PLURAL[cat]] += 1;
  }
  out.useful = out.interviews + out.assessments + out.offers;
  out.rawUseful = out.rawInterviews + out.rawAssessments + out.rawOffers;
  out.appliedJobs = appliedJobs == null ? null : Math.max(0, Number(appliedJobs) || 0);
  out.rejected = out.appliedJobs == null ? out.rejectedUncapped : Math.min(out.rejectedUncapped, out.appliedJobs);
  return out;
}

// -- the same rules as Mongo stages -------------------------------------------------

const str = (e) => ({ $ifNull: [e, ''] });
const S = (e) => ({ $toString: str(e) });
const joinWith = (arr, sep) => ({
  $reduce: {
    input: arr,
    initialValue: '',
    in: sep ? { $cond: [{ $eq: ['$$value', ''] }, '$$this', { $concat: ['$$value', sep, '$$this'] }] } : { $concat: ['$$value', '$$this'] },
  },
});
const matches = (input, regex) => ({ $map: { input: { $regexFindAll: { input, regex } }, as: 'm', in: '$$m.match' } });
const wordsX = (e) => matches({ $toLower: S(e) }, '[\\p{L}\\p{N}]+');
const companyX = (wordArr) => joinWith({ $filter: { input: wordArr, as: 'w', cond: { $not: [{ $in: ['$$w', [...COMPANY_SUFFIX_WORDS]] }] } } }, '');
const endsWithX = (host, d) => {
  const hl = { $strLenCP: host };
  const dl = { $add: [{ $strLenCP: d }, 1] };
  return { $or: [{ $eq: [host, d] }, { $and: [{ $gte: [hl, dl] }, { $eq: [{ $substrCP: [host, { $subtract: [hl, dl] }, dl] }, { $concat: ['.', d] }] }] }] };
};
/** Words with requisition ids removed; `wordRx` is the word pattern (letters only for subjects, whose digits go too). */
const withoutReqIdsX = (lowered, wordRx) => ({
  $map: {
    input: {
      $filter: {
        input: { $regexFindAll: { input: lowered, regex: `(${REQ_ID_SRC})|(${wordRx})` } },
        as: 'm',
        cond: { $eq: [{ $arrayElemAt: ['$$m.captures', 0] }, null] },
      },
    },
    as: 'm',
    in: '$$m.match',
  },
});

const TEMP = ['_okFrom', '_okM', '_okName', '_okEmail', '_okHost', '_okAts', '_okDomain', '_okDisplay', '_okLocal', '_okEmployer', '_okCat', '_okSubject'];

/**
 * Mongo stages that set `field` to outcomeKey(doc). One shallow $addFields per
 * step (Atlas refuses BSON nested deeper than 50 levels), each the twin of the
 * JS function of the same name above. Temporary fields start with "_ok" and are
 * removed at the end.
 */
export function outcomeKeyStages(field = 'outcomeKey') {
  const hostOk = { $and: [{ $ne: ['$_okHost', ''] }, { $gte: [{ $indexOfCP: ['$_okHost', '.'] }, 0] }] };

  // employerFromSenderEmail, ATS branch: the label left of the ATS host.
  const atsLabelX = {
    $let: {
      vars: {
        left: {
          $let: {
            vars: { l: { $substrCP: ['$_okHost', 0, { $subtract: [{ $strLenCP: '$_okHost' }, { $strLenCP: '$_okAts' }] }] } },
            in: {
              $cond: [
                { $and: [{ $gt: [{ $strLenCP: '$$l' }, 0] }, { $eq: [{ $substrCP: ['$$l', { $subtract: [{ $strLenCP: '$$l' }, 1] }, 1] }, '.'] }] },
                { $substrCP: ['$$l', 0, { $subtract: [{ $strLenCP: '$$l' }, 1] }] },
                '$$l',
              ],
            },
          },
        },
      },
      in: {
        $let: {
          vars: { label: { $cond: [{ $eq: ['$$left', ''] }, '', { $arrayElemAt: [{ $split: ['$$left', '.'] }, -1] }] } },
          in: {
            $cond: [
              { $or: [{ $eq: ['$$label', ''] }, { $in: ['$$label', [...ATS_INFRA_LABELS]] }, { $regexMatch: { input: '$$label', regex: ATS_INFRA_LABEL_SRC } }] },
              '',
              companyX(wordsX('$$label')),
            ],
          },
        },
      },
    },
  };

  // employerFromSenderEmail, other hosts: registrableDomain, free-mail check, first label.
  const registrableX = {
    $let: {
      vars: { labels: { $filter: { input: { $split: ['$_okHost', '.'] }, as: 'l', cond: { $ne: ['$$l', ''] } } } },
      in: {
        $let: {
          vars: {
            reg: {
              $cond: [
                { $lte: [{ $size: '$$labels' }, 2] },
                '$$labels',
                {
                  $slice: [
                    '$$labels',
                    {
                      $cond: [
                        { $and: [{ $eq: [{ $strLenCP: { $arrayElemAt: ['$$labels', -1] } }, 2] }, { $in: [{ $arrayElemAt: ['$$labels', -2] }, [...SECOND_LEVEL_LABELS]] }] },
                        -3,
                        -2,
                      ],
                    },
                  ],
                },
              ],
            },
          },
          in: {
            $cond: [
              { $or: [{ $eq: [{ $size: '$$reg' }, 0] }, { $in: [joinWith('$$reg', '.'), FREE_MAIL_DOMAINS] }] },
              '',
              companyX(wordsX({ $arrayElemAt: ['$$reg', 0] })),
            ],
          },
        },
      },
    },
  };

  // normalizeDisplayName: "no-reply" at word bounds and "(...)" are dropped like the JS replaces.
  const displayX = {
    $cond: [
      { $or: [{ $eq: ['$_okName', ''] }, { $gte: [{ $indexOfCP: ['$_okName', '@'] }, 0] }] },
      '',
      joinWith(
        {
          $filter: {
            input: matches({ $toLower: '$_okName' }, '\\([^)]*\\)|(?<![a-z0-9_])no-?reply(?![a-z0-9_])|[\\p{L}\\p{N}]+'),
            as: 'w',
            cond: {
              $and: [
                { $ne: [{ $substrCP: ['$$w', 0, 1] }, '('] },
                { $not: [{ $in: ['$$w', ['no-reply', 'noreply', ...DISPLAY_NOISE_WORDS, ...COMPANY_SUFFIX_WORDS]] }] },
              ],
            },
          },
        },
        ''
      ),
    ],
  };

  return [
    { $addFields: { _okFrom: { $trim: { input: S('$from') } } } },
    { $addFields: { _okM: { $regexFind: { input: '$_okFrom', regex: '^\\s*([\\s\\S]*?)\\s*<([^>]+)>\\s*$' } } } },
    // parseSender
    {
      $addFields: {
        _okName: {
          $cond: [
            { $eq: [{ $ifNull: ['$_okM', null] }, null] },
            '',
            {
              $trim: {
                input: {
                  $arrayElemAt: [{ $getField: { field: 'captures', input: { $regexFind: { input: { $arrayElemAt: ['$_okM.captures', 0] }, regex: '^"*([\\s\\S]*?)"*$' } } } }, 0],
                },
              },
            },
          ],
        },
        _okEmail: {
          $toLower: {
            $trim: {
              input: {
                $cond: [
                  { $ne: [S('$fromEmail'), ''] },
                  S('$fromEmail'),
                  {
                    $cond: [
                      { $ne: [{ $ifNull: ['$_okM', null] }, null] },
                      { $arrayElemAt: ['$_okM.captures', 1] },
                      { $cond: [{ $gte: [{ $indexOfCP: ['$_okFrom', '@'] }, 0] }, '$_okFrom', ''] },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    },
    { $addFields: { _okHost: { $ifNull: [{ $arrayElemAt: [{ $split: ['$_okEmail', '@'] }, 1] }, ''] } } },
    {
      $addFields: {
        _okAts: { $cond: [hostOk, { $ifNull: [{ $arrayElemAt: [{ $filter: { input: ATS_BY_LENGTH, as: 'd', cond: endsWithX('$_okHost', '$$d') } }, 0] }, ''] }, ''] },
      },
    },
    // employerFromSenderEmail, normalizeDisplayName, employerFromAtsLocalPart, outcomeCategory
    {
      $addFields: {
        _okDomain: { $cond: [hostOk, { $cond: [{ $ne: ['$_okAts', ''] }, atsLabelX, registrableX] }, ''] },
        _okDisplay: displayX,
        _okLocal: {
          $let: {
            vars: { local: { $arrayElemAt: [{ $split: ['$_okEmail', '@'] }, 0] } },
            in: {
              $cond: [
                { $or: [{ $eq: ['$_okAts', ''] }, { $in: ['$$local', [...GENERIC_LOCAL_PARTS]] }] },
                '',
                companyX(wordsX('$$local')),
              ],
            },
          },
        },
        _okCat: { $toLower: { $cond: [{ $ne: [S('$clientNotifyCategory'), ''] }, S('$clientNotifyCategory'), S('$category')] } },
      },
    },
    // employerKey
    {
      $addFields: {
        _okEmployer: {
          $let: {
            vars: { company: companyX(wordsX('$verifyCompany')) },
            in: {
              $switch: {
                branches: [
                  { case: { $ne: ['$$company', ''] }, then: '$$company' },
                  { case: { $ne: ['$_okDomain', ''] }, then: '$_okDomain' },
                  { case: { $ne: ['$_okDisplay', ''] }, then: '$_okDisplay' },
                  { case: { $ne: ['$_okLocal', ''] }, then: '$_okLocal' },
                  { case: { $ne: [S('$threadId'), ''] }, then: { $concat: ['thread:', S('$threadId')] } },
                  { case: { $ne: [S('$messageId'), ''] }, then: { $concat: ['message:', S('$messageId')] } },
                ],
                default: { $cond: [{ $eq: [{ $ifNull: ['$_id', null] }, null] }, '', { $concat: ['digest:', { $toString: '$_id' }] }] },
              },
            },
          },
        },
        // normalizeSubject, step 1: leading reply / forward prefixes.
        _okSubject: {
          $let: {
            vars: { s: { $trim: { input: S('$subject') } } },
            in: {
              $let: {
                vars: { p: { $regexFind: { input: '$$s', regex: REPLY_PREFIXES_SRC, options: 'i' } } },
                in: { $substrCP: ['$$s', { $strLenCP: { $ifNull: ['$$p.match', ''] } }, { $strLenCP: '$$s' }] },
              },
            },
          },
        },
      },
    },
    // outcomeKey (normalizeJobTitle, normalizeSubject step 2)
    {
      $addFields: {
        [field]: {
          $let: {
            vars: { title: joinWith(withoutReqIdsX({ $toLower: S('$verifyJobTitle') }, '[\\p{L}\\p{N}]+'), ' ') },
            in: {
              $switch: {
                branches: [
                  { case: { $eq: ['$_okEmployer', ''] }, then: '' },
                  { case: { $in: ['$_okCat', USEFUL_CATEGORIES] }, then: { $concat: ['$_okCat', '|', '$_okEmployer'] } },
                  {
                    case: { $eq: ['$_okCat', REJECTION_CATEGORY] },
                    then: {
                      $concat: [
                        'rejection|',
                        '$_okEmployer',
                        '|',
                        {
                          $cond: [
                            { $ne: ['$$title', ''] },
                            { $concat: ['title:', '$$title'] },
                            { $concat: ['subject:', joinWith(withoutReqIdsX({ $toLower: '$_okSubject' }, '\\p{L}+'), ' ')] },
                          ],
                        },
                      ],
                    },
                  },
                ],
                default: '',
              },
            },
          },
        },
      },
    },
    { $unset: TEMP },
  ];
}
