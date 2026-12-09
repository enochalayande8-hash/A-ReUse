import React, { useState, useEffect } from 'react';
import { ShieldCheck, BookOpen, GraduationCap, User as UserIcon, CheckCircle2, AlertCircle, FileText, ScrollText } from 'lucide-react';
import { MembershipCategory, User } from '../types';
import {
  COMMUNITY_RULES,
  TERMS_AND_CONDITIONS,
  CURRENT_TERMS_VERSION,
  MEMBERSHIP_CATEGORIES,
} from '../utils/communityPolicy';

interface MembershipAndTermsModalProps {
  user: User;
  onComplete: (updates: {
    membershipCategory?: MembershipCategory;
    termsAccepted: boolean;
    termsVersion: string;
    termsAcceptedAt: string;
  }) => Promise<void>;
  onSkipReturningUser?: () => void;
}

const CATEGORY_DESCRIPTIONS: Record<MembershipCategory, string> = {
  'High School Student': 'Secondary school learners participating in campus or community reuse drives.',
  'College Student': 'University, polytechnic, or college students leading sustainability initiatives.',
  'Community Individual': 'Independent citizens, households, professionals, and local environmental advocates.',
};

const getCategoryIcon = (category: MembershipCategory) => {
  switch (category) {
    case 'High School Student':
      return <BookOpen className="w-5 h-5 text-[#46705b]" />;
    case 'College Student':
      return <GraduationCap className="w-5 h-5 text-[#e2a72e]" />;
    case 'Community Individual':
    default:
      return <UserIcon className="w-5 h-5 text-[#40281d]" />;
  }
};

