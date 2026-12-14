import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildAdminPeerReviewMonitoringSummary,
  calculateProportionalPeerPoints,
  classifySubmissionMonitoringState,
  computeReviewerAvailabilityWaitInfo,
  filterAndSortPeerReviewCandidates,
  getSubmissionAnchorTimestampMs,
  SIX_HOUR_NO_REVIEW_LABEL,
  SIX_HOURS_MS,
  TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL,
  TWELVE_HOURS_MS,
} from '../src/utils/peerReviewUtils.ts';
import {
  calcProportional,
  evaluateReviewerWaitWindow,
  getSubmissionAnchorMs,
  parseServerTimestampMs,
} from '../api/peer-reviews/check-fallback.ts';

const NOW = Date.UTC(2026, 11, 13, 18, 0, 0);

function makeChallenge(overrides = {}) {
  return {
    id: 'chal-1',
    title: '7-Day Reusable Bag Challenge',
    description: 'Carry a reusable bag.',
    startDate: new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString(),
    endDate: new Date(NOW + 4 * 24 * 60 * 60 * 1000).toISOString(),
    rules: [],
    requiredActions: [],
    pointsReward: 20,
    eligibilityRequirements: 'All',
    eligibleCategories: ['High School Student', 'College Student', 'Community Individual'],
    peerReviewEnabled: true,
    status: 'ACTIVE',
    createdAt: new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString(),
    createdBy: 'topadmin',
    ...overrides,
  };
}

function makeSub(overrides = {}) {
  return {
    id: 'sub-1',
    userId: 'user-owner',
    userName: 'Enoch Alayande',
    userEmail: 'enoch@example.com',
    actionType: 'USED_REUSABLE_BAG',
    submissionCategory: 'CHALLENGE',
    challengeId: 'chal-1',
    challengeTitle: '7-Day Reusable Bag Challenge',
    originalChallengePoints: 20,
    description: 'Used reusable bag for shopping.',
    evidenceUrl: 'https://example.com/photo.jpg',
    submittedAt: new Date(NOW - 30 * 60 * 1000).toISOString(),
    status: 'PENDING',
    peerReviewEnabled: true,
    peerReviewCompletedCount: 0,
    peerReviewApprovalCount: 0,
    peerReviewRejectionCount: 0,
    peerReviewVotes: [],
    pointsEntitlementStatus: 'NONE',
    creditedPoints: 0,
    ...overrides,
  };
}

test('Part 2 Security & Permissions: firestore.rules preserves strict isolation while fixing legitimate peer-review vectors', () => {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rulesText = fs.readFileSync(rulesPath, 'utf8');

  // 1. Admin branch allows lastPeerCreditedSubmissionId on users/{userId}
  assert.match(rulesText, /'lastPeerCreditedSubmissionId'/);
  // 2. Member peer-review credit, self-release, and self-reversal on users/{userId} are key-locked
  // without requiring full unrelated profile validation (isValidUserPayload)
  const peerCreditSection = rulesText.slice(
    rulesText.indexOf('Atomic peer-review points/impact update'),
    rulesText.indexOf('allow delete: if isTopAdmin();')
  );
  assert.equal(peerCreditSection.includes('isValidUserPayload'), false);
  assert.ok(peerCreditSection.includes('lastPeerCreditedSubmissionId'));
  assert.ok(peerCreditSection.includes('existsAfter(/databases/$(database)/documents/peerReviews/'));
  assert.ok(peerCreditSection.includes('+ 0.02'));

  // 3. Self-review & Master Challenge same-group review & immutable vote rules remain strictly enforced
  assert.match(rulesText, /existing\(\)\.userId != request\.auth\.uid/);
  assert.match(rulesText, /get\(\/databases\/\$\(database\)\/documents\/submissions\/\$\(incoming\(\)\.submissionId\)\)\.data\.userId != request\.auth\.uid/);
  assert.match(rulesText, /isAllowedPeerReviewTarget/);
  assert.match(rulesText, /allow update, delete: if false;/);

  // 4. Legacy PERSONAL submissions remain eligible for peer review without opening arbitrary private collections
  assert.match(rulesText, /existing\(\)\.submissionCategory == 'PERSONAL'/);
});

