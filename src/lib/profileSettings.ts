import type { NotificationPreferences } from '../types/index.ts';

export const DEFAULT_TIMEZONE = 'UTC+0 (London / GMT)';

export const SUPPORTED_TIMEZONES = [
  'UTC+0 (London / GMT)',
  'UTC+1 (Frankfurt / CET)',
  'UTC+3 (Cyprus / Broker MT5 Server)',
  'UTC+3 (Broker MT5 Server)',
  'UTC-5 (New York / EST)',
  'UTC+8 (Singapore / HK)',
] as const;

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  tradeExecutionAlerts: true,
  terminalConnectionAlerts: true,
  dailyPerformanceDigest: false,
};

export interface PersistedProfileSettingsSnapshot {
  id: string;
  email: string;
  fullName: string;
  phone: string;
  avatarUrl?: string;
  role: 'admin' | 'mentor' | 'trader';
  status: 'active' | 'suspended' | 'pending';
  timezone: string;
  notificationPreferences: NotificationPreferences;
  createdAt: string;
  updatedAt?: string;
}

export function normalizeNotificationPreferences(
  input: unknown,
  fallback: NotificationPreferences = DEFAULT_NOTIFICATION_PREFERENCES
): NotificationPreferences {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, any>) : {};
  return {
    tradeExecutionAlerts:
      typeof src.tradeExecutionAlerts === 'boolean'
        ? src.tradeExecutionAlerts
        : fallback.tradeExecutionAlerts,
    terminalConnectionAlerts:
      typeof src.terminalConnectionAlerts === 'boolean'
        ? src.terminalConnectionAlerts
        : fallback.terminalConnectionAlerts,
    dailyPerformanceDigest:
      typeof src.dailyPerformanceDigest === 'boolean'
        ? src.dailyPerformanceDigest
        : fallback.dailyPerformanceDigest,
  };
}

export function areNotificationPreferencesEqual(
  a?: Partial<NotificationPreferences> | null,
  b?: Partial<NotificationPreferences> | null
): boolean {
  const normA = normalizeNotificationPreferences(a);
  const normB = normalizeNotificationPreferences(b);
  return (
    normA.tradeExecutionAlerts === normB.tradeExecutionAlerts &&
    normA.terminalConnectionAlerts === normB.terminalConnectionAlerts &&
    normA.dailyPerformanceDigest === normB.dailyPerformanceDigest
  );
}

export function normalizeTimezone(value: unknown, fallback: string = DEFAULT_TIMEZONE): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) return fallback;
  return trimmed;
}

export function resolveProfileSettings(params: {
  profileRow?: Record<string, any> | null;
  userMetadata?: Record<string, any> | null;
  fallbackEmail?: string;
}): {
  fullName: string;
  phone: string;
  avatarUrl?: string;
  timezone: string;
  notificationPreferences: NotificationPreferences;
} {
  const p = params.profileRow || {};
  const meta = params.userMetadata || {};
  const email = typeof p.email === 'string' && p.email ? p.email : params.fallbackEmail || '';

  const rawFullName =
    (typeof p.full_name === 'string' && p.full_name.trim()) ||
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (email ? email.split('@')[0] : '') ||
    'User';

  const rawPhone =
    p.phone !== undefined && p.phone !== null
      ? String(p.phone)
      : meta.phone !== undefined && meta.phone !== null
      ? String(meta.phone)
      : '';

  const rawTimezone = p.timezone ?? meta.timezone;
  const rawNotifPrefs = p.notification_preferences ?? meta.notification_preferences;

  return {
    fullName: rawFullName,
    phone: rawPhone,
    avatarUrl: typeof p.avatar_url === 'string' && p.avatar_url ? p.avatar_url : undefined,
    timezone: normalizeTimezone(rawTimezone, DEFAULT_TIMEZONE),
    notificationPreferences: normalizeNotificationPreferences(rawNotifPrefs, DEFAULT_NOTIFICATION_PREFERENCES),
  };
}

export interface ProfileSettingsValidationResult {
  valid: boolean;
  error?: string;
  fullName?: string;
  phone?: string;
  timezone?: string;
  notificationPreferences?: Partial<NotificationPreferences>;
}

export function validateProfileSettingsInput(input: unknown): ProfileSettingsValidationResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, error: 'Invalid profile settings payload.' };
  }

  const body = input as Record<string, unknown>;
  const hasFullName = body.fullName !== undefined;
  const hasPhone = body.phone !== undefined;
  const hasTimezone = body.timezone !== undefined;
  const hasNotif = body.notificationPreferences !== undefined;

  if (!hasFullName && !hasPhone && !hasTimezone && !hasNotif) {
    return {
      valid: false,
      error: 'At least one updatable setting (fullName, phone, timezone, or notificationPreferences) is required.',
    };
  }

  const out: ProfileSettingsValidationResult = { valid: true };

  if (hasFullName) {
    if (typeof body.fullName !== 'string') {
      return { valid: false, error: 'Full name must be a valid text string.' };
    }
    const cleanName = body.fullName.trim();
    if (cleanName.length < 2) {
      return { valid: false, error: 'Full name must be at least 2 characters long.' };
    }
    if (cleanName.length > 120) {
      return { valid: false, error: 'Full name cannot exceed 120 characters.' };
    }
    out.fullName = cleanName;
  }

  if (hasPhone) {
    if (typeof body.phone !== 'string') {
      return { valid: false, error: 'Phone number must be a valid text string.' };
    }
    const cleanPhone = body.phone.trim();
    if (cleanPhone.length > 40) {
      return { valid: false, error: 'Phone number cannot exceed 40 characters.' };
    }
    out.phone = cleanPhone;
  }

  if (hasTimezone) {
    if (typeof body.timezone !== 'string') {
      return { valid: false, error: 'Timezone must be a valid text string.' };
    }
    const cleanTz = body.timezone.trim();
    if (!cleanTz) {
      return { valid: false, error: 'Timezone cannot be empty.' };
    }
    if (cleanTz.length > 80) {
      return { valid: false, error: 'Timezone cannot exceed 80 characters.' };
    }
    out.timezone = cleanTz;
  }

  if (hasNotif) {
    const rawNotif = body.notificationPreferences;
    if (!rawNotif || typeof rawNotif !== 'object' || Array.isArray(rawNotif)) {
      return { valid: false, error: 'notificationPreferences must be an object of boolean flags.' };
    }
    const notifObj = rawNotif as Record<string, unknown>;
    const allowedKeys: Array<keyof NotificationPreferences> = [
      'tradeExecutionAlerts',
      'terminalConnectionAlerts',
      'dailyPerformanceDigest',
    ];
    const parsedNotif: Partial<NotificationPreferences> = {};
    let recognizedCount = 0;

    for (const key of allowedKeys) {
      if (notifObj[key] !== undefined) {
        if (typeof notifObj[key] !== 'boolean') {
          return { valid: false, error: `notificationPreferences.${key} must be a boolean.` };
        }
        parsedNotif[key] = notifObj[key] as boolean;
        recognizedCount += 1;
      }
    }

    if (recognizedCount === 0) {
      return {
        valid: false,
        error:
          'notificationPreferences must include at least one valid toggle (tradeExecutionAlerts, terminalConnectionAlerts, or dailyPerformanceDigest).',
      };
    }

    out.notificationPreferences = parsedNotif;
  }

  return out;
}
