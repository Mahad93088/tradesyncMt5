import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  User,
  ShieldCheck,
  Cloud,
  Save,
  CheckCircle2,
  KeyRound,
  Bell,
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
import {
  AdminPageHeader,
  AdminStatusText,
  AdminFeedbackBanner,
} from './adminUi';

export const AdminProfileView: React.FC = () => {
  const { currentUser, updateCurrentUserProfile, setIsAuthModalOpen } = useApp();
  const { isCloudMode, isAuthenticated, profileStatus, profileError, refreshProfile } = useAuth();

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

  const [fullName, setFullName] = useState(persistedFullName);
  const [phone, setPhone] = useState(persistedPhone);
  const [timezone, setTimezone] = useState(persistedTimezone);

  const [notifTradeExecute, setNotifTradeExecute] = useState(
    persistedNotifPrefs.tradeExecutionAlerts
  );
  const [notifErrorAlert, setNotifErrorAlert] = useState(
    persistedNotifPrefs.terminalConnectionAlerts
  );
  const [notifDailyDigest, setNotifDailyDigest] = useState(
    persistedNotifPrefs.dailyPerformanceDigest
  );

  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [isSavingNotifs, setIsSavingNotifs] = useState(false);
  const [isRetryingLoad, setIsRetryingLoad] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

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
      setBanner(null);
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
    setBanner(null);
  };

  const handleResetNotifDraft = () => {
    setNotifTradeExecute(persistedNotifPrefs.tradeExecutionAlerts);
    setNotifErrorAlert(persistedNotifPrefs.terminalConnectionAlerts);
    setNotifDailyDigest(persistedNotifPrefs.dailyPerformanceDigest);
    setBanner(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = fullName.trim();
    if (trimmedName.length < 2) {
      setBanner({
        type: 'error',
        message: 'Full name must be at least 2 characters long.',
      });
      return;
    }

    setIsSavingProfile(true);
    setBanner(null);

    try {
      const result = await updateCurrentUserProfile({
        fullName: trimmedName,
        phone: phone.trim(),
        timezone,
      });

      if (!result.success) {
        setBanner({
          type: 'error',
          message:
            result.error ||
            result.message ||
            'Failed to persist administrator profile details. Changes remain unsaved.',
        });
        return;
      }

      setFullName(result.user?.fullName ?? trimmedName);
      setPhone(result.user?.phone ?? phone.trim());
      setTimezone(result.user?.timezone ?? timezone);
      setBanner({
        type: 'success',
        message: isCloudMode
          ? 'Administrator profile details saved to your account.'
          : 'Administrator profile details updated in preview workspace.',
      });
    } catch (err: any) {
      setBanner({
        type: 'error',
        message: err?.message || 'Unexpected error updating administrator profile.',
      });
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleNotificationPrefsSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingNotifs(true);
    setBanner(null);

    try {
      const result = await updateCurrentUserProfile({
        notificationPreferences: {
          tradeExecutionAlerts: notifTradeExecute,
          terminalConnectionAlerts: notifErrorAlert,
          dailyPerformanceDigest: notifDailyDigest,
        },
      });

      if (!result.success) {
        setBanner({
          type: 'error',
          message:
            result.error ||
            result.message ||
            'Failed to save notification preferences. Local toggles remain unsaved.',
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
      setBanner({
        type: 'success',
        message: isCloudMode
          ? 'Administrator notification preferences saved to your account.'
          : 'Administrator notification preferences saved in preview workspace.',
      });
    } catch (err: any) {
      setBanner({
        type: 'error',
        message: err?.message || 'Unexpected error saving notification preferences.',
      });
    } finally {
      setIsSavingNotifs(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <AdminPageHeader
        title="Admin Profile"
        meta={isCloudMode ? 'Supabase Authenticated Session' : 'Demo Admin Session'}
        subtitle="Manage your Super Administrator identity, contact details, notification preferences, and session security posture."
      />

      {isCloudMode && (profileStatus === 'missing' || profileStatus === 'error') && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-amber-900">
            <p className="font-bold">
              {profileStatus === 'missing'
                ? 'Administrator Profile Record Missing'
                : 'Unable to Load Persisted Profile'}
            </p>
            <p className="text-[11px] text-amber-800 mt-0.5">
              {profileError || 'Could not verify stored profile data from PostgreSQL.'}
            </p>
          </div>
          <button
            type="button"
            disabled={isRetryingLoad}
            onClick={handleRetryProfileLoad}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400 bg-white hover:bg-amber-100 px-3 py-1.5 text-xs font-semibold text-amber-900 disabled:opacity-50 shrink-0"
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

      {banner && (
        <AdminFeedbackBanner
          type={banner.type}
          message={banner.message}
          onDismiss={() => setBanner(null)}
        />
      )}

      {/* Identity & Security Summary */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-4">
          <div className="flex items-center gap-3.5">
            <div className="h-12 w-12 rounded-full border border-slate-200 bg-slate-900 text-white flex items-center justify-center font-bold text-base overflow-hidden shrink-0">
              {currentUser.avatarUrl ? (
                <img src={currentUser.avatarUrl} alt="" className="h-full w-full object-cover" />
              ) : (
                (currentUser.fullName || 'A')[0]
              )}
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-bold text-slate-900">{currentUser.fullName}</h2>
                <AdminStatusText status={currentUser.status} />
              </div>
              <p className="text-xs font-mono text-slate-500 mt-0.5">{currentUser.email}</p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setIsAuthModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 whitespace-nowrap shrink-0"
          >
            <Cloud className="h-3.5 w-3.5 text-sky-600" />
            <span>{isAuthenticated ? 'Manage Cloud Auth' : 'Connect Cloud Auth'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <span className="text-[11px] text-slate-500 block">Assigned Role</span>
            <span className="font-mono font-bold text-slate-900 uppercase mt-0.5 block">Super Admin</span>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <span className="text-[11px] text-slate-500 block">Authorization Engine</span>
            <span className="font-semibold text-emerald-700 mt-0.5 flex items-center gap-1">
              <ShieldCheck className="h-3.5 w-3.5" />
              Supabase RLS + JWT
            </span>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <span className="text-[11px] text-slate-500 block">Credential Hygiene</span>
            <span className="font-semibold text-slate-800 mt-0.5 flex items-center gap-1">
              <KeyRound className="h-3.5 w-3.5 text-sky-600" /> Zero Secrets Exposed
            </span>
          </div>
        </div>
      </div>

      {/* Editable Profile Form */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <User className="h-4 w-4 text-sky-600" />
            <h3 className="text-sm font-bold text-slate-900">Administrator Details</h3>
          </div>
          {isProfileDirty && (
            <span className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-mono font-semibold text-amber-800">
              Unsaved changes
            </span>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-slate-700 font-semibold mb-1">Full Name</label>
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => {
                  setFullName(e.target.value);
                  if (banner) setBanner(null);
                }}
                className="w-full rounded-lg border border-slate-300 bg-white p-2 text-slate-900 focus:border-sky-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-slate-700 font-semibold mb-1">Email Address</label>
              <input
                type="email"
                disabled
                value={currentUser.email}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 p-2 text-slate-500 font-mono cursor-not-allowed"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-slate-700 font-semibold mb-1">Phone Number</label>
              <input
                type="text"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  if (banner) setBanner(null);
                }}
                placeholder="+1 (555) 000-0000"
                className="w-full rounded-lg border border-slate-300 bg-white p-2 text-slate-900 font-mono focus:border-sky-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-slate-700 font-semibold mb-1">Preferred Timezone</label>
              <select
                value={timezone}
                onChange={(e) => {
                  setTimezone(e.target.value);
                  if (banner) setBanner(null);
                }}
                className="w-full rounded-lg border border-slate-300 bg-white p-2 text-slate-900 focus:border-sky-500 focus:outline-none"
              >
                {timezoneOptions.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100">
            <span className="text-[11px] text-slate-500 flex items-center gap-1.5">
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
              Role upgrades and password resets remain managed by Supabase Auth.
            </span>
            <div className="flex items-center gap-2">
              {isProfileDirty && (
                <button
                  type="button"
                  disabled={isSavingProfile}
                  onClick={handleResetProfileDraft}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-2 font-semibold text-slate-700 transition-colors disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Discard</span>
                </button>
              )}
              <button
                type="submit"
                disabled={isSavingProfile || !isProfileDirty}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed px-4 py-2 font-semibold text-white whitespace-nowrap transition-colors"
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
          </div>
        </form>
      </div>

      {/* Administrator Notification Preferences */}
      <form
        onSubmit={handleNotificationPrefsSubmit}
        className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
      >
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-sky-600" />
            <h3 className="text-sm font-bold text-slate-900">Notification Preferences</h3>
          </div>
          {isNotifDirty && (
            <span className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-mono font-semibold text-amber-800">
              Unsaved changes
            </span>
          )}
        </div>

        <div className="space-y-3 text-xs">
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={notifTradeExecute}
              onChange={(e) => {
                setNotifTradeExecute(e.target.checked);
                if (banner) setBanner(null);
              }}
              className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
            />
            <div>
              <span className="font-semibold text-slate-900">Instant Trade Execution Alerts</span>
              <p className="text-slate-500 text-[11px]">
                Receive alerts when monitored parent/child orders are executed, closed, or SL/TP modified.
              </p>
            </div>
          </label>

          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={notifErrorAlert}
              onChange={(e) => {
                setNotifErrorAlert(e.target.checked);
                if (banner) setBanner(null);
              }}
              className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
            />
            <div>
              <span className="font-semibold text-slate-900">Terminal Connection &amp; Risk Warnings</span>
              <p className="text-slate-500 text-[11px]">
                Notify immediately on stale EA heartbeats, margin guard triggers, or bridge delivery errors.
              </p>
            </div>
          </label>

          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={notifDailyDigest}
              onChange={(e) => {
                setNotifDailyDigest(e.target.checked);
                if (banner) setBanner(null);
              }}
              className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
            />
            <div>
              <span className="font-semibold text-slate-900">Daily PnL &amp; Operations Digest</span>
              <p className="text-slate-500 text-[11px]">
                Receive an end-of-day operational summary of mirrored trades and copier health metrics.
              </p>
            </div>
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 text-xs">
          {isNotifDirty && (
            <button
              type="button"
              disabled={isSavingNotifs}
              onClick={handleResetNotifDraft}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-2 font-semibold text-slate-700 transition-colors disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Discard</span>
            </button>
          )}
          <button
            type="submit"
            disabled={isSavingNotifs || !isNotifDirty}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed px-4 py-2 font-semibold text-white whitespace-nowrap transition-colors"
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
