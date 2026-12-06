import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  getDocs,
  getDocFromServer,
  onSnapshot,
  limit,
  runTransaction,
  arrayUnion,
} from 'firebase/firestore';
import { db, auth } from './firebaseConfig';
import {
  User,
  ProofSubmission,
  Challenge,
  Prize,
  CommunityPost,
  ImpactSettings,
  OrganizationProfile,
  DEFAULT_ORGANIZATION_PROFILE,
  PaymentSettings,
  LeaderboardEntry,
  AdminUserRecord,
  SystemStats,
  AppNotification,
  PeerReviewDecision,
  PeerReviewVote,
  PeerReviewQueueItem,
  PointsTransaction,
} from '../../types';
import {
  computeSevenDayEndDate,
  isChallengeExpired,
  isChallengeExpiringSoon,
  getChallengeRemainingLabel,
} from '../../utils/challengeUtils';

/**
 * Validates connection to Firestore server on application load safely
 */
export async function testFirestoreConnection(): Promise<boolean> {
  if (!db) {
    console.warn('[Firestore] Database instance not initialized.');
    return false;
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    console.log('[Firestore] Live server connection established.');
    return true;
  } catch (error: any) {
    if (
      error?.code === 'unavailable' ||
      (error instanceof Error &&
        (error.message.includes('the client is offline') ||
         error.message.includes('unavailable') ||
         error.message.includes('Could not reach Cloud Firestore')))
    ) {
      console.warn('[Firestore] Backend connection initializing or offline mode active.');
      return false;
    }
    // Any other response (e.g., permission-denied for test doc) means backend was reached successfully
    return true;
  }
}

// ----------------------------------------------------
// USERS COLLECTION
// ----------------------------------------------------

export async function saveUserToFirestore(user: User): Promise<void> {
  if (!db || !user?.id) return;
  try {
    const userRef = doc(db, 'users', user.id);
    await setDoc(
      userRef,
      {
        fullName: user.fullName,
        email: user.email,
        role: user.role || 'REGISTERED_USER',
        accountStatus: user.accountStatus || 'ACTIVE',
        createdAt: user.createdAt || new Date().toISOString(),
        verifiedActionsCount: user.verifiedActionsCount || 0,
        verifiedPoints: user.verifiedPoints || 0,
        verifiedReusableBagUses: user.verifiedReusableBagUses || 0,
        verifiedBagsAvoided: user.verifiedBagsAvoided || 0,
        verifiedCo2eAvoidedGramsMin: user.verifiedCo2eAvoidedGramsMin || 0,
        verifiedCo2eAvoidedGramsMax: user.verifiedCo2eAvoidedGramsMax || 0,
        ...(user.profileImageUrl ? { profileImageUrl: user.profileImageUrl } : {}),
        ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
        ...(user.bio !== undefined ? { bio: user.bio } : {}),
        ...(user.firebaseUid ? { firebaseUid: user.firebaseUid } : {}),
        ...(user.adminStatus ? { adminStatus: user.adminStatus } : {}),
        ...(user.membershipCategory ? { membershipCategory: user.membershipCategory } : {}),
        ...(user.termsAccepted !== undefined ? { termsAccepted: user.termsAccepted } : {}),
        ...(user.termsVersion ? { termsVersion: user.termsVersion } : {}),
        ...(user.termsAcceptedAt ? { termsAcceptedAt: user.termsAcceptedAt } : {}),
        ...(user.pushNotificationsEnabled !== undefined
          ? { pushNotificationsEnabled: user.pushNotificationsEnabled }
          : {}),
      },
      { merge: true }
    );
  } catch (err) {
    console.warn('[Firestore] Note on saving user doc to Firestore:', err);
  }
}

export async function getUserFromFirestore(userId: string): Promise<User | null> {
  if (!db || !userId) return null;
  try {
    const userRef = doc(db, 'users', userId);
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      return { id: snap.id, ...snap.data() } as User;
    }
    return null;
  } catch (err) {
    console.warn('[Firestore] getUser error:', err);
    return null;
  }
}

export function subscribeToUserDoc(userId: string, callback: (user: Partial<User> | null) => void) {
  if (!db || !userId) return () => {};
  try {
    const userRef = doc(db, 'users', userId);
    return onSnapshot(userRef, (snap) => {
      if (snap.exists()) {
        callback({ id: snap.id, ...snap.data() } as User);
      } else {
        callback(null);
      }
    }, (err) => {
      console.warn('[Firestore] User doc listener error:', err);
    });
  } catch {
    return () => {};
  }
}

// ----------------------------------------------------
// SUBMISSIONS COLLECTION
// ----------------------------------------------------

export async function createSubmissionInFirestore(submission: ProofSubmission): Promise<void> {
  if (!db || !submission?.id) return;
  try {
    const subRef = doc(db, 'submissions', submission.id);
    const cleanPayload: Record<string, any> = {
      id: submission.id,
      userId: submission.userId,
      userName: submission.userName,
      userEmail: submission.userEmail,
      actionType: submission.actionType,
      description: submission.description,
      evidenceUrl: submission.evidenceUrl,
      submittedAt: submission.submittedAt,
      status: submission.status,
      submissionCategory: submission.submissionCategory || (submission.challengeId ? 'CHALLENGE' : 'PERSONAL'),
      creditedPoints: submission.creditedPoints ?? 0,
      deductedPoints: submission.deductedPoints ?? 0,
      currentPointsEntitlement: submission.currentPointsEntitlement ?? 0,
      pointsEntitlementStatus: submission.pointsEntitlementStatus || 'NONE',
    };

    const optionalFields: Array<keyof ProofSubmission> = [
      'proofImageUrl',
      'videoUrl',
      'mediaType',
      'cloudinaryPublicId',
      'cloudinarySecureUrl',
      'reviewedBy',
      'reviewerEmail',
      'reviewedAt',
      'reviewNote',
      'pointsAwarded',
      'bagsAvoided',
      'co2eGramsMin',
      'co2eGramsMax',
      'challengeId',
      'challengeTitle',
      'originalChallengePoints',
      'peerReviewEnabled',
      'peerReviewStatus',
      'peerReviewVotes',
      'peerReviewCompletedCount',
      'peerReviewApprovalCount',
      'peerReviewRejectionCount',
      'calculatedPeerPoints',
    ];
    for (const key of optionalFields) {
      if (submission[key] !== undefined) {
        cleanPayload[key] = submission[key];
      }
    }

    await setDoc(subRef, cleanPayload);
  } catch (err) {
    console.warn('[Firestore] createSubmission error:', err);
  }
}

export async function fetchUserSubmissionsFromFirestore(userId: string): Promise<ProofSubmission[]> {
  if (!db || !userId) return [];
  try {
    let snap;
    try {
      snap = await getDocs(query(collection(db, 'submissions'), where('userId', '==', userId)));
    } catch {
      snap = await getDocs(collection(db, 'submissions'));
    }
    const results = snap.docs
      .map((d) => ({ id: d.id, ...d.data() } as ProofSubmission))
      .filter((s) => s.userId === userId);
    return results.sort((a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime());
  } catch (err) {
    console.warn('[Firestore] fetchUserSubmissions error:', err);
    return [];
  }
}

// ----------------------------------------------------
// CHALLENGES COLLECTION
// ----------------------------------------------------

export async function fetchChallengesFromFirestore(): Promise<Challenge[]> {
  if (!db) return [];
  try {
    let docs: Challenge[] = [];
    try {
      const q = query(collection(db, 'challenges'), orderBy('createdAt', 'desc'));
      const snap = await getDocs(q);
      docs = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Challenge));
    } catch {
      const snap = await getDocs(collection(db, 'challenges'));
      docs = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Challenge));
    }
    return await sweepChallengeExpirationsInFirestore(docs);
  } catch (err) {
    console.warn('[Firestore] fetchChallenges error:', err);
    return [];
  }
}

export async function sweepChallengeExpirationsInFirestore(challengesList?: Challenge[]): Promise<Challenge[]> {
  const list = challengesList || [];
  if (!db || list.length === 0) return list;

  const now = Date.now();
  const updatedList: Challenge[] = [];

  for (const ch of list) {
    const startMs = new Date(ch.startDate).getTime();
    const sevenDayEnd = ch.startDate ? computeSevenDayEndDate(ch.startDate) : ch.endDate;
    let nextStatus = ch.status;

    if (ch.status !== 'INACTIVE') {
      if (isChallengeExpired(ch, now)) {
        nextStatus = 'COMPLETED';
        if (ch.status !== 'COMPLETED') {
          await setDoc(
            doc(db, 'challenges', ch.id),
            {
              status: 'COMPLETED',
              endDate: sevenDayEnd,
              expiredAt: new Date(now).toISOString(),
            },
            { merge: true }
          ).catch(() => {});

          await createNotificationInFirestore({
            id: `notif_ALL_chal_expired_${ch.id}_${ch.renewalCount || 0}`,
            userId: 'ALL',
            title: `Challenge Ended: ${ch.title}`,
            message: `The 7-day challenge "${ch.title}" has ended and moved to challenge history.`,
            type: 'CHALLENGE_EXPIRED',
            read: false,
            createdAt: new Date(now).toISOString(),
            linkTab: 'challenges',
            actionLabel: 'View Challenges',
            eventKey: `chal_expired_${ch.id}_${ch.renewalCount || 0}`,
            metadata: { challengeId: ch.id },
          });
        }
      } else if (!Number.isNaN(startMs) && startMs <= now && ch.status === 'UPCOMING') {
        nextStatus = 'ACTIVE';
        await setDoc(
          doc(db, 'challenges', ch.id),
          { status: 'ACTIVE', endDate: sevenDayEnd },
          { merge: true }
        ).catch(() => {});
      }

      if (nextStatus === 'ACTIVE' && isChallengeExpiringSoon(ch, now)) {
        const remaining = getChallengeRemainingLabel(ch, now);
        await createNotificationInFirestore({
          id: `notif_ALL_chal_expiring_${ch.id}_${ch.renewalCount || 0}`,
          userId: 'ALL',
          title: `Challenge Ending Soon: ${ch.title} ⏳`,
          message: `"${ch.title}" expires in ${remaining}. Submit your verified proof before the 7-day window closes!`,
          type: 'CHALLENGE_EXPIRING_SOON',
          read: false,
          createdAt: new Date(now).toISOString(),
          linkTab: 'challenges',
          actionLabel: 'Join Challenge',
          eventKey: `chal_expiring_${ch.id}_${ch.renewalCount || 0}`,
          metadata: { challengeId: ch.id },
        });
      }
    }

    updatedList.push({
      ...ch,
      endDate: sevenDayEnd,
      status: nextStatus,
    });
  }

  return updatedList;
}

