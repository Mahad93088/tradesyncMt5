import { Session } from '@supabase/supabase-js';
import { supabase, isSupabaseConfigured } from './supabase';

export interface SessionCheckResult {
  valid: boolean;
  refreshed: boolean;
  session: Session | null;
  error?: string;
  needsReauth?: boolean;
}

export interface SessionBridge {
  waitForInit?: () => Promise<void>;
  getActiveSession?: () => Session | null;
  onSessionUpdated?: (session: Session | null, reason: 'refreshed' | 'invalidated') => void;
}

let registeredBridge: SessionBridge | null = null;
let inFlightEnsurePromise: Promise<SessionCheckResult> | null = null;
let inFlightRefreshPromise: Promise<SessionCheckResult> | null = null;

/**
 * Connects AuthContext's initialization lifecycle and live React Session state
 * to sessionManager so concurrent callers wait for startup restoration and
 * share single-flight token refreshes cleanly.
 */
export const registerSessionBridge = (bridge: SessionBridge | null): void => {
  registeredBridge = bridge;
};

/**
 * Custom error class for expired or missing JWT sessions.
 */
export class SessionExpiredError extends Error {
  public needsReauth: boolean;
  public code: string;

  constructor(message = 'Your authentication session has expired. Please sign in again.') {
    super(message);
    this.name = 'SessionExpiredError';
    this.needsReauth = true;
    this.code = 'JWT_EXPIRED';
  }
}

/**
 * Parses the payload from a standard JWT token string without external libraries.
 */
export const parseJwtPayload = (token?: string): { exp?: number; sub?: string; role?: string; email?: string; [key: string]: any } | null => {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const base64Url = parts[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const jsonPayload = decodeURIComponent(
      atob(base64)
        .split('')
        .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join('')
    );
    return JSON.parse(jsonPayload);
  } catch {
    return null;
  }
};

/**
 * Extracts expiration timestamp (in seconds since epoch) from a JWT access token.
 */
export const getJwtExpirationSeconds = (token?: string): number | null => {
  const payload = parseJwtPayload(token);
  if (payload && typeof payload.exp === 'number') {
    return payload.exp;
  }
  return null;
};

/**
 * Checks whether an error from Supabase, PostgREST, or network indicates an expired or invalid JWT token.
 */
export const isJwtExpiredError = (err: any): boolean => {
  if (!err) return false;
  if (err instanceof SessionExpiredError) return true;
  if (err.name === 'SessionExpiredError' || err.code === 'JWT_EXPIRED') return true;

  const msg = typeof err === 'string'
    ? err
    : (err.message || err.error_description || err.details || err.hint || '');
  const code = String(err.code || err.statusCode || err.status || '');

  return (
    code === 'PGRST301' ||
    code === '401' ||
    /jwt expired/i.test(msg) ||
    /token is expired/i.test(msg) ||
    /invalid jwt/i.test(msg) ||
    /jwt claim/i.test(msg) ||
    /invalid claim/i.test(msg) ||
    /token has expired/i.test(msg) ||
    /session expired/i.test(msg) ||
    /expired token/i.test(msg) ||
    /invalid refresh token/i.test(msg) ||
    /refresh token not found/i.test(msg) ||
    /refresh_token_not_found/i.test(msg)
  );
};

const isDefinitiveSessionInvalidError = (err: any): boolean => {
  if (!err) return false;
  const msg = String(err.message || err.error_description || '');
  const code = String(err.code || '');
  const status = Number(err.status || err.statusCode || 0);
  if (status >= 500 || err.name === 'AuthRetryableFetchError') {
    return false;
  }
  return (
    code === 'refresh_token_not_found' ||
    code === 'refresh_token_already_used' ||
    code === 'session_expired' ||
    code === 'session_not_found' ||
    /invalid refresh token/i.test(msg) ||
    /refresh token not found/i.test(msg) ||
    /refresh token already used/i.test(msg) ||
    /auth session missing/i.test(msg) ||
    /session.*expired/i.test(msg)
  );
};

