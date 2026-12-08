import { createClient, SupabaseClient } from '@supabase/supabase-js';
import type { MT5AccountType } from './accountValidation';

// Helper to clean environment variable string (strips quotes, whitespace, and undefined values)
export const cleanEnvValue = (val?: unknown): string => {
  if (typeof val !== 'string') return '';
  return val.trim().replace(/^['"]|['"]$/g, '').trim();
};

// Checks if a string contains template/placeholder values
export const isPlaceholderValue = (val?: string): boolean => {
  if (!val) return true;
  const cleaned = cleanEnvValue(val).toLowerCase();
  return (
    !cleaned ||
    cleaned === 'https://your-project.supabase.co' ||
    cleaned === 'your-anon-public-key' ||
    cleaned === 'your-service-role-secret-key' ||
    cleaned.includes('your-project') ||
    cleaned.includes('your-anon-public-key') ||
    cleaned.includes('placeholder') ||
    cleaned === 'undefined' ||
    cleaned === 'null'
  );
};

export const normalizeSupabaseUrl = (url?: string): string => {
  if (!url) return '';
  let trimmed = cleanEnvValue(url);
  if (isPlaceholderValue(trimmed)) return '';
  // Strip trailing slashes
  trimmed = trimmed.replace(/\/+$/, '');
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  // Handles domain provided without protocol e.g. "your-project.supabase.co"
  if (trimmed.includes('.supabase.co')) {
    return `https://${trimmed}`;
  }
  // Handles bare project reference ID
  return `https://${trimmed}.supabase.co`;
};

// Read from import.meta.env (Vite & Vercel Client-side environment variables)
const rawUrl = cleanEnvValue(
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_URL) ||
  (typeof import.meta !== 'undefined' && import.meta.env?.NEXT_PUBLIC_SUPABASE_URL)
);

const rawAnonKey = cleanEnvValue(
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_ANON_KEY) ||
  (typeof import.meta !== 'undefined' && import.meta.env?.NEXT_PUBLIC_SUPABASE_ANON_KEY)
);

// Strictly require explicit environment variables — zero hardcoded project fallbacks
export const supabaseUrl = !isPlaceholderValue(rawUrl) ? normalizeSupabaseUrl(rawUrl) : '';
export const supabaseAnonKey = !isPlaceholderValue(rawAnonKey) ? rawAnonKey : '';

export const isSupabaseConfigured = (): boolean => {
  return Boolean(
    supabaseUrl &&
    supabaseAnonKey &&
    supabaseUrl.startsWith('https://') &&
    !isPlaceholderValue(supabaseUrl) &&
    !isPlaceholderValue(supabaseAnonKey) &&
    supabaseAnonKey.length >= 20
  );
};

export const getSupabaseConfigError = (): string | null => {
  if (isSupabaseConfigured()) return null;
  const missing: string[] = [];
  if (!supabaseUrl) missing.push('VITE_SUPABASE_URL');
  if (!supabaseAnonKey || supabaseAnonKey.length < 20) missing.push('VITE_SUPABASE_ANON_KEY');
  return `Supabase client is not configured (${missing.join(', ') || 'invalid environment variables'}). Configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to connect.`;
};

// Types for Supabase Database
export interface DbProfile {
  id: string;
  email: string;
  full_name?: string;
  avatar_url?: string;
  role: 'admin' | 'mentor' | 'trader';
  status: 'active' | 'suspended' | 'pending';
  phone?: string;
  timezone?: string;
  notification_preferences?: {
    tradeExecutionAlerts: boolean;
    terminalConnectionAlerts: boolean;
    dailyPerformanceDigest: boolean;
  };
  created_at: string;
  updated_at: string;
}

export interface DbMentorAssignment {
  id: string;
  mentor_id: string;
  trader_id: string;
  assigned_at: string;
  status: 'active' | 'inactive';
}

export interface DbMT5Account {
  id: string;
  user_id: string;
  account_number: string;
  broker_server: string;
  broker_name: string;
  account_role: 'parent' | 'child';
  account_type: MT5AccountType;
  balance: number;
  equity: number;
  margin: number;
  free_margin: number;
  currency: string;
  leverage: number;
  connection_status: 'connected' | 'disconnected' | 'connecting' | 'error';
  ping_ms?: number;
  is_investor_password?: boolean;
  auto_trading_enabled?: boolean;
  last_sync: string;
  error_message?: string;
  created_at: string;
}

export interface DbTrade {
  id: string;
  account_id: string;
  user_id: string;
  ticket: string;
  symbol: string;
  type: 'BUY' | 'SELL' | 'BUY_LIMIT' | 'SELL_LIMIT' | 'BUY_STOP' | 'SELL_STOP';
  volume: number;
  open_price: number;
  close_price?: number;
  sl?: number;
  tp?: number;
  profit: number;
  pips: number;
  status: 'OPEN' | 'CLOSED' | 'PENDING' | 'CANCELLED';
  open_time: string;
  close_time?: string;
  commission?: number;
  swap?: number;
  notes?: string;
  created_at: string;
}

export interface DbTradeFeedback {
  id: string;
  trade_id: string;
  author_id: string;
  content: string;
  grade?: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F';
  created_at: string;
}

let cachedClient: SupabaseClient | null = null;

/**
 * Lazily returns the configured Supabase browser client.
 * Throws a clear configuration error without making any network requests when unconfigured.
 */
export function getSupabaseClient(): SupabaseClient {
  if (cachedClient) return cachedClient;
  const configError = getSupabaseConfigError();
  if (configError) {
    throw new Error(configError);
  }
  cachedClient = createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });
  return cachedClient;
}

/**
 * Lazy proxy preserving existing `supabase` import ergonomics while guaranteeing
 * zero network requests or client initialization when environment variables are absent.
 */
export const supabase: SupabaseClient = new Proxy({} as SupabaseClient, {
  get(_target, prop) {
    if (prop === 'then' || prop === '$$typeof' || typeof prop === 'symbol') {
      return undefined;
    }
    const client = getSupabaseClient();
    const value = (client as any)[prop];
    return typeof value === 'function' ? value.bind(client) : value;
  },
});
