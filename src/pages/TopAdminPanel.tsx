import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Challenge,
  Prize,
  ImpactSettings,
  OrganizationProfile,
  PaymentSettings,
  AdminUserRecord,
  AuditLog,
  User,
  SystemStats,
  CachedSystemStatsSnapshot,
  TopAdminSystemHealthResponse,
  ProofSubmission,
  MembershipCategory,
  DEFAULT_ORGANIZATION_PROFILE,
  MasterChallengeGroup,
  RankingsResponse,
  AppearanceConfig,
  DEFAULT_ORIGINAL_APPEARANCE,
} from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { api } from '../services/api';
import { dataUrlToBlob } from '../utils/mediaCompression';
import { EmptyState } from '../components/EmptyState';
import { ImageModal } from '../components/ImageModal';
import { FormattedDescription } from '../components/FormattedDescription';
import { MembershipBadgeIcon } from '../components/MembershipBadgeIcon';
import { AppearanceManagerSection } from '../components/AppearanceManagerSection';
import { MEMBERSHIP_CATEGORIES } from '../utils/communityPolicy';
import {
  computeSevenDayEndDate,
  formatLocalDateInputValue,
  isChallengeExpired,
  isChallengeUpcoming,
  getChallengeRemainingLabel,
  formatEligibleCategoriesLabel,
  isMasterChallenge,
  isMasterHostedChildChallenge,
  formatDateTimeLocalValue,
  parseDateTimeLocalToIso,
  resolveStandardChallengeSchedule,
} from '../utils/challengeUtils';
import {
  buildAdminPeerReviewMonitoringSummary,
  classifySubmissionMonitoringState,
  getTrustedNowMs,
  SIX_HOUR_NO_REVIEW_LABEL,
  syncServerClockOffset,
  TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL,
} from '../utils/peerReviewUtils';
import { PeerReviewMonitoringPanel } from '../components/PeerReviewMonitoringPanel';
import { readSafeJson, writeSafeJson } from '../services/firebase/safeStorage';
import { formatAccountCreatedDate, parseValidIsoTimestamp } from '../utils/dateUtils';
import { formatSingleCo2eKg, normalizeImpactSettings } from '../utils/impactUtils';
import {
  ShieldAlert,
  Award,
  Trophy,
  Users,
  Settings,
  Building,
  CreditCard,
  History,
  PlusCircle,
  Trash2,
  CheckCircle2,
  AlertCircle,
  Save,
  UserCheck,
  UserX,
  Lock,
  RefreshCw,
  Upload,
  Image as ImageIcon,
  ExternalLink,
  Globe,
  Mail,
  MapPin,
  FileText,
  RotateCcw,
  X,
  Clock,
  CheckCircle,
  XCircle,
  Scale,
  Calendar,
  ToggleLeft,
  ToggleRight,
  ArrowRight,
  KeyRound,
  Pencil,
  Copy,
  Sparkles,
  Activity,
} from 'lucide-react';
import {
  saveOrgProfileToFirestore,
  fetchOrgProfileFromFirestore,
  fetchRegisteredUsersFromFirestore,
  saveChallengeToFirestore,
  updateChallengeDetailsInFirestore,
  renewChallengeInFirestore,
  deleteChallengeFromFirestore,
  savePrizeToFirestore,
  deletePrizeFromFirestore,
  saveSettingToFirestore,
  fetchAdminsFromFirestore,
  addAdminInFirestore,
  setAdminStatusInFirestore,
  removeAdminFromFirestore,
  fetchAdminSubmissionsFromFirestore,
  reviewSubmissionInFirestore,
  compressImageToDataUrl,
  createNotificationInFirestore,
  fetchMasterChallengeGroupsFromFirestore,
  syncChallengePeerReviewModeInFirestore,
  fetchImpactSettingsFromFirestore,
  computeAuthoritativeSystemStats,
  reconcileAndRecoverUsersInFirestore,
  restoreSystemAndRosterInFirestore,
  getCurrentFirestoreServiceStatus,
  isQuotaCircuitOpen,
} from '../services/firebase/firestoreService';
import {
  getActionQueueCount,
  getCachedCategory,
  getFullTopAdminDiagnosticsReport,
  getLocalFirstDiagnostics,
  getSyncStatusSnapshot,
  invalidateCachedCategory,
  isDeviceOnline,
  LocalFirstDiagnosticsSnapshot,
  markCategoryStale,
  patchChallengeInLocalCache,
  patchPrizeInLocalCache,
  registerReconnectHandler,
  removePrizeFromLocalCache,
  setCachedCategory,
  shouldFetchCategory,
  TopAdminFullDiagnosticsReport,
} from '../services/localFirst';

interface TopAdminPanelProps {
  isActive?: boolean;
  challenges: Challenge[];
  prizes: Prize[];
  pendingPeerReviewsCount?: number;
  onNavigateToPeerReview?: () => void;
  onRankingsRestored?: (rankings: RankingsResponse) => void;
  publishedAppearance?: AppearanceConfig;
  previewAppearance?: AppearanceConfig | null;
  onStartAppearancePreview?: (config: AppearanceConfig) => void;
  onCancelAppearancePreview?: () => void;
  onPublishAppearance?: (config: AppearanceConfig) => Promise<void>;
  onRefreshData: (
    categories?: Array<
      | 'challenges'
      | 'prizes'
      | 'rankings'
      | 'registeredUsers'
      | 'adminSubmissions'
      | 'systemStats'
      | 'appearance'
      | 'orgProfile'
    >
  ) => void;
}