export async function saveChallengeToFirestore(challenge: Challenge): Promise<void> {
  if (!db || !challenge?.id) return;
  try {
    const startIso = challenge.startDate || new Date().toISOString();
    const sevenDayEnd = computeSevenDayEndDate(startIso);
    const cRef = doc(db, 'challenges', challenge.id);
    await setDoc(
      cRef,
      {
        ...challenge,
        startDate: startIso,
        endDate: sevenDayEnd,
      },
      { merge: true }
    );
  } catch (err) {
    console.warn('[Firestore] saveChallenge error:', err);
  }
}

export async function renewChallengeInFirestore(
  challengeId: string,
  adminUser?: User | null
): Promise<Challenge | null> {
  if (!db || !challengeId) return null;
  try {
    const cRef = doc(db, 'challenges', challengeId);
    const snap = await getDoc(cRef);
    if (!snap.exists()) return null;

    const current = { id: snap.id, ...snap.data() } as Challenge;
    const nowIso = new Date().toISOString();
    const nextEnd = computeSevenDayEndDate(nowIso);
    const nextRenewalCount = (current.renewalCount || 0) + 1;

    const updated: Challenge = {
      ...current,
      startDate: nowIso,
      endDate: nextEnd,
      status: 'ACTIVE',
      renewedAt: nowIso,
      renewedBy: adminUser?.email || adminUser?.id || 'admin',
      renewalCount: nextRenewalCount,
    };

    await setDoc(cRef, updated, { merge: true });

    await createNotificationInFirestore({
      id: `notif_ALL_chal_renewed_${challengeId}_${nextRenewalCount}`,
      userId: 'ALL',
      title: `Challenge Renewed: ${current.title} 🔄`,
      message: `"${current.title}" has been renewed for a new 7-day cycle (${current.pointsReward} pts). Submit proof to participate!`,
      type: 'CHALLENGE_RENEWED',
      read: false,
      createdAt: nowIso,
      linkTab: 'challenges',
      actionLabel: 'View Challenge',
      eventKey: `chal_renewed_${challengeId}_${nextRenewalCount}`,
      metadata: { challengeId, renewalCount: nextRenewalCount },
    });

    return updated;
  } catch (err) {
    console.warn('[Firestore] renewChallenge error:', err);
    return null;
  }
}

// ----------------------------------------------------
// PRIZES COLLECTION
// ----------------------------------------------------

export async function fetchPrizesFromFirestore(): Promise<Prize[]> {
  if (!db) return [];
  try {
    const q = query(collection(db, 'prizes'), orderBy('createdAt', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() } as Prize));
  } catch (err) {
    console.warn('[Firestore] fetchPrizes error:', err);
    return [];
  }
}

export async function savePrizeToFirestore(prize: Prize): Promise<void> {
  if (!db || !prize?.id) return;
  try {
    const pRef = doc(db, 'prizes', prize.id);
    await setDoc(pRef, prize, { merge: true });
  } catch (err) {
    console.warn('[Firestore] savePrize error:', err);
  }
}

// ----------------------------------------------------
// COMMUNITY POSTS COLLECTION
// ----------------------------------------------------

export async function fetchCommunityPostsFromFirestore(): Promise<CommunityPost[]> {
  if (!db) return [];
  try {
    let docsData: CommunityPost[] = [];
    try {
      const q = query(collection(db, 'communityPosts'), orderBy('createdAt', 'desc'));
      const snap = await getDocs(q);
      docsData = snap.docs.map(d => ({ id: d.id, ...d.data() } as CommunityPost));
    } catch {
      const snap = await getDocs(collection(db, 'communityPosts'));
      docsData = snap.docs.map(d => ({ id: d.id, ...d.data() } as CommunityPost));
    }

    // Always sort pinned posts to the top, then date descending
    return docsData.sort((a, b) => {
      if (a.isPinned && !b.isPinned) return -1;
      if (!a.isPinned && b.isPinned) return 1;
      return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
    });
  } catch (err) {
    console.warn('[Firestore] fetchCommunityPosts error:', err);
    return [];
  }
}

export async function addCommunityPostToFirestore(post: CommunityPost): Promise<void> {
  if (!db || !post?.id) return;
  try {
    const postRef = doc(db, 'communityPosts', post.id);
    await setDoc(postRef, post);
  } catch (err) {
    console.warn('[Firestore] addCommunityPost error:', err);
  }
}

export async function toggleReactionInFirestore(
  postId: string,
  emoji: string,
  userId: string
): Promise<Record<string, string[]> | null> {
  if (!db || !postId || !emoji || !userId) return null;
  try {
    const postRef = doc(db, 'communityPosts', postId);
    const snap = await getDoc(postRef);
    if (!snap.exists()) return null;

    const data = snap.data();
    const reactions: Record<string, string[]> = { ...(data.reactions || {}) };
    const currentList: string[] = [...(reactions[emoji] || [])];
    const userIndex = currentList.indexOf(userId);

    if (userIndex > -1) {
      currentList.splice(userIndex, 1);
    } else {
      currentList.push(userId);
    }
    reactions[emoji] = currentList;

    const totalLikes = Object.values(reactions).reduce((sum, list) => sum + list.length, 0);

    await updateDoc(postRef, {
      reactions,
      likesCount: totalLikes,
    });

    return reactions;
  } catch (err) {
    console.warn('[Firestore] toggleReactionInFirestore error:', err);
    return null;
  }
}

export async function togglePinInFirestore(
  postId: string,
  isPinned: boolean,
  adminUser?: User | null
): Promise<boolean> {
  if (!db || !postId) return false;
  try {
    const postRef = doc(db, 'communityPosts', postId);
    const updatePayload: Record<string, any> = {
      isPinned,
    };
    if (isPinned) {
      updatePayload.pinnedAt = new Date().toISOString();
      updatePayload.pinnedBy = adminUser?.fullName || adminUser?.email || 'Admin';
    } else {
      updatePayload.pinnedAt = null;
      updatePayload.pinnedBy = null;
    }

    await updateDoc(postRef, updatePayload);
    return true;
  } catch (err) {
    console.warn('[Firestore] togglePinInFirestore error:', err);
    return false;
  }
}

export async function deleteCommunityPostFromFirestore(postId: string): Promise<boolean> {
  if (!db || !postId) return false;
  try {
    const postRef = doc(db, 'communityPosts', postId);
    await deleteDoc(postRef);
    return true;
  } catch (err) {
    console.warn('[Firestore] deleteCommunityPostFromFirestore error:', err);
    return false;
  }
}

// ----------------------------------------------------
// SETTINGS COLLECTION
// ----------------------------------------------------

export async function saveSettingToFirestore(key: string, data: any): Promise<void> {
  if (!db || !key) return;
  try {
    const sRef = doc(db, 'settings', key);
    await setDoc(sRef, data, { merge: true });
  } catch (err) {
    console.warn('[Firestore] saveSetting error:', err);
  }
}

export async function fetchSettingFromFirestore<T>(key: string): Promise<T | null> {
  if (!db || !key) return null;
  try {
    const sRef = doc(db, 'settings', key);
    const snap = await getDoc(sRef);
    if (snap.exists()) {
      return snap.data() as T;
    }
    return null;
  } catch (err) {
    console.warn('[Firestore] fetchSetting error:', err);
    return null;
  }
}

export async function saveOrgProfileToFirestore(profile: OrganizationProfile): Promise<void> {
  return saveSettingToFirestore('orgProfile', profile);
}

export async function fetchOrgProfileFromFirestore(): Promise<OrganizationProfile> {
  const profile = await fetchSettingFromFirestore<OrganizationProfile>('orgProfile');
  if (profile && profile.orgName) {
    return profile;
  }
  // Automatically seed and return default profile if none exists yet
  saveOrgProfileToFirestore(DEFAULT_ORGANIZATION_PROFILE).catch(() => {});
  return DEFAULT_ORGANIZATION_PROFILE;
}

// ----------------------------------------------------
// ADMIN SUBMISSIONS MANAGEMENT
// ----------------------------------------------------

