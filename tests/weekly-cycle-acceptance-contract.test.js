'use strict';
const assert = require('node:assert/strict');

// Acceptance-contract tests only. These fixtures encode the approved example;
// they do not invent the missing point-award table or Submission interpolation.
function topUpRequirement(track, resetIndex) {
  if (!track || !Number.isInteger(resetIndex) || resetIndex < 0) throw new Error('Invalid track/reset fixture');
  if (!track.initialSubmissionQualified) return null;
  const firstTopUpReset = track.placementResetIndex + 2;
  if (resetIndex < firstTopUpReset) return null;
  return resetIndex === firstTopUpReset ? 100 : 350;
}
function qualifiesForTopUp(track, resetIndex, pointsEarnedInThisTrackCycle) {
  const minimum = topUpRequirement(track, resetIndex);
  return minimum !== null && Number.isSafeInteger(pointsEarnedInThisTrackCycle)
    && pointsEarnedInThisTrackCycle >= minimum;
}

// Friday placement; reset 0 is the immediately following Sunday.
const fridayTrack = {
  id: 'track-friday',
  placementResetIndex: 0,
  initialSubmissionQualified: true
};
assert.equal(topUpRequirement(fridayTrack, 0), null, 'Immediate Sunday must not unlock Top Up');
assert.equal(topUpRequirement(fridayTrack, 1), null, 'No Top Up before the next Sunday reset');
assert.equal(topUpRequirement(fridayTrack, 2), 100, 'First Top Up uses the adjusted 100-Point minimum');
assert.equal(qualifiesForTopUp(fridayTrack, 2, 99), false, '99 Points is below the first minimum');
assert.equal(qualifiesForTopUp(fridayTrack, 2, 100), true, '100 Points meets the first minimum');
assert.equal(topUpRequirement(fridayTrack, 3), 350, 'Second Top Up uses the full 350-Point minimum');
assert.equal(qualifiesForTopUp(fridayTrack, 3, 349), false, '349 Points is below the second minimum');
assert.equal(qualifiesForTopUp(fridayTrack, 3, 350), true, '350 Points meets the second minimum');

// A different track cannot inherit the first track's 250-Point surplus.
const otherTrack = {
  id: 'track-independent',
  placementResetIndex: 0,
  initialSubmissionQualified: true
};
assert.equal(qualifiesForTopUp(otherTrack, 2, 0), false, 'Track balances are isolated');
assert.equal(qualifiesForTopUp(otherTrack, 2, 100), true, 'Each track qualifies from its own 100 Points');
assert.equal(qualifiesForTopUp(fridayTrack, 3, 250), false, 'Prior-cycle 250-Point excess is not carried forward');
assert.equal(qualifiesForTopUp(fridayTrack, 3, 350), true, 'Second cycle must independently meet 350 Points');

const notInitiallyQualified = {...fridayTrack, initialSubmissionQualified:false};
assert.equal(topUpRequirement(notInitiallyQualified, 2), null, 'Unqualified initial Submission cannot unlock Top Up');

console.log('PASS - immediate Sunday reset does not grant Top Up');
console.log('PASS - first Top Up starts at the following Sunday reset with 100-Point minimum');
console.log('PASS - second Top Up uses the full 350-Point minimum');
console.log('PASS - point thresholds are minimums, not exact targets');
console.log('PASS - track balances are isolated; surplus does not carry between tracks or cycles');
console.log('PASS - initial Submission qualification is required');