export const MembershipAndTermsModal: React.FC<MembershipAndTermsModalProps> = ({
  user,
  onComplete,
  onSkipReturningUser,
}) => {
  const needsMembership = !user.membershipCategory;
  const needsTerms = !user.termsAccepted || user.termsVersion !== CURRENT_TERMS_VERSION;

  const [selectedCategory, setSelectedCategory] = useState<MembershipCategory | ''>(
    user.membershipCategory || ''
  );
  const [agreedToTerms, setAgreedToTerms] = useState<boolean>(!needsTerms && !!user.termsAccepted);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (user.membershipCategory && selectedCategory !== user.membershipCategory) {
      setSelectedCategory(user.membershipCategory);
    }
    if (!needsTerms && user.termsAccepted && !agreedToTerms) {
      setAgreedToTerms(true);
    }
  }, [user.membershipCategory, user.termsAccepted, needsTerms, selectedCategory, agreedToTerms]);

  if (!needsMembership && !needsTerms) {
    return null;
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!selectedCategory) {
      setError('Please select your membership classification to continue.');
      return;
    }

    if (needsTerms && !agreedToTerms) {
      setError('Please read and accept the Community Rules and Terms & Conditions to continue.');
      return;
    }

    setIsSaving(true);
    try {
      await onComplete({
        ...(needsMembership || selectedCategory !== user.membershipCategory
          ? { membershipCategory: selectedCategory }
          : {}),
        termsAccepted: true,
        termsVersion: CURRENT_TERMS_VERSION,
        termsAcceptedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      setError(err?.message || 'Unable to save your selections. Please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] bg-[#2C1810]/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="membership-terms-modal-title"
    >
      <div className="w-full max-w-2xl bg-[#fbf7ed] rounded-3xl border border-[#e2a72e]/40 shadow-2xl overflow-hidden my-4">
        {/* Header */}
        <div className="bg-[#40281d] px-6 py-5 text-[#fbf7ed] border-b border-[#e2a72e]/30">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#e2a72e]/20 border border-[#e2a72e]/40 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5 text-[#e2a72e]" />
            </div>
            <div>
              <h2 id="membership-terms-modal-title" className="text-lg font-extrabold text-[#fbf7ed]">
                {needsMembership && needsTerms
                  ? 'Complete Your A-ReUse Profile & Policy Agreement'
                  : needsMembership
                  ? 'Select Your Membership Classification'
                  : 'Updated Community Rules & Terms and Conditions'}
              </h2>
              <p className="text-xs text-[#fbf7ed]/80 mt-0.5">
                Welcome back, <span className="font-bold text-[#e2a72e]">{user.fullName}</span>. Your account and existing points remain intact. Please complete this one-time requirement to continue.
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5 max-h-[78vh] overflow-y-auto">
          {error && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 flex items-start gap-2.5 text-xs text-red-700">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
              <span>{error}</span>
            </div>
          )}

          {/* Membership Classification Section */}
          <div>
            <label className="block text-xs font-extrabold uppercase tracking-wider text-[#40281d] mb-2">
              Membership Classification {needsMembership ? '(Required)' : '(Saved)'}
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {MEMBERSHIP_CATEGORIES.map((category) => {
                const isSelected = selectedCategory === category;
                const isDisabled = !needsMembership;
                return (
                  <button
                    key={category}
                    type="button"
                    disabled={isDisabled || isSaving}
                    onClick={() => !isDisabled && setSelectedCategory(category)}
                    className={`text-left p-3.5 rounded-2xl border transition-all flex flex-col gap-2 ${
                      isSelected
                        ? 'bg-white border-[#e2a72e] ring-2 ring-[#e2a72e]/30 shadow-xs'
                        : 'bg-white/70 border-[#40281d]/15 hover:border-[#40281d]/35'
                    } ${isDisabled ? 'opacity-80 cursor-default' : 'cursor-pointer'}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="w-8 h-8 rounded-lg bg-[#fbf7ed] border border-[#40281d]/10 flex items-center justify-center">
                        {getCategoryIcon(category)}
                      </div>
                      {isSelected && <CheckCircle2 className="w-4 h-4 text-[#46705b] shrink-0" />}
                    </div>
                    <div>
                      <p className="text-xs font-extrabold text-[#40281d]">{category}</p>
                      <p className="text-[11px] text-[#40281d]/70 mt-0.5 leading-snug">
                        {CATEGORY_DESCRIPTIONS[category]}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Community Rules & Terms Section */}
          {needsTerms && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <label className="text-xs font-extrabold uppercase tracking-wider text-[#40281d] flex items-center gap-1.5">
                  <ScrollText className="w-4 h-4 text-[#e2a72e]" />
                  <span>Community Rules & Terms and Conditions</span>
                </label>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#40281d]/10 text-[#40281d]">
                  Version {CURRENT_TERMS_VERSION}
                </span>
              </div>

              <div className="rounded-2xl bg-white border border-[#40281d]/15 p-4 max-h-60 overflow-y-auto space-y-4 text-xs text-[#40281d]">
                <div>
                  <h3 className="font-extrabold text-[#40281d] uppercase text-[11px] tracking-wider mb-2 flex items-center gap-1.5">
                    <FileText className="w-3.5 h-3.5 text-[#46705b]" />
                    <span>Community Rules</span>
                  </h3>
                  <ol className="list-decimal pl-5 space-y-1.5 text-[11px] leading-relaxed text-[#40281d]/85">
                    {COMMUNITY_RULES.map((rule, idx) => (
                      <li key={idx}>{rule}</li>
                    ))}
                  </ol>
                </div>

                <div className="border-t border-[#40281d]/10 pt-3">
                  <h3 className="font-extrabold text-[#40281d] uppercase text-[11px] tracking-wider mb-2 flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-[#e2a72e]" />
                    <span>Terms and Conditions</span>
                  </h3>
                  <ol className="list-decimal pl-5 space-y-1.5 text-[11px] leading-relaxed text-[#40281d]/85">
                    {TERMS_AND_CONDITIONS.map((term, idx) => (
                      <li key={idx}>{term}</li>
                    ))}
                  </ol>
                </div>
              </div>

              <label className="flex items-start gap-2.5 p-3 rounded-xl bg-white border border-[#40281d]/15 cursor-pointer hover:border-[#e2a72e]/60 transition-colors">
                <input
                  type="checkbox"
                  checked={agreedToTerms}
                  onChange={(e) => setAgreedToTerms(e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-[#40281d] rounded cursor-pointer"
                  required
                />
                <span className="text-xs text-[#40281d] leading-snug">
                  I have read and accept the <span className="font-bold">A-ReUse Community Rules</span> and{' '}
                  <span className="font-bold">Terms and Conditions</span> ({CURRENT_TERMS_VERSION}), and confirm my membership classification is accurate.
                </span>
              </label>
            </div>
          )}

          <div className="pt-2 space-y-2.5">
            <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-2.5">
              {onSkipReturningUser ? (
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={onSkipReturningUser}
                  className="w-full sm:w-auto px-4 py-3 rounded-xl border border-[#40281d]/25 bg-white text-[#40281d] text-xs font-bold hover:bg-[#40281d]/5 transition-all cursor-pointer disabled:opacity-50"
                >
                  Already Registered? Skip
                </button>
              ) : (
                <div />
              )}
              <button
                type="submit"
                disabled={isSaving || !selectedCategory || (needsTerms && !agreedToTerms)}
                className="w-full sm:w-auto px-6 py-3 rounded-xl bg-[#40281d] text-[#e2a72e] text-xs font-extrabold hover:bg-[#2C1810] transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
              >
                {isSaving ? 'Saving & Continuing...' : 'Save & Continue to A-ReUse'}
              </button>
            </div>
            {onSkipReturningUser && (
              <p className="text-[11px] text-[#78675e] leading-snug">
                Temporary continuity option for already-registered returning members experiencing a re-prompt. Skipping closes this notice for your current session without altering your profile or points.
              </p>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