export async function fetchAdminSubmissionsFromFirestore(statusFilter?: string): Promise<ProofSubmission[]> {
  if (!db) return [];
  try {
    let snap;
    if (statusFilter && statusFilter !== 'ALL') {
      try {
        snap = await getDocs(query(collection(db, 'submissions'), where('status', '==', statusFilter)));
      } catch (errFilter) {
        console.warn('[Firestore] Status query failed, falling back to full collection read:', errFilter);
        snap = await getDocs(collection(db, 'submissions'));
      }
    } else {
      snap = await getDocs(collection(db, 'submissions'));
    }

    let results = snap.docs.map((d) => ({ id: d.id, ...d.data() } as ProofSubmission));

    if (statusFilter && statusFilter !== 'ALL') {
      results = results.filter((s) => s.status === statusFilter);
    }

    // Always sort by date descending in JavaScript safely
    return results.sort((a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime());
  } catch (err) {
    console.warn('[Firestore] fetchAdminSubmissions error:', err);
    return [];
  }
}

export async function ensureAdminRecordInFirestore(
  userId: string,
  email: string,
  name?: string,
  role: 'TOP_ADMIN' | 'ADMIN' = 'TOP_ADMIN'
): Promise<void> {
  if (!db || !userId) return;
  const cleanEmail = email.toLowerCase().trim();
  const adminData: AdminUserRecord = {
    adminId: 'adm_' + userId,
    userId,
    email: cleanEmail,
    name: name || cleanEmail.split('@')[0],
    role,
    status: 'ACTIVE',
    createdAt: new Date().toISOString(),
    createdBy: 'SYSTEM_BOOTSTRAP',
    creatorEmail: cleanEmail,
  };

  try {
    const adminDocRef = doc(db, 'admins', userId);
    const existingSnap = await getDoc(adminDocRef);
    let resolvedStatus: 'ACTIVE' | 'INACTIVE' = 'ACTIVE';

    if (existingSnap.exists()) {
      const existing = existingSnap.data() as AdminUserRecord;
      // Never re-activate an administrator that was deactivated by the Top Admin
      if (role !== 'TOP_ADMIN' && existing.status === 'INACTIVE') {
        resolvedStatus = 'INACTIVE';
      }
    }

    const adminData: Partial<AdminUserRecord> = {
      adminId: 'adm_' + userId,
      userId,
      email: cleanEmail,
      name: name || cleanEmail.split('@')[0],
      role,
      status: resolvedStatus,
      createdAt: existingSnap.exists() ? (existingSnap.data().createdAt || new Date().toISOString()) : new Date().toISOString(),
      createdBy: existingSnap.exists() ? (existingSnap.data().createdBy || 'SYSTEM_BOOTSTRAP') : 'SYSTEM_BOOTSTRAP',
      creatorEmail: existingSnap.exists() ? (existingSnap.data().creatorEmail || cleanEmail) : cleanEmail,
    };

    await setDoc(adminDocRef, adminData, { merge: true });
    if (cleanEmail && cleanEmail !== userId) {
      await setDoc(doc(db, 'admins', cleanEmail), adminData, { merge: true });
    }
  } catch (err) {
    console.warn('[Firestore] ensureAdminRecord note:', err);
  }
}

export function compressImageToDataUrl(
  file: File,
  maxDimension = 1000,
  quality = 0.72
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.type === 'image/svg+xml') {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      const src = e.target?.result as string;
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, width, height);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, width, height);
          try {
            const jpegDataUrl = canvas.toDataURL('image/jpeg', quality);
            resolve(jpegDataUrl);
          } catch {
            resolve(canvas.toDataURL('image/jpeg', 0.75));
          }
        } else {
          resolve(src);
        }
      };
      img.onerror = () => resolve(src);
      img.src = src;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export async function reviewSubmissionInFirestore(
  submissionId: string,
  reviewData: {
    status: 'APPROVED' | 'REJECTED';
    reviewNote?: string;
    customPoints?: number;
    isOverride?: boolean;
  },
  reviewerUser?: User | null,
  fallbackSubmission?: ProofSubmission | null
): Promise<{ success: boolean; message: string; submission?: ProofSubmission }> {
  if (!db || !submissionId) return { success: false, message: 'Database unavailable' };

  try {
    const settingsSnap = await getDoc(doc(db, 'settings', 'impact')).catch(() => null);
    const settings = (settingsSnap?.exists() ? settingsSnap.data() : {}) as Partial<ImpactSettings>;
    const bagsPerReusable = Number(settings.bagsInOneReusable) || 10;
    const co2eMinPerBag = Number(settings.co2eMinGramsPerBag) || 15;
    const co2eMaxPerBag = Number(settings.co2eMaxGramsPerBag) || 33;
    const personalDefaultPoints = Number(settings.pointsPerApprovedAction) || 10;

    let subRef = doc(db, 'submissions', submissionId);
    let preSubSnap = await getDoc(subRef);

    // Ensure target user doc exists / can be located before transaction
    const existingData = preSubSnap.exists()
      ? ({ id: preSubSnap.id, ...preSubSnap.data() } as ProofSubmission)
      : fallbackSubmission || null;

    let resolvedUserId = existingData?.userId || '';
    if (resolvedUserId) {
      const checkUserSnap = await getDoc(doc(db, 'users', resolvedUserId)).catch(() => null);
      if (!checkUserSnap?.exists() && existingData?.userEmail) {
        const userQ = query(
          collection(db, 'users'),
          where('email', '==', existingData.userEmail.toLowerCase().trim()),
          limit(1)
        );
        const uSnap = await getDocs(userQ);
        if (!uSnap.empty) {
          resolvedUserId = uSnap.docs[0].id;
        }
      }
    }

    let challengePointsFallback = existingData?.originalChallengePoints;
    if (existingData?.challengeId && !challengePointsFallback) {
      const chSnap = await getDoc(doc(db, 'challenges', existingData.challengeId)).catch(() => null);
      if (chSnap?.exists()) {
        challengePointsFallback = Number(chSnap.data()?.pointsReward) || 15;
      }
    }

    const txResult = await runTransaction(db, async (transaction) => {
      let finalSubmission!: ProofSubmission;
      let pointsDelta = 0;
      let actionTypePerformed: 'AWARD' | 'REVERSAL' | 'RESTORE' | 'NONE' = 'NONE';
      let notificationTitle = '';
      let notificationBody = '';
      let notificationType: AppNotification['type'] = 'ACTION_APPROVED';
      const subSnap = await transaction.get(subRef);
      let currentSub: ProofSubmission;
      if (subSnap.exists()) {
        currentSub = { id: subSnap.id, ...subSnap.data() } as ProofSubmission;
      } else if (fallbackSubmission) {
        currentSub = { ...fallbackSubmission };
      } else {
        throw new Error('Submission not found.');
      }

      const targetUserId = resolvedUserId || currentSub.userId;
      const userRef = targetUserId ? doc(db, 'users', targetUserId) : null;
      const userSnap = userRef ? await transaction.get(userRef) : null;

      const isChallengeSubmission =
        currentSub.submissionCategory === 'CHALLENGE' || Boolean(currentSub.challengeId);

      // Feature 4: Fixed points integrity (ordinary admin reviews NEVER edit challenge points or inflate personal posts)
      const fixedChallengePoints = Number(
        currentSub.originalChallengePoints ?? challengePointsFallback ?? 15
      );
      const targetPointsIfApproved = isChallengeSubmission
        ? fixedChallengePoints
        : personalDefaultPoints;

      const prevCreditedPoints = Number(
        currentSub.creditedPoints ?? (currentSub.status === 'APPROVED' ? (currentSub.pointsAwarded || 0) : 0)
      );
      const prevActionCredited =
        currentSub.actionCredited ?? (currentSub.status === 'APPROVED' ? 1 : 0);
      const prevBagsCredited = Number(
        currentSub.bagsCountCredited ?? (currentSub.status === 'APPROVED' ? (currentSub.bagsAvoided || 0) : 0)
      );
      const prevReusableCredited = Number(
        currentSub.reusableUsesCredited ??
          (currentSub.status === 'APPROVED' && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
      );
      const prevCo2MinCredited = Number(
        currentSub.co2eMinCredited ?? (currentSub.status === 'APPROVED' ? (currentSub.co2eGramsMin || 0) : 0)
      );
      const prevCo2MaxCredited = Number(
        currentSub.co2eMaxCredited ?? (currentSub.status === 'APPROVED' ? (currentSub.co2eGramsMax || 0) : 0)
      );

      const nowIso = new Date().toISOString();
      const actorId = reviewerUser?.id || 'admin';
      const actorEmail = reviewerUser?.email || 'admin@movement.org';
      const cleanNote = (reviewData.reviewNote || '').trim();
      const wasPreviouslyRejected = currentSub.status === 'REJECTED' || (currentSub.deductedPoints || 0) > 0;

      const isApproving = reviewData.status === 'APPROVED';
      const targetBags = isApproving
        ? currentSub.actionType === 'USED_REUSABLE_BAG'
          ? bagsPerReusable
          : 1
        : 0;
      const targetReusable = isApproving && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
      const targetCo2Min = targetBags * co2eMinPerBag;
      const targetCo2Max = targetBags * co2eMaxPerBag;
      const targetActions = isApproving ? 1 : 0;
      const targetPoints = isApproving ? targetPointsIfApproved : 0;

      pointsDelta = Number((targetPoints - prevCreditedPoints).toFixed(2));
      const actionDelta = targetActions - prevActionCredited;
      const bagsDelta = targetBags - prevBagsCredited;
      const reusableDelta = targetReusable - prevReusableCredited;
      const co2MinDelta = targetCo2Min - prevCo2MinCredited;
      const co2MaxDelta = targetCo2Max - prevCo2MaxCredited;

      if (pointsDelta > 0) {
        actionTypePerformed = wasPreviouslyRejected ? 'RESTORE' : 'AWARD';
      } else if (pointsDelta < 0) {
        actionTypePerformed = 'REVERSAL';
      }

      const nextDeductedPoints =
        pointsDelta < 0
          ? Number(((currentSub.deductedPoints || 0) + Math.abs(pointsDelta)).toFixed(2))
          : currentSub.deductedPoints || 0;

      const overrideRecord =
        reviewData.isOverride || currentSub.peerReviewEnabled
          ? [
              ...(currentSub.overrideHistory || []),
              {
                adminId: actorId,
                adminEmail: actorEmail,
                previousStatus: currentSub.status,
                newStatus: reviewData.status,
                previousPoints: prevCreditedPoints,
                newPoints: targetPoints,
                note: cleanNote,
                timestamp: nowIso,
              },
            ]
          : currentSub.overrideHistory;

      const updatePayload: Partial<ProofSubmission> = {
        status: reviewData.status,
        reviewedBy: actorId,
        reviewerEmail: actorEmail,
        reviewedAt: nowIso,
        reviewNote: cleanNote,
        pointsAwarded: targetPoints,
        bagsAvoided: targetBags,
        co2eGramsMin: targetCo2Min,
        co2eGramsMax: targetCo2Max,
        creditedPoints: targetPoints,
        deductedPoints: nextDeductedPoints,
        currentPointsEntitlement: targetPoints,
        pointsEntitlementStatus: isApproving
          ? 'CREDITED'
          : prevCreditedPoints > 0
          ? 'REVERSED'
          : currentSub.pointsEntitlementStatus === 'REVERSED'
          ? 'REVERSED'
          : 'NONE',
        actionCredited: targetActions,
        bagsCountCredited: targetBags,
        reusableUsesCredited: targetReusable,
        co2eMinCredited: targetCo2Min,
        co2eMaxCredited: targetCo2Max,
        ...(currentSub.peerReviewEnabled || reviewData.isOverride
          ? {
              peerReviewStatus: 'OVERRIDDEN',
              overriddenBy: actorEmail,
              overriddenAt: nowIso,
              overrideNote: cleanNote,
              overrideHistory: overrideRecord,
            }
          : {}),
      };

      finalSubmission = {
        ...currentSub,
        ...updatePayload,
      };

      if (subSnap.exists()) {
        transaction.update(subRef, updatePayload as Record<string, any>);
      } else {
        transaction.set(subRef, finalSubmission);
      }

      if (userSnap && userSnap.exists() && userRef) {
        const u = userSnap.data() as User;
        transaction.update(userRef, {
          verifiedPoints: Math.max(0, Number(((Number(u.verifiedPoints) || 0) + pointsDelta).toFixed(2))),
          verifiedActionsCount: Math.max(0, (Number(u.verifiedActionsCount) || 0) + actionDelta),
          verifiedReusableBagUses: Math.max(0, (Number(u.verifiedReusableBagUses) || 0) + reusableDelta),
          verifiedBagsAvoided: Math.max(0, (Number(u.verifiedBagsAvoided) || 0) + bagsDelta),
          verifiedCo2eAvoidedGramsMin: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMin) || 0) + co2MinDelta),
          verifiedCo2eAvoidedGramsMax: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMax) || 0) + co2MaxDelta),
        });
      }

      if (pointsDelta !== 0 && targetUserId) {
        const txId = `tx_${submissionId}_${Date.now()}`;
        const ledgerEntry: PointsTransaction = {
          id: txId,
          userId: targetUserId,
          submissionId,
          ...(currentSub.challengeId ? { challengeId: currentSub.challengeId } : {}),
          type: actionTypePerformed === 'REVERSAL' ? 'REVERSAL' : actionTypePerformed === 'RESTORE' ? 'RESTORE' : 'AWARD',
          pointsDelta,
          balanceBefore: userSnap?.exists() ? Number(userSnap.data().verifiedPoints) || 0 : 0,
          balanceAfter: Math.max(
            0,
            Number(((Number(userSnap?.data()?.verifiedPoints) || 0) + pointsDelta).toFixed(2))
          ),
          reason:
            actionTypePerformed === 'REVERSAL'
              ? `Submission rejected after prior approval${cleanNote ? `: ${cleanNote}` : ''}`
              : actionTypePerformed === 'RESTORE'
              ? `Submission re-approved after prior rejection${cleanNote ? `: ${cleanNote}` : ''}`
              : `Submission approved by admin${cleanNote ? `: ${cleanNote}` : ''}`,
          actorId,
          actorEmail,
          createdAt: nowIso,
        };
        transaction.set(doc(db, 'pointsLedger', txId), ledgerEntry);
      }

      // Prepare user notification copy
      if (isApproving) {
        if (reviewData.isOverride) {
          notificationType = 'ADMIN_OVERRIDE';
          notificationTitle = 'Submission Approved by Admin Override';
          notificationBody = `An administrator overrode the review outcome and approved your submission (+${targetPoints} pts).`;
        } else if (actionTypePerformed === 'RESTORE') {
          notificationType = 'POINTS_RESTORED';
          notificationTitle = 'Submission Re-Approved & Points Restored';
          notificationBody = `Your submission was re-approved and +${pointsDelta} points were restored to your balance.`;
        } else {
          notificationType = 'ACTION_APPROVED';
          notificationTitle = 'Action Proof Approved! 🎉';
          notificationBody = `Your verified action was approved! +${targetPoints} points awarded and ${targetBags} single-use bags avoided.`;
        }
      } else {
        if (actionTypePerformed === 'REVERSAL') {
          notificationType = 'POINTS_DEDUCTED';
          notificationTitle = 'Submission Rejected & Points Reversed';
          notificationBody = `A previously approved submission was rejected, deducting ${Math.abs(pointsDelta)} points.${cleanNote ? ` Note: ${cleanNote}` : ''}`;
        } else {
          notificationType = 'ACTION_REJECTED';
          notificationTitle = 'Submission Review Notice ⚠️';
          notificationBody = `Your proof submission was not approved.${cleanNote ? ` Note: ${cleanNote}` : ''}`;
        }
      }
      return {
        finalSubmission,
        pointsDelta,
        actionTypePerformed,
        notificationTitle,
        notificationBody,
        notificationType,
      };
    });

    const {
      finalSubmission,
      pointsDelta,
      actionTypePerformed,
      notificationTitle,
      notificationBody,
      notificationType,
    } = txResult;

    if (finalSubmission?.userId && notificationTitle) {
      await createNotificationInFirestore({
        id: `notif_${finalSubmission.userId}_rev_${submissionId}_${Date.now()}`,
        userId: finalSubmission.userId,
        title: notificationTitle,
        message: notificationBody,
        type: notificationType,
        read: false,
        createdAt: new Date().toISOString(),
        linkTab: reviewData.status === 'APPROVED' ? 'rank' : 'proof',
        actionLabel: reviewData.status === 'APPROVED' ? 'View Standings' : 'View Submissions',
        metadata: { submissionId, pointsDelta },
      });
    }

    return {
      success: true,
      submission: finalSubmission,
      message:
        actionTypePerformed === 'REVERSAL'
          ? `Submission rejected and ${Math.abs(pointsDelta)} previously credited points reversed.`
          : actionTypePerformed === 'RESTORE'
          ? `Submission re-approved and +${pointsDelta} points restored without duplication.`
          : `Submission ${reviewData.status === 'APPROVED' ? 'approved' : 'rejected'} successfully!`,
    };
  } catch (err: any) {
    console.error('[Firestore] reviewSubmission error:', err);
    throw new Error(err.message || 'Failed to record review in Firestore');
  }
}

