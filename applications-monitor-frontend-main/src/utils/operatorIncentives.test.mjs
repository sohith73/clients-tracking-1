// Operator incentive slabs: the rupee bonus on top of the stipend.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  INCENTIVE_TIERS,
  formatRupees,
  getTierInfo,
  getNextTierProgress,
  payoutLabel,
} from './operatorIncentives.js';

test('every slab boundary pays the right bonus', () => {
  const cases = [
    [0, 0], [1499, 0],
    [1500, 0], [1799, 0],
    [1800, 500], [1999, 500],
    [2000, 1500], [2299, 1500],
    [2300, 2500], [2699, 2500],
    [2700, 3000], [2999, 3000],
    [3000, 4000], [3499, 4000],
    [3500, 5000], [9000, 5000],
  ];
  for (const [apps, bonus] of cases) {
    assert.equal(getTierInfo(apps).bonus, bonus, `${apps} applications`);
  }
});

test('below the lowest slab is stipend only, never negative or NaN', () => {
  for (const apps of [-5, null, undefined, 'x', 1200]) {
    const info = getTierInfo(apps);
    assert.equal(info.tierIndex, -1);
    assert.equal(info.bonus, 0);
    assert.equal(info.payout, 'Stipend only');
  }
});

test('payout labels and rupee format', () => {
  assert.equal(payoutLabel(0), 'Stipend only');
  assert.equal(payoutLabel(2500), 'Stipend + ₹2,500');
  assert.equal(formatRupees(150000), '₹1,50,000');
});

test('slabs are ordered high to low with no gaps', () => {
  for (let i = 1; i < INCENTIVE_TIERS.length; i++) {
    assert.equal(INCENTIVE_TIERS[i].max + 1, INCENTIVE_TIERS[i - 1].min);
  }
});

test('progress to the next slab', () => {
  // 2,366 complete: in 2,300-2,699, 334 short of 2,700.
  const p = getNextTierProgress(2366);
  assert.equal(p.nextTier.min, 2700);
  assert.equal(p.remaining, 334);
  assert.equal(Math.round(p.progress), 17);

  const below = getNextTierProgress(750);
  assert.equal(below.nextTier.min, 1500);
  assert.equal(below.remaining, 750);
  assert.equal(below.progress, 50);

  assert.deepEqual(getNextTierProgress(4000), { nextTier: null, progress: 100, remaining: 0 });
});
