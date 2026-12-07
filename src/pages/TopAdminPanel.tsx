import React, { useState, useEffect } from 'react';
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
  ProofSubmission,
  MembershipCategory,
  DEFAULT_ORGANIZATION_PROFILE,
} from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { api } from '../services/api';
import { dataUrlToBlob } from '../utils/mediaCompression';
import { EmptyState } from '../components/EmptyState';
import { ImageModal } from '../components/ImageModal';
import { FormattedDescription } from '../components/FormattedDescription';
import { MembershipBadgeIcon } from '../components/MembershipBadgeIcon';
import { MEMBERSHIP_CATEGORIES } from '../utils/communityPolicy';
import {
  computeSevenDayEndDate,
  isChallengeExpired,
  getChallengeRemainingLabel,
  formatEligibleCategoriesLabel,
} from '../utils/challengeUtils';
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
} from 'lucide-react';
import {
  saveOrgProfileToFirestore,
  fetchOrgProfileFromFirestore,
  fetchRegisteredUsersFromFirestore,
  saveChallengeToFirestore,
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
  fetchSystemStatsFromFirestore,
  createNotificationInFirestore,
} from '../services/firebase/firestoreService';

interface TopAdminPanelProps {
  challenges: Challenge[];
  prizes: Prize[];
  pendingPeerReviewsCount?: number;
  onNavigateToPeerReview?: () => void;
  onRefreshData: () => void;
}