// ----------------------------------------------------
// PEER REVIEW SYSTEM (FEATURES 8, 9, 10)
// ----------------------------------------------------

export async function fetchPeerReviewQueueFromFirestore(
  userId: string,
  challengeId?: string
): Promise<{
  assignments: PeerReviewQueueItem[];
  obligations: Record<string, { completed: number; required: number; challengeTitle: string }>;
}> {
  if (!db || !userId) return { assignments: [], obligations: {} };
  try {
    const peerEnabledQuery = query(
      collection(db, 'submissions'),
      where('peerReviewEnabled', '==', true)
    );
    const ownSubsQuery = query(
      collection(db, 'submissions'),
      where('userId', '==', userId)
    );

    const [peerSnap, ownSnap, reviewsSnap, challengesSnap] = await Promise.all([
      getDocs(peerEnabledQuery).catch(() => ({ docs: [] })),
      getDocs(ownSubsQuery).catch(() => ({ docs: [] })),
      getDocs(collection(db, 'peerReviews')).catch(() => ({ docs: [] })),
      getDocs(collection(db, 'challenges')).catch(() => ({ docs: [] })),
    ]);

    const subMap = new Map<string, ProofSubmission>();
    [...(peerSnap.docs || []), ...(ownSnap.docs || [])].forEach((d) => {
      subMap.set(d.id, { id: d.id, ...d.data() } as ProofSubmission);
    });
    const allSubs = Array.from(subMap.values());
    const allVotes = (reviewsSnap.docs || []).map((d) => d.data() as PeerReviewVote & { submissionId: string; challengeId: string });
    const challengeMap = new Map<string, Challenge>();
    (challengesSnap.docs || []).forEach((d) => challengeMap.set(d.id, { id: d.id, ...d.data() } as Challenge));

    // Calculate reviewer obligation progress per challenge
    const obligations: Record<string, { completed: number; required: number; challengeTitle: string }> = {};
    const myParticipatedChallengeIds = new Set<string>();
    allSubs.forEach((s) => {
      if (s.userId === userId && s.challengeId && s.peerReviewEnabled) {
        myParticipatedChallengeIds.add(s.challengeId);
      }
    });

    for (const cId of myParticipatedChallengeIds) {
      const ch = challengeMap.get(cId);
      const completed = allVotes.filter((v) => v.reviewerId === userId && v.challengeId === cId).length;
      obligations[cId] = {
        completed,
        required: 5,
        challengeTitle: ch?.title || 'Challenge',
      };
    }

    // Fair distribution queue: other users' peer-review-enabled submissions needing votes (<5)
    const eligibleToReview = allSubs
      .filter((s) => {
        if (!s.peerReviewEnabled || !s.challengeId) return false;
        if (challengeId && s.challengeId !== challengeId) return false;
        if (s.userId === userId) return false; // cannot review own
        if (s.peerReviewStatus === 'OVERRIDDEN') return false;
        const completed = s.peerReviewCompletedCount ?? (s.peerReviewVotes?.length || 0);
        if (completed >= 5) return false;
        const alreadyVoted =
          (s.peerReviewVotes || []).some((v) => v.reviewerId === userId) ||
          allVotes.some((v) => v.submissionId === s.id && v.reviewerId === userId);
        return !alreadyVoted;
      })
      .sort((a, b) => {
        const countA = a.peerReviewCompletedCount ?? (a.peerReviewVotes?.length || 0);
        const countB = b.peerReviewCompletedCount ?? (b.peerReviewVotes?.length || 0);
        if (countA !== countB) return countA - countB;
        return new Date(a.submittedAt || 0).getTime() - new Date(b.submittedAt || 0).getTime();
      });

    const assignments: PeerReviewQueueItem[] = eligibleToReview.map((s) => ({
      submission: s,
      challengeTitle: s.challengeTitle || challengeMap.get(s.challengeId || '')?.title || 'Challenge',
      completedReviews: s.peerReviewCompletedCount ?? (s.peerReviewVotes?.length || 0),
      maxReviews: 5,
    }));

    return { assignments, obligations };
  } catch (err) {
    console.warn('[Firestore] fetchPeerReviewQueue error:', err);
    return { assignments: [], obligations: {} };
  }
}

