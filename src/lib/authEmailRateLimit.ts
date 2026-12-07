export type AuthEmailAction = 'signup' | 'resend' | 'reset';

export const DEFAULT_EMAIL_COOLDOWN_SECONDS = 60;
export const DEFAULT_RATE_LIMIT_RETRY_SECONDS = 180;
const STORAGE_KEY = 'tradesync_auth_email_cooldown_v1';

export interface AuthEmailCooldownState {
  cooldownUntilMs: number;
  kind: 'cooldown' | 'rate_limit';
  action: AuthEmailAction;
  emailKey?: string;
}

export interface AuthEmailCooldownStatus {
  blocked: boolean;
  remainingSeconds: number;
  kind: 'cooldown' | 'rate_limit' | null;
  message: string | null;
}

export interface ClassifiedAuthEmailError {
  code: 'EMAIL_RATE_LIMIT_EXCEEDED' | 'ALREADY_REGISTERED' | 'AUTH_EMAIL_ERROR';
  isRateLimit: boolean;
  isAlreadyRegistered: boolean;
  retryAfterSeconds?: number;
  message: string;
}

export interface ClassifiedSignInError {
  code: 'EMAIL_NOT_CONFIRMED' | 'EMAIL_RATE_LIMIT_EXCEEDED' | 'AUTH_SIGNIN_ERROR';
  isEmailNotConfirmed: boolean;
  isRateLimit: boolean;
  retryAfterSeconds?: number;
  message: string;
}

let inMemoryCooldownState: AuthEmailCooldownState | null = null;

/**
 * Deterministic non-reversible FNV-1a digest so cooldown keys never store raw email strings.
 */
export const hashEmailKey = (email?: string): string | undefined => {
  if (!email || typeof email !== 'string') return undefined;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return undefined;
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

export const formatRetryWait = (seconds: number): string => {
  const safe = Math.max(1, Math.ceil(seconds));
  if (safe < 60) {
    return `${safe} second${safe === 1 ? '' : 's'}`;
  }
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  if (rem === 0) {
    return `${mins} minute${mins === 1 ? '' : 's'}`;
  }
  return `${mins}m ${rem}s`;
};

const readStoredCooldown = (): AuthEmailCooldownState | null => {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.cooldownUntilMs === 'number' && (parsed.kind === 'cooldown' || parsed.kind === 'rate_limit')) {
          inMemoryCooldownState = parsed;
          return parsed as AuthEmailCooldownState;
        }
      }
    } catch {
      // Ignore storage access errors in restricted iframe/private modes
    }
  }
  return inMemoryCooldownState;
};

const writeStoredCooldown = (state: AuthEmailCooldownState | null): void => {
  inMemoryCooldownState = state;
  if (typeof localStorage !== 'undefined') {
    try {
      if (state) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      } else {
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // Ignore storage access errors
    }
  }
};

export const clearAuthEmailCooldown = (onlyNonRateLimit = false): void => {
  if (onlyNonRateLimit) {
    const existing = readStoredCooldown();
    if (existing?.kind === 'rate_limit' && existing.cooldownUntilMs > Date.now()) {
      return;
    }
  }
  writeStoredCooldown(null);
};

export const recordAuthEmailCooldown = (params: {
  kind: 'cooldown' | 'rate_limit';
  action: AuthEmailAction;
  durationSeconds: number;
  email?: string;
  nowMs?: number;
}): AuthEmailCooldownState => {
  const now = params.nowMs ?? Date.now();
  const safeSeconds = Math.max(5, Math.ceil(params.durationSeconds));
  const nextState: AuthEmailCooldownState = {
    cooldownUntilMs: now + safeSeconds * 1000,
    kind: params.kind,
    action: params.action,
    emailKey: hashEmailKey(params.email),
  };

  // Never shorten an active rate_limit window with a shorter normal cooldown
  const existing = readStoredCooldown();
  if (
    existing &&
    existing.kind === 'rate_limit' &&
    existing.cooldownUntilMs > nextState.cooldownUntilMs &&
    params.kind !== 'rate_limit'
  ) {
    return existing;
  }

  writeStoredCooldown(nextState);
  return nextState;
};

export const getEmailCooldownStatus = (
  action: AuthEmailAction,
  email?: string,
  nowMs: number = Date.now()
): AuthEmailCooldownStatus => {
  const state = readStoredCooldown();
  if (!state || state.cooldownUntilMs <= nowMs) {
    if (state && state.cooldownUntilMs <= nowMs) {
      writeStoredCooldown(null);
    }
    return { blocked: false, remainingSeconds: 0, kind: null, message: null };
  }

  const remainingSeconds = Math.max(1, Math.ceil((state.cooldownUntilMs - nowMs) / 1000));
  const waitText = formatRetryWait(remainingSeconds);

  if (state.kind === 'rate_limit') {
    return {
      blocked: true,
      remainingSeconds,
      kind: 'rate_limit',
      message: `Email sending is temporarily paused because the verification email rate limit was reached. Please retry in ${waitText}, or sign in if your account is already verified.`,
    };
  }

  const incomingKey = hashEmailKey(email);
  if (!incomingKey || !state.emailKey || state.emailKey === incomingKey) {
    const actionLabel =
      action === 'reset'
        ? 'password recovery email'
        : action === 'resend'
        ? 'verification email'
        : 'signup confirmation email';
    return {
      blocked: true,
      remainingSeconds,
      kind: 'cooldown',
      message: `A ${actionLabel} was recently requested for this address. Please wait ${waitText} before trying again, and check your inbox or spam folder.`,
    };
  }

  return { blocked: false, remainingSeconds: 0, kind: null, message: null };
};

