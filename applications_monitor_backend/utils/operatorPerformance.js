// Operators Performance Report: how many applications each operator gets
// credit for in a date range.
//
// Only COMPLETE applications count. A job counts when its status is applied,
// rejected, interviewing or offer AND the operator finished it (downloaded is
// true). A job in one of those statuses that was never downloaded is an
// incomplete application: it earns nothing and is left out of every number on
// the report, including the incentive tier.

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

/**
 * Aggregation over jobs: one row per operator,
 * { operatorEmail, completedCount, incompleteCount }.
 * incompleteCount is shown on the report as "subtracted" so operators can see
 * what was left out; it never adds to completedCount.
 * Operators with any job in the range get a row, even when both counts are 0.
 */
export function performancePipeline({ operatorEmails, datePatterns }) {
  return [
    {
      $match: {
        operatorEmail: { $in: operatorEmails },
        appliedDate: { $exists: true, $nin: [null, ''] },
        $or: datePatterns.map((pattern) => ({ appliedDate: { $regex: pattern } })),
      },
    },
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