export async function submitPeerReviewInFirestore(
  submissionId: string,
  decision: PeerReviewDecision,
  reviewerUser: User,
  comment?: string
): Promise<{
  submission: ProofSubmission;
  reviewerObligationCount: number;
  releasedCount: number;
  message: string;
}> {
  if (!db || !submissionId || !reviewerUser?.id) {
    throw new Error('Authentication and submission ID are required.');
  }

  // Pre-query before transaction: reviewer's existing votes in this challenge + reviewer's held own submissions
  const targetPreSnap = await getDoc(doc(db, 'submissions', submissionId));
  if (!targetPreSnap.exists()) {
    throw new Error('Submission not found.');
  }
  const targetPreData = { id: targetPreSnap.id, ...targetPreSnap.data() } as ProofSubmission;
  const challengeId = targetPreData.challengeId || '';

  const [submitterVotesSnap, reviewerVotesSnap, reviewerOwnSubsSnap, settingsSnap] = await Promise.all([
    challengeId
      ? getDocs(
          query(
            collection(db, 'peerReviews'),
            where('challengeId', '==', challengeId),
            where('reviewerId', '==', targetPreData.userId)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    challengeId
      ? getDocs(
          query(
            collection(db, 'peerReviews'),
            where('challengeId', '==', challengeId),
            where('reviewerId', '==', reviewerUser.id)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    challengeId
      ? getDocs(
          query(
            collection(db, 'submissions'),
            where('challengeId', '==', challengeId),
            where('userId', '==', reviewerUser.id)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    getDoc(doc(db, 'settings', 'impact')).catch(() => null),
  ]);

  const settings = (settingsSnap?.exists() ? settingsSnap.data() : {}) as Partial<ImpactSettings>;
  const bagsPerReusable = Number(settings.bagsInOneReusable) || 10;
  const co2eMinPerBag = Number(settings.co2eMinGramsPerBag) || 15;
  const co2eMaxPerBag = Number(settings.co2eMaxGramsPerBag) || 33;

  const voteDocId = `${submissionId}_${reviewerUser.id}`;
  const reviewerPriorVoteCount = reviewerVotesSnap.docs.filter((d) => d.id !== voteDocId).length;
  const reviewerNewObligationCount = reviewerPriorVoteCount + 1;
  const submitterObligationCount = submitterVotesSnap.docs.length;
  const reviewerOwnHeldSubIds = reviewerOwnSubsSnap.docs
    .map((d) => ({ id: d.id, ...d.data() } as ProofSubmission))
    .filter((s) => s.pointsEntitlementStatus === 'PENDING_OBLIGATION' && (s.peerReviewCompletedCount || 0) >= 4)
    .map((s) => s.id);

  const peerTxResult = await runTransaction(db, async (transaction) => {
    let updatedTargetSub!: ProofSubmission;
    let releasedCount = 0;
    const releasedNotifications: Array<{ title: string; message: string; points: number }> = [];
    let submitterNotif: { title: string; message: string; type: AppNotification['type'] } | null = null;
    const subRef = doc(db, 'submissions', submissionId);
    const voteRef = doc(db, 'peerReviews', voteDocId);
    const submitterUserRef = doc(db, 'users', targetPreData.userId);
    const reviewerUserRef = doc(db, 'users', reviewerUser.id);

    // 1. Perform ALL reads first
    const [subSnap, voteSnap, submitterUserSnap, reviewerUserSnap] = await Promise.all([
      transaction.get(subRef),
      transaction.get(voteRef),
      transaction.get(submitterUserRef),
      transaction.get(reviewerUserRef),
    ]);

    const heldSnaps = await Promise.all(
      reviewerOwnHeldSubIds.map((id) => transaction.get(doc(db, 'submissions', id)))
    );

    if (!subSnap.exists()) throw new Error('Submission not found.');
    const currentSub = { id: subSnap.id, ...subSnap.data() } as ProofSubmission;

    if (!currentSub.peerReviewEnabled) {
      throw new Error('Peer review is not enabled for this challenge.');
    }
    if (currentSub.userId === reviewerUser.id) {
      throw new Error('You cannot review your own submission.');
    }
    if (voteSnap.exists() || (currentSub.peerReviewVotes || []).some((v) => v.reviewerId === reviewerUser.id)) {
      throw new Error('You have already reviewed this submission.');
    }
    const currentVotes = [...(currentSub.peerReviewVotes || [])];
    if (currentVotes.length >= 5) {
      throw new Error('This submission has already reached the maximum of 5 peer reviews.');
    }
    if (currentSub.peerReviewStatus === 'OVERRIDDEN') {
      throw new Error('This submission was already finalized by an administrator override.');
    }

    const nowIso = new Date().toISOString();
    const newVote: PeerReviewVote = {
      id: voteDocId,
      submissionId,
      challengeId,
      reviewerId: reviewerUser.id,
      reviewerName: reviewerUser.fullName,
      decision,
      ...(comment ? { comment: comment.trim() } : {}),
      createdAt: nowIso,
    };

    const nextVotes = [...currentVotes, newVote];
    const completedCount = nextVotes.length;
    const approvalCount = nextVotes.filter((v) => v.decision === 'APPROVE').length;
    const rejectionCount = nextVotes.filter((v) => v.decision === 'REJECT').length;
    const originalPoints = Number(currentSub.originalChallengePoints || 15);

    let calculatedPeerPoints = currentSub.calculatedPeerPoints;
    let nextStatus = currentSub.status;
    let nextPeerStatus = currentSub.peerReviewStatus || 'PENDING_REVIEWS';
    let nextEntitlementStatus = currentSub.pointsEntitlementStatus || 'NONE';
    const prevCreditedPoints = Number(currentSub.creditedPoints || 0);
    let nextCreditedPoints = prevCreditedPoints;
    let nextActionCredited = currentSub.actionCredited || 0;
    let nextBagsCredited = Number(currentSub.bagsCountCredited || 0);
    let nextReusableCredited = Number(currentSub.reusableUsesCredited || 0);
    let nextCo2MinCredited = Number(currentSub.co2eMinCredited || 0);
    let nextCo2MaxCredited = Number(currentSub.co2eMaxCredited || 0);

    // Feature 8: Only calculate after >= 4 completed reviews; denominator = actual completedCount (4 or 5)
    if (completedCount >= 4) {
      calculatedPeerPoints = Number(((approvalCount / completedCount) * originalPoints).toFixed(2));

      if (submitterObligationCount >= 5) {
        const targetBags =
          calculatedPeerPoints > 0
            ? currentSub.actionType === 'USED_REUSABLE_BAG'
              ? bagsPerReusable
              : 1
            : 0;
        const targetReusable = calculatedPeerPoints > 0 && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
        const targetActions = calculatedPeerPoints > 0 ? 1 : 0;
        const targetCo2Min = targetBags * co2eMinPerBag;
        const targetCo2Max = targetBags * co2eMaxPerBag;

        const pointsDelta = Number((calculatedPeerPoints - nextCreditedPoints).toFixed(2));
        const actionDelta = targetActions - nextActionCredited;
        const bagsDelta = targetBags - nextBagsCredited;
        const reusableDelta = targetReusable - nextReusableCredited;
        const co2MinDelta = targetCo2Min - nextCo2MinCredited;
        const co2MaxDelta = targetCo2Max - nextCo2MaxCredited;

        nextStatus = calculatedPeerPoints > 0 ? 'APPROVED' : 'REJECTED';
        nextPeerStatus = completedCount >= 5 ? 'FINALIZED' : 'INITIAL_CALCULATED';
        nextEntitlementStatus = calculatedPeerPoints > 0 ? 'CREDITED' : 'NONE';
        nextCreditedPoints = calculatedPeerPoints;
        nextActionCredited = targetActions;
        nextBagsCredited = targetBags;
        nextReusableCredited = targetReusable;
        nextCo2MinCredited = targetCo2Min;
        nextCo2MaxCredited = targetCo2Max;

        if (submitterUserSnap.exists() && (pointsDelta !== 0 || actionDelta !== 0)) {
          const u = submitterUserSnap.data() as User;
          const prevBal = Number(u.verifiedPoints) || 0;
          const nextBal = Math.max(0, Number((prevBal + pointsDelta).toFixed(2)));
          transaction.update(submitterUserRef, {
            verifiedPoints: nextBal,
            verifiedActionsCount: Math.max(0, (Number(u.verifiedActionsCount) || 0) + actionDelta),
            verifiedReusableBagUses: Math.max(0, (Number(u.verifiedReusableBagUses) || 0) + reusableDelta),
            verifiedBagsAvoided: Math.max(0, (Number(u.verifiedBagsAvoided) || 0) + bagsDelta),
            verifiedCo2eAvoidedGramsMin: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMin) || 0) + co2MinDelta),
            verifiedCo2eAvoidedGramsMax: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMax) || 0) + co2MaxDelta),
          });

          if (pointsDelta !== 0) {
            const txId = `tx_peer_${submissionId}_${completedCount}_${Date.now()}`;
            transaction.set(doc(db, 'pointsLedger', txId), {
              id: txId,
              userId: currentSub.userId,
              submissionId,
              challengeId,
              type: prevCreditedPoints > 0 ? 'ADJUSTMENT' : 'AWARD',
              pointsDelta,
              balanceBefore: prevBal,
              balanceAfter: nextBal,
              reason: `Peer review score (${approvalCount}/${completedCount} approvals × ${originalPoints} pts)`,
              actorId: reviewerUser.id,
              actorEmail: reviewerUser.email,
              createdAt: nowIso,
            } satisfies PointsTransaction);
          }

          submitterNotif = {
            title: completedCount === 5 ? 'Peer Review Score Updated' : 'Challenge Points Awarded! 🎉',
            message:
              completedCount === 5 && prevCreditedPoints > 0
                ? `A 5th peer review finalized your score at ${calculatedPeerPoints} points (${approvalCount}/5 approvals). Your balance was adjusted by ${pointsDelta >= 0 ? '+' : ''}${pointsDelta} pts.`
                : `Your challenge submission received ${approvalCount}/${completedCount} peer approvals and earned ${calculatedPeerPoints} points!`,
            type: 'POINTS_AWARDED',
          };
        }
      } else {
        // Feature 9: Hold entitlement until submitter finishes 5 peer reviews
        nextPeerStatus = 'AWAITING_OBLIGATION';
        nextEntitlementStatus = 'PENDING_OBLIGATION';
        submitterNotif = {
          title: 'Peer Reviews Complete — Action Needed',
          message: `Your submission calculated ${calculatedPeerPoints} pts (${approvalCount}/${completedCount} approvals). Complete ${5 - submitterObligationCount} more peer review(s) to unlock your points!`,
          type: 'PEER_REVIEW_OBLIGATION',
        };
      }
    }

    const subUpdatePayload: Partial<ProofSubmission> = {
      status: nextStatus,
      peerReviewVotes: nextVotes,
      peerReviewCompletedCount: completedCount,
      peerReviewApprovalCount: approvalCount,
      peerReviewRejectionCount: rejectionCount,
      calculatedPeerPoints,
      peerReviewStatus: nextPeerStatus,
      pointsEntitlementStatus: nextEntitlementStatus,
      creditedPoints: nextCreditedPoints,
      currentPointsEntitlement: calculatedPeerPoints ?? 0,
      pointsAwarded: nextCreditedPoints,
      actionCredited: nextActionCredited,
      bagsCountCredited: nextBagsCredited,
      reusableUsesCredited: nextReusableCredited,
      co2eMinCredited: nextCo2MinCredited,
      co2eMaxCredited: nextCo2MaxCredited,
    };

    updatedTargetSub = { ...currentSub, ...subUpdatePayload };

    // 2. Write vote & submission update
    transaction.set(voteRef, newVote);
    transaction.update(subRef, subUpdatePayload as Record<string, any>);

    // 3. Feature 9: If this reviewer just hit >= 5 completed reviews in challengeId, release their own held submissions!
    if (reviewerNewObligationCount >= 5 && heldSnaps.length > 0 && reviewerUserSnap.exists()) {
      const rUser = reviewerUserSnap.data() as User;
      let runningBal = Number(rUser.verifiedPoints) || 0;
      let runningActions = Number(rUser.verifiedActionsCount) || 0;
      let runningReusable = Number(rUser.verifiedReusableBagUses) || 0;
      let runningBags = Number(rUser.verifiedBagsAvoided) || 0;
      let runningCo2Min = Number(rUser.verifiedCo2eAvoidedGramsMin) || 0;
      let runningCo2Max = Number(rUser.verifiedCo2eAvoidedGramsMax) || 0;

      for (const hSnap of heldSnaps) {
        if (!hSnap.exists()) continue;
        const heldSub = { id: hSnap.id, ...hSnap.data() } as ProofSubmission;
        if (heldSub.pointsEntitlementStatus !== 'PENDING_OBLIGATION') continue;
        if (heldSub.peerReviewStatus === 'OVERRIDDEN') continue;

        const earned = Number(heldSub.calculatedPeerPoints || 0);
        const alreadyCredited = Number(heldSub.creditedPoints || 0);
        const delta = Number((earned - alreadyCredited).toFixed(2));
        const tBags = earned > 0 ? (heldSub.actionType === 'USED_REUSABLE_BAG' ? bagsPerReusable : 1) : 0;
        const tReusable = earned > 0 && heldSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
        const tActions = earned > 0 ? 1 : 0;
        const tCo2Min = tBags * co2eMinPerBag;
        const tCo2Max = tBags * co2eMaxPerBag;

        const prevBal = runningBal;
        runningBal = Math.max(0, Number((runningBal + delta).toFixed(2)));
        runningActions += tActions - (heldSub.actionCredited || 0);
        runningReusable += tReusable - (heldSub.reusableUsesCredited || 0);
        runningBags += tBags - (heldSub.bagsCountCredited || 0);
        runningCo2Min += tCo2Min - (heldSub.co2eMinCredited || 0);
        runningCo2Max += tCo2Max - (heldSub.co2eMaxCredited || 0);

        transaction.update(hSnap.ref, {
          status: earned > 0 ? 'APPROVED' : 'REJECTED',
          peerReviewStatus: (heldSub.peerReviewCompletedCount || 0) >= 5 ? 'FINALIZED' : 'INITIAL_CALCULATED',
          pointsEntitlementStatus: earned > 0 ? 'CREDITED' : 'NONE',
          creditedPoints: earned,
          currentPointsEntitlement: earned,
          pointsAwarded: earned,
          bagsAvoided: tBags,
          co2eGramsMin: tCo2Min,
          co2eGramsMax: tCo2Max,
          actionCredited: tActions,
          bagsCountCredited: tBags,
          reusableUsesCredited: tReusable,
          co2eMinCredited: tCo2Min,
          co2eMaxCredited: tCo2Max,
        });

        if (delta !== 0) {
          const txId = `tx_release_${heldSub.id}_${Date.now()}`;
          transaction.set(doc(db, 'pointsLedger', txId), {
            id: txId,
            userId: reviewerUser.id,
            submissionId: heldSub.id,
            challengeId,
            type: 'AWARD',
            pointsDelta: delta,
            balanceBefore: prevBal,
            balanceAfter: runningBal,
            reason: 'Peer review participation requirement (5 reviews) fulfilled; points released.',
            actorId: reviewerUser.id,
            actorEmail: reviewerUser.email,
            createdAt: nowIso,
          } satisfies PointsTransaction);
        }

        releasedCount += 1;
        releasedNotifications.push({
          title: 'Challenge Points Unlocked! 🎉',
          message: `You completed 5 peer reviews and unlocked +${earned} points from your challenge submission!`,
          points: earned,
        });
      }

      if (releasedCount > 0) {
        transaction.update(reviewerUserRef, {
          verifiedPoints: runningBal,
          verifiedActionsCount: Math.max(0, runningActions),
          verifiedReusableBagUses: Math.max(0, runningReusable),
          verifiedBagsAvoided: Math.max(0, runningBags),
          verifiedCo2eAvoidedGramsMin: Math.max(0, runningCo2Min),
          verifiedCo2eAvoidedGramsMax: Math.max(0, runningCo2Max),
        });
      }
    }

    return {
      updatedTargetSub,
      releasedCount,
      releasedNotifications,
      submitterNotif,
    };
  });

  const {
    updatedTargetSub,
    releasedCount,
    releasedNotifications,
    submitterNotif,
  } = peerTxResult;

  if (submitterNotif) {
    await createNotificationInFirestore({
      id: `notif_${targetPreData.userId}_pr_${submissionId}_${updatedTargetSub.peerReviewCompletedCount}`,
      userId: targetPreData.userId,
      title: submitterNotif.title,
      message: submitterNotif.message,
      type: submitterNotif.type,
      read: false,
      createdAt: new Date().toISOString(),
      linkTab: 'challenges',
      actionLabel: 'View Peer Reviews',
      metadata: { submissionId },
    });
  }

  for (let i = 0; i < releasedNotifications.length; i++) {
    const rn = releasedNotifications[i];
    await createNotificationInFirestore({
      id: `notif_${reviewerUser.id}_rel_${challengeId}_${Date.now()}_${i}`,
      userId: reviewerUser.id,
      title: rn.title,
      message: rn.message,
      type: 'POINTS_AWARDED',
      read: false,
      createdAt: new Date().toISOString(),
      linkTab: 'rank',
      actionLabel: 'Check Standings',
      metadata: { challengeId },
    });
  }

  return {
    submission: updatedTargetSub,
    reviewerObligationCount: reviewerNewObligationCount,
    releasedCount,
    message:
      releasedCount > 0
        ? `Review recorded! You reached 5 reviews and unlocked your held challenge points.`
        : `Peer review submitted (${reviewerNewObligationCount}/5 completed in this challenge).`,
  };
}

