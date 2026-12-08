import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  User,
  Shield,
  Key,
  Bell,
  Lock,
  Save,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Cloud,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { useAuth } from '../../contexts/AuthContext';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_TIMEZONE,
  SUPPORTED_TIMEZONES,
  areNotificationPreferencesEqual,
  normalizeNotificationPreferences,
} from '../../lib/profileSettings';

export const AccountSettingsView: React.FC = () => {
  const { currentUser, updateCurrentUserProfile, setIsAuthModalOpen } = useApp();
  const { isCloudMode, profileStatus, profileError, refreshProfile } = useAuth();

  const persistedFullName = currentUser.fullName || '';
  const persistedPhone = currentUser.phone ?? '';
  const persistedTimezone = currentUser.timezone || DEFAULT_TIMEZONE;
  const persistedNotifPrefs = useMemo(
    () =>
      normalizeNotificationPreferences(
        currentUser.notificationPreferences,
        DEFAULT_NOTIFICATION_PREFERENCES
      ),
    [currentUser.notificationPreferences]
  );

  // Profile Form Draft State
  const [fullName, setFullName] = useState(persistedFullName);
  const [phone, setPhone] = useState(persistedPhone);
  const [timezone, setTimezone] = useState(persistedTimezone);

  // Notification Preferences Draft State
  const [notifTradeExecute, setNotifTradeExecute] = useState(
    persistedNotifPrefs.tradeExecutionAlerts
  );
  const [notifErrorAlert, setNotifErrorAlert] = useState(
    persistedNotifPrefs.terminalConnectionAlerts
  );
  const [notifDailyDigest, setNotifDailyDigest] = useState(
    persistedNotifPrefs.dailyPerformanceDigest
  );

  // Save & Feedback States (kept strictly separate from optimistic local drafts)
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [profileSaveFeedback, setProfileSaveFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const [isSavingNotifs, setIsSavingNotifs] = useState(false);
  const [notifSaveFeedback, setNotifSaveFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const [isRetryingLoad, setIsRetryingLoad] = useState(false);

  const isProfileDirty =
    fullName !== persistedFullName ||
    phone !== persistedPhone ||
    timezone !== persistedTimezone;

  const isNotifDirty = !areNotificationPreferencesEqual(
    {
      tradeExecutionAlerts: notifTradeExecute,
      terminalConnectionAlerts: notifErrorAlert,
      dailyPerformanceDigest: notifDailyDigest,
    },
    persistedNotifPrefs
  );

  const lastUserIdRef = useRef<string>(currentUser.id);
  const isProfileDirtyRef = useRef<boolean>(false);
  const isNotifDirtyRef = useRef<boolean>(false);
  isProfileDirtyRef.current = isProfileDirty;
  isNotifDirtyRef.current = isNotifDirty;

  // Hydrate / sync form drafts from persisted authenticated account state.
  // Never overwrite active unsaved user edits during background polling, but ALWAYS reset on user change.
  useEffect(() => {
    const userChanged = lastUserIdRef.current !== currentUser.id;
    lastUserIdRef.current = currentUser.id;

    if (userChanged) {
      setFullName(persistedFullName);
      setPhone(persistedPhone);
      setTimezone(persistedTimezone);
      setNotifTradeExecute(persistedNotifPrefs.tradeExecutionAlerts);
      setNotifErrorAlert(persistedNotifPrefs.terminalConnectionAlerts);
      setNotifDailyDigest(persistedNotifPrefs.dailyPerformanceDigest);
      setProfileSaveFeedback(null);
      setNotifSaveFeedback(null);
      return;
    }

    if (!isProfileDirtyRef.current) {
      setFullName(persistedFullName);
      setPhone(persistedPhone);
      setTimezone(persistedTimezone);
    }

    if (!isNotifDirtyRef.current) {
      setNotifTradeExecute(persistedNotifPrefs.tradeExecutionAlerts);
      setNotifErrorAlert(persistedNotifPrefs.terminalConnectionAlerts);
      setNotifDailyDigest(persistedNotifPrefs.dailyPerformanceDigest);
    }
  }, [
    currentUser.id,
    persistedFullName,
    persistedPhone,
    persistedTimezone,
    persistedNotifPrefs,
  ]);

  // Refresh latest persisted profile & notification preferences on view mount in Cloud Mode
  useEffect(() => {
    if (isCloudMode) {
      void refreshProfile();
    }
  }, [isCloudMode, currentUser.id]);

  const timezoneOptions = useMemo(() => {
    if (!persistedTimezone || SUPPORTED_TIMEZONES.includes(persistedTimezone as any)) {
      return [...SUPPORTED_TIMEZONES];
    }
    return [persistedTimezone, ...SUPPORTED_TIMEZONES];
  }, [persistedTimezone]);

  const handleRetryProfileLoad = async () => {
    setIsRetryingLoad(true);
    try {
      await refreshProfile();
    } finally {
      setIsRetryingLoad(false);
    }
  };

  const handleResetProfileDraft = () => {
    setFullName(persistedFullName);
    setPhone(persistedPhone);
    setTimezone(persistedTimezone);
    setProfileSaveFeedback(null);
  };

  const handleResetNotifDraft = () => {
    setNotifTradeExecute(persistedNotifPrefs.tradeExecutionAlerts);
    setNotifErrorAlert(persistedNotifPrefs.terminalConnectionAlerts);
    setNotifDailyDigest(persistedNotifPrefs.dailyPerformanceDigest);
    setNotifSaveFeedback(null);
  };

  const handleProfileSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = fullName.trim();
    if (trimmedName.length < 2) {
      setProfileSaveFeedback({
        type: 'error',
        message: 'Full legal name must be at least 2 characters.',
      });
      return;
    }

    setIsSavingProfile(true);
    setProfileSaveFeedback(null);

    try {
      const result = await updateCurrentUserProfile({
        fullName: trimmedName,
        phone: phone.trim(),
        timezone,
      });

      if (!result.success) {
        setProfileSaveFeedback({
          type: 'error',
          message:
            result.error ||
            result.message ||
            'Could not persist profile changes. Unsaved edits have not been committed.',
        });
        return;
      }

      setFullName(result.user?.fullName ?? trimmedName);
      setPhone(result.user?.phone ?? phone.trim());
      setTimezone(result.user?.timezone ?? timezone);
      setProfileSaveFeedback({
        type: 'success',
        message: isCloudMode
          ? 'Profile changes saved to your account'
          : 'Profile changes saved to preview workspace',
      });
    } catch (err: any) {
      setProfileSaveFeedback({
        type: 'error',
        message: err?.message || 'Unexpected error saving profile changes.',
      });
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleNotificationPrefsSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingNotifs(true);
    setNotifSaveFeedback(null);

    try {
      const result = await updateCurrentUserProfile({
        notificationPreferences: {
          tradeExecutionAlerts: notifTradeExecute,
          terminalConnectionAlerts: notifErrorAlert,
          dailyPerformanceDigest: notifDailyDigest,
        },
      });

      if (!result.success) {
        setNotifSaveFeedback({
          type: 'error',
          message:
            result.error ||
            result.message ||
            'Could not save notification preferences. Local toggles remain unsaved.',
        });
        return;
      }

      const savedPrefs = normalizeNotificationPreferences(
        result.user?.notificationPreferences,
        persistedNotifPrefs
      );
      setNotifTradeExecute(savedPrefs.tradeExecutionAlerts);
      setNotifErrorAlert(savedPrefs.terminalConnectionAlerts);
      setNotifDailyDigest(savedPrefs.dailyPerformanceDigest);
      setNotifSaveFeedback({
        type: 'success',
        message: isCloudMode
          ? 'Notification preferences saved to your account'
          : 'Notification preferences saved to preview workspace',
      });
    } catch (err: any) {
      setNotifSaveFeedback({
        type: 'error',
        message: err?.message || 'Unexpected error saving notification preferences.',
      });
    } finally {
      setIsSavingNotifs(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Top Header */}
      <div>
        <h2 className="text-xl font-bold text-slate-100 flex items-center gap-2">
          Account Settings &amp; Security
          <span className="rounded bg-slate-800 border border-slate-700 px-2 py-0.5 text-xs text-slate-300 font-mono capitalize">
            {currentUser.role} Account
          </span>
        </h2>
        <p className="text-xs text-slate-400 mt-0.5">
          Manage your profile, Supabase session authentication, notification settings, and MT5 bridge terminal credentials.
        </p>
      </div>

      {/* Missing / Error Profile Diagnostic Notice */}
      {isCloudMode && (profileStatus === 'missing' || profileStatus === 'error') && (
        <div className="rounded-xl border border-amber-700/60 bg-amber-950/40 p-4 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-amber-200">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">
                {profileStatus === 'missing'
                  ? 'Account Profile Record Missing'
                  : 'Unable to Load Persisted Profile'}
              </p>
              <p className="text-[11px] text-amber-200/80 mt-0.5">
                {profileError ||
                  'Your stored profile record could not be retrieved from the server. Retry before saving changes.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isRetryingLoad}
            onClick={handleRetryProfileLoad}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-600/60 bg-amber-900/50 hover:bg-amber-800/60 px-3 py-1.5 text-xs font-semibold text-amber-100 disabled:opacity-50 shrink-0"
          >
            {isRetryingLoad ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            <span>Retry Load</span>
          </button>
        </div>
      )}

      {/* Supabase Cloud Persistence & Role Security Card */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-5 shadow-sm space-y-4">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Cloud className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-slate-100">Database Persistence &amp; Role Security</h3>
          </div>
          <span className="rounded border border-emerald-800 bg-emerald-950 text-emerald-400 text-[10px] px-2 py-0.5 font-mono uppercase font-semibold">
            {isCloudMode ? 'PostgreSQL Cloud Mode' : 'Cloud Ready'}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
            <span className="text-slate-500 block text-[11px]">Database Engine:</span>
            <span className="text-slate-200 font-semibold mt-0.5 block">
              Supabase PostgreSQL
            </span>
            <span className="text-[10px] text-slate-400 mt-1 block">
              Real-time multi-terminal persistence
            </span>
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
            <span className="text-slate-500 block text-[11px]">Enforced Security:</span>
            <span className="text-emerald-400 font-semibold mt-0.5 block flex items-center gap-1">
              <Shield className="h-3.5 w-3.5" /> Row-Level Security (RLS)
            </span>
            <span className="text-[10px] text-slate-400 mt-1 block">
              Traders &amp; Mentors isolated via SQL policies
            </span>
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
            <span className="text-slate-500 block text-[11px]">Privilege Governance:</span>
            <span className="text-sky-300 font-semibold font-mono uppercase mt-0.5 block">
              {currentUser.role} Role
            </span>
            <span className="text-[10px] text-slate-400 mt-1 block">
              Admin promotions restricted to server API
            </span>
          </div>
        </div>
      </div>

      {/* Profile Details Section */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-5 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <User className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-slate-100">Personal Profile</h3>
            {isProfileDirty && (
              <span className="rounded border border-amber-700/70 bg-amber-950/60 px-2 py-0.5 text-[10px] font-mono text-amber-300">
                Unsaved changes
              </span>
            )}
          </div>
          {profileSaveFeedback?.type === 'success' && (
            <span className="text-xs text-emerald-400 flex items-center gap-1 font-mono">
              <CheckCircle2 className="h-3.5 w-3.5" /> {profileSaveFeedback.message}
            </span>
          )}
        </div>

        {profileSaveFeedback?.type === 'error' && (
          <div className="rounded-lg border border-rose-800/70 bg-rose-950/50 px-3.5 py-2.5 text-xs text-rose-200 flex items-start gap-2">
            <AlertCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{profileSaveFeedback.message}</span>
          </div>
        )}

        <form onSubmit={handleProfileSubmit} className="space-y-3.5 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-slate-400 font-medium mb-1">Full Legal Name</label>
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => {
                  setFullName(e.target.value);
                  if (profileSaveFeedback) setProfileSaveFeedback(null);
                }}
                className="w-full rounded-lg border border-slate-750 bg-slate-950 p-2 text-slate-200 focus:border-sky-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-slate-400 font-medium mb-1">Registered Email</label>
              <input
                type="email"
                disabled
                value={currentUser.email}
                className="w-full rounded-lg border border-slate-800 bg-slate-900/60 p-2 text-slate-400 cursor-not-allowed font-mono"
              />
              <span className="text-[10px] text-slate-500 mt-0.5 block">
                Email cannot be modified without re-authentication.
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-slate-400 font-medium mb-1">Contact Phone</label>
              <input
                type="text"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  if (profileSaveFeedback) setProfileSaveFeedback(null);
                }}
                placeholder="+1 (555) 000-0000"
                className="w-full rounded-lg border border-slate-750 bg-slate-950 p-2 text-slate-200 focus:border-sky-500 focus:outline-none font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-400 font-medium mb-1">Platform Timezone</label>
              <select
                value={timezone}
                onChange={(e) => {
                  setTimezone(e.target.value);
                  if (profileSaveFeedback) setProfileSaveFeedback(null);
                }}
                className="w-full rounded-lg border border-slate-750 bg-slate-950 p-2 text-slate-200 focus:border-sky-500 focus:outline-none"
              >
                {timezoneOptions.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-800">
            {isProfileDirty && (
              <button
                type="button"
                disabled={isSavingProfile}
                onClick={handleResetProfileDraft}
                className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 hover:bg-slate-800 px-3 py-2 font-medium text-slate-300 transition-colors disabled:opacity-50"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Discard</span>
              </button>
            )}
            <button
              type="submit"
              disabled={isSavingProfile || !isProfileDirty}
              className="flex items-center gap-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed px-4 py-2 font-semibold text-white transition-colors"
            >
              {isSavingProfile ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Saving...</span>
                </>
              ) : (
                <>
                  <Save className="h-3.5 w-3.5" />
                  <span>Save Profile</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Password & Authentication Security Section */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-5 shadow-sm space-y-4">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-slate-100">Password &amp; Authentication</h3>
          </div>
          <span className="text-[10px] text-slate-400 font-mono">
            Managed by Supabase Auth
          </span>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs flex items-start gap-2.5 text-slate-400">
          <Shield className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <span className="font-semibold text-slate-200">Zero-Plaintext Security Architecture:</span>
            <p className="text-[11px] leading-relaxed">
              Authentication credentials and JWT sessions are managed directly by Supabase Auth. Plaintext MT5 passwords are never stored in browser or application logs.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 p-3.5 text-xs">
          <span className="text-slate-300">
            Manage password recovery and authenticated session sign-in/sign-out via Auth Settings.
          </span>
          <button
            type="button"
            onClick={() => setIsAuthModalOpen(true)}
            className="rounded-lg bg-sky-600 hover:bg-sky-500 px-3 py-1.5 text-xs font-semibold text-white shrink-0"
          >
            Open Auth Settings
          </button>
        </div>
      </div>

      {/* Terminal Bridge API Key Section */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-5 shadow-sm space-y-4">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Key className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-slate-100">MT5 Bridge Authorization Token</h3>
          </div>
          <span className="text-[10px] text-slate-400 font-mono">
            Per-Terminal X-Terminal-Token
          </span>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-300 space-y-2">
          <p className="leading-relaxed">
            Each registered MetaTrader 5 Expert Advisor uses its own terminal-scoped{' '}
            <code className="text-sky-300 font-mono">X-Terminal-Token</code> provisioned when connecting an MT5 account (hashed server-side and never displayed again after provisioning).
          </p>
          <p className="text-[11px] text-slate-400">
            To issue or rotate an EA terminal token, use <strong>Connect MT5 Account</strong> from your Workspace Overview or ask a Super Admin to rotate the terminal key in Connections.
          </p>
        </div>
      </div>

      {/* Notification Preferences */}
      <form
        onSubmit={handleNotificationPrefsSubmit}
        className="rounded-xl border border-slate-800 bg-slate-900/90 p-5 shadow-sm space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-slate-100">Event Notifications</h3>
            {isNotifDirty && (
              <span className="rounded border border-amber-700/70 bg-amber-950/60 px-2 py-0.5 text-[10px] font-mono text-amber-300">
                Unsaved changes
              </span>
            )}
          </div>
          {notifSaveFeedback?.type === 'success' && (
            <span className="text-xs text-emerald-400 flex items-center gap-1 font-mono">
              <CheckCircle2 className="h-3.5 w-3.5" /> {notifSaveFeedback.message}
            </span>
          )}
        </div>

        {notifSaveFeedback?.type === 'error' && (
          <div className="rounded-lg border border-rose-800/70 bg-rose-950/50 px-3.5 py-2.5 text-xs text-rose-200 flex items-start gap-2">
            <AlertCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{notifSaveFeedback.message}</span>
          </div>
        )}

        <div className="space-y-3 text-xs">
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={notifTradeExecute}
              onChange={(e) => {
                setNotifTradeExecute(e.target.checked);
                if (notifSaveFeedback) setNotifSaveFeedback(null);
              }}
              className="mt-0.5 rounded border-slate-700 bg-slate-950 text-sky-600 focus:ring-0"
            />
            <div>
              <span className="font-medium text-slate-200">Instant Trade Execution Alerts</span>
              <p className="text-slate-400 text-[11px]">
                Receive immediate in-app and webhook alerts when orders are opened, closed, or SL/TP adjusted.
              </p>
            </div>
          </label>

          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={notifErrorAlert}
              onChange={(e) => {
                setNotifErrorAlert(e.target.checked);
                if (notifSaveFeedback) setNotifSaveFeedback(null);
              }}
              className="mt-0.5 rounded border-slate-700 bg-slate-950 text-sky-600 focus:ring-0"
            />
            <div>
              <span className="font-medium text-slate-200">Terminal Connection &amp; Risk Warnings</span>
              <p className="text-slate-400 text-[11px]">
                Notify immediately if terminal heartbeat drops, margin utilization reaches 80%, or slippage guard triggers.
              </p>
            </div>
          </label>

          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={notifDailyDigest}
              onChange={(e) => {
                setNotifDailyDigest(e.target.checked);
                if (notifSaveFeedback) setNotifSaveFeedback(null);
              }}
              className="mt-0.5 rounded border-slate-700 bg-slate-950 text-sky-600 focus:ring-0"
            />
            <div>
              <span className="font-medium text-slate-200">Daily PnL Performance Digest</span>
              <p className="text-slate-400 text-[11px]">
                Send an end-of-day summary of mirrored tickets, net profit/loss, and latency performance.
              </p>
            </div>
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-800 text-xs">
          {isNotifDirty && (
            <button
              type="button"
              disabled={isSavingNotifs}
              onClick={handleResetNotifDraft}
              className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 hover:bg-slate-800 px-3 py-2 font-medium text-slate-300 transition-colors disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Discard</span>
            </button>
          )}
          <button
            type="submit"
            disabled={isSavingNotifs || !isNotifDirty}
            className="flex items-center gap-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed px-4 py-2 font-semibold text-white transition-colors"
          >
            {isSavingNotifs ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Saving...</span>
              </>
            ) : (
              <>
                <Save className="h-3.5 w-3.5" />
                <span>Save Notification Preferences</span>
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
};
