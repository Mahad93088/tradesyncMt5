import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { Session, User as SupabaseUser } from '@supabase/supabase-js';
import { supabase, isSupabaseConfigured, DbProfile } from '../lib/supabase';
import { ensureValidSession, registerSessionBridge } from '../lib/sessionManager';
import {
  classifyAuthEmailError,
  classifySignInError,
  DEFAULT_EMAIL_COOLDOWN_SECONDS,
  getEmailCooldownStatus,
  isObfuscatedExistingUserSignUp,
  recordAuthEmailCooldown,
} from '../lib/authEmailRateLimit';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_TIMEZONE,
  normalizeNotificationPreferences,
  resolveProfileSettings,
  type PersistedProfileSettingsSnapshot,
} from '../lib/profileSettings';
import { User, UserRole } from '../types';

interface AuthContextType {
  // Session & Authentication
  session: Session | null;
  supabaseUser: SupabaseUser | null;
  profile: DbProfile | null;
  profileStatus: 'idle' | 'loading' | 'loaded' | 'missing' | 'error';
  profileError: string | null;
  user: User;
  isAuthenticated: boolean;
  isCloudMode: boolean;
  isConfigured: boolean;
  isLoading: boolean;
  isRecoveryMode: boolean;
  demoSandboxActive: boolean;
  authError: string | null;

  // Auth Operations
  signUp: (
    email: string,
    password: string,
    fullName: string
  ) => Promise<{
    success: boolean;
    error?: string;
    code?: string;
    requiresEmailConfirmation?: boolean;
    existingAccountNotice?: boolean;
    cooldownSeconds?: number;
  }>;
  resendVerificationEmail: (email: string) => Promise<{
    success: boolean;
    error?: string;
    code?: string;
    cooldownSeconds?: number;
  }>;
  signIn: (email: string, password: string) => Promise<{
    success: boolean;
    error?: string;
    code?: string;
    emailNotConfirmed?: boolean;
  }>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<{
    success: boolean;
    error?: string;
    code?: string;
    cooldownSeconds?: number;
  }>;
  updatePassword: (newPassword: string) => Promise<{ success: boolean; error?: string }>;
  clearRecoveryMode: () => void;

  // Mode & Demo Switcher
  switchToDemoMode: (role?: UserRole) => void;
  switchToCloudMode: () => void;
  setDemoUser: (user: User) => void;

  // Session Refresh & Token Management
  refreshSession: () => Promise<{ success: boolean; error?: string }>;
  checkAndRefreshSession: () => Promise<Session | null>;
  refreshProfile: () => Promise<{ success: boolean; error?: string }>;
  applyProfileSnapshot: (snapshot: Partial<PersistedProfileSettingsSnapshot>) => void;

  // Admin Server-Side Role Promotion (Calls Express backend proxy)
  promoteUser: (targetUserId: string, newRole: UserRole) => Promise<{ success: boolean; error?: string }>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Default mock admin user for local demo fallback
const DEFAULT_DEMO_USER: User = {
  id: 'user_admin_1',
  email: 'admin@tradesync.io',
  fullName: 'Alexander Vance',
  role: 'admin',
  status: 'active',
  createdAt: '2025-01-15T08:00:00Z',
  avatarUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80',
  phone: '+1 (555) 234-5678',
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const configured = isSupabaseConfigured();
  const [session, setSession] = useState<Session | null>(null);
  const [supabaseUser, setSupabaseUser] = useState<SupabaseUser | null>(null);
  const [profile, setProfile] = useState<DbProfile | null>(null);
  const [profileStatus, setProfileStatus] = useState<'idle' | 'loading' | 'loaded' | 'missing' | 'error'>('idle');
  const [profileError, setProfileError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRecoveryMode, setIsRecoveryMode] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [demoSandboxActive, setDemoSandboxActive] = useState<boolean>(false);

  // Synchronous refs so concurrent service calls always observe the latest session and startup state
  const activeSessionRef = useRef<Session | null>(null);
  const authVersionRef = useRef<number>(0);
  const initPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const emailAuthInFlightRef = useRef<boolean>(false);

  const applySessionState = (nextSession: Session | null) => {
    const validNext = nextSession?.access_token && nextSession?.user ? nextSession : null;
    activeSessionRef.current = validNext;
    setSession(validNext);
    setSupabaseUser(validNext?.user ?? null);
  };

  // Mode state: strictly Cloud Mode when configured
  const [isCloudMode, setIsCloudMode] = useState<boolean>(() => configured);

  // Current active demo user when in demo mode
  const [demoUser, setDemoUserState] = useState<User>(() => {
    const saved = localStorage.getItem('tradesync_active_demo_user');
    const base = saved ? JSON.parse(saved) : DEFAULT_DEMO_USER;
    return {
      ...base,
      timezone: base.timezone || DEFAULT_TIMEZONE,
      notificationPreferences: normalizeNotificationPreferences(
        base.notificationPreferences,
        DEFAULT_NOTIFICATION_PREFERENCES
      ),
    };
  });

  const setDemoUser = (next: User | ((prev: User) => User)) => {
    setDemoUserState((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('tradesync_active_demo_user', JSON.stringify(resolved));
      }
      return resolved;
    });
  };

