import React, { useState } from 'react';
import { useAuth } from '../services/auth/AuthContext';
import {
  Mail,
  Lock,
  Eye,
  EyeOff,
  User,
  AlertCircle,
  CheckCircle2,
  ArrowLeft,
  ExternalLink,
  BookOpen,
  GraduationCap,
  ShieldCheck,
  ScrollText,
} from 'lucide-react';
import { BrandLogo } from '../components/BrandLogo';
import { startChromeGoogleAuthHandoff, listenForHandoffCompletion } from '../services/auth/chromeAuthHandoff';
import { MembershipCategory } from '../types';
import {
  COMMUNITY_RULES,
  TERMS_AND_CONDITIONS,
  CURRENT_TERMS_VERSION,
  MEMBERSHIP_CATEGORIES,
} from '../utils/communityPolicy';

interface AuthPagesProps {
  initialMode?: 'login' | 'signup' | 'forgot-password';
  onSuccess?: () => void;
  onClose?: () => void;
}

export const AuthPages: React.FC<AuthPagesProps> = ({
  initialMode = 'login',
  onSuccess,
  onClose,
}) => {
  const { login, signup, loginWithGoogle, loginWithHandoffData, forgotPassword } = useAuth();
  const [mode, setMode] = useState<'login' | 'signup' | 'forgot-password'>(initialMode);

  // Form fields
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [membershipCategory, setMembershipCategory] = useState<MembershipCategory | ''>('');
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [showPolicyDetails, setShowPolicyDetails] = useState(true);
  const [showPassword, setShowPassword] = useState(false);

  // State
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [chromeWaiting, setChromeWaiting] = useState(false);
  const [activeHandoff, setActiveHandoff] = useState<{ handoffId: string; chromeUrl: string; intentUrl: string } | null>(null);

  const isAndroidOrMobileApp = React.useMemo(() => {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const isAndroid = /Android/i.test(ua);
    const isWebView = /wv|Version\/4\.0|Webintoapp|WebView/i.test(ua);
    const isMobile = /Mobile|Android|iPhone|iPad/i.test(ua);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || (window.navigator as any).standalone;
    return isAndroid || isWebView || isMobile || isStandalone;
  }, []);

  const clearForm = () => {
    setError(null);
    setSuccessMsg(null);
  };

  const startChromeFlow = async () => {
    clearForm();
    setIsLoading(true);
    setChromeWaiting(true);

    try {
      const handoff = await startChromeGoogleAuthHandoff();
      setActiveHandoff(handoff);

      // Listen for the handoff to complete in Chrome
      const unsubscribe = listenForHandoffCompletion(
        handoff.handoffId,
        async (authData) => {
          try {
            if (loginWithHandoffData) {
              await loginWithHandoffData(authData);
            }
            setChromeWaiting(false);
            setSuccessMsg(`Welcome, ${authData.fullName || authData.email}! Signed in successfully.`);
            setTimeout(() => {
              if (onSuccess) onSuccess();
              if (onClose) onClose();
            }, 600);
          } catch (err: any) {
            setError(err.message || 'Authentication error.');
          } finally {
            setIsLoading(false);
          }
        },
        (listenerErr) => {
          console.warn('[AuthPages] Handoff listener note:', listenerErr);
        }
      );

      // Launch Google Chrome via Android intent
      try {
        window.location.href = handoff.intentUrl;
      } catch {}

      // Fallback: also try window.open if intent was blocked
      setTimeout(() => {
        try {
          window.open(handoff.chromeUrl, '_system');
        } catch {}
      }, 400);

      // Auto unsubscribe after 5 minutes
      setTimeout(() => {
        unsubscribe();
      }, 300000);
    } catch (err: any) {
      setError(err.message || 'Could not launch Google Chrome.');
      setChromeWaiting(false);
      setIsLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    // If in Android / Mobile / WebView, lead directly to Chrome handoff
    if (isAndroidOrMobileApp) {
      await startChromeFlow();
      return;
    }

    // Otherwise attempt standard popup, with seamless fallback to Chrome handoff
    clearForm();
    setIsLoading(true);
    try {
      await loginWithGoogle();
      if (onSuccess) onSuccess();
      if (onClose) onClose();
    } catch (err: any) {
      const isStorageIssue =
        err?.message?.includes('missing initial state') ||
        err?.message?.includes('storage-partitioned') ||
        err?.message?.includes('APK webviews') ||
        err?.message?.includes('sessionStorage');

      if (isStorageIssue) {
        // Automatically switch to Chrome handoff
        await startChromeFlow();
        return;
      }
      setError(err.message || 'Google sign-in could not be completed.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    clearForm();

    if (!email.trim() || !password) {
      setError('Please enter both your email address and password.');
      return;
    }

    setIsLoading(true);
    try {
      await login(email.trim(), password);
      if (onSuccess) onSuccess();
      if (onClose) onClose();
    } catch (err: any) {
      setError(err.message || 'Invalid email or password. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    clearForm();

    if (!fullName.trim() || !email.trim() || !password || !confirmPassword) {
      setError('All fields are required.');
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email.trim())) {
      setError('Please enter a valid email address.');
      return;
    }

    if (password.length < 6) {
      setError('Password must be at least 6 characters long.');
      return;
    }

    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    if (!membershipCategory) {
      setError('Please select your membership classification.');
      return;
    }

    if (!agreedToTerms) {
      setError('You must read and accept the Community Rules and Terms & Conditions to register.');
      return;
    }

    setIsLoading(true);
    try {
      await signup(fullName.trim(), email.trim(), password, confirmPassword, membershipCategory, agreedToTerms);
      setSuccessMsg('Account created successfully! Welcome to Awareness Global Movement.');
      if (onSuccess) {
        setTimeout(() => {
          onSuccess();
          if (onClose) onClose();
        }, 1000);
      }
    } catch (err: any) {
      setError(err.message || 'Could not complete registration.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    clearForm();

    if (!email.trim()) {
      setError('Please enter your registered email address.');
      return;
    }

    setIsLoading(true);
    try {
      const msg = await forgotPassword(email.trim());
      setSuccessMsg(msg || 'Password reset instructions have been dispatched.');
    } catch (err: any) {
      setError(err.message || 'Failed to request password reset.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="w-full max-w-md mx-auto p-2">
      {/* Header */}
      <div className="text-center mb-6">
        <div className="inline-block mb-3">
          <BrandLogo size="md" />
        </div>
        <h2 className="text-2xl font-black text-[#2C1810] tracking-tight font-sans">
          {mode === 'login' && 'Sign In to Your Account'}
          {mode === 'signup' && 'Join the Movement'}
          {mode === 'forgot-password' && 'Reset Your Password'}
        </h2>
        <p className="text-xs text-[#795548] mt-1">
          {mode === 'login' && 'Track your verified environmental reusable bag impact.'}
          {mode === 'signup' && 'Unite with people worldwide reducing plastic bag waste.'}
          {mode === 'forgot-password' && 'Enter your email to receive recovery instructions.'}
        </p>
      </div>

      {/* Error / Success Feedback */}
      {error && (
        <div className="mb-4 p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs space-y-2">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
            <span className="leading-relaxed">{error}</span>
          </div>
          {(error.includes('APK webviews') ||
            error.includes('sessionStorage') ||
            error.includes('missing initial state') ||
            error.includes('popup')) && (
            <div className="pt-2 border-t border-red-200/70 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  const el = document.querySelector('input[type="email"]') as HTMLInputElement;
                  if (el) el.focus();
                }}
                className="px-2.5 py-1 rounded-lg bg-[#2C1810] text-[#FDFBF7] text-[11px] font-bold hover:bg-[#3E2723] transition-all cursor-pointer shadow-2xs"
              >
                Sign In with Email Below
              </button>
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setMode('forgot-password');
                }}
                className="px-2.5 py-1 rounded-lg bg-white border border-[#2C1810]/20 text-[#2C1810] text-[11px] font-semibold hover:bg-[#FDFBF7] transition-all cursor-pointer"
              >
                Set Password for Gmail
              </button>
              <a
                href={typeof window !== 'undefined' ? window.location.href : '#'}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1 rounded-lg bg-white border border-[#2C1810]/20 text-[#2C1810] text-[11px] font-semibold hover:bg-[#FDFBF7] transition-all cursor-pointer flex items-center gap-1"
              >
                <ExternalLink className="w-3 h-3 text-[#8D6E63]" />
                <span>Open in Chrome</span>
              </a>
            </div>
          )}
        </div>
      )}

      {successMsg && (
        <div className="mb-4 p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-start gap-2.5">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Android / Mobile Detection notice */}
      {isAndroidOrMobileApp && (mode === 'login' || mode === 'signup') && (
        <div className="mb-3 p-2.5 rounded-xl bg-[#2C1810]/5 border border-[#2C1810]/10 text-[#5D4037] text-[11px] flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-emerald-500 flex-shrink-0 animate-pulse" />
          <span>
            <strong>Android & Mobile Mode:</strong> Google sign-in opens Chrome safely, or sign in with Email & Password below.
          </span>
        </div>
      )}

      {/* Chrome Google OAuth Waiting State */}
      {chromeWaiting && (
        <div className="py-6 px-4 rounded-2xl bg-amber-50 border-2 border-[#D4AF37] text-center space-y-4 mb-4 animate-fadeIn">
          <div className="w-10 h-10 border-3 border-[#D4AF37] border-t-transparent rounded-full animate-spin mx-auto" />
          <div>
            <h3 className="text-sm font-bold text-[#2C1810]">
              Signing In with Google via Chrome...
            </h3>
            <p className="text-xs text-[#795548] mt-1 max-w-xs mx-auto leading-relaxed">
              Google Chrome was opened to authenticate your account safely. Complete sign-in in Chrome and this app will automatically connect!
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-1">
            {activeHandoff && (
              <a
                href={activeHandoff.chromeUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => {
                  try {
                    window.location.href = activeHandoff.intentUrl;
                  } catch {}
                }}
                className="w-full sm:w-auto px-4 py-2 rounded-xl bg-[#2C1810] text-[#FDFBF7] text-xs font-bold hover:bg-[#3E2723] flex items-center justify-center gap-1.5 cursor-pointer shadow-xs"
              >
                <ExternalLink className="w-3.5 h-3.5 text-[#D4AF37]" />
                <span>Open Google Chrome</span>
              </a>
            )}
            <button
              type="button"
              onClick={() => {
                setChromeWaiting(false);
                setIsLoading(false);
              }}
              className="w-full sm:w-auto px-4 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-[#2C1810] text-xs font-semibold hover:bg-white/80 cursor-pointer"
            >
              Cancel & Use Email
            </button>
          </div>
        </div>
      )}

      {/* Google Quick Sign-In Option for login & signup */}
      {!chromeWaiting && (mode === 'login' || mode === 'signup') && (
        <div className="space-y-3 mb-4">
          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={isLoading}
            className="w-full py-2.5 px-4 rounded-xl bg-white border border-[#2C1810]/20 hover:border-[#D4AF37] hover:bg-[#FDFBF7] text-[#2C1810] text-xs font-bold transition-all shadow-xs flex items-center justify-center gap-2.5 cursor-pointer disabled:opacity-50 active:scale-98"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24">
              <path
                fill="#4285F4"
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
              />
              <path
                fill="#34A853"
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
              />
              <path
                fill="#FBBC05"
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
              />
              <path
                fill="#EA4335"
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
              />
            </svg>
            <span>
              {mode === 'login'
                ? isAndroidOrMobileApp
                  ? 'Sign in with Google via Chrome'
                  : 'Continue with Google'
                : isAndroidOrMobileApp
                ? 'Sign up with Google via Chrome'
                : 'Sign up with Google'}
            </span>
          </button>

          <div className="relative flex items-center justify-center">
            <div className="border-t border-[#2C1810]/10 w-full" />
            <span className="bg-[#FFFDF8] px-2.5 text-[10px] uppercase font-bold text-[#8D6E63] absolute">
              or continue with email
            </span>
          </div>
        </div>
      )}

      {/* Forms */}
      {mode === 'login' && (
        <form onSubmit={handleLogin} className="space-y-4">
          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider mb-1.5">
              Email Address
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-[#8D6E63] absolute left-3.5 top-3.5" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                disabled={isLoading}
                className="w-full pl-10 pr-4 py-3 rounded-xl bg-white border border-[#2C1810]/20 text-sm text-[#2C1810] placeholder-[#A1887F] focus:outline-hidden focus:ring-2 focus:ring-[#D4AF37]"
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-bold text-[#2C1810] uppercase tracking-wider">
                Password
              </label>
              <button
                type="button"
                onClick={() => {
                  clearForm();
                  setMode('forgot-password');
                }}
                className="text-xs text-[#8D6E63] hover:text-[#2C1810] underline cursor-pointer"
              >
                Forgot Password?
              </button>
            </div>
            <div className="relative">
              <Lock className="w-4 h-4 text-[#8D6E63] absolute left-3.5 top-3.5" />
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                disabled={isLoading}
                className="w-full pl-10 pr-11 py-3 rounded-xl bg-white border border-[#2C1810]/20 text-sm text-[#2C1810] placeholder-[#A1887F] focus:outline-hidden focus:ring-2 focus:ring-[#D4AF37]"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3.5 top-3.5 text-[#8D6E63] hover:text-[#2C1810] cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full py-3 rounded-xl bg-[#2C1810] text-[#FDFBF7] text-sm font-bold hover:bg-[#3E2723] disabled:opacity-50 transition-all border border-[#D4AF37]/50 shadow-sm flex items-center justify-center gap-2 cursor-pointer mt-2"
          >
            {isLoading ? (
              <>
                <div className="w-4 h-4 border-2 border-[#D4AF37] border-t-transparent rounded-full animate-spin" />
                <span>Signing In...</span>
              </>
            ) : (
              <span>Log In</span>
            )}
          </button>

          <div className="text-center pt-3 border-t border-[#2C1810]/10 text-xs text-[#6D4C41]">
            Don't have an account?{' '}
            <button
              type="button"
              onClick={() => {
                clearForm();
                setMode('signup');
              }}
              className="font-bold text-[#2C1810] hover:underline cursor-pointer"
            >
              Sign Up
            </button>
          </div>
        </form>
      )}

      {mode === 'signup' && (
        <form onSubmit={handleSignup} className="space-y-3.5">
          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider mb-1">
              Full Name
            </label>
            <div className="relative">
              <User className="w-4 h-4 text-[#8D6E63] absolute left-3.5 top-3" />
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Your full legal or preferred name"
                disabled={isLoading}
                className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white border border-[#2C1810]/20 text-sm text-[#2C1810] placeholder-[#A1887F] focus:outline-hidden focus:ring-2 focus:ring-[#D4AF37]"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider mb-1">
              Email Address
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-[#8D6E63] absolute left-3.5 top-3" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                disabled={isLoading}
                className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white border border-[#2C1810]/20 text-sm text-[#2C1810] placeholder-[#A1887F] focus:outline-hidden focus:ring-2 focus:ring-[#D4AF37]"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider mb-1">
              Password (min. 6 characters)
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-[#8D6E63] absolute left-3.5 top-3" />
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                disabled={isLoading}
                className="w-full pl-10 pr-11 py-2.5 rounded-xl bg-white border border-[#2C1810]/20 text-sm text-[#2C1810] placeholder-[#A1887F] focus:outline-hidden focus:ring-2 focus:ring-[#D4AF37]"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3.5 top-3 text-[#8D6E63] hover:text-[#2C1810] cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider mb-1">
              Confirm Password
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-[#8D6E63] absolute left-3.5 top-3" />
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="••••••••"
                disabled={isLoading}
                className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white border border-[#2C1810]/20 text-sm text-[#2C1810] placeholder-[#A1887F] focus:outline-hidden focus:ring-2 focus:ring-[#D4AF37]"
              />
            </div>
          </div>

          {/* Membership Classification Selection */}
          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider mb-1.5">
              Membership Classification *
            </label>
            <div className="grid grid-cols-1 gap-2">
              {MEMBERSHIP_CATEGORIES.map((category) => {
                const selected = membershipCategory === category;
                const Icon =
                  category === 'High School Student'
                    ? BookOpen
                    : category === 'College Student'
                    ? GraduationCap
                    : User;
                return (
                  <button
                    key={category}
                    type="button"
                    disabled={isLoading}
                    onClick={() => setMembershipCategory(category)}
                    className={`w-full px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between transition-all cursor-pointer ${
                      selected
                        ? 'bg-[#FDFBF7] border-[#D4AF37] ring-2 ring-[#D4AF37]/30 text-[#2C1810]'
                        : 'bg-white border-[#2C1810]/15 hover:border-[#2C1810]/35 text-[#5D4037]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 text-xs font-bold">
                      <Icon className="w-4 h-4 text-[#D4AF37]" />
                      <span>{category}</span>
                    </span>
                    <span
                      className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                        selected ? 'border-[#2C1810] bg-[#2C1810]' : 'border-[#2C1810]/30'
                      }`}
                    >
                      {selected && <span className="w-1.5 h-1.5 rounded-full bg-[#D4AF37]" />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Community Rules and Terms & Conditions Agreement */}
          <div className="rounded-xl border border-[#2C1810]/15 bg-[#FDFBF7] p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-extrabold uppercase tracking-wider text-[#2C1810] flex items-center gap-1.5">
                <ScrollText className="w-3.5 h-3.5 text-[#D4AF37]" />
                <span>Community Rules & Terms</span>
              </span>
              <button
                type="button"
                onClick={() => setShowPolicyDetails((v) => !v)}
                className="text-[11px] font-bold text-[#795548] hover:text-[#2C1810] underline cursor-pointer"
              >
                {showPolicyDetails ? 'Hide Policy' : 'Read Policy'}
              </button>
            </div>

            {showPolicyDetails && (
              <div className="max-h-44 overflow-y-auto rounded-lg bg-white border border-[#2C1810]/10 p-3 space-y-3 text-[11px] text-[#5D4037] leading-relaxed">
                <div>
                  <p className="font-extrabold text-[#2C1810] uppercase text-[10px] mb-1">
                    Community Rules
                  </p>
                  <ol className="list-decimal pl-4 space-y-1">
                    {COMMUNITY_RULES.map((rule, i) => (
                      <li key={i}>{rule}</li>
                    ))}
                  </ol>
                </div>
                <div className="border-t border-[#2C1810]/10 pt-2">
                  <p className="font-extrabold text-[#2C1810] uppercase text-[10px] mb-1 flex items-center gap-1">
                    <ShieldCheck className="w-3 h-3 text-[#46705b]" />
                    <span>Terms and Conditions ({CURRENT_TERMS_VERSION})</span>
                  </p>
                  <ol className="list-decimal pl-4 space-y-1">
                    {TERMS_AND_CONDITIONS.map((term, i) => (
                      <li key={i}>{term}</li>
                    ))}
                  </ol>
                </div>
              </div>
            )}

            <label className="flex items-start gap-2 cursor-pointer text-[11px] text-[#2C1810] leading-snug">
              <input
                type="checkbox"
                checked={agreedToTerms}
                onChange={(e) => setAgreedToTerms(e.target.checked)}
                disabled={isLoading}
                className="mt-0.5 w-4 h-4 accent-[#2C1810] cursor-pointer"
              />
              <span>
                I accept the <strong>Community Rules</strong> and <strong>Terms and Conditions</strong> and confirm my membership classification is accurate.
              </span>
            </label>
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full py-3 rounded-xl bg-[#2C1810] text-[#FDFBF7] text-sm font-bold hover:bg-[#3E2723] disabled:opacity-50 transition-all border border-[#D4AF37]/50 shadow-sm flex items-center justify-center gap-2 cursor-pointer mt-2"
          >
            {isLoading ? (
              <>
                <div className="w-4 h-4 border-2 border-[#D4AF37] border-t-transparent rounded-full animate-spin" />
                <span>Creating Account...</span>
              </>
            ) : (
              <span>Join Movement</span>
            )}
          </button>

          <div className="text-center pt-3 border-t border-[#2C1810]/10 text-xs text-[#6D4C41]">
            Already have an account?{' '}
            <button
              type="button"
              onClick={() => {
                clearForm();
                setMode('login');
              }}
              className="font-bold text-[#2C1810] hover:underline cursor-pointer"
            >
              Log In
            </button>
          </div>
        </form>
      )}

      {mode === 'forgot-password' && (
        <form onSubmit={handleForgotPassword} className="space-y-4">
          <div>
            <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider mb-1.5">
              Registered Email Address
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-[#8D6E63] absolute left-3.5 top-3.5" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                disabled={isLoading}
                className="w-full pl-10 pr-4 py-3 rounded-xl bg-white border border-[#2C1810]/20 text-sm text-[#2C1810] placeholder-[#A1887F] focus:outline-hidden focus:ring-2 focus:ring-[#D4AF37]"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full py-3 rounded-xl bg-[#2C1810] text-[#FDFBF7] text-sm font-bold hover:bg-[#3E2723] disabled:opacity-50 transition-all border border-[#D4AF37]/50 shadow-sm flex items-center justify-center gap-2 cursor-pointer"
          >
            {isLoading ? (
              <>
                <div className="w-4 h-4 border-2 border-[#D4AF37] border-t-transparent rounded-full animate-spin" />
                <span>Processing...</span>
              </>
            ) : (
              <span>Reset Password</span>
            )}
          </button>

          <div className="text-center pt-3 border-t border-[#2C1810]/10">
            <button
              type="button"
              onClick={() => {
                clearForm();
                setMode('login');
              }}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-[#795548] hover:text-[#2C1810] cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Return to Log In</span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