export async function fetchRegisteredUsersFromFirestore(): Promise<User[]> {
  if (!db) return [];
  try {
    const q = query(collection(db, 'users'));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as User));
  } catch (err) {
    console.warn('[Firestore] fetchRegisteredUsers error:', err);
    return [];
  }
}

export async function deleteChallengeFromFirestore(id: string): Promise<void> {
  if (!db || !id) return;
  try {
    await deleteDoc(doc(db, 'challenges', id));
  } catch (err) {
    console.warn('[Firestore] deleteChallenge error:', err);
  }
}

export async function deletePrizeFromFirestore(id: string): Promise<void> {
  if (!db || !id) return;
  try {
    await deleteDoc(doc(db, 'prizes', id));
  } catch (err) {
    console.warn('[Firestore] deletePrize error:', err);
  }
}

export async function fetchLeaderboardFromFirestore(): Promise<LeaderboardEntry[]> {
  if (!db) return [];
  try {
    const users = await fetchRegisteredUsersFromFirestore();
    return users
      .filter((u) => (u.verifiedPoints || 0) > 0)
      .sort((a, b) => (b.verifiedPoints || 0) - (a.verifiedPoints || 0))
      .map((u, index) => ({
        userId: u.id,
        userName: u.fullName || u.email.split('@')[0],
        position: index + 1,
        verifiedPoints: u.verifiedPoints || 0,
        verifiedActionsCount: u.verifiedActionsCount || 0,
        verifiedBagsAvoided: u.verifiedBagsAvoided || 0,
        profileImageUrl: u.profileImageUrl || u.avatarUrl,
        bio: u.bio,
        membershipCategory: u.membershipCategory,
      }));
  } catch (err) {
    console.warn('[Firestore] fetchLeaderboard error:', err);
    return [];
  }
}

