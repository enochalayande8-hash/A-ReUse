import {
  User,
  ProofSubmission,
  Challenge,
  Prize,
  ImpactSettings,
  OrganizationProfile,
  PaymentSettings,
  AdminUserRecord,
  AuditLog,
  CommunityPost,
  LeaderboardEntry,
  RankingsResponse,
  ProfileSocialLinks,
  ProfilePrivacySettings,
  SystemStats,
  AppNotification,
  MembershipCategory,
  SubmissionCategory,
  PeerReviewDecision,
  PeerReviewQueueItem,
  MasterChallengeGroup,
  MasterChallengeRegistration,
  SystemHealthResponse,
} from '../types';
import { auth } from './firebase/firebaseConfig';
import { readSafeJson, removeSafeKey, writeSafeJson } from './firebase/safeStorage';
import { recordApiRequest } from './localFirst/observability';

const TOKEN_KEY = 'agm_auth_token';
const LEGACY_EXPRESS_UNAVAIL_TTL_MS = 6 * 60 * 60 * 1000;

function getLegacyUnavailableKey(): string {
  const host =
    typeof window !== 'undefined' && window.location?.host
      ? window.location.host.replace(/[^a-zA-Z0-9._-]/g, '_')
      : 'default';
  return `areuse_legacy_express_unavail_v1_${host}`;
}

export const getStoredToken = (): string | null => {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
};

export const setStoredToken = (token: string | null) => {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // ignore
  }
};

async function resolveAuthToken(forceRefresh = false): Promise<string | null> {
  try {
    if (auth?.currentUser) {
      const idToken = await auth.currentUser.getIdToken(forceRefresh);
      if (idToken) return idToken;
    }
  } catch {
    // Fall back to locally stored token if Firebase ID token retrieval fails
  }
  return getStoredToken();
}

export class ApiHttpError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
  }
}

function readLegacyRoutesUnavailable(): boolean {
  const saved = readSafeJson<{ unavailable: boolean; savedAt: number }>(getLegacyUnavailableKey());
  if (!saved || !saved.unavailable || typeof saved.savedAt !== 'number') return false;
  if (Date.now() - saved.savedAt > LEGACY_EXPRESS_UNAVAIL_TTL_MS) {
    removeSafeKey(getLegacyUnavailableKey());
    return false;
  }
  return true;
}

let legacyExpressRoutesUnavailable = readLegacyRoutesUnavailable();

export function resetLegacyExpressRoutesProbe(): void {
  legacyExpressRoutesUnavailable = false;
  removeSafeKey(getLegacyUnavailableKey());
}

function isExpressOnlyLegacyEndpoint(endpoint: string): boolean {
  const path = endpoint.split('?')[0];
  if (
    path === '/api/admin/organization/upload-logo' ||
    path === '/api/admin/system-health' ||
    path === '/api/system-health'
  ) {
    return false;
  }
  if (path === '/api/notifications') {
    return true;
  }
  return (
    path === '/api/challenges' ||
    path === '/api/prizes' ||
    path === '/api/rank' ||
    path === '/api/stats' ||
    path === '/api/community/posts' ||
    path === '/api/community/gamechangers' ||
    path === '/api/proof/my' ||
    path.startsWith('/api/proof/secure-image/') ||
    path === '/api/peer-reviews/queue' ||
    path.startsWith('/api/config/') ||
    path.startsWith('/api/auth/') ||
    path.startsWith('/api/admin/') ||
    path.startsWith('/api/users/')
  );
}

