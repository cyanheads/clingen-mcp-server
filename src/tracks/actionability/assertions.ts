/** src/tracks/actionability/assertions.ts — ClinGen consensus vocabulary for filtering and reference. */

/** Published pair-level assertions and their reference descriptions. */
export const actionabilityAssertions = [
  [
    'Definitive Actionability',
    'The panel assigned its definitive clinical actionability classification.',
  ],
  ['Strong Actionability', 'The panel assigned strong clinical actionability.'],
  ['Moderate Actionability', 'The panel assigned moderate clinical actionability.'],
  ['Limited Actionability', 'The panel assigned limited clinical actionability.'],
  ['Assertion Pending', 'The panel has yet to finalize its consensus.'],
  ['N/A - Insufficient evidence: early rule-out', 'Insufficient evidence at initial review.'],
  ['N/A - Insufficient evidence: expert review', 'Insufficient evidence at expert review.'],
  ['No Assertion: scoring group absence', 'No scoring group supplied an assertion.'],
] as const;
