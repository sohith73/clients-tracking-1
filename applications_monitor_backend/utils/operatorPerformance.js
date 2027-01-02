// Operators Performance Report: how many applications each operator gets
// credit for in a date range.
//
// Only COMPLETE applications count. A job counts when its status is applied,
// rejected, interviewing or offer AND the operator finished it: they downloaded
// the resume (downloaded is true), or applied with the FlashFire Auto Apply
// extension, which attaches the resume itself (utils/autofilledJobs.js). Any
// other job in one of those statuses is an incomplete application: it earns
// nothing and is left out of every number on the report, including the
// incentive tier.

import { findAutofilledCards } from './autofilledJobs.js';

/**
 * Regexes that match appliedDate strings ("9/5/2026, 8:32:36 pm", day first)
 * for every calendar day from start to end, inclusive.
 */
export function appliedDatePatterns(start, end) {
  const patterns = [];
  const current = new Date(start);
  while (current <= end) {
    const day = current.getDate();
    const month = current.getMonth() + 1;
    const year = current.getFullYear();
    const dayPattern = day < 10 ? `[0]?${day}` : `${day}`;
    const monthPattern = month < 10 ? `[0]?${month}` : `${month}`;
    patterns.push(new RegExp(`^${dayPattern}/${monthPattern}/${year}(?=$|\\D)`));
    current.setDate(current.getDate() + 1);
  }
  return patterns;
}

const COUNTED_STATUS = /applied|reject|interview|offer/;

const inRange = ({ operatorEmails, datePatterns }) => ({
  operatorEmail: { $in: operatorEmails },
  appliedDate: { $exists: true, $nin: [null, ''] },
  $or: datePatterns.map((pattern) => ({ appliedDate: { $regex: pattern } })),
});

/**
 * Aggregation over jobs by the downloaded flag alone: one row per operator,
 * { operatorEmail, completedCount, incompleteCount }. Use loadPerformance for
 * the numbers on the report.
 * incompleteCount is shown on the report as "subtracted" so operators can see
 * what was left out; it never adds to completedCount.
 * Operators with any job in the range get a row, even when both counts are 0.
 */
export function performancePipeline({ operatorEmails, datePatterns }) {
  return [
    { $match: inRange({ operatorEmails, datePatterns }) },
    {
      $addFields: {
        _counted: {
          $regexMatch: {
            input: { $toLower: { $ifNull: ['$currentStatus', ''] } },
            regex: COUNTED_STATUS.source,
          },
        },
        _downloaded: { $eq: ['$downloaded', true] },
      },
    },
    {
      $group: {
        _id: '$operatorEmail',
        completedCount: {
          $sum: { $cond: [{ $and: ['$_counted', '$_downloaded'] }, 1, 0] },
        },
        incompleteCount: {
          $sum: { $cond: [{ $and: ['$_counted', { $not: ['$_downloaded'] }] }, 1, 0] },
        },
      },
    },
    { $project: { _id: 0, operatorEmail: '$_id', completedCount: 1, incompleteCount: 1 } },
  ];
}

/**
 * The report's rows, { operatorEmail, completedCount, incompleteCount }, with
 * jobs applied to through the extension counted as complete.
 * @param {import('mongodb').Db} db
 */
export async function loadPerformance(db, { operatorEmails, datePatterns }) {
  const jobs = db.collection('jobdbs');
  const [rows, notDownloaded] = await Promise.all([
    jobs.aggregate(performancePipeline({ operatorEmails, datePatterns }), { allowDiskUse: true }).toArray(),
    jobs
      .find(
        { ...inRange({ operatorEmails, datePatterns }), downloaded: { $ne: true }, currentStatus: { $regex: COUNTED_STATUS.source, $options: 'i' } },
        { projection: { _id: 0, operatorEmail: 1, userID: 1, joblink: 1, companyName: 1, jobTitle: 1, appliedDate: 1 } },
      )
      .toArray(),
  ]);
  const autofilled = {};
  for (const card of await findAutofilledCards(db, notDownloaded)) {
    autofilled[card.operatorEmail] = (autofilled[card.operatorEmail] || 0) + 1;
  }
  return rows.map((r) => {
    // Never more than the row holds: the two reads are not one snapshot.
    const moved = Math.min(autofilled[r.operatorEmail] || 0, r.incompleteCount);
    return { ...r, completedCount: r.completedCount + moved, incompleteCount: r.incompleteCount - moved };
  });
}