async function request<T>(endpoint: string, options: RequestInit = {}, retried = false): Promise<T> {
  const isLegacyExpress = isExpressOnlyLegacyEndpoint(endpoint);
  if (isLegacyExpress && legacyExpressRoutesUnavailable) {
    throw new ApiHttpError('Service endpoint not found.', 404, 'LEGACY_ROUTE_UNAVAILABLE');
  }

  recordApiRequest(endpoint.split('?')[0]);

  const incomingHeaders = (options.headers as Record<string, string>) || {};
  const hasExplicitAuth = Boolean(incomingHeaders['Authorization'] || incomingHeaders['authorization']);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...incomingHeaders,
  };

  if (!hasExplicitAuth) {
    const token = await resolveAuthToken(false);
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      ...options,
      headers,
    });
  } catch {
    throw new ApiHttpError(
      'Network connection failed. Please check your internet connection.',
      0,
      'NETWORK_ERROR'
    );
  }

  if (response.status === 401 && !retried && !hasExplicitAuth && auth?.currentUser) {
    const refreshedToken = await resolveAuthToken(true);
    if (refreshedToken && headers['Authorization'] !== `Bearer ${refreshedToken}`) {
      return request<T>(
        endpoint,
        {
          ...options,
          headers: {
            ...incomingHeaders,
            Authorization: `Bearer ${refreshedToken}`,
          },
        },
        true
      );
    }
  }

  // Detect HTML responses (which happen when a static hosting environment rewrites 404 to index.html)
  const contentType = response.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');

  let data: any = {};
  if (isJson) {
    data = await response.json().catch(() => ({}));
  }

  if (!response.ok || !isJson) {
    if (isLegacyExpress && (response.status === 404 || (!isJson && response.status === 200))) {
      legacyExpressRoutesUnavailable = true;
      writeSafeJson(getLegacyUnavailableKey(), { unavailable: true, savedAt: Date.now() });
    }
    if (!isJson && response.status === 200) {
      throw new ApiHttpError('API route is not configured on this static host.', 404, 'NON_JSON_RESPONSE');
    }
    const errorMsg =
      data?.error ||
      data?.message ||
      (response.status === 404
        ? 'Service endpoint not found.'
        : response.status === 401
        ? 'Session expired or authentication required.'
        : response.status === 403
        ? 'Access forbidden.'
        : response.statusText || 'Unable to complete request.');
    throw new ApiHttpError(
      errorMsg,
      response.status,
      typeof data?.code === 'string' ? data.code : undefined
    );
  }

  if (response.headers.get('X-Rankings-Stale') === '1' && data && typeof data === 'object' && !Array.isArray(data)) {
    data.stale = true;
    if (!data.staleReason) {
      data.staleReason = 'QUOTA_EXCEEDED';
    }
  }

  return data as T;
}