test('Part 2 Peer Queue Candidate Filtering: enforces self-review block, Master group exclusion, and allows legacy PERSONAL', () => {
  const standardCh = makeChallenge({ id: 'ch-std', peerReviewEnabled: true });
  const masterContainer = makeChallenge({
    id: 'ch-master',
    isMasterChallenge: true,
    challengeType: 'MASTER',
    peerReviewEnabled: true,
  });

  const personalLegacy = makeSub({
    id: 'personal-enoch',
    userId: 'enoch-uid',
    userName: 'Enoch Alayande',
    userEmail: 'enoch@example.com',
    submissionCategory: 'PERSONAL',
    challengeId: undefined,
    peerReviewEnabled: false,
  });
  const ownSub = makeSub({
    id: 'sub-own',
    userId: 'rev-1',
    userEmail: 'rev1@example.com',
    challengeId: 'ch-std',
  });
  const sameGroupMaster = makeSub({
    id: 'master-same-grp',
    userId: 'peer-2',
    userEmail: 'peer2@example.com',
    challengeId: 'ch-master',
    isMasterChallenge: true,
    masterContainerId: 'ch-master',
    masterGroupId: 'grp-A',
  });
  const diffGroupMaster = makeSub({
    id: 'master-diff-grp',
    userId: 'peer-3',
    userEmail: 'peer3@example.com',
    challengeId: 'ch-master',
    isMasterChallenge: true,
    masterContainerId: 'ch-master',
    masterGroupId: 'grp-B',
  });

  const result = filterAndSortPeerReviewCandidates({
    submissions: [personalLegacy, ownSub, sameGroupMaster, diffGroupMaster],
    ownSubmissions: [ownSub],
    ownVotes: [],
    challenges: [standardCh, masterContainer],
    myMasterRegs: [
      {
        id: 'ch-master_rev-1',
        challengeId: 'ch-master',
        userId: 'rev-1',
        groupRecordId: 'grp-A',
        groupName: 'Group A',
        registeredAt: new Date(NOW - 86400000).toISOString(),
        locked: true,
      },
    ],
    selfIds: new Set(['rev-1']),
    selfEmails: new Set(['rev1@example.com']),
    nowMs: NOW,
  });

  const ids = result.eligibleToReview.map((s) => s.id);
  assert.ok(ids.includes('personal-enoch'), 'Eligible reviewer must see Personal submission');
  assert.ok(ids.includes('master-diff-grp'), 'Eligible reviewer must see other Master group submission');
  assert.equal(ids.includes('sub-own'), false, 'User must never review own submission');
  assert.equal(ids.includes('master-same-grp'), false, 'Master participant must not review own group');
});

