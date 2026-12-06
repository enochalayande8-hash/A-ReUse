# A-ReUse (Awareness Global Movement) - Security Specification

## 1. Data Invariants
1. **Initial Top Admin Identity**: Initial Top Admin authority is strictly bound to Firebase Auth UID `Bo6cQS55HedBDEADJtcdTyaHqNa2` and owner email `enochalayande8@gmail.com`.
2. **Role Hierarchy**: `TOP_ADMIN` > `ADMIN` (must be `ACTIVE`) > `REGISTERED_USER`. Deactivated admins lose all admin capabilities immediately.
3. **No Self-Elevation or Profile Tampering**: Regular users can edit only their own profile fields, membership onboarding (`membershipCategory`, `termsAccepted`, `termsVersion`, `termsAcceptedAt`), and push preferences; they cannot alter `role` or inflate `verifiedPoints`.
4. **Top-Admin-Exclusive Peer Review Activation**: Only `TOP_ADMIN` may set or toggle `peerReviewEnabled` on `/challenges/{challengeId}`. Regular `ADMIN` accounts are blocked in UI, server API, and Firestore rules.
5. **Challenge Points Integrity**: Challenge submissions lock `originalChallengePoints` at creation; ordinary review cannot arbitrarily inflate awarded points.
6. **Peer Review Restrictions & Immutability**: `/peerReviews/{voteId}` is append-only (`allow update, delete: if false`), blocks self-review (`submission.userId != request.auth.uid`), blocks duplicate votes (`!exists(voteId)`), and limits submissions to at most 5 reviews.
7. **Transactional Points Reversal & Ledger**: `/pointsLedger/{txId}` is strictly immutable (`allow update, delete: if false`), preventing duplicate point awards on repeated re-approvals and reversing credited points cleanly on rejection.
8. **Push Tokens & Notification Privacy**: `/pushTokens/{tokenId}` is strictly readable and writable only by the token owner or `TOP_ADMIN`. Notifications allow end-users to toggle `read` status only.

## 2. Adversarial Test Matrix
1. **Self-Promotion to TOP_ADMIN**: Profile creation or update attempting `role: "TOP_ADMIN"` -> `PERMISSION_DENIED`.
2. **Regular Admin Toggling `peerReviewEnabled`**: Non-Top-Admin attempting to update `peerReviewEnabled` on `/challenges/{id}` -> `PERMISSION_DENIED`.
3. **Self-Awarding Points on Submission Creation**: Submitting proof with `status: "APPROVED"` or `pointsAwarded > 0` -> `PERMISSION_DENIED`.
4. **Self Peer Review**: Reviewing own submission in `/peerReviews/{voteId}` -> `PERMISSION_DENIED`.
5. **Duplicate Peer Review**: Writing second vote document for same `submissionId_reviewerId` -> `PERMISSION_DENIED`.
6. **Vote Tampering / Deletion**: Updating or deleting existing `/peerReviews/{voteId}` -> `PERMISSION_DENIED`.
7. **Ledger Forgery / Deletion**: Modifying or deleting `/pointsLedger/{txId}` -> `PERMISSION_DENIED`.
8. **Foreign Token Theft**: Reading or overwriting another user's `/pushTokens/{tokenId}` -> `PERMISSION_DENIED`.
9. **Unauthorized Challenge Creation/Renewal**: Regular member creating or renewing a challenge -> `PERMISSION_DENIED`.
10. **Audit Log Deletion**: Admin attempting to delete `/auditLogs/{id}` -> `PERMISSION_DENIED`.
11. **Notification Tampering**: Member changing `title` or `message` on a notification -> `PERMISSION_DENIED` (`affectedKeys().hasOnly(['read'])`).
12. **Inactive Admin Review**: Deactivated admin (`status: "INACTIVE"`) attempting to review a submission -> `PERMISSION_DENIED`.
