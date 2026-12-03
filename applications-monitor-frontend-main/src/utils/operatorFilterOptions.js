/**
 * Options for the "Last applied by" filter on Client Job Analysis.
 *
 * Two rules:
 *  1. One entry per operator. Names are stored with mixed casing ("Arjun" on
 *     some jobs, "arjun" on others), and a plain Set kept both, so the list
 *     showed every operator twice. The key is the trimmed, lowercased name.
 *  2. Only operators who applied in the last `activeDays` days. An operator is
 *     active when at least one client they were the last to apply for has
 *     daysSinceLastApply below `activeDays` (0 = today). Someone who has not
 *     applied for a week drops off the list.
 *
 * The currently selected value always stays in the list, so the select never
 * shows a filter that is applied but missing from its own options.
 *
 * If no row carries daysSinceLastApply at all (the apply-stats query failed on
 * the server), every name is kept rather than showing an empty dropdown.
 *
 * @param {Array<{lastAppliedOperatorName?: string, daysSinceLastApply?: number|null}>} rows
 * @param {object} [opts]
 * @param {number} [opts.activeDays=7]
 * @param {string} [opts.selected]  current filter value
 * @param {(name: string) => string} [opts.formatLabel]
 * @returns {Array<{value: string, label: string}>} sorted by label
 */
export function buildOperatorFilterOptions(rows, { activeDays = 7, selected = '', formatLabel = (s) => s } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const haveApplyStats = list.some((r) => Number.isInteger(r?.daysSinceLastApply));

  const labels = new Map(); // key -> display label
  const active = new Set();
  for (const r of list) {
    const raw = typeof r?.lastAppliedOperatorName === 'string' ? r.lastAppliedOperatorName.trim() : '';
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (!labels.has(key)) labels.set(key, formatLabel(raw));
    const days = r.daysSinceLastApply;
    if (!haveApplyStats || (Number.isInteger(days) && days < activeDays)) active.add(key);
  }

  const selectedKey = typeof selected === 'string' ? selected.trim().toLowerCase() : '';
  if (selectedKey) {
    active.add(selectedKey);
    if (!labels.has(selectedKey)) labels.set(selectedKey, formatLabel(selected.trim()));
  }

  return [...active]
    .map((key) => ({ value: key, label: labels.get(key) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