  // Fetch user profile + persisted metadata from backend /api/v1/profile/me with Supabase fallback
  const fetchProfile = async (
    userId: string,
    accessToken?: string
  ): Promise<{
    profile: DbProfile | null;
    status: 'loaded' | 'missing' | 'error';
    error: string | null;
  }> => {
    // 1. Prefer authenticated backend /api/v1/profile/me so both public.profiles and live auth.users metadata are returned
    if (accessToken && typeof fetch === 'function') {
      try {
        const res = await fetch('/api/v1/profile/me', {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const json = await res.json().catch(() => null);
        if (res.ok && json?.success && json?.profile) {
          const srv = json.profile;
          const mapped: DbProfile = {
            id: srv.id || userId,
            email: srv.email || '',
            full_name: srv.fullName ?? '',
            avatar_url: srv.avatarUrl,
            role: srv.role || 'trader',
            status: srv.status || 'active',
            phone: srv.phone ?? '',
            timezone: srv.timezone || DEFAULT_TIMEZONE,
            notification_preferences: normalizeNotificationPreferences(
              srv.notificationPreferences,
              DEFAULT_NOTIFICATION_PREFERENCES
            ),
            created_at: srv.createdAt || new Date().toISOString(),
            updated_at: srv.updatedAt || new Date().toISOString(),
          };
          return { profile: mapped, status: 'loaded', error: null };
        }
        if (
          res.status === 404 ||
          json?.code === 'PROFILE_NOT_FOUND' ||
          (res.status === 403 && typeof json?.error === 'string' && json.error.includes('No active user profile found'))
        ) {
          return {
            profile: null,
            status: 'missing',
            error: json?.error || 'Profile record not found in public.profiles.',
          };
        }
      } catch {
        // Fall through to direct PostgREST public.profiles query if backend route is unreachable
      }
    }

    // 2. Direct Supabase PostgREST query fallback (respects RLS)
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      if (error) {
        console.warn('Could not fetch Supabase profile:', error.message);
        const isMissing = error.code === 'PGRST116';
        return {
          profile: null,
          status: isMissing ? 'missing' : 'error',
          error: error.message,
        };
      }
      if (!data) {
        return {
          profile: null,
          status: 'missing',
          error: 'Profile record not found in public.profiles.',
        };
      }
      return { profile: data as DbProfile, status: 'loaded', error: null };
    } catch (err: any) {
      console.error('Error fetching profile:', err);
      return {
        profile: null,
        status: 'error',
        error: err?.message || 'Error fetching profile',
      };
    }
  };

  // Connect live AuthContext session & startup promise to sessionManager
  useEffect(() => {
    if (!configured) {
      registerSessionBridge(null);
      return;
    }

    registerSessionBridge({
      waitForInit: () => initPromiseRef.current,
      getActiveSession: () => activeSessionRef.current,
      onSessionUpdated: (nextSession, reason) => {
        authVersionRef.current += 1;
        applySessionState(nextSession);
        if (!nextSession && reason === 'invalidated') {
          setProfile(null);
          setProfileStatus('idle');
          setProfileError(null);
        }
      },
    });

    return () => {
      registerSessionBridge(null);
    };
  }, [configured]);

  // Listen to Supabase auth state changes & restore persisted session safely
  useEffect(() => {
    if (!configured) {
      initPromiseRef.current = Promise.resolve();
      setIsLoading(false);
      setIsCloudMode(false);
      return;
    }

    let isMounted = true;
    let initSettled = false;
    let resolveInit: (() => void) | null = null;
    initPromiseRef.current = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });

    const settleInit = () => {
      if (!initSettled) {
        initSettled = true;
        resolveInit?.();
      }
      if (isMounted) {
        setIsLoading(false);
      }
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, newSession) => {
      if (!isMounted) return;
      const versionAtEvent = ++authVersionRef.current;

      if (event === 'PASSWORD_RECOVERY') {
        setIsRecoveryMode(true);
      }

      if (newSession?.access_token && newSession?.user) {
        applySessionState(newSession);
        setDemoSandboxActive(false);
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem('tradesync_demo_sandbox_entered');
          localStorage.setItem('tradesync_mode', 'cloud');
        }
        setIsCloudMode(true);
        setProfileStatus('loading');
        const result = await fetchProfile(newSession.user.id, newSession.access_token);
        if (isMounted && authVersionRef.current === versionAtEvent) {
          setProfile(result.profile);
          setProfileStatus(result.status);
          setProfileError(result.error);
        }
      } else {
        applySessionState(null);
        setProfile(null);
        setProfileStatus('idle');
        setProfileError(null);
        if (event === 'SIGNED_OUT') {
          setIsCloudMode(configured);
          setDemoSandboxActive(false);
          if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('tradesync_demo_sandbox_entered');
            localStorage.removeItem('tradesync_active_demo_user');
            localStorage.removeItem('tradesync_mode');
          }
        }
      }