const isTokenExpiredOrExpiringSoon = (session: Session, thresholdSeconds: number): boolean => {
  const jwtExp = getJwtExpirationSeconds(session.access_token);
  const expiresAtSec = jwtExp ?? session.expires_at ?? 0;
  const nowSec = Math.floor(Date.now() / 1000);
  return !expiresAtSec || expiresAtSec - nowSec <= thresholdSeconds;
};

const performSingleFlightRefresh = async (fallbackRefreshToken?: string): Promise<SessionCheckResult> => {
  if (inFlightRefreshPromise) {
    return inFlightRefreshPromise;
  }

  inFlightRefreshPromise = (async (): Promise<SessionCheckResult> => {
    try {
      // Prefer calling refreshSession() without arguments so GoTrue reads the latest
      // rotated refresh_token from storage inside its internal lock.
      let { data: refreshData, error: refreshError } = await supabase.auth.refreshSession();

      if ((refreshError || !refreshData?.session) && fallbackRefreshToken && isDefinitiveSessionInvalidError(refreshError) === false) {
        // Retry once with fallback refresh token only if storage lacked a session yet
        const storedAfter = await supabase.auth.getSession().catch(() => null);
        if (!storedAfter?.data?.session) {
          const fallbackRes = await supabase.auth.refreshSession({ refresh_token: fallbackRefreshToken });
          refreshData = fallbackRes.data;
          refreshError = fallbackRes.error;
        } else if (!isTokenExpiredOrExpiringSoon(storedAfter.data.session, 5)) {
          registeredBridge?.onSessionUpdated?.(storedAfter.data.session, 'refreshed');
          return {
            valid: true,
            refreshed: true,
            session: storedAfter.data.session,
          };
        }
      }

      if (refreshError || !refreshData?.session?.access_token) {
        console.warn('[sessionManager] Token refresh flow failed:', refreshError?.message);
        // Check if another tab or GoTrue autoRefreshToken concurrently saved a valid session
        const postErrorCheck = await supabase.auth.getSession().catch(() => null);
        const recovered = postErrorCheck?.data?.session;
        if (recovered?.access_token && !isTokenExpiredOrExpiringSoon(recovered, 5)) {
          registeredBridge?.onSessionUpdated?.(recovered, 'refreshed');
          return {
            valid: true,
            refreshed: true,
            session: recovered,
          };
        }

        if (isDefinitiveSessionInvalidError(refreshError) || !recovered) {
          registeredBridge?.onSessionUpdated?.(null, 'invalidated');
        }

        return {
          valid: false,
          refreshed: false,
          session: null,
          error: 'Your authentication session has expired. Please sign in again to continue.',
          needsReauth: true,
        };
      }

      registeredBridge?.onSessionUpdated?.(refreshData.session, 'refreshed');
      console.info('[sessionManager] Session refreshed successfully. Fresh access token granted.');
      return {
        valid: true,
        refreshed: true,
        session: refreshData.session,
      };
    } finally {
      inFlightRefreshPromise = null;
    }
  })();

  return inFlightRefreshPromise;
};

/**
 * Verifies the current Supabase authentication session.
 * Deduplicates concurrent checks/refreshes so simultaneous dashboard syncs and form submissions
 * never collide on Supabase refresh-token rotation.
 */
