import React, { useState, useEffect } from 'react';
import {
  Lock,
  Mail,
  User as UserIcon,
  KeyRound,
  CheckCircle2,
  AlertTriangle,
  Shield,
  RefreshCw,
  ArrowLeft,
  Layers,
  Eye,
  EyeOff,
  Check,
} from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { formatRetryWait, getEmailCooldownStatus } from '../../lib/authEmailRateLimit';

const REMEMBERED_EMAIL_KEY = 'tradesync_remembered_email';
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const TradeSyncLogoMark: React.FC<{ className?: string }> = ({ className = 'h-5 w-5' }) => (
  <svg
    viewBox="0 0 28 28"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M7 7V21M7 10.5H9.5V16.5H7"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M14 5.5V22.5M12.2 9.5H15.8V17.5H12.2V9.5Z"
      stroke="#3478F6"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      fill="#3478F6"
      fillOpacity="0.2"
    />
    <path
      d="M21 6.5V20M19.5 11.5H22.5V16H19.5V11.5Z"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M4.5 19.5C8.5 19.5 10.5 13 14 13C17.5 13 19.5 8.5 23.5 8.5"
      stroke="#60A5FA"
      strokeWidth="1.6"
      strokeLinecap="round"
    />
  </svg>
);

const TradingArchitectureVisual: React.FC = () => (
  <div
    className="relative rounded-xl border border-[#24344F] bg-[#101827]/75 p-4 overflow-hidden"
    aria-hidden="true"
  >
    <div className="flex items-center justify-between text-[11px] text-slate-400 mb-3">
      <span className="font-medium text-slate-300">Synchronized Order Mirroring</span>
      <span className="font-mono tabular-nums text-slate-400">XAUUSD · EURUSD</span>
    </div>
    <svg
      viewBox="0 0 420 124"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className="w-full h-28 block"
    >
      <defs>
        <linearGradient id="tsCurveFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#3478F6" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#3478F6" stopOpacity="0.0" />
        </linearGradient>
      </defs>

      {/* Subtle price axis hairlines */}
      <line x1="0" y1="24" x2="420" y2="24" stroke="#1E2D45" strokeWidth="1" />
      <line x1="0" y1="56" x2="420" y2="56" stroke="#1E2D45" strokeWidth="1" strokeDasharray="3 4" />
      <line x1="0" y1="88" x2="420" y2="88" stroke="#1E2D45" strokeWidth="1" />

      {/* Quiet candlestick structures */}
      <g stroke="#334B72" strokeWidth="1.4" strokeLinecap="round">
        <line x1="28" y1="68" x2="28" y2="104" />
        <rect x="23" y="76" width="10" height="18" rx="1.5" fill="#1C2D47" stroke="#3B5580" />

        <line x1="68" y1="58" x2="68" y2="96" />
        <rect x="63" y="66" width="10" height="20" rx="1.5" fill="#1C2D47" stroke="#3B5580" />

        <line x1="108" y1="62" x2="108" y2="98" />
        <rect x="103" y="70" width="10" height="15" rx="1.5" fill="#17243A" stroke="#334B72" />

        <line x1="148" y1="48" x2="148" y2="88" />
        <rect x="143" y="56" width="10" height="20" rx="1.5" fill="#1E3A66" stroke="#3478F6" strokeOpacity="0.65" />

        <line x1="188" y1="42" x2="188" y2="80" />
        <rect x="183" y="50" width="10" height="18" rx="1.5" fill="#1E3A66" stroke="#3478F6" strokeOpacity="0.65" />

        <line x1="228" y1="48" x2="228" y2="82" />
        <rect x="223" y="54" width="10" height="14" rx="1.5" fill="#17243A" stroke="#334B72" />

        <line x1="268" y1="34" x2="268" y2="70" />
        <rect x="263" y="40" width="10" height="19" rx="1.5" fill="#1E3A66" stroke="#3478F6" strokeOpacity="0.8" />

        <line x1="308" y1="26" x2="308" y2="62" />
        <rect x="303" y="32" width="10" height="18" rx="1.5" fill="#1E3A66" stroke="#3478F6" strokeOpacity="0.8" />

        <line x1="348" y1="30" x2="348" y2="60" />
        <rect x="343" y="35" width="10" height="13" rx="1.5" fill="#17243A" stroke="#334B72" />

        <line x1="388" y1="16" x2="388" y2="50" />
        <rect x="383" y="22" width="10" height="18" rx="1.5" fill="#2554A8" stroke="#60A5FA" />
      </g>

      {/* Smooth synchronized execution curve */}
      <path
        d="M12 94 C58 88, 92 78, 134 69 C176 60, 210 66, 254 50 C298 34, 338 40, 404 20 L404 114 L12 114 Z"
        fill="url(#tsCurveFill)"
      />
      <path
        d="M12 94 C58 88, 92 78, 134 69 C176 60, 210 66, 254 50 C298 34, 338 40, 404 20"
        stroke="#3478F6"
        strokeWidth="2"
        strokeLinecap="round"
      />

      {/* Synchronized bridge nodes */}
      <circle cx="134" cy="69" r="3" fill="#101827" stroke="#60A5FA" strokeWidth="1.75" />
      <circle cx="254" cy="50" r="3" fill="#101827" stroke="#60A5FA" strokeWidth="1.75" />
      <circle cx="404" cy="20" r="3.5" fill="#3478F6" stroke="#BFDBFE" strokeWidth="1.5" />
    </svg>
  </div>
);