export const api = {
  // Auth
  firebaseSession: (payload: {
    uid: string;
    email: string;
    fullName?: string;
    idToken?: string;
    profileImageUrl?: string;
    bio?: string;
    membershipCategory?: MembershipCategory;
    termsAccepted?: boolean;
    termsVersion?: string;
    termsAcceptedAt?: string;
    verifiedActionsCount?: number;
    verifiedPoints?: number;
    verifiedReusableBagUses?: number;
    verifiedBagsAvoided?: number;
    verifiedCo2eAvoidedGramsMin?: number;
    verifiedCo2eAvoidedGramsMax?: number;
  }) =>
    request<{ user: User; token: string; message: string }>('/api/auth/firebase-session', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  signup: (payload: {
    fullName: string;
    email: string;
    password: string;
    confirmPassword: string;
    membershipCategory?: MembershipCategory;
    termsAccepted?: boolean;
    termsVersion?: string;
    termsAcceptedAt?: string;
  }) =>
    request<{ user: User; token: string; message: string }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  login: (payload: { email: string; password: string }) =>
    request<{ user: User; token: string; message: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  logout: () =>
    request<{ success: boolean }>('/api/auth/logout', {
      method: 'POST',
    }),

  forgotPassword: (email: string) =>
    request<{ success: boolean; message: string }>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),

  getMe: () =>
    request<{ user: User }>('/api/auth/me'),

  updateProfile: (payload: {
    fullName?: string;
    profileImageUrl?: string;
    avatarUrl?: string;
    bio?: string;
    nationality?: string;
    countryOfResidence?: string;
    stateRegion?: string;
    cityTown?: string;
    gender?: string;
    ageRange?: string;
    dateOfBirth?: string;
    institutionName?: string;
    institutionCountry?: string;
    environmentalInterests?: string[];
    preferredLanguage?: string;
    socialLinks?: ProfileSocialLinks;
    profilePrivacy?: ProfilePrivacySettings;
    membershipCategory?: MembershipCategory;
    termsAccepted?: boolean;
    termsVersion?: string;
    termsAcceptedAt?: string;
  }) =>
    request<{ user: User; message: string }>('/api/auth/profile', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  claimTopAdmin: (bootstrapKey: string, idToken?: string) =>
    request<{ success: boolean; message: string; user: User; alreadyInitialized?: boolean }>('/api/auth/claim-top-admin', {
      method: 'POST',
      body: JSON.stringify({ bootstrapKey, idToken }),
    }),

  getTopAdminStatus: () =>
    request<{ topAdminExists: boolean }>('/api/auth/top-admin-status'),

  // Proof Submissions & Media Uploads
  getCloudinarySignature: (payload: {
    resourceType: 'image' | 'video';
    folderType?: 'proof' | 'community' | 'profile' | 'brand';
  }) =>
    request<{
      configured: boolean;
      cloudName: string;
      apiKey: string;
      timestamp: number;
      signature: string;
      folder: string;
      resourceType: 'image' | 'video';
    }>('/api/upload/cloudinary-signature', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  uploadMediaFast: async (
    fileOrBlob: File | Blob,
    options: {
      resourceType: 'image' | 'video';
      folderType?: 'proof' | 'community' | 'profile' | 'brand';
      onProgress?: (percent: number) => void;
    }
  ): Promise<{ url: string; cloudinaryPublicId?: string; via: 'cloudinary-direct' | 'server-binary' }> => {
    const { resourceType, folderType = 'proof', onProgress } = options;
    onProgress?.(2);

    let directErrMessage: string | null = null;
    let shouldTryServerBinaryFallback = false;

    const fallbackExt = resourceType === 'video' ? 'mp4' : 'jpg';
    const uploadFilename =
      fileOrBlob instanceof File && fileOrBlob.name
        ? fileOrBlob.name
        : `upload_${Date.now()}.${fallbackExt}`;

    // Path A: Direct Signed Binary Upload to Cloudinary (fastest, zero server hop)
    try {
      const sig = await api.getCloudinarySignature({ resourceType, folderType });
      if (sig?.configured && sig.signature && sig.cloudName && sig.apiKey) {
        const formData = new FormData();
        formData.append('file', fileOrBlob, uploadFilename);
        formData.append('api_key', sig.apiKey);
        formData.append('timestamp', String(sig.timestamp));
        formData.append('signature', sig.signature);
        formData.append('folder', sig.folder);

        const directRes = await new Promise<{ url: string; cloudinaryPublicId?: string }>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', `https://api.cloudinary.com/v1_1/${sig.cloudName}/${sig.resourceType}/upload`);
          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable && ev.total > 0) {
              const pct = Math.min(98, Math.max(5, Math.round((ev.loaded / ev.total) * 100)));
              onProgress?.(pct);
            }
          };
          xhr.onload = () => {
            try {
              const parsed = JSON.parse(xhr.responseText || '{}');
              if (xhr.status >= 200 && xhr.status < 300 && parsed.secure_url) {
                onProgress?.(100);
                resolve({
                  url: parsed.secure_url,
                  cloudinaryPublicId: parsed.public_id,
                });
              } else {
                reject(new Error(parsed?.error?.message || 'Direct cloud upload failed.'));
              }
            } catch {
              reject(new Error('Invalid cloud upload response.'));
            }
          };
          xhr.onerror = () => reject(new Error('Network error during direct cloud upload.'));
          xhr.send(formData);
        });

        return { ...directRes, via: 'cloudinary-direct' };
      } else {
        directErrMessage =
          'Cloudinary storage service is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.';
      }
    } catch (directErr: any) {
      directErrMessage =
        directErr instanceof Error ? directErr.message : String(directErr || '');
      const isSignatureRouteUnavailable =
        /API route is not configured|Service endpoint not found/i.test(directErrMessage);
      shouldTryServerBinaryFallback = isSignatureRouteUnavailable;
    }

    if (!shouldTryServerBinaryFallback && directErrMessage) {
      throw new Error(directErrMessage);
    }

    // Path B: Binary Stream to Server -> Cloudinary (used only if signature endpoint is absent on host)
    const endpoint =
      resourceType === 'video'
        ? '/api/upload/video-binary'
        : `/api/upload/image-binary?folderType=${encodeURIComponent(folderType)}`;
    const contentType =
      fileOrBlob.type || (resourceType === 'video' ? 'video/mp4' : 'image/jpeg');

    const sendBinaryUpload = (authToken: string | null) =>
      new Promise<{
        status: number;
        ok: boolean;
        url?: string;
        cloudinaryPublicId?: string;
        errorMsg?: string;
        nonJson?: boolean;
      }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', endpoint);
        if (authToken) {
          xhr.setRequestHeader('Authorization', `Bearer ${authToken}`);
        }
        xhr.setRequestHeader('Content-Type', contentType);
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) {
            const pct = Math.min(95, Math.max(5, Math.round((ev.loaded / ev.total) * 95)));
            onProgress?.(pct);
          }
        };
        xhr.onload = () => {
          const respContentType = (xhr.getResponseHeader('content-type') || '').toLowerCase();
          const trimmedBody = (xhr.responseText || '').trim();
          const looksJson =
            respContentType.includes('application/json') ||
            trimmedBody.startsWith('{');
          if (!looksJson) {
            resolve({
              status: xhr.status,
              ok: false,
              nonJson: true,
              errorMsg:
                xhr.status === 413
                  ? 'Uploaded file exceeds server request limit. Please try a shorter clip.'
                  : 'Server binary upload endpoint unavailable.',
            });
            return;
          }
          try {
            const parsed = JSON.parse(trimmedBody || '{}');
            const url = parsed.videoUrl || parsed.imageUrl || parsed.proofImageUrl;
            if (xhr.status >= 200 && xhr.status < 300 && url) {
              onProgress?.(100);
              resolve({
                status: xhr.status,
                ok: true,
                url,
                cloudinaryPublicId: parsed.cloudinaryPublicId,
              });
            } else {
              resolve({
                status: xhr.status,
                ok: false,
                errorMsg: parsed?.error || parsed?.message || `Server binary upload failed (${xhr.status}).`,
              });
            }
          } catch {
            resolve({
              status: xhr.status,
              ok: false,
              nonJson: true,
              errorMsg: 'Server binary upload endpoint unavailable.',
            });
          }
        };
        xhr.onerror = () => reject(new Error('Network error during server binary upload.'));
        xhr.send(fileOrBlob);
      });

    let token = await resolveAuthToken(false);
    let serverAttempt = await sendBinaryUpload(token);

    if (!serverAttempt.ok && serverAttempt.status === 401 && auth?.currentUser) {
      const refreshedToken = await resolveAuthToken(true);
      if (refreshedToken && refreshedToken !== token) {
        token = refreshedToken;
        serverAttempt = await sendBinaryUpload(token);
      }
    }

    if (serverAttempt.ok && serverAttempt.url) {
      return {
        url: serverAttempt.url,
        cloudinaryPublicId: serverAttempt.cloudinaryPublicId,
        via: 'server-binary',
      };
    }

    if (
      serverAttempt.nonJson &&
      directErrMessage &&
      !directErrMessage.includes('API route is not configured') &&
      !directErrMessage.includes('Service endpoint not found')
    ) {
      throw new Error(directErrMessage);
    }

    throw new Error(serverAttempt.errorMsg || directErrMessage || 'Media upload failed.');
  },

  uploadProofImage: (image: string) =>
    request<{ success: boolean; proofImageUrl: string; cloudinaryPublicId?: string; message?: string }>('/api/proof/upload-image', {
      method: 'POST',
      body: JSON.stringify({ image }),
    }),

  uploadVideo: (video: string) =>
    request<{ success: boolean; videoUrl: string; cloudinaryPublicId?: string; message?: string }>('/api/upload/video', {
      method: 'POST',
      body: JSON.stringify({ video }),
    }),

  submitProof: (payload: {
    actionType: string;
    description: string;
    evidenceUrl: string;
    proofImageUrl?: string;
    videoUrl?: string;
    mediaType?: 'image' | 'video';
    cloudinaryPublicId?: string;
    submissionCategory?: SubmissionCategory;
    challengeId?: string;
    challengeTitle?: string;
    operationId?: string;
  }) =>
    request<{ submission: ProofSubmission; message: string }>('/api/proof/submit', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getSecureImageUrl: (submissionId: string) =>
    request<{ success: boolean; proofImageUrl: string; cloudinaryPublicId?: string }>(`/api/proof/secure-image/${submissionId}`),

  getMySubmissions: () =>
    request<{ submissions: ProofSubmission[] }>('/api/proof/my'),

  editSubmission: (payload: {
    submissionId: string;
    actionType?: string;
    description: string;
    evidenceUrl?: string;
    proofImageUrl?: string;
    videoUrl?: string;
    mediaType?: 'image' | 'video';
    cloudinaryPublicId?: string;
  }) =>
    request<{
      success: boolean;
      submission: ProofSubmission;
      reversedPoints?: number;
      message: string;
    }>('/api/proof/edit', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  analyzeEvidence: (payload: {
    submissionId?: string;
    mediaUrl: string;
    mediaType: 'image' | 'video';
    submissionCategory?: SubmissionCategory;
    challengeId?: string;
    challengeTitle?: string;
    cloudinaryPublicId?: string;
  }) =>
    request<{
      success: boolean;
      integrityFlag?: Record<string, any>;
    }>('/api/proof/analyze-evidence', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  recordFingerprint: (payload: {
    submissionId: string;
    mediaUrl: string;
    mediaType: 'image' | 'video';
    submissionCategory?: SubmissionCategory;
    challengeId?: string;
    challengeTitle?: string;
    cloudinaryPublicId?: string;
  }) =>
    request<{
      success: boolean;
      evidenceFingerprintId?: string;
      integrityFlag?: Record<string, any>;
    }>('/api/proof/record-fingerprint', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Admin Proof Reviews & Peer Review Overrides
  getAdminSubmissions: (status?: string) => {
    const url = status ? `/api/admin/submissions?status=${encodeURIComponent(status)}` : '/api/admin/submissions';
    return request<{ submissions: ProofSubmission[]; localFallbackMode?: boolean; source?: string }>(url);
  },

  reviewSubmission: (id: string, payload: { status: 'APPROVED' | 'REJECTED'; reviewNote?: string; customPoints?: number }) =>
    request<{ submission: ProofSubmission; message: string }>(`/api/admin/submissions/${id}/review`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  overrideSubmission: (id: string, payload: { status: 'APPROVED' | 'REJECTED'; reviewNote?: string }) =>
    request<{ submission: ProofSubmission; message: string }>(`/api/admin/submissions/${id}/override`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Peer Reviews
  getPeerReviewQueue: (challengeId?: string) => {
    const url = challengeId
      ? `/api/peer-reviews/queue?challengeId=${encodeURIComponent(challengeId)}`
      : '/api/peer-reviews/queue';
    return request<{
      assignments: PeerReviewQueueItem[];
      obligations: Record<string, { completed: number; required: number; challengeTitle: string }>;
    }>(url);
  },

  submitPeerReview: (submissionId: string, payload: { decision: PeerReviewDecision; comment?: string }) =>
    request<{
      submission: ProofSubmission;
      reviewerObligationCount: number;
      releasedCount: number;
      message: string;
    }>(`/api/submissions/${submissionId}/peer-review`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  checkPeerReviewFallback: (submissionId?: string) =>
    request<{
      success: boolean;
      serverNowMs?: number;
      releasedSubmissionIds: string[];
      fallbackFinalizedIds: string[];
      waitStartedSubmissionIds: string[];
      throttled?: boolean;
    }>('/api/peer-reviews/check-fallback', {
      method: 'POST',
      body: JSON.stringify(submissionId ? { submissionId } : {}),
    }),

  // Challenges
  getChallenges: () =>
    request<{ challenges: Challenge[] }>('/api/challenges'),

  createChallenge: (payload: Partial<Challenge>) =>
    request<{ challenge: Challenge; message: string }>('/api/admin/challenges', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateChallenge: (id: string, payload: Partial<Challenge>) =>
    request<{ challenge: Challenge; message: string }>(`/api/admin/challenges/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  renewChallenge: (id: string) =>
    request<{ challenge: Challenge; message: string }>(`/api/admin/challenges/${id}/renew`, {
      method: 'POST',
    }),

  deleteChallenge: (id: string) =>
    request<{ success: boolean; message: string }>(`/api/admin/challenges/${id}`, {
      method: 'DELETE',
    }),

  // Prizes
  getPrizes: () =>
    request<{ prizes: Prize[] }>('/api/prizes'),

  createPrize: (payload: Partial<Prize>) =>
    request<{ prize: Prize; message: string }>('/api/admin/prizes', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updatePrize: (id: string, payload: Partial<Prize>) =>
    request<{ prize: Prize; message: string }>(`/api/admin/prizes/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deletePrize: (id: string) =>
    request<{ success: boolean; message: string }>(`/api/admin/prizes/${id}`, {
      method: 'DELETE',
    }),

  // Configuration & Figures
  getImpactSettings: () =>
    request<{ settings: ImpactSettings }>('/api/config/impact'),

  updateImpactSettings: (payload: Partial<ImpactSettings>) =>
    request<{ settings: ImpactSettings; message: string }>('/api/admin/config/impact', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  getOrgProfile: () =>
    request<{ profile: OrganizationProfile }>('/api/config/organization'),

  updateOrgProfile: (payload: Partial<OrganizationProfile>) =>
    request<{ profile: OrganizationProfile; message: string }>('/api/admin/config/organization', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  uploadOrgLogo: (image: string) =>
    request<{ success: boolean; logoUrl: string; cloudinaryPublicId?: string; message?: string }>('/api/admin/organization/upload-logo', {
      method: 'POST',
      body: JSON.stringify({ image }),
    }),

  // Payment
  getPublicPaymentInfo: () =>
    request<{ publicInstructions: string; publicSupportNotice: string }>('/api/config/payment-public'),

  getAdminPaymentSettings: () =>
    request<{ settings: PaymentSettings }>('/api/admin/config/payment'),

  updateAdminPaymentSettings: (payload: Partial<PaymentSettings>) =>
    request<{ settings: PaymentSettings; message: string }>('/api/admin/config/payment', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // Admin Management
  getAdmins: () =>
    request<{ admins: AdminUserRecord[] }>('/api/admin/admins'),

  addAdmin: (email: string) =>
    request<{ message: string; admins: AdminUserRecord[] }>('/api/admin/admins', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),

  setAdminStatus: (id: string, status: 'ACTIVE' | 'INACTIVE') =>
    request<{ admin: AdminUserRecord; message: string }>(`/api/admin/admins/${id}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    }),

  removeAdmin: (id: string) =>
    request<{ success: boolean; message: string }>(`/api/admin/admins/${id}`, {
      method: 'DELETE',
    }),

  // Users & Stats
  getRegisteredUsers: () =>
    request<{ users: User[]; localFallbackMode?: boolean; source?: string }>('/api/admin/users'),

  getAuditLogs: () =>
    request<{ auditLogs: AuditLog[] }>('/api/admin/audit-logs'),

  getSystemStats: () =>
    request<{ stats: SystemStats; localFallbackMode?: boolean; source?: string }>('/api/stats'),

  // Rank & Community
  getLeaderboard: () =>
    request<{ leaderboard: LeaderboardEntry[] }>('/api/rank'),

  getRankings: (fresh = false, manual = false) =>
    request<RankingsResponse>(
      fresh
        ? manual
          ? '/api/rankings?fresh=1&manual=1'
          : '/api/rankings?fresh=1'
        : '/api/rankings'
    ),

  getCommunityPosts: () =>
    request<{ posts: CommunityPost[] }>('/api/community/posts'),

  createCommunityPost: (payload: {
    title: string;
    content: string;
    category: string;
    imageUrl?: string;
    videoUrl?: string;
    mediaType?: 'image' | 'video';
    userProfileImageUrl?: string;
    userMembershipCategory?: MembershipCategory;
    achievementKey?: string;
    operationId?: string;
  }) =>
    request<{ post: CommunityPost; message: string }>('/api/community/posts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  syncBadges: (options?: { force?: boolean }) =>
    request<{
      success: boolean;
      earnedBadges: Array<{
        id: string;
        badgeId: string;
        title: string;
        tier?: string;
        category: string;
        description: string;
        unlockedAt: string;
      }>;
      newlyUnlocked: Array<{
        id: string;
        badgeId: string;
        title: string;
      }>;
      peerReviewCount: number;
      communityPostsCount: number;
      streakCount: number;
    }>('/api/badges/sync', {
      method: 'POST',
      body: JSON.stringify({ force: Boolean(options?.force) }),
    }),

  reactToCommunityPost: (postId: string, emoji: string) =>
    request<{ post: CommunityPost; message: string }>(`/api/community/posts/${postId}/react`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
    }),

  getUserProfile: (id: string) =>
    request<{ user: Partial<User> }>(`/api/users/profile/${id}`),

  getGamechangers: () =>
    request<{ gamechangers: User[] }>('/api/community/gamechangers'),

  pinCommunityPost: (postId: string, isPinned: boolean) =>
    request<{ post: CommunityPost; message: string }>(`/api/community/posts/${postId}/pin`, {
      method: 'POST',
      body: JSON.stringify({ isPinned }),
    }),

  deleteCommunityPost: (postId: string) =>
    request<{ success: boolean; message: string }>(`/api/community/posts/${postId}`, {
      method: 'DELETE',
    }),

  // Notifications & Push Tokens
  getNotifications: () =>
    request<{ notifications: AppNotification[] }>('/api/notifications'),

  markNotificationRead: (id: string) =>
    request<{ success: boolean; message: string }>(`/api/notifications/${id}/read`, {
      method: 'POST',
    }),

  markAllNotificationsRead: () =>
    request<{ success: boolean; message: string }>('/api/notifications/read-all', {
      method: 'POST',
    }),

  getPushStatus: (forceRefresh = false) =>
    request<{ serverFcmReady: boolean; serverFcmReason?: string }>(
      `/api/notifications/push-status${forceRefresh ? '?refresh=1' : ''}`
    ),

  registerPushToken: (token: string) =>
    request<{ success: boolean; serverFcmReady?: boolean; serverFcmReason?: string; message: string }>(
      '/api/notifications/register-token',
      {
        method: 'POST',
        body: JSON.stringify({ token }),
      }
    ),

  unregisterPushToken: (token?: string) =>
    request<{ success: boolean }>('/api/notifications/unregister-token', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  dispatchPushNotification: (payload: {
    id?: string;
    userId: string;
    title: string;
    message: string;
    type?: string;
    linkTab?: string;
    eventKey?: string;
    metadata?: Record<string, any>;
  }) =>
    request<{
      success: boolean;
      sentCount?: number;
      failureCount?: number;
      deduplicated?: boolean;
      serverFcmReady?: boolean;
      serverFcmReason?: string;
    }>(
      '/api/notifications/dispatch-push',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  emitNotification: (payload: {
    event:
      | 'COMMUNITY_REACTION'
      | 'COMMUNITY_COMMENT'
      | 'COMMUNITY_POST'
      | 'BADGE_UNLOCKED'
      | 'CHALLENGE_COMPLETED'
      | 'CHALLENGE_MILESTONE'
      | 'ACHIEVEMENT_SHARED'
      | 'SYSTEM_ANNOUNCEMENT'
      | 'ADMIN_ALERT';
    postId?: string;
    commentId?: string;
    emoji?: string;
    challengeId?: string;
    submissionId?: string;
    badgeId?: string;
    badgeTitle?: string;
    badgeDescription?: string;
    qualifyingRecordId?: string;
    title?: string;
    message?: string;
    targetUserId?: string;
    linkTab?: string;
  }) =>
    request<{
      success: boolean;
      emittedCount?: number;
      sentPushCount?: number;
    }>('/api/notifications/emit', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Master Challenges & Group ID Management
  getMyMasterChallengeRegistrations: (challengeId?: string) =>
    request<{
      success: boolean;
      registration?: MasterChallengeRegistration | null;
      registrations: MasterChallengeRegistration[];
    }>(
      `/api/master-challenges/manage?action=my-registrations${
        challengeId ? `&challengeId=${encodeURIComponent(challengeId)}` : ''
      }`
    ),

  registerForMasterChallenge: (challengeId: string, groupCode: string) =>
    request<{ success: boolean; registration: MasterChallengeRegistration }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'register', challengeId, groupCode }),
      }
    ),

  getMasterChallengeGroups: (challengeId?: string) =>
    request<{ success: boolean; groups: MasterChallengeGroup[] }>(
      `/api/master-challenges/manage?action=admin-groups${
        challengeId ? `&challengeId=${encodeURIComponent(challengeId)}` : ''
      }`
    ),

  createMasterChallenge: (payload: {
    title: string;
    description: string;
    startDate: string;
    endDate: string;
    pointsReward: number;
    eligibilityRequirements?: string;
    eligibleCategories?: MembershipCategory[];
    rules?: string[];
    requiredActions?: string[];
    peerReviewEnabled?: boolean;
    coverImageUrl?: string;
    objectives?: string[];
    groups: Array<{ groupName: string; secretCode?: string; status?: 'ACTIVE' | 'INACTIVE' }>;
  }) =>
    request<{ success: boolean; challenge: Challenge; groups: MasterChallengeGroup[] }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'create-master-challenge', ...payload }),
      }
    ),

  updateMasterChallenge: (payload: {
    challengeId: string;
    title?: string;
    description?: string;
    startDate?: string;
    endDate?: string;
    pointsReward?: number;
    eligibilityRequirements?: string;
    eligibleCategories?: MembershipCategory[];
    rules?: string[];
    requiredActions?: string[];
    peerReviewEnabled?: boolean;
    coverImageUrl?: string;
    objectives?: string[];
    status?: Challenge['status'];
  }) =>
    request<{ success: boolean; challenge: Challenge }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'update-master-challenge', ...payload }),
      }
    ),

  createHostedMasterChallenge: (payload: {
    parentMasterChallengeId: string;
    title: string;
    description: string;
    startDate: string;
    endDate: string;
    pointsReward: number;
    eligibilityRequirements?: string;
    eligibleCategories?: MembershipCategory[];
    rules?: string[];
    requiredActions?: string[];
    peerReviewEnabled?: boolean;
  }) =>
    request<{ success: boolean; challenge: Challenge; hostedChallengesCount: number }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'create-hosted-challenge', ...payload }),
      }
    ),

  updateHostedMasterChallenge: (payload: {
    challengeId: string;
    title?: string;
    description?: string;
    startDate?: string;
    endDate?: string;
    pointsReward?: number;
    eligibilityRequirements?: string;
    eligibleCategories?: MembershipCategory[];
    rules?: string[];
    requiredActions?: string[];
    peerReviewEnabled?: boolean;
    status?: Challenge['status'];
  }) =>
    request<{ success: boolean; challenge: Challenge }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'update-hosted-challenge', ...payload }),
      }
    ),

  closeHostedMasterChallenge: (challengeId: string, status: 'COMPLETED' | 'INACTIVE' = 'COMPLETED') =>
    request<{ success: boolean; challenge: Challenge }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'close-hosted-challenge', challengeId, status }),
      }
    ),

  deleteHostedMasterChallenge: (challengeId: string) =>
    request<{ success: boolean; hostedChallengesCount: number }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'delete-hosted-challenge', challengeId }),
      }
    ),

  addMasterChallengeGroup: (payload: {
    challengeId: string;
    groupName: string;
    secretCode?: string;
  }) =>
    request<{ success: boolean; group: MasterChallengeGroup }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'add-group', ...payload }),
      }
    ),

  updateMasterChallengeGroup: (payload: {
    challengeId: string;
    groupId: string;
    groupName?: string;
    secretCode?: string;
    status?: 'ACTIVE' | 'INACTIVE';
  }) =>
    request<{ success: boolean; group: MasterChallengeGroup }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'update-group', ...payload }),
      }
    ),

  toggleMasterChallengeGroupStatus: (
    challengeId: string,
    groupId: string,
    status: 'ACTIVE' | 'INACTIVE'
  ) =>
    request<{ success: boolean; group: MasterChallengeGroup }>(
      '/api/master-challenges/manage',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'toggle-group-status', challengeId, groupId, status }),
      }
    ),

  deleteMasterChallenge: (challengeId: string) =>
    request<{ success: boolean }>('/api/master-challenges/manage', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete-master-challenge', challengeId }),
    }),

  getSystemHealth: () => request<SystemHealthResponse>('/api/admin/system-health'),

  syncAdminCustomClaim: (payload: { uid?: string; email?: string }) =>
    request<{
      success: boolean;
      foundAuthUser: boolean;
      uid?: string;
      email?: string;
      role?: string;
      changed: boolean;
      revokedTokens: boolean;
      reason: string;
    }>('/api/admin/system-health', {
      method: 'POST',
      body: JSON.stringify({ action: 'sync-custom-claim', ...payload }),
    }),

  recoverUserAccounts: () =>
    request<{
      success: boolean;
      updatedCount: number;
      emailsRecoveredCount: number;
      datesRecoveredCount: number;
      repairedStatsCount?: number;
      recoveredUsers: User[];
      stats?: SystemStats;
      rankings?: RankingsResponse;
      localFallbackMode?: boolean;
      source?: string;
    }>('/api/admin/system-health', {
      method: 'POST',
      body: JSON.stringify({ action: 'recover-users' }),
    }),

  restoreRankingData: () =>
    request<{
      success: boolean;
      repairedUsersCount: number;
      emailsRecoveredCount?: number;
      datesRecoveredCount?: number;
      totalUsersRanked: number;
      rankings: RankingsResponse;
      users?: User[];
      stats?: SystemStats;
      savedToFirestore: boolean;
      localFallbackMode?: boolean;
      source?: string;
    }>('/api/admin/system-health', {
      method: 'POST',
      body: JSON.stringify({ action: 'restore-rankings' }),
    }),

  restoreSystemAndRoster: () =>
    request<{
      success: boolean;
      repairedUsersCount: number;
      emailsRecoveredCount?: number;
      datesRecoveredCount?: number;
      totalUsersRanked: number;
      rankings: RankingsResponse;
      users?: User[];
      stats?: SystemStats;
      savedToFirestore: boolean;
      localFallbackMode?: boolean;
      source?: string;
    }>('/api/admin/system-health', {
      method: 'POST',
      body: JSON.stringify({ action: 'restore-system-roster' }),
    }),
};