export const ensureValidSession = async (options?: {
  forceRefresh?: boolean;
  refreshThresholdSeconds?: number;
  preferredSession?: Session | null;
}): Promise<SessionCheckResult> => {
  if (!isSupabaseConfigured()) {
    return {
      valid: false,
      refreshed: false,
      session: null,
      error: 'Supabase credentials are not configured.',
      needsReauth: false,
    };
  }

  const thresholdSeconds = options?.refreshThresholdSeconds ?? 90;

  if (!options?.forceRefresh && inFlightEnsurePromise) {
    return inFlightEnsurePromise;
  }

  const runCheck = async (): Promise<SessionCheckResult> => {
    try {
      // Wait for AuthProvider's initial session restoration to settle on page load/refresh
      if (registeredBridge?.waitForInit) {
        await registeredBridge.waitForInit().catch(() => {});
      }

      // 1. Fetch current cached/persisted session from Supabase client
      const { data: { session: storedSession }, error: sessionError } = await supabase.auth.getSession();

      if (sessionError) {
        console.warn('[sessionManager] getSession notice:', sessionError.message);
      }

      let activeSession: Session | null = storedSession && storedSession.access_token ? storedSession : null;

      // 2. If Supabase client storage returned null (e.g. embedded storage restriction or just-signed-in sync),
      // check only a real, authenticated Session supplied by caller or AuthProvider.
      if (!activeSession) {
        const candidateSession = options?.preferredSession || registeredBridge?.getActiveSession?.() || null;
        if (candidateSession?.access_token) {
          if (!isTokenExpiredOrExpiringSoon(candidateSession, thresholdSeconds)) {
            activeSession = candidateSession;
          } else if (candidateSession.refresh_token) {
            return await performSingleFlightRefresh(candidateSession.refresh_token);
          }
        }
      }

      if (!activeSession || !activeSession.access_token) {
        registeredBridge?.onSessionUpdated?.(null, 'invalidated');
        return {
          valid: false,
          refreshed: false,
          session: null,
          error: 'No active authentication session found. Please sign in to continue.',
          needsReauth: true,
        };
      }

      // 3. Check token expiration directly from JWT payload or session metadata
      if (options?.forceRefresh || isTokenExpiredOrExpiringSoon(activeSession, thresholdSeconds)) {
        const jwtExp = getJwtExpirationSeconds(activeSession.access_token);
        const expiresAtSec = jwtExp ?? activeSession.expires_at ?? 0;
        const nowSec = Math.floor(Date.now() / 1000);
        console.info(
          `[sessionManager] Token is expired or expiring soon (exp: ${expiresAtSec}, now: ${nowSec}, diff: ${expiresAtSec - nowSec}s). Invoking Supabase client refreshSession flow...`
        );

        const refreshRes = await performSingleFlightRefresh(activeSession.refresh_token);
        if (!refreshRes.valid && !options?.forceRefresh && !isTokenExpiredOrExpiringSoon(activeSession, 5)) {
          // Proactive refresh failed transiently while access token is still valid — preserve active session
          return {
            valid: true,
            refreshed: false,
            session: activeSession,
          };
        }
        return refreshRes;
      }

      // Session is currently valid and non-expired
      return {
        valid: true,
        refreshed: false,
        session: activeSession,
      };
    } catch (err: any) {
      console.error('[sessionManager] Error during session validation:', err);
      return {
        valid: false,
        refreshed: false,
        session: null,
        error: err.message || 'Session verification failure.',
        needsReauth: true,
      };
    }
  };

  if (options?.forceRefresh) {
    return runCheck();
  }

  inFlightEnsurePromise = runCheck().finally(() => {
    inFlightEnsurePromise = null;
  });
  return inFlightEnsurePromise;
};

/**
 * Executes a Supabase database operation with automatic session validation and retry.
 * If the operation fails with a "JWT expired" error, it refreshes the session via Supabase
 * and retries the operation once.
 */
export const executeWithAuthRetry = async <T>(
  operation: (session: Session) => Promise<T>
): Promise<T> => {
  // 1. Ensure token is non-expired before making the request
  const check = await ensureValidSession();
  if (!check.valid || !check.session) {
    throw new SessionExpiredError(
      check.error || 'Your authentication session has expired. Please sign in again.'
    );
  }

  try {
    return await operation(check.session);
  } catch (err: any) {
    // 2. If PostgREST responds with JWT expired, attempt an explicit single-flight refresh and single retry
    if (isJwtExpiredError(err)) {
      console.warn('[executeWithAuthRetry] JWT expired error intercepted. Refreshing session and retrying operation...');

      const refreshCheck = await ensureValidSession({
        forceRefresh: true,
        preferredSession: check.session,
      });

      if (!refreshCheck.valid || !refreshCheck.session) {
        console.error('[executeWithAuthRetry] Session refresh attempt failed:', refreshCheck.error);
        throw new SessionExpiredError('Your authentication session has expired. Please sign in again to continue.');
      }

      console.info('[executeWithAuthRetry] Retrying database operation with refreshed session token...');
      return await operation(refreshCheck.session);
    }

    throw err;
  }
};
