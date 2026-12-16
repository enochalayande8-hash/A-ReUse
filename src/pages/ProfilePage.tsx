import React, { useState, useRef, useEffect } from 'react';
import { useAuth } from '../services/auth/AuthContext';
import { useBackgroundTasks } from '../services/background/BackgroundTasksContext';
import { api } from '../services/api';
import {
  CachedBadgeStatsPayload,
  clearProfileDraft,
  getCachedCategory,
  getPendingQueuedProfileUpdate,
  isDeviceOnline,
  readLocalBioState,
  readLocalBioStateSync,
  readProfileDraft,
  saveProfileDraft,
  setCachedCategory,
  shouldFetchCategory,
  subscribeActionQueue,
} from '../services/localFirst';
import { EmptyState } from '../components/EmptyState';
import { AchievementCardModal } from '../components/AchievementCardModal';
import { BadgeEvaluationStats, getUserBadges, MovementBadge } from '../utils/badgeUtils';
import { MembershipBadgeIcon } from '../components/MembershipBadgeIcon';
import { UserAvatar } from '../components/UserAvatar';
import { ProfilePrivacySettings, ProfileSocialLinks } from '../types';
import {
  AGE_RANGE_OPTIONS,
  DEFAULT_PROFILE_PRIVACY,
  ENVIRONMENTAL_INTEREST_OPTIONS,
  GENDER_OPTIONS,
  PREFERRED_LANGUAGE_OPTIONS,
  formatMemberAgeFromDob,
  getInstitutionLabelForCategory,
  normalizeProfilePrivacy,
  sanitizeSocialLinks,
  sanitizeSocialUrl,
} from '../utils/profileUtils';
import { formatCo2eRangeWithUnit, resolveUserCo2eGramsRange } from '../utils/impactUtils';
import {
  User as UserIcon,
  Mail,
  ShieldCheck,
  Calendar,
  Award,
  ShoppingBag,
  LogOut,
  Edit2,
  ShieldAlert,
  CheckCircle2,
  AlertCircle,
  Camera,
  Trash2,
  Sparkles,
  Leaf,
  Globe,
  Flame,
  Crown,
  Lock,
  Share2,
  MapPin,
  GraduationCap,
  Link as LinkIcon,
  Languages,
  Heart,
  ExternalLink,
  Clock,
} from 'lucide-react';

interface ProfilePageProps {
  isActive?: boolean;
  onNavigateToProof: () => void;
  onNavigateToTopAdmin?: () => void;
  onNavigateToAuth: () => void;
  onProfileUpdated?: () => void;
}

