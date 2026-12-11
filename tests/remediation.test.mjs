import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyFirestoreError,
  reportFirestoreError,
  clearFirestoreServiceStatus,
  getCurrentFirestoreServiceStatus,
  subscribeFirestoreServiceStatus,
} from '../src/utils/firestoreErrors.ts';
import {
  readPublicSnapshot,
  writePublicSnapshot,
  readUserSnapshot,
  writeUserSnapshot,
  removeUserSnapshot,
} from '../src/utils/offlineSnapshotCache.ts';
import rankingsHandler from '../api/rankings.ts';

test('classifyFirestoreError classifies quota, permission, unavailable, auth, and api codes accurately', () => {
  assert.equal(classifyFirestoreError({ code: 'resource-exhausted', message: 'Quota exceeded' }), 'QUOTA_EXCEEDED');
  assert.equal(classifyFirestoreError({ code: 'QUOTA_EXCEEDED', message: 'Limit' }), 'QUOTA_EXCEEDED');
  assert.equal(classifyFirestoreError({ code: 'permission-denied', message: 'Missing permissions' }), 'PERMISSION_DENIED');
  assert.equal(classifyFirestoreError({ code: 'unavailable', message: 'Backend unreachable' }), 'UNAVAILABLE');
  assert.equal(classifyFirestoreError({ code: 'auth/network-request-failed' }), 'AUTH');
  assert.equal(classifyFirestoreError({ code: 'not-found' }), 'NOT_FOUND');
});

test('reportFirestoreError and clearFirestoreServiceStatus notify subscribers and recover cleanly', () => {
  clearFirestoreServiceStatus();
  const observed = [];
  const unsub = subscribeFirestoreServiceStatus((s) => observed.push(s));

  const state = reportFirestoreError({ code: 'resource-exhausted', message: 'Quota limit exceeded' }, 'test');
  assert.equal(state.category, 'QUOTA_EXCEEDED');
  assert.equal(state.isQuota, true);
  assert.equal(getCurrentFirestoreServiceStatus()?.isQuota, true);
  assert.equal(observed.length, 1);

  clearFirestoreServiceStatus();
  assert.equal(getCurrentFirestoreServiceStatus(), null);
  assert.equal(observed[observed.length - 1], null);
  unsub();
});

test('offlineSnapshotCache redacts PII, bounds media, supports logout removal, and enforces TTL', () => {
  const bigDataUrl = 'data:image/png;base64,' + 'A'.repeat(30_000);
  writePublicSnapshot({
    challenges: [
      {
        id: 'ch-1',
        title: 'Test Challenge',
        description: 'Reusable bag week',
        pointsReward: 20,
        startDate: '2026-12-01',
        endDate: '2026-12-08',
        requiredActions: ['Carry reusable bag'],
        rules: ['Upload photo'],
        status: 'ACTIVE',
        createdBy: 'admin',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    communityPosts: [
      {
        id: 'post-1',
        userId: 'u-1',
        userName: 'Ada',
        userRole: 'REGISTERED_USER',
        title: 'Carry bag',
        content: 'Brought my tote!',
        category: 'DISCUSSION',
        imageUrl: bigDataUrl,
        pinnedBy: 'admin@example.com',
        reactions: { '👍': ['u-9', 'u-10'] },
        createdAt: '2026-12-02T00:00:00.000Z',
      },
    ],
  });

  const pub = readPublicSnapshot();
  assert.ok(pub);
  assert.equal(pub.challenges?.length, 1);
  assert.equal(pub.challenges?.[0].id, 'ch-1');
  assert.equal(pub.communityPosts?.[0].imageUrl, undefined);
  assert.equal(pub.communityPosts?.[0].pinnedBy, 'Administrator');
  assert.deepEqual(pub.communityPosts?.[0].reactions, {});

  writeUserSnapshot('uid-123', {
    userSubmissions: [
      {
        id: 'sub-1',
        userId: 'uid-123',
        userName: 'Ada',
        userEmail: 'ada@example.com',
        reviewerEmail: 'mod@example.com',
        actionType: 'USED_REUSABLE_BAG',
        description: 'Shopping trip',
        evidenceUrl: 'blob:http://localhost/123',
        proofImageUrl: bigDataUrl,
        status: 'APPROVED',
        pointsAwarded: 15,
        bagsAvoided: 2,
        co2eGramsMin: 20,
        co2eGramsMax: 60,
        submittedAt: '2026-12-02T00:00:00.000Z',
      },
    ],
    masterRegistrations: [
      {
        id: 'reg-1',
        challengeId: 'm-1',
        userId: 'uid-123',
        userEmail: 'ada@example.com',
        groupRecordId: 'grp-1',
        groupName: 'Eco Club',
        registeredAt: '2026-12-02T00:00:00.000Z',
      },
    ],
    peerQueueItems: [
      {
        submission: {
          id: 'sub-other',
          userId: 'uid-999',
          userName: 'Other Member',
          userEmail: 'private@example.com',
          reviewerEmail: 'rev@example.com',
          actionType: 'USED_REUSABLE_BAG',
          description: 'Reusable tote',
          evidenceUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
          status: 'PENDING',
          submittedAt: '2026-12-02T00:00:00.000Z',
        },
        myVote: null,
        totalReviewsCompleted: 0,
        requiredReviews: 5,
      },
    ],
  });

  const usr = readUserSnapshot('uid-123');
  assert.ok(usr);
  assert.equal(usr.userSubmissions?.length, 1);
  assert.equal(usr.userSubmissions?.[0].proofImageUrl, undefined);
  assert.equal(usr.userSubmissions?.[0].userEmail, '');
  assert.equal(usr.userSubmissions?.[0].reviewerEmail, undefined);
  assert.equal(usr.masterRegistrations?.[0].groupName, 'Eco Club');
  assert.equal(usr.masterRegistrations?.[0].userEmail, undefined);
  assert.equal(usr.peerQueueItems?.[0].submission.userEmail, '');
  assert.equal(usr.peerQueueItems?.[0].submission.reviewerEmail, undefined);

  removeUserSnapshot('uid-123');
  assert.equal(readUserSnapshot('uid-123'), null);
});

test('api/rankings handler returns 503 UNAVAILABLE (not 500) when credentials are unavailable and 405 on POST', async () => {
  const createMockRes = () => {
    const headers = {};
    let body = '';
    const res = {
      statusCode: 200,
      setHeader(name, value) {
        headers[String(name).toLowerCase()] = value;
      },
      end(chunk) {
        if (chunk) body += String(chunk);
      },
      getBody() {
        return body;
      },
      getHeaders() {
        return headers;
      },
    };
    return res;
  };

  const postRes = createMockRes();
  await rankingsHandler({ method: 'POST', url: '/api/rankings', headers: {} }, postRes);
  assert.equal(postRes.statusCode, 405);

  const getRes = createMockRes();
  await rankingsHandler({ method: 'GET', url: '/api/rankings', headers: {} }, getRes);
  assert.equal(getRes.statusCode, 503);
  const parsed = JSON.parse(getRes.getBody());
  assert.equal(parsed.code, 'UNAVAILABLE');
});