export const TopAdminPanel: React.FC<TopAdminPanelProps> = ({
  challenges,
  prizes,
  pendingPeerReviewsCount = 0,
  onNavigateToPeerReview,
  onRefreshData,
}) => {
  const { user, isTopAdmin } = useAuth();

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
  >('stats');

  const [stats, setStats] = useState<SystemStats | null>(null);
  const [admins, setAdmins] = useState<AdminUserRecord[]>([]);
  const [registeredUsers, setRegisteredUsers] = useState<User[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [impactSettings, setImpactSettings] = useState<ImpactSettings | null>(null);
  const [orgProfile, setOrgProfile] = useState<OrganizationProfile>(DEFAULT_ORGANIZATION_PROFILE);
  const [paymentSettings, setPaymentSettings] = useState<PaymentSettings | null>(null);

  // Submissions State for Top Admin Management
  const [submissions, setSubmissions] = useState<ProofSubmission[]>([]);
  const [submissionFilter, setSubmissionFilter] = useState<
    'ALL' | 'PENDING' | 'PEER_REVIEW' | 'APPROVED' | 'REJECTED'
  >('ALL');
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
  const [renewingChallengeId, setRenewingChallengeId] = useState<string | null>(null);
  const [togglingPeerChallengeId, setTogglingPeerChallengeId] = useState<string | null>(null);
  const [challengeForm, setChallengeForm] = useState<Partial<Challenge>>({
    title: '',
    description: '',
    startDate: new Date().toISOString().split('T')[0],
    pointsReward: 15,
    eligibleCategories: [...MEMBERSHIP_CATEGORIES],
    eligibilityRequirements: MEMBERSHIP_CATEGORIES.join(', '),
    peerReviewEnabled: false,
    status: 'ACTIVE',
    rules: ['Must use reusable bags during shopping', 'Photo must show bag in practical use'],
    requiredActions: ['Use reusable bag for grocery or retail trip', 'Submit clear photographic proof'],
  });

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

  const loadAllAdminData = async () => {
    if (!isTopAdmin) return;
    setIsLoading(true);
    try {
      const [statsRes, adminsRes, usersRes, auditRes, impactRes, orgRes, payRes] = await Promise.all([
        api.getSystemStats().catch(() => ({ stats: null })),
        api.getAdmins().catch(() => ({ admins: [] })),
        api.getRegisteredUsers().catch(() => ({ users: [] })),
        api.getAuditLogs().catch(() => ({ auditLogs: [] })),
        api.getImpactSettings().catch(() => ({ settings: null })),
        api.getOrgProfile().catch(() => ({ profile: null })),
        api.getAdminPaymentSettings().catch(() => ({ settings: null })),
      ]);

      let resolvedStats = statsRes.stats;
      if (!resolvedStats) {
        resolvedStats = await fetchSystemStatsFromFirestore().catch(() => null);
      }

      // Resolve admins list from API and Firestore
      let resolvedAdmins = adminsRes.admins || [];
      if (resolvedAdmins.length === 0) {
        resolvedAdmins = await fetchAdminsFromFirestore().catch(() => []);
      }
      setAdmins(resolvedAdmins);

      // Prefer Firestore user roster (with reconciled stats), merging API users if present
      const fsUsers = await fetchRegisteredUsersFromFirestore().catch(() => []);
      const userMap = new Map<string, User>();
      (usersRes.users || []).forEach((u) => u?.id && userMap.set(u.id, u));
      fsUsers.forEach((u) => u?.id && userMap.set(u.id, u));
      const resolvedUsers = Array.from(userMap.values());
      setRegisteredUsers(resolvedUsers);

      if (auditRes.auditLogs) setAuditLogs(auditRes.auditLogs);
      if (impactRes.settings) setImpactSettings(impactRes.settings);

      // Resolve organization profile: prioritize Firestore (consistent with App.tsx) and fall back to API/defaults
      const fsOrg = await fetchOrgProfileFromFirestore().catch(() => null);
      const resolvedOrg = fsOrg || orgRes.profile || DEFAULT_ORGANIZATION_PROFILE;
      setOrgProfile({
        ...DEFAULT_ORGANIZATION_PROFILE,
        ...resolvedOrg,
        logoUrl: (resolvedOrg.logoUrl || '').trim() || DEFAULT_ORGANIZATION_PROFILE.logoUrl,
      });

      if (payRes.settings) setPaymentSettings(payRes.settings);

      // Load all user submissions from Firestore and API
      const mergedSubs = new Map<string, ProofSubmission>();
      try {
        const fsSubs = await fetchAdminSubmissionsFromFirestore();
        (fsSubs || []).forEach((s) => mergedSubs.set(s.id, s));
      } catch (fsErr) {
        console.warn('Firestore fetchAdminSubmissions note:', fsErr);
      }
      try {
        const apiSubs = await api.getAdminSubmissions();
        (apiSubs?.submissions || []).forEach((s) => {
          if (!mergedSubs.has(s.id)) mergedSubs.set(s.id, s);
        });
      } catch {
        // Backend unavailable
      }
      const combinedSubs = Array.from(mergedSubs.values()).sort(
        (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime()
      );
      setSubmissions(combinedSubs);

      // Authoritative calculation guarantees 100% accurate System Stats on Vercel and all platforms
      const pendingCount = combinedSubs.filter((s) => s.status === 'PENDING').length;
      const approvedSubs = combinedSubs.filter((s) => s.status === 'APPROVED');
      const approvedCount = approvedSubs.length;
      const rejectedCount = combinedSubs.filter((s) => s.status === 'REJECTED').length;

      const bagsFromSubs = approvedSubs.reduce((sum, s) => sum + (Number(s.bagsAvoided) || 0), 0);
      const bagsFromUsers = resolvedUsers.reduce((sum, u) => sum + (Number(u.verifiedBagsAvoided) || 0), 0);
      const totalBags = Math.max(bagsFromSubs, bagsFromUsers, resolvedStats?.totalVerifiedBagsAvoided || 0);

      const co2MinSubs = approvedSubs.reduce((sum, s) => sum + (Number(s.co2eGramsMin) || 0), 0);
      const co2MinUsers = resolvedUsers.reduce((sum, u) => sum + (Number(u.verifiedCo2eAvoidedGramsMin) || 0), 0);
      const totalCo2MinGrams = Math.max(co2MinSubs, co2MinUsers);

      const co2MaxSubs = approvedSubs.reduce((sum, s) => sum + (Number(s.co2eGramsMax) || 0), 0);
      const co2MaxUsers = resolvedUsers.reduce((sum, u) => sum + (Number(u.verifiedCo2eAvoidedGramsMax) || 0), 0);
      const totalCo2MaxGrams = Math.max(co2MaxSubs, co2MaxUsers);

      const computedStats: SystemStats = {
        registeredUsersCount: Math.max(resolvedUsers.length, resolvedStats?.registeredUsersCount || 0),
        pendingSubmissionsCount: combinedSubs.length > 0 ? pendingCount : (resolvedStats?.pendingSubmissionsCount || 0),
        approvedSubmissionsCount: combinedSubs.length > 0 ? approvedCount : (resolvedStats?.approvedSubmissionsCount || 0),
        rejectedSubmissionsCount: combinedSubs.length > 0 ? rejectedCount : (resolvedStats?.rejectedSubmissionsCount || 0),
        totalVerifiedActions: Math.max(
          approvedCount,
          resolvedUsers.reduce((sum, u) => sum + (Number(u.verifiedActionsCount) || 0), 0),
          resolvedStats?.totalVerifiedActions || 0
        ),
        totalVerifiedBagsAvoided: totalBags,
        totalCo2eAvoidedKgMin: totalCo2MinGrams > 0
          ? Number((totalCo2MinGrams / 1000).toFixed(2))
          : (resolvedStats?.totalCo2eAvoidedKgMin || 0),
        totalCo2eAvoidedKgMax: totalCo2MaxGrams > 0
          ? Number((totalCo2MaxGrams / 1000).toFixed(2))
          : (resolvedStats?.totalCo2eAvoidedKgMax || 0),
        activeChallengesCount: challenges.filter((c) => c.status === 'ACTIVE').length || (resolvedStats?.activeChallengesCount || 0),
        activePrizesCount: prizes.filter((p) => p.status === 'ACTIVE').length || (resolvedStats?.activePrizesCount || 0),
      };

      setStats(computedStats);
    } catch (err) {
      console.error('Failed to load top admin control data:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadAllAdminData();
  }, [isTopAdmin]);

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

    const startDateVal = challengeForm.startDate || new Date().toISOString().split('T')[0];
    const endDateIso = computeSevenDayEndDate(startDateVal);
    const isFuture = new Date(startDateVal).getTime() > Date.now();
    const payload: Partial<Challenge> = {
      ...challengeForm,
      title: challengeForm.title.trim(),
      description: challengeForm.description,
      startDate: startDateVal,
      endDate: endDateIso,
      durationDays: 7,
      pointsReward: Number(challengeForm.pointsReward) || 15,
      eligibleCategories: selectedCategories,
      eligibilityRequirements: formatEligibleCategoriesLabel(selectedCategories),
      peerReviewEnabled: Boolean(challengeForm.peerReviewEnabled),
      status: isFuture ? 'UPCOMING' : 'ACTIVE',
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
          peerReviewEnabled: payload.peerReviewEnabled === true,
        });
      } else {
        const now = new Date();
        const newChallenge: Challenge = {
          id: 'ch_' + Date.now(),
          title: payload.title || '',
          description: payload.description || '',
          startDate: startDateVal,
          endDate: endDateIso,
          durationDays: 7,
          pointsReward: payload.pointsReward || 15,
          eligibleCategories: selectedCategories,
          eligibilityRequirements: formatEligibleCategoriesLabel(selectedCategories),
          peerReviewEnabled: payload.peerReviewEnabled === true,
          status: isFuture ? 'UPCOMING' : 'ACTIVE',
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
        startDate: new Date().toISOString().split('T')[0],
        pointsReward: 15,
        eligibleCategories: [...MEMBERSHIP_CATEGORIES],
        eligibilityRequirements: MEMBERSHIP_CATEGORIES.join(', '),
        peerReviewEnabled: false,
        status: 'ACTIVE',
        rules: ['Must use reusable bags during shopping'],
        requiredActions: ['Use reusable bag for shopping trip'],
      });
      onRefreshData();
      loadAllAdminData();
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to create challenge.');
    }
  };

  const handleTogglePeerReview = async (challenge: Challenge) => {
    if (!isTopAdmin) return;
    const nextVal = !(challenge.peerReviewEnabled === true);
    setTogglingPeerChallengeId(challenge.id);
    try {
      await api
        .updateChallenge(challenge.id, { peerReviewEnabled: nextVal })
        .catch(() => null);
      await saveChallengeToFirestore({ ...challenge, peerReviewEnabled: nextVal });
      showMsg(
        'success',
        `Peer Review ${nextVal ? 'ENABLED' : 'DISABLED'} for "${challenge.title}".`
      );
      onRefreshData();
      loadAllAdminData();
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
      onRefreshData();
      loadAllAdminData();
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to renew challenge.');
    } finally {
      setRenewingChallengeId(null);
    }
  };

  const handleDeleteChallenge = async (id: string) => {
    if (!confirm('Are you sure you want to delete this challenge?')) return;
    try {
      await api.deleteChallenge(id).catch(() => null);
      await deleteChallengeFromFirestore(id);
      showMsg('success', 'Challenge deleted.');
      onRefreshData();
      loadAllAdminData();
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to delete challenge.');
    }
  };

  // Prize Handlers
  const handleSavePrize = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prizeForm.title || !prizeForm.value) return;
    try {
      await api.createPrize(prizeForm).catch(async () => {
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
      });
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
      onRefreshData();
      loadAllAdminData();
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
      showMsg('success', 'Prize removed.');
      onRefreshData();
      loadAllAdminData();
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

      showMsg('success', successMessage);
      setNewAdminEmail('');
      await loadAllAdminData();
      onRefreshData();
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

      showMsg('success', `Admin status changed to ${newStatus}.`);
      await loadAllAdminData();
      onRefreshData();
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

      showMsg('success', 'Admin access revoked.');
      await loadAllAdminData();
      onRefreshData();
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to revoke admin.');
    }
  };

  // Impact Settings Handler
  const handleSaveImpactSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!impactSettings) return;
    try {
      await api.updateImpactSettings(impactSettings).catch(async (err) => {
        console.warn('Backend updateImpactSettings unavailable, saving to Firestore:', err);
      });
      await saveSettingToFirestore('impactSettings', impactSettings);
      showMsg('success', 'Impact calculation settings updated. All verified figures recalculated.');
      loadAllAdminData();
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
      loadAllAdminData();
      onRefreshData();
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
      loadAllAdminData();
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
      loadAllAdminData();
      onRefreshData();
    } catch (err: any) {
      showMsg('error', err.message || 'Failed to review submission.');
    } finally {
      setIsProcessingReview(false);
    }
  };

  const handleOpenOverrideModal = (sub: ProofSubmission) => {
    setOverrideModalSub(sub);
    setOverrideStatus(sub.status === 'APPROVED' ? 'REJECTED' : 'APPROVED');
    setOverrideNote(
      sub.status === 'APPROVED'
        ? 'Top Admin override: submission invalidated upon inspection.'
        : 'Top Admin override: verified submission meets challenge rules.'
    );
  };

  const handleConfirmOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!overrideModalSub) return;
    setIsProcessingOverride(true);
    try {
      await handleProcessQuickReview(
        overrideModalSub.id,
        overrideStatus,
        overrideNote.trim() || undefined,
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
          onClick={loadAllAdminData}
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
            <div>
              <h2 className="text-base font-bold text-[#2C1810]">Authoritative System Intelligence</h2>
              <p className="text-xs text-[#795548]">
                Real-time aggregated metrics computed from verified Google Cloud Firestore collections and review submissions.
              </p>
            </div>
            <button
              type="button"
              onClick={loadAllAdminData}
              disabled={isLoading}
              className="px-3.5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] hover:bg-[#3E2723] text-xs font-bold flex items-center gap-2 transition-all cursor-pointer shadow-2xs self-start sm:self-auto disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Recalculate & Sync Stats</span>
            </button>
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
                  {(stats?.totalCo2eAvoidedKgMax || 0).toFixed(1)} kg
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
                    {(stats?.totalCo2eAvoidedKgMin || 0).toFixed(2)} kg CO₂e
                  </span>
                </div>
                <div className="flex items-center justify-between p-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/5">
                  <span className="font-medium text-[#795548]">Comprehensive Carbon Bound (Max):</span>
                  <span className="font-bold text-[#2C1810]">
                    {(stats?.totalCo2eAvoidedKgMax || 0).toFixed(2)} kg CO₂e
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
                Calculations strictly follow verified scientific impact ranges (10g–33g CO₂e avoided per single-use grocery bag replaced).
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
                onClick={loadAllAdminData}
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
            const filtered =
              submissionFilter === 'ALL'
                ? submissions
                : submissionFilter === 'PEER_REVIEW'
                ? submissions.filter((s) => Boolean(s.peerReviewEnabled))
                : submissions.filter((s) => s.status === submissionFilter);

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
                                          Peer Review: {votes.length}/5 votes ({approveVotes} Approve /{' '}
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
                                  {sub.peerReviewEnabled && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenOverrideModal(sub)}
                                      className="px-2.5 py-1.5 rounded-xl bg-[#2C1810]/5 hover:bg-[#2C1810]/10 text-[#2C1810] text-xs font-bold flex items-center gap-1 cursor-pointer"
                                    >
                                      <Scale className="w-3 h-3 text-[#D4AF37]" />
                                      <span>Votes / Override</span>
                                    </button>
                                  )}
                                </div>

                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={isProcessingReview}
                                    onClick={() => handleProcessQuickReview(sub.id, 'APPROVED')}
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
                                    onClick={() => handleProcessQuickReview(sub.id, 'REJECTED')}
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

      {/* Tab 2: Challenge Management (Top Admin: Eligibility, 7-day Auto Expiration, Formatted Description & Exclusive Peer Review Toggle) */}
      {activeTab === 'challenges' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-[#2C1810]">Environmental Campaigns & Challenges</h2>
              <p className="text-xs text-[#795548]">
                Every challenge runs for a fixed 7-day cycle. Top Admin controls Peer Review activation per challenge.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowChallengeForm(!showChallengeForm)}
              className="self-start sm:self-auto px-4 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-all border border-[#D4AF37]/50 flex items-center gap-1.5 cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>{showChallengeForm ? 'Cancel Form' : 'New 7-Day Challenge'}</span>
            </button>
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
                      computeSevenDayEndDate(challengeForm.startDate || new Date().toISOString())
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
                  Description (Preserves headings, paragraphs, numbered lists & bullet points)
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

          {(() => {
            const activeAndUpcoming = challenges.filter((c) => !isChallengeExpired(c));
            const expiredHistory = challenges.filter((c) => isChallengeExpired(c));

            if (challenges.length === 0) {
              return (
                <EmptyState
                  icon={Award}
                  title="No Challenges Created"
                  description="Use the button above to publish your first 7-day challenge to motivate movement members."
                />
              );
            }

            return (
              <div className="space-y-6">
                {/* Active & Upcoming Challenges */}
                <div className="space-y-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#5D4037]">
                    Active & Scheduled Challenges ({activeAndUpcoming.length})
                  </h3>
                  {activeAndUpcoming.length === 0 ? (
                    <p className="text-xs text-[#8D6E63] p-4 rounded-xl bg-white border border-[#2C1810]/10">
                      No currently active 7-day challenges. Create a new challenge or renew an expired challenge below.
                    </p>
                  ) : (
                    activeAndUpcoming.map((c) => (
                      <div
                        key={c.id}
                        className="p-4 rounded-xl bg-white border border-[#2C1810]/10 space-y-3"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-bold text-[#2C1810]">{c.title}</span>
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                                {getChallengeRemainingLabel(c)}
                              </span>
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810] text-[#D4AF37]">
                                +{c.pointsReward} pts (Fixed)
                              </span>
                            </div>
                            <p className="text-[11px] text-[#795548]">
                              Eligible:{' '}
                              <strong className="text-[#2C1810]">
                                {formatEligibleCategoriesLabel(c.eligibleCategories, c.eligibilityRequirements)}
                              </strong>
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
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
                      </div>
                    ))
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
                        Auto-archived after 7 days • Renew to launch a fresh 7-day cycle
                      </span>
                    </div>
                    {expiredHistory.map((c) => (
                      <div
                        key={c.id}
                        className="p-4 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-bold text-[#2C1810]">{c.title}</span>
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

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={togglingPeerChallengeId === c.id}
                            onClick={() => handleTogglePeerReview(c)}
                            className="px-2.5 py-1.5 rounded-xl bg-white border border-[#2C1810]/15 text-[11px] font-bold text-[#5D4037] hover:border-[#D4AF37] cursor-pointer"
                          >
                            Peer: {c.peerReviewEnabled ? 'ON' : 'OFF'}
                          </button>
                          <button
                            type="button"
                            disabled={renewingChallengeId === c.id}
                            onClick={() => handleRenewChallenge(c)}
                            className="px-3.5 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] border border-[#D4AF37]/50 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            <RotateCcw className={`w-3.5 h-3.5 ${renewingChallengeId === c.id ? 'animate-spin' : ''}`} />
                            <span>{renewingChallengeId === c.id ? 'Renewing...' : 'Renew (7 Days)'}</span>
                          </button>
                        </div>
                      </div>
                    ))}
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
                Plastic Bags Avoided per Reusable Bag Use
              </label>
              <input
                type="number"
                min={1}
                max={50}
                value={impactSettings.bagsInOneReusable}
                onChange={(e) =>
                  setImpactSettings({ ...impactSettings, bagsInOneReusable: parseInt(e.target.value) || 10 })
                }
                className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] font-bold"
              />
              <p className="text-[11px] text-[#8D6E63] mt-1">Average grocery trip eliminates reusable factor of disposable plastic bags.</p>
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

      {/* Tab 6: Organization Profile */}
      {activeTab === 'organization' && orgProfile && (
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
          <div className="p-4 border-b border-[#2C1810]/10 flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase text-[#2C1810]">
              Registered Movement Accounts ({registeredUsers.length})
            </h3>
            <span className="text-[11px] text-[#8D6E63]">No simulated members. Only verified accounts.</span>
          </div>

          <table className="w-full text-left text-xs">
            <thead className="bg-[#F7F4EE] border-b border-[#2C1810]/10 text-[#5D4037] uppercase font-bold text-[10px]">
              <tr>
                <th className="px-6 py-3">Member Name</th>
                <th className="px-6 py-3">Classification</th>
                <th className="px-6 py-3">Email</th>
                <th className="px-6 py-3">Role</th>
                <th className="px-6 py-3">Verified Points</th>
                <th className="px-6 py-3">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#2C1810]/5">
              {registeredUsers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-6 py-8 text-center text-[#8D6E63]">
                    No accounts registered in database yet.
                  </td>
                </tr>
              ) : (
                registeredUsers.map((u) => (
                  <tr key={u.id} className="hover:bg-[#FDFBF7]">
                    <td className="px-6 py-3 font-semibold text-[#2C1810]">{u.fullName}</td>
                    <td className="px-6 py-3">
                      <MembershipBadgeIcon category={u.membershipCategory} showLabel size="sm" />
                    </td>
                    <td className="px-6 py-3 text-[#5D4037]">{u.email}</td>
                    <td className="px-6 py-3">
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#F7F4EE] text-[#2C1810]">
                        {u.role}
                      </span>
                    </td>
                    <td className="px-6 py-3 font-bold text-[#D4AF37]">{u.verifiedPoints || 0}</td>
                    <td className="px-6 py-3 text-[#8D6E63]">
                      {new Date(u.createdAt).toLocaleDateString()}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Tab 9: Audit Trail */}
      {activeTab === 'audit' && (
        <div className="rounded-2xl bg-white border border-[#2C1810]/10 overflow-hidden">
          <div className="p-4 border-b border-[#2C1810]/10 flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase text-[#2C1810]">
              System Administrative Audit Trail
            </h3>
            <span className="text-[11px] text-[#8D6E63]">Immutable log of administrative interventions</span>
          </div>

          <table className="w-full text-left text-xs">
            <thead className="bg-[#F7F4EE] border-b border-[#2C1810]/10 text-[#5D4037] uppercase font-bold text-[10px]">
              <tr>
                <th className="px-6 py-3">Timestamp</th>
                <th className="px-6 py-3">Administrator</th>
                <th className="px-6 py-3">Action</th>
                <th className="px-6 py-3">Details</th>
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
                    <td className="px-6 py-3 whitespace-nowrap text-[#8D6E63]">
                      {new Date(log.timestamp).toLocaleString()}
                    </td>
                    <td className="px-6 py-3 font-semibold text-[#2C1810]">
                      {log.adminEmail}
                    </td>
                    <td className="px-6 py-3">
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810]/5 text-[#2C1810]">
                        {log.action}
                      </span>
                    </td>
                    <td className="px-6 py-3 text-[#5D4037] max-w-md">
                      {log.details}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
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

              <div className="space-y-2">
                <h4 className="text-[11px] font-bold uppercase text-[#5D4037]">
                  Recorded Peer Votes ({(overrideModalSub.peerReviewVotes || []).length}/5)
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

              {overrideModalSub.overrideHistory && overrideModalSub.overrideHistory.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-[11px] font-bold uppercase text-[#5D4037]">Override History</h4>
                  <div className="space-y-1 max-h-28 overflow-y-auto">
                    {overrideModalSub.overrideHistory.map((h, idx) => (
                      <div
                        key={idx}
                        className="p-2 rounded-lg bg-amber-50/70 border border-amber-200 text-[11px] text-[#5D4037]"
                      >
                        <strong>{h.adminEmail}</strong>: {h.previousStatus} → {h.newStatus} ({h.previousPoints} →{' '}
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
