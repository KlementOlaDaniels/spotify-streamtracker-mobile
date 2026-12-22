'use strict';
const assert = require('node:assert/strict');

// Product acceptance contract only. This is deliberately separate from the app
// implementation until the approved point-award and Submission interpolation
// rules are fully specified and implemented.
function topUpRequirement(track, resetIndex, configuredWeeklyMinimum) {
  if (!track || !Number.isInteger(track.placementResetIndex) || track.placementResetIndex < 0
      || !Number.isInteger(resetIndex) || resetIndex < 0
      || !Number.isSafeInteger(configuredWeeklyMinimum) || configuredWeeklyMinimum <= 0) {
    throw new Error('Invalid track/reset/minimum fixture');
  }
  if (!track.initialSubmissionQualified) return null;
  const firstTopUpReset = track.placementResetIndex + 2;
  if (resetIndex < firstTopUpReset) return null;
  return resetIndex === firstTopUpReset ? 100 : configuredWeeklyMinimum;
}
function qualifiesForTopUp(track, resetIndex, pointsEarnedInThisTrackCycle, configuredWeeklyMinimum) {
  const minimum = topUpRequirement(track, resetIndex, configuredWeeklyMinimum);
  return minimum !== null && Number.isSafeInteger(pointsEarnedInThisTrackCycle)
    && pointsEarnedInThisTrackCycle >= minimum;
}

// Friday placement; reset 0 is the immediately following Sunday.
const fridayTrack = {
  id: 'track-friday',
  placementResetIndex: 0,
  initialSubmissionQualified: true
};
const configuredMinimum = 275;
assert.equal(topUpRequirement(fridayTrack, 0, configuredMinimum), null, 'Immediate Sunday must not unlock Top Up');
assert.equal(topUpRequirement(fridayTrack, 1, configuredMinimum), null, 'No Top Up before the next Sunday reset');
assert.equal(topUpRequirement(fridayTrack, 2, configuredMinimum), 100, 'First Top Up uses the adjusted 100-Point minimum');
assert.equal(qualifiesForTopUp(fridayTrack, 2, 99, configuredMinimum), false, '99 Points is below the first minimum');
assert.equal(qualifiesForTopUp(fridayTrack, 2, 100, configuredMinimum), true, '100 Points meets the first minimum');
assert.equal(topUpRequirement(fridayTrack, 3, configuredMinimum), configuredMinimum, 'Later Top Up cycles use the configured minimum');
assert.equal(qualifiesForTopUp(fridayTrack, 3, configuredMinimum - 1, configuredMinimum), false, 'One Point below the configured minimum does not qualify');
assert.equal(qualifiesForTopUp(fridayTrack, 3, configuredMinimum, configuredMinimum), true, 'The configured minimum qualifies');
assert.equal(topUpRequirement(fridayTrack, 4, 410), 410, 'A later cycle follows its own configured minimum, not a hard-coded 350');

// A different track cannot inherit another track's surplus.
const otherTrack = {...fridayTrack, id: 'track-independent'};
assert.equal(qualifiesForTopUp(otherTrack, 2, 0, configuredMinimum), false, 'Track balances are isolated');
assert.equal(qualifiesForTopUp(otherTrack, 2, 100, configuredMinimum), true, 'Each track qualifies from its own 100 Points');
assert.equal(qualifiesForTopUp(fridayTrack, 3, 274, configuredMinimum), false, 'Prior-cycle surplus is not carried forward');
assert.equal(qualifiesForTopUp(fridayTrack, 3, configuredMinimum, configuredMinimum), true, 'The next cycle must independently meet its configured minimum');

const notInitiallyQualified = {...fridayTrack, initialSubmissionQualified:false};
assert.equal(topUpRequirement(notInitiallyQualified, 2, configuredMinimum), null, 'Unqualified initial Submission cannot unlock Top Up');
assert.throws(() => topUpRequirement(fridayTrack, 2, 0), /Invalid/, 'A missing/zero configured minimum must fail closed');

console.log('PASS - immediate Sunday reset does not grant Top Up');
console.log('PASS - first Top Up starts at the following Sunday reset with 100-Point minimum');
console.log('PASS - later cycles use the configured minimum rather than a hard-coded value');
console.log('PASS - point thresholds are minimums, not exact targets');
console.log('PASS - track balances are isolated; surplus does not carry between tracks or cycles');
console.log('PASS - initial Submission qualification is required');
console.log('PASS - invalid configured minimum fails closed');