export const TopAdminPanel: React.FC<TopAdminPanelProps> = ({
  isActive = true,
  challenges,
  prizes,
  pendingPeerReviewsCount = 0,
  onNavigateToPeerReview,
  onRankingsRestored,
  publishedAppearance = DEFAULT_ORIGINAL_APPEARANCE,
  previewAppearance = null,
  onStartAppearancePreview,
  onCancelAppearancePreview,
  onPublishAppearance,
  onRefreshData,
}) => {
  const { user, isTopAdmin } = useAuth();
  const hasLoadedInitialRef = useRef<string>('');
  const autoRecoveryTriggeredRef = useRef<boolean>(false);
  const adminLoadInFlightRef = useRef<Promise<void> | null>(null);
  const lastAdminLoadAtRef = useRef<number>(0);

  const [activeTab, setActiveTab] = useState<
    | 'stats'
    | 'submissions'
    | 'challenges'
    | 'prizes'
    | 'admins'
    | 'impact'
    | 'organization'
    | 'payment'
    | 'users'
    | 'audit'
    | 'health'
  >('stats');

  const [stats, setStats] = useState<SystemStats | null>(null);
  const [statsMeta, setStatsMeta] = useState<CachedSystemStatsSnapshot | null>(null);
  const [clientDiagnostics, setClientDiagnostics] = useState<TopAdminFullDiagnosticsReport | null>(null);
  const [localFirstMetrics, setLocalFirstMetrics] = useState<LocalFirstDiagnosticsSnapshot | null>(null);
  const [serverHealthReport, setServerHealthReport] = useState<TopAdminSystemHealthResponse | null>(null);
  const [isLoadingHealth, setIsLoadingHealth] = useState(false);
  const [admins, setAdmins] = useState<AdminUserRecord[]>([]);
  const [registeredUsers, setRegisteredUsers] = useState<User[]>([]);
  const [isRecoveringUsers, setIsRecoveringUsers] = useState(false);
  const [isRestoringRankings, setIsRestoringRankings] = useState(false);
  const [isRestoringSystem, setIsRestoringSystem] = useState(false);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [impactSettings, setImpactSettings] = useState<ImpactSettings | null>(null);
  const [orgProfile, setOrgProfile] = useState<OrganizationProfile>(DEFAULT_ORGANIZATION_PROFILE);
  const [paymentSettings, setPaymentSettings] = useState<PaymentSettings | null>(null);

  // Submissions State for Top Admin Management
  const [submissions, setSubmissions] = useState<ProofSubmission[]>([]);
  const [submissionFilter, setSubmissionFilter] = useState<
    | 'ALL'
    | 'PENDING'
    | 'PEER_REVIEW'
    | 'UNREVIEWED'
    | 'PARTIAL'
    | 'FULLY_REVIEWED'
    | '6H_NO_REVIEW'
    | '12H_INSUFFICIENT'
    | 'AWAITING_RELEASE'
    | 'ESCALATION'
    | 'INTEGRITY'
    | 'APPROVED'
    | 'REJECTED'
  >('ALL');
  const [serverNowTick, setServerNowTick] = useState<number>(() => getTrustedNowMs());
  const [selectedModalSubmission, setSelectedModalSubmission] = useState<ProofSubmission | null>(null);
  const [reviewingSubId, setReviewingSubId] = useState<string | null>(null);
  const [quickReviewStatus, setQuickReviewStatus] = useState<'APPROVED' | 'REJECTED'>('APPROVED');
  const [quickReviewNote, setQuickReviewNote] = useState<string>('Verified clear reusable bag usage.');
  const [quickReviewPoints, setQuickReviewPoints] = useState<number>(10);
  const [isProcessingReview, setIsProcessingReview] = useState(false);

  // Peer review override modal state
  const [overrideModalSub, setOverrideModalSub] = useState<ProofSubmission | null>(null);
  const [overrideStatus, setOverrideStatus] = useState<'APPROVED' | 'REJECTED'>('APPROVED');
  const [overrideNote, setOverrideNote] = useState<string>('');
  const [isProcessingOverride, setIsProcessingOverride] = useState(false);

  // Organization Logo Upload & Preview State
  const [logoPreview, setLogoPreview] = useState<string | null>(null);
  const [isUploadingLogo, setIsUploadingLogo] = useState(false);
  const [logoUploadError, setLogoUploadError] = useState<string | null>(null);

  const [isLoading, setIsLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // New challenge form state (7-day duration + eligibility + Top-Admin-only Peer Review toggle)
  const [showChallengeForm, setShowChallengeForm] = useState(false);
  const [showMasterChallengeForm, setShowMasterChallengeForm] = useState(false);
  const [renewingChallengeId, setRenewingChallengeId] = useState<string | null>(null);
  const [togglingPeerChallengeId, setTogglingPeerChallengeId] = useState<string | null>(null);
  const [challengeForm, setChallengeForm] = useState<Partial<Challenge>>({
    title: '',
    description: '',
    startDate: formatLocalDateInputValue(),
    pointsReward: 15,
    eligibleCategories: [...MEMBERSHIP_CATEGORIES],
    eligibilityRequirements: MEMBERSHIP_CATEGORIES.join(', '),
    peerReviewEnabled: false,
    status: 'ACTIVE',
    rules: ['Must use reusable bags during shopping', 'Photo must show bag in practical use'],
    requiredActions: ['Use reusable bag for grocery or retail trip', 'Submit clear photographic proof'],
  });

  // Master Challenge Creation & Group ID Management State (integrated inside Challenges tab)
  const defaultMasterStart = () => formatDateTimeLocalValue(Date.now());
  const defaultMasterEnd = () => formatDateTimeLocalValue(Date.now() + 14 * 24 * 60 * 60 * 1000);
  const generateClientGroupCode = (groupName: string) => {
    const prefixRaw = groupName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    const prefix = prefixRaw.length >= 2 ? prefixRaw : 'GRP';
    const rand = Math.random().toString(36).substring(2, 6).toUpperCase() + Math.floor(1000 + Math.random() * 9000);
    return `MC-${prefix}-${rand.slice(0, 6)}`;
  };
  const [isCreatingMasterChallenge, setIsCreatingMasterChallenge] = useState(false);
  const [masterForm, setMasterForm] = useState({
    title: '',
    description: '',
    startLocal: defaultMasterStart(),
    endLocal: defaultMasterEnd(),
    pointsReward: 50,
    coverImageUrl: '',
    objectivesText: '',
    eligibleCategories: [...MEMBERSHIP_CATEGORIES] as MembershipCategory[],
    eligibilityRequirements: 'Registered A-ReUse members holding an authorized Secret Group ID',
    peerReviewEnabled: true,
    requiredActionsText: 'Use a reusable bag or complete the institution challenge action\nUpload clear photo or video verification under your assigned group',
    rulesText: 'Secret Group IDs are bound per Master Challenge and cannot be switched after registration\nPeer reviews within Master Challenges only pair participants across different groups',
  });
  const [masterDraftGroups, setMasterDraftGroups] = useState<Array<{ groupName: string; secretCode: string }>>([
    { groupName: '', secretCode: '' },
  ]);
  const [masterGroupsByChallenge, setMasterGroupsByChallenge] = useState<Record<string, MasterChallengeGroup[]>>({});
  const [expandedGroupsChallengeId, setExpandedGroupsChallengeId] = useState<string | null>(null);
  const [loadingGroupsChallengeId, setLoadingGroupsChallengeId] = useState<string | null>(null);
  const [newGroupDraft, setNewGroupDraft] = useState<{ groupName: string; secretCode: string }>({
    groupName: '',
    secretCode: '',
  });
  const [savingGroupActionId, setSavingGroupActionId] = useState<string | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editGroupValues, setEditGroupValues] = useState<{ groupName: string; secretCode: string }>({
    groupName: '',
    secretCode: '',
  });
  const [editingMasterId, setEditingMasterId] = useState<string | null>(null);
  const [editMasterForm, setEditMasterForm] = useState({
    title: '',
    description: '',
    startLocal: '',
    endLocal: '',
    pointsReward: 50,
    coverImageUrl: '',
    objectivesText: '',
    eligibilityRequirements: '',
    eligibleCategories: [...MEMBERSHIP_CATEGORIES] as MembershipCategory[],
    peerReviewEnabled: true,
    status: 'ACTIVE' as Challenge['status'],
  });
  const [isSavingMasterEdit, setIsSavingMasterEdit] = useState(false);

  // Unlimited Hosted Child Challenges inside a Master Challenge Container
  const [expandedHostedMasterId, setExpandedHostedMasterId] = useState<string | null>(null);
  const [showAddHostedFormForMasterId, setShowAddHostedFormForMasterId] = useState<string | null>(null);
  const [hostedDraftForm, setHostedDraftForm] = useState({
    title: '',
    description: '',
    startLocal: defaultMasterStart(),
    endLocal: defaultMasterEnd(),
    pointsReward: 25,
    eligibilityRequirements: '',
    eligibleCategories: [...MEMBERSHIP_CATEGORIES] as MembershipCategory[],
    peerReviewEnabled: true,
    requiredActionsText: 'Submit verified photo or video evidence for this hosted challenge',
    rulesText: 'One Master Challenge Group ID registration covers all hosted challenges inside this container',
  });
  const [isSavingHostedChild, setIsSavingHostedChild] = useState(false);
  const [editingHostedChildId, setEditingHostedChildId] = useState<string | null>(null);
  const [editHostedChildForm, setEditHostedChildForm] = useState({
    title: '',
    description: '',
    startLocal: '',
    endLocal: '',
    pointsReward: 25,
    eligibilityRequirements: '',
    eligibleCategories: [...MEMBERSHIP_CATEGORIES] as MembershipCategory[],
    peerReviewEnabled: true,
    status: 'ACTIVE' as Challenge['status'],
  });

  // Standard 7-Day Challenge Inline Edit State
  const [editingStandardChallengeId, setEditingStandardChallengeId] = useState<string | null>(null);
  const [editStandardForm, setEditStandardForm] = useState({
    title: '',
    description: '',
    startDate: new Date().toISOString().split('T')[0],
    pointsReward: 15,
    eligibleCategories: [...MEMBERSHIP_CATEGORIES] as MembershipCategory[],
    requiredActionsText: '',
    rulesText: '',
    status: 'ACTIVE' as Challenge['status'],
  });
  const [isSavingStandardEdit, setIsSavingStandardEdit] = useState(false);

  // New prize form state
  const [showPrizeForm, setShowPrizeForm] = useState(false);
  const [prizeForm, setPrizeForm] = useState<Partial<Prize>>({
    title: '',
    description: '',
    value: '$100 Movement Grant',
    eligibility: 'Top 3 verified contributors of the month',
    competitionPeriod: 'Current Calendar Month',
    status: 'ACTIVE',
  });

  // New admin email state
  const [newAdminEmail, setNewAdminEmail] = useState('');

  const sortedRegisteredUsers = useMemo(() => {
    return [...registeredUsers].sort((a, b) => {
      const ptsDiff = (Number(b.verifiedPoints) || 0) - (Number(a.verifiedPoints) || 0);
      if (ptsDiff !== 0) return ptsDiff;
      const actsDiff = (Number(b.verifiedActionsCount) || 0) - (Number(a.verifiedActionsCount) || 0);
      if (actsDiff !== 0) return actsDiff;
      const aTime = parseValidIsoTimestamp(a.createdAt) ?? Number.MAX_SAFE_INTEGER;
      const bTime = parseValidIsoTimestamp(b.createdAt) ?? Number.MAX_SAFE_INTEGER;
      if (aTime !== bTime) return aTime - bTime;
      return (a.fullName || '').localeCompare(b.fullName || '');
    });
  }, [registeredUsers]);

  const applyRestoredSystemPayload = async (payload: {
    users?: User[];
    submissions?: ProofSubmission[];
    stats?: SystemStats;
    rankings?: RankingsResponse;
  }) => {
    if (Array.isArray(payload.users) && payload.users.length > 0) {
      setRegisteredUsers(payload.users);
      await setCachedCategory('registeredUsers', payload.users).catch(() => {});
    }
    if (Array.isArray(payload.submissions) && payload.submissions.length > 0) {
      const sortedSubs = [...payload.submissions].sort(
        (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime()
      );
      setSubmissions(sortedSubs);
      await setCachedCategory('adminSubmissions', sortedSubs).catch(() => {});
    }
    if (payload.stats) {
      const freshSnapshot: CachedSystemStatsSnapshot = {
        stats: payload.stats,
        lastUpdatedAt: new Date().toISOString(),
        source: 'live',
        availability: 'fresh',
      };
      setStats(payload.stats);
      setStatsMeta(freshSnapshot);
      if (user?.id) {
        await setCachedCategory('systemStats', freshSnapshot, { uid: user.id }).catch(() => {});
      }
    }
    if (payload.rankings) {
      await setCachedCategory('rankings', payload.rankings).catch(() => {});
      onRankingsRestored?.(payload.rankings);
    }
  };

  const handleRecoverUserAccounts = async (isAuto = false) => {
    if (!isTopAdmin || isRecoveringUsers || isRestoringSystem) return;
    setIsRecoveringUsers(true);
    try {
      const apiRes = await api.recoverUserAccounts().catch(() => null);
      if (apiRes?.success && !apiRes.localFallbackMode) {
        await applyRestoredSystemPayload({
          users: apiRes.recoveredUsers,
          stats: apiRes.stats,
          rankings: apiRes.rankings,
        });
        if (typeof window !== 'undefined') {
          try {
            window.localStorage.setItem('areuse_user_recovery_done_v2', '1');
          } catch {
            // ignore storage write errors
          }
        }
        onRefreshData();
        if (!isAuto) {
          showMsg(
            'success',
            `Recovered ${apiRes.emailsRecoveredCount} missing emails and ${apiRes.datesRecoveredCount} original creation dates across ${apiRes.updatedCount} accounts.`
          );
        }
        return;
      }

      const fsRes = await restoreSystemAndRosterInFirestore({
        isTopAdmin: true,
        challenges,
        prizes,
      });
      await applyRestoredSystemPayload({
        users: fsRes.users,
        submissions: fsRes.submissions,
        stats: fsRes.stats,
        rankings: fsRes.rankings,
      });
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem('areuse_user_recovery_done_v2', '1');
        } catch {
          // ignore storage write errors
        }
      }
      onRefreshData();
      if (!isAuto) {
        showMsg(
          'success',
          `Recovered ${fsRes.emailsRecoveredCount} emails, ${fsRes.datesRecoveredCount} creation dates, and repaired ${fsRes.repairedUsersCount} account(s) from Firestore history.`
        );
      }
    } catch (err: any) {
      if (!isAuto) {
        showMsg('error', err?.message || 'Unable to recover account creation dates & emails.');
      }
    } finally {
      setIsRecoveringUsers(false);
    }
  };

  const handleRestoreRankingData = async () => {
    if (!isTopAdmin || isRestoringRankings || isRestoringSystem) return;
    setIsRestoringRankings(true);
    try {
      const apiRes = await api.restoreRankingData().catch(() => null);
      if (apiRes?.success && !apiRes.localFallbackMode && apiRes?.rankings) {
        await applyRestoredSystemPayload({
          users: apiRes.users,
          stats: apiRes.stats,
          rankings: apiRes.rankings,
        });
        onRefreshData(['rankings', 'registeredUsers', 'systemStats']);
        showMsg(
          'success',
          `Ranking data, member stats, and roster restored cleanly (${apiRes.totalUsersRanked} ranked members, ${apiRes.repairedUsersCount} account(s) repaired).`
        );
        return;
      }

      const fsRes = await restoreSystemAndRosterInFirestore({
        isTopAdmin: true,
        challenges,
        prizes,
      });
      await applyRestoredSystemPayload({
        users: fsRes.users,
        submissions: fsRes.submissions,
        stats: fsRes.stats,
        rankings: fsRes.rankings,
      });
      onRefreshData();
      showMsg(
        'success',
        `Ranking data & roster restored cleanly (${fsRes.totalUsersRanked} ranked members, ${fsRes.repairedUsersCount} account(s) repaired${
          fsRes.savedToFirestore ? ', snapshot saved to Firestore' : ''
        }).`
      );
    } catch (err: any) {
      showMsg('error', err?.message || 'Unable to restore ranking data right now.');
    } finally {
      setIsRestoringRankings(false);
    }
  };

  const handleRestoreSystemAndRoster = async () => {
    if (!isTopAdmin || isRestoringSystem || isRestoringRankings || isRecoveringUsers) return;
    setIsRestoringSystem(true);
    try {
      const apiRes = await api.restoreSystemAndRoster().catch(() => null);
      if (apiRes?.success && !apiRes.localFallbackMode) {
        await applyRestoredSystemPayload({
          users: apiRes.users,
          stats: apiRes.stats,
          rankings: apiRes.rankings,
        });
        onRefreshData();
        showMsg(
          'success',
          `System stats & member roster restored (${apiRes.users?.length || 0} accounts, ${apiRes.stats?.totalVerifiedActions || 0} verified actions, ${apiRes.repairedUsersCount} repaired).`
        );
        return;
      }

      const fsRes = await restoreSystemAndRosterInFirestore({
        isTopAdmin: true,
        challenges,
        prizes,
      });
      await applyRestoredSystemPayload({
        users: fsRes.users,
        submissions: fsRes.submissions,
        stats: fsRes.stats,
        rankings: fsRes.rankings,
      });
      onRefreshData();
      showMsg(
        'success',
        `System stats & member roster restored (${fsRes.users.length} accounts, ${fsRes.stats.totalVerifiedActions} verified actions, ${fsRes.emailsRecoveredCount || 0} emails & ${fsRes.datesRecoveredCount || 0} dates recovered).`
      );
    } catch (err: any) {
      showMsg('error', err?.message || 'Unable to restore system stats & member roster.');
    } finally {
      setIsRestoringSystem(false);
    }
  };

  const loadAllAdminData = async (forceRefresh = false) => {
    if (!isTopAdmin || !user?.id) return;
    if (!forceRefresh) {
      if (adminLoadInFlightRef.current) {
        return adminLoadInFlightRef.current;
      }
      if (lastAdminLoadAtRef.current > 0 && Date.now() - lastAdminLoadAtRef.current < 15_000) {
        return;
      }
    }

    const executeLoad = async () => {
    setIsLoading(true);
    try {
      // 1. Hydrate prior cached systemStats & registeredUsers immediately so metrics never flash 0
      const [cachedStatsEntry, cachedUsersEntry] = await Promise.all([
        getCachedCategory<CachedSystemStatsSnapshot>('systemStats', {
          uid: user.id,
          allowExpired: true,
        }).catch(() => null),
        getCachedCategory<User[]>('registeredUsers', {
          allowExpired: true,
        }).catch(() => null),
      ]);
      if (cachedUsersEntry?.data?.length) {
        setRegisteredUsers((prev) => (prev.length > 0 ? prev : cachedUsersEntry.data));
      }
      if (cachedStatsEntry?.data?.stats) {
        const hydratedMeta: CachedSystemStatsSnapshot = {
          ...cachedStatsEntry.data,
          source: 'cache',
          availability: isDeviceOnline() ? 'stale' : 'offline',
        };
        setStats((prev) => prev || cachedStatsEntry.data.stats);
        setStatsMeta((prev) => prev || hydratedMeta);
      }

      if (!isDeviceOnline()) {
        return;
      }

      const [shouldFetchImpact, shouldFetchOrg] = await Promise.all([
        shouldFetchCategory('impactSettings', { force: forceRefresh }),
        shouldFetchCategory('orgProfile', { force: forceRefresh }),
      ]);

      const [statsRes, adminsRes, usersRes, auditRes, impactRes, orgRes, payRes] = await Promise.all([
        api.getSystemStats().catch(() => ({ stats: null, localFallbackMode: true })),
        api.getAdmins().catch(() => ({ admins: [] })),
        api.getRegisteredUsers().catch(() => ({ users: [], localFallbackMode: true })),
        api.getAuditLogs().catch(() => ({ auditLogs: [] })),
        shouldFetchImpact ? api.getImpactSettings().catch(() => ({ settings: null })) : Promise.resolve({ settings: null }),
        shouldFetchOrg ? api.getOrgProfile().catch(() => ({ profile: null })) : Promise.resolve({ profile: null }),
        api.getAdminPaymentSettings().catch(() => ({ settings: null })),
      ]);

      const resolvedStats = statsRes.localFallbackMode ? null : statsRes.stats;
      const authoritativeApiUsers = usersRes.localFallbackMode ? [] : usersRes.users || [];

      // Resolve admins list from API and cached Firestore reader
      let resolvedAdmins = adminsRes.admins || [];
      if (resolvedAdmins.length === 0) {
        resolvedAdmins = await fetchAdminsFromFirestore(forceRefresh).catch(() => []);
      }
      if (resolvedAdmins.length > 0) {
        setAdmins(resolvedAdmins);
      }

      // Prefer Firestore user roster (with reconciled stats), merging authoritative API users if present
      let fsUsersFetchFailed = false;
      const fsUsers = await fetchRegisteredUsersFromFirestore(true, forceRefresh).catch(() => {
        fsUsersFetchFailed = true;
        return [] as User[];
      });
      const userMap = new Map<string, User>();
      authoritativeApiUsers.forEach((u) => u?.id && userMap.set(u.id, u));
      fsUsers.forEach((u) => u?.id && userMap.set(u.id, u));
      const resolvedUsers = Array.from(userMap.values());
      if (resolvedUsers.length > 0 || !fsUsersFetchFailed) {
        setRegisteredUsers(resolvedUsers);
        if (resolvedUsers.length > 0) {
          await setCachedCategory('registeredUsers', resolvedUsers).catch(() => {});
        }
      }

      if (auditRes.auditLogs) setAuditLogs(auditRes.auditLogs);
      let resolvedImpactSettings: ImpactSettings = impactSettings || normalizeImpactSettings();
      if (impactRes.settings) {
        resolvedImpactSettings = normalizeImpactSettings(impactRes.settings);
        setImpactSettings(resolvedImpactSettings);
      } else {
        const fsImpact = await fetchImpactSettingsFromFirestore(forceRefresh).catch(() => null);
        if (fsImpact) {
          resolvedImpactSettings = normalizeImpactSettings(fsImpact);
          setImpactSettings(resolvedImpactSettings);
        }
      }

      // Resolve organization profile: prioritize cache/Firestore (consistent with App.tsx) and fall back to API/defaults
      const fsOrg = shouldFetchOrg
        ? await fetchOrgProfileFromFirestore(false, forceRefresh).catch(() => null)
        : (await getCachedCategory<OrganizationProfile>('orgProfile', { allowExpired: true }).catch(() => null))?.data || null;
      const resolvedOrg = fsOrg || orgRes.profile || DEFAULT_ORGANIZATION_PROFILE;
      setOrgProfile({
        ...DEFAULT_ORGANIZATION_PROFILE,
        ...resolvedOrg,
        logoUrl: (resolvedOrg.logoUrl || '').trim() || DEFAULT_ORGANIZATION_PROFILE.logoUrl,
      });

      if (payRes.settings) setPaymentSettings(payRes.settings);

      // Load all user submissions from Firestore and authoritative API
      const mergedSubs = new Map<string, ProofSubmission>();
      let fsSubsFailed = false;
      try {
        const fsSubs = await fetchAdminSubmissionsFromFirestore('ALL', true, forceRefresh);
        (fsSubs || []).forEach((s) => mergedSubs.set(s.id, s));
      } catch (fsErr) {
        fsSubsFailed = true;
        console.warn('Firestore fetchAdminSubmissions note:', fsErr);
      }
      let apiSubsSucceeded = false;
      try {
        const apiSubs = await api.getAdminSubmissions();
        if (!apiSubs?.localFallbackMode) {
          apiSubsSucceeded = true;
          (apiSubs?.submissions || []).forEach((s) => {
            if (!mergedSubs.has(s.id)) mergedSubs.set(s.id, s);
          });
        }
      } catch {
        // Backend unavailable
      }
      const combinedSubs = Array.from(mergedSubs.values()).sort(
        (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime()
      );
      if (combinedSubs.length > 0 || (!fsSubsFailed && !isQuotaCircuitOpen())) {
        setSubmissions(combinedSubs);
      }

      if (resolvedUsers.length > 0 && !autoRecoveryTriggeredRef.current) {
        const alreadyRecovered =
          typeof window !== 'undefined' &&
          window.localStorage.getItem('areuse_user_recovery_done_v2') === '1';
        const attemptMeta = readSafeJson<{ at?: number }>('areuse_auto_recovery_attempt_v1');
        const attemptedRecently =
          typeof attemptMeta?.at === 'number' && Date.now() - attemptMeta.at < 24 * 60 * 60 * 1000;
        const approvedAuthorIds = new Set(
          combinedSubs
            .filter(
              (s) =>
                s.status === 'APPROVED' &&
                Number(s.creditedPoints ?? s.pointsAwarded ?? s.calculatedPeerPoints ?? 1) > 0
            )
            .map((s) => s.userId)
        );
        const hasZeroPointApprovedAuthor = resolvedUsers.some(
          (u) => approvedAuthorIds.has(u.id) && (Number(u.verifiedPoints) || 0) <= 0
        );
        const hasMissingAccountMeta = resolvedUsers.some(
          (u) => !u.email?.trim() || parseValidIsoTimestamp(u.createdAt) === null
        );
        if (
          !attemptedRecently &&
          (hasZeroPointApprovedAuthor || (hasMissingAccountMeta && !alreadyRecovered))
        ) {
          autoRecoveryTriggeredRef.current = true;
          writeSafeJson('areuse_auto_recovery_attempt_v1', { at: Date.now() });
          void handleRecoverUserAccounts(true);
        }
      }

      const hasAuthoritativeSource =
        Boolean(resolvedStats) ||
        (!fsUsersFetchFailed && !fsSubsFailed) ||
        apiSubsSucceeded;

      if (!hasAuthoritativeSource) {
        const fallbackSnapshot = cachedStatsEntry?.data;
        if (fallbackSnapshot?.stats) {
          const preserved: CachedSystemStatsSnapshot = {
            ...fallbackSnapshot,
            source: 'cache',
            availability: isDeviceOnline() ? 'stale' : 'offline',
            errorReason: 'Quota limit or connection unavailable; showing last saved metrics.',
          };
          setStats(preserved.stats);
          setStatsMeta(preserved);
        }
        return;
      }

      const computedStats = computeAuthoritativeSystemStats({
        users: resolvedUsers,
        submissions: combinedSubs,
        challenges,
        prizes,
        impactSettings: resolvedImpactSettings,
        baseStats: resolvedStats || cachedStatsEntry?.data?.stats || null,
      });

      const hasAnyMetric =
        computedStats.registeredUsersCount > 0 ||
        computedStats.totalVerifiedActions > 0 ||
        computedStats.pendingSubmissionsCount > 0 ||
        computedStats.activeChallengesCount > 0;

      // Never overwrite a populated cached snapshot with all zeros when queries degraded
      if (!hasAnyMetric && cachedStatsEntry?.data?.stats && (fsUsersFetchFailed || fsSubsFailed)) {
        const preserved: CachedSystemStatsSnapshot = {
          ...cachedStatsEntry.data,
          source: 'cache',
          availability: 'stale',
          errorReason: 'Database reads temporarily unavailable; displaying cached totals.',
        };
        setStats(preserved.stats);
        setStatsMeta(preserved);
        return;
      }

      const liveSnapshot: CachedSystemStatsSnapshot = {
        stats: computedStats,
        lastUpdatedAt: new Date().toISOString(),
        source: fsSubsFailed && fsUsersFetchFailed && !resolvedStats ? 'cache' : 'live',
        availability: fsSubsFailed && fsUsersFetchFailed && !resolvedStats ? 'stale' : 'fresh',
      };
      setStats(computedStats);
      setStatsMeta(liveSnapshot);
      lastAdminLoadAtRef.current = Date.now();
      await setCachedCategory('systemStats', liveSnapshot, {
        uid: user.id,
      }).catch(() => {});
    } catch (err) {
      console.error('Failed to load top admin control data:', err);
    } finally {
      setIsLoading(false);
    }
    };

    const promise = executeLoad().finally(() => {
      if (adminLoadInFlightRef.current === promise) {
        adminLoadInFlightRef.current = null;
      }
    });
    adminLoadInFlightRef.current = promise;
    return promise;
  };

  useEffect(() => {
    if (!isTopAdmin || !user?.id) {
      hasLoadedInitialRef.current = '';
      return;
    }
    if (!isActive) return;
    if (hasLoadedInitialRef.current === user.id) return;
    hasLoadedInitialRef.current = user.id;
    void loadAllAdminData(false);
  }, [isActive, isTopAdmin, user?.id]);

  useEffect(() => {
    if (!isTopAdmin) return;
    return registerReconnectHandler(() => {
      if (isActive) {
        void loadAllAdminData(false);
      }
    });
  }, [isTopAdmin, isActive, user?.id]);

  const loadTopAdminHealthDiagnostics = async () => {
    if (!isTopAdmin || !user?.id) return;
    setIsLoadingHealth(true);
    try {
      const syncSnap = getSyncStatusSnapshot();
      const fsStatus = getCurrentFirestoreServiceStatus();
      const pendingQueueCount = await getActionQueueCount(user.id).catch(() => 0);
      const [report, serverHealth] = await Promise.all([
        getFullTopAdminDiagnosticsReport({
          isOnline: syncSnap.isOnline,
          quotaCircuitOpen: Boolean(syncSnap.quotaCircuitOpen || fsStatus?.isQuota),
          pendingQueueCount,
          lastSuccessfulSyncAt: syncSnap.lastSyncAt,
        }),
        api.getSystemHealth().catch(() => null),
      ]);
      setClientDiagnostics(report);
      setLocalFirstMetrics(getLocalFirstDiagnostics());
      if (serverHealth && serverHealth.role === 'TOP_ADMIN') {
        setServerHealthReport(serverHealth);
      }
    } finally {
      setIsLoadingHealth(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'health' && isTopAdmin) {
      void loadTopAdminHealthDiagnostics();
    }
  }, [activeTab, isTopAdmin, user?.id]);

  useEffect(() => {
    if (!isActive || !isTopAdmin || activeTab !== 'submissions' || !isDeviceOnline()) return;
    const saved = readSafeJson<{ checkedAt?: number }>('areuse_admin_fallback_sweep_v1');
    const lastCheckedAt = typeof saved?.checkedAt === 'number' ? saved.checkedAt : 0;
    if (Date.now() - lastCheckedAt < 15 * 60 * 1000) return;

    writeSafeJson('areuse_admin_fallback_sweep_v1', { checkedAt: Date.now() });
    api
      .checkPeerReviewFallback()
      .then((res) => {
        if (typeof res?.serverNowMs === 'number') {
          syncServerClockOffset(res.serverNowMs);
          setServerNowTick(res.serverNowMs);
        }
        if (
          (res?.releasedSubmissionIds?.length || 0) > 0 ||
          (res?.fallbackFinalizedIds?.length || 0) > 0
        ) {
          void loadAllAdminData(false);
        }
      })
      .catch(() => {});
  }, [isActive, isTopAdmin, activeTab]);

  const peerMonitoringSummary = useMemo(
    () => buildAdminPeerReviewMonitoringSummary(submissions, challenges, serverNowTick),
    [submissions, challenges, serverNowTick]
  );

  const showMsg = (type: 'success' | 'error', text: string) => {
    setFeedback({ type, text });
    setTimeout(() => setFeedback(null), 4000);
  };

  // Challenge Handlers
  const toggleFormCategory = (cat: MembershipCategory) => {
    setChallengeForm((prev) => {
      const current = Array.isArray(prev.eligibleCategories) ? prev.eligibleCategories : [];
      const next = current.includes(cat)
        ? current.filter((c) => c !== cat)
        : [...current, cat];
      return {
        ...prev,
        eligibleCategories: next,
        eligibilityRequirements: formatEligibleCategoriesLabel(next),
      };
    });
  };

  const handleSaveChallenge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!challengeForm.title?.trim() || !challengeForm.description?.trim()) return;
    const selectedCategories =
      Array.isArray(challengeForm.eligibleCategories) && challengeForm.eligibleCategories.length > 0
        ? challengeForm.eligibleCategories
        : [...MEMBERSHIP_CATEGORIES];

    const nowMs = Date.now();
    const startDateVal = challengeForm.startDate || formatLocalDateInputValue(nowMs);
    const schedule = resolveStandardChallengeSchedule(startDateVal, nowMs);
    const payload: Partial<Challenge> = {
      ...challengeForm,
      title: challengeForm.title.trim(),
      description: challengeForm.description,
      startDate: schedule.startDate,
      endDate: schedule.endDate,
      startAtMs: schedule.startAtMs,
      endAtMs: schedule.endAtMs,
      durationDays: 7,
      pointsReward: Number(challengeForm.pointsReward) || 15,
      eligibleCategories: selectedCategories,
      eligibilityRequirements: formatEligibleCategoriesLabel(selectedCategories),
      peerReviewEnabled: Boolean(challengeForm.peerReviewEnabled),
      status: schedule.status,
    };

    try {
      let createdChallenge: Challenge | null = null;
      try {
        const apiRes = await api.createChallenge(payload);
        if (apiRes && apiRes.challenge) {
          createdChallenge = apiRes.challenge;
        }
      } catch {
        // Express fallback: construct challenge for Firestore
      }

      if (createdChallenge) {
        await saveChallengeToFirestore({
          ...createdChallenge,
          startDate: schedule.startDate,
          endDate: schedule.endDate,
          startAtMs: schedule.startAtMs,
          endAtMs: schedule.endAtMs,
          peerReviewEnabled: payload.peerReviewEnabled === true,
        });
      } else {
        const now = new Date();
        const newChallenge: Challenge = {
          id: 'ch_' + Date.now(),
          title: payload.title || '',
          description: payload.description || '',
          startDate: schedule.startDate,
          endDate: schedule.endDate,
          startAtMs: schedule.startAtMs,
          endAtMs: schedule.endAtMs,
          durationDays: 7,
          pointsReward: payload.pointsReward || 15,
          eligibleCategories: selectedCategories,
          eligibilityRequirements: formatEligibleCategoriesLabel(selectedCategories),
          peerReviewEnabled: payload.peerReviewEnabled === true,
          status: schedule.status,
          rules: challengeForm.rules || ['Must use reusable bags during shopping'],
          requiredActions: challengeForm.requiredActions || ['Use reusable bag for shopping trip'],
          createdAt: now.toISOString(),
          createdBy: user?.id || 'admin',
        };
        await saveChallengeToFirestore(newChallenge);
        if (newChallenge.status === 'ACTIVE') {
          await createNotificationInFirestore({
            id: `notif_ALL_chal_${newChallenge.id}`,
            userId: 'ALL',
            title: 'New Movement Challenge Available! 🌱',
            message: `"${newChallenge.title}" is now active! Earn +${newChallenge.pointsReward} points upon verification.`,
            type: 'NEW_CHALLENGE',
            read: false,
            createdAt: now.toISOString(),
            linkTab: 'challenges',
            actionLabel: 'Join Challenge',
            eventKey: `new_chal_${newChallenge.id}`,
            metadata: { challengeId: newChallenge.id },
          });
        }
      }
      showMsg(
        'success',
        `7-day challenge published${payload.peerReviewEnabled ? ' with Peer Review ENABLED' : ''}.`
      );
      setShowChallengeForm(false);
      setChallengeForm({
        title: '',
        description: '',
        startDate: formatLocalDateInputValue(),
        pointsReward: 15,
        eligibleCategories: [...MEMBERSHIP_CATEGORIES],
        eligibilityRequirements: MEMBERSHIP_CATEGORIES.join(', '),
        peerReviewEnabled: false,
        status: 'ACTIVE',
        rules: ['Must use reusable bags during shopping'],
        requiredActions: ['Use reusable bag for shopping trip'],
      });
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to create challenge.');
    }
  };

  const handleTogglePeerReview = async (challenge: Challenge) => {
    if (!isTopAdmin) return;
    const nextVal = !(challenge.peerReviewEnabled === true);
    setTogglingPeerChallengeId(challenge.id);
    try {
      if (isMasterChallenge(challenge)) {
        await api
          .updateMasterChallenge({ challengeId: challenge.id, peerReviewEnabled: nextVal })
          .catch(() => null);
      } else {
        await api
          .updateChallenge(challenge.id, { peerReviewEnabled: nextVal })
          .catch(() => null);
      }
      await saveChallengeToFirestore({ ...challenge, peerReviewEnabled: nextVal });
      await syncChallengePeerReviewModeInFirestore(challenge.id, nextVal);
      showMsg(
        'success',
        `Peer Review ${nextVal ? 'ENABLED' : 'DISABLED'} for "${challenge.title}".`
      );
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to toggle Peer Review.');
    } finally {
      setTogglingPeerChallengeId(null);
    }
  };

  const handleRenewChallenge = async (challenge: Challenge) => {
    setRenewingChallengeId(challenge.id);
    try {
      let renewed: Challenge | null = null;
      try {
        const res = await api.renewChallenge(challenge.id);
        if (res && res.challenge) renewed = res.challenge;
      } catch {
        // Fallback directly to Firestore
      }
      if (renewed) {
        await saveChallengeToFirestore(renewed);
      } else {
        await renewChallengeInFirestore(challenge.id, user);
      }
      showMsg('success', `"${challenge.title}" renewed for another 7 days.`);
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to renew challenge.');
    } finally {
      setRenewingChallengeId(null);
    }
  };

  const handleDeleteChallenge = async (id: string) => {
    if (!confirm('Are you sure you want to delete this challenge?')) return;
    try {
      const target = challenges.find((c) => c.id === id);
      if (target && isMasterChallenge(target)) {
        await api.deleteMasterChallenge(id).catch(() => null);
      } else {
        await api.deleteChallenge(id).catch(() => null);
      }
      await deleteChallengeFromFirestore(id);
      showMsg('success', 'Challenge deleted.');
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to delete challenge.');
    }
  };

  // Master Challenge & Secret Group ID Handlers
  const loadGroupsForMasterChallenge = async (challengeId: string) => {
    setLoadingGroupsChallengeId(challengeId);
    try {
      const res = await api.getMasterChallengeGroups(challengeId);
      setMasterGroupsByChallenge((prev) => ({ ...prev, [challengeId]: res.groups || [] }));
    } catch {
      const fsGroups = await fetchMasterChallengeGroupsFromFirestore(challengeId).catch(() => []);
      setMasterGroupsByChallenge((prev) => ({ ...prev, [challengeId]: fsGroups }));
    } finally {
      setLoadingGroupsChallengeId(null);
    }
  };

  const handleToggleManageGroupsPanel = (challengeId: string) => {
    if (expandedGroupsChallengeId === challengeId) {
      setExpandedGroupsChallengeId(null);
      setEditingGroupId(null);
      return;
    }
    setExpandedGroupsChallengeId(challengeId);
    setExpandedHostedMasterId(null);
    setEditingMasterId(null);
    setNewGroupDraft({ groupName: '', secretCode: '' });
    void loadGroupsForMasterChallenge(challengeId);
  };

  const handleToggleHostedPanel = (c: Challenge) => {
    if (expandedHostedMasterId === c.id) {
      setExpandedHostedMasterId(null);
      setShowAddHostedFormForMasterId(null);
      setEditingHostedChildId(null);
      return;
    }
    setExpandedHostedMasterId(c.id);
    setExpandedGroupsChallengeId(null);
    setEditingMasterId(null);
    setEditingHostedChildId(null);
    setShowAddHostedFormForMasterId(null);
    setHostedDraftForm({
      title: '',
      description: '',
      startLocal: formatDateTimeLocalValue(Math.max(Date.now(), c.startAtMs || Date.parse(c.startDate) || Date.now())),
      endLocal: formatDateTimeLocalValue(c.endAtMs || Date.parse(c.endDate) || Date.now() + 7 * 86400000),
      pointsReward: Number(c.pointsReward) || 25,
      eligibilityRequirements: c.eligibilityRequirements || '',
      eligibleCategories:
        Array.isArray(c.eligibleCategories) && c.eligibleCategories.length > 0
          ? c.eligibleCategories
          : [...MEMBERSHIP_CATEGORIES],
      peerReviewEnabled: c.peerReviewEnabled === true,
      requiredActionsText: 'Submit verified photo or video evidence for this hosted challenge',
      rulesText: 'One Master Challenge Group ID registration covers all hosted challenges inside this container',
    });
  };

  const handleOpenEditMasterChallenge = (c: Challenge) => {
    if (editingMasterId === c.id) {
      setEditingMasterId(null);
      return;
    }
    setEditingMasterId(c.id);
    setExpandedGroupsChallengeId(null);
    setExpandedHostedMasterId(null);
    setEditMasterForm({
      title: c.title || '',
      description: c.description || '',
      startLocal: formatDateTimeLocalValue(c.startAtMs || c.startDate),
      endLocal: formatDateTimeLocalValue(c.endAtMs || c.endDate),
      pointsReward: Number(c.pointsReward) || 50,
      coverImageUrl: c.coverImageUrl || '',
      objectivesText: Array.isArray(c.objectives) ? c.objectives.join('\n') : '',
      eligibilityRequirements: c.eligibilityRequirements || '',
      eligibleCategories:
        Array.isArray(c.eligibleCategories) && c.eligibleCategories.length > 0
          ? c.eligibleCategories
          : [...MEMBERSHIP_CATEGORIES],
      peerReviewEnabled: c.peerReviewEnabled === true,
      status: c.status || 'ACTIVE',
    });
  };

  const handleCreateMasterChallenge = async (e: React.FormEvent) => {
    e.preventDefault();
    const startIso = parseDateTimeLocalToIso(masterForm.startLocal);
    const endIso = parseDateTimeLocalToIso(masterForm.endLocal);
    if (!startIso || !endIso || Date.parse(endIso) <= Date.parse(startIso)) {
      showMsg('error', 'Expiration date and time must be strictly after the start date and time.');
      return;
    }
    const cleanedGroups = masterDraftGroups
      .map((g) => ({
        groupName: g.groupName.trim(),
        secretCode: g.secretCode.trim().toUpperCase(),
      }))
      .filter((g) => g.groupName.length > 0);
    if (cleanedGroups.length === 0) {
      showMsg('error', 'Add at least one participating school, institution, or group.');
      return;
    }

    setIsCreatingMasterChallenge(true);
    try {
      const parsedObjectives = masterForm.objectivesText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const res = await api.createMasterChallenge({
        title: masterForm.title.trim(),
        description: masterForm.description.trim(),
        startDate: startIso,
        endDate: endIso,
        pointsReward: Number(masterForm.pointsReward) || 50,
        ...(masterForm.coverImageUrl.trim() ? { coverImageUrl: masterForm.coverImageUrl.trim() } : {}),
        ...(parsedObjectives.length > 0 ? { objectives: parsedObjectives } : {}),
        eligibilityRequirements:
          masterForm.eligibilityRequirements.trim() ||
          formatEligibleCategoriesLabel(masterForm.eligibleCategories),
        eligibleCategories: masterForm.eligibleCategories,
        requiredActions: masterForm.requiredActionsText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        rules: masterForm.rulesText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        peerReviewEnabled: masterForm.peerReviewEnabled,
        groups: cleanedGroups.map((g) => ({
          groupName: g.groupName,
          ...(g.secretCode ? { secretCode: g.secretCode } : {}),
          status: 'ACTIVE',
        })),
      });

      if (res?.challenge?.status === 'ACTIVE') {
        await createNotificationInFirestore({
          id: `notif_ALL_mc_${res.challenge.id}`,
          userId: 'ALL',
          title: `New Master Challenge: ${res.challenge.title} 🌱`,
          message: `"${res.challenge.title}" is open! Enter your institution's Secret Group ID in Challenges to participate.`,
          type: 'NEW_CHALLENGE',
          read: false,
          createdAt: new Date().toISOString(),
          linkTab: 'challenges',
          actionLabel: 'Join Challenge',
          eventKey: `new_mc_${res.challenge.id}`,
          metadata: { challengeId: res.challenge.id },
        }).catch(() => {});
      }

      if (res?.challenge?.id && Array.isArray(res?.groups)) {
        setMasterGroupsByChallenge((prev) => ({
          ...prev,
          [res.challenge.id]: res.groups,
        }));
        setExpandedGroupsChallengeId(res.challenge.id);
      }

      showMsg('success', `Master Challenge "${masterForm.title.trim()}" published with ${cleanedGroups.length} group(s).`);
      setShowMasterChallengeForm(false);
      setMasterForm({
        title: '',
        description: '',
        startLocal: defaultMasterStart(),
        endLocal: defaultMasterEnd(),
        pointsReward: 50,
        coverImageUrl: '',
        objectivesText: '',
        eligibleCategories: [...MEMBERSHIP_CATEGORIES],
        eligibilityRequirements: 'Registered A-ReUse members holding an authorized Secret Group ID',
        peerReviewEnabled: true,
        requiredActionsText: 'Use a reusable bag or complete the institution challenge action\nUpload clear photo or video verification under your assigned group',
        rulesText: 'Secret Group IDs are bound per Master Challenge and cannot be switched after registration\nPeer reviews within Master Challenges only pair participants across different groups',
      });
      setMasterDraftGroups([{ groupName: '', secretCode: '' }]);
      if (res?.challenge) {
        await patchChallengeInLocalCache(res.challenge).catch(() => {});
      }
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to create Master Challenge.');
    } finally {
      setIsCreatingMasterChallenge(false);
    }
  };

  const handleSaveMasterChallengeEdit = async (challengeId: string) => {
    const startIso = parseDateTimeLocalToIso(editMasterForm.startLocal);
    const endIso = parseDateTimeLocalToIso(editMasterForm.endLocal);
    if (!startIso || !endIso || Date.parse(endIso) <= Date.parse(startIso)) {
      showMsg('error', 'Expiration date and time must be strictly after start date and time.');
      return;
    }
    setIsSavingMasterEdit(true);
    try {
      const parsedObjectives = editMasterForm.objectivesText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const res = await api.updateMasterChallenge({
        challengeId,
        title: editMasterForm.title.trim(),
        description: editMasterForm.description.trim(),
        startDate: startIso,
        endDate: endIso,
        pointsReward: Number(editMasterForm.pointsReward) || 50,
        coverImageUrl: editMasterForm.coverImageUrl.trim(),
        objectives: parsedObjectives,
        eligibilityRequirements: editMasterForm.eligibilityRequirements.trim(),
        eligibleCategories: editMasterForm.eligibleCategories,
        peerReviewEnabled: editMasterForm.peerReviewEnabled,
        status: editMasterForm.status,
      });
      if (res?.challenge) {
        await patchChallengeInLocalCache(res.challenge).catch(() => {});
      }
      await syncChallengePeerReviewModeInFirestore(challengeId, editMasterForm.peerReviewEnabled);
      await markCategoryStale('challenges');
      showMsg(
        'success',
        editMasterForm.status === 'COMPLETED' || editMasterForm.status === 'INACTIVE'
          ? 'Master Challenge closed/paused for new submissions while preserving all rankings and points.'
          : 'Master Challenge schedule and details updated.'
      );
      setEditingMasterId(null);
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to update Master Challenge.');
    } finally {
      setIsSavingMasterEdit(false);
    }
  };

  const handleCreateHostedChild = async (parentMasterChallengeId: string) => {
    const startIso = parseDateTimeLocalToIso(hostedDraftForm.startLocal);
    const endIso = parseDateTimeLocalToIso(hostedDraftForm.endLocal);
    if (!hostedDraftForm.title.trim() || !hostedDraftForm.description.trim()) {
      showMsg('error', 'Hosted challenge title and description are required.');
      return;
    }
    if (!startIso || !endIso || Date.parse(endIso) <= Date.parse(startIso)) {
      showMsg('error', 'Hosted challenge expiration date/time must be strictly after its start date/time.');
      return;
    }
    setIsSavingHostedChild(true);
    try {
      const res = await api.createHostedMasterChallenge({
        parentMasterChallengeId,
        title: hostedDraftForm.title.trim(),
        description: hostedDraftForm.description.trim(),
        startDate: startIso,
        endDate: endIso,
        pointsReward: Number(hostedDraftForm.pointsReward) || 25,
        eligibilityRequirements: hostedDraftForm.eligibilityRequirements.trim(),
        eligibleCategories: hostedDraftForm.eligibleCategories,
        requiredActions: hostedDraftForm.requiredActionsText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        rules: hostedDraftForm.rulesText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        peerReviewEnabled: hostedDraftForm.peerReviewEnabled,
      });
      if (res?.challenge) {
        await patchChallengeInLocalCache(res.challenge).catch(() => {});
      }
      await markCategoryStale('challenges');
      showMsg('success', `Hosted challenge "${hostedDraftForm.title.trim()}" added.`);
      setShowAddHostedFormForMasterId(null);
      setHostedDraftForm((prev) => ({ ...prev, title: '', description: '' }));
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to add hosted challenge.');
    } finally {
      setIsSavingHostedChild(false);
    }
  };

  const handleOpenEditHostedChild = (child: Challenge) => {
    if (editingHostedChildId === child.id) {
      setEditingHostedChildId(null);
      return;
    }
    setEditingHostedChildId(child.id);
    setEditHostedChildForm({
      title: child.title || '',
      description: child.description || '',
      startLocal: formatDateTimeLocalValue(child.startAtMs || child.startDate),
      endLocal: formatDateTimeLocalValue(child.endAtMs || child.endDate),
      pointsReward: Number(child.pointsReward) || 25,
      eligibilityRequirements: child.eligibilityRequirements || '',
      eligibleCategories:
        Array.isArray(child.eligibleCategories) && child.eligibleCategories.length > 0
          ? child.eligibleCategories
          : [...MEMBERSHIP_CATEGORIES],
      peerReviewEnabled: child.peerReviewEnabled === true,
      status: child.status || 'ACTIVE',
    });
  };

  const handleSaveHostedChildEdit = async (challengeId: string) => {
    const startIso = parseDateTimeLocalToIso(editHostedChildForm.startLocal);
    const endIso = parseDateTimeLocalToIso(editHostedChildForm.endLocal);
    if (!startIso || !endIso || Date.parse(endIso) <= Date.parse(startIso)) {
      showMsg('error', 'Expiration date/time must be strictly after start date/time.');
      return;
    }
    setIsSavingHostedChild(true);
    try {
      const res = await api.updateHostedMasterChallenge({
        challengeId,
        title: editHostedChildForm.title.trim(),
        description: editHostedChildForm.description.trim(),
        startDate: startIso,
        endDate: endIso,
        pointsReward: Number(editHostedChildForm.pointsReward) || 25,
        eligibilityRequirements: editHostedChildForm.eligibilityRequirements.trim(),
        eligibleCategories: editHostedChildForm.eligibleCategories,
        peerReviewEnabled: editHostedChildForm.peerReviewEnabled,
        status: editHostedChildForm.status,
      });
      if (res?.challenge) {
        await patchChallengeInLocalCache(res.challenge).catch(() => {});
      }
      await markCategoryStale('challenges');
      showMsg('success', 'Hosted challenge updated.');
      setEditingHostedChildId(null);
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to update hosted challenge.');
    } finally {
      setIsSavingHostedChild(false);
    }
  };

  const handleCloseHostedChild = async (challengeId: string, status: 'COMPLETED' | 'INACTIVE') => {
    setIsSavingHostedChild(true);
    try {
      const res = await api.closeHostedMasterChallenge(challengeId, status);
      if (res?.challenge) {
        await patchChallengeInLocalCache(res.challenge).catch(() => {});
      }
      showMsg('success', status === 'COMPLETED' ? 'Hosted challenge closed (rankings preserved).' : 'Hosted challenge paused.');
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to close hosted challenge.');
    } finally {
      setIsSavingHostedChild(false);
    }
  };

  const handleDeleteHostedChild = async (challengeId: string) => {
    if (!confirm('Delete this hosted challenge? Historical approved points already earned remain untouched.')) return;
    setIsSavingHostedChild(true);
    try {
      await api.deleteHostedMasterChallenge(challengeId);
      showMsg('success', 'Hosted challenge deleted.');
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to delete hosted challenge.');
    } finally {
      setIsSavingHostedChild(false);
    }
  };

  const handleOpenEditStandardChallenge = (c: Challenge) => {
    if (editingStandardChallengeId === c.id) {
      setEditingStandardChallengeId(null);
      return;
    }
    setEditingStandardChallengeId(c.id);
    setEditingMasterId(null);
    setExpandedGroupsChallengeId(null);
    setEditStandardForm({
      title: c.title || '',
      description: c.description || '',
      startDate: formatLocalDateInputValue(c.startAtMs || c.startDate),
      pointsReward: Number(c.pointsReward) || 15,
      eligibleCategories:
        Array.isArray(c.eligibleCategories) && c.eligibleCategories.length > 0
          ? c.eligibleCategories
          : [...MEMBERSHIP_CATEGORIES],
      requiredActionsText: (c.requiredActions || []).join('\n'),
      rulesText: (c.rules || []).join('\n'),
      status: c.status || 'ACTIVE',
    });
  };

  const handleSaveStandardChallengeEdit = async (challengeId: string) => {
    if (!editStandardForm.title.trim() || !editStandardForm.description.trim()) {
      showMsg('error', 'Challenge title and description are required.');
      return;
    }
    const pts = Math.round(Number(editStandardForm.pointsReward));
    if (!Number.isFinite(pts) || pts < 1 || pts > 5000) {
      showMsg('error', 'Points per qualifying action must be between 1 and 5000.');
      return;
    }
    setIsSavingStandardEdit(true);
    try {
      const schedule = resolveStandardChallengeSchedule(editStandardForm.startDate);
      const startIso = schedule.startDate;
      const parsedActions = editStandardForm.requiredActionsText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const parsedRules = editStandardForm.rulesText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      await api
        .updateChallenge(challengeId, {
          title: editStandardForm.title.trim(),
          description: editStandardForm.description,
          pointsReward: pts,
          startDate: startIso,
          eligibleCategories: editStandardForm.eligibleCategories,
          eligibilityRequirements: editStandardForm.eligibleCategories.join(', '),
          requiredActions: parsedActions,
          rules: parsedRules,
          status: editStandardForm.status,
        })
        .catch(() => null);

      await updateChallengeDetailsInFirestore(
        challengeId,
        {
          title: editStandardForm.title.trim(),
          description: editStandardForm.description,
          pointsReward: pts,
          startDate: startIso,
          eligibleCategories: editStandardForm.eligibleCategories,
          eligibilityRequirements: editStandardForm.eligibleCategories.join(', '),
          requiredActions: parsedActions,
          rules: parsedRules,
          status: editStandardForm.status,
        },
        user,
        { isTopAdmin: true }
      );
      showMsg(
        'success',
        `Challenge "${editStandardForm.title.trim()}" updated (+${pts} pts). Applies to future submissions only; prior approved points stay preserved.`
      );
      setEditingStandardChallengeId(null);
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to update challenge.');
    } finally {
      setIsSavingStandardEdit(false);
    }
  };

  const handleAddGroupToMasterChallenge = async (challengeId: string) => {
    if (!newGroupDraft.groupName.trim()) {
      showMsg('error', 'Enter a school, organization, or group name.');
      return;
    }
    setSavingGroupActionId(`add_${challengeId}`);
    try {
      await api.addMasterChallengeGroup({
        challengeId,
        groupName: newGroupDraft.groupName.trim(),
        ...(newGroupDraft.secretCode.trim()
          ? { secretCode: newGroupDraft.secretCode.trim().toUpperCase() }
          : {}),
      });
      setNewGroupDraft({ groupName: '', secretCode: '' });
      showMsg('success', 'Participating group added with unique Secret Group ID.');
      await loadGroupsForMasterChallenge(challengeId);
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to add group.');
    } finally {
      setSavingGroupActionId(null);
    }
  };

  const handleSaveGroupEdit = async (challengeId: string, groupId: string) => {
    if (!editGroupValues.groupName.trim() || !editGroupValues.secretCode.trim()) {
      showMsg('error', 'Group name and Secret Group ID cannot be empty.');
      return;
    }
    setSavingGroupActionId(groupId);
    try {
      await api.updateMasterChallengeGroup({
        challengeId,
        groupId,
        groupName: editGroupValues.groupName.trim(),
        secretCode: editGroupValues.secretCode.trim().toUpperCase(),
      });
      setEditingGroupId(null);
      showMsg('success', 'Group updated.');
      await loadGroupsForMasterChallenge(challengeId);
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to update group.');
    } finally {
      setSavingGroupActionId(null);
    }
  };

  const handleToggleGroupStatus = async (challengeId: string, group: MasterChallengeGroup) => {
    const nextStatus = group.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    setSavingGroupActionId(group.id);
    try {
      await api.toggleMasterChallengeGroupStatus(challengeId, group.id, nextStatus);
      showMsg('success', `Group "${group.groupName}" ${nextStatus === 'ACTIVE' ? 'activated' : 'deactivated'}.`);
      await loadGroupsForMasterChallenge(challengeId);
      onRefreshData(['challenges']);
    } catch (err: any) {
      showMsg('error', err?.message || 'Failed to update group status.');
    } finally {
      setSavingGroupActionId(null);
    }
  };

  // Prize Handlers
  const handleSavePrize = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prizeForm.title || !prizeForm.value) return;
    try {
      const prizeRes = await api.createPrize(prizeForm).catch(async () => {
        const newPrize: Prize = {
          id: 'prz_' + Date.now(),
          title: prizeForm.title || '',
          description: prizeForm.description || '',
          value: prizeForm.value || '$100 Movement Grant',
          eligibility: prizeForm.eligibility || 'Top verified contributors',
          competitionPeriod: prizeForm.competitionPeriod || 'Current Month',
          status: (prizeForm.status as any) || 'ACTIVE',
          createdAt: new Date().toISOString(),
          createdBy: user?.id || 'admin',
        };
        await savePrizeToFirestore(newPrize);
        return { prize: newPrize };
      });
      if (prizeRes?.prize) {
        await patchPrizeInLocalCache(prizeRes.prize).catch(() => {});
      }
      showMsg('success', 'Prize declared and published.');
      setShowPrizeForm(false);
      setPrizeForm({
        title: '',
        description: '',
        value: '$100 Movement Grant',
        eligibility: 'Top verified contributors',
        competitionPeriod: 'Current Month',
        status: 'ACTIVE',
      });
      onRefreshData(['prizes']);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to save prize.');
    }
  };

  const handleDeletePrize = async (id: string) => {
    if (!confirm('Are you sure you want to remove this prize?')) return;
    try {
      await api.deletePrize(id).catch(async () => {
        await deletePrizeFromFirestore(id);
      });
      await removePrizeFromLocalCache(id).catch(() => {});
      showMsg('success', 'Prize removed.');
      onRefreshData(['prizes']);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to remove prize.');
    }
  };

  // Admin Management Handlers
  const handleAddAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = newAdminEmail.trim().toLowerCase();
    if (!cleanEmail) return;

    if (!user) {
      showMsg('error', 'You must be signed in as Top Admin to appoint administrators.');
      return;
    }

    try {
      let successMessage = `Admin appointed for ${cleanEmail}.`;
      let addedInBackend = false;

      // 1. Try backend API first (if backend server is active)
      try {
        const res = await api.addAdmin(cleanEmail);
        if (res?.message) successMessage = res.message;
        addedInBackend = true;
      } catch (apiErr: any) {
        console.warn('[TopAdminPanel] Backend API note, persisting directly to Firestore:', apiErr?.message);
      }

      // 2. Always persist directly to Firestore (guarantees seamless operation on static hosts, Vercel, and Cloud Run)
      try {
        const fsRes = await addAdminInFirestore(cleanEmail, {
          id: user.id || user.firebaseUid || cleanEmail,
          email: user.email || 'enochalayande8@gmail.com',
        });
        if (fsRes?.message && !addedInBackend) {
          successMessage = fsRes.message;
        }
      } catch (fsErr: any) {
        if (!addedInBackend) {
          throw fsErr;
        }
      }

      void api.syncAdminCustomClaim({ email: cleanEmail }).catch(() => {});

      showMsg('success', successMessage);
      setNewAdminEmail('');
      const freshAdmins = await fetchAdminsFromFirestore(true).catch(() => []);
      if (freshAdmins.length > 0) setAdmins(freshAdmins);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to appoint admin.');
    }
  };

  const handleToggleAdminStatus = async (admin: AdminUserRecord) => {
    if (admin.role === 'TOP_ADMIN') {
      showMsg('error', 'The Top Admin authority cannot be suspended or demoted.');
      return;
    }
    const newStatus = admin.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    try {
      let updatedInBackend = false;
      try {
        await api.setAdminStatus(admin.adminId, newStatus);
        updatedInBackend = true;
      } catch (apiErr) {
        console.warn('[TopAdminPanel] Backend setAdminStatus note, updating in Firestore:', apiErr);
      }

      try {
        await setAdminStatusInFirestore(admin, newStatus);
      } catch (fsErr) {
        if (!updatedInBackend) throw fsErr;
      }

      void api
        .syncAdminCustomClaim({ uid: admin.userId, email: admin.email })
        .catch(() => {});

      showMsg('success', `Admin status changed to ${newStatus}.`);
      const freshAdmins = await fetchAdminsFromFirestore(true).catch(() => []);
      if (freshAdmins.length > 0) setAdmins(freshAdmins);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to toggle admin status.');
    }
  };

  const handleRemoveAdmin = async (admin: AdminUserRecord) => {
    if (admin.role === 'TOP_ADMIN') {
      showMsg('error', 'Top Admin cannot be removed.');
      return;
    }
    if (!confirm(`Revoke all administrative access from ${admin.email}?`)) return;
    try {
      let removedInBackend = false;
      try {
        await api.removeAdmin(admin.adminId);
        removedInBackend = true;
      } catch (apiErr) {
        console.warn('[TopAdminPanel] Backend removeAdmin note, removing from Firestore:', apiErr);
      }

      try {
        await removeAdminFromFirestore(admin);
      } catch (fsErr) {
        if (!removedInBackend) throw fsErr;
      }

      void api
        .syncAdminCustomClaim({ uid: admin.userId, email: admin.email })
        .catch(() => {});

      showMsg('success', 'Admin access revoked.');
      const freshAdmins = await fetchAdminsFromFirestore(true).catch(() => []);
      if (freshAdmins.length > 0) setAdmins(freshAdmins);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to revoke admin.');
    }
  };

  // Impact Settings Handler
  const handleSaveImpactSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!impactSettings) return;
    const normalizedSettings: ImpactSettings = normalizeImpactSettings({
      ...impactSettings,
      bagsInOneReusable: 1,
    });
    setImpactSettings(normalizedSettings);
    try {
      await api.updateImpactSettings(normalizedSettings).catch(async (err) => {
        console.warn('Backend updateImpactSettings unavailable, saving to Firestore:', err);
      });
      await saveSettingToFirestore('impactSettings', normalizedSettings);
      await Promise.all([
        reconcileAndRecoverUsersInFirestore({
          isTopAdmin: true,
          impactSettingsOverride: normalizedSettings,
          recalculateSubmissions: true,
        }).catch(() => null),
        invalidateCachedCategory('publicUserProfiles').catch(() => {}),
        invalidateCachedCategory('registeredUsers').catch(() => {}),
        invalidateCachedCategory('systemStats').catch(() => {}),
        invalidateCachedCategory('adminSubmissions').catch(() => {}),
        invalidateCachedCategory('rankings').catch(() => {}),
      ]);
      showMsg('success', 'Impact calculation settings updated. All verified figures recalculated.');
      await loadAllAdminData();
      onRefreshData();
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to update impact settings.');
    }
  };

  // Organization Profile & Logo Handlers
  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.match(/^image\/(png|jpeg|jpg|webp|svg\+xml|gif)$/i)) {
      setLogoUploadError('Please select a valid image file (PNG, JPEG, WEBP, or SVG).');
      return;
    }

    if (file.size > 15 * 1024 * 1024) {
      setLogoUploadError('Image file size must be less than 15MB.');
      return;
    }

    setLogoUploadError(null);
    try {
      // Compress logo to crisp high-DPI 384x384 (under 40KB for instant loading & 100% reliable Firestore persistence)
      const compressedDataUrl = await compressImageToDataUrl(file, 384, 0.9);
      setLogoPreview(compressedDataUrl);
    } catch (err: any) {
      console.warn('Canvas logo compression fallback:', err);
      const reader = new FileReader();
      reader.onload = (uploadEvent) => {
        const result = uploadEvent.target?.result as string;
        setLogoPreview(result);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleDiscardLogoPreview = () => {
    setLogoPreview(null);
    setLogoUploadError(null);
  };

  const handleResetToDefaultLogo = () => {
    setLogoPreview(null);
    setLogoUploadError(null);
    if (orgProfile) {
      setOrgProfile({
        ...orgProfile,
        logoUrl: '/InShot_20260917_104142121.png',
        logoPublicId: '',
      });
    }
  };

  const handleSaveOrgProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orgProfile) return;
    setIsLoading(true);
    setLogoUploadError(null);

    try {
      let finalLogoUrl = orgProfile.logoUrl || '/InShot_20260917_104142121.png';
      let finalLogoPublicId = orgProfile.logoPublicId || '';

      // Upload newly selected logo strictly to Cloudinary (never store inline base64 in Firestore)
      if (logoPreview && logoPreview.startsWith('data:image/')) {
        setIsUploadingLogo(true);
        try {
          try {
            const fastRes = await api.uploadMediaFast(dataUrlToBlob(logoPreview), {
              resourceType: 'image',
              folderType: 'brand',
            });
            finalLogoUrl = fastRes.url;
            finalLogoPublicId = fastRes.cloudinaryPublicId || '';
          } catch {
            const uploadRes = await api.uploadOrgLogo(logoPreview);
            if (!uploadRes?.logoUrl) {
              throw new Error('Cloudinary logo upload did not return a URL.');
            }
            finalLogoUrl = uploadRes.logoUrl;
            finalLogoPublicId = uploadRes.cloudinaryPublicId || '';
          }
        } catch (uploadErr: any) {
          setLogoUploadError(uploadErr?.message || 'Failed to upload logo to Cloudinary. Please try again.');
          setIsUploadingLogo(false);
          setIsLoading(false);
          return;
        } finally {
          setIsUploadingLogo(false);
        }
      } else if (logoPreview && (logoPreview.startsWith('http://') || logoPreview.startsWith('https://') || logoPreview.startsWith('/'))) {
        finalLogoUrl = logoPreview;
      }

      const updatedProfile: OrganizationProfile = {
        ...orgProfile,
        logoUrl: finalLogoUrl,
        logoPublicId: finalLogoPublicId,
      };

      let savedProfile = updatedProfile;
      try {
        const res = await api.updateOrgProfile(updatedProfile);
        if (res && res.profile) savedProfile = res.profile;
      } catch (apiErr) {
        console.warn('Backend updateOrgProfile note, persisting to Firestore:', apiErr);
      }
      setOrgProfile(savedProfile);
      setLogoPreview(null);

      // Persist to Firestore settings collection as well
      await saveOrgProfileToFirestore(savedProfile);

      showMsg('success', 'Organization profile and brand identity updated successfully.');
      onRefreshData(['orgProfile']);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to update organization profile.');
    } finally {
      setIsLoading(false);
    }
  };

  // Payment Settings Handler
  const handleSavePaymentSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentSettings) return;
    try {
      await api.updateAdminPaymentSettings(paymentSettings).catch(async (err) => {
        console.warn('Backend updateAdminPaymentSettings unavailable, saving to Firestore:', err);
      });
      await saveSettingToFirestore('paymentSettings', paymentSettings);
      showMsg('success', 'Banking and payment settings updated.');
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to update payment settings.');
    }
  };

  const getFixedSubmissionPoints = (sub?: ProofSubmission | null): number => {
    if (!sub) return Number(impactSettings?.pointsPerApprovedAction) || 10;
    const isChallengeSub = sub.submissionCategory === 'CHALLENGE' || Boolean(sub.challengeId);
    if (isChallengeSub) {
      return Number(sub.originalChallengePoints ?? 15);
    }
    return Number(impactSettings?.pointsPerApprovedAction) || 10;
  };

  const handleProcessQuickReview = async (
    subId: string,
    action: 'APPROVED' | 'REJECTED',
    note?: string,
    isOverride = false
  ) => {
    setIsProcessingReview(true);
    try {
      const targetSub = submissions.find((s) => s.id === subId);
      const fixedAward = getFixedSubmissionPoints(targetSub);
      const finalPoints = action === 'APPROVED' ? fixedAward : 0;
      const finalNote =
        note ||
        (action === 'APPROVED'
          ? 'Verified evidence of reusable bag usage.'
          : 'Evidence photo is unclear or does not meet verification criteria.');
      const shouldOverride = isOverride || Boolean(targetSub?.peerReviewEnabled);

      // 1. Update in Firestore directly (enforces fixed challenge points & reversal ledger)
      const fsRes = await reviewSubmissionInFirestore(
        subId,
        {
          status: action,
          reviewNote: finalNote,
          customPoints: finalPoints,
          isOverride: shouldOverride,
        },
        user,
        targetSub
      ).catch((fsErr) => {
        console.warn('Firestore review direct note:', fsErr);
        return null;
      });

      // 2. Update via API
      if (shouldOverride) {
        await api
          .overrideSubmission(subId, { status: action, reviewNote: finalNote })
          .catch(() => {});
      } else {
        await api
          .reviewSubmission(subId, { status: action, reviewNote: finalNote })
          .catch(() => {});
      }

      const updatedSub = fsRes?.submission;
      setSubmissions((prev) =>
        prev.map((s) =>
          s.id === subId
            ? updatedSub || {
                ...s,
                status: action,
                reviewNote: finalNote,
                pointsAwarded: finalPoints,
                reviewedAt: new Date().toISOString(),
                reviewedBy: user?.id || 'admin',
                reviewerEmail: user?.email || 'admin@movement.org',
              }
            : s
        )
      );

      showMsg('success', fsRes?.message || `Submission marked as ${action}.`);
      setReviewingSubId(null);
      onRefreshData(['rankings', 'systemStats']);
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to review submission.');
    } finally {
      setIsProcessingReview(false);
    }
  };

  const handleOpenOverrideModal = (sub: ProofSubmission, initialDecision?: 'APPROVED' | 'REJECTED') => {
    const resolvedDecision = initialDecision || (sub.status === 'APPROVED' ? 'REJECTED' : 'APPROVED');
    setOverrideModalSub(sub);
    setOverrideStatus(resolvedDecision);
    setOverrideNote(
      resolvedDecision === 'REJECTED'
        ? 'Top Admin override: submission invalidated upon inspection.'
        : 'Top Admin override: verified submission meets challenge rules.'
    );
  };

  const handleConfirmOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!overrideModalSub) return;
    if (!overrideNote.trim()) {
      showMsg('error', 'An explanation note is required when overriding a submission.');
      return;
    }
    setIsProcessingOverride(true);
    try {
      await handleProcessQuickReview(
        overrideModalSub.id,
        overrideStatus,
        overrideNote.trim(),
        true
      );
      setOverrideModalSub(null);
    } finally {
      setIsProcessingOverride(false);
    }
  };

  if (!isTopAdmin) {
    return (
      <div className="py-12">
        <EmptyState
          icon={ShieldAlert}
          title="TOP_ADMIN Clearance Required"
          description="Access to the Top Admin Control Panel is strictly restricted to the verified organization owner holding the TOP_ADMIN role."
        />
      </div>
    );
  }

  const navTabs = [
    { id: 'stats', label: 'System Stats', icon: ShieldAlert },
    { id: 'submissions', label: 'User Submissions', icon: CheckCircle },
    { id: 'challenges', label: 'Challenges', icon: Award },
    { id: 'prizes', label: 'Prizes & Rewards', icon: Trophy },
    { id: 'admins', label: 'Administrators', icon: Users },
    { id: 'impact', label: 'Impact Formulas', icon: Settings },
    { id: 'organization', label: 'Org Profile', icon: Building },
    { id: 'payment', label: 'Banking & Payments', icon: CreditCard },
    { id: 'users', label: 'Member Roster', icon: UserCheck },
    { id: 'audit', label: 'Audit Trail', icon: History },
    { id: 'health', label: 'System Health', icon: Activity },
  ];

  return (
    <div className="space-y-4 sm:space-y-5 animate-fadeIn max-w-7xl mx-auto">
      {/* Top Banner - Compact */}
      <div className="rounded-2xl bg-gradient-to-r from-[#2C1810] to-[#1F140E] p-4 sm:p-5 md:p-6 text-[#FDFBF7] border border-[#D4AF37] shadow-md flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#D4AF37]/20 text-[#D4AF37] text-[11px] font-bold uppercase tracking-wider mb-1.5 border border-[#D4AF37]/40">
            <Lock className="w-3 h-3" />
            <span>Top Admin Control Panel • Owner Authorization</span>
          </div>
          <h1 className="text-xl md:text-2xl font-black tracking-tight text-white font-sans">
            Awareness Global Movement Governance
          </h1>
          <p className="text-[11px] text-[#D7CCC8] mt-0.5">
            Authenticated as: <strong className="text-white">{user?.email}</strong> (Role: TOP_ADMIN)
          </p>
        </div>

        <button
          onClick={() => void loadAllAdminData(true)}
          disabled={isLoading}
          className="self-start md:self-auto px-3.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold text-[#FDFBF7] border border-white/20 flex items-center gap-2 transition-all cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Refresh Records</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`p-4 rounded-xl text-xs font-semibold flex items-center gap-2.5 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border border-emerald-200 text-emerald-800'
              : 'bg-red-50 border border-red-200 text-red-700'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Navigation Sub-Tabs */}
      <div className="flex items-center gap-1 overflow-x-auto pb-2 border-b border-[#2C1810]/10">
        {navTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 whitespace-nowrap transition-all cursor-pointer ${
                isActive
                  ? 'bg-[#2C1810] text-[#D4AF37] border border-[#D4AF37]/50 shadow-2xs'
                  : 'text-[#5D4037] hover:bg-[#2C1810]/5'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: System Overview & Stats */}
      {activeTab === 'stats' && (
        <div className="space-y-6">
          {/* Peer Review Reminder Card (Top Admin Dashboard) */}
          {(() => {
            const peerNeedVotesCount = submissions.filter(
              (s) =>
                s.peerReviewEnabled &&
                (s.peerReviewCompletedCount || 0) < 5 &&
                s.peerReviewStatus !== 'OVERRIDDEN'
            ).length;
            const peerHeldCount = submissions.filter(
              (s) => s.pointsEntitlementStatus === 'PENDING_OBLIGATION'
            ).length;

            if (
              peerNeedVotesCount === 0 &&
              peerHeldCount === 0 &&
              pendingPeerReviewsCount === 0
            ) {
              return null;
            }

            return (
              <div className="p-4 rounded-2xl bg-[#FDFBF7] border border-[#D4AF37] shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-[#D4AF37]/20 text-[#8b6508] flex items-center justify-center shrink-0">
                    <Scale className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-xs sm:text-sm font-extrabold text-[#2C1810]">
                        Peer Review Reminders
                      </h3>
                      {pendingPeerReviewsCount > 0 && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-[#D4AF37] text-[#2C1810]">
                          {pendingPeerReviewsCount} waiting in queue
                        </span>
                      )}
                      {peerNeedVotesCount > 0 && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-200">
                          {peerNeedVotesCount} need peer votes (&lt;5)
                        </span>
                      )}
                      {peerHeldCount > 0 && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-50 text-sky-800 border border-sky-200">
                          {peerHeldCount} held for 5-review obligation
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-[#795548] mt-0.5">
                      Peer-review submissions are awaiting participant votes or Top Admin inspection &amp; override.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab('submissions');
                      setSubmissionFilter('PEER_REVIEW');
                    }}
                    className="px-3 py-1.5 rounded-xl bg-white border border-[#2C1810]/15 hover:border-[#D4AF37] text-xs font-bold text-[#2C1810] cursor-pointer transition-colors"
                  >
                    Inspect Peer Submissions
                  </button>
                  {onNavigateToPeerReview && (
                    <button
                      type="button"
                      onClick={onNavigateToPeerReview}
                      className="px-3.5 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] hover:bg-[#3E2723] text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <span>Open Peer Queue</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {/* Header Action Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white p-4 rounded-2xl border border-[#2C1810]/10 shadow-2xs">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-bold text-[#2C1810]">Authoritative System Intelligence</h2>
                {statsMeta && (
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                      statsMeta.source === 'live' && statsMeta.availability === 'fresh'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : statsMeta.availability === 'offline'
                        ? 'bg-amber-50 text-amber-800 border-amber-200'
                        : 'bg-stone-100 text-[#5D4037] border-[#2C1810]/15'
                    }`}
                  >
                    {statsMeta.source === 'live' && statsMeta.availability === 'fresh'
                      ? 'Live Snapshot'
                      : `Cached Snapshot (${statsMeta.availability})`}
                  </span>
                )}
              </div>
              <p className="text-xs text-[#795548]">
                Real-time aggregated metrics computed from verified Google Cloud Firestore collections and review submissions.
                {statsMeta?.lastUpdatedAt && Date.parse(statsMeta.lastUpdatedAt) > 0 && (
                  <span className="ml-1 font-semibold text-[#2C1810]">
                    Last updated {new Date(statsMeta.lastUpdatedAt).toLocaleString()}.
                  </span>
                )}
              </p>
              {statsMeta?.errorReason && statsMeta.source === 'cache' && (
                <p className="text-[11px] font-semibold text-amber-700">{statsMeta.errorReason}</p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
              <button
                type="button"
                onClick={() => void handleRestoreSystemAndRoster()}
                disabled={isRestoringSystem || isRestoringRankings || isRecoveringUsers}
                className="px-3.5 py-2 rounded-xl bg-[#D4AF37] text-[#2C1810] hover:bg-[#c9a32f] text-xs font-bold flex items-center gap-2 transition-all cursor-pointer shadow-2xs disabled:opacity-50"
              >
                <RotateCcw className={`w-3.5 h-3.5 ${isRestoringSystem ? 'animate-spin' : ''}`} />
                <span>{isRestoringSystem ? 'Restoring System Info...' : 'Restore System Info'}</span>
              </button>
              <button
                type="button"
                onClick={() => void loadAllAdminData(true)}
                disabled={isLoading || isRestoringSystem}
                className="px-3.5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] hover:bg-[#3E2723] text-xs font-bold flex items-center gap-2 transition-all cursor-pointer shadow-2xs disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                <span>Recalculate &amp; Sync Stats</span>
              </button>
            </div>
          </div>

          {/* Core Metrics 4-Card Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl p-5 bg-white border border-[#2C1810]/10 shadow-xs flex flex-col justify-between">
              <div>
                <span className="text-[11px] font-bold text-[#8D6E63] uppercase tracking-wider block mb-1">
                  Registered Members
                </span>
                <span className="text-3xl font-black text-[#2C1810]">
                  {stats?.registeredUsersCount || 0}
                </span>
              </div>
              <span className="text-[11px] text-[#795548] block mt-2 border-t border-[#2C1810]/5 pt-2">
                Real authenticated accounts
              </span>
            </div>

            <div className="rounded-2xl p-5 bg-white border border-[#2C1810]/10 shadow-xs flex flex-col justify-between">
              <div>
                <span className="text-[11px] font-bold text-[#8D6E63] uppercase tracking-wider block mb-1">
                  Verified Actions
                </span>
                <span className="text-3xl font-black text-[#2C1810]">
                  {stats?.totalVerifiedActions || 0}
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px] text-[#795548] mt-2 border-t border-[#2C1810]/5 pt-2">
                <span>{stats?.pendingSubmissionsCount || 0} pending review</span>
                {stats && stats.pendingSubmissionsCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('submissions')}
                    className="text-[#D4AF37] hover:underline font-bold cursor-pointer"
                  >
                    Review →
                  </button>
                )}
              </div>
            </div>

            <div className="rounded-2xl p-5 bg-white border border-[#2C1810]/10 shadow-xs flex flex-col justify-between">
              <div>
                <span className="text-[11px] font-bold text-[#8D6E63] uppercase tracking-wider block mb-1">
                  Bags Avoided
                </span>
                <span className="text-3xl font-black text-[#2C1810]">
                  {stats?.totalVerifiedBagsAvoided || 0}
                </span>
              </div>
              <span className="text-[11px] text-[#795548] block mt-2 border-t border-[#2C1810]/5 pt-2">
                Single-use plastics prevented
              </span>
            </div>

            <div className="rounded-2xl p-5 bg-[#2C1810] text-[#FDFBF7] border border-[#D4AF37]/50 shadow-xs flex flex-col justify-between">
              <div>
                <span className="text-[11px] font-bold text-[#D4AF37] uppercase tracking-wider block mb-1">
                  Global CO₂e Avoided
                </span>
                <span className="text-2xl font-black text-white">
                  {formatSingleCo2eKg(stats?.totalCo2eAvoidedKgMax)}
                </span>
              </div>
              <span className="text-[11px] text-[#D7CCC8] block mt-2 border-t border-white/10 pt-2">
                Official verified offset (max)
              </span>
            </div>
          </div>

          {/* Verification Pipeline & Environmental Breakdown */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Pipeline Health */}
            <div className="rounded-2xl p-6 bg-white border border-[#2C1810]/10 shadow-xs space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-[#2C1810] uppercase tracking-wider flex items-center gap-2">
                  <CheckCircle className="w-4 h-4 text-emerald-600" />
                  <span>Submission Pipeline Desk</span>
                </h3>
                <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-[#2C1810]/5 text-[#5D4037]">
                  {submissions.length} Total Uploads
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
                  <span className="text-[10px] uppercase font-bold text-amber-800 block">Pending</span>
                  <span className="text-xl font-black text-amber-900 mt-0.5 block">
                    {stats?.pendingSubmissionsCount || 0}
                  </span>
                </div>
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
                  <span className="text-[10px] uppercase font-bold text-emerald-800 block">Approved</span>
                  <span className="text-xl font-black text-emerald-900 mt-0.5 block">
                    {stats?.approvedSubmissionsCount || 0}
                  </span>
                </div>
                <div className="p-3 rounded-xl bg-red-50 border border-red-200">
                  <span className="text-[10px] uppercase font-bold text-red-800 block">Rejected</span>
                  <span className="text-xl font-black text-red-900 mt-0.5 block">
                    {stats?.rejectedSubmissionsCount || 0}
                  </span>
                </div>
              </div>

              {/* Progress Visualizer */}
              <div>
                <div className="flex items-center justify-between text-[11px] text-[#795548] mb-1.5 font-medium">
                  <span>Verification Rate</span>
                  <span>
                    {stats && (stats.approvedSubmissionsCount + stats.rejectedSubmissionsCount > 0)
                      ? `${Math.round(
                          (stats.approvedSubmissionsCount /
                            (stats.approvedSubmissionsCount + stats.rejectedSubmissionsCount)) *
                            100
                        )}% approved`
                      : 'Baseline zero'}
                  </span>
                </div>
                <div className="w-full h-2 rounded-full bg-[#2C1810]/10 overflow-hidden flex">
                  <div
                    className="h-full bg-emerald-500 transition-all duration-500"
                    style={{
                      width: `${
                        submissions.length > 0
                          ? ((stats?.approvedSubmissionsCount || 0) / submissions.length) * 100
                          : 0
                      }%`,
                    }}
                  />
                  <div
                    className="h-full bg-amber-400 transition-all duration-500"
                    style={{
                      width: `${
                        submissions.length > 0
                          ? ((stats?.pendingSubmissionsCount || 0) / submissions.length) * 100
                          : 0
                      }%`,
                    }}
                  />
                  <div
                    className="h-full bg-red-400 transition-all duration-500"
                    style={{
                      width: `${
                        submissions.length > 0
                          ? ((stats?.rejectedSubmissionsCount || 0) / submissions.length) * 100
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>

              <div className="pt-1 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setActiveTab('submissions')}
                  className="text-xs font-bold text-[#2C1810] hover:text-[#D4AF37] flex items-center gap-1 cursor-pointer"
                >
                  <span>Open Full Submissions Review Desk</span>
                  <span>→</span>
                </button>
              </div>
            </div>

            {/* Environmental Impact Invariants */}
            <div className="rounded-2xl p-6 bg-white border border-[#2C1810]/10 shadow-xs space-y-4">
              <h3 className="text-sm font-bold text-[#2C1810] uppercase tracking-wider flex items-center gap-2">
                <Award className="w-4 h-4 text-[#D4AF37]" />
                <span>Environmental Carbon Calculations</span>
              </h3>

              <div className="space-y-2.5 text-xs text-[#5D4037]">
                <div className="flex items-center justify-between p-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/5">
                  <span className="font-medium text-[#795548]">Conservative Carbon Bound (Min):</span>
                  <span className="font-bold text-[#2C1810]">
                    {formatSingleCo2eKg(stats?.totalCo2eAvoidedKgMin)} CO₂e
                  </span>
                </div>
                <div className="flex items-center justify-between p-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/5">
                  <span className="font-medium text-[#795548]">Comprehensive Carbon Bound (Max):</span>
                  <span className="font-bold text-[#2C1810]">
                    {formatSingleCo2eKg(stats?.totalCo2eAvoidedKgMax)} CO₂e
                  </span>
                </div>
                <div className="flex items-center justify-between p-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/5">
                  <span className="font-medium text-[#795548]">Estimated Plastic Mass Diverted:</span>
                  <span className="font-bold text-[#2C1810]">
                    {(((stats?.totalVerifiedBagsAvoided || 0) * 5.5) / 1000).toFixed(2)} kg of polyethylene
                  </span>
                </div>
              </div>

              <div className="pt-1 text-[11px] text-[#8D6E63] leading-relaxed">
                Calculations strictly follow verified scientific impact ranges (
                {impactSettings?.co2eMinGramsPerBag ?? 15}g–{impactSettings?.co2eMaxGramsPerBag ?? 33}g CO₂e avoided per single-use grocery bag replaced).
              </div>
            </div>
          </div>

          {/* Program Engagement & Cloud Infrastructure Health */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="rounded-2xl p-5 bg-white border border-[#2C1810]/10 shadow-xs">
              <span className="text-[11px] font-bold text-[#8D6E63] uppercase tracking-wider block mb-1">
                Active Challenges
              </span>
              <span className="text-2xl font-black text-[#2C1810]">
                {stats?.activeChallengesCount || 0}
              </span>
              <span className="text-[11px] text-[#795548] block mt-1">Community campaigns live</span>
            </div>

            <div className="rounded-2xl p-5 bg-white border border-[#2C1810]/10 shadow-xs">
              <span className="text-[11px] font-bold text-[#8D6E63] uppercase tracking-wider block mb-1">
                Active Prize Grants
              </span>
              <span className="text-2xl font-black text-[#2C1810]">
                {stats?.activePrizesCount || 0}
              </span>
              <span className="text-[11px] text-[#795548] block mt-1">Incentive rewards active</span>
            </div>

            <div className="rounded-2xl p-5 bg-white border border-[#2C1810]/10 shadow-xs">
              <span className="text-[11px] font-bold text-[#8D6E63] uppercase tracking-wider block mb-1">
                Appointed Admins
              </span>
              <span className="text-2xl font-black text-[#2C1810]">
                {admins.length}
              </span>
              <span className="text-[11px] text-[#795548] block mt-1">Authorized reviewers</span>
            </div>
          </div>

          {/* System Integrity & Deployment Notice */}
          <div className="rounded-2xl p-6 bg-white border border-[#2C1810]/10 space-y-3">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
              <h3 className="text-xs font-bold text-[#2C1810] uppercase tracking-wider">
                Cloud Database & Multi-Platform Runtime Integrity
              </h3>
            </div>
            <p className="text-xs text-[#5D4037] leading-relaxed">
              System stats are authoritatively computed and synchronized with Google Cloud Firestore database. The platform maintains resilience across static hosting (Vercel), web browsers, and Android downloadable APK webviews with active safe-storage replication.
            </p>
          </div>
        </div>
      )}

      {/* Tab: User Submissions Management */}
      {activeTab === 'submissions' && (
        <div className="space-y-6">
          {/* Header & Cloudinary Status Banner */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-xl font-bold text-[#2C1810]">All Member Proof Submissions</h2>
              <p className="text-xs text-[#795548]">
                Real-time review desk for all photographic evidence uploaded across the movement.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs font-semibold shadow-2xs">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                <span>Cloud Media Storage: Active</span>
              </span>
              <button
                type="button"
                onClick={() => void loadAllAdminData(false)}
                disabled={isLoading}
                className="px-3 py-1.5 rounded-xl bg-white border border-[#2C1810]/15 hover:bg-[#FDFBF7] text-xs font-bold text-[#2C1810] flex items-center gap-1 shadow-2xs cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>
          </div>

          {/* Status Metrics Bar */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <button
              type="button"
              onClick={() => setSubmissionFilter('ALL')}
              className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer ${
                submissionFilter === 'ALL'
                  ? 'bg-[#2C1810] text-[#D4AF37] border-[#D4AF37]'
                  : 'bg-white text-[#2C1810] border-[#2C1810]/10 hover:border-[#2C1810]/30'
              }`}
            >
              <span className="text-[11px] font-bold block uppercase tracking-wider">Total Submissions</span>
              <span className="text-2xl font-black mt-0.5 block">{submissions.length}</span>
            </button>

            <button
              type="button"
              onClick={() => setSubmissionFilter('PENDING')}
              className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer ${
                submissionFilter === 'PENDING'
                  ? 'bg-amber-800 text-amber-100 border-amber-500'
                  : 'bg-amber-50/70 text-amber-900 border-amber-200 hover:border-amber-400'
              }`}
            >
              <span className="text-[11px] font-bold block uppercase tracking-wider">Pending Review</span>
              <span className="text-2xl font-black mt-0.5 block">
                {submissions.filter((s) => s.status === 'PENDING').length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setSubmissionFilter('PEER_REVIEW')}
              className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer ${
                submissionFilter === 'PEER_REVIEW'
                  ? 'bg-sky-800 text-sky-100 border-sky-500'
                  : 'bg-sky-50/70 text-sky-900 border-sky-200 hover:border-sky-400'
              }`}
            >
              <span className="text-[11px] font-bold block uppercase tracking-wider">Peer Review</span>
              <span className="text-2xl font-black mt-0.5 block">
                {submissions.filter((s) => Boolean(s.peerReviewEnabled)).length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setSubmissionFilter('APPROVED')}
              className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer ${
                submissionFilter === 'APPROVED'
                  ? 'bg-emerald-800 text-emerald-100 border-emerald-500'
                  : 'bg-emerald-50/70 text-emerald-900 border-emerald-200 hover:border-emerald-400'
              }`}
            >
              <span className="text-[11px] font-bold block uppercase tracking-wider">Approved Proofs</span>
              <span className="text-2xl font-black mt-0.5 block">
                {submissions.filter((s) => s.status === 'APPROVED').length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setSubmissionFilter('REJECTED')}
              className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer ${
                submissionFilter === 'REJECTED'
                  ? 'bg-rose-800 text-rose-100 border-rose-500'
                  : 'bg-rose-50/70 text-rose-900 border-rose-200 hover:border-rose-400'
              }`}
            >
              <span className="text-[11px] font-bold block uppercase tracking-wider">Rejected Proofs</span>
              <span className="text-2xl font-black mt-0.5 block">
                {submissions.filter((s) => s.status === 'REJECTED').length}
              </span>
            </button>
          </div>

          {/* Separated Submitter (6h/12h) & Reviewer (5-review / 6h wait) Monitoring */}
          <PeerReviewMonitoringPanel
            summary={peerMonitoringSummary}
            activeFilter={submissionFilter}
            onSelectFilter={(fId) => setSubmissionFilter(fId)}
            onInspectSubmission={(sub) => handleOpenOverrideModal(sub)}
          />

          {/* Secondary Monitoring Filter Pills */}
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'UNREVIEWED', label: 'Unreviewed' },
                { id: 'PARTIAL', label: 'Partially Reviewed' },
                { id: 'FULLY_REVIEWED', label: 'Fully Reviewed' },
                { id: '6H_NO_REVIEW', label: SIX_HOUR_NO_REVIEW_LABEL },
                { id: '12H_INSUFFICIENT', label: TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL },
                { id: 'AWAITING_RELEASE', label: 'Points Awaiting Release' },
                { id: 'ESCALATION', label: 'All Escalations' },
                { id: 'INTEGRITY', label: 'Integrity Alerts' },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setSubmissionFilter(m.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                  submissionFilter === m.id
                    ? 'bg-[#2C1810] text-[#D4AF37] border-[#D4AF37]'
                    : 'bg-white text-[#5D4037] border-[#2C1810]/15 hover:border-[#D4AF37]'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          {/* Peer Review Reminder inside Submissions Tab */}
          {(() => {
            const peerNeedVotesCount = submissions.filter(
              (s) =>
                s.peerReviewEnabled &&
                (s.peerReviewCompletedCount || 0) < 5 &&
                s.peerReviewStatus !== 'OVERRIDDEN'
            ).length;
            if (peerNeedVotesCount === 0 && pendingPeerReviewsCount === 0) return null;
            return (
              <div className="p-3.5 rounded-2xl bg-[#FDFBF7] border border-[#D4AF37]/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5 text-xs text-[#2C1810]">
                  <Scale className="w-4 h-4 text-[#D4AF37] shrink-0" />
                  <span>
                    <strong>Peer Review Reminder:</strong>{' '}
                    {peerNeedVotesCount} submission(s) currently need peer votes (&lt;5 reviews)
                    {pendingPeerReviewsCount > 0 ? ` • ${pendingPeerReviewsCount} ready in your peer review queue` : ''}.
                  </span>
                </div>
                {onNavigateToPeerReview && (
                  <button
                    type="button"
                    onClick={onNavigateToPeerReview}
                    className="px-3 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold flex items-center gap-1 self-start sm:self-auto cursor-pointer hover:bg-[#3E2723]"
                  >
                    <span>Review Peer Queue</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            );
          })()}

          {/* Submissions List */}
          {(() => {
            const filtered = submissions.filter((s) => {
              if (submissionFilter === 'ALL') return true;
              if (submissionFilter === 'PEER_REVIEW') return Boolean(s.peerReviewEnabled);
              if (
                submissionFilter === 'PENDING' ||
                submissionFilter === 'APPROVED' ||
                submissionFilter === 'REJECTED'
              ) {
                return s.status === submissionFilter;
              }
              const mon = classifySubmissionMonitoringState(s, serverNowTick);
              if (submissionFilter === 'UNREVIEWED') return mon.bucket === 'UNREVIEWED';
              if (submissionFilter === 'PARTIAL') return mon.bucket === 'PARTIALLY_REVIEWED';
              if (submissionFilter === 'FULLY_REVIEWED') return mon.bucket === 'FULLY_REVIEWED';
              if (submissionFilter === '6H_NO_REVIEW') return mon.isSixHourNoReview;
              if (submissionFilter === '12H_INSUFFICIENT') return mon.isTwelveHourInsufficientReviews;
              if (submissionFilter === 'AWAITING_RELEASE') return mon.pointsAwardingStatus === 'POINTS_AWAITING_RELEASE';
              if (submissionFilter === 'ESCALATION') return mon.requiresAdminIntervention || mon.escalation !== 'NONE';
              if (submissionFilter === 'INTEGRITY') return mon.hasIntegrityFlag;
              return true;
            });

            if (filtered.length === 0) {
              return (
                <EmptyState
                  icon={CheckCircle}
                  title={`No ${submissionFilter !== 'ALL' ? submissionFilter.toLowerCase() : ''} submissions found`}
                  description="When members upload photographic proof of reusable bag usage, they appear immediately here for validation."
                />
              );
            }

            return (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {filtered.map((sub) => {
                  const imgUrl = sub.proofImageUrl || sub.evidenceUrl || '';
                  const isPending = sub.status === 'PENDING';
                  const isApproved = sub.status === 'APPROVED';

                  return (
                    <div
                      key={sub.id}
                      className="bg-white rounded-2xl border border-[#2C1810]/10 overflow-hidden shadow-xs hover:border-[#D4AF37]/50 transition-all flex flex-col"
                    >
                      {/* Photo Thumbnail with Zoom Lightbox Overlay */}
                      <div className="relative h-48 bg-stone-900 overflow-hidden group">
                        {imgUrl ? (
                          <>
                            <img
                              src={imgUrl}
                              alt="Submitted Evidence"
                              loading="lazy"
                              decoding="async"
                              onClick={() => setSelectedModalSubmission(sub)}
                              className="w-full h-full object-cover cursor-zoom-in transition-transform duration-300 group-hover:scale-105"
                            />
                            <button
                              type="button"
                              onClick={() => setSelectedModalSubmission(sub)}
                              className="absolute bottom-2.5 right-2.5 px-3 py-1.5 rounded-xl bg-black/75 hover:bg-black text-white text-xs font-bold flex items-center gap-1.5 backdrop-blur-xs transition-all shadow-md cursor-pointer"
                            >
                              <ExternalLink className="w-3.5 h-3.5 text-[#D4AF37]" />
                              <span>Pop Up Photo</span>
                            </button>
                          </>
                        ) : (
                          <div className="w-full h-full flex flex-col items-center justify-center text-stone-400 gap-1">
                            <ImageIcon className="w-8 h-8 opacity-40" />
                            <span className="text-xs">No image provided</span>
                          </div>
                        )}

                        <div className="absolute top-2.5 left-2.5">
                          <span
                            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold shadow-xs ${
                              isApproved
                                ? 'bg-emerald-600 text-white'
                                : isPending
                                ? 'bg-amber-600 text-white'
                                : 'bg-rose-600 text-white'
                            }`}
                          >
                            {isApproved && <CheckCircle className="w-3 h-3" />}
                            {isPending && <Clock className="w-3 h-3" />}
                            {sub.status === 'REJECTED' && <XCircle className="w-3 h-3" />}
                            <span>{sub.status}</span>
                          </span>
                        </div>
                      </div>

                      {/* Content Card Body */}
                      <div className="p-5 flex-1 flex flex-col justify-between space-y-3">
                        {(() => {
                          const isChallengeSub =
                            sub.submissionCategory === 'CHALLENGE' || Boolean(sub.challengeId);
                          const fixedPts = getFixedSubmissionPoints(sub);
                          const votes = sub.peerReviewVotes || [];
                          const approveVotes = votes.filter((v) => v.decision === 'APPROVE').length;
                          const rejectVotes = votes.filter((v) => v.decision === 'REJECT').length;
                          const mon = classifySubmissionMonitoringState(sub, serverNowTick);

                          return (
                            <>
                              <div className="space-y-2">
                                <div className="flex items-start justify-between gap-2">
                                  <div>
                                    <span className="text-xs font-bold text-[#2C1810] block">
                                      {sub.userName || 'Movement Member'}
                                    </span>
                                    <span className="text-[11px] text-[#8D6E63]">{sub.userEmail}</span>
                                  </div>
                                  <div className="flex flex-col items-end gap-1">
                                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810]/5 text-[#5D4037]">
                                      {isChallengeSub
                                        ? `CHALLENGE • ${fixedPts} pts (Locked)`
                                        : `PERSONAL • ${fixedPts} pts`}
                                    </span>
                                    {sub.challengeTitle && (
                                      <span className="text-[10px] font-semibold text-[#8D6E63]">
                                        {sub.challengeTitle}
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {(mon.escalation !== 'NONE' ||
                                  mon.isSixHourNoReview ||
                                  mon.isTwelveHourInsufficientReviews ||
                                  mon.pointsAwardingStatus === 'POINTS_AWAITING_RELEASE' ||
                                  mon.hasIntegrityFlag ||
                                  (sub.editCount || 0) > 0) && (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {mon.isTwelveHourInsufficientReviews && (
                                      <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-rose-100 text-rose-800 border-rose-300">
                                        <Clock className="w-2.5 h-2.5" />
                                        <span>{TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL} ({mon.elapsedLabel})</span>
                                      </span>
                                    )}
                                    {mon.isSixHourNoReview && (
                                      <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-100 text-amber-900 border-amber-300">
                                        <Clock className="w-2.5 h-2.5" />
                                        <span>{SIX_HOUR_NO_REVIEW_LABEL} ({mon.elapsedLabel})</span>
                                      </span>
                                    )}
                                    {!mon.isSixHourNoReview &&
                                      !mon.isTwelveHourInsufficientReviews &&
                                      mon.escalation !== 'NONE' && (
                                        <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-50 text-amber-900 border-amber-300">
                                          <Clock className="w-2.5 h-2.5" />
                                          <span>{mon.escalationLabel || 'Late 6h'} ({mon.elapsedLabel})</span>
                                        </span>
                                      )}
                                    {mon.pointsAwardingStatus === 'POINTS_AWAITING_RELEASE' && (
                                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200">
                                        Points Awaiting Release
                                      </span>
                                    )}
                                    {mon.hasIntegrityFlag && (
                                      <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200">
                                        <AlertCircle className="w-2.5 h-2.5" />
                                        <span>Integrity Match ({sub.integrityFlag?.similarityPercent || 95}%)</span>
                                      </span>
                                    )}
                                    {(sub.editCount || 0) > 0 && (
                                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-stone-100 text-stone-700 border border-stone-200">
                                        Edited {sub.editCount}x
                                      </span>
                                    )}
                                  </div>
                                )}

                                <p className="text-xs text-[#5D4037] line-clamp-2 bg-[#FDFBF7] p-2.5 rounded-xl border border-[#2C1810]/5">
                                  {sub.description || 'No contextual note provided by submitter.'}
                                </p>

                                {/* Peer Review Summary Box */}
                                {sub.peerReviewEnabled && (
                                  <div className="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200/80 text-[11px] space-y-1">
                                    <div className="flex items-center justify-between font-bold text-[#2C1810]">
                                      <span className="flex items-center gap-1">
                                        <Scale className="w-3.5 h-3.5 text-[#D4AF37]" />
                                        <span>
                                          Peer Review: {votes.length} vote(s) ({approveVotes} Approve /{' '}
                                          {rejectVotes} Reject)
                                        </span>
                                      </span>
                                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-white border border-[#2C1810]/10">
                                        {sub.peerReviewStatus || 'COLLECTING'}
                                      </span>
                                    </div>
                                    {sub.calculatedPeerPoints !== undefined && (
                                      <p className="text-[#5D4037]">
                                        Calculated: <strong>{sub.calculatedPeerPoints} pts</strong>
                                        {sub.pointsEntitlementStatus === 'PENDING_OBLIGATION' &&
                                          ` (Held until 5 reviews completed: ${sub.peerReviewCompletedCount || 0}/5)`}
                                      </p>
                                    )}
                                  </div>
                                )}

                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8D6E63] pt-1">
                                  <span>Submitted: {new Date(sub.submittedAt).toLocaleString()}</span>
                                  <div className="flex items-center gap-2">
                                    {isApproved && (
                                      <span className="font-bold text-emerald-700">
                                        +{sub.pointsAwarded ?? fixedPts} Pts awarded
                                      </span>
                                    )}
                                    {(sub.deductedPoints || 0) > 0 && (
                                      <span className="font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded border border-rose-200">
                                        Reversed: -{sub.deductedPoints} pts
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </div>

                              {/* Inline Review Action Buttons */}
                              <div className="pt-3 border-t border-[#2C1810]/10 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setSelectedModalSubmission(sub)}
                                    className="px-2.5 py-1.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-[#2C1810] text-xs font-bold flex items-center gap-1 cursor-pointer"
                                  >
                                    <ExternalLink className="w-3 h-3 text-[#D4AF37]" />
                                    <span>Photo</span>
                                  </button>
                                  {(sub.peerReviewEnabled || (sub.editHistory && sub.editHistory.length > 0) || (sub.overrideHistory && sub.overrideHistory.length > 0)) && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenOverrideModal(sub)}
                                      className="px-2.5 py-1.5 rounded-xl bg-[#2C1810]/5 hover:bg-[#2C1810]/10 text-[#2C1810] text-xs font-bold flex items-center gap-1 cursor-pointer"
                                    >
                                      <Scale className="w-3 h-3 text-[#D4AF37]" />
                                      <span>Inspect / Override</span>
                                    </button>
                                  )}
                                </div>

                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={isProcessingReview}
                                    onClick={() =>
                                      sub.peerReviewEnabled
                                        ? handleOpenOverrideModal(sub, 'APPROVED')
                                        : handleProcessQuickReview(sub.id, 'APPROVED')
                                    }
                                    className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                                  >
                                    <CheckCircle className="w-3 h-3" />
                                    <span>
                                      {isApproved
                                        ? 'Re-Approve'
                                        : sub.peerReviewEnabled
                                        ? `Override Approve (+${fixedPts})`
                                        : `Approve (+${fixedPts})`}
                                    </span>
                                  </button>

                                  <button
                                    type="button"
                                    disabled={isProcessingReview}
                                    onClick={() =>
                                      sub.peerReviewEnabled
                                        ? handleOpenOverrideModal(sub, 'REJECTED')
                                        : handleProcessQuickReview(sub.id, 'REJECTED')
                                    }
                                    className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                                  >
                                    <XCircle className="w-3 h-3" />
                                    <span>{sub.peerReviewEnabled ? 'Override Reject' : 'Reject'}</span>
                                  </button>
                                </div>
                              </div>
                            </>
                          );
                        })()}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </div>
      )}

      {/* Tab 2: Challenge Management (Standard 7-Day Challenges & Master Challenges with Group IDs) */}
      {activeTab === 'challenges' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-[#2C1810]">Environmental Campaigns &amp; Challenges</h2>
              <p className="text-xs text-[#795548]">
                Create standard 7-day campaigns or institution-scoped Master Challenges with Secret Group IDs. Top Admin controls Peer Review activation.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
              <button
                type="button"
                onClick={() => {
                  setShowChallengeForm(!showChallengeForm);
                  setShowMasterChallengeForm(false);
                }}
                className="px-4 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-all border border-[#D4AF37]/50 flex items-center gap-1.5 cursor-pointer"
              >
                <PlusCircle className="w-4 h-4" />
                <span>{showChallengeForm ? 'Cancel Form' : 'Create Challenge (+)'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMasterChallengeForm(!showMasterChallengeForm);
                  setShowChallengeForm(false);
                }}
                className="px-4 py-2 rounded-xl bg-[#FDFBF7] text-[#2C1810] text-xs font-bold hover:bg-[#F7F4EE] transition-all border border-[#D4AF37] flex items-center gap-1.5 cursor-pointer"
              >
                <KeyRound className="w-4 h-4 text-[#D4AF37]" />
                <span>{showMasterChallengeForm ? 'Cancel Master Form' : 'Create Master Challenge (+)'}</span>
              </button>
            </div>
          </div>

          {showChallengeForm && (
            <form onSubmit={handleSaveChallenge} className="p-6 rounded-2xl bg-[#FDFBF7] border border-[#D4AF37]/50 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-[#2C1810] uppercase">Declare New 7-Day Challenge</h3>
                <span className="text-[11px] font-bold px-2.5 py-1 rounded-lg bg-[#2C1810]/5 text-[#2C1810] flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5 text-[#D4AF37]" />
                  <span>Fixed Duration: 7 Days</span>
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">Title</label>
                  <input
                    type="text"
                    required
                    value={challengeForm.title}
                    onChange={(e) => setChallengeForm({ ...challengeForm, title: e.target.value })}
                    placeholder="e.g. 7 Days. Reusable Bags."
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Points Reward (Fixed)
                  </label>
                  <input
                    type="number"
                    required
                    min={1}
                    value={challengeForm.pointsReward}
                    onChange={(e) =>
                      setChallengeForm({ ...challengeForm, pointsReward: parseInt(e.target.value) || 15 })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">Start Date</label>
                  <input
                    type="date"
                    required
                    value={challengeForm.startDate || ''}
                    onChange={(e) => setChallengeForm({ ...challengeForm, startDate: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                  <span className="text-[10px] text-[#795548] mt-1 block">
                    Auto-expires:{' '}
                    {new Date(
                      computeSevenDayEndDate(challengeForm.startDate || formatLocalDateInputValue())
                    ).toLocaleDateString()}
                  </span>
                </div>
              </div>

              {/* Challenge Eligibility Categories */}
              <div>
                <label className="block text-xs font-bold text-[#2C1810] mb-1.5">
                  Challenge Eligibility (Select Qualifying Membership Categories)
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {MEMBERSHIP_CATEGORIES.map((category) => {
                    const selected = (challengeForm.eligibleCategories || []).includes(category);
                    return (
                      <button
                        key={category}
                        type="button"
                        onClick={() => toggleFormCategory(category)}
                        className={`p-2.5 rounded-xl border text-left flex items-center justify-between text-xs font-bold transition-all cursor-pointer ${
                          selected
                            ? 'bg-white border-[#D4AF37] ring-1 ring-[#D4AF37] text-[#2C1810]'
                            : 'bg-white/60 border-[#2C1810]/15 text-[#795548]'
                        }`}
                      >
                        <MembershipBadgeIcon category={category} showLabel size="sm" />
                        <span
                          className={`w-4 h-4 rounded flex items-center justify-center text-[10px] ${
                            selected ? 'bg-[#2C1810] text-[#D4AF37]' : 'border border-[#2C1810]/25'
                          }`}
                        >
                          {selected ? '✓' : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Top-Admin Exclusive Peer Review Activation Control */}
              <div className="p-3.5 rounded-xl bg-white border border-[#D4AF37]/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <span className="text-xs font-extrabold text-[#2C1810] flex items-center gap-1.5">
                    <Scale className="w-4 h-4 text-[#D4AF37]" />
                    <span>Top Admin Control: Enable Peer Review</span>
                  </span>
                  <p className="text-[11px] text-[#795548] mt-0.5">
                    When ON, participants score via 4–5 peer votes and must review 5 peer submissions to unlock their points.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setChallengeForm((prev) => ({
                      ...prev,
                      peerReviewEnabled: !prev.peerReviewEnabled,
                    }))
                  }
                  className={`px-3.5 py-2 rounded-xl text-xs font-extrabold flex items-center gap-2 transition-all cursor-pointer shrink-0 ${
                    challengeForm.peerReviewEnabled
                      ? 'bg-[#2C1810] text-[#D4AF37] border border-[#D4AF37]'
                      : 'bg-stone-100 text-[#5D4037] border border-[#2C1810]/15'
                  }`}
                >
                  {challengeForm.peerReviewEnabled ? (
                    <>
                      <ToggleRight className="w-4 h-4 text-[#D4AF37]" />
                      <span>Enable Peer Review: ON</span>
                    </>
                  ) : (
                    <>
                      <ToggleLeft className="w-4 h-4" />
                      <span>Enable Peer Review: OFF</span>
                    </>
                  )}
                </button>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#2C1810] mb-1">
                  Description (Preserves headings, paragraphs, numbered lists &amp; bullet points)
                </label>
                <textarea
                  rows={5}
                  required
                  value={challengeForm.description}
                  onChange={(e) => setChallengeForm({ ...challengeForm, description: e.target.value })}
                  placeholder={'# Challenge Overview\nDescribe campaign goals...\n\n- Step 1: Carry reusable bag\n- Step 2: Upload photo proof'}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810] font-sans"
                />
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowChallengeForm(false)}
                  className="px-4 py-2 rounded-xl text-xs font-bold text-[#795548] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold border border-[#D4AF37]/50 cursor-pointer"
                >
                  Publish 7-Day Challenge
                </button>
              </div>
            </form>
          )}

          {/* Create Master Challenge Form (inline inside Challenges tab) */}
          {showMasterChallengeForm && (
            <form onSubmit={handleCreateMasterChallenge} className="p-6 rounded-2xl bg-[#FDFBF7] border-2 border-[#D4AF37]/70 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#2C1810]/10 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-[#2C1810] uppercase flex items-center gap-1.5">
                    <KeyRound className="w-4 h-4 text-[#D4AF37]" />
                    <span>Create Master Challenge</span>
                  </h3>
                  <p className="text-[11px] text-[#795548]">
                    Custom start/expiration date &amp; time, participating groups, Secret Group IDs, and cross-group peer review.
                  </p>
                </div>
                <span className="text-[11px] font-bold px-2.5 py-1 rounded-lg bg-[#2C1810] text-[#D4AF37]">
                  MASTER CHALLENGE
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">Challenge Name</label>
                  <input
                    type="text"
                    required
                    value={masterForm.title}
                    onChange={(e) => setMasterForm({ ...masterForm, title: e.target.value })}
                    placeholder="e.g. Inter-Campus Zero-Plastic Cup 2026"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">Points Reward</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={10000}
                    value={masterForm.pointsReward}
                    onChange={(e) =>
                      setMasterForm({ ...masterForm, pointsReward: parseInt(e.target.value, 10) || 50 })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">Eligibility Summary</label>
                  <input
                    type="text"
                    value={masterForm.eligibilityRequirements}
                    onChange={(e) =>
                      setMasterForm({ ...masterForm, eligibilityRequirements: e.target.value })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Start Date &amp; Time
                  </label>
                  <input
                    type="datetime-local"
                    required
                    value={masterForm.startLocal}
                    onChange={(e) => setMasterForm({ ...masterForm, startLocal: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Expiration Date &amp; Time
                  </label>
                  <input
                    type="datetime-local"
                    required
                    value={masterForm.endLocal}
                    onChange={(e) => setMasterForm({ ...masterForm, endLocal: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#2C1810] mb-1.5">
                  Qualifying Membership Categories
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {MEMBERSHIP_CATEGORIES.map((category) => {
                    const selected = masterForm.eligibleCategories.includes(category);
                    return (
                      <button
                        key={category}
                        type="button"
                        onClick={() => {
                          const exists = masterForm.eligibleCategories.includes(category);
                          const next = exists
                            ? masterForm.eligibleCategories.filter((c) => c !== category)
                            : [...masterForm.eligibleCategories, category];
                          setMasterForm({
                            ...masterForm,
                            eligibleCategories: next.length > 0 ? next : [category],
                          });
                        }}
                        className={`p-2.5 rounded-xl border text-left flex items-center justify-between text-xs font-bold transition-all cursor-pointer ${
                          selected
                            ? 'bg-white border-[#D4AF37] ring-1 ring-[#D4AF37] text-[#2C1810]'
                            : 'bg-white/60 border-[#2C1810]/15 text-[#795548]'
                        }`}
                      >
                        <MembershipBadgeIcon category={category} showLabel size="sm" />
                        <span
                          className={`w-4 h-4 rounded flex items-center justify-center text-[10px] ${
                            selected ? 'bg-[#2C1810] text-[#D4AF37]' : 'border border-[#2C1810]/25'
                          }`}
                        >
                          {selected ? '✓' : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-white border border-[#D4AF37]/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <span className="text-xs font-extrabold text-[#2C1810] flex items-center gap-1.5">
                    <Scale className="w-4 h-4 text-[#D4AF37]" />
                    <span>Top Admin Control: Cross-Group Peer Review</span>
                  </span>
                  <p className="text-[11px] text-[#795548] mt-0.5">
                    When ON, participants only review submissions from other participating groups — never from members of their own group.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setMasterForm((prev) => ({ ...prev, peerReviewEnabled: !prev.peerReviewEnabled }))
                  }
                  className={`px-3.5 py-2 rounded-xl text-xs font-extrabold flex items-center gap-2 transition-all cursor-pointer shrink-0 ${
                    masterForm.peerReviewEnabled
                      ? 'bg-[#2C1810] text-[#D4AF37] border border-[#D4AF37]'
                      : 'bg-stone-100 text-[#5D4037] border border-[#2C1810]/15'
                  }`}
                >
                  {masterForm.peerReviewEnabled ? (
                    <>
                      <ToggleRight className="w-4 h-4 text-[#D4AF37]" />
                      <span>Peer Review: ON</span>
                    </>
                  ) : (
                    <>
                      <ToggleLeft className="w-4 h-4" />
                      <span>Peer Review: OFF</span>
                    </>
                  )}
                </button>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#2C1810] mb-1">
                  Description &amp; Instructions
                </label>
                <textarea
                  rows={4}
                  required
                  value={masterForm.description}
                  onChange={(e) => setMasterForm({ ...masterForm, description: e.target.value })}
                  placeholder={'# Master Challenge Instructions\nExplain objectives, group scoring, and proof requirements...'}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Cover Image / Banner URL (Optional)
                  </label>
                  <input
                    type="url"
                    value={masterForm.coverImageUrl}
                    onChange={(e) => setMasterForm({ ...masterForm, coverImageUrl: e.target.value })}
                    placeholder="https://..."
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Key Objectives (Optional, one per line)
                  </label>
                  <textarea
                    rows={2}
                    value={masterForm.objectivesText}
                    onChange={(e) => setMasterForm({ ...masterForm, objectivesText: e.target.value })}
                    placeholder={'Eliminate campus single-use bags\nTrack group verification streaks'}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Required Actions (one per line)
                  </label>
                  <textarea
                    rows={3}
                    value={masterForm.requiredActionsText}
                    onChange={(e) => setMasterForm({ ...masterForm, requiredActionsText: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Rules &amp; Requirements (one per line)
                  </label>
                  <textarea
                    rows={3}
                    value={masterForm.rulesText}
                    onChange={(e) => setMasterForm({ ...masterForm, rulesText: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
              </div>

              {/* Participating Groups & Secret Group IDs Builder */}
              <div className="p-4 rounded-xl bg-white border border-[#D4AF37]/50 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-bold text-[#2C1810] uppercase flex items-center gap-1.5">
                      <Users className="w-3.5 h-3.5 text-[#D4AF37]" />
                      <span>Participating Schools / Institutions / Groups ({masterDraftGroups.length})</span>
                    </h4>
                    <p className="text-[11px] text-[#795548]">
                      Enter a unique Secret Group ID per group or click Generate. Each ID binds strictly to one group in this Master Challenge.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setMasterDraftGroups((prev) => [...prev, { groupName: '', secretCode: '' }])
                    }
                    className="px-3 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] flex items-center gap-1 cursor-pointer self-start sm:self-auto"
                  >
                    <PlusCircle className="w-3.5 h-3.5" />
                    <span>Add Group</span>
                  </button>
                </div>

                <div className="space-y-2">
                  {masterDraftGroups.map((row, idx) => (
                    <div
                      key={idx}
                      className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center p-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10"
                    >
                      <div className="sm:col-span-5">
                        <input
                          type="text"
                          required
                          value={row.groupName}
                          onChange={(e) => {
                            const val = e.target.value;
                            setMasterDraftGroups((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, groupName: val } : item))
                            );
                          }}
                          placeholder="School, Organization, or Group Name"
                          className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                        />
                      </div>
                      <div className="sm:col-span-5 flex items-center gap-1.5">
                        <input
                          type="text"
                          value={row.secretCode}
                          onChange={(e) => {
                            const val = e.target.value.toUpperCase();
                            setMasterDraftGroups((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, secretCode: val } : item))
                            );
                          }}
                          placeholder="Secret Group ID (leave blank to auto-generate)"
                          className="flex-1 px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs font-mono font-bold text-[#2C1810] uppercase"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const code = generateClientGroupCode(row.groupName || `GRP${idx + 1}`);
                            setMasterDraftGroups((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, secretCode: code } : item))
                            );
                          }}
                          title="Generate unique Secret Group ID"
                          className="px-2.5 py-1.5 rounded-lg bg-[#f4df9e]/70 hover:bg-[#f4df9e] text-[#2C1810] text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                        >
                          <Sparkles className="w-3 h-3 text-[#8b6508]" />
                          <span>Generate</span>
                        </button>
                      </div>
                      <div className="sm:col-span-2 flex justify-end">
                        {masterDraftGroups.length > 1 && (
                          <button
                            type="button"
                            onClick={() =>
                              setMasterDraftGroups((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="p-1.5 rounded-lg text-red-600 hover:bg-red-50 cursor-pointer"
                            title="Remove group"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowMasterChallengeForm(false)}
                  className="px-4 py-2 rounded-xl text-xs font-bold text-[#795548] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isCreatingMasterChallenge}
                  className="px-5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold border border-[#D4AF37]/50 cursor-pointer disabled:opacity-50"
                >
                  {isCreatingMasterChallenge ? 'Publishing...' : 'Publish Master Challenge'}
                </button>
              </div>
            </form>
          )}

          {(() => {
            const topLevelChallenges = challenges.filter((c) => !isMasterHostedChildChallenge(c));
            const hostedByMasterId: Record<string, Challenge[]> = {};
            challenges.forEach((c) => {
              if (isMasterHostedChildChallenge(c) && c.parentMasterChallengeId) {
                if (!hostedByMasterId[c.parentMasterChallengeId]) {
                  hostedByMasterId[c.parentMasterChallengeId] = [];
                }
                hostedByMasterId[c.parentMasterChallengeId].push(c);
              }
            });
            const activeAndUpcoming = topLevelChallenges.filter((c) => !isChallengeExpired(c));
            const expiredHistory = topLevelChallenges.filter((c) => isChallengeExpired(c));

            const renderGroupManagementPanel = (c: Challenge) => {
              if (expandedGroupsChallengeId !== c.id) return null;
              const groups = masterGroupsByChallenge[c.id] || [];
              const isBusyLoading = loadingGroupsChallengeId === c.id;
              return (
                <div className="p-4 rounded-xl bg-[#FDFBF7] border border-[#D4AF37]/50 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-xs font-bold text-[#2C1810] uppercase flex items-center gap-1.5">
                      <KeyRound className="w-3.5 h-3.5 text-[#D4AF37]" />
                      <span>Group ID Registry — {c.title}</span>
                    </h4>
                    <button
                      type="button"
                      onClick={() => loadGroupsForMasterChallenge(c.id)}
                      className="text-[11px] font-bold text-[#5D4037] hover:text-[#2C1810] flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${isBusyLoading ? 'animate-spin' : ''}`} />
                      <span>Refresh</span>
                    </button>
                  </div>

                  {isBusyLoading && groups.length === 0 ? (
                    <p className="text-xs text-[#795548]">Loading Secret Group IDs...</p>
                  ) : groups.length === 0 ? (
                    <p className="text-xs text-[#795548]">No participating groups configured yet.</p>
                  ) : (
                    <div className="space-y-2">
                      {groups.map((grp) => {
                        const isEditingThis = editingGroupId === grp.id;
                        const isSavingThis = savingGroupActionId === grp.id;
                        return (
                          <div
                            key={grp.id}
                            className="p-3 rounded-xl bg-white border border-[#2C1810]/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                          >
                            {isEditingThis ? (
                              <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-2">
                                <input
                                  type="text"
                                  value={editGroupValues.groupName}
                                  onChange={(e) =>
                                    setEditGroupValues((v) => ({ ...v, groupName: e.target.value }))
                                  }
                                  className="px-2.5 py-1.5 rounded-lg border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                />
                                <input
                                  type="text"
                                  value={editGroupValues.secretCode}
                                  onChange={(e) =>
                                    setEditGroupValues((v) => ({
                                      ...v,
                                      secretCode: e.target.value.toUpperCase(),
                                    }))
                                  }
                                  className="px-2.5 py-1.5 rounded-lg border border-[#2C1810]/20 text-xs font-mono font-bold text-[#2C1810] uppercase"
                                />
                              </div>
                            ) : (
                              <div className="space-y-1 min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-xs font-bold text-[#2C1810]">{grp.groupName}</span>
                                  <span
                                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                      grp.status === 'ACTIVE'
                                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                        : 'bg-stone-200 text-stone-700 border-stone-300'
                                    }`}
                                  >
                                    {grp.status}
                                  </span>
                                  <span className="text-[10px] text-[#795548]">
                                    {grp.registrationCount || 0} member(s) joined
                                  </span>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <code className="px-2 py-0.5 rounded bg-[#FDFBF7] border border-[#D4AF37]/50 text-[11px] font-mono font-bold text-[#2C1810]">
                                    {grp.secretCode}
                                  </code>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      navigator.clipboard?.writeText(grp.secretCode);
                                      showMsg('success', `Copied Group ID "${grp.secretCode}".`);
                                    }}
                                    className="p-1 rounded hover:bg-[#F7F4EE] text-[#5D4037] cursor-pointer"
                                    title="Copy Group ID"
                                  >
                                    <Copy className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                            )}

                            <div className="flex items-center gap-1.5 shrink-0">
                              {isEditingThis ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={isSavingThis}
                                    onClick={() => handleSaveGroupEdit(c.id, grp.id)}
                                    className="px-2.5 py-1.5 rounded-lg bg-[#2C1810] text-[#D4AF37] text-[11px] font-bold cursor-pointer disabled:opacity-50"
                                  >
                                    Save
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingGroupId(null)}
                                    className="px-2.5 py-1.5 rounded-lg bg-stone-100 text-[#5D4037] text-[11px] font-bold cursor-pointer"
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingGroupId(grp.id);
                                      setEditGroupValues({
                                        groupName: grp.groupName,
                                        secretCode: grp.secretCode,
                                      });
                                    }}
                                    className="px-2.5 py-1.5 rounded-lg bg-[#F7F4EE] hover:bg-[#e8ce82]/40 text-[#2C1810] text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                                  >
                                    <Pencil className="w-3 h-3" />
                                    <span>Edit</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isSavingThis}
                                    onClick={() => handleToggleGroupStatus(c.id, grp)}
                                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer disabled:opacity-50 border ${
                                      grp.status === 'ACTIVE'
                                        ? 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100'
                                        : 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                                    }`}
                                  >
                                    {grp.status === 'ACTIVE' ? 'Deactivate' : 'Activate'}
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Add Another Group Inline */}
                  <div className="pt-2 border-t border-[#2C1810]/10 grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                    <div className="sm:col-span-5">
                      <input
                        type="text"
                        value={newGroupDraft.groupName}
                        onChange={(e) =>
                          setNewGroupDraft((d) => ({ ...d, groupName: e.target.value }))
                        }
                        placeholder="New Group / School Name"
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      />
                    </div>
                    <div className="sm:col-span-5 flex items-center gap-1.5">
                      <input
                        type="text"
                        value={newGroupDraft.secretCode}
                        onChange={(e) =>
                          setNewGroupDraft((d) => ({ ...d, secretCode: e.target.value.toUpperCase() }))
                        }
                        placeholder="Secret Group ID (or Generate)"
                        className="flex-1 px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs font-mono font-bold text-[#2C1810] uppercase"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setNewGroupDraft((d) => ({
                            ...d,
                            secretCode: generateClientGroupCode(d.groupName || 'GRP'),
                          }))
                        }
                        className="px-2.5 py-1.5 rounded-lg bg-[#f4df9e]/70 text-[#2C1810] text-[11px] font-bold cursor-pointer shrink-0"
                      >
                        Generate
                      </button>
                    </div>
                    <div className="sm:col-span-2 flex justify-end">
                      <button
                        type="button"
                        disabled={savingGroupActionId === `add_${c.id}`}
                        onClick={() => handleAddGroupToMasterChallenge(c.id)}
                        className="w-full sm:w-auto px-3 py-1.5 rounded-lg bg-[#2C1810] text-[#D4AF37] text-xs font-bold cursor-pointer disabled:opacity-50"
                      >
                        + Add
                      </button>
                    </div>
                  </div>
                </div>
              );
            };

            const renderEditMasterPanel = (c: Challenge) => {
              if (editingMasterId !== c.id) return null;
              return (
                <div className="p-4 rounded-xl bg-[#FDFBF7] border border-[#D4AF37]/60 space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold text-[#2C1810] uppercase">
                      Edit Master Challenge Schedule &amp; Details
                    </h4>
                    <button
                      type="button"
                      onClick={() => setEditingMasterId(null)}
                      className="text-xs font-bold text-[#795548] cursor-pointer"
                    >
                      Close
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <div className="sm:col-span-2">
                      <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Title</label>
                      <input
                        type="text"
                        value={editMasterForm.title}
                        onChange={(e) => setEditMasterForm((f) => ({ ...f, title: e.target.value }))}
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Points</label>
                      <input
                        type="number"
                        min={1}
                        value={editMasterForm.pointsReward}
                        onChange={(e) =>
                          setEditMasterForm((f) => ({
                            ...f,
                            pointsReward: parseInt(e.target.value, 10) || 50,
                          }))
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Start Date &amp; Time</label>
                      <input
                        type="datetime-local"
                        value={editMasterForm.startLocal}
                        onChange={(e) => setEditMasterForm((f) => ({ ...f, startLocal: e.target.value }))}
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Expiration Date &amp; Time</label>
                      <input
                        type="datetime-local"
                        value={editMasterForm.endLocal}
                        onChange={(e) => setEditMasterForm((f) => ({ ...f, endLocal: e.target.value }))}
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Status</label>
                      <select
                        value={editMasterForm.status}
                        onChange={(e) =>
                          setEditMasterForm((f) => ({
                            ...f,
                            status: e.target.value as Challenge['status'],
                          }))
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      >
                        <option value="ACTIVE">ACTIVE</option>
                        <option value="UPCOMING">UPCOMING</option>
                        <option value="INACTIVE">INACTIVE (Paused)</option>
                        <option value="COMPLETED">COMPLETED (Closed)</option>
                      </select>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                        Eligibility Requirements Note
                      </label>
                      <input
                        type="text"
                        value={editMasterForm.eligibilityRequirements}
                        onChange={(e) =>
                          setEditMasterForm((f) => ({ ...f, eligibilityRequirements: e.target.value }))
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      />
                    </div>
                    <div className="flex items-end justify-between gap-2 p-2.5 rounded-lg bg-white border border-[#2C1810]/15">
                      <span className="text-[11px] font-bold text-[#2C1810]">
                        Cross-Group Peer Review
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setEditMasterForm((f) => ({
                            ...f,
                            peerReviewEnabled: !f.peerReviewEnabled,
                          }))
                        }
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer ${
                          editMasterForm.peerReviewEnabled
                            ? 'bg-[#2C1810] text-[#D4AF37] border-[#D4AF37]'
                            : 'bg-stone-100 text-[#5D4037] border-[#2C1810]/15'
                        }`}
                      >
                        {editMasterForm.peerReviewEnabled ? 'ON' : 'OFF'}
                      </button>
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                      Eligible Member Categories
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {MEMBERSHIP_CATEGORIES.map((category) => {
                        const selected = editMasterForm.eligibleCategories.includes(category);
                        return (
                          <button
                            key={category}
                            type="button"
                            onClick={() => {
                              const next = selected
                                ? editMasterForm.eligibleCategories.filter((cat) => cat !== category)
                                : [...editMasterForm.eligibleCategories, category];
                              setEditMasterForm((f) => ({
                                ...f,
                                eligibleCategories: next.length > 0 ? next : [category],
                              }));
                            }}
                            className={`p-2 rounded-lg border text-left flex items-center justify-between text-[11px] font-bold cursor-pointer ${
                              selected
                                ? 'bg-white border-[#D4AF37] text-[#2C1810]'
                                : 'bg-white/60 border-[#2C1810]/15 text-[#795548]'
                            }`}
                          >
                            <MembershipBadgeIcon category={category} showLabel size="sm" />
                            <span>{selected ? '✓' : ''}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                        Cover Image URL (Optional)
                      </label>
                      <input
                        type="url"
                        value={editMasterForm.coverImageUrl}
                        onChange={(e) =>
                          setEditMasterForm((f) => ({ ...f, coverImageUrl: e.target.value }))
                        }
                        placeholder="https://..."
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                        Objectives (One per line)
                      </label>
                      <textarea
                        rows={2}
                        value={editMasterForm.objectivesText}
                        onChange={(e) =>
                          setEditMasterForm((f) => ({ ...f, objectivesText: e.target.value }))
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Description</label>
                    <textarea
                      rows={3}
                      value={editMasterForm.description}
                      onChange={(e) =>
                        setEditMasterForm((f) => ({ ...f, description: e.target.value }))
                      }
                      className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingMasterId(null)}
                      className="px-3 py-1.5 rounded-lg text-xs font-bold text-[#795548] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={isSavingMasterEdit}
                      onClick={() => handleSaveMasterChallengeEdit(c.id)}
                      className="px-4 py-1.5 rounded-lg bg-[#2C1810] text-[#D4AF37] text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      {isSavingMasterEdit ? 'Saving...' : 'Save Master Challenge'}
                    </button>
                  </div>
                </div>
              );
            };

            const renderHostedChallengesPanel = (master: Challenge) => {
              if (expandedHostedMasterId !== master.id) return null;
              const children = hostedByMasterId[master.id] || [];
              const isMasterClosed = master.status === 'COMPLETED' || master.status === 'INACTIVE' || isChallengeExpired(master);
              return (
                <div className="p-4 rounded-xl bg-[#FDFBF7] border border-[#D4AF37]/60 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-xs font-bold text-[#2C1810] uppercase flex items-center gap-1.5">
                        <Award className="w-3.5 h-3.5 text-[#D4AF37]" />
                        <span>Hosted Challenges inside "{master.title}" ({children.length})</span>
                      </h4>
                      <p className="text-[11px] text-[#795548]">
                        Unlimited hosted child challenges. Members registered once under this Master Challenge participate across all hosted challenges under their locked group.
                      </p>
                    </div>
                    {!isMasterClosed && (
                      <button
                        type="button"
                        onClick={() =>
                          setShowAddHostedFormForMasterId((prev) => (prev === master.id ? null : master.id))
                        }
                        className="px-3 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] flex items-center gap-1.5 cursor-pointer"
                      >
                        <PlusCircle className="w-3.5 h-3.5" />
                        <span>{showAddHostedFormForMasterId === master.id ? 'Cancel New Hosted' : 'Add Hosted Challenge'}</span>
                      </button>
                    )}
                  </div>

                  {showAddHostedFormForMasterId === master.id && !isMasterClosed && (
                    <div className="p-3.5 rounded-xl bg-white border border-[#D4AF37]/60 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <div className="sm:col-span-2">
                          <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Hosted Challenge Title</label>
                          <input
                            type="text"
                            value={hostedDraftForm.title}
                            onChange={(e) => setHostedDraftForm((f) => ({ ...f, title: e.target.value }))}
                            placeholder="e.g. Week 1 Reusable Bag Campus Blitz"
                            className="w-full px-3 py-1.5 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810]"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Points Reward</label>
                          <input
                            type="number"
                            min={1}
                            max={10000}
                            value={hostedDraftForm.pointsReward}
                            onChange={(e) =>
                              setHostedDraftForm((f) => ({
                                ...f,
                                pointsReward: parseInt(e.target.value, 10) || 25,
                              }))
                            }
                            className="w-full px-3 py-1.5 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810]"
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Start Date &amp; Time</label>
                          <input
                            type="datetime-local"
                            value={hostedDraftForm.startLocal}
                            onChange={(e) => setHostedDraftForm((f) => ({ ...f, startLocal: e.target.value }))}
                            className="w-full px-3 py-1.5 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810]"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Expiration Date &amp; Time</label>
                          <input
                            type="datetime-local"
                            value={hostedDraftForm.endLocal}
                            onChange={(e) => setHostedDraftForm((f) => ({ ...f, endLocal: e.target.value }))}
                            className="w-full px-3 py-1.5 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810]"
                          />
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 p-2 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/10">
                        <span className="text-[11px] font-bold text-[#2C1810]">Cross-Group Peer Review</span>
                        <button
                          type="button"
                          onClick={() =>
                            setHostedDraftForm((f) => ({ ...f, peerReviewEnabled: !f.peerReviewEnabled }))
                          }
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer ${
                            hostedDraftForm.peerReviewEnabled
                              ? 'bg-[#2C1810] text-[#D4AF37] border-[#D4AF37]'
                              : 'bg-stone-100 text-[#5D4037] border-[#2C1810]/15'
                          }`}
                        >
                          {hostedDraftForm.peerReviewEnabled ? 'ON' : 'OFF'}
                        </button>
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-[#2C1810] mb-1">Description &amp; Rules</label>
                        <textarea
                          rows={3}
                          value={hostedDraftForm.description}
                          onChange={(e) => setHostedDraftForm((f) => ({ ...f, description: e.target.value }))}
                          placeholder="Describe actions, proof format, and rules for this hosted challenge..."
                          className="w-full px-3 py-1.5 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810]"
                        />
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowAddHostedFormForMasterId(null)}
                          className="px-3 py-1.5 rounded-lg text-xs font-bold text-[#795548] cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={isSavingHostedChild}
                          onClick={() => handleCreateHostedChild(master.id)}
                          className="px-4 py-1.5 rounded-lg bg-[#2C1810] text-[#D4AF37] text-xs font-bold cursor-pointer disabled:opacity-50"
                        >
                          {isSavingHostedChild ? 'Adding...' : 'Publish Hosted Challenge'}
                        </button>
                      </div>
                    </div>
                  )}

                  {children.length === 0 ? (
                    <p className="text-xs text-[#8D6E63] p-3 rounded-lg bg-white border border-[#2C1810]/10">
                      No hosted child challenges added yet. Use "Add Hosted Challenge" above to host challenges inside this Master Challenge.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {children.map((child) => {
                        const childExpired = isChallengeExpired(child);
                        const isChildEditing = editingHostedChildId === child.id;
                        return (
                          <div key={child.id} className="p-3 rounded-xl bg-white border border-[#2C1810]/10 space-y-2">
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                              <div className="space-y-0.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-bold text-[#2C1810]">{child.title}</span>
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810] text-[#D4AF37]">
                                    +{child.pointsReward} pts
                                  </span>
                                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                                    child.status === 'INACTIVE' || childExpired
                                      ? 'bg-stone-100 text-stone-700 border-stone-200'
                                      : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                  }`}>
                                    {getChallengeRemainingLabel(child)}
                                  </span>
                                  <span className="text-[10px] font-semibold text-[#5D4037]">
                                    Peer Review: {child.peerReviewEnabled ? 'ON' : 'OFF'}
                                  </span>
                                </div>
                                <p className="text-[11px] text-[#795548]">
                                  {new Date(child.startAtMs || child.startDate).toLocaleString()} → {new Date(child.endAtMs || child.endDate).toLocaleString()}
                                </p>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => handleOpenEditHostedChild(child)}
                                  className="px-2.5 py-1 rounded-lg bg-stone-100 text-[#2C1810] text-[11px] font-bold hover:bg-stone-200 cursor-pointer"
                                >
                                  {isChildEditing ? 'Close' : 'Edit'}
                                </button>
                                {!childExpired && child.status !== 'INACTIVE' && (
                                  <button
                                    type="button"
                                    disabled={isSavingHostedChild}
                                    onClick={() => handleCloseHostedChild(child.id, 'COMPLETED')}
                                    className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-900 border border-amber-200 text-[11px] font-bold hover:bg-amber-100 cursor-pointer"
                                  >
                                    Close
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={isSavingHostedChild}
                                  onClick={() => handleDeleteHostedChild(child.id)}
                                  className="p-1 rounded-lg text-red-600 hover:bg-red-50 cursor-pointer"
                                  title="Delete Hosted Challenge"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>

                            {isChildEditing && (
                              <div className="p-3 rounded-lg bg-[#FDFBF7] border border-[#D4AF37]/50 space-y-2.5">
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                  <input
                                    type="text"
                                    value={editHostedChildForm.title}
                                    onChange={(e) => setEditHostedChildForm((f) => ({ ...f, title: e.target.value }))}
                                    className="sm:col-span-2 px-2.5 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  />
                                  <input
                                    type="number"
                                    min={1}
                                    value={editHostedChildForm.pointsReward}
                                    onChange={(e) =>
                                      setEditHostedChildForm((f) => ({
                                        ...f,
                                        pointsReward: parseInt(e.target.value, 10) || 25,
                                      }))
                                    }
                                    className="px-2.5 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  />
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                  <input
                                    type="datetime-local"
                                    value={editHostedChildForm.startLocal}
                                    onChange={(e) => setEditHostedChildForm((f) => ({ ...f, startLocal: e.target.value }))}
                                    className="px-2.5 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  />
                                  <input
                                    type="datetime-local"
                                    value={editHostedChildForm.endLocal}
                                    onChange={(e) => setEditHostedChildForm((f) => ({ ...f, endLocal: e.target.value }))}
                                    className="px-2.5 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  />
                                  <select
                                    value={editHostedChildForm.status}
                                    onChange={(e) =>
                                      setEditHostedChildForm((f) => ({
                                        ...f,
                                        status: e.target.value as Challenge['status'],
                                      }))
                                    }
                                    className="px-2.5 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  >
                                    <option value="ACTIVE">ACTIVE</option>
                                    <option value="UPCOMING">UPCOMING</option>
                                    <option value="INACTIVE">INACTIVE</option>
                                    <option value="COMPLETED">COMPLETED</option>
                                  </select>
                                </div>
                                <textarea
                                  rows={2}
                                  value={editHostedChildForm.description}
                                  onChange={(e) => setEditHostedChildForm((f) => ({ ...f, description: e.target.value }))}
                                  className="w-full px-2.5 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                />
                                <div className="flex items-center justify-between">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setEditHostedChildForm((f) => ({ ...f, peerReviewEnabled: !f.peerReviewEnabled }))
                                    }
                                    className="px-2.5 py-1 rounded-lg bg-white border border-[#2C1810]/15 text-[11px] font-bold text-[#2C1810] cursor-pointer"
                                  >
                                    Peer Review: {editHostedChildForm.peerReviewEnabled ? 'ON' : 'OFF'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isSavingHostedChild}
                                    onClick={() => handleSaveHostedChildEdit(child.id)}
                                    className="px-3.5 py-1.5 rounded-lg bg-[#2C1810] text-[#D4AF37] text-xs font-bold cursor-pointer"
                                  >
                                    {isSavingHostedChild ? 'Saving...' : 'Save Hosted Challenge'}
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            };

            if (challenges.length === 0) {
              return (
                <EmptyState
                  icon={Award}
                  title="No Challenges Created"
                  description="Use the buttons above to publish a 7-day challenge or a group-based Master Challenge."
                />
              );
            }

            return (
              <div className="space-y-6">
                {/* Active & Upcoming Challenges */}
                <div className="space-y-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#5D4037]">
                    Active &amp; Scheduled Challenges ({activeAndUpcoming.length})
                  </h3>
                  {activeAndUpcoming.length === 0 ? (
                    <p className="text-xs text-[#8D6E63] p-4 rounded-xl bg-white border border-[#2C1810]/10">
                      No currently active challenges. Create a new challenge above or review expired history below.
                    </p>
                  ) : (
                    activeAndUpcoming.map((c) => {
                      const isMaster = isMasterChallenge(c);
                      const isPaused = c.status === 'INACTIVE';
                      const isUpcoming = isChallengeUpcoming(c);
                      return (
                        <div
                          key={c.id}
                          className="p-4 rounded-xl bg-white border border-[#2C1810]/10 space-y-3"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-bold text-[#2C1810]">{c.title}</span>
                                {isMaster && (
                                  <span className="text-[10px] font-extrabold px-2 py-0.5 rounded bg-[#2C1810] text-[#D4AF37] border border-[#D4AF37]">
                                    MASTER CHALLENGE
                                  </span>
                                )}
                                <span
                                  className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                                    isPaused
                                      ? 'bg-stone-200 text-stone-700 border-stone-300'
                                      : isUpcoming
                                      ? 'bg-amber-50 text-amber-800 border-amber-200'
                                      : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                  }`}
                                >
                                  {getChallengeRemainingLabel(c)}
                                </span>
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810] text-[#D4AF37]">
                                  +{c.pointsReward} pts (Fixed)
                                </span>
                                {isMaster && typeof c.masterGroupsCount === 'number' && (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#FDFBF7] text-[#5D4037] border border-[#D4AF37]/40">
                                    {c.masterGroupsCount} Group(s)
                                  </span>
                                )}
                                {isMaster && (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#FDFBF7] text-[#2C1810] border border-[#D4AF37]/40">
                                    {(hostedByMasterId[c.id]?.length ?? c.hostedChallengesCount ?? 0)} Hosted Challenge(s)
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] text-[#795548]">
                                Eligible:{' '}
                                <strong className="text-[#2C1810]">
                                  {formatEligibleCategoriesLabel(c.eligibleCategories, c.eligibilityRequirements)}
                                </strong>
                                {isMaster && (
                                  <>
                                    {' • '}Window: {new Date(c.startAtMs || c.startDate).toLocaleString()} →{' '}
                                    {new Date(c.endAtMs || c.endDate).toLocaleString()}
                                  </>
                                )}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
                              {isMaster ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleToggleHostedPanel(c)}
                                    className="px-3 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] border border-[#D4AF37] text-[11px] font-bold hover:bg-[#3E2723] flex items-center gap-1.5 cursor-pointer"
                                  >
                                    <Award className="w-3.5 h-3.5" />
                                    <span>
                                      {expandedHostedMasterId === c.id
                                        ? 'Hide Hosted'
                                        : `Hosted Challenges (${hostedByMasterId[c.id]?.length ?? c.hostedChallengesCount ?? 0})`}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleToggleManageGroupsPanel(c.id)}
                                    className="px-3 py-1.5 rounded-xl bg-[#FDFBF7] text-[#2C1810] border border-[#D4AF37] text-[11px] font-bold hover:bg-[#f4df9e]/40 flex items-center gap-1.5 cursor-pointer"
                                  >
                                    <KeyRound className="w-3.5 h-3.5 text-[#D4AF37]" />
                                    <span>{expandedGroupsChallengeId === c.id ? 'Hide Groups' : 'Manage Group IDs'}</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenEditMasterChallenge(c)}
                                    className="px-3 py-1.5 rounded-xl bg-stone-100 text-[#2C1810] border border-[#2C1810]/15 text-[11px] font-bold hover:bg-stone-200 flex items-center gap-1 cursor-pointer"
                                  >
                                    <Pencil className="w-3 h-3" />
                                    <span>Edit</span>
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => handleOpenEditStandardChallenge(c)}
                                  className="px-3 py-1.5 rounded-xl bg-stone-100 text-[#2C1810] border border-[#2C1810]/15 text-[11px] font-bold hover:bg-stone-200 flex items-center gap-1 cursor-pointer"
                                >
                                  <Pencil className="w-3 h-3" />
                                  <span>{editingStandardChallengeId === c.id ? 'Close' : 'Edit'}</span>
                                </button>
                              )}

                              <button
                                type="button"
                                disabled={togglingPeerChallengeId === c.id}
                                onClick={() => handleTogglePeerReview(c)}
                                className={`px-3 py-1.5 rounded-xl text-[11px] font-extrabold flex items-center gap-1.5 border transition-all cursor-pointer disabled:opacity-50 ${
                                  c.peerReviewEnabled
                                    ? 'bg-[#2C1810] text-[#D4AF37] border-[#D4AF37]'
                                    : 'bg-stone-100 text-[#5D4037] border-[#2C1810]/15 hover:bg-stone-200'
                                }`}
                              >
                                {c.peerReviewEnabled ? (
                                  <ToggleRight className="w-3.5 h-3.5 text-[#D4AF37]" />
                                ) : (
                                  <ToggleLeft className="w-3.5 h-3.5" />
                                )}
                                <span>Peer Review: {c.peerReviewEnabled ? 'ON' : 'OFF'}</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => handleDeleteChallenge(c.id)}
                                className="p-1.5 rounded-lg text-red-600 hover:bg-red-50 cursor-pointer"
                                title="Delete Challenge"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </div>

                          <div className="p-3 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/5">
                            <FormattedDescription text={c.description} />
                          </div>

                          {!isMaster && editingStandardChallengeId === c.id && (
                            <div className="p-4 rounded-xl bg-[#FDFBF7] border border-[#D4AF37]/50 space-y-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-xs font-bold text-[#2C1810]">
                                  Edit Standard Challenge Settings
                                </span>
                                <span className="text-[10px] text-[#795548]">
                                  Point changes apply to future submissions only; prior approved submissions keep awarded points.
                                </span>
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                                <div className="sm:col-span-2">
                                  <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                                    Challenge Title
                                  </label>
                                  <input
                                    type="text"
                                    value={editStandardForm.title}
                                    onChange={(e) =>
                                      setEditStandardForm((f) => ({ ...f, title: e.target.value }))
                                    }
                                    className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                                    Points / Qualifying Trip
                                  </label>
                                  <input
                                    type="number"
                                    min={1}
                                    max={5000}
                                    value={editStandardForm.pointsReward}
                                    onChange={(e) =>
                                      setEditStandardForm((f) => ({
                                        ...f,
                                        pointsReward: parseInt(e.target.value, 10) || 1,
                                      }))
                                    }
                                    className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                                    Status
                                  </label>
                                  <select
                                    value={editStandardForm.status}
                                    onChange={(e) =>
                                      setEditStandardForm((f) => ({
                                        ...f,
                                        status: e.target.value as Challenge['status'],
                                      }))
                                    }
                                    className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  >
                                    <option value="ACTIVE">ACTIVE</option>
                                    <option value="INACTIVE">PAUSED / INACTIVE</option>
                                  </select>
                                </div>
                              </div>
                              <div>
                                <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                                  Eligible Member Categories
                                </label>
                                <div className="flex flex-wrap gap-2">
                                  {MEMBERSHIP_CATEGORIES.map((category) => {
                                    const selected = editStandardForm.eligibleCategories.includes(category);
                                    return (
                                      <button
                                        key={category}
                                        type="button"
                                        onClick={() => {
                                          setEditStandardForm((f) => {
                                            const next = selected
                                              ? f.eligibleCategories.filter((cat) => cat !== category)
                                              : [...f.eligibleCategories, category];
                                            return {
                                              ...f,
                                              eligibleCategories: next.length > 0 ? next : [category],
                                            };
                                          });
                                        }}
                                        className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold cursor-pointer ${
                                          selected
                                            ? 'bg-[#2C1810] text-[#D4AF37] border-[#2C1810]'
                                            : 'bg-white text-[#5D4037] border-[#2C1810]/15'
                                        }`}
                                      >
                                        {selected ? '✓ ' : ''}
                                        {category}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                              <div>
                                <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                                  Description
                                </label>
                                <textarea
                                  rows={3}
                                  value={editStandardForm.description}
                                  onChange={(e) =>
                                    setEditStandardForm((f) => ({ ...f, description: e.target.value }))
                                  }
                                  className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                />
                              </div>
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                <div>
                                  <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                                    Required Actions (One per line)
                                  </label>
                                  <textarea
                                    rows={2}
                                    value={editStandardForm.requiredActionsText}
                                    onChange={(e) =>
                                      setEditStandardForm((f) => ({
                                        ...f,
                                        requiredActionsText: e.target.value,
                                      }))
                                    }
                                    className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                                    Challenge Rules (One per line)
                                  </label>
                                  <textarea
                                    rows={2}
                                    value={editStandardForm.rulesText}
                                    onChange={(e) =>
                                      setEditStandardForm((f) => ({
                                        ...f,
                                        rulesText: e.target.value,
                                      }))
                                    }
                                    className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                                  />
                                </div>
                              </div>
                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setEditingStandardChallengeId(null)}
                                  className="px-3 py-1.5 rounded-lg text-xs font-bold text-[#795548] cursor-pointer"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  disabled={isSavingStandardEdit}
                                  onClick={() => handleSaveStandardChallengeEdit(c.id)}
                                  className="px-4 py-1.5 rounded-lg bg-[#2C1810] text-[#D4AF37] text-xs font-bold cursor-pointer disabled:opacity-50"
                                >
                                  {isSavingStandardEdit ? 'Saving...' : 'Save Challenge'}
                                </button>
                              </div>
                            </div>
                          )}

                          {isMaster && renderHostedChallengesPanel(c)}
                          {isMaster && renderEditMasterPanel(c)}
                          {isMaster && renderGroupManagementPanel(c)}
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Preserved Expired Challenge History */}
                {expiredHistory.length > 0 && (
                  <div className="space-y-3 pt-2 border-t border-[#2C1810]/10">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-bold uppercase tracking-wider text-[#8D6E63]">
                        Preserved Challenge History — Expired ({expiredHistory.length})
                      </h3>
                      <span className="text-[11px] text-[#8D6E63]">
                        Standard challenges renew for 7 days • Master Challenges manage dates &amp; Group IDs directly
                      </span>
                    </div>
                    {expiredHistory.map((c) => {
                      const isMaster = isMasterChallenge(c);
                      return (
                        <div
                          key={c.id}
                          className="p-4 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10 space-y-3"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs font-bold text-[#2C1810]">{c.title}</span>
                                {isMaster && (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810] text-[#D4AF37]">
                                    MASTER CHALLENGE
                                  </span>
                                )}
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-stone-200 text-stone-700">
                                  EXPIRED • +{c.pointsReward} pts
                                </span>
                                {c.renewalCount ? (
                                  <span className="text-[10px] font-semibold text-[#795548]">
                                    Renewed {c.renewalCount}x
                                  </span>
                                ) : null}
                              </div>
                              <p className="text-[11px] text-[#795548]">
                                Eligible: {formatEligibleCategoriesLabel(c.eligibleCategories, c.eligibilityRequirements)} •{' '}
                                Peer Review: {c.peerReviewEnabled ? 'ON' : 'OFF'}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              <button
                                type="button"
                                disabled={togglingPeerChallengeId === c.id}
                                onClick={() => handleTogglePeerReview(c)}
                                className="px-2.5 py-1.5 rounded-xl bg-white border border-[#2C1810]/15 text-[11px] font-bold text-[#5D4037] hover:border-[#D4AF37] cursor-pointer"
                              >
                                Peer: {c.peerReviewEnabled ? 'ON' : 'OFF'}
                              </button>
                              {isMaster ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleToggleHostedPanel(c)}
                                    className="px-3 py-1.5 rounded-xl bg-white border border-[#2C1810]/20 text-[11px] font-bold text-[#2C1810] cursor-pointer"
                                  >
                                    Hosted ({hostedByMasterId[c.id]?.length ?? c.hostedChallengesCount ?? 0})
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleToggleManageGroupsPanel(c.id)}
                                    className="px-3 py-1.5 rounded-xl bg-white border border-[#D4AF37] text-[11px] font-bold text-[#2C1810] cursor-pointer"
                                  >
                                    Manage Group IDs
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenEditMasterChallenge(c)}
                                    className="px-3 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold cursor-pointer"
                                  >
                                    Edit Dates
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  disabled={renewingChallengeId === c.id}
                                  onClick={() => handleRenewChallenge(c)}
                                  className="px-3.5 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] border border-[#D4AF37]/50 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                                >
                                  <RotateCcw className={`w-3.5 h-3.5 ${renewingChallengeId === c.id ? 'animate-spin' : ''}`} />
                                  <span>{renewingChallengeId === c.id ? 'Renewing...' : 'Renew (7 Days)'}</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {isMaster && renderHostedChallengesPanel(c)}
                          {isMaster && renderEditMasterPanel(c)}
                          {isMaster && renderGroupManagementPanel(c)}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* Tab 3: Prize Management */}
      {activeTab === 'prizes' && (
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-bold text-[#2C1810]">Movement Prizes & Rewards</h2>
              <p className="text-xs text-[#795548]">Declare official recognition awards and incentive grants.</p>
            </div>
            <button
              onClick={() => setShowPrizeForm(!showPrizeForm)}
              className="px-4 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-all border border-[#D4AF37]/50 flex items-center gap-1.5 cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>{showPrizeForm ? 'Cancel Form' : 'Declare Prize'}</span>
            </button>
          </div>

          {showPrizeForm && (
            <form onSubmit={handleSavePrize} className="p-6 rounded-2xl bg-[#FDFBF7] border border-[#D4AF37]/50 space-y-4">
              <h3 className="text-sm font-bold text-[#2C1810] uppercase">Declare Official Prize</h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">Prize Title</label>
                  <input
                    type="text"
                    required
                    value={prizeForm.title}
                    onChange={(e) => setPrizeForm({ ...prizeForm, title: e.target.value })}
                    placeholder="e.g. Monthly Top Reusable Contributor Award"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">Value / Package</label>
                  <input
                    type="text"
                    required
                    value={prizeForm.value}
                    onChange={(e) => setPrizeForm({ ...prizeForm, value: e.target.value })}
                    placeholder="e.g. $100 Eco-Grant or Certificate"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#2C1810] mb-1">Description</label>
                <textarea
                  rows={2}
                  required
                  value={prizeForm.description}
                  onChange={(e) => setPrizeForm({ ...prizeForm, description: e.target.value })}
                  placeholder="Details regarding eligibility, selection criteria, and presentation..."
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowPrizeForm(false)}
                  className="px-4 py-2 rounded-xl text-xs font-bold text-[#795548]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold border border-[#D4AF37]/50"
                >
                  Publish Prize
                </button>
              </div>
            </form>
          )}

          <div className="space-y-3">
            {prizes.length === 0 ? (
              <EmptyState
                icon={Trophy}
                title="No Prizes Declared"
                description="Declare official movement awards and incentives. No fake numbers will be displayed to users."
              />
            ) : (
              prizes.map((p) => (
                <div key={p.id} className="p-4 rounded-xl bg-white border border-[#2C1810]/10 flex items-center justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-[#2C1810]">{p.title}</span>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#F7F4EE] text-[#5D4037]">
                        {p.status}
                      </span>
                    </div>
                    <p className="text-xs text-[#795548] line-clamp-1 mt-0.5">{p.description}</p>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <span className="text-xs font-black text-[#2C1810] bg-[#F7F4EE] px-2.5 py-1 rounded">
                      {p.value}
                    </span>
                    <button
                      onClick={() => handleDeletePrize(p.id)}
                      className="p-1.5 rounded-lg text-red-600 hover:bg-red-50"
                      title="Delete Prize"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Tab 4: Administrator Management */}
      {activeTab === 'admins' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold text-[#2C1810]">Movement Administrators</h2>
              <p className="text-xs text-[#795548]">Appoint authorized admins to review proof. Only Top Admins can appoint or revoke admins.</p>
            </div>

            <form onSubmit={handleAddAdmin} className="flex items-center gap-2">
              <input
                type="email"
                required
                placeholder="admin.email@example.com"
                value={newAdminEmail}
                onChange={(e) => setNewAdminEmail(e.target.value)}
                className="px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810] w-64"
              />
              <button
                type="submit"
                className="px-4 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] border border-[#D4AF37]/50 whitespace-nowrap cursor-pointer"
              >
                Add Admin
              </button>
            </form>
          </div>

          <div className="rounded-2xl bg-white border border-[#2C1810]/10 overflow-x-auto shadow-xs">
            <table className="w-full text-left text-xs min-w-[620px]">
              <thead className="bg-[#F7F4EE] border-b border-[#2C1810]/10 text-[#5D4037] uppercase font-bold text-[10px]">
                <tr>
                  <th className="px-4 py-2.5">Administrator</th>
                  <th className="px-4 py-2.5">Role</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Appointed Date</th>
                  <th className="px-4 py-2.5 text-right">Administrative Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2C1810]/5">
                {admins.map((admin) => {
                  const isSelf = admin.userId === user?.id || admin.role === 'TOP_ADMIN';
                  return (
                    <tr key={admin.adminId} className="hover:bg-[#FDFBF7] transition-colors">
                      <td className="px-4 py-3 font-semibold text-[#2C1810]">
                        <div className="font-bold text-xs text-[#2C1810]">{admin.name}</div>
                        <div className="text-[#8D6E63] text-[11px] font-normal">{admin.email}</div>
                      </td>
                      <td className="px-4 py-3">
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810] text-[#D4AF37]">
                          {admin.role}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`text-[10px] font-extrabold px-2.5 py-1 rounded-full inline-flex items-center gap-1 border ${
                            admin.status === 'ACTIVE'
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : 'bg-rose-50 text-rose-800 border-rose-200'
                          }`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${admin.status === 'ACTIVE' ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                          {admin.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-[#795548] text-xs">
                        {new Date(admin.createdAt).toLocaleDateString()}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {!isSelf ? (
                          <div className="flex items-center justify-end gap-2">
                            {/* Prominent Deactivate / Activate Button */}
                            <button
                              type="button"
                              onClick={() => handleToggleAdminStatus(admin)}
                              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all shadow-xs flex items-center gap-1.5 cursor-pointer border ${
                                admin.status === 'ACTIVE'
                                  ? 'bg-rose-50 text-rose-700 hover:bg-rose-100 border-rose-300 active:scale-95'
                                  : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border-emerald-300 active:scale-95'
                              }`}
                              title={admin.status === 'ACTIVE' ? 'Deactivate this administrator' : 'Activate this administrator'}
                            >
                              {admin.status === 'ACTIVE' ? (
                                <>
                                  <XCircle className="w-3.5 h-3.5 text-rose-600" />
                                  <span>Deactivate</span>
                                </>
                              ) : (
                                <>
                                  <CheckCircle className="w-3.5 h-3.5 text-emerald-600" />
                                  <span>Activate</span>
                                </>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveAdmin(admin)}
                              className="px-2.5 py-1.5 rounded-xl border border-red-200 text-red-600 hover:bg-red-50 text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                              title="Revoke Administrator Access"
                            >
                              <UserX className="w-3.5 h-3.5" />
                              <span className="hidden sm:inline">Revoke</span>
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-[#8D6E63] font-semibold italic px-2 py-1 bg-amber-50 rounded-lg border border-amber-200">
                            Owner Authority
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 5: Impact Calculation Settings */}
      {activeTab === 'impact' && impactSettings && (
        <form onSubmit={handleSaveImpactSettings} className="rounded-2xl bg-white border border-[#2C1810]/10 p-6 md:p-8 space-y-6">
          <div>
            <h2 className="text-lg font-bold text-[#2C1810]">Environmental Impact Calculation Formulas</h2>
            <p className="text-xs text-[#795548]">
              Configure the scientific parameters used to compute plastic bags eliminated and CO₂ equivalent greenhouse gas offsets. Changes recalculate verified statistics across the entire movement.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                Plastic Bags Avoided per Verified Trip
              </label>
              <input
                type="number"
                min={1}
                max={1}
                readOnly
                value={1}
                className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] font-bold opacity-80 cursor-not-allowed"
              />
              <p className="text-[11px] text-[#8D6E63] mt-1">Fixed rule: each verified reusable bag trip equals 1 plastic bag avoided.</p>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                Default Verified Points per Action
              </label>
              <input
                type="number"
                min={1}
                max={100}
                value={impactSettings.pointsPerApprovedAction}
                onChange={(e) =>
                  setImpactSettings({ ...impactSettings, pointsPerApprovedAction: parseInt(e.target.value) || 10 })
                }
                className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] font-bold"
              />
              <p className="text-[11px] text-[#8D6E63] mt-1">Movement score awarded to user profile upon approval.</p>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                CO₂e Avoided per Bag (Minimum Grams)
              </label>
              <input
                type="number"
                min={1}
                value={impactSettings.co2eMinGramsPerBag}
                onChange={(e) =>
                  setImpactSettings({ ...impactSettings, co2eMinGramsPerBag: parseInt(e.target.value) || 15 })
                }
                className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] font-bold"
              />
              <p className="text-[11px] text-[#8D6E63] mt-1">Standard conservative lifecycle factor per bag.</p>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                CO₂e Avoided per Bag (Maximum Grams)
              </label>
              <input
                type="number"
                min={1}
                value={impactSettings.co2eMaxGramsPerBag}
                onChange={(e) =>
                  setImpactSettings({ ...impactSettings, co2eMaxGramsPerBag: parseInt(e.target.value) || 33 })
                }
                className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] font-bold"
              />
              <p className="text-[11px] text-[#8D6E63] mt-1">Upper lifecycle boundary including disposal emission.</p>
            </div>
          </div>

          <div className="pt-4 border-t border-[#2C1810]/10 flex justify-end">
            <button
              type="submit"
              className="px-5 py-2.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-all border border-[#D4AF37]/50 flex items-center gap-2 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>Save & Recalculate Movement Figures</span>
            </button>
          </div>
        </form>
      )}

      {/* Tab 6: Organization Profile & Appearance Manager */}
      {activeTab === 'organization' && orgProfile && (
        <div className="space-y-6">
        <form onSubmit={handleSaveOrgProfile} className="rounded-2xl bg-white border border-[#2C1810]/10 p-6 md:p-8 space-y-6">
          <div className="border-b border-[#2C1810]/10 pb-4">
            <h2 className="text-xl font-bold text-[#2C1810]">Organization Profile & Brand Settings</h2>
            <p className="text-xs text-[#795548] mt-1">
              Configure official movement identity, brand logo, mission statement, contact channels, and registration information.
            </p>
          </div>

          {/* 1. ORGANIZATION LOGO */}
          <div className="p-5 rounded-2xl bg-[#FDFBF7] border border-[#2C1810]/10 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider">
                  1. Organization Logo
                </label>
                <p className="text-[11px] text-[#795548]">
                  Workflow: Current Logo → Change/Upload Logo → Preview → Save. Responsive high-resolution brand asset.
                </p>
              </div>

              {logoPreview && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#856404] bg-[#FFF3CD] border border-[#FFEEBA] px-2.5 py-1 rounded-full w-fit">
                  <AlertCircle className="w-3 h-3" />
                  <span>Previewing New Logo (Pending Save)</span>
                </span>
              )}
            </div>

            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-5">
              {/* Logo Display Box */}
              <div className="relative w-24 h-24 rounded-2xl bg-white border border-[#2C1810]/15 p-2 flex items-center justify-center shrink-0 shadow-xs">
                <img
                  src={logoPreview || orgProfile.logoUrl || '/InShot_20260917_104142121.png'}
                  alt="Organization Logo"
                  className="w-full h-full object-contain select-none"
                  draggable={false}
                  onError={(e) => {
                    const target = e.currentTarget;
                    if (target.src !== window.location.origin + '/InShot_20260917_104142121.png') {
                      target.src = '/InShot_20260917_104142121.png';
                    }
                  }}
                />
              </div>

              {/* Upload & Actions */}
              <div className="flex-1 space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    id="org-logo-file-input"
                    type="file"
                    accept="image/png, image/jpeg, image/jpg, image/webp, image/svg+xml"
                    onChange={handleLogoFileChange}
                    className="hidden"
                  />
                  <label
                    htmlFor="org-logo-file-input"
                    className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-colors cursor-pointer border border-[#D4AF37]/40 shadow-xs"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>{logoPreview ? 'Choose Different Image' : 'Change / Upload Logo'}</span>
                  </label>

                  {logoPreview && (
                    <button
                      type="button"
                      onClick={handleDiscardLogoPreview}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white text-[#795548] text-xs font-semibold hover:bg-[#F5EFEB] border border-[#2C1810]/20 transition-colors cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>Discard Preview</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleResetToDefaultLogo}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white text-[#795548] text-xs font-semibold hover:bg-[#F5EFEB] border border-[#2C1810]/20 transition-colors cursor-pointer"
                    title="Restore default brand logo asset"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset to Default Logo</span>
                  </button>
                </div>

                <div className="pt-1">
                  <label className="block text-[11px] font-semibold text-[#5D4037] mb-1">
                    Or Enter Hosted Logo / Image URL:
                  </label>
                  <input
                    type="text"
                    value={logoPreview && !logoPreview.startsWith('data:') ? logoPreview : (orgProfile.logoUrl || '')}
                    onChange={(e) => {
                      const url = e.target.value.trim();
                      setLogoPreview(url);
                      setLogoUploadError(null);
                    }}
                    placeholder="https://example.com/logo.png or /InShot_20260917_104142121.png"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/15 text-xs text-[#2C1810] focus:outline-hidden focus:ring-1 focus:ring-[#D4AF37]"
                  />
                </div>

                <p className="text-[11px] text-[#8D6E63] leading-relaxed">
                  Upload official PNG, JPEG, SVG, or WEBP logo (max 15MB) or enter hosted URL. Logos are automatically optimized for high-DPI retina display.
                </p>

                {logoUploadError && (
                  <p className="text-xs text-red-600 flex items-center gap-1 font-medium">
                    <AlertCircle className="w-3.5 h-3.5" />
                    <span>{logoUploadError}</span>
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* 2, 3, 4, 10. CORE IDENTIFIERS */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                2. Organization Name
              </label>
              <input
                type="text"
                value={orgProfile.orgName}
                onChange={(e) => setOrgProfile({ ...orgProfile, orgName: e.target.value })}
                placeholder="e.g. Awareness Global"
                required
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                3. Movement Name
              </label>
              <input
                type="text"
                value={orgProfile.movementName}
                onChange={(e) => setOrgProfile({ ...orgProfile, movementName: e.target.value })}
                placeholder="e.g. Awareness Global Movement"
                required
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                4. Official Slogan
              </label>
              <input
                type="text"
                value={orgProfile.slogan}
                onChange={(e) => setOrgProfile({ ...orgProfile, slogan: e.target.value })}
                placeholder="e.g. Stay Aware"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                10. Organization Location / Country
              </label>
              <input
                type="text"
                value={orgProfile.location}
                onChange={(e) => setOrgProfile({ ...orgProfile, location: e.target.value })}
                placeholder="e.g. Global / Lagos, Nigeria"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>
          </div>

          {/* 5, 6. MISSION STATEMENT & SHORT DESCRIPTION */}
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                5. Mission Statement
              </label>
              <textarea
                rows={3}
                value={orgProfile.mission}
                onChange={(e) => setOrgProfile({ ...orgProfile, mission: e.target.value })}
                placeholder="e.g. Unite the world through awareness to help solve global issues..."
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                6. Short Organization Description
              </label>
              <textarea
                rows={3}
                value={orgProfile.description}
                onChange={(e) => setOrgProfile({ ...orgProfile, description: e.target.value })}
                placeholder="Short summary of the organization's environmental mission and public purpose..."
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>
          </div>

          {/* 7, 8. CONTACT EMAIL & OFFICIAL WEBSITE */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                7. Contact Email
              </label>
              <input
                type="email"
                value={orgProfile.contactEmail}
                onChange={(e) => setOrgProfile({ ...orgProfile, contactEmail: e.target.value })}
                placeholder="e.g. movement@awarenessglobal.org"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                8. Official Website
              </label>
              <input
                type="url"
                value={orgProfile.website}
                onChange={(e) => setOrgProfile({ ...orgProfile, website: e.target.value })}
                placeholder="e.g. https://sites.google.com/view/awarenessglobal/home"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>
          </div>

          {/* 9. SOCIAL MEDIA LINKS */}
          <div className="p-4 rounded-2xl bg-[#FDFBF7] border border-[#2C1810]/10 space-y-3">
            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase">
                9. Social Media Links
              </label>
              <p className="text-[11px] text-[#795548]">Official platform and community accounts.</p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-[#2C1810] mb-0.5">Facebook</label>
                <input
                  type="url"
                  value={orgProfile.socialLinks?.facebook || ''}
                  onChange={(e) =>
                    setOrgProfile({
                      ...orgProfile,
                      socialLinks: { ...orgProfile.socialLinks, facebook: e.target.value },
                    })
                  }
                  placeholder="https://facebook.com/AwarenessGlobal"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-[#2C1810] mb-0.5">Twitter / X</label>
                <input
                  type="url"
                  value={orgProfile.socialLinks?.twitter || ''}
                  onChange={(e) =>
                    setOrgProfile({
                      ...orgProfile,
                      socialLinks: { ...orgProfile.socialLinks, twitter: e.target.value },
                    })
                  }
                  placeholder="https://twitter.com/AwarenessGlobal"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-[#2C1810] mb-0.5">Instagram</label>
                <input
                  type="url"
                  value={orgProfile.socialLinks?.instagram || ''}
                  onChange={(e) =>
                    setOrgProfile({
                      ...orgProfile,
                      socialLinks: { ...orgProfile.socialLinks, instagram: e.target.value },
                    })
                  }
                  placeholder="https://instagram.com/AwarenessGlobal"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-[#2C1810] mb-0.5">LinkedIn</label>
                <input
                  type="url"
                  value={orgProfile.socialLinks?.linkedin || ''}
                  onChange={(e) =>
                    setOrgProfile({
                      ...orgProfile,
                      socialLinks: { ...orgProfile.socialLinks, linkedin: e.target.value },
                    })
                  }
                  placeholder="https://linkedin.com/company/awarenessglobal"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold text-[#2C1810] mb-0.5">YouTube</label>
                <input
                  type="url"
                  value={orgProfile.socialLinks?.youtube || ''}
                  onChange={(e) =>
                    setOrgProfile({
                      ...orgProfile,
                      socialLinks: { ...orgProfile.socialLinks, youtube: e.target.value },
                    })
                  }
                  placeholder="https://youtube.com/@AwarenessGlobal"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>
            </div>
          </div>

          {/* 11. ORGANIZATION / REGISTRATION INFORMATION */}
          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
              11. Organization / Registration Information
            </label>
            <textarea
              rows={2}
              value={orgProfile.registrationInfo || ''}
              onChange={(e) => setOrgProfile({ ...orgProfile, registrationInfo: e.target.value })}
              placeholder="e.g. Registered Non-Profit Environmental Behavioral-Change Movement / Incorporation #..."
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
            />
          </div>

          {/* Submit Action */}
          <div className="pt-4 border-t border-[#2C1810]/10 flex flex-col sm:flex-row items-center justify-between gap-3">
            <p className="text-[11px] text-[#795548]">
              {orgProfile.updatedAt ? `Last saved: ${new Date(orgProfile.updatedAt).toLocaleString()}` : 'Not yet updated'}
            </p>

            <button
              type="submit"
              disabled={isLoading || isUploadingLogo}
              className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-all border border-[#D4AF37]/50 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-xs"
            >
              {isLoading || isUploadingLogo ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>{isUploadingLogo ? 'Saving Logo...' : 'Saving Changes...'}</span>
                </>
              ) : (
                <>
                  <Save className="w-4 h-4" />
                  <span>Save Organization Profile</span>
                </>
              )}
            </button>
          </div>
        </form>

        <AppearanceManagerSection
          publishedAppearance={publishedAppearance}
          previewAppearance={previewAppearance}
          adminEmail={user?.email}
          onStartPreview={(config) => onStartAppearancePreview?.(config)}
          onCancelPreview={() => onCancelAppearancePreview?.()}
          onPublishAppearance={async (config) => {
            if (onPublishAppearance) {
              await onPublishAppearance(config);
            }
          }}
        />
        </div>
      )}

      {/* Tab 7: Banking & Payment Settings */}
      {activeTab === 'payment' && paymentSettings && (
        <form onSubmit={handleSavePaymentSettings} className="rounded-2xl bg-white border border-[#2C1810]/10 p-6 md:p-8 space-y-4">
          <div>
            <h2 className="text-lg font-bold text-[#2C1810]">Banking & Payment Configuration</h2>
            <p className="text-xs text-[#795548]">
              Manage disbursement and contribution settings. Public instructions are visible to members; private notes are strictly viewable by Top Admin.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">Bank / Institution Provider</label>
              <input
                type="text"
                value={paymentSettings.bankOrProvider}
                onChange={(e) => setPaymentSettings({ ...paymentSettings, bankOrProvider: e.target.value })}
                className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">Public Support Notice</label>
              <input
                type="text"
                value={paymentSettings.publicSupportNotice}
                onChange={(e) => setPaymentSettings({ ...paymentSettings, publicSupportNotice: e.target.value })}
                className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810]"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">Public Instructions</label>
            <textarea
              rows={2}
              value={paymentSettings.publicInstructions}
              onChange={(e) => setPaymentSettings({ ...paymentSettings, publicInstructions: e.target.value })}
              className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810]"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
              Private Account Details & Internal Banking Notes (Top Admin Only)
            </label>
            <textarea
              rows={2}
              value={paymentSettings.privateNotes || ''}
              onChange={(e) => setPaymentSettings({ ...paymentSettings, privateNotes: e.target.value })}
              placeholder="Private routing instructions or banking reference numbers..."
              className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] font-mono"
            />
          </div>

          <div className="pt-4 border-t border-[#2C1810]/10 flex justify-end">
            <button
              type="submit"
              className="px-5 py-2.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-all border border-[#D4AF37]/50 flex items-center gap-2 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>Save Payment Configuration</span>
            </button>
          </div>
        </form>
      )}

      {/* Tab 8: Member Roster */}
      {activeTab === 'users' && (
        <div className="rounded-2xl bg-white border border-[#2C1810]/10 overflow-hidden">
          <div className="p-4 border-b border-[#2C1810]/10 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <h3 className="text-xs font-bold uppercase text-[#2C1810]">
                Registered Movement Accounts ({sortedRegisteredUsers.length})
              </h3>
              <p className="text-[11px] text-[#8D6E63] sm:hidden mt-0.5">
                Swipe left or right on the table to view emails and account details.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRestoreSystemAndRoster()}
                disabled={isRestoringSystem || isRestoringRankings || isRecoveringUsers}
                className="px-3 py-1.5 rounded-xl bg-[#D4AF37] text-[#2C1810] hover:bg-[#c9a32f] text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Trophy className={`w-3.5 h-3.5 ${isRestoringSystem ? 'animate-pulse' : ''}`} />
                <span>{isRestoringSystem ? 'Restoring Roster...' : 'Restore Roster & Stats'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRestoreRankingData()}
                disabled={isRestoringRankings || isRestoringSystem}
                className="px-3 py-1.5 rounded-xl bg-white border border-[#2C1810]/15 text-[#2C1810] hover:border-[#D4AF37] text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Trophy className={`w-3.5 h-3.5 text-[#D4AF37] ${isRestoringRankings ? 'animate-pulse' : ''}`} />
                <span>{isRestoringRankings ? 'Restoring Rankings...' : 'Restore Ranking Data'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRecoverUserAccounts(false)}
                disabled={isRecoveringUsers || isRestoringSystem}
                className="px-3 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] hover:bg-[#3E2723] text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <RotateCcw className={`w-3.5 h-3.5 ${isRecoveringUsers ? 'animate-spin' : ''}`} />
                <span>{isRecoveringUsers ? 'Recovering...' : 'Recover Dates & Emails'}</span>
              </button>
              <span className="text-[11px] text-[#8D6E63]">No simulated members. Only verified accounts.</span>
            </div>
          </div>

          <div className="w-full overflow-x-auto touch-pan-x overscroll-x-contain">
            <table className="w-full min-w-[780px] text-left text-xs">
              <thead className="bg-[#F7F4EE] border-b border-[#2C1810]/10 text-[#5D4037] uppercase font-bold text-[10px]">
                <tr>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Member Name</th>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Classification</th>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Email</th>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Role</th>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Verified Points</th>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2C1810]/5">
                {sortedRegisteredUsers.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-6 py-8 text-center text-[#8D6E63]">
                      No accounts registered in database yet.
                    </td>
                  </tr>
                ) : (
                  sortedRegisteredUsers.map((u) => (
                    <tr key={u.id} className="hover:bg-[#FDFBF7]">
                      <td className="px-4 sm:px-6 py-3 font-semibold text-[#2C1810] whitespace-nowrap">{u.fullName}</td>
                      <td className="px-4 sm:px-6 py-3 whitespace-nowrap">
                        <MembershipBadgeIcon category={u.membershipCategory} showLabel size="sm" />
                      </td>
                      <td className="px-4 sm:px-6 py-3 text-[#5D4037] whitespace-nowrap select-all">
                        {u.email || <span className="text-[#8D6E63]">—</span>}
                      </td>
                      <td className="px-4 sm:px-6 py-3 whitespace-nowrap">
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#F7F4EE] text-[#2C1810]">
                          {u.role}
                        </span>
                      </td>
                      <td className="px-4 sm:px-6 py-3 whitespace-nowrap">
                        <span className="font-bold text-[#D4AF37] tabular-nums block">{u.verifiedPoints || 0}</span>
                        <span className="text-[10px] text-[#8D6E63] tabular-nums block">
                          {u.verifiedActionsCount || 0} actions • {u.verifiedBagsAvoided || 0} bags
                        </span>
                      </td>
                      <td className="px-4 sm:px-6 py-3 text-[#8D6E63] tabular-nums whitespace-nowrap">
                        {formatAccountCreatedDate(u.createdAt)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 9: Audit Trail */}
      {activeTab === 'audit' && (
        <div className="rounded-2xl bg-white border border-[#2C1810]/10 overflow-hidden">
          <div className="p-4 border-b border-[#2C1810]/10 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5">
            <div>
              <h3 className="text-xs font-bold uppercase text-[#2C1810]">
                System Administrative Audit Trail
              </h3>
              <p className="text-[11px] text-[#8D6E63] sm:hidden mt-0.5">
                Swipe left or right on the table to view full audit details.
              </p>
            </div>
            <span className="text-[11px] text-[#8D6E63]">Immutable log of administrative interventions</span>
          </div>

          <div className="w-full overflow-x-auto touch-pan-x overscroll-x-contain">
            <table className="w-full min-w-[700px] text-left text-xs">
              <thead className="bg-[#F7F4EE] border-b border-[#2C1810]/10 text-[#5D4037] uppercase font-bold text-[10px]">
                <tr>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Timestamp</th>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Administrator</th>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Action</th>
                  <th className="px-4 sm:px-6 py-3 whitespace-nowrap">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2C1810]/5">
                {auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-6 py-8 text-center text-[#8D6E63]">
                      No audit records logged yet.
                    </td>
                  </tr>
                ) : (
                  auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-[#FDFBF7]">
                      <td className="px-4 sm:px-6 py-3 whitespace-nowrap text-[#8D6E63] tabular-nums">
                        {new Date(log.timestamp).toLocaleString()}
                      </td>
                      <td className="px-4 sm:px-6 py-3 font-semibold text-[#2C1810] whitespace-nowrap">
                        {log.adminEmail}
                      </td>
                      <td className="px-4 sm:px-6 py-3 whitespace-nowrap">
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810]/5 text-[#2C1810]">
                          {log.action}
                        </span>
                      </td>
                      <td className="px-4 sm:px-6 py-3 text-[#5D4037] min-w-[260px] max-w-md">
                        {log.details}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 10: System Health & Full Diagnostics Inspector (TOP_ADMIN ONLY) */}
      {activeTab === 'health' && (
        <div className="space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white p-4 rounded-2xl border border-[#2C1810]/10 shadow-2xs">
            <div>
              <h2 className="text-base font-bold text-[#2C1810]">
                System Health &amp; Diagnostics Inspector (Top Admin)
              </h2>
              <p className="text-xs text-[#795548]">
                Server runtime readiness, Firestore connectivity/quota health, Cloudinary status, startup timings, and sync error telemetry (all credentials &amp; PII redacted).
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRestoreRankingData()}
                disabled={isRestoringRankings}
                className="px-3.5 py-2 rounded-xl bg-[#D4AF37] text-[#2C1810] hover:bg-[#c9a32f] text-xs font-bold flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Trophy className={`w-3.5 h-3.5 ${isRestoringRankings ? 'animate-pulse' : ''}`} />
                <span>{isRestoringRankings ? 'Restoring Rankings...' : 'Restore Ranking Data'}</span>
              </button>
              <button
                type="button"
                onClick={() => void loadTopAdminHealthDiagnostics()}
                disabled={isLoadingHealth}
                className="px-3.5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] hover:bg-[#3E2723] text-xs font-bold flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoadingHealth ? 'animate-spin' : ''}`} />
                <span>Run Diagnostics Refresh</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10">
              <span className="text-[11px] font-bold uppercase text-[#8D6E63] block">Overall Status</span>
              <span className="text-xl font-black text-[#2C1810] mt-1 block">
                {serverHealthReport?.overallStatus || clientDiagnostics?.summary.overallStatus || 'HEALTHY'}
              </span>
              <span className="text-[11px] text-[#795548]">
                Client {clientDiagnostics?.summary.isOnline ?? true ? 'Online' : 'Offline'}
              </span>
            </div>
            <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10">
              <span className="text-[11px] font-bold uppercase text-[#8D6E63] block">Firestore Admin Probe</span>
              <span className="text-xl font-black text-[#2C1810] mt-1 block capitalize">
                {serverHealthReport?.services.database || 'checked'}
              </span>
              <span className="text-[11px] text-[#795548]">
                {serverHealthReport?.firebaseAdmin.firestoreLatencyMs !== null &&
                serverHealthReport?.firebaseAdmin.firestoreLatencyMs !== undefined
                  ? `Latency: ${serverHealthReport.firebaseAdmin.firestoreLatencyMs} ms`
                  : 'Latency unavailable'}
              </span>
            </div>
            <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10">
              <span className="text-[11px] font-bold uppercase text-[#8D6E63] block">Cache Hit / Read Docs</span>
              <span className="text-xl font-black text-[#2C1810] mt-1 block">
                {localFirstMetrics?.cacheHits || 0} hits • {localFirstMetrics?.staticVersionSkips || 0} skips
              </span>
              <span className="text-[11px] text-[#795548]">
                {localFirstMetrics?.firestoreReadDocsEstimated || 0} docs •{' '}
                {localFirstMetrics?.firestoreQueryCountEstimated || 0} queries •{' '}
                {localFirstMetrics?.realtimeReadDocsEstimated || 0} RT •{' '}
                {localFirstMetrics?.duplicateReadCallsEstimated || 0} dup
              </span>
            </div>
            <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10">
              <span className="text-[11px] font-bold uppercase text-[#8D6E63] block">Init &amp; Sync Health</span>
              <span className="text-xl font-black text-[#2C1810] mt-1 block">
                {clientDiagnostics?.duplicateInitializationCount || 0} dup init
              </span>
              <span className="text-[11px] text-[#795548]">
                Screen: {localFirstMetrics?.activeScreen || 'boot'} • {clientDiagnostics?.quotaErrors.length || 0} quota • {clientDiagnostics?.syncErrors.length || 0} sync errs
              </span>
            </div>
          </div>

          {serverHealthReport && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10 space-y-2 text-xs">
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-[#2C1810]">
                  Server Runtime &amp; Cloudinary Readiness
                </h3>
                <div className="grid grid-cols-2 gap-2 text-[#5D4037]">
                  <div>Runtime: <strong className="text-[#2C1810]">{serverHealthReport.runtime.nodeVersion}</strong></div>
                  <div>Environment: <strong className="text-[#2C1810]">{serverHealthReport.runtime.environment}</strong></div>
                  <div>Uptime: <strong className="text-[#2C1810]">{serverHealthReport.runtime.uptimeSeconds}s</strong></div>
                  <div>Memory RSS / Heap: <strong className="text-[#2C1810]">{serverHealthReport.runtime.memoryRssMb} / {serverHealthReport.runtime.heapUsedMb} MB</strong></div>
                  <div>Cloudinary Configured: <strong className="text-[#2C1810]">{serverHealthReport.cloudinary.configured ? 'Yes' : 'No'}</strong></div>
                  <div>Storage Used: <strong className="text-[#2C1810]">{Math.round((localFirstMetrics?.storageBytesUsed || 0) / 1024)} KB</strong></div>
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10 space-y-2 text-xs">
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-[#2C1810]">
                  Firebase Admin &amp; Named Database Check
                </h3>
                <div className="grid grid-cols-2 gap-2 text-[#5D4037]">
                  <div>Project: <strong className="text-[#2C1810]">{serverHealthReport.firebaseAdmin.projectId}</strong></div>
                  <div>Service Creds: <strong className="text-[#2C1810]">{serverHealthReport.firebaseAdmin.credentialsConfigured ? 'Ready' : 'Fallback'}</strong></div>
                  <div>Auth Ready: <strong className="text-[#2C1810]">{serverHealthReport.firebaseAdmin.authReady ? 'Yes' : 'No'}</strong></div>
                  <div>Push FCM: <strong className="text-[#2C1810]">{serverHealthReport.firebaseAdmin.fcmPermissionAvailable ? 'Available' : 'Limited'}</strong></div>
                </div>
                {serverHealthReport.firebaseAdmin.firestoreErrorSummary && (
                  <p className="text-[11px] text-amber-800 bg-amber-50 p-2 rounded-lg border border-amber-200">
                    {serverHealthReport.firebaseAdmin.firestoreErrorSummary}
                  </p>
                )}
              </div>
            </div>
          )}

          {clientDiagnostics && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10 space-y-2">
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-[#2C1810]">
                  Startup Performance &amp; Initialization Cycles ({clientDiagnostics.initializationCycles.length})
                </h3>
                <div className="text-xs text-[#5D4037] grid grid-cols-2 gap-2 pb-2 border-b border-[#2C1810]/10">
                  <div>Last Boot: <strong>{clientDiagnostics.performanceMetrics.lastBootDurationMs ?? '—'} ms</strong></div>
                  <div>Avg Startup: <strong>{clientDiagnostics.performanceMetrics.averageStartupMs ?? '—'} ms</strong></div>
                  <div>Cache Hydrate: <strong>{clientDiagnostics.performanceMetrics.lastCacheHydrationDurationMs ?? '—'} ms</strong></div>
                  <div>Remote Sync: <strong>{clientDiagnostics.performanceMetrics.lastRemoteSyncDurationMs ?? '—'} ms</strong></div>
                </div>
                <div className="max-h-48 overflow-y-auto space-y-1.5">
                  {clientDiagnostics.initializationCycles.length === 0 ? (
                    <p className="text-xs text-[#8D6E63]">No initialization cycles recorded yet.</p>
                  ) : (
                    clientDiagnostics.initializationCycles.map((cyc) => (
                      <div key={cyc.cycleId} className="p-2 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/10 text-[11px] flex items-center justify-between gap-2">
                        <span className="font-semibold text-[#2C1810] truncate">
                          {cyc.reason} • {new Date(cyc.startedAt).toLocaleTimeString()}
                        </span>
                        <span className={`px-2 py-0.5 rounded font-bold ${cyc.duplicateDetected ? 'bg-amber-100 text-amber-900' : 'bg-emerald-50 text-emerald-700'}`}>
                          {cyc.duplicateDetected ? 'Duplicate' : cyc.reinitialized ? 'Reinit' : 'Clean'} ({cyc.eventsCount})
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10 space-y-2">
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-[#2C1810]">
                  Recent Quota, Sync Lifecycle &amp; Errors
                </h3>
                <div className="max-h-56 overflow-y-auto space-y-1.5">
                  {(localFirstMetrics?.recentSyncEvents || [])
                    .slice()
                    .reverse()
                    .slice(0, 12)
                    .map((ev, idx) => (
                      <div key={`${ev.at}_${idx}`} className="p-2 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/10 text-[11px] flex items-center justify-between gap-2">
                        <span className="font-mono text-[#2C1810] truncate">
                          {ev.phase} • {ev.category} ({ev.mode || 'ok'}) @ {ev.screen}
                        </span>
                        <span className="text-[#8D6E63] shrink-0">
                          {typeof ev.deltaCount === 'number' ? `${ev.deltaCount}d ` : ''}
                          {new Date(ev.at).toLocaleTimeString()}
                        </span>
                      </div>
                    ))}
                  {[...clientDiagnostics.quotaErrors, ...clientDiagnostics.syncErrors]
                    .sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0))
                    .slice(0, 10)
                    .map((ev) => (
                      <div key={ev.id} className="p-2 rounded-lg bg-amber-50/70 border border-amber-200 text-[11px] space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-[#2C1810]">{ev.type}</span>
                          <span className="text-[#8D6E63]">{new Date(ev.timestamp).toLocaleTimeString()}</span>
                        </div>
                        {ev.errorSummary && <p className="text-[#795548]">{ev.errorSummary}</p>}
                      </div>
                    ))}
                  {(localFirstMetrics?.recentSyncEvents?.length || 0) === 0 &&
                    clientDiagnostics.quotaErrors.length + clientDiagnostics.syncErrors.length === 0 && (
                    <p className="text-xs text-emerald-700 font-semibold">
                      No sync lifecycle activity or errors recorded yet.
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          {localFirstMetrics && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                  <h3 className="text-xs font-extrabold uppercase tracking-wider text-[#2C1810]">
                    Firestore Read Attribution by Client Function
                  </h3>
                  <span className="text-[11px] text-[#795548]">
                    {localFirstMetrics.firestoreReadDocsEstimated} docs • {localFirstMetrics.firestoreQueryCountEstimated} queries • {localFirstMetrics.deduplicatedRequests} dedup
                  </span>
                </div>
                <p className="text-[11px] text-[#795548] leading-relaxed">
                  <strong>Metric Guide:</strong> <em>Est. Docs</em> counts client documents received per query (one-time vs <code>RT</code> listener), whereas Firebase Console <em>Enterprise Read Units</em> bill per 4 KiB read chunk across both client queries and server <code>/api/rankings</code> Admin SDK scans (<code>X-Rankings-Source</code>).
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[11px]">
                    <thead className="bg-[#F7F4EE] text-[#5D4037] uppercase font-bold text-[10px]">
                      <tr>
                        <th className="px-2.5 py-2">Origin / Category</th>
                        <th className="px-2.5 py-2">Screens</th>
                        <th className="px-2.5 py-2 text-right">Queries (Dup)</th>
                        <th className="px-2.5 py-2 text-right">Docs (RT)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#2C1810]/5">
                      {Object.values(localFirstMetrics.firestoreReadDetailsByOrigin || {}).length === 0 ? (
                        <tr>
                          <td colSpan={4} className="px-3 py-4 text-center text-[#8D6E63]">
                            No client Firestore reads recorded in this session yet.
                          </td>
                        </tr>
                      ) : (
                        Object.values(localFirstMetrics.firestoreReadDetailsByOrigin || {})
                          .sort((a, b) => (b.docs - a.docs) || (b.requests - a.requests))
                          .map((detail) => (
                            <tr key={detail.origin}>
                              <td className="px-2.5 py-1.5 font-mono text-[#2C1810]">
                                <div>{detail.origin}</div>
                                <span className="text-[10px] font-sans text-[#8D6E63]">{detail.category}</span>
                              </td>
                              <td className="px-2.5 py-1.5 text-[#5D4037]">{detail.screens.join(', ') || '—'}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums text-[#5D4037]">
                                {detail.requests}{detail.duplicateCalls > 0 ? ` (${detail.duplicateCalls})` : ''}
                              </td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums font-bold text-[#2C1810]">
                                {detail.docs}{detail.realtimeDocs > 0 ? ` (${detail.realtimeDocs})` : ''}
                              </td>
                            </tr>
                          ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-white border border-[#2C1810]/10 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                  <h3 className="text-xs font-extrabold uppercase tracking-wider text-[#2C1810]">
                    Firestore Write Attribution by Client Function
                  </h3>
                  <span className="text-[11px] text-[#795548]">
                    Session Est: {localFirstMetrics.firestoreWriteDocsEstimated} write ops
                  </span>
                </div>
                <p className="text-[11px] text-[#795548] leading-relaxed">
                  Tracks live client Firestore write operations per function. Startup push token syncs, unchanged{' '}
                  <code>settings/rankingsSnapshot</code> recomputes, idle 15-minute badge syncs, and non-admin
                  challenge expiration sweeps are deduplicated to prevent write spikes.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[11px]">
                    <thead className="bg-[#F7F4EE] text-[#5D4037] uppercase font-bold text-[10px]">
                      <tr>
                        <th className="px-3 py-2">Write Origin</th>
                        <th className="px-3 py-2 text-right">Requests</th>
                        <th className="px-3 py-2 text-right">Est. Docs Written</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#2C1810]/5">
                      {Object.entries(localFirstMetrics.firestoreWritesByOrigin || {}).length === 0 ? (
                        <tr>
                          <td colSpan={3} className="px-3 py-4 text-center text-[#8D6E63]">
                            No client Firestore writes recorded in this session yet.
                          </td>
                        </tr>
                      ) : (
                        Object.entries(localFirstMetrics.firestoreWritesByOrigin || {})
                          .sort((a, b) => (b[1].docs - a[1].docs) || (b[1].requests - a[1].requests))
                          .map(([origin, stat]) => (
                            <tr key={origin}>
                              <td className="px-3 py-1.5 font-mono text-[#2C1810]">{origin}</td>
                              <td className="px-3 py-1.5 text-right tabular-nums text-[#5D4037]">{stat.requests}</td>
                              <td className="px-3 py-1.5 text-right tabular-nums font-bold text-[#2C1810]">{stat.docs}</td>
                            </tr>
                          ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Peer Review Inspector & Top Admin Override Modal */}
      {overrideModalSub && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-2xl bg-[#fbf7ed] border border-[#D4AF37]/60 shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-[#2C1810] text-[#FDFBF7] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Scale className="w-4 h-4 text-[#D4AF37]" />
                <h3 className="text-sm font-bold">Peer Review Breakdown & Override</h3>
              </div>
              <button
                type="button"
                onClick={() => setOverrideModalSub(null)}
                className="p-1 rounded-lg hover:bg-white/10 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmOverride} className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
              <div className="p-3 rounded-xl bg-white border border-[#2C1810]/10 text-xs space-y-1">
                <p className="font-bold text-[#2C1810]">
                  {overrideModalSub.userName} ({overrideModalSub.challengeTitle || 'Challenge'})
                </p>
                <p className="text-[#795548]">
                  Current Status: <strong>{overrideModalSub.status}</strong> • Fixed Challenge Points:{' '}
                  <strong>{getFixedSubmissionPoints(overrideModalSub)} pts</strong>
                </p>
                {overrideModalSub.calculatedPeerPoints !== undefined && (
                  <p className="text-[#5D4037]">
                    Peer Score Formula: {overrideModalSub.calculatedPeerPoints} pts (Status:{' '}
                    {overrideModalSub.peerReviewStatus})
                  </p>
                )}
              </div>

              {overrideModalSub.integrityFlag?.matchFound && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
                  <strong className="flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 text-amber-700" />
                    <span>Integrity Match ({overrideModalSub.integrityFlag.similarityPercent || 95}%)</span>
                  </strong>
                  <p className="text-[11px]">{overrideModalSub.integrityFlag.message}</p>
                </div>
              )}

              <div className="space-y-2">
                <h4 className="text-[11px] font-bold uppercase text-[#5D4037]">
                  Recorded Peer Votes ({(overrideModalSub.peerReviewVotes || []).length})
                </h4>
                {(overrideModalSub.peerReviewVotes || []).length === 0 ? (
                  <p className="text-xs text-[#8D6E63] italic">No peer votes cast yet.</p>
                ) : (
                  <div className="space-y-1.5 max-h-40 overflow-y-auto">
                    {(overrideModalSub.peerReviewVotes || []).map((v, idx) => (
                      <div
                        key={v.id || idx}
                        className="p-2.5 rounded-xl bg-white border border-[#2C1810]/10 text-[11px] flex items-center justify-between gap-2"
                      >
                        <div>
                          <span className="font-bold text-[#2C1810]">{v.reviewerName || v.reviewerId}</span>
                          {v.comment && <p className="text-[#795548] mt-0.5">{v.comment}</p>}
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded font-bold shrink-0 ${
                            v.decision === 'APPROVE'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-rose-100 text-rose-800'
                          }`}
                        >
                          {v.decision}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {overrideModalSub.editHistory && overrideModalSub.editHistory.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-[11px] font-bold uppercase text-[#5D4037]">
                    Submission Edit History ({overrideModalSub.editHistory.length})
                  </h4>
                  <div className="space-y-1 max-h-28 overflow-y-auto">
                    {overrideModalSub.editHistory.map((eh, idx) => (
                      <div
                        key={idx}
                        className="p-2 rounded-lg bg-white border border-[#2C1810]/10 text-[11px] text-[#5D4037]"
                      >
                        <strong>{new Date(eh.editedAt).toLocaleString()}</strong>: Prior status {eh.previousStatus} ({eh.previousPoints || 0} pts, {eh.resetReviewsCount || 0} votes reset)
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {overrideModalSub.overrideHistory && overrideModalSub.overrideHistory.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-[11px] font-bold uppercase text-[#5D4037]">Override History</h4>
                  <div className="space-y-1 max-h-28 overflow-y-auto">
                    {overrideModalSub.overrideHistory.map((h, idx) => (
                      <div
                        key={idx}
                        className="p-2 rounded-lg bg-amber-50/70 border border-amber-200 text-[11px] text-[#5D4037]"
                      >
                        <strong>{h.adminEmail}</strong>{h.adminRole ? ` (${h.adminRole})` : ''}: {h.previousStatus} → {h.newStatus} ({h.previousPoints} →{' '}
                        {h.newPoints} pts) — {h.note}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setOverrideStatus('APPROVED')}
                  className={`py-2 rounded-xl text-xs font-bold border cursor-pointer ${
                    overrideStatus === 'APPROVED'
                      ? 'bg-emerald-600 text-white border-emerald-700'
                      : 'bg-white text-[#2C1810] border-[#2C1810]/15'
                  }`}
                >
                  Approve (+{getFixedSubmissionPoints(overrideModalSub)} pts)
                </button>
                <button
                  type="button"
                  onClick={() => setOverrideStatus('REJECTED')}
                  className={`py-2 rounded-xl text-xs font-bold border cursor-pointer ${
                    overrideStatus === 'REJECTED'
                      ? 'bg-rose-600 text-white border-rose-700'
                      : 'bg-white text-[#2C1810] border-[#2C1810]/15'
                  }`}
                >
                  Reject (0 pts / Reverse)
                </button>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#2C1810] mb-1">
                  Override Justification Note
                </label>
                <textarea
                  rows={2}
                  required
                  value={overrideNote}
                  onChange={(e) => setOverrideNote(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setOverrideModalSub(null)}
                  className="px-4 py-2 rounded-xl text-xs font-bold text-[#795548] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isProcessingOverride}
                  className="px-5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold border border-[#D4AF37]/50 cursor-pointer disabled:opacity-50"
                >
                  {isProcessingOverride ? 'Applying Override...' : 'Confirm Override'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Interactive Photo Lightbox Popup */}
      {selectedModalSubmission && (
        <ImageModal
          isOpen={!!selectedModalSubmission}
          onClose={() => setSelectedModalSubmission(null)}
          imageUrl={selectedModalSubmission.proofImageUrl || selectedModalSubmission.evidenceUrl || ''}
          title={`Evidence Inspection - ${selectedModalSubmission.actionType.replace(/_/g, ' ')}`}
          submitterName={selectedModalSubmission.userName}
          submitterEmail={selectedModalSubmission.userEmail}
          submittedAt={selectedModalSubmission.submittedAt}
          actionType={selectedModalSubmission.actionType}
          cloudinaryPublicId={selectedModalSubmission.cloudinaryPublicId}
          status={selectedModalSubmission.status}
        />
      )}
    </div>
  );
};
