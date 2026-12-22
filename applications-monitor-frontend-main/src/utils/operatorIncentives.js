// Monthly incentive slabs for operators, applied to COMPLETE applications only
// (the performance-report API already leaves incomplete ones out).
// bonus is the rupee amount paid on top of the stipend; 0 means stipend only.

export const INCENTIVE_TIERS = Object.freeze([
  { min: 3500, max: Infinity, bonus: 5000, color: 'from-purple-500 to-purple-600', bgColor: 'from-purple-50 to-purple-100', textColor: 'text-purple-700', borderColor: 'border-purple-200' },
  { min: 3000, max: 3499, bonus: 4000, color: 'from-indigo-500 to-indigo-600', bgColor: 'from-indigo-50 to-indigo-100', textColor: 'text-indigo-700', borderColor: 'border-indigo-200' },
  { min: 2700, max: 2999, bonus: 3000, color: 'from-blue-500 to-blue-600', bgColor: 'from-blue-50 to-blue-100', textColor: 'text-blue-700', borderColor: 'border-blue-200' },
  { min: 2300, max: 2699, bonus: 2500, color: 'from-cyan-500 to-cyan-600', bgColor: 'from-cyan-50 to-cyan-100', textColor: 'text-cyan-700', borderColor: 'border-cyan-200' },
  { min: 2000, max: 2299, bonus: 1500, color: 'from-teal-500 to-teal-600', bgColor: 'from-teal-50 to-teal-100', textColor: 'text-teal-700', borderColor: 'border-teal-200' },
  { min: 1800, max: 1999, bonus: 500, color: 'from-green-500 to-green-600', bgColor: 'from-green-50 to-green-100', textColor: 'text-green-700', borderColor: 'border-green-200' },
  { min: 1500, max: 1799, bonus: 0, color: 'from-slate-400 to-slate-500', bgColor: 'from-slate-50 to-slate-100', textColor: 'text-slate-700', borderColor: 'border-slate-200' },
]);

export const LOWEST_INCENTIVE_TIER_MIN = INCENTIVE_TIERS[INCENTIVE_TIERS.length - 1].min;

export function formatRupees(amount) {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

export function formatIncentiveTierRange(tier) {
  if (tier.max === Infinity) return `${tier.min.toLocaleString()}+`;
  return `${tier.min.toLocaleString()}–${tier.max.toLocaleString()}`;
}

export function payoutLabel(bonus) {
  return bonus > 0 ? `Stipend + ${formatRupees(bonus)}` : 'Stipend only';
}

/** The slab an operator lands in. tierIndex -1 means below every slab. */
export function getTierInfo(applications) {
  const count = Math.max(0, Number(applications) || 0);
  if (count < LOWEST_INCENTIVE_TIER_MIN) {
    return {
      tier: `Under ${LOWEST_INCENTIVE_TIER_MIN.toLocaleString()}`,
      tierIndex: -1,
      min: 0,
      max: LOWEST_INCENTIVE_TIER_MIN - 1,
      bonus: 0,
      payout: payoutLabel(0),
    };
  }
  const index = INCENTIVE_TIERS.findIndex((t) => count >= t.min && count <= t.max);
  const tierIndex = index === -1 ? 0 : index;
  const tier = INCENTIVE_TIERS[tierIndex];
  return { ...tier, tierIndex, tier: formatIncentiveTierRange(tier), payout: payoutLabel(tier.bonus) };
}

/** How far an operator is from the next slab. nextTier null means top slab. */
export function getNextTierProgress(applications) {
  const count = Math.max(0, Number(applications) || 0);
  const current = getTierInfo(count);
  if (current.tierIndex === 0) return { nextTier: null, progress: 100, remaining: 0 };

  const nextTier = current.tierIndex === -1
    ? INCENTIVE_TIERS[INCENTIVE_TIERS.length - 1]
    : INCENTIVE_TIERS[current.tierIndex - 1];
  const from = current.tierIndex === -1 ? 0 : current.min;
  const progress = ((count - from) / (nextTier.min - from)) * 100;
  return {
    nextTier,
    progress: Math.min(Math.max(progress, 0), 100),
    remaining: Math.max(0, nextTier.min - count),
  };
}