test('Part 3A Submitter 6h/12h Rules & Denominator Floor: minimum denominator is TWO and labels distinguish 6h vs 12h', () => {
  // Minimum denominator is TWO (never 1)
  assert.equal(calculateProportionalPeerPoints(1, 1, 20), 0);
  assert.equal(calcProportional(1, 1, 20), 0);

  // Prompt example: 20 pts, 1 approval + 1 rejection => 20 * (1/2) = 10 pts
  assert.equal(calculateProportionalPeerPoints(1, 2, 20), 10);
  assert.equal(calculateProportionalPeerPoints(4, 5, 20), 16);
  // Extra >5 reviews are NOT discarded
  assert.equal(calculateProportionalPeerPoints(5, 6, 20), 16.67);

  // 0 reviews at 6h 10m => "6-HOUR LATE — NO PEER REVIEW", unawarded, not fallback eligible
  const sixHrNoRev = makeSub({
    id: 'sub-6h-0',
    submittedAt: new Date(NOW - (SIX_HOURS_MS + 10 * 60 * 1000)).toISOString(),
    peerReviewCompletedCount: 0,
  });
  const mon6 = classifySubmissionMonitoringState(sixHrNoRev, NOW);
  assert.equal(mon6.isSixHourNoReview, true);
  assert.equal(mon6.isTwelveHourInsufficientReviews, false);
  assert.equal(mon6.escalationLabel, SIX_HOUR_NO_REVIEW_LABEL);
  assert.equal(mon6.requiresAdminIntervention, true);
  assert.equal(mon6.fallbackEligible, false);
  assert.equal(mon6.pointsAwardingStatus, 'AWAITING_ADMIN_INTERVENTION');

  // 1 review at 12h 10m => "12-HOUR LATE — INSUFFICIENT REVIEWS", unawarded, NOT denominator 1
  const twelveHrOneRev = makeSub({
    id: 'sub-12h-1',
    submittedAt: new Date(NOW - (TWELVE_HOURS_MS + 10 * 60 * 1000)).toISOString(),
    peerReviewCompletedCount: 1,
    peerReviewApprovalCount: 1,
  });
  const mon12 = classifySubmissionMonitoringState(twelveHrOneRev, NOW);
  assert.equal(mon12.isSixHourNoReview, false);
  assert.equal(mon12.isTwelveHourInsufficientReviews, true);
  assert.equal(mon12.escalationLabel, TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL);
  assert.equal(mon12.requiresAdminIntervention, true);
  assert.equal(mon12.fallbackEligible, false);
  assert.equal(mon12.pointsAwardingStatus, 'AWAITING_ADMIN_INTERVENTION');

  // 2 reviews at 6h 10m => fallback eligible (uses denominator 2)
  const sixHrTwoRevs = makeSub({
    id: 'sub-6h-2',
    submittedAt: new Date(NOW - (SIX_HOURS_MS + 10 * 60 * 1000)).toISOString(),
    peerReviewCompletedCount: 2,
    peerReviewApprovalCount: 1,
    peerReviewRejectionCount: 1,
  });
  const mon2 = classifySubmissionMonitoringState(sixHrTwoRevs, NOW);
  assert.equal(mon2.isSixHourNoReview, false);
  assert.equal(mon2.isTwelveHourInsufficientReviews, false);
  assert.equal(mon2.fallbackEligible, true);
});

test('Part 3B Reviewer Availability & Post-6h Late Arrivals: enforces available work first, 6h wait, and non-blocking post-deadline arrivals', () => {
  // 1) Reviewer has 3 available eligible submissions -> MUST complete all 3 BEFORE 6h wait starts
  const step1 = evaluateReviewerWaitWindow({
    remainingNeeded: 5,
    existingWaitStartMs: null,
    alreadyReleased: false,
    availableAnchorsMs: [NOW - 1000, NOW - 2000, NOW - 3000],
    nowMs: NOW,
  });
  assert.equal(step1.action, 'COMPLETE_AVAILABLE_FIRST');

  // 2) Reviewer completes those 3 (now 0 available, 2 remaining) -> starts 6h wait
  const waitStartMs = NOW;
  const waitDeadlineMs = waitStartMs + SIX_HOURS_MS;
  const step2 = evaluateReviewerWaitWindow({
    remainingNeeded: 2,
    existingWaitStartMs: null,
    alreadyReleased: false,
    availableAnchorsMs: [],
    nowMs: waitStartMs,
  });
  assert.equal(step2.action, 'START_WAIT');
  assert.equal(step2.waitDeadlineMs, waitDeadlineMs);

  // 3) New submission arrives WITHIN 6-hour wait window -> blocks release until completed
  const withinWindowCheck = evaluateReviewerWaitWindow({
    remainingNeeded: 2,
    existingWaitStartMs: waitStartMs,
    existingWaitDeadlineMs: waitDeadlineMs,
    alreadyReleased: false,
    availableAnchorsMs: [waitStartMs + 2 * 60 * 60 * 1000],
    nowMs: waitDeadlineMs + 60 * 1000,
  });
  assert.equal(withinWindowCheck.action, 'KEEP_WAITING');
  assert.equal(withinWindowCheck.availableDuringWindowCount, 1);

  // 4) No submission arrived during 6h window, THEN a new submission arrives AFTER 6h deadline expired -> releases immediately without delay!
  const postDeadlineArrivalMs = waitDeadlineMs + 10 * 60 * 1000;
  const checkAfterExpiryMs = waitDeadlineMs + 15 * 60 * 1000;
  const afterWindowCheck = evaluateReviewerWaitWindow({
    remainingNeeded: 2,
    existingWaitStartMs: waitStartMs,
    existingWaitDeadlineMs: waitDeadlineMs,
    alreadyReleased: false,
    availableAnchorsMs: [postDeadlineArrivalMs],
    nowMs: checkAfterExpiryMs,
  });
  assert.equal(afterWindowCheck.action, 'RELEASE_QUALIFIED');
  assert.equal(afterWindowCheck.availableDuringWindowCount, 0);
  assert.equal(afterWindowCheck.availableAfterWindowCount, 1);

  const clientWaitInfo = computeReviewerAvailabilityWaitInfo(
    'chal-1',
    '7-Day Reusable Bag Challenge',
    3,
    1,
    [
      makeSub({
        id: 'held-rev-sub',
        userId: 'rev-user',
        pointsEntitlementStatus: 'PENDING_OBLIGATION',
        peerReviewStatus: 'AWAITING_OBLIGATION',
        peerReviewAvailabilityWaitStartedAt: new Date(waitStartMs).toISOString(),
        peerReviewAvailabilityWaitDeadlineAt: new Date(waitDeadlineMs).toISOString(),
      }),
    ],
    checkAfterExpiryMs,
    [postDeadlineArrivalMs]
  );
  assert.equal(clientWaitInfo.eligibleForRelease, true);
  assert.equal(clientWaitInfo.hasNewWorkAfterDeadline, true);
  assert.equal(clientWaitInfo.statusCode, 'WAIT_DEADLINE_REACHED');
});