export const LoginPage: React.FC = () => {
  const {
    isConfigured,
    isRecoveryMode,
    signIn,
    signUp,
    resendVerificationEmail,
    resetPassword,
    updatePassword,
    clearRecoveryMode,
  } = useAuth();

  const [activeTab, setActiveTab] = useState<'signin' | 'signup' | 'reset'>('signin');
  const [email, setEmail] = useState<string>(() => {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(REMEMBERED_EMAIL_KEY) || '';
    }
    return '';
  });
  const [rememberMe, setRememberMe] = useState<boolean>(() => {
    if (typeof localStorage !== 'undefined') {
      return Boolean(localStorage.getItem(REMEMBERED_EMAIL_KEY));
    }
    return false;
  });

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');

  // Password visibility toggles
  const [showSignInPassword, setShowSignInPassword] = useState(false);
  const [showSignUpPassword, setShowSignUpPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmNewPassword, setShowConfirmNewPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [pendingVerificationEmail, setPendingVerificationEmail] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const activeEmailAction = activeTab === 'reset' ? 'reset' : 'signup';
  const emailCooldown = getEmailCooldownStatus(activeEmailAction, email, nowMs);
  const resendCooldown = getEmailCooldownStatus('resend', pendingVerificationEmail || email, nowMs);

  useEffect(() => {
    if (!emailCooldown.blocked && !resendCooldown.blocked) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [emailCooldown.blocked, resendCooldown.blocked]);

  useEffect(() => {
    setErrorMsg(null);
    setErrorCode(null);
    setSuccessMsg(null);
    setFieldErrors({});
  }, [activeTab, isRecoveryMode]);

  const clearFieldError = (field: string) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[field];
        return next;
      });
    }
  };

  const handleToggleRememberMe = (checked: boolean) => {
    setRememberMe(checked);
    if (!checked && typeof localStorage !== 'undefined') {
      localStorage.removeItem(REMEMBERED_EMAIL_KEY);
    }
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || resending) return;
    setErrorMsg(null);
    setErrorCode(null);
    setSuccessMsg(null);

    const nextErrors: Record<string, string> = {};
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !EMAIL_REGEX.test(trimmedEmail)) {
      nextErrors.email = 'Enter a valid email address.';
    }
    if (!password) {
      nextErrors.password = 'Enter your password.';
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setErrorMsg('Please review the highlighted fields before signing in.');
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    const res = await signIn(trimmedEmail, password);
    setSubmitting(false);

    if (res.success) {
      setPendingVerificationEmail(null);
      if (typeof localStorage !== 'undefined') {
        if (rememberMe) {
          localStorage.setItem(REMEMBERED_EMAIL_KEY, trimmedEmail);
        } else {
          localStorage.removeItem(REMEMBERED_EMAIL_KEY);
        }
      }
      setSuccessMsg('Signed in successfully. Opening your workspace...');
    } else {
      setErrorCode(res.code || null);
      if (res.emailNotConfirmed || res.code === 'EMAIL_NOT_CONFIRMED') {
        setPendingVerificationEmail(trimmedEmail);
      }
      setErrorMsg(res.error || 'Invalid credentials or unable to reach authentication service.');
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || resending) return;
    setErrorMsg(null);
    setErrorCode(null);
    setSuccessMsg(null);

    const nextErrors: Record<string, string> = {};
    const trimmedName = fullName.trim();
    const trimmedEmail = email.trim();

    if (trimmedName.length < 2) {
      nextErrors.fullName = 'Full name must be at least 2 characters.';
    }
    if (!trimmedEmail || !EMAIL_REGEX.test(trimmedEmail)) {
      nextErrors.email = 'Enter a valid email address.';
    }
    if (password.length < 6) {
      nextErrors.password = 'Password must be at least 6 characters long.';
    }
    if (password !== confirmPassword) {
      nextErrors.confirmPassword = 'Passwords do not match.';
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setErrorMsg(Object.values(nextErrors)[0]);
      return;
    }

    if (
      pendingVerificationEmail &&
      trimmedEmail.toLowerCase() === pendingVerificationEmail.toLowerCase()
    ) {
      setErrorCode('EXISTING_UNVERIFIED_ACCOUNT');
      setErrorMsg(
        `An unconfirmed account already exists for ${trimmedEmail}. Please resend the verification email or sign in once confirmed instead of creating a duplicate account.`
      );
      return;
    }

    const activeCooldown = getEmailCooldownStatus('signup', trimmedEmail);
    if (activeCooldown.blocked) {
      setNowMs(Date.now());
      setErrorCode(activeCooldown.kind === 'rate_limit' ? 'EMAIL_RATE_LIMIT_EXCEEDED' : 'COOLDOWN_ACTIVE');
      setErrorMsg(activeCooldown.message);
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    const res = await signUp(trimmedEmail, password, trimmedName);
    setSubmitting(false);
    setNowMs(Date.now());

    if (res.success) {
      if (res.requiresEmailConfirmation) {
        setPendingVerificationEmail(trimmedEmail);
        setSuccessMsg(
          res.existingAccountNotice
            ? 'Your request has been processed. If an account with this email already exists, please sign in or use Forgot Password. Otherwise, check your inbox and spam folder to confirm your email.'
            : 'Trader account created. Please check your inbox and spam folder to confirm your email address, then sign in to continue.'
        );
      } else {
        setPendingVerificationEmail(null);
        setSuccessMsg('Trader account created. Signing you into your workspace...');
      }
      setPassword('');
      setConfirmPassword('');
    } else {
      setErrorCode(res.code || null);
      setErrorMsg(res.error || 'Unable to register account.');
    }
  };

  const handleResendVerification = async () => {
    const targetEmail = (pendingVerificationEmail || email).trim();
    if (!targetEmail || resending || submitting) return;
    setErrorMsg(null);
    setErrorCode(null);

    const activeCooldown = getEmailCooldownStatus('resend', targetEmail);
    if (activeCooldown.blocked) {
      setNowMs(Date.now());
      setErrorCode(activeCooldown.kind === 'rate_limit' ? 'EMAIL_RATE_LIMIT_EXCEEDED' : 'COOLDOWN_ACTIVE');
      setErrorMsg(activeCooldown.message);
      return;
    }

    setResending(true);
    const res = await resendVerificationEmail(targetEmail);
    setResending(false);
    setNowMs(Date.now());

    if (res.success) {
      setSuccessMsg(
        `Verification email sent to ${targetEmail}. Please check your inbox and spam folder before requesting another link.`
      );
    } else {
      setErrorCode(res.code || null);
      setErrorMsg(res.error || 'Unable to resend verification email right now.');
    }
  };

  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || resending) return;
    setErrorMsg(null);
    setErrorCode(null);
    setSuccessMsg(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !EMAIL_REGEX.test(trimmedEmail)) {
      setFieldErrors({ email: 'Enter a valid email address.' });
      setErrorMsg('Please enter the email address associated with your account.');
      return;
    }

    const activeCooldown = getEmailCooldownStatus('reset', trimmedEmail);
    if (activeCooldown.blocked) {
      setNowMs(Date.now());
      setErrorCode(activeCooldown.kind === 'rate_limit' ? 'EMAIL_RATE_LIMIT_EXCEEDED' : 'COOLDOWN_ACTIVE');
      setErrorMsg(activeCooldown.message);
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    const res = await resetPassword(trimmedEmail);
    setSubmitting(false);
    setNowMs(Date.now());

    if (res.success) {
      setSuccessMsg('Password recovery instructions sent. Check your inbox and spam folder to set a new password.');
    } else {
      setErrorCode(res.code || null);
      setErrorMsg(res.error || 'Failed to dispatch password reset email.');
    }
  };

  const handleCompleteRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    const nextErrors: Record<string, string> = {};
    if (newPassword.length < 6) {
      nextErrors.newPassword = 'New password must be at least 6 characters.';
    }
    if (newPassword !== confirmNewPassword) {
      nextErrors.confirmNewPassword = 'Passwords do not match.';
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setErrorMsg(Object.values(nextErrors)[0]);
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    const res = await updatePassword(newPassword);
    setSubmitting(false);

    if (res.success) {
      setSuccessMsg('Password updated successfully. Signing you into your workspace...');
      setNewPassword('');
      setConfirmNewPassword('');
    } else {
      setErrorMsg(res.error || 'Failed to update password.');
    }
  };

  const inputBaseClass = (hasError?: boolean, withRightToggle?: boolean) =>
    `w-full min-h-[44px] rounded-xl border bg-[#101827] pl-10 ${
      withRightToggle ? 'pr-11' : 'pr-3.5'
    } py-2.5 text-sm text-slate-100 placeholder-slate-500 transition-colors duration-150 focus:outline-none focus:ring-2 ${
      hasError
        ? 'border-rose-500/70 focus:border-rose-400 focus:ring-rose-500/20'
        : 'border-[#263854] hover:border-[#344C70] focus:border-[#3478F6] focus:ring-[#3478F6]/20'
    }`;

  return (
    <div
      className="relative min-h-screen bg-[#101827] text-slate-100 flex flex-col justify-between p-4 sm:p-6 lg:p-10 font-sans overflow-x-hidden selection:bg-[#3478F6]/25 selection:text-white"
      style={{
        backgroundImage:
          'radial-gradient(circle at 18% 12%, rgba(52, 120, 246, 0.10), transparent 42%), radial-gradient(circle at 82% 85%, rgba(52, 120, 246, 0.07), transparent 46%), linear-gradient(to right, rgba(38, 56, 84, 0.16) 1px, transparent 1px), linear-gradient(to bottom, rgba(38, 56, 84, 0.16) 1px, transparent 1px)',
        backgroundSize: '100% 100%, 100% 100%, 56px 56px, 56px 56px',
      }}
    >
      {/* Top Bar */}
      <header className="relative z-10 max-w-6xl w-full mx-auto flex items-center justify-between gap-4 py-1">
        <div className="flex items-center gap-3 whitespace-nowrap shrink-0">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#17243A] border border-[#263854] text-slate-100 shadow-sm">
            <TradeSyncLogoMark className="h-5 w-5" />
          </div>
          <span className="text-base font-bold tracking-tight text-white">TradeSync MT5</span>
        </div>

        <div className="hidden sm:flex items-center gap-2 text-xs text-slate-400">
          <span>Automated MT5 Copy Trading</span>
          <span aria-hidden="true">·</span>
          <span>Demo-Only Execution</span>
        </div>
      </header>

      {/* Main Content */}
      <main className="relative z-10 max-w-6xl w-full mx-auto my-auto py-6 sm:py-8 grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-10 items-stretch">
        {/* Left: Fintech Platform Overview (shown cleanly below auth card on mobile, left on desktop) */}
        <section className="order-2 lg:order-1 lg:col-span-6 min-w-0 flex flex-col justify-between rounded-2xl border border-[#24344F] bg-[#17243A]/55 p-6 sm:p-8 space-y-6">
          <div className="space-y-5">
            <div className="space-y-2.5">
              <p className="text-xs font-medium text-[#60A5FA]">
                Multi-Account Execution Bridge
              </p>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white text-balance leading-tight">
                Precision MetaTrader 5 Copy Trading Portal
              </h1>
              <p className="text-sm text-slate-300 leading-relaxed max-w-xl">
                Connect your broker terminal and manage automated trade replication with strict role-based workspace isolation and verified demo safeguards.
              </p>
            </div>

            <TradingArchitectureVisual />

            <div className="space-y-4 border-t border-[#24344F] pt-5 text-xs">
              <div className="flex items-start gap-3">
                <Shield className="h-4 w-4 text-[#3478F6] shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="font-semibold text-slate-100 text-sm">Role-Isolated Workspace Access</p>
                  <p className="text-slate-400 mt-1 leading-relaxed">
                    Dedicated environments for Super Administrators, Strategy Mentors, and Follower Traders with strict tenant privacy.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3">
                <Layers className="h-4 w-4 text-[#60A5FA] shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="font-semibold text-slate-100 text-sm">Verified Demo Account Safeguards</p>
                  <p className="text-slate-400 mt-1 leading-relaxed">
                    Expert Advisors and bridge routing enforce{' '}
                    <code className="font-mono text-slate-200 break-words">ACCOUNT_TRADE_MODE_DEMO</code>{' '}
                    and live broker symbol verification on every instruction.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="pt-4 border-t border-[#24344F] flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
            <span>Authenticated Supabase Cloud Access</span>
            <span className="font-mono text-[11px] text-slate-300">
              TLS · Row-Level Security
            </span>
          </div>
        </section>

        {/* Right: Primary Authentication Card */}
        <section className="order-1 lg:order-2 lg:col-span-6 min-w-0 flex items-center justify-center">
          <div className="w-full max-w-lg rounded-2xl border border-[#253652] bg-[#17243A] p-6 sm:p-8 shadow-[0_24px_60px_-15px_rgba(2,6,23,0.75)]">
            {isRecoveryMode ? (
              <div className="space-y-6">
                {/* Recovery Header */}
                <div className="space-y-2">
                  <div className="flex items-center gap-2.5 text-white">
                    <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#101827] border border-[#263854] text-[#3478F6]">
                      <KeyRound className="h-4 w-4" />
                    </div>
                    <h2 className="text-2xl font-bold tracking-tight text-white">Set New Password</h2>
                  </div>
                  <p className="text-sm text-slate-400">
                    Enter and confirm your new password to complete account recovery.
                  </p>
                </div>

                {errorMsg && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3.5 text-xs text-rose-200"
                  >
                    <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400 mt-0.5" />
                    <span className="leading-relaxed">{errorMsg}</span>
                  </div>
                )}

                {successMsg && (
                  <div
                    role="status"
                    className="flex items-start gap-2.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 text-xs text-emerald-200"
                  >
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400 mt-0.5" />
                    <span className="leading-relaxed">{successMsg}</span>
                  </div>
                )}

                <form onSubmit={handleCompleteRecovery} noValidate className="space-y-4">
                  <div className="space-y-1.5">
                    <label htmlFor="recovery-new-password" className="block text-xs font-medium text-slate-200">
                      New Password
                    </label>
                    <div className="relative">
                      <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                      <input
                        id="recovery-new-password"
                        type={showNewPassword ? 'text' : 'password'}
                        required
                        autoComplete="new-password"
                        value={newPassword}
                        onChange={(e) => {
                          setNewPassword(e.target.value);
                          clearFieldError('newPassword');
                        }}
                        placeholder="Minimum 6 characters"
                        className={inputBaseClass(Boolean(fieldErrors.newPassword), true)}
                      />
                      <button
                        type="button"
                        onClick={() => setShowNewPassword((v) => !v)}
                        aria-label={showNewPassword ? 'Hide new password' : 'Show new password'}
                        className="absolute right-2 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:text-slate-200 hover:bg-[#1E2E4A] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70"
                      >
                        {showNewPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                    {fieldErrors.newPassword && (
                      <p className="text-xs text-rose-300">{fieldErrors.newPassword}</p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="recovery-confirm-password" className="block text-xs font-medium text-slate-200">
                      Confirm New Password
                    </label>
                    <div className="relative">
                      <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                      <input
                        id="recovery-confirm-password"
                        type={showConfirmNewPassword ? 'text' : 'password'}
                        required
                        autoComplete="new-password"
                        value={confirmNewPassword}
                        onChange={(e) => {
                          setConfirmNewPassword(e.target.value);
                          clearFieldError('confirmNewPassword');
                        }}
                        placeholder="Re-enter new password"
                        className={inputBaseClass(Boolean(fieldErrors.confirmNewPassword), true)}
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmNewPassword((v) => !v)}
                        aria-label={showConfirmNewPassword ? 'Hide confirmation password' : 'Show confirmation password'}
                        className="absolute right-2 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:text-slate-200 hover:bg-[#1E2E4A] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70"
                      >
                        {showConfirmNewPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                    {fieldErrors.confirmNewPassword && (
                      <p className="text-xs text-rose-300">{fieldErrors.confirmNewPassword}</p>
                    )}
                  </div>

                  <div className="flex items-center gap-3 pt-2">
                    <button
                      type="submit"
                      disabled={submitting}
                      className="flex-1 min-h-[44px] rounded-xl bg-[#3478F6] hover:bg-[#2563EB] active:bg-[#1D4ED8] disabled:opacity-50 disabled:cursor-not-allowed py-2.5 px-4 text-sm font-semibold text-white shadow-sm transition-colors duration-150 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6] focus-visible:ring-offset-2 focus-visible:ring-offset-[#17243A]"
                    >
                      {submitting && <RefreshCw className="h-4 w-4 animate-spin" />}
                      <span>{submitting ? 'Updating Password...' : 'Update Password'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={clearRecoveryMode}
                      className="min-h-[44px] rounded-xl border border-[#263854] bg-[#101827] hover:bg-[#1E2E4A] px-4 py-2.5 text-sm font-medium text-slate-300 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70"
                    >
                      Back
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              <div className="space-y-6">
                {/* Brand Lockup + Dynamic Heading */}
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#101827] border border-[#263854] text-slate-100">
                        <TradeSyncLogoMark className="h-4 w-4" />
                      </div>
                      <span className="text-sm font-semibold tracking-tight text-slate-200">
                        TradeSync MT5
                      </span>
                    </div>

                    {activeTab !== 'reset' && (
                      <div
                        role="tablist"
                        aria-label="Authentication view"
                        className="inline-flex items-center gap-1 rounded-xl border border-[#263854] bg-[#101827] p-1"
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={activeTab === 'signin'}
                          onClick={() => setActiveTab('signin')}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70 ${
                            activeTab === 'signin'
                              ? 'bg-[#3478F6] text-white shadow-sm'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          Sign In
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={activeTab === 'signup'}
                          onClick={() => setActiveTab('signup')}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70 ${
                            activeTab === 'signup'
                              ? 'bg-[#3478F6] text-white shadow-sm'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          Create Account
                        </button>
                      </div>
                    )}
                  </div>

                  {activeTab === 'signin' && (
                    <div className="space-y-1.5 pt-1">
                      <h2 className="text-2xl font-bold tracking-tight text-white">Welcome Back</h2>
                      <p className="text-sm text-slate-400">
                        Sign in to monitor your connected MT5 accounts and trade synchronization.
                      </p>
                    </div>
                  )}

                  {activeTab === 'signup' && (
                    <div className="space-y-1.5 pt-1">
                      <h2 className="text-2xl font-bold tracking-tight text-white">Create Your Account</h2>
                      <p className="text-sm text-slate-400">
                        Register a Follower Trader profile to get started with automated copy trading.
                      </p>
                    </div>
                  )}

                  {activeTab === 'reset' && (
                    <div className="space-y-1.5 pt-1">
                      <h2 className="text-2xl font-bold tracking-tight text-white">Reset Password</h2>
                      <p className="text-sm text-slate-400">
                        Enter your registered email address to receive a secure password recovery link.
                      </p>
                    </div>
                  )}
                </div>

                {!isConfigured && (
                  <div
                    role="alert"
                    className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-amber-200 flex items-start gap-2.5"
                  >
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
                    <span className="leading-relaxed">
                      Cloud authentication is not configured in this environment. Set{' '}
                      <code className="font-mono text-slate-100">VITE_SUPABASE_URL</code> and{' '}
                      <code className="font-mono text-slate-100">VITE_SUPABASE_ANON_KEY</code> to enable sign-in.
                    </span>
                  </div>
                )}

                {(() => {
                  const activeRateLimitNotice =
                    !errorMsg &&
                    emailCooldown.blocked &&
                    emailCooldown.kind === 'rate_limit' &&
                    (activeTab === 'signup' || activeTab === 'reset');
                  const displayError = errorMsg || (activeRateLimitNotice ? emailCooldown.message : null);
                  const isRateLimit =
                    errorCode === 'EMAIL_RATE_LIMIT_EXCEEDED' || activeRateLimitNotice;
                  const isEmailPending =
                    errorCode === 'EMAIL_NOT_CONFIRMED' || errorCode === 'EXISTING_UNVERIFIED_ACCOUNT';
                  const isWarningTone = isRateLimit || isEmailPending;
                  const canResendFromAlert =
                    Boolean((pendingVerificationEmail || email).trim()) &&
                    (isEmailPending || (isRateLimit && Boolean(pendingVerificationEmail)));

                  if (!displayError) return null;
                  return (
                    <div
                      role="alert"
                      className={`flex flex-col gap-2 rounded-xl border p-3.5 text-xs ${
                        isWarningTone
                          ? 'border-amber-500/40 bg-amber-500/10 text-amber-100'
                          : 'border-rose-500/35 bg-rose-500/10 text-rose-200'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle
                          className={`h-4 w-4 shrink-0 mt-0.5 ${
                            isWarningTone ? 'text-amber-400' : 'text-rose-400'
                          }`}
                        />
                        <div className="space-y-1">
                          {isEmailPending && (
                            <p className="font-semibold text-amber-300 uppercase tracking-wide text-[10px]">
                              Verification Status: Email Confirmation Pending
                            </p>
                          )}
                          <span className="leading-relaxed block">{displayError}</span>
                        </div>
                      </div>
                      {(isWarningTone || errorCode === 'ALREADY_REGISTERED') && (
                        <div className="flex flex-wrap items-center justify-between gap-2 pl-6 pt-1">
                          {canResendFromAlert && (
                            <button
                              type="button"
                              onClick={handleResendVerification}
                              disabled={resending || submitting || resendCooldown.blocked}
                              className="font-semibold text-amber-200 hover:text-white disabled:opacity-50 disabled:cursor-not-allowed underline underline-offset-2"
                            >
                              {resending
                                ? 'Sending verification email...'
                                : resendCooldown.blocked
                                ? `Resend available in ${formatRetryWait(resendCooldown.remainingSeconds)}`
                                : 'Resend verification email'}
                            </button>
                          )}
                          {!canResendFromAlert && emailCooldown.blocked && (
                            <span className="font-mono text-[11px] text-amber-300">
                              Retry available in {formatRetryWait(emailCooldown.remainingSeconds)}
                            </span>
                          )}
                          {activeTab !== 'signin' && (
                            <button
                              type="button"
                              onClick={() => setActiveTab('signin')}
                              className="font-semibold text-[#93C5FD] hover:text-white underline underline-offset-2"
                            >
                              Switch to Sign In
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {successMsg && (
                  <div
                    role="status"
                    className="flex flex-col gap-2.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 text-xs text-emerald-200"
                  >
                    <div className="flex items-start gap-2.5">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400 mt-0.5" />
                      <span className="leading-relaxed">{successMsg}</span>
                    </div>
                    {activeTab === 'signup' && pendingVerificationEmail && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pl-6 pt-1 border-t border-emerald-500/20">
                        <button
                          type="button"
                          onClick={handleResendVerification}
                          disabled={resending || submitting || resendCooldown.blocked}
                          className="font-semibold text-emerald-100 hover:text-white disabled:opacity-50 disabled:cursor-not-allowed underline underline-offset-2"
                        >
                          {resending
                            ? 'Sending verification email...'
                            : resendCooldown.blocked
                            ? `Resend available in ${formatRetryWait(resendCooldown.remainingSeconds)}`
                            : 'Resend verification email'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveTab('signin')}
                          className="font-semibold text-[#93C5FD] hover:text-white"
                        >
                          Go to Sign In
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* SIGN IN FORM */}
                {activeTab === 'signin' && (
                  <form onSubmit={handleSignIn} noValidate className="space-y-4">
                    <div className="space-y-1.5">
                      <label htmlFor="signin-email" className="block text-xs font-medium text-slate-200">
                        Email Address
                      </label>
                      <div className="relative">
                        <Mail className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                        <input
                          id="signin-email"
                          type="email"
                          required
                          autoComplete="email"
                          value={email}
                          onChange={(e) => {
                            setEmail(e.target.value);
                            clearFieldError('email');
                          }}
                          placeholder="name@company.com"
                          className={inputBaseClass(Boolean(fieldErrors.email), false)}
                        />
                      </div>
                      {fieldErrors.email && (
                        <p className="text-xs text-rose-300">{fieldErrors.email}</p>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="signin-password" className="block text-xs font-medium text-slate-200">
                        Password
                      </label>
                      <div className="relative">
                        <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                        <input
                          id="signin-password"
                          type={showSignInPassword ? 'text' : 'password'}
                          required
                          autoComplete="current-password"
                          value={password}
                          onChange={(e) => {
                            setPassword(e.target.value);
                            clearFieldError('password');
                          }}
                          placeholder="Enter your password"
                          className={inputBaseClass(Boolean(fieldErrors.password), true)}
                        />
                        <button
                          type="button"
                          onClick={() => setShowSignInPassword((v) => !v)}
                          aria-label={showSignInPassword ? 'Hide password' : 'Show password'}
                          className="absolute right-2 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:text-slate-200 hover:bg-[#1E2E4A] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70"
                        >
                          {showSignInPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                      {fieldErrors.password && (
                        <p className="text-xs text-rose-300">{fieldErrors.password}</p>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-3 pt-0.5">
                      <label
                        htmlFor="remember-me"
                        className="inline-flex items-center gap-2.5 cursor-pointer select-none text-xs text-slate-300 hover:text-white transition-colors duration-150"
                      >
                        <span className="relative flex h-4 w-4 items-center justify-center">
                          <input
                            id="remember-me"
                            type="checkbox"
                            checked={rememberMe}
                            onChange={(e) => handleToggleRememberMe(e.target.checked)}
                            className="peer sr-only"
                          />
                          <span className="h-4 w-4 rounded border border-[#344C70] bg-[#101827] peer-checked:bg-[#3478F6] peer-checked:border-[#3478F6] peer-focus-visible:ring-2 peer-focus-visible:ring-[#3478F6]/70 transition-colors duration-150 flex items-center justify-center">
                            {rememberMe && <Check className="h-3 w-3 text-white stroke-[2.5]" />}
                          </span>
                        </span>
                        <span>Remember Me</span>
                      </label>

                      <button
                        type="button"
                        onClick={() => setActiveTab('reset')}
                        className="text-xs font-medium text-[#60A5FA] hover:text-[#93C5FD] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70 rounded px-1 py-0.5 whitespace-nowrap"
                      >
                        Forgot Password?
                      </button>
                    </div>

                    <button
                      type="submit"
                      disabled={submitting || !isConfigured}
                      className="w-full min-h-[44px] rounded-xl bg-[#3478F6] hover:bg-[#2563EB] active:bg-[#1D4ED8] disabled:opacity-50 disabled:cursor-not-allowed py-2.5 px-4 text-sm font-semibold text-white shadow-sm transition-colors duration-150 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6] focus-visible:ring-offset-2 focus-visible:ring-offset-[#17243A]"
                    >
                      {submitting && <RefreshCw className="h-4 w-4 animate-spin" />}
                      <span>{submitting ? 'Signing In...' : 'Sign In'}</span>
                    </button>

                    <div className="pt-3 border-t border-[#24344F] text-center text-xs text-slate-400">
                      <span>Don&apos;t have an account? </span>
                      <button
                        type="button"
                        onClick={() => setActiveTab('signup')}
                        className="font-semibold text-[#60A5FA] hover:text-[#93C5FD] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70 rounded px-1 py-0.5"
                      >
                        Create Account
                      </button>
                    </div>
                  </form>
                )}

                {/* SIGN UP FORM */}
                {activeTab === 'signup' && (
                  <form onSubmit={handleSignUp} noValidate className="space-y-4">
                    <div className="rounded-xl border border-[#24344F] bg-[#101827]/75 px-3.5 py-2.5 text-xs text-slate-300 leading-relaxed">
                      Self-registration provisions a <strong className="font-semibold text-white">Follower Trader</strong> account. Mentor and administrator roles are assigned internally.
                    </div>

                    {pendingVerificationEmail &&
                      email.trim().toLowerCase() === pendingVerificationEmail.toLowerCase() &&
                      !errorMsg &&
                      !successMsg && (
                        <div
                          role="status"
                          className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-100 space-y-2"
                        >
                          <p className="font-semibold text-amber-300 uppercase tracking-wide text-[10px]">
                            Verification Status: Email Confirmation Pending
                          </p>
                          <p className="leading-relaxed">
                            An account for <strong className="text-white">{pendingVerificationEmail}</strong> already exists and is awaiting email confirmation. Use resend verification instead of creating a duplicate account.
                          </p>
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                            <button
                              type="button"
                              onClick={handleResendVerification}
                              disabled={resending || submitting || resendCooldown.blocked}
                              className="font-semibold text-amber-200 hover:text-white disabled:opacity-50 disabled:cursor-not-allowed underline underline-offset-2"
                            >
                              {resending
                                ? 'Sending verification email...'
                                : resendCooldown.blocked
                                ? `Resend available in ${formatRetryWait(resendCooldown.remainingSeconds)}`
                                : 'Resend verification email'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setActiveTab('signin')}
                              className="font-semibold text-[#93C5FD] hover:text-white underline underline-offset-2"
                            >
                              Switch to Sign In
                            </button>
                          </div>
                        </div>
                      )}

                    <div className="space-y-1.5">
                      <label htmlFor="signup-fullname" className="block text-xs font-medium text-slate-200">
                        Full Name
                      </label>
                      <div className="relative">
                        <UserIcon className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                        <input
                          id="signup-fullname"
                          type="text"
                          required
                          autoComplete="name"
                          value={fullName}
                          onChange={(e) => {
                            setFullName(e.target.value);
                            clearFieldError('fullName');
                          }}
                          placeholder="Jordan Miller"
                          className={inputBaseClass(Boolean(fieldErrors.fullName), false)}
                        />
                      </div>
                      {fieldErrors.fullName && (
                        <p className="text-xs text-rose-300">{fieldErrors.fullName}</p>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="signup-email" className="block text-xs font-medium text-slate-200">
                        Email Address
                      </label>
                      <div className="relative">
                        <Mail className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                        <input
                          id="signup-email"
                          type="email"
                          required
                          autoComplete="email"
                          value={email}
                          onChange={(e) => {
                            setEmail(e.target.value);
                            clearFieldError('email');
                          }}
                          placeholder="trader@company.com"
                          className={inputBaseClass(Boolean(fieldErrors.email), false)}
                        />
                      </div>
                      {fieldErrors.email && (
                        <p className="text-xs text-rose-300">{fieldErrors.email}</p>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="signup-password" className="block text-xs font-medium text-slate-200">
                        Password
                      </label>
                      <div className="relative">
                        <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                        <input
                          id="signup-password"
                          type={showSignUpPassword ? 'text' : 'password'}
                          required
                          autoComplete="new-password"
                          value={password}
                          onChange={(e) => {
                            setPassword(e.target.value);
                            clearFieldError('password');
                          }}
                          placeholder="Minimum 6 characters"
                          className={inputBaseClass(Boolean(fieldErrors.password), true)}
                        />
                        <button
                          type="button"
                          onClick={() => setShowSignUpPassword((v) => !v)}
                          aria-label={showSignUpPassword ? 'Hide password' : 'Show password'}
                          className="absolute right-2 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:text-slate-200 hover:bg-[#1E2E4A] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70"
                        >
                          {showSignUpPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                      {fieldErrors.password && (
                        <p className="text-xs text-rose-300">{fieldErrors.password}</p>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="signup-confirm-password" className="block text-xs font-medium text-slate-200">
                        Confirm Password
                      </label>
                      <div className="relative">
                        <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                        <input
                          id="signup-confirm-password"
                          type={showConfirmPassword ? 'text' : 'password'}
                          required
                          autoComplete="new-password"
                          value={confirmPassword}
                          onChange={(e) => {
                            setConfirmPassword(e.target.value);
                            clearFieldError('confirmPassword');
                          }}
                          placeholder="Re-enter your password"
                          className={inputBaseClass(Boolean(fieldErrors.confirmPassword), true)}
                        />
                        <button
                          type="button"
                          onClick={() => setShowConfirmPassword((v) => !v)}
                          aria-label={showConfirmPassword ? 'Hide confirmation password' : 'Show confirmation password'}
                          className="absolute right-2 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:text-slate-200 hover:bg-[#1E2E4A] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70"
                        >
                          {showConfirmPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                      {fieldErrors.confirmPassword && (
                        <p className="text-xs text-rose-300">{fieldErrors.confirmPassword}</p>
                      )}
                    </div>

                    <button
                      type="submit"
                      disabled={submitting || resending || !isConfigured || emailCooldown.blocked}
                      className="w-full min-h-[44px] rounded-xl bg-[#3478F6] hover:bg-[#2563EB] active:bg-[#1D4ED8] disabled:opacity-50 disabled:cursor-not-allowed py-2.5 px-4 text-sm font-semibold text-white shadow-sm transition-colors duration-150 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6] focus-visible:ring-offset-2 focus-visible:ring-offset-[#17243A]"
                    >
                      {submitting && <RefreshCw className="h-4 w-4 animate-spin" />}
                      <span>
                        {submitting
                          ? 'Creating Account...'
                          : emailCooldown.blocked
                          ? `Retry in ${formatRetryWait(emailCooldown.remainingSeconds)}`
                          : 'Create Account'}
                      </span>
                    </button>

                    <div className="pt-3 border-t border-[#24344F] text-center text-xs text-slate-400">
                      <span>Already have an account? </span>
                      <button
                        type="button"
                        onClick={() => setActiveTab('signin')}
                        className="font-semibold text-[#60A5FA] hover:text-[#93C5FD] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70 rounded px-1 py-0.5"
                      >
                        Sign In
                      </button>
                    </div>
                  </form>
                )}

                {/* PASSWORD RESET FORM */}
                {activeTab === 'reset' && (
                  <form onSubmit={handleReset} noValidate className="space-y-4">
                    <div className="space-y-1.5">
                      <label htmlFor="reset-email" className="block text-xs font-medium text-slate-200">
                        Email Address
                      </label>
                      <div className="relative">
                        <Mail className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                        <input
                          id="reset-email"
                          type="email"
                          required
                          autoComplete="email"
                          value={email}
                          onChange={(e) => {
                            setEmail(e.target.value);
                            clearFieldError('email');
                          }}
                          placeholder="name@company.com"
                          className={inputBaseClass(Boolean(fieldErrors.email), false)}
                        />
                      </div>
                      {fieldErrors.email && (
                        <p className="text-xs text-rose-300">{fieldErrors.email}</p>
                      )}
                    </div>

                    <button
                      type="submit"
                      disabled={submitting || resending || !isConfigured || emailCooldown.blocked}
                      className="w-full min-h-[44px] rounded-xl bg-[#3478F6] hover:bg-[#2563EB] active:bg-[#1D4ED8] disabled:opacity-50 disabled:cursor-not-allowed py-2.5 px-4 text-sm font-semibold text-white shadow-sm transition-colors duration-150 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6] focus-visible:ring-offset-2 focus-visible:ring-offset-[#17243A]"
                    >
                      {submitting && <RefreshCw className="h-4 w-4 animate-spin" />}
                      <span>
                        {submitting
                          ? 'Sending Recovery Link...'
                          : emailCooldown.blocked
                          ? `Retry in ${formatRetryWait(emailCooldown.remainingSeconds)}`
                          : 'Send Recovery Link'}
                      </span>
                    </button>

                    <div className="pt-3 border-t border-[#24344F] text-center">
                      <button
                        type="button"
                        onClick={() => setActiveTab('signin')}
                        className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#60A5FA] hover:text-[#93C5FD] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3478F6]/70 rounded px-2 py-1"
                      >
                        <ArrowLeft className="h-3.5 w-3.5" />
                        <span>Back to Sign In</span>
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="relative z-10 max-w-6xl w-full mx-auto py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-xs text-slate-400">
        <span>TradeSync MT5</span>
        <span>Demo-only automated trade copying · No live real-money execution</span>
      </footer>
    </div>
  );
};