export const ProfilePage: React.FC<ProfilePageProps> = ({
  isActive = true,
  onNavigateToProof,
  onNavigateToTopAdmin,
  onNavigateToAuth,
  onProfileUpdated,
}) => {
  const {
    user,
    isAuthenticated,
    isTopAdmin,
    isAdmin,
    isOptimisticSession,
    logout,
    updateProfile,
    refreshUser,
  } = useAuth();
  const { tasks: bgTasks, startProfilePhotoUpload } = useBackgroundTasks();
  const isUploadingPhoto = bgTasks.some(
    (t) =>
      t.kind === 'profile_photo' &&
      (t.stage === 'compressing' || t.stage === 'uploading' || t.stage === 'publishing')
  );

  const [isEditing, setIsEditing] = useState(false);
  const [fullName, setFullName] = useState(user?.fullName || '');
  const [bio, setBio] = useState(user?.bio || '');
  const [profileImageUrl, setProfileImageUrl] = useState<string>(user?.profileImageUrl || user?.avatarUrl || '');
  const [nationality, setNationality] = useState(user?.nationality || '');
  const [countryOfResidence, setCountryOfResidence] = useState(user?.countryOfResidence || '');
  const [stateRegion, setStateRegion] = useState(user?.stateRegion || '');
  const [cityTown, setCityTown] = useState(user?.cityTown || '');
  const [gender, setGender] = useState(user?.gender || '');
  const [ageRange, setAgeRange] = useState(user?.ageRange || '');
  const [dateOfBirth, setDateOfBirth] = useState(user?.dateOfBirth || '');
  const [institutionName, setInstitutionName] = useState(user?.institutionName || '');
  const [institutionCountry, setInstitutionCountry] = useState(user?.institutionCountry || '');
  const [environmentalInterests, setEnvironmentalInterests] = useState<string[]>(user?.environmentalInterests || []);
  const [preferredLanguage, setPreferredLanguage] = useState(user?.preferredLanguage || '');
  const [socialLinks, setSocialLinks] = useState<ProfileSocialLinks>({
    instagram: user?.socialLinks?.instagram || '',
    facebook: user?.socialLinks?.facebook || '',
    linkedin: user?.socialLinks?.linkedin || '',
    other: user?.socialLinks?.other || '',
  });
  const [socialErrors, setSocialErrors] = useState<Partial<Record<keyof ProfileSocialLinks, string>>>({});
  const [profilePrivacy, setProfilePrivacy] = useState<Required<ProfilePrivacySettings>>(
    normalizeProfilePrivacy(user?.profilePrivacy)
  );
  const [isLoading, setIsLoading] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [badgeStats, setBadgeStats] = useState<BadgeEvaluationStats>({
    streakCount: user?.streakCount || user?.verifiedActionsCount || 0,
  });
  const [achievementModalOpen, setAchievementModalOpen] = useState(false);
  const [hasPendingProfileSync, setHasPendingProfileSync] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const uid = user?.id;
    if (!uid) {
      setHasPendingProfileSync(false);
      return;
    }
    let cancelled = false;
    const refreshPendingState = async () => {
      const [queued, localBio] = await Promise.all([
        getPendingQueuedProfileUpdate(uid).catch(() => null),
        readLocalBioState(uid).catch(() => readLocalBioStateSync(uid)),
      ]);
      if (!cancelled) {
        setHasPendingProfileSync(Boolean(queued || localBio?.pendingSync));
      }
    };
    void refreshPendingState();
    const unsub = subscribeActionQueue(() => {
      void refreshPendingState();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [user?.id, user?.bio, user?.updatedAt]);

  const syncFormWithUser = (currentUser: NonNullable<typeof user>) => {
    setFullName(currentUser.fullName || '');
    setBio(currentUser.bio || '');
    setProfileImageUrl(currentUser.profileImageUrl || currentUser.avatarUrl || '');
    setNationality(currentUser.nationality || '');
    setCountryOfResidence(currentUser.countryOfResidence || '');
    setStateRegion(currentUser.stateRegion || '');
    setCityTown(currentUser.cityTown || '');
    setGender(currentUser.gender || '');
    setAgeRange(currentUser.ageRange || '');
    setDateOfBirth(currentUser.dateOfBirth || '');
    setInstitutionName(currentUser.institutionName || '');
    setInstitutionCountry(currentUser.institutionCountry || '');
    setEnvironmentalInterests(currentUser.environmentalInterests || []);
    setPreferredLanguage(currentUser.preferredLanguage || '');
    setSocialLinks({
      instagram: currentUser.socialLinks?.instagram || '',
      facebook: currentUser.socialLinks?.facebook || '',
      linkedin: currentUser.socialLinks?.linkedin || '',
      other: currentUser.socialLinks?.other || '',
    });
    setSocialErrors({});
    setProfilePrivacy(normalizeProfilePrivacy(currentUser.profilePrivacy));
  };

  const profileDraftCheckedUidRef = useRef<string>('');

  useEffect(() => {
    const uid = isAuthenticated ? user?.id || '' : '';
    if (!uid || !user) {
      profileDraftCheckedUidRef.current = '';
      setIsEditing(false);
      return;
    }

    if (profileDraftCheckedUidRef.current !== uid) {
      profileDraftCheckedUidRef.current = uid;
      const draft = readProfileDraft(uid);
      if (draft) {
        setFullName(draft.fullName || user.fullName || '');
        setBio(draft.bio ?? '');
        setNationality(draft.nationality ?? '');
        setCountryOfResidence(draft.countryOfResidence ?? '');
        setStateRegion(draft.stateRegion ?? '');
        setCityTown(draft.cityTown ?? '');
        setGender(draft.gender ?? '');
        setAgeRange(draft.ageRange ?? '');
        setDateOfBirth(draft.dateOfBirth ?? '');
        setInstitutionName(draft.institutionName ?? '');
        setInstitutionCountry(draft.institutionCountry ?? '');
        setEnvironmentalInterests(draft.environmentalInterests || []);
        setPreferredLanguage(draft.preferredLanguage ?? '');
        setSocialLinks({
          instagram: draft.socialLinks?.instagram || '',
          facebook: draft.socialLinks?.facebook || '',
          linkedin: draft.socialLinks?.linkedin || '',
          other: draft.socialLinks?.other || '',
        });
        setProfilePrivacy(normalizeProfilePrivacy(draft.profilePrivacy));
        setIsEditing(true);
        return;
      }
    }

    if (!isEditing) {
      syncFormWithUser(user);
    }
  }, [user, isAuthenticated, isEditing]);

  useEffect(() => {
    if (!isAuthenticated || !user?.id || !isEditing) return;
    const timer = setTimeout(() => {
      saveProfileDraft({
        uid: user.id,
        fullName,
        bio,
        nationality,
        countryOfResidence,
        stateRegion,
        cityTown,
        gender,
        ageRange,
        dateOfBirth,
        institutionName,
        institutionCountry,
        environmentalInterests,
        preferredLanguage,
        socialLinks,
        profilePrivacy,
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [
    isAuthenticated,
    user?.id,
    isEditing,
    fullName,
    bio,
    nationality,
    countryOfResidence,
    stateRegion,
    cityTown,
    gender,
    ageRange,
    dateOfBirth,
    institutionName,
    institutionCountry,
    environmentalInterests,
    preferredLanguage,
    socialLinks,
    profilePrivacy,
  ]);

  const lastBadgeSyncSigRef = useRef<string>('');

  useEffect(() => {
    if (!isAuthenticated || !user?.id) return;
    let cancelled = false;
    const syncSig = `${user.id}|${user.verifiedActionsCount || 0}|${user.verifiedBagsAvoided || 0}|${user.verifiedPoints || 0}`;

    const runBadgeSync = async () => {
      const cached = await getCachedCategory<CachedBadgeStatsPayload>('badgeStats', {
        uid: user.id,
        allowExpired: true,
      }).catch(() => null);

      if (!cancelled && cached?.data) {
        setBadgeStats({
          peerReviewCount: cached.data.peerReviewCount,
          communityPostsCount: cached.data.communityPostsCount,
          streakCount: cached.data.streakCount ?? user.streakCount ?? user.verifiedActionsCount ?? 0,
        });
      }

      if (!isActive || isOptimisticSession) return;

      const sigUnchanged = cached?.data?.signature === syncSig;
      if (sigUnchanged && !(await shouldFetchCategory('badgeStats', { uid: user.id }))) {
        return;
      }
      if (lastBadgeSyncSigRef.current === syncSig && cached?.freshness === 'fresh') {
        return;
      }
      if (!(await shouldFetchCategory('badgeStats', { uid: user.id, force: !sigUnchanged }))) {
        return;
      }

      lastBadgeSyncSigRef.current = syncSig;
      try {
        const res = await api.syncBadges({ force: !sigUnchanged });
        if (cancelled || !res?.success) return;
        const nextPayload: CachedBadgeStatsPayload = {
          signature: syncSig,
          peerReviewCount: res.peerReviewCount,
          communityPostsCount: res.communityPostsCount,
          streakCount: res.streakCount,
          updatedAt: new Date().toISOString(),
        };
        setBadgeStats({
          peerReviewCount: res.peerReviewCount,
          communityPostsCount: res.communityPostsCount,
          streakCount: res.streakCount,
        });
        await setCachedCategory('badgeStats', nextPayload, { uid: user.id }).catch(() => {});
        if ((res.newlyUnlocked?.length || 0) > 0) {
          void refreshUser();
        }
      } catch {
        // Keep current signature cached so transient/quota errors do not trigger immediate retry loops
      }
    };

    void runBadgeSync();

    return () => {
      cancelled = true;
    };
  }, [isActive, isAuthenticated, isOptimisticSession, user?.id, user?.verifiedActionsCount, user?.verifiedBagsAvoided, user?.verifiedPoints, user?.streakCount, refreshUser]);

  if (!isAuthenticated || !user) {
    return (
      <div className="py-12">
        <EmptyState
          icon={UserIcon}
          title="Authentication Required"
          description="Please sign in or create an account to access your movement profile, verified environmental metrics, and participation badges."
          actionLabel="Sign In / Register"
          onAction={onNavigateToAuth}
        />
      </div>
    );
  }

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const isImageFile =
      file.type.startsWith('image/') ||
      /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(file.name);
    if (!isImageFile) {
      setError('Please select an image file (PNG, JPG, WebP).');
      return;
    }

    if (file.size > 10 * 1024 * 1024) {
      setError('Image file must be under 10MB.');
      return;
    }

    setError(null);
    startProfilePhotoUpload({
      file,
      user,
      applyImmediateSave: !isEditing,
      updateProfile,
      onUrlReady: (url) => setProfileImageUrl(url),
      onSuccessMessage: (m) => {
        setMsg(m);
        onProfileUpdated?.();
        setTimeout(() => setMsg(null), 3000);
      },
      onErrorMessage: (errText) => setError(errText),
    });
  };

  const handleRemovePhoto = async () => {
    setProfileImageUrl('');
    if (!isEditing) {
      setIsLoading(true);
      try {
        await updateProfile({
          fullName: user.fullName,
          profileImageUrl: '',
        });
        setMsg('Profile picture removed.');
        onProfileUpdated?.();
        setTimeout(() => setMsg(null), 3000);
      } catch (err: any) {
        setError(err.message || 'Failed to remove picture.');
      } finally {
        setIsLoading(false);
      }
    }
  };

  const handleToggleInterest = (interest: string) => {
    setEnvironmentalInterests((prev) =>
      prev.includes(interest) ? prev.filter((item) => item !== interest) : [...prev, interest]
    );
  };

  const handleUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName.trim()) {
      setError('Full name is required.');
      return;
    }

    const sanitized = sanitizeSocialLinks(socialLinks);
    if (Object.keys(sanitized.errors).length > 0) {
      setSocialErrors(sanitized.errors);
      setError('Please fix the highlighted social link URLs before saving.');
      return;
    }

    setSocialErrors({});
    setIsLoading(true);
    setError(null);
    try {
      const saveResult = await updateProfile({
        fullName: fullName.trim(),
        profileImageUrl,
        bio: bio.trim(),
        nationality: nationality.trim(),
        countryOfResidence: countryOfResidence.trim(),
        stateRegion: stateRegion.trim(),
        cityTown: cityTown.trim(),
        gender: gender.trim(),
        ageRange: ageRange.trim(),
        dateOfBirth: dateOfBirth.trim(),
        institutionName: institutionName.trim(),
        institutionCountry: institutionCountry.trim(),
        environmentalInterests,
        preferredLanguage: preferredLanguage.trim(),
        socialLinks: sanitized.links,
        profilePrivacy: normalizeProfilePrivacy(profilePrivacy),
      });
      clearProfileDraft(user.id);
      setMsg(
        saveResult?.savedLocallyOnly || !isDeviceOnline()
          ? 'Saved locally — your profile and bio will sync automatically once connection/database capacity recovers.'
          : 'Profile updated successfully.'
      );
      setIsEditing(false);
      onProfileUpdated?.();
      setTimeout(() => setMsg(null), 5000);
    } catch (err: any) {
      setError(err.message || 'Failed to update profile.');
    } finally {
      setIsLoading(false);
    }
  };

  const hasVerifiedActivity = (user.verifiedPoints || 0) > 0 || (user.verifiedActionsCount || 0) > 0;
  const activeStreak = Math.max(badgeStats.streakCount || 0, user.streakCount || 0, user.verifiedActionsCount || 0);
  const { earned, locked } = getUserBadges(user, badgeStats);

  const renderBadgeIcon = (iconType: MovementBadge['iconType']) => {
    switch (iconType) {
      case 'sparkles':
        return <Sparkles className="w-5 h-5 text-[#8b6508]" />;
      case 'award':
        return <Award className="w-5 h-5 text-[#8b6508]" />;
      case 'leaf':
        return <Leaf className="w-5 h-5 text-[#46705b]" />;
      case 'shield':
        return <ShieldCheck className="w-5 h-5 text-[#365646]" />;
      case 'crown':
        return <Crown className="w-5 h-5 text-[#8b6508]" />;
      case 'bag':
        return <ShoppingBag className="w-5 h-5 text-[#694c03]" />;
      case 'earth':
        return <Globe className="w-5 h-5 text-[#4d3a68]" />;
      case 'flame':
        return <Flame className="w-5 h-5 text-[#7e3d1b]" />;
      default:
        return <Award className="w-5 h-5 text-[#8b6508]" />;
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn pb-8">
      {/* Hidden file input for photo upload */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        onChange={handlePhotoUpload}
        className="hidden"
      />

      {/* Profile Overview Card */}
      <div className="app-card p-5 sm:p-6 border border-[#eadfce]">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-4">
            {/* Avatar / Profile Picture with Upload Overlay */}
            <div className="relative group flex-shrink-0">
              <UserAvatar
                src={profileImageUrl}
                alt={user.fullName || 'User'}
                fallbackText={user.fullName}
                defaultInitial="U"
                imgClassName="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl object-cover border-2 border-[#e2a72e] shadow-xs"
                fallbackClassName="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl bg-[#f4df9e] text-[#40281d] font-bold text-2xl flex items-center justify-center border-2 border-[#e8ce82] shadow-2xs font-serif-heading"
              />

              {/* Upload trigger button on avatar */}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isUploadingPhoto}
                className="absolute inset-0 rounded-2xl bg-black/40 text-white opacity-0 group-hover:opacity-100 transition-opacity flex flex-col items-center justify-center text-[10px] font-bold cursor-pointer"
                title="Change Profile Picture"
              >
                <Camera className="w-5 h-5 mb-0.5" />
                <span>{isUploadingPhoto ? 'Uploading...' : 'Change'}</span>
              </button>

              {isTopAdmin ? (
                <div
                  className="absolute -bottom-1 -right-1 p-1 rounded-full bg-[#40281d] border-2 border-white shadow-xs"
                  title="Top Administrator"
                >
                  <Crown className="w-3.5 h-3.5 text-[#e2a72e]" />
                </div>
              ) : isAdmin ? (
                <div
                  className="absolute -bottom-1 -right-1 p-1 rounded-full bg-[#46705b] border-2 border-white shadow-xs"
                  title="Appointed Administrator"
                >
                  <ShieldCheck className="w-3.5 h-3.5 text-white" />
                </div>
              ) : null}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="font-serif-heading text-xl sm:text-2xl font-bold text-[#40281d] tracking-tight">
                  {user.fullName}
                </h1>
                <span
                  className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                    isTopAdmin
                      ? 'bg-[#40281d] text-[#e2a72e] border-[#40281d]'
                      : isAdmin
                      ? 'bg-[#dce8d8] text-[#365646] border-[#c4d9bf]'
                      : 'bg-[#fbf7ed] text-[#78675e] border-[#eadfce]'
                  }`}
                >
                  {isTopAdmin ? 'Top Admin' : isAdmin ? 'Admin' : 'Member'}
                </span>
                {user.membershipCategory && (
                  <MembershipBadgeIcon category={user.membershipCategory} showLabel size="sm" />
                )}
                {user.termsAccepted && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#dce8d8]/60 text-[#365646] border border-[#c4d9bf]">
                    <CheckCircle2 className="w-2.5 h-2.5" />
                    <span>Rules &amp; Terms{user.termsVersion ? ` (${user.termsVersion})` : ''}</span>
                  </span>
                )}
              </div>

              {/* Short Bio */}
              <div className="mt-1 max-w-lg space-y-1">
                <p className="text-xs text-[#5c463b] leading-relaxed">
                  {user.bio ? (
                    <span>{user.bio}</span>
                  ) : (
                    <span className="italic text-[#9e8f85]">
                      No bio added yet. Click &quot;Edit Profile&quot; to write a short intro.
                    </span>
                  )}
                </p>
                {(hasPendingProfileSync || readLocalBioStateSync(user.id)?.pendingSync) && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#f4df9e]/50 text-[#8b6508] border border-[#e8ce82]">
                    <Clock className="w-2.5 h-2.5" />
                    <span>Pending cloud sync (saved locally)</span>
                  </span>
                )}
              </div>

              <div className="flex items-center gap-3 mt-1.5 text-[11px] text-[#78675e] flex-wrap">
                <span className="flex items-center gap-1">
                  <Mail className="w-3 h-3 text-[#78675e]" />
                  <span>{user.email}</span>
                </span>
                <span className="flex items-center gap-1">
                  <Calendar className="w-3 h-3 text-[#e2a72e]" />
                  <span>Joined {new Date(user.createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}</span>
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-stretch sm:self-auto justify-end pt-2 sm:pt-0">
            <button
              type="button"
              onClick={() => setAchievementModalOpen(true)}
              className="px-3.5 py-2 rounded-xl border border-[#e8ce82] bg-[#f4df9e]/50 hover:bg-[#f4df9e]/80 text-xs font-bold text-[#40281d] flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs"
            >
              <Share2 className="w-3.5 h-3.5 text-[#8b6508]" />
              <span>Achievement Card</span>
            </button>

            <button
              onClick={() => {
                const next = !isEditing;
                setIsEditing(next);
                if (next) {
                  syncFormWithUser(user);
                }
                setError(null);
              }}
              className="px-3.5 py-2 rounded-xl border border-[#eadfce] bg-[#fbf7ed] hover:bg-white text-xs font-bold text-[#40281d] flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs"
            >
              <Edit2 className="w-3.5 h-3.5 text-[#78675e]" />
              <span>{isEditing ? 'Cancel Edit' : 'Edit Profile'}</span>
            </button>

            {isTopAdmin && onNavigateToTopAdmin && (
              <button
                onClick={onNavigateToTopAdmin}
                className="px-3.5 py-2 rounded-xl bg-[#40281d] text-[#e2a72e] text-xs font-bold hover:bg-[#523325] transition-all border border-[#e2a72e]/40 flex items-center gap-1.5 cursor-pointer shadow-2xs"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>Top Admin</span>
              </button>
            )}

            <button
              onClick={() => logout()}
              className="px-3.5 py-2 rounded-xl border border-red-200 text-red-700 hover:bg-red-50 text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>

        {/* Edit Profile Sub-form */}
        {isEditing && (
          <form onSubmit={handleUpdate} className="mt-5 pt-5 border-t border-[#eadfce] max-w-2xl space-y-5 animate-fadeIn">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#40281d]">
                Edit Your Information
              </h3>
              <span className="text-[10px] text-[#78675e]">
                Only you can update your own profile
              </span>
            </div>

            {/* Profile Picture Controls */}
            <div>
              <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                Profile Picture
              </label>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploadingPhoto}
                  className="px-3 py-1.5 rounded-xl border border-[#eadfce] bg-white hover:border-[#e2a72e] text-xs font-semibold text-[#40281d] flex items-center gap-1.5 cursor-pointer shadow-2xs"
                >
                  <Camera className="w-3.5 h-3.5 text-[#e2a72e]" />
                  <span>{isUploadingPhoto ? 'Processing Photo...' : 'Upload New Photo'}</span>
                </button>

                {profileImageUrl && (
                  <button
                    type="button"
                    onClick={handleRemovePhoto}
                    className="px-3 py-1.5 rounded-xl border border-red-200 text-red-700 hover:bg-red-50 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Remove Photo</span>
                  </button>
                )}
              </div>
            </div>

            {/* Basic Identity & Bio */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Full Name
                </label>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Your full name"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Preferred Language
                </label>
                <select
                  value={preferredLanguage}
                  onChange={(e) => setPreferredLanguage(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                >
                  <option value="">Select language (optional)</option>
                  {PREFERRED_LANGUAGE_OPTIONS.map((lang) => (
                    <option key={lang} value={lang}>
                      {lang}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-[11px] font-bold text-[#40281d] uppercase">
                  Short Bio (Intro &amp; Eco Goals)
                </label>
                <span className="text-[10px] text-[#78675e]">{bio.length}/250</span>
              </div>
              <textarea
                rows={2}
                maxLength={250}
                value={bio}
                onChange={(e) => setBio(e.target.value)}
                placeholder="Tell fellow members about your green habits, neighborhood, or goals (e.g. Always keep reusable bags in my car!)."
                className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden resize-none"
              />
            </div>

            {/* Demographics */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Gender
                </label>
                <select
                  value={gender}
                  onChange={(e) => setGender(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                >
                  <option value="">Select (optional)</option>
                  {GENDER_OPTIONS.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Age Range
                </label>
                <select
                  value={ageRange}
                  onChange={(e) => setAgeRange(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                >
                  <option value="">Select (optional)</option>
                  {AGE_RANGE_OPTIONS.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Date of Birth <span className="text-[9px] font-normal text-[#78675e]">(Private)</span>
                </label>
                <input
                  type="date"
                  value={dateOfBirth}
                  onChange={(e) => setDateOfBirth(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>
            </div>

            {/* Location & Institution */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Nationality
                </label>
                <input
                  type="text"
                  maxLength={80}
                  value={nationality}
                  onChange={(e) => setNationality(e.target.value)}
                  placeholder="e.g. Nigerian, Kenyan, British"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Country of Residence
                </label>
                <input
                  type="text"
                  maxLength={80}
                  value={countryOfResidence}
                  onChange={(e) => setCountryOfResidence(e.target.value)}
                  placeholder="e.g. Nigeria, United Kingdom"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  State / Region
                </label>
                <input
                  type="text"
                  maxLength={80}
                  value={stateRegion}
                  onChange={(e) => setStateRegion(e.target.value)}
                  placeholder="e.g. Lagos State, California (optional)"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  City / Town
                </label>
                <input
                  type="text"
                  maxLength={80}
                  value={cityTown}
                  onChange={(e) => setCityTown(e.target.value)}
                  placeholder="e.g. Ikeja, London (optional)"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  {getInstitutionLabelForCategory(user.membershipCategory)}
                </label>
                <input
                  type="text"
                  maxLength={120}
                  value={institutionName}
                  onChange={(e) => setInstitutionName(e.target.value)}
                  placeholder="Enter name (optional)"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  School / Institution Country
                </label>
                <input
                  type="text"
                  maxLength={80}
                  value={institutionCountry}
                  onChange={(e) => setInstitutionCountry(e.target.value)}
                  placeholder="Country of school or community"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>
            </div>

            {/* Environmental Interests */}
            <div>
              <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1.5">
                Environmental Interests
              </label>
              <div className="flex flex-wrap gap-1.5">
                {ENVIRONMENTAL_INTEREST_OPTIONS.map((interest) => {
                  const selected = environmentalInterests.includes(interest);
                  return (
                    <button
                      key={interest}
                      type="button"
                      onClick={() => handleToggleInterest(interest)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-all cursor-pointer ${
                        selected
                          ? 'bg-[#dce8d8] text-[#365646] border-[#46705b]'
                          : 'bg-[#fbf7ed] text-[#5c463b] border-[#eadfce] hover:border-[#e2a72e]'
                      }`}
                    >
                      {interest}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Optional Social Media Links */}
            <div className="space-y-2.5">
              <label className="block text-[11px] font-bold text-[#40281d] uppercase">
                Optional Social Media Links
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {(
                  [
                    { key: 'instagram', label: 'Instagram', placeholder: 'https://instagram.com/username' },
                    { key: 'facebook', label: 'Facebook', placeholder: 'https://facebook.com/username' },
                    { key: 'linkedin', label: 'LinkedIn', placeholder: 'https://linkedin.com/in/username' },
                    { key: 'other', label: 'Website / Other Link', placeholder: 'https://example.org' },
                  ] as const
                ).map((item) => (
                  <div key={item.key}>
                    <span className="block text-[10px] font-semibold text-[#78675e] mb-0.5">{item.label}</span>
                    <input
                      type="text"
                      value={socialLinks[item.key] || ''}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setSocialLinks((prev) => ({ ...prev, [item.key]: nextVal }));
                        if (socialErrors[item.key]) {
                          setSocialErrors((prev) => ({ ...prev, [item.key]: undefined }));
                        }
                      }}
                      placeholder={item.placeholder}
                      className={`w-full px-3 py-1.5 rounded-xl bg-white border text-xs text-[#40281d] focus:outline-hidden ${
                        socialErrors[item.key]
                          ? 'border-red-400 focus:border-red-500'
                          : 'border-[#eadfce] focus:border-[#e2a72e]'
                      }`}
                    />
                    {socialErrors[item.key] && (
                      <p className="text-[10px] text-red-600 mt-0.5">{socialErrors[item.key]}</p>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* Privacy Controls */}
            <div className="p-3.5 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#40281d] flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-[#8b6508]" />
                  <span>Public Profile Privacy Controls</span>
                </h4>
                <span className="text-[10px] text-[#78675e]">Default keeps Date of Birth private</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-[#40281d]">
                {(
                  [
                    { key: 'showDateOfBirthPublicly', label: 'Show Date of Birth publicly' },
                    { key: 'showAgeRangePublicly', label: 'Show Age Range publicly' },
                    { key: 'showLocationPublicly', label: 'Show Nationality & Location publicly' },
                    { key: 'showInstitutionPublicly', label: 'Show School / Community publicly' },
                    { key: 'showSocialLinksPublicly', label: 'Show Social Media Links publicly' },
                  ] as const
                ).map((item) => (
                  <label key={item.key} className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={Boolean(profilePrivacy[item.key])}
                      onChange={(e) =>
                        setProfilePrivacy((prev) => ({
                          ...DEFAULT_PROFILE_PRIVACY,
                          ...prev,
                          [item.key]: e.target.checked,
                        }))
                      }
                      className="rounded border-[#eadfce] text-[#40281d] focus:ring-[#e2a72e]"
                    />
                    <span className="text-[11px] text-[#5c463b]">{item.label}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={isLoading || isUploadingPhoto}
                className="px-4 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] transition-all cursor-pointer active:scale-98 shadow-xs"
              >
                {isLoading ? 'Saving...' : 'Save Profile Changes'}
              </button>
              <button
                type="button"
                onClick={() => {
                  clearProfileDraft(user.id);
                  setIsEditing(false);
                  syncFormWithUser(user);
                }}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold text-[#78675e] hover:text-[#40281d] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {msg && (
          <div className="mt-3 p-3 rounded-xl bg-[#dce8d8] border border-[#c4d9bf] text-[#365646] text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#46705b]" />
            <span>{msg}</span>
          </div>
        )}

        {error && (
          <div className="mt-3 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-600" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* Member Profile Details Section */}
      {(() => {
        const privacy = normalizeProfilePrivacy(user.profilePrivacy);
        const formattedDob = formatMemberAgeFromDob(user.dateOfBirth);
        const safeLinks = (['instagram', 'facebook', 'linkedin', 'other'] as const)
          .map((key) => {
            const check = sanitizeSocialUrl(user.socialLinks?.[key]);
            if (!check.valid || !check.value) return null;
            return {
              key,
              label:
                key === 'instagram'
                  ? 'Instagram'
                  : key === 'facebook'
                  ? 'Facebook'
                  : key === 'linkedin'
                  ? 'LinkedIn'
                  : 'Website',
              url: check.value,
            };
          })
          .filter(Boolean) as Array<{ key: string; label: string; url: string }>;

        const hasDetails = Boolean(
          user.nationality ||
            user.countryOfResidence ||
            user.stateRegion ||
            user.cityTown ||
            user.gender ||
            user.ageRange ||
            formattedDob ||
            user.institutionName ||
            user.institutionCountry ||
            user.preferredLanguage ||
            (user.environmentalInterests && user.environmentalInterests.length > 0) ||
            safeLinks.length > 0
        );

        return (
          <div className="app-card p-5 border border-[#eadfce] space-y-3.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h2 className="font-serif-heading text-lg font-bold text-[#40281d]">
                Profile Details
              </h2>
              {!isEditing && (
                <button
                  type="button"
                  onClick={() => {
                    syncFormWithUser(user);
                    setIsEditing(true);
                  }}
                  className="text-xs font-bold text-[#8b6508] hover:text-[#40281d] cursor-pointer"
                >
                  {hasDetails ? 'Update Details' : '+ Add Profile Details'}
                </button>
              )}
            </div>

            {!hasDetails ? (
              <p className="text-xs text-[#78675e]">
                Add your nationality, country, state/region, city/town, school or community, interests, or social links via &quot;Edit Profile&quot;. Your membership category ({user.membershipCategory}) remains locked for challenge fairness.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                {(user.nationality || user.countryOfResidence || user.stateRegion || user.cityTown) && (
                  <div className="p-3 rounded-xl bg-[#fbf7ed] border border-[#eadfce] flex items-start gap-2.5">
                    <MapPin className="w-4 h-4 text-[#e2a72e] mt-0.5 flex-shrink-0" />
                    <div>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[#78675e] block">
                        Location &amp; Nationality
                      </span>
                      <span className="font-semibold text-[#40281d]">
                        {[
                          [user.cityTown, user.stateRegion, user.countryOfResidence].filter(Boolean).join(', '),
                          user.nationality ? `Nationality: ${user.nationality}` : '',
                        ]
                          .filter(Boolean)
                          .join(' • ')}
                      </span>
                      {!privacy.showLocationPublicly && (
                        <span className="block text-[10px] text-[#78675e] mt-0.5">Hidden from public profile</span>
                      )}
                    </div>
                  </div>
                )}

                {(user.institutionName || user.institutionCountry) && (
                  <div className="p-3 rounded-xl bg-[#fbf7ed] border border-[#eadfce] flex items-start gap-2.5">
                    <GraduationCap className="w-4 h-4 text-[#46705b] mt-0.5 flex-shrink-0" />
                    <div>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[#78675e] block">
                        {getInstitutionLabelForCategory(user.membershipCategory)}
                      </span>
                      <span className="font-semibold text-[#40281d]">
                        {[user.institutionName, user.institutionCountry].filter(Boolean).join(' • ')}
                      </span>
                      {!privacy.showInstitutionPublicly && (
                        <span className="block text-[10px] text-[#78675e] mt-0.5">Hidden from public profile</span>
                      )}
                    </div>
                  </div>
                )}

                {(user.gender || user.ageRange || formattedDob) && (
                  <div className="p-3 rounded-xl bg-[#fbf7ed] border border-[#eadfce] flex items-start gap-2.5">
                    <UserIcon className="w-4 h-4 text-[#8b6508] mt-0.5 flex-shrink-0" />
                    <div>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[#78675e] block">
                        Personal Info
                      </span>
                      <div className="font-semibold text-[#40281d] space-y-0.5">
                        {(user.gender || user.ageRange) && (
                          <div>{[user.gender, user.ageRange].filter(Boolean).join(' • ')}</div>
                        )}
                        {formattedDob && (
                          <div className="text-[11px] font-normal text-[#5c463b] flex items-center gap-1.5">
                            <span>DOB: {formattedDob}</span>
                            {!privacy.showDateOfBirthPublicly && (
                              <span className="px-1.5 py-0.2 rounded bg-[#eadfce]/70 text-[9px] font-bold text-[#5c463b]">
                                Private
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {user.preferredLanguage && (
                  <div className="p-3 rounded-xl bg-[#fbf7ed] border border-[#eadfce] flex items-start gap-2.5">
                    <Languages className="w-4 h-4 text-[#4d3a68] mt-0.5 flex-shrink-0" />
                    <div>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[#78675e] block">
                        Preferred Language
                      </span>
                      <span className="font-semibold text-[#40281d]">{user.preferredLanguage}</span>
                    </div>
                  </div>
                )}

                {user.environmentalInterests && user.environmentalInterests.length > 0 && (
                  <div className="sm:col-span-2 p-3 rounded-xl bg-[#fbf7ed] border border-[#eadfce]">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-[#78675e] flex items-center gap-1 mb-1.5">
                      <Heart className="w-3 h-3 text-[#46705b]" />
                      <span>Environmental Interests</span>
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {user.environmentalInterests.map((interest) => (
                        <span
                          key={interest}
                          className="px-2.5 py-0.5 rounded-full bg-[#dce8d8] text-[#365646] border border-[#c4d9bf] text-[11px] font-semibold"
                        >
                          {interest}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {safeLinks.length > 0 && (
                  <div className="sm:col-span-2 p-3 rounded-xl bg-[#fbf7ed] border border-[#eadfce]">
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[#78675e] flex items-center gap-1">
                        <LinkIcon className="w-3 h-3 text-[#8b6508]" />
                        <span>Social Links</span>
                      </span>
                      {!privacy.showSocialLinksPublicly && (
                        <span className="text-[10px] text-[#78675e]">Hidden from public profile</span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {safeLinks.map((item) => (
                        <a
                          key={item.key}
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-[#eadfce] hover:border-[#e2a72e] text-[11px] font-semibold text-[#40281d]"
                        >
                          <span>{item.label}</span>
                          <ExternalLink className="w-3 h-3 text-[#78675e]" />
                        </a>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Verified Environmental Impact Record */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h2 className="font-serif-heading text-lg font-bold text-[#40281d]">
            Verified Environmental Record
          </h2>
          {activeStreak >= 2 && (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#f4df9e]/80 text-[#694c03] text-[11px] font-bold border border-[#e8ce82]">
              <Flame className="w-3.5 h-3.5 text-[#8b6508]" />
              <span>{activeStreak}-Action Streak</span>
            </span>
          )}
        </div>

        {hasVerifiedActivity ? (
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-2xl p-4 bg-[#f4df9e]/80 border border-[#e8ce82]">
              <span className="text-[10px] font-bold text-[#694c03] uppercase tracking-wider block mb-1">
                Verified Points
              </span>
              <span className="font-serif-heading text-2xl font-bold text-[#40281d]">{user.verifiedPoints}</span>
              <span className="text-[11px] text-[#5c463b] block mt-0.5">Official points</span>
            </div>

            <div className="rounded-2xl p-4 bg-[#dce8d8]/80 border border-[#c8dbc3]">
              <span className="text-[10px] font-bold text-[#365646] uppercase tracking-wider block mb-1">
                Reusable Uses
              </span>
              <span className="font-serif-heading text-2xl font-bold text-[#40281d]">{user.verifiedReusableBagUses}</span>
              <span className="text-[11px] text-[#5c463b] block mt-0.5">Shopping trips</span>
            </div>

            <div className="rounded-2xl p-4 bg-[#f3ddd2]/80 border border-[#e8cbbe]">
              <span className="text-[10px] font-bold text-[#7e3d1b] uppercase tracking-wider block mb-1">
                Bags Avoided
              </span>
              <span className="font-serif-heading text-2xl font-bold text-[#40281d]">{user.verifiedBagsAvoided}</span>
              <span className="text-[11px] text-[#5c463b] block mt-0.5">Plastics prevented</span>
            </div>

            <div className="rounded-2xl p-4 bg-[#e8e1ef]/80 border border-[#d6cde0]">
              <span className="text-[10px] font-bold text-[#4d3a68] uppercase tracking-wider block mb-1">
                CO₂e Avoided
              </span>
              <span className="font-serif-heading text-xl font-bold text-[#40281d]">
                {(() => {
                  const range = resolveUserCo2eGramsRange(user);
                  return formatCo2eRangeWithUnit(range.co2eMinGrams, range.co2eMaxGrams);
                })()}
              </span>
              <span className="text-[11px] text-[#5c463b] block mt-0.5">Carbon offset</span>
            </div>
          </div>
        ) : (
          <EmptyState
            icon={ShoppingBag}
            title="No Verified Actions Yet"
            description="You have not accrued verified points or environmental impact figures yet. Once an administrator approves your proof submissions, official figures will display here."
            actionLabel="Submit Action Proof"
            onAction={onNavigateToProof}
          />
        )}
      </div>

      {/* Badges & Recognition */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-serif-heading text-lg font-bold text-[#40281d]">
            Badges & Recognition
          </h2>
          <span className="text-xs font-semibold text-[#8b6508] bg-[#f4df9e]/50 px-2.5 py-0.5 rounded-full border border-[#e8ce82]">
            {earned.length} of {earned.length + locked.length} Earned
          </span>
        </div>

        {earned.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {earned.map((badge) => (
              <div
                key={badge.id}
                className="p-3.5 rounded-2xl bg-[#fffdf8] border border-[#e8ce82] flex items-start gap-3 shadow-2xs"
              >
                <div className="w-10 h-10 rounded-xl bg-[#f4df9e]/80 flex items-center justify-center flex-shrink-0">
                  {renderBadgeIcon(badge.iconType)}
                </div>
                <div>
                  <div className="flex items-center gap-1.5">
                    <h4 className="text-xs font-bold text-[#40281d]">{badge.name}</h4>
                    <span className="text-[9px] font-bold text-[#46705b] bg-[#dce8d8] px-1.5 py-0.2 rounded-md">
                      Unlocked
                    </span>
                  </div>
                  <p className="text-[11px] text-[#78675e] mt-0.5">{badge.description}</p>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState
            icon={Award}
            title="No Badges Earned Yet"
            description="Movement achievement badges are awarded automatically when authorized administrators approve your submissions."
            className="py-6"
          />
        )}

        {/* Locked Badges Goals */}
        {locked.length > 0 && (
          <div className="space-y-2.5 pt-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[#78675e] flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 text-[#9e8f85]" />
              <span>Upcoming Badges to Unlock</span>
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {locked.map((badge) => {
                const prog = badge.getProgress(user, badgeStats);
                return (
                  <div
                    key={badge.id}
                    className="p-3.5 rounded-2xl bg-[#fbf7ed]/60 border border-[#eadfce] flex items-start gap-3 opacity-80"
                  >
                    <div className="w-10 h-10 rounded-xl bg-[#eadfce]/70 flex items-center justify-center flex-shrink-0 text-[#9e8f85]">
                      <Lock className="w-4 h-4 text-[#9e8f85]" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <h4 className="text-xs font-bold text-[#5c463b]">{badge.name}</h4>
                        <span className="text-[10px] font-semibold text-[#78675e]">
                          {prog.current}/{prog.target} {prog.unit}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#78675e] mt-0.5">{badge.description}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <AchievementCardModal
        isOpen={achievementModalOpen}
        onClose={() => setAchievementModalOpen(false)}
        user={user}
        headline={
          earned.length > 0
            ? `${earned[earned.length - 1].name} • ${user.verifiedPoints || 0} Points`
            : `Making Progress on A-ReUse`
        }
        subtitle={`Logged ${user.verifiedActionsCount || 0} verified action(s) and avoided ${user.verifiedBagsAvoided || 0} plastic bags.`}
        achievementKey={`profile_${user.verifiedPoints || 0}_${earned.length}`}
        highlightBadge={earned.length > 0 ? earned[earned.length - 1].name : undefined}
        earnedBadgesCount={earned.length}
        streakCount={activeStreak}
        onSharedToConnect={() => onProfileUpdated?.()}
      />
    </div>
  );
};
