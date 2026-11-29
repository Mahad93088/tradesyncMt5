export type SupportedMT5AccountType = 'demo';
export type LegacyBlockedMT5AccountType = 'live';
export type MT5AccountType = SupportedMT5AccountType | LegacyBlockedMT5AccountType;

export const BLOCKED_LIVE_ACCOUNT_LABEL = 'Blocked — Demo Account Required';

/**
 * Normalizes a persisted account_type string without silently coercing legacy/blocked
 * 'live' (or any unexpected non-demo value) into 'demo'.
 */
export function normalizeStoredAccountType(raw: unknown): MT5AccountType {
  const cleaned = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (cleaned === 'demo') return 'demo';
  return 'live';
}

export function isSupportedDemoAccountType(accountType: unknown): accountType is SupportedMT5AccountType {
  return typeof accountType === 'string' && accountType.trim().toLowerCase() === 'demo';
}

export function isBlockedLegacyAccountType(accountType: unknown): boolean {
  return !isSupportedDemoAccountType(accountType);
}

export function formatAccountTypeBadgeLabel(accountType: unknown): string {
  return isSupportedDemoAccountType(accountType) ? 'Demo' : BLOCKED_LIVE_ACCOUNT_LABEL;
}

export interface BalanceValidationResult {
  valid: boolean;
  value?: number;
  error?: string;
}

/**
 * Strictly validates account balance/equity inputs.
 * Accepts 0 (returns valid: true, value: 0).
 * Rejects missing (undefined), null, empty/whitespace strings, booleans, objects,
 * NaN, Infinity, non-numeric strings, and negative numbers.
 */
export function parseStrictNonNegativeBalance(
  value: unknown,
  fieldName: string = 'Balance'
): BalanceValidationResult {
  if (value === undefined || value === null) {
    return {
      valid: false,
      error: `${fieldName} is required and must be a non-negative number (0 or greater).`,
    };
  }

  if (typeof value === 'boolean' || typeof value === 'object' || typeof value === 'symbol' || typeof value === 'function' || typeof value === 'bigint') {
    return {
      valid: false,
      error: `${fieldName} must be a valid non-negative number (0 or greater).`,
    };
  }

  let parsed: number;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return {
        valid: false,
        error: `${fieldName} is required and cannot be empty.`,
      };
    }
    parsed = Number(trimmed);
  } else if (typeof value === 'number') {
    parsed = value;
  } else {
    return {
      valid: false,
      error: `${fieldName} must be a valid non-negative number (0 or greater).`,
    };
  }

  if (!Number.isFinite(parsed)) {
    return {
      valid: false,
      error: `${fieldName} must be a finite numeric value.`,
    };
  }

  if (parsed < 0) {
    return {
      valid: false,
      error: `${fieldName} cannot be negative.`,
    };
  }

  return {
    valid: true,
    value: parsed === 0 ? 0 : parsed,
  };
}