// ----------------------------------------------------
// ----------------------------------------------------
// ADMIN USER MANAGEMENT & ROSTER
// ----------------------------------------------------

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo: auth?.currentUser?.providerData?.map((provider: any) => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function checkIfUserIsAdminInFirestore(userId?: string, email?: string): Promise<boolean> {
  if (!db) return false;
  try {
    if (userId) {
      const snap = await getDoc(doc(db, 'admins', userId));
      if (snap.exists() && snap.data()?.status === 'ACTIVE') return true;
    }
    if (email) {
      const cleanEmail = email.toLowerCase().trim();
      const snapEmail = await getDoc(doc(db, 'admins', cleanEmail));
      if (snapEmail.exists() && snapEmail.data()?.status === 'ACTIVE') return true;
      const q = query(
        collection(db, 'admins'),
        where('email', '==', cleanEmail),
        where('status', '==', 'ACTIVE')
      );
      const snapQuery = await getDocs(q);
      if (!snapQuery.empty) return true;
    }
    return false;
  } catch (err) {
    console.warn('[Firestore] checkIfUserIsAdmin error:', err);
    return false;
  }
}

export async function fetchAdminsFromFirestore(): Promise<AdminUserRecord[]> {
  if (!db) return [];
  try {
    const q = query(collection(db, 'admins'));
    const snap = await getDocs(q);
    const rawAdmins = snap.docs.map((d) => ({ ...d.data() } as AdminUserRecord));

    // Also include any users marked as ADMIN or TOP_ADMIN in users collection
    try {
      const usersSnap = await getDocs(
        query(collection(db, 'users'), where('role', 'in', ['ADMIN', 'TOP_ADMIN']))
      );
      for (const uDoc of usersSnap.docs) {
        const uData = uDoc.data();
        const em = (uData.email || '').toLowerCase().trim();
        if (em && !rawAdmins.some((a) => (a.email || '').toLowerCase().trim() === em)) {
          rawAdmins.push({
            adminId: 'adm_' + uDoc.id,
            userId: uDoc.id,
            email: em,
            name: uData.fullName || em.split('@')[0],
            role: uData.role as 'ADMIN' | 'TOP_ADMIN',
            status: (uData.accountStatus as 'ACTIVE' | 'INACTIVE') || 'ACTIVE',
            createdAt: uData.createdAt || new Date().toISOString(),
            createdBy: 'SYSTEM',
            creatorEmail: 'SYSTEM',
          });
        }
      }
    } catch {}

    // Deduplicate by cleanEmail
    const seen = new Set<string>();
    const admins: AdminUserRecord[] = [];
    for (const a of rawAdmins) {
      const em = (a.email || '').toLowerCase().trim();
      if (em && !seen.has(em)) {
        seen.add(em);
        admins.push(a);
      }
    }
    return admins;
  } catch (err) {
    console.warn('[Firestore] fetchAdmins error:', err);
    return [];
  }
}

export async function addAdminInFirestore(
  email: string,
  topAdmin: { id: string; email: string }
): Promise<{ success: boolean; message: string; admin?: AdminUserRecord }> {
  if (!db || !email) return { success: false, message: 'Invalid input' };
  const cleanEmail = email.trim().toLowerCase();

  try {
    // Check if trying to add Top Admin
    if (
      cleanEmail === 'enochalay8@gmail.com' ||
      cleanEmail === 'enochalayande8@gmail.com' ||
      cleanEmail === 'enochalayande8@gmail.come' ||
      cleanEmail === topAdmin.email?.toLowerCase().trim()
    ) {
      return { success: false, message: 'This user is already the Top Administrator.' };
    }

    // Find registered user in Firestore if they already registered
    let targetUserId = cleanEmail;
    let targetUserName = cleanEmail.split('@')[0];

    try {
      const usersSnap = await getDocs(
        query(collection(db, 'users'), where('email', '==', cleanEmail))
      );

      if (!usersSnap.empty) {
        const uDoc = usersSnap.docs[0];
        targetUserId = uDoc.id;
        const uData = uDoc.data();
        targetUserName = uData.fullName || targetUserName;

        // Update user document role to ADMIN
        await updateDoc(uDoc.ref, { role: 'ADMIN' });
      }
    } catch (uErr) {
      console.warn('[Firestore] Note checking users on admin appointment:', uErr);
    }

    const newAdminRecord: AdminUserRecord = {
      adminId: 'adm_' + targetUserId.replace(/[^a-zA-Z0-9_-]/g, '_'),
      userId: targetUserId,
      email: cleanEmail,
      name: targetUserName,
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      createdBy: topAdmin.id,
      creatorEmail: topAdmin.email,
    };

    // Store by user ID and by sanitized email
    await setDoc(doc(db, 'admins', targetUserId), newAdminRecord);
    if (targetUserId !== cleanEmail) {
      await setDoc(doc(db, 'admins', cleanEmail), newAdminRecord);
    }

    return {
      success: true,
      message: `Successfully appointed ${targetUserName} (${cleanEmail}) as Administrator.`,
      admin: newAdminRecord,
    };
  } catch (err: any) {
    console.error('[Firestore] addAdmin error:', err);
    throw new Error(err.message || 'Failed to appoint admin in Firestore.');
  }
}

export async function setAdminStatusInFirestore(
  adminRecord: AdminUserRecord | string,
  status: 'ACTIVE' | 'INACTIVE'
): Promise<{ success: boolean; message: string }> {
  if (!db || !adminRecord) return { success: false, message: 'Invalid identifier' };
  try {
    const keysToUpdate: string[] = [];
    let userIdToUpdate = '';
    let emailToUpdate = '';

    if (typeof adminRecord === 'string') {
      keysToUpdate.push(adminRecord);
      if (adminRecord.includes('@')) {
        emailToUpdate = adminRecord.toLowerCase().trim();
      } else {
        userIdToUpdate = adminRecord;
      }
    } else {
      if (adminRecord.userId) {
        keysToUpdate.push(adminRecord.userId);
        userIdToUpdate = adminRecord.userId;
      }
      if (adminRecord.email) {
        const cleanEm = adminRecord.email.toLowerCase().trim();
        keysToUpdate.push(cleanEm);
        emailToUpdate = cleanEm;
      }
      if (adminRecord.adminId) keysToUpdate.push(adminRecord.adminId);
    }

    // 1. Update status on all admin record documents in 'admins' collection
    for (const k of keysToUpdate) {
      if (!k) continue;
      try {
        const aRef = doc(db, 'admins', k);
        const snap = await getDoc(aRef);
        if (snap.exists()) {
          await updateDoc(aRef, {
            status,
            updatedAt: new Date().toISOString(),
          });
        }
      } catch (err) {
        console.warn(`[Firestore] Note updating admin key ${k}:`, err);
      }
    }

    // 2. Synchronize user document in 'users' collection so capabilities and dashboard reflect immediately
    const targetRole = status === 'ACTIVE' ? 'ADMIN' : 'REGISTERED_USER';
    const targetAdminStatus = status;

    // Update by userId if available
    if (userIdToUpdate && !userIdToUpdate.includes('@')) {
      try {
        const userRef = doc(db, 'users', userIdToUpdate);
        const userSnap = await getDoc(userRef);
        if (userSnap.exists()) {
          const uData = userSnap.data();
          if (uData.role !== 'TOP_ADMIN') {
            await updateDoc(userRef, {
              role: targetRole,
              adminStatus: targetAdminStatus,
            });
          }
        }
      } catch (uErr) {
        console.warn('[Firestore] Note updating user doc by userId:', uErr);
      }
    }

    // Update by email query to catch all linked accounts
    if (emailToUpdate) {
      try {
        const usersSnap = await getDocs(
          query(collection(db, 'users'), where('email', '==', emailToUpdate))
        );
        for (const uDoc of usersSnap.docs) {
          if (uDoc.data().role !== 'TOP_ADMIN') {
            await updateDoc(uDoc.ref, {
              role: targetRole,
              adminStatus: targetAdminStatus,
            });
          }
        }
      } catch (emErr) {
        console.warn('[Firestore] Note updating user doc by email:', emErr);
      }
    }

    return { success: true, message: `Admin status changed to ${status}.` };
  } catch (err: any) {
    console.error('[Firestore] setAdminStatus error:', err);
    throw new Error(err.message || 'Failed to update admin status in Firestore.');
  }
}

export async function removeAdminFromFirestore(
  adminRecord: AdminUserRecord | string
): Promise<{ success: boolean; message: string }> {
  if (!db || !adminRecord) return { success: false, message: 'Invalid identifier' };
  try {
    const keysToDelete: string[] = [];
    let userEmailToRevert = '';
    let userIdToRevert = '';

    if (typeof adminRecord === 'string') {
      keysToDelete.push(adminRecord);
      if (adminRecord.includes('@')) userEmailToRevert = adminRecord.toLowerCase().trim();
      else userIdToRevert = adminRecord;
    } else {
      if (adminRecord.userId) {
        keysToDelete.push(adminRecord.userId);
        userIdToRevert = adminRecord.userId;
      }
      if (adminRecord.email) {
        const em = adminRecord.email.toLowerCase().trim();
        keysToDelete.push(em);
        userEmailToRevert = em;
      }
      if (adminRecord.adminId) keysToDelete.push(adminRecord.adminId);
    }

    for (const k of keysToDelete) {
      if (!k) continue;
      try {
        await deleteDoc(doc(db, 'admins', k));
      } catch {}
    }

    // Also revert user role if user document exists
    try {
      if (userIdToRevert && !userIdToRevert.includes('@')) {
        const userRef = doc(db, 'users', userIdToRevert);
        const snap = await getDoc(userRef);
        if (snap.exists() && snap.data()?.role !== 'TOP_ADMIN') {
          await updateDoc(userRef, { role: 'REGISTERED_USER' });
        }
      }
      if (userEmailToRevert) {
        const usersSnap = await getDocs(
          query(collection(db, 'users'), where('email', '==', userEmailToRevert))
        );
        for (const uDoc of usersSnap.docs) {
          if (uDoc.data()?.role !== 'TOP_ADMIN') {
            await updateDoc(uDoc.ref, { role: 'REGISTERED_USER' });
          }
        }
      }
    } catch {}

    return { success: true, message: 'Admin privileges revoked.' };
  } catch (err: any) {
    console.error('[Firestore] removeAdmin error:', err);
    throw new Error(err.message || 'Failed to remove admin in Firestore.');
  }
}

/**
 * Authoritative System Stats Calculator directly from live Firestore collections.
 * Guarantees that System Stats ALWAYS work on static Vercel, offline/online, or hybrid environments.
 */
export async function fetchSystemStatsFromFirestore(): Promise<SystemStats> {
  const defaultStats: SystemStats = {
    registeredUsersCount: 0,
    pendingSubmissionsCount: 0,
    approvedSubmissionsCount: 0,
    rejectedSubmissionsCount: 0,
    totalVerifiedActions: 0,
    totalVerifiedBagsAvoided: 0,
    totalCo2eAvoidedKgMin: 0,
    totalCo2eAvoidedKgMax: 0,
    activeChallengesCount: 0,
    activePrizesCount: 0,
  };

  if (!db) return defaultStats;

  try {
    const [usersSnap, subsSnap, challengesSnap, prizesSnap] = await Promise.all([
      getDocs(collection(db, 'users')).catch(() => ({ docs: [] })),
      getDocs(collection(db, 'submissions')).catch(() => ({ docs: [] })),
      getDocs(collection(db, 'challenges')).catch(() => ({ docs: [] })),
      getDocs(collection(db, 'prizes')).catch(() => ({ docs: [] })),
    ]);

    const users = (usersSnap.docs || []).map((d) => d.data());
    const submissions = (subsSnap.docs || []).map((d) => d.data());
    const challenges = (challengesSnap.docs || []).map((d) => d.data());
    const prizes = (prizesSnap.docs || []).map((d) => d.data());

    const registeredUsersCount = users.length;
    const pendingSubmissionsCount = submissions.filter((s) => s.status === 'PENDING').length;
    const approvedSubmissions = submissions.filter((s) => s.status === 'APPROVED');
    const approvedSubmissionsCount = approvedSubmissions.length;
    const rejectedSubmissionsCount = submissions.filter((s) => s.status === 'REJECTED').length;

    // Aggregate bags avoided from approved submissions, with fallback to aggregated user profile tallies
    const bagsFromSubmissions = approvedSubmissions.reduce(
      (sum, s) => sum + (Number(s.bagsAvoided) || 0),
      0
    );
    const bagsFromUsers = users.reduce(
      (sum, u) => sum + (Number(u.verifiedBagsAvoided) || 0),
      0
    );
    const totalVerifiedBagsAvoided = Math.max(bagsFromSubmissions, bagsFromUsers);

    // Aggregate CO2e avoided from approved submissions
    const co2MinGramsFromSubmissions = approvedSubmissions.reduce(
      (sum, s) => sum + (Number(s.co2eGramsMin) || 0),
      0
    );
    const co2MaxGramsFromSubmissions = approvedSubmissions.reduce(
      (sum, s) => sum + (Number(s.co2eGramsMax) || 0),
      0
    );
    const co2MinGramsFromUsers = users.reduce(
      (sum, u) => sum + (Number(u.verifiedCo2eAvoidedGramsMin) || 0),
      0
    );
    const co2MaxGramsFromUsers = users.reduce(
      (sum, u) => sum + (Number(u.verifiedCo2eAvoidedGramsMax) || 0),
      0
    );

    const totalCo2MinGrams = Math.max(co2MinGramsFromSubmissions, co2MinGramsFromUsers);
    const totalCo2MaxGrams = Math.max(co2MaxGramsFromSubmissions, co2MaxGramsFromUsers);

    const totalVerifiedActions = Math.max(
      approvedSubmissionsCount,
      users.reduce((sum, u) => sum + (Number(u.verifiedActionsCount) || 0), 0)
    );

    const activeChallengesCount = challenges.filter((c) => c.status === 'ACTIVE').length;
    const activePrizesCount = prizes.filter((p) => p.status === 'ACTIVE').length;

    return {
      registeredUsersCount,
      pendingSubmissionsCount,
      approvedSubmissionsCount,
      rejectedSubmissionsCount,
      totalVerifiedActions,
      totalVerifiedBagsAvoided,
      totalCo2eAvoidedKgMin: Number((totalCo2MinGrams / 1000).toFixed(2)),
      totalCo2eAvoidedKgMax: Number((totalCo2MaxGrams / 1000).toFixed(2)),
      activeChallengesCount,
      activePrizesCount,
    };
  } catch (err) {
    console.warn('[Firestore] fetchSystemStats error:', err);
    return defaultStats;
  }
}

// ----------------------------------------------------
// NOTIFICATIONS IN FIRESTORE
// ----------------------------------------------------

function normalizeNotificationReadState(
  notif: AppNotification,
  userIds: string[]
): AppNotification {
  if (notif.userId === 'ALL') {
    const readByList = Array.isArray(notif.readBy) ? notif.readBy : [];
    const isReadForUser = userIds.some((uid) => readByList.includes(uid));
    return {
      ...notif,
      read: isReadForUser,
    };
  }
  return notif;
}

export async function createNotificationInFirestore(notification: AppNotification): Promise<void> {
  if (!db || !notification?.id) return;
  try {
    const rawDocId = notification.eventKey
      ? `notif_${notification.userId}_${notification.eventKey}`
      : notification.id;
    const docId = rawDocId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const notifRef = doc(db, 'notifications', docId);
    if (notification.eventKey) {
      const existing = await getDoc(notifRef).catch(() => null);
      if (existing?.exists()) {
        return; // Deduplicate identical eventKey notifications
      }
    }
    const cleanPayload: Record<string, any> = {
      ...notification,
      id: docId,
      ...(notification.userId === 'ALL' && !notification.readBy ? { readBy: [] } : {}),
    };
    await setDoc(notifRef, cleanPayload, { merge: true });

    // Best-effort server FCM dispatch for phone/background tray delivery
    import('../api')
      .then(({ api }) =>
        api.dispatchPushNotification({
          id: docId,
          userId: notification.userId,
          title: notification.title,
          message: notification.message,
          type: notification.type,
          linkTab: notification.linkTab,
          eventKey: notification.eventKey,
          ...(notification.metadata ? { metadata: notification.metadata } : {}),
        })
      )
      .catch(() => {});
  } catch (err) {
    console.warn('[Firestore] createNotification error:', err);
  }
}

export async function fetchUserNotificationsFromFirestore(
  userId?: string,
  firebaseUid?: string
): Promise<AppNotification[]> {
  if (!db) return [];
  const candidateIds = Array.from(
    new Set([userId, firebaseUid, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
  );
  if (candidateIds.length === 0) return [];

  try {
    const notifCol = collection(db, 'notifications');
    const queries = [
      getDocs(query(notifCol, where('userId', '==', 'ALL'))).catch(() => ({ docs: [] })),
      ...candidateIds.map((uid) =>
        getDocs(query(notifCol, where('userId', '==', uid))).catch(() => ({ docs: [] }))
      ),
    ];

    const snaps = await Promise.all(queries);
    const map = new Map<string, AppNotification>();
    for (const snap of snaps) {
      for (const d of snap.docs || []) {
        const raw = { id: d.id, ...d.data() } as AppNotification;
        map.set(d.id, normalizeNotificationReadState(raw, candidateIds));
      }
    }

    return Array.from(map.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
  } catch (err) {
    console.warn('[Firestore] fetchUserNotifications error:', err);
    return [];
  }
}

export function subscribeToUserNotificationsInFirestore(
  userIds: string[],
  onUpdate: (notifications: AppNotification[]) => void
): () => void {
  if (!db) return () => {};
  const cleanIds = Array.from(
    new Set([...userIds, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
  );
  if (cleanIds.length === 0) return () => {};

  const notifCol = collection(db, 'notifications');
  const sourceMaps = new Map<string, Map<string, AppNotification>>();

  const emitMerged = () => {
    const combined = new Map<string, AppNotification>();
    sourceMaps.forEach((m) => {
      m.forEach((val, key) => combined.set(key, normalizeNotificationReadState(val, cleanIds)));
    });
    const sorted = Array.from(combined.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
    onUpdate(sorted);
  };

  const unsubs: Array<() => void> = [];
  const targets = ['ALL', ...cleanIds];

  targets.forEach((targetId) => {
    const bucket = new Map<string, AppNotification>();
    sourceMaps.set(targetId, bucket);
    try {
      const q = query(notifCol, where('userId', '==', targetId));
      const unsub = onSnapshot(
        q,
        (snap) => {
          bucket.clear();
          snap.docs.forEach((d) => {
            bucket.set(d.id, { id: d.id, ...d.data() } as AppNotification);
          });
          emitMerged();
        },
        (err) => {
          console.warn(`[Firestore] Notification listener note (${targetId}):`, err?.message || err);
        }
      );
      unsubs.push(unsub);
    } catch {
      // ignore setup failure
    }
  });

  return () => {
    unsubs.forEach((fn) => fn());
  };
}

export async function markNotificationReadInFirestore(
  notificationId: string,
  userId?: string,
  isBroadcast?: boolean
): Promise<void> {
  if (!db || !notificationId) return;
  try {
    const notifRef = doc(db, 'notifications', notificationId);
    const readerId = userId || auth?.currentUser?.uid;
    if (isBroadcast && readerId) {
      await updateDoc(notifRef, { readBy: arrayUnion(readerId) });
    } else {
      await updateDoc(notifRef, {
        read: true,
        ...(readerId ? { readBy: arrayUnion(readerId) } : {}),
      });
    }
  } catch (err) {
    console.warn('[Firestore] markNotificationRead error:', err);
  }
}

export async function markAllNotificationsReadInFirestore(
  userId: string,
  firebaseUid?: string
): Promise<void> {
  if (!db || !userId) return;
  const candidateIds = Array.from(
    new Set([userId, firebaseUid, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
  );
  try {
    const list = await fetchUserNotificationsFromFirestore(userId, firebaseUid);
    const unread = list.filter((n) => !n.read);
    await Promise.all(
      unread.map((n) => {
        const ref = doc(db, 'notifications', n.id);
        if (n.userId === 'ALL') {
          return updateDoc(ref, { readBy: arrayUnion(...candidateIds) }).catch(() => {});
        }
        return updateDoc(ref, { read: true, readBy: arrayUnion(...candidateIds) }).catch(() => {});
      })
    );
  } catch (err) {
    console.warn('[Firestore] markAllNotificationsRead error:', err);
  }
}