test('Part 4 Admin & Top Admin Monitoring Summary: strictly separates Submitter vs Reviewer metrics with zero extra reads', () => {
  const ch = makeChallenge({ id: 'chal-1', peerReviewEnabled: true });
  const sub12h1 = makeSub({
    id: 's2',
    userId: 'u2',
    userName: 'Sub One',
    submittedAt: new Date(NOW - (TWELVE_HOURS_MS + 15 * 60 * 1000)).toISOString(),
    peerReviewCompletedCount: 1,
    peerReviewApprovalCount: 1,
  });
  const subAwaitingRelease = makeSub({
    id: 's3',
    userId: 'u3',
    userName: 'Reviewer Held',
    submittedAt: new Date(NOW - 3 * 60 * 60 * 1000).toISOString(),
    peerReviewCompletedCount: 4,
    peerReviewApprovalCount: 4,
    calculatedPeerPoints: 20,
    peerReviewStatus: 'AWAITING_OBLIGATION',
    pointsEntitlementStatus: 'PENDING_OBLIGATION',
    peerReviewAvailabilityWaitStartedAt: new Date(NOW - (SIX_HOURS_MS + 5 * 60 * 1000)).toISOString(),
    peerReviewAvailabilityWaitDeadlineAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
    peerReviewVotes: [
      { id: 's3_u1', submissionId: 's3', challengeId: 'chal-1', reviewerId: 'u1', decision: 'APPROVE', createdAt: new Date(NOW).toISOString() },
      { id: 's3_u2', submissionId: 's3', challengeId: 'chal-1', reviewerId: 'u2', decision: 'APPROVE', createdAt: new Date(NOW).toISOString() },
      { id: 's3_u4', submissionId: 's3', challengeId: 'chal-1', reviewerId: 'u4', decision: 'APPROVE', createdAt: new Date(NOW).toISOString() },
      { id: 's3_u5', submissionId: 's3', challengeId: 'chal-1', reviewerId: 'u5', decision: 'APPROVE', createdAt: new Date(NOW).toISOString() },
    ],
  });

  const sWait6h = makeSub({
    id: 's4',
    userId: 'u6',
    userName: 'Waiting Submitter',
    submittedAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
    peerReviewVotes: [
      { id: 's4_u3', submissionId: 's4', challengeId: 'ch-1', reviewerId: 'u3', decision: 'APPROVE', createdAt: new Date(NOW).toISOString() },
    ],
  });

  const sub0Pure = makeSub({
    id: 's0',
    userId: 'u0',
    userName: 'Pure Zero',
    submittedAt: new Date(NOW - (SIX_HOURS_MS + 15 * 60 * 1000)).toISOString(),
    peerReviewCompletedCount: 0,
    peerReviewVotes: [],
  });

  const summary = buildAdminPeerReviewMonitoringSummary(
    [sub0Pure, sub12h1, subAwaitingRelease, sWait6h],
    [ch],
    NOW
  );

  assert.equal(summary.submitters.counts.sixHourNoReview, 1);
  assert.equal(summary.submitters.counts.twelveHourInsufficient, 1);
  assert.equal(summary.submitters.counts.awaitingIntervention, 2);
  assert.equal(summary.submitters.counts.pointsAwaitingRelease, 1);

  const u3Reviewer = summary.reviewers.items.find((r) => r.userId === 'u3');
  assert.ok(u3Reviewer);
  assert.equal(u3Reviewer.pointsAwaitingRelease, 20);
  // u3 has not voted on s0Pure or sub12h1 yet -> 2 available remaining, so awaiting work >= 1
  assert.equal(u3Reviewer.availableEligibleCount, 2);
  assert.ok(summary.reviewers.counts.awaitingAdditionalWork >= 1);

  // Once u3 finishes reviewing s0Pure and sub12h1 too (now 0 available in queue and >6h since waitStartedAt), u3 reaches 6h wait deadline!
  sub0Pure.peerReviewVotes = [
    { id: 's0_u3', submissionId: 's0', challengeId: 'ch-1', reviewerId: 'u3', decision: 'APPROVE', createdAt: new Date(NOW).toISOString() },
  ];
  sub12h1.peerReviewVotes = [
    { id: 's2_u3', submissionId: 's2', challengeId: 'ch-1', reviewerId: 'u3', decision: 'APPROVE', createdAt: new Date(NOW).toISOString() },
  ];
  const subReleased = makeSub({
    id: 's5',
    userId: 'u9',
    userName: 'Released Reviewer',
    peerReviewCompletedCount: 4,
    peerReviewApprovalCount: 4,
    creditedPoints: 20,
    pointsAwarded: 20,
    pointsEntitlementStatus: 'CREDITED',
    peerReviewAvailabilityWaitStartedAt: new Date(NOW - TWELVE_HOURS_MS).toISOString(),
    peerReviewAvailabilityReleasedAt: new Date(NOW - 3600000).toISOString(),
  });
  const summary2 = buildAdminPeerReviewMonitoringSummary(
    [sub0Pure, sub12h1, subAwaitingRelease, sWait6h, subReleased],
    [ch],
    NOW
  );
  // Note: s5 wasn't voted by u3, so give u3 a vote on s5 too to verify 0 available -> WAIT_DEADLINE_REACHED
  subReleased.peerReviewVotes = [
    { id: 's5_u3', submissionId: 's5', challengeId: 'ch-1', reviewerId: 'u3', decision: 'APPROVE', createdAt: new Date(NOW).toISOString() },
  ];
  const summary3 = buildAdminPeerReviewMonitoringSummary(
    [sub0Pure, sub12h1, subAwaitingRelease, sWait6h, subReleased],
    [ch],
    NOW
  );
  assert.equal(summary2.reviewers.counts.releasedAfterWait, 1);
  assert.equal(summary3.reviewers.counts.reachedSixHourDeadline, 1);
  assert.equal(summary3.reviewers.counts.releasedAfterWait, 1);
  assert.equal(summary3.submitters.counts.pointsAwarded, 1);
});

test('Part 5 Server-Trusted Timing: submittedAtServer overrides skewed device clock submittedAt', () => {
  const skewedFutureDeviceClockIso = new Date(NOW + 48 * 60 * 60 * 1000).toISOString();
  const realServerEpochMs = NOW - (SIX_HOURS_MS + 5 * 60 * 1000);

  const subWithServerTs = makeSub({
    id: 'sub-skewed',
    submittedAt: skewedFutureDeviceClockIso,
    submittedAtServer: {
      seconds: Math.floor(realServerEpochMs / 1000),
      nanoseconds: 0,
    },
    _createTimeMs: realServerEpochMs,
  });

  assert.equal(getSubmissionAnchorTimestampMs(subWithServerTs, NOW), realServerEpochMs);
  assert.equal(getSubmissionAnchorMs(subWithServerTs, NOW), realServerEpochMs);
  assert.equal(parseServerTimestampMs({ _seconds: Math.floor(realServerEpochMs / 1000) }), realServerEpochMs);

  const mon = classifySubmissionMonitoringState(subWithServerTs, NOW);
  assert.equal(mon.isSixHourNoReview, true);
  assert.equal(mon.escalationLabel, SIX_HOUR_NO_REVIEW_LABEL);
});
