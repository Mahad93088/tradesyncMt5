import { supabase, isSupabaseConfigured, DbMT5Account, DbTrade, DbMentorAssignment, DbTradeFeedback } from '../lib/supabase';
import { MT5Account, Trade, MentorProfile } from '../types';

export interface MigrationResult {
  accountsMigrated: number;
  tradesMigrated: number;
  errors: string[];
}

/**
 * Service for interacting directly with Supabase PostgreSQL tables while respecting RLS.
 */
export const supabaseDataService = {
  // ==========================================
  // MT5 Accounts
  // ==========================================
  async getAccounts(): Promise<{ data: DbMT5Account[] | null; error: string | null }> {
    if (!isSupabaseConfigured()) {
      return { data: null, error: 'Supabase is not configured' };
    }

    try {
      const { data, error } = await supabase
        .from('mt5_accounts')
        .select(
          'id, user_id, account_number, broker_server, broker_name, account_role, account_type, balance, equity, margin, free_margin, currency, leverage, connection_status, ping_ms, is_investor_password, auto_trading_enabled, last_sync, error_message, created_at'
        )
        .order('created_at', { ascending: false });

      if (error) return { data: null, error: error.message };
      return { data: data as DbMT5Account[], error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Error fetching MT5 accounts' };
    }
  },

  async addAccount(_account: Omit<DbMT5Account, 'id' | 'created_at' | 'last_sync'>): Promise<{ data: DbMT5Account | null; error: string | null }> {
    return {
      data: null,
      error:
        'Direct browser insertion into mt5_accounts is disabled. Use authenticated /api/v1/bridge/accounts/register or /api/v1/admin/accounts/register endpoints.',
    };
  },

  async updateAccount(accountId: string, updates: Partial<DbMT5Account>): Promise<{ data: DbMT5Account | null; error: string | null }> {
    if (!isSupabaseConfigured()) {
      return { data: null, error: 'Supabase is not configured' };
    }

    try {
      const { data, error } = await supabase
        .from('mt5_accounts')
        .update({ ...updates, last_sync: new Date().toISOString() })
        .eq('id', accountId)
        .select(
          'id, user_id, account_number, broker_server, broker_name, account_role, account_type, balance, equity, margin, free_margin, currency, leverage, connection_status, ping_ms, is_investor_password, auto_trading_enabled, last_sync, error_message, created_at'
        )
        .single();

      if (error) return { data: null, error: error.message };
      return { data: data as DbMT5Account, error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Error updating MT5 account' };
    }
  },

  // ==========================================
  // Trades (Direct browser access disabled)
  // ==========================================
  async getTrades(): Promise<{ data: DbTrade[] | null; error: string | null }> {
    return {
      data: null,
      error: 'Direct browser reads from trades are disabled. Use authenticated /api/v1/bridge/trades endpoint.',
    };
  },

  async addTrade(_trade: Omit<DbTrade, 'id' | 'created_at'>): Promise<{ data: DbTrade | null; error: string | null }> {
    return {
      data: null,
      error: 'Direct browser insertion into trades is disabled. Trades are synchronized exclusively via the authenticated MT5 bridge.',
    };
  },

  async closeTrade(_tradeId: string, _closePrice: number, _profit: number): Promise<{ data: DbTrade | null; error: string | null }> {
    return {
      data: null,
      error: 'Direct browser updates to trades are disabled. Trade closures are synchronized exclusively via the authenticated MT5 bridge.',
    };
  },

  // ==========================================
  // Mentor Feedback
  // ==========================================
  async addFeedback(tradeId: string, authorId: string, content: string, grade?: string): Promise<{ data: DbTradeFeedback | null; error: string | null }> {
    if (!isSupabaseConfigured()) {
      return { data: null, error: 'Supabase is not configured' };
    }

    try {
      const { data, error } = await supabase
        .from('trade_feedback')
        .insert([{
          trade_id: tradeId,
          author_id: authorId,
          content,
          grade: grade as any,
        }])
        .select()
        .single();

      if (error) return { data: null, error: error.message };
      return { data: data as DbTradeFeedback, error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Error saving mentor feedback' };
    }
  },

  // ==========================================
  // Local Demo -> Supabase Cloud Data Migration Utility
  // ==========================================
  async migrateLocalDataToCloud(_userId: string): Promise<MigrationResult> {
    const result: MigrationResult = {
      accountsMigrated: 0,
      tradesMigrated: 0,
      errors: [],
    };

    if (!isSupabaseConfigured()) {
      result.errors.push('Supabase is not configured in environment.');
      return result;
    }

    try {
      // 1. Read accounts from localStorage
      const savedAccountsRaw = localStorage.getItem('tradesync_mt5_accounts');
      const localAccounts: MT5Account[] = savedAccountsRaw ? JSON.parse(savedAccountsRaw) : [];

      for (const acc of localAccounts) {
        result.errors.push(
          `Account #${acc.accountNumber}: Direct browser insertion into mt5_accounts is disabled. Register Demo MT5 accounts via /api/v1/bridge/accounts/register so server-side Demo validation and terminal tokens are provisioned.`
        );
      }

      // 2. Read trades from localStorage (direct browser writes disabled)
      const savedTradesRaw = localStorage.getItem('tradesync_trades');
      const localTrades: Trade[] = savedTradesRaw ? JSON.parse(savedTradesRaw) : [];

      for (const tr of localTrades) {
        result.errors.push(
          `Trade #${tr.ticket}: Direct browser insertion into trades is disabled. Register Demo MT5 accounts via /api/v1/bridge/accounts/register so trades sync through the authenticated MT5 bridge.`
        );
      }

      return result;
    } catch (err: any) {
      result.errors.push(`Migration exception: ${err.message}`);
      return result;
    }
  },

  // ==========================================
  // Connection & Schema Verification
  // ==========================================
  async checkConnectionAndTables(): Promise<{
    configured: boolean;
    authOk: boolean;
    tables: {
      profiles: boolean;
      mt5_accounts: boolean;
      trades: boolean;
      mentor_assignments: boolean;
    };
    error?: string;
  }> {
    if (!isSupabaseConfigured()) {
      return {
        configured: false,
        authOk: false,
        tables: { profiles: false, mt5_accounts: false, trades: false, mentor_assignments: false },
        error: 'Supabase URL or Publishable Key is not configured',
      };
    }

    try {
      const { error: sessionError } = await supabase.auth.getSession();
      const authOk = !sessionError;

      const res = await fetch('/api/supabase/verify');
      if (!res.ok) {
        return {
          configured: true,
          authOk,
          tables: { profiles: false, mt5_accounts: false, trades: false, mentor_assignments: false },
          error: `Verification endpoint returned HTTP ${res.status}`,
        };
      }

      const json: any = await res.json();
      return {
        configured: Boolean(json?.configured ?? true),
        authOk: Boolean(json?.authentication?.ok ?? authOk),
        tables: {
          profiles: Boolean(json?.tables?.profiles?.exists),
          mt5_accounts: Boolean(json?.tables?.mt5_accounts?.exists),
          trades: Boolean(json?.tables?.trades?.exists),
          mentor_assignments: Boolean(json?.tables?.mentor_assignments?.exists),
        },
        error: json?.error,
      };
    } catch (err: any) {
      return {
        configured: true,
        authOk: false,
        tables: { profiles: false, mt5_accounts: false, trades: false, mentor_assignments: false },
        error: err.message,
      };
    }
  },
};