      if (event === 'INITIAL_SESSION' || event === 'SIGNED_IN' || event === 'SIGNED_OUT') {
        settleInit();
      }
    });

    const startVersion = authVersionRef.current;
    supabase.auth
      .getSession()
      .then(async ({ data: { session: initialSession }, error }) => {
        if (!isMounted) return;
        if (error) {
          console.warn('Supabase getSession notice:', error.message);
        }

        // Ignore stale getSession result if signIn/onAuthStateChange already updated session state
        if (authVersionRef.current !== startVersion) {
          return;
        }

        if (initialSession?.access_token && initialSession?.user) {
          applySessionState(initialSession);
          setIsCloudMode(true);
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem('tradesync_mode', 'cloud');
          }
          setProfileStatus('loading');
          const result = await fetchProfile(initialSession.user.id, initialSession.access_token);
          if (isMounted && authVersionRef.current === startVersion) {
            setProfile(result.profile);
            setProfileStatus(result.status);
            setProfileError(result.error);
          }
        } else {
          applySessionState(null);
          setProfile(null);
          setProfileStatus('idle');
          setProfileError(null);
        }
      })
      .catch((err: any) => {
        console.warn('Supabase getSession failed:', err?.message || err);
        if (isMounted && authVersionRef.current === startVersion) {
          applySessionState(null);
          setProfile(null);
          setProfileStatus('error');
          setProfileError(err?.message || 'Failed to restore session');
        }
      })
      .finally(() => {
        settleInit();
      });

    return () => {
      isMounted = false;
      settleInit();
      subscription.unsubscribe();
    };
  }, [configured]);

  // Public Sign Up - STRICT ZERO SELF-ASSIGNED ADMIN + Cooldown / Rate-Limit Protection
  const signUp = async (email: string, password: string, fullName: string) => {
    setAuthError(null);
    if (!configured) {
      return { success: false, error: 'Supabase credentials are not configured in environment.' };
    }

    const trimmedEmail = email.trim();
    if (emailAuthInFlightRef.current) {
      return {
        success: false,
        code: 'REQUEST_IN_PROGRESS',
        error: 'A registration request is already in progress. Please wait a moment.',
      };
    }

    const cooldown = getEmailCooldownStatus('signup', trimmedEmail);
    if (cooldown.blocked) {
      const msg = cooldown.message || 'Please wait before requesting another verification email.';
      setAuthError(msg);
      return {
        success: false,
        code: cooldown.kind === 'rate_limit' ? 'EMAIL_RATE_LIMIT_EXCEEDED' : 'COOLDOWN_ACTIVE',
        error: msg,
        cooldownSeconds: cooldown.remainingSeconds,
      };
    }

    emailAuthInFlightRef.current = true;
    try {
      // SECURITY ENFORCEMENT:
      // Even if an attacker passes 'role: admin' in options, we explicitly sanitize metadata
      // and only pass full_name. Furthermore, the database trigger on auth.users strictly
      // forces role = 'trader'.
      const { data, error } = await supabase.auth.signUp({
        email: trimmedEmail,
        password,
        options: {
          emailRedirectTo: typeof window !== 'undefined' ? window.location.origin : undefined,
          data: {
            full_name: fullName.trim(),
          },
        },
      });

      if (error) {
        const classified = classifyAuthEmailError(error, 'signup');
        if (classified.isRateLimit && classified.retryAfterSeconds) {
          recordAuthEmailCooldown({
            kind: 'rate_limit',
            action: 'signup',
            durationSeconds: classified.retryAfterSeconds,
            email: trimmedEmail,
          });
        }
        setAuthError(classified.message);
        return {
          success: false,
          code: classified.code,
          error: classified.message,
          cooldownSeconds: classified.retryAfterSeconds,
        };
      }

      if (data.session?.access_token && data.user) {
        const versionAtSignUp = ++authVersionRef.current;
        applySessionState(data.session);
        setIsCloudMode(true);
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('tradesync_mode', 'cloud');
        }

        // Fetch / poll for profile creation only when an active authenticated session exists
        setTimeout(async () => {
          if (authVersionRef.current !== versionAtSignUp) return;
          const res = await fetchProfile(data.user!.id, data.session?.access_token);
          if (authVersionRef.current === versionAtSignUp) {
            setProfile(res.profile);
            setProfileStatus(res.status);
            setProfileError(res.error);
            if (res.profile) setIsCloudMode(true);
          }
        }, 1000);

        return { success: true, requiresEmailConfirmation: false };
      }

      // Email confirmation enabled: user must confirm email and sign in before entering workspace
      if (data.user) {
        applySessionState(null);
        setProfile(null);
        const existingAccountNotice = isObfuscatedExistingUserSignUp(data);
        recordAuthEmailCooldown({
          kind: 'cooldown',
          action: 'signup',
          durationSeconds: DEFAULT_EMAIL_COOLDOWN_SECONDS,
          email: trimmedEmail,
        });
        return {
          success: true,
          requiresEmailConfirmation: true,
          existingAccountNotice,
          cooldownSeconds: DEFAULT_EMAIL_COOLDOWN_SECONDS,
        };
      }

      return { success: false, error: 'Registration did not return a user record.' };
    } catch (err: any) {
      const classified = classifyAuthEmailError(err, 'signup');
      if (classified.isRateLimit && classified.retryAfterSeconds) {
        recordAuthEmailCooldown({
          kind: 'rate_limit',
          action: 'signup',
          durationSeconds: classified.retryAfterSeconds,
          email: trimmedEmail,
        });
      }
      setAuthError(classified.message);
      return {
        success: false,
        code: classified.code,
        error: classified.message,
        cooldownSeconds: classified.retryAfterSeconds,
      };
    } finally {
      emailAuthInFlightRef.current = false;
    }
  };

  // Cooldown-guarded Verification Email Resend (never auto-verifies or bypasses Supabase limits)
  const resendVerificationEmail = async (email: string) => {
    setAuthError(null);
    if (!configured) {
      return { success: false, error: 'Supabase credentials are not configured in environment.' };
    }

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      return { success: false, error: 'Enter your email address before requesting a verification link.' };
    }

    if (emailAuthInFlightRef.current) {
      return {
        success: false,
        code: 'REQUEST_IN_PROGRESS',
        error: 'An email request is already in progress. Please wait a moment.',
      };
    }

    const cooldown = getEmailCooldownStatus('resend', trimmedEmail);
    if (cooldown.blocked) {
      const msg = cooldown.message || 'Please wait before resending a verification email.';
      setAuthError(msg);
      return {
        success: false,
        code: cooldown.kind === 'rate_limit' ? 'EMAIL_RATE_LIMIT_EXCEEDED' : 'COOLDOWN_ACTIVE',
        error: msg,
        cooldownSeconds: cooldown.remainingSeconds,
      };
    }

    emailAuthInFlightRef.current = true;
    try {
      const { error } = await supabase.auth.resend({
        type: 'signup',
        email: trimmedEmail,
        options:
          typeof window !== 'undefined'
            ? { emailRedirectTo: window.location.origin }
            : undefined,
      });

      if (error) {
        const classified = classifyAuthEmailError(error, 'resend');
        if (classified.isRateLimit && classified.retryAfterSeconds) {
          recordAuthEmailCooldown({
            kind: 'rate_limit',
            action: 'resend',
            durationSeconds: classified.retryAfterSeconds,
            email: trimmedEmail,
          });
        }
        setAuthError(classified.message);
        return {
          success: false,
          code: classified.code,
          error: classified.message,
          cooldownSeconds: classified.retryAfterSeconds,
        };
      }

      recordAuthEmailCooldown({
        kind: 'cooldown',
        action: 'resend',
        durationSeconds: DEFAULT_EMAIL_COOLDOWN_SECONDS,
        email: trimmedEmail,
      });
      return { success: true, cooldownSeconds: DEFAULT_EMAIL_COOLDOWN_SECONDS };
    } catch (err: any) {
      const classified = classifyAuthEmailError(err, 'resend');
      if (classified.isRateLimit && classified.retryAfterSeconds) {
        recordAuthEmailCooldown({
          kind: 'rate_limit',
          action: 'resend',
          durationSeconds: classified.retryAfterSeconds,
          email: trimmedEmail,
        });
      }
      setAuthError(classified.message);
      return {
        success: false,
        code: classified.code,
        error: classified.message,
        cooldownSeconds: classified.retryAfterSeconds,
      };
    } finally {
      emailAuthInFlightRef.current = false;
    }
  };

  // Sign In
  const signIn = async (email: string, password: string) => {
    setAuthError(null);
    if (!configured) {
      return { success: false, error: 'Supabase credentials are not configured in environment.' };
    }

    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });

      if (error) {
        const classified = classifySignInError(error);
        setAuthError(classified.message);
        return {
          success: false,
          code: classified.code,
          emailNotConfirmed: classified.isEmailNotConfirmed,
          error: classified.message,
        };
      }

      if (!data.session?.access_token || !data.user) {
        const msg =
          'Sign in completed without an active authentication session. Please verify email confirmation or try again.';
        setAuthError(msg);
        return { success: false, error: msg };
      }

      const versionAtSignIn = ++authVersionRef.current;
      applySessionState(data.session);
      setIsCloudMode(true);
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('tradesync_mode', 'cloud');
      }

      setProfileStatus('loading');
      const profRes = await fetchProfile(data.user.id, data.session.access_token);
      if (authVersionRef.current === versionAtSignIn) {
        setProfile(profRes.profile);
        setProfileStatus(profRes.status);
        setProfileError(profRes.error);
      }

      return { success: true };
    } catch (err: any) {
      const classified = classifySignInError(err);
      setAuthError(classified.message);
      return {
        success: false,
        code: classified.code,
        emailNotConfirmed: classified.isEmailNotConfirmed,
        error: classified.message,
      };
    }
  };

  // Sign Out — securely purge cached session/role keys and return to Login Page
  const signOut = async () => {
    authVersionRef.current += 1;
    try {
      if (configured) {
        await supabase.auth.signOut();
      }
    } finally {
      applySessionState(null);
      setProfile(null);
      setProfileStatus('idle');
      setProfileError(null);
      setIsRecoveryMode(false);
      setDemoSandboxActive(false);
      setIsCloudMode(configured);
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('tradesync_mode');
        localStorage.removeItem('tradesync_demo_sandbox_entered');
        localStorage.removeItem('tradesync_active_demo_user');
        localStorage.removeItem('tradesync_users');
        localStorage.removeItem('tradesync_mt5_accounts');
      }
    }
  };

  // Password Reset Request with rate-limit & cooldown protection
  const resetPassword = async (email: string) => {
    setAuthError(null);
    if (!configured) {
      return { success: false, error: 'Supabase credentials are not configured.' };
    }

    const trimmedEmail = email.trim();
    if (emailAuthInFlightRef.current) {
      return {
        success: false,
        code: 'REQUEST_IN_PROGRESS',
        error: 'A password recovery request is already in progress. Please wait a moment.',
      };
    }

    const cooldown = getEmailCooldownStatus('reset', trimmedEmail);
    if (cooldown.blocked) {
      const msg = cooldown.message || 'Please wait before requesting another password reset email.';
      setAuthError(msg);
      return {
        success: false,
        code: cooldown.kind === 'rate_limit' ? 'EMAIL_RATE_LIMIT_EXCEEDED' : 'COOLDOWN_ACTIVE',
        error: msg,
        cooldownSeconds: cooldown.remainingSeconds,
      };
    }

    emailAuthInFlightRef.current = true;
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(trimmedEmail, {
        redirectTo: typeof window !== 'undefined' ? window.location.origin : '',
      });
      if (error) {
        const classified = classifyAuthEmailError(error, 'reset');
        if (classified.isRateLimit && classified.retryAfterSeconds) {
          recordAuthEmailCooldown({
            kind: 'rate_limit',
            action: 'reset',
            durationSeconds: classified.retryAfterSeconds,
            email: trimmedEmail,
          });
        }
        return {
          success: false,
          code: classified.code,
          error: classified.message,
          cooldownSeconds: classified.retryAfterSeconds,
        };
      }
      recordAuthEmailCooldown({
        kind: 'cooldown',
        action: 'reset',
        durationSeconds: DEFAULT_EMAIL_COOLDOWN_SECONDS,
        email: trimmedEmail,
      });
      return { success: true, cooldownSeconds: DEFAULT_EMAIL_COOLDOWN_SECONDS };
    } catch (err: any) {
      const classified = classifyAuthEmailError(err, 'reset');
      if (classified.isRateLimit && classified.retryAfterSeconds) {
        recordAuthEmailCooldown({
          kind: 'rate_limit',
          action: 'reset',
          durationSeconds: classified.retryAfterSeconds,
          email: trimmedEmail,
        });
      }
      return {
        success: false,
        code: classified.code,
        error: classified.message,
        cooldownSeconds: classified.retryAfterSeconds,
      };
    } finally {
      emailAuthInFlightRef.current = false;
    }
  };

  // Password Update (used after PASSWORD_RECOVERY link or authenticated password change)
  const updatePassword = async (newPassword: string) => {
    setAuthError(null);
    if (!configured) {
      return { success: false, error: 'Supabase credentials are not configured.' };
    }
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) {
        return { success: false, error: error.message };
      }
      setIsRecoveryMode(false);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to update password' };
    }
  };

  const clearRecoveryMode = () => setIsRecoveryMode(false);

  // Switch between Demo Mode and Cloud Mode
  const switchToDemoMode = (role?: UserRole) => {
    setDemoSandboxActive(true);
    setIsCloudMode(false);
    localStorage.setItem('tradesync_mode', 'demo');
    localStorage.setItem('tradesync_demo_sandbox_entered', 'true');
    if (role) {
      setDemoUser((prev) => ({ ...prev, role }));
    }
  };

  const switchToCloudMode = () => {
    setDemoSandboxActive(false);
    localStorage.removeItem('tradesync_demo_sandbox_entered');
    if (configured && session) {
      setIsCloudMode(true);
      localStorage.setItem('tradesync_mode', 'cloud');
    } else if (configured) {
      setIsCloudMode(true);
      localStorage.setItem('tradesync_mode', 'cloud');
    }
  };

  // Refresh expired access token using single-flight session manager
  const refreshSession = async (): Promise<{ success: boolean; error?: string }> => {
    if (!configured) return { success: false, error: 'Supabase credentials are not configured.' };
    try {
      const res = await ensureValidSession({
        forceRefresh: true,
        preferredSession: activeSessionRef.current,
      });
      if (!res.valid || !res.session?.access_token) {
        if (res.needsReauth) {
          applySessionState(null);
          setProfile(null);
        }
        return { success: false, error: res.error || 'Failed to refresh authentication session.' };
      }
      applySessionState(res.session);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message || 'Error refreshing session' };
    }
  };

  // Proactively check session validity and refresh if expired or near expiration
  const checkAndRefreshSession = async (): Promise<Session | null> => {
    const res = await ensureValidSession({ preferredSession: activeSessionRef.current });
    if (res.valid && res.session?.access_token) {
      applySessionState(res.session);
      return res.session;
    }
    if (res.needsReauth) {
      applySessionState(null);
      setProfile(null);
    }
    return null;
  };

  // Explicitly reload authoritative profile & preferences from backend / Supabase
  const refreshProfile = async (): Promise<{ success: boolean; error?: string }> => {
    if (!configured) {
      return { success: true };
    }
    const activeSession = await checkAndRefreshSession();
    const userId = activeSession?.user?.id || activeSessionRef.current?.user?.id;
    const token = activeSession?.access_token;
    if (!userId || !token) {
      return { success: false, error: 'No active authentication session found.' };
    }
    setProfileStatus('loading');
    const result = await fetchProfile(userId, token);
    setProfile(result.profile);
    setProfileStatus(result.status);
    setProfileError(result.error);
    return {
      success: result.status === 'loaded',
      error: result.error || undefined,
    };
  };

  // Apply confirmed persisted profile/settings snapshot back into AuthContext state
  const applyProfileSnapshot = (snapshot: Partial<PersistedProfileSettingsSnapshot>) => {
    if (!snapshot) return;
    setProfile((prev) => {
      const base: DbProfile = prev || {
        id: snapshot.id || supabaseUser?.id || session?.user?.id || '',
        email: snapshot.email || supabaseUser?.email || session?.user?.email || '',
        role: (snapshot.role || 'trader') as DbProfile['role'],
        status: (snapshot.status || 'active') as DbProfile['status'],
        created_at: snapshot.createdAt || new Date().toISOString(),
        updated_at: snapshot.updatedAt || new Date().toISOString(),
      };
      return {
        ...base,
        full_name: snapshot.fullName !== undefined ? snapshot.fullName : base.full_name,
        phone: snapshot.phone !== undefined ? snapshot.phone : base.phone,
        avatar_url: snapshot.avatarUrl !== undefined ? snapshot.avatarUrl : base.avatar_url,
        timezone: snapshot.timezone !== undefined ? snapshot.timezone : base.timezone,
        notification_preferences:
          snapshot.notificationPreferences !== undefined
            ? normalizeNotificationPreferences(snapshot.notificationPreferences, DEFAULT_NOTIFICATION_PREFERENCES)
            : base.notification_preferences,
        updated_at: snapshot.updatedAt || new Date().toISOString(),
      };
    });
    setProfileStatus('loaded');
    setProfileError(null);
    setSupabaseUser((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        user_metadata: {
          ...(prev.user_metadata || {}),
          ...(snapshot.fullName !== undefined ? { full_name: snapshot.fullName } : {}),
          ...(snapshot.phone !== undefined ? { phone: snapshot.phone } : {}),
          ...(snapshot.timezone !== undefined ? { timezone: snapshot.timezone } : {}),
          ...(snapshot.notificationPreferences !== undefined
            ? {
                notification_preferences: normalizeNotificationPreferences(
                  snapshot.notificationPreferences,
                  DEFAULT_NOTIFICATION_PREFERENCES
                ),
              }
            : {}),
        },
      };
    });
  };

  // Promote user via server-side secure Express endpoint
  const promoteUser = async (targetUserId: string, newRole: UserRole) => {
    // Ensure token is non-expired before making backend call
    const activeSession = await checkAndRefreshSession();
    const token = activeSession?.access_token;
    if (!token) {
      return { success: false, error: 'Unauthorized: You must be logged in as an administrator.' };
    }

    try {
      const res = await fetch('/api/admin/promote-user', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ targetUserId, newRole }),
      });

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      let result: any = null;
      if (contentType.includes('application/json')) {
        result = await res.json();
      } else {
        const text = await res.text();
        const titleMatch = text.match(/<title>(.*?)<\/title>/i);
        const title = titleMatch ? titleMatch[1].trim() : `HTTP ${res.status}`;
        return {
          success: false,
          error: `Server returned non-JSON response (${title}). Please verify administrator authorization.`,
        };
      }

      if (!res.ok || !result?.success) {
        return { success: false, error: result?.error || `HTTP ${res.status}: Failed to promote user` };
      }

      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message || 'Server connection error during promotion' };
    }
  };

  const isUserAuthenticated = Boolean(session?.access_token && session?.user);

  // Authoritative administrator check: requires active profile with role === 'admin'
  const isProjectOwnerOrAdmin = profile?.role === 'admin' && profile?.status === 'active';

  const resolvedRole: UserRole = isProjectOwnerOrAdmin
    ? 'admin'
    : (profile?.role || 'trader');

  const resolvedMeta = supabaseUser?.user_metadata || session?.user?.user_metadata;
  const resolvedProfileSettings = resolveProfileSettings({
    profileRow: profile,
    userMetadata: resolvedMeta,
    fallbackEmail: profile?.email || supabaseUser?.email || session?.user?.email || '',
  });

  // Synthesize active User entity for the application:
  // When logged in via Supabase, always use the real Supabase user identity + persisted profile & settings.
  const activeUser: User = isUserAuthenticated
    ? {
        id: profile?.id || supabaseUser?.id || session?.user.id || '',
        email: profile?.email || supabaseUser?.email || session?.user.email || '',
        fullName:
          resolvedProfileSettings.fullName ||
          (isProjectOwnerOrAdmin ? 'Super Admin' : 'Cloud Trader'),
        role: resolvedRole,
        status: profile?.status || 'active',
        createdAt:
          profile?.created_at ||
          supabaseUser?.created_at ||
          session?.user?.created_at ||
          new Date().toISOString(),
        avatarUrl: resolvedProfileSettings.avatarUrl,
        phone: resolvedProfileSettings.phone,
        timezone: resolvedProfileSettings.timezone,
        notificationPreferences: resolvedProfileSettings.notificationPreferences,
      }
    : demoUser;

  return (
    <AuthContext.Provider
      value={{
        session,
        supabaseUser,
        profile,
        profileStatus,
        profileError,
        user: activeUser,
        isAuthenticated: isUserAuthenticated,
        isCloudMode: isUserAuthenticated || isCloudMode,
        isConfigured: configured,
        isLoading,
        isRecoveryMode,
        demoSandboxActive,
        authError,
        signUp,
        resendVerificationEmail,
        signIn,
        signOut,
        resetPassword,
        updatePassword,
        clearRecoveryMode,
        switchToDemoMode,
        switchToCloudMode,
        setDemoUser,
        refreshSession,
        checkAndRefreshSession,
        refreshProfile,
        applyProfileSnapshot,
        promoteUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