export const isEmailRateLimitError = (err: any): boolean => {
  if (!err) return false;
  const status = Number(err.status || err.statusCode || 0);
  const code = String(err.code || '').toLowerCase();
  const msg = String(typeof err === 'string' ? err : err.message || err.error_description || '');

  return (
    status === 429 ||
    code === 'over_email_send_rate_limit' ||
    code === 'over_request_rate_limit' ||
    /email rate limit exceeded/i.test(msg) ||
    /over_email_send_rate_limit/i.test(msg) ||
    /rate limit/i.test(msg) ||
    /too many requests/i.test(msg) ||
    /for security purposes.*only request this after\s+\d+\s*seconds?/i.test(msg)
  );
};

export const extractRetryAfterSeconds = (
  err: any,
  fallbackSeconds: number = DEFAULT_RATE_LIMIT_RETRY_SECONDS
): number => {
  if (err && typeof err === 'object') {
    const rawRetry = Number(err.retry_after || err.retryAfter || err.retryAfterSeconds);
    if (Number.isFinite(rawRetry) && rawRetry > 0) {
      return Math.max(15, Math.ceil(rawRetry));
    }
  }

  const msg = String(typeof err === 'string' ? err : err?.message || err?.error_description || '');
  const secMatch = msg.match(/after\s+(\d+)\s*seconds?/i);
  if (secMatch) {
    const parsed = Number(secMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(15, Math.ceil(parsed));
    }
  }
  const minMatch = msg.match(/after\s+(\d+)\s*minutes?/i);
  if (minMatch) {
    const parsed = Number(minMatch[1]) * 60;
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(30, Math.ceil(parsed));
    }
  }

  return fallbackSeconds;
};

export const isAlreadyRegisteredError = (err: any): boolean => {
  if (!err) return false;
  const code = String(err.code || '').toLowerCase();
  const msg = String(typeof err === 'string' ? err : err.message || err.error_description || '');
  return (
    code === 'user_already_exists' ||
    code === 'email_exists' ||
    /user already registered/i.test(msg) ||
    /already registered/i.test(msg) ||
    /email.*already.*exists/i.test(msg)
  );
};

/**
 * When email confirmation is enabled and an already-confirmed user submits signUp(),
 * Supabase GoTrue returns a synthetic user object with `identities: []` and `session: null`
 * without sending a duplicate email.
 */
export const isObfuscatedExistingUserSignUp = (data: {
  user?: { identities?: unknown[] } | null;
  session?: unknown | null;
}): boolean => {
  return Boolean(
    data?.user &&
      !data?.session &&
      Array.isArray(data.user.identities) &&
      data.user.identities.length === 0
  );
};

export const classifyAuthEmailError = (
  err: any,
  action: AuthEmailAction
): ClassifiedAuthEmailError => {
  if (isEmailRateLimitError(err)) {
    const retryAfterSeconds = extractRetryAfterSeconds(err, DEFAULT_RATE_LIMIT_RETRY_SECONDS);
    const waitText = formatRetryWait(retryAfterSeconds);
    const actionHint =
      action === 'reset'
        ? 'password recovery emails'
        : 'signup and verification emails';

    return {
      code: 'EMAIL_RATE_LIMIT_EXCEEDED',
      isRateLimit: true,
      isAlreadyRegistered: false,
      retryAfterSeconds,
      message: `Email delivery rate limit exceeded. Too many ${actionHint} have been requested recently, so email sending is temporarily paused. Please wait ${waitText} (or longer if the hourly quota is full) before trying again, or sign in if your account is already confirmed.`,
    };
  }

  if (isAlreadyRegisteredError(err)) {
    return {
      code: 'ALREADY_REGISTERED',
      isRateLimit: false,
      isAlreadyRegistered: true,
      message:
        'An account with this email address already exists. Please sign in with your password instead, or use Forgot Password to recover access.',
    };
  }

  const rawMessage = String(
    typeof err === 'string' ? err : err?.message || err?.error_description || 'Authentication request failed.'
  );
  return {
    code: 'AUTH_EMAIL_ERROR',
    isRateLimit: false,
    isAlreadyRegistered: false,
    message: rawMessage,
  };
};

export const isEmailNotConfirmedError = (err: any): boolean => {
  if (!err) return false;
  const code = String(err.code || '').toLowerCase();
  const msg = String(typeof err === 'string' ? err : err.message || err.error_description || '');
  return (
    code === 'email_not_confirmed' ||
    /email not confirmed/i.test(msg) ||
    /email.*not verified/i.test(msg) ||
    /confirm your email/i.test(msg)
  );
};

export const classifySignInError = (err: any): ClassifiedSignInError => {
  if (isEmailNotConfirmedError(err)) {
    return {
      code: 'EMAIL_NOT_CONFIRMED',
      isEmailNotConfirmed: true,
      isRateLimit: false,
      message:
        'Email verification pending: This account already exists, but its email address has not been confirmed yet. Check your inbox or spam folder for the confirmation link, or resend the verification email below.',
    };
  }

  if (isEmailRateLimitError(err)) {
    const retryAfterSeconds = extractRetryAfterSeconds(err, DEFAULT_RATE_LIMIT_RETRY_SECONDS);
    return {
      code: 'EMAIL_RATE_LIMIT_EXCEEDED',
      isEmailNotConfirmed: false,
      isRateLimit: true,
      retryAfterSeconds,
      message: `Too many authentication attempts. Please wait ${formatRetryWait(retryAfterSeconds)} before trying again.`,
    };
  }

  const rawMessage = String(
    typeof err === 'string' ? err : err?.message || err?.error_description || 'Invalid credentials or unable to reach authentication service.'
  );
  return {
    code: 'AUTH_SIGNIN_ERROR',
    isEmailNotConfirmed: false,
    isRateLimit: false,
    message: rawMessage,
  };
};
