import crypto from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { OrderType, MappingExecutionStatus, TradeMapping, SyncLog } from '../types/index.ts';
import { BALANCE_PAUSE_THRESHOLD_USD, BALANCE_RESUME_THRESHOLD_USD } from '../config/policy.ts';
import { isMissingRelationError, sanitizeAuditText } from './billingService.ts';
import { RiskEngine } from './riskEngine.ts';
import { sanitizeTradeNotesForStudent } from './studentPrivacy.ts';

function isMissingSchemaColumnError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  return err?.code === '42703' || msg.includes('column') && msg.includes('does not exist') || msg.includes('schema cache');
}

export interface VerifiedSymbolSpec {
  minLot: number;
  maxLot: number;
  lotStep: number;
  contractSize?: number;
  digits?: number;
  verifiedAt?: string;
}

export interface RegisteredTerminal {
  tokenHash: string;
  rawTokenPrefix: string;
  accountId: string;
  userId: string;
  accountRole: 'parent' | 'child';
  accountNumber: string;
  brokerServer: string;
  brokerName: string;
  tradingSymbol?: string | null;
  symbolVerified?: boolean;
  previousSymbolVerified?: boolean;
  symbolVerifiedAt?: string | null;
  lastSeenAt: string;
  pingMs: number;
  status: 'connected' | 'disconnected';
  previousConnectionStatus?: string;
  isDurableDb?: boolean;
}

export interface TerminalHeartbeatTelemetry {
  balance?: number;
  equity?: number;
  margin?: number;
  freeMargin?: number;
  pingMs?: number;
  autoTradingEnabled?: boolean;
  currency?: string;
  leverage?: number;
  verifiedSymbolSpecs?: Record<string, VerifiedSymbolSpec>;
  symbolSpecsExplicitlyEmpty?: boolean;
}

export interface AuthenticateTerminalOptions {
  touchDb?: 'always' | 'throttled' | 'never';
  throttleMs?: number;
  telemetry?: TerminalHeartbeatTelemetry;
}

export type BridgeInstructionAction = 'OPEN' | 'CLOSE' | 'MODIFY';

export interface BridgeInstruction {
  instructionId: string;
  idempotencyKey: string;
  action: BridgeInstructionAction;
  childAccountId: string;
  parentAccountId: string;
  parentTicket: number | string;
  childTicket?: number | string;
  symbol: string;
  orderType: OrderType;
  lots: number;
  parentLots?: number;
  openPrice?: number;
  sl?: number;
  tp?: number;
  hasSL?: boolean;
  hasTP?: boolean;
  hasSl?: boolean;
  hasTp?: boolean;
  magicNumber: number | string;
  comment: string;
  slippageMaxPips?: number;
  activationEpoch?: number;
  parentEventTimestamp?: string;
  createdAt: string;
  status: 'QUEUED' | 'IN_FLIGHT' | 'COMPLETED' | 'FAILED';
  leaseExpiresAt?: number;
  retryCount: number;
}

export interface ExecutionAckPayload {
  instructionId: string;
  status: MappingExecutionStatus;
  childTicket?: number | string;
  fillPrice?: number;
  executedLots?: number;
  realizedProfit?: number;
  commission?: number;
  swap?: number;
  closePrice?: number;
  brokerErrorCode?: number;
  brokerErrorMessage?: string;
  executionLatencyMs?: number;
}

/**
 * Durable Serverless Bridge Store
 * Authoritative source of truth is Supabase PostgreSQL (tables: mt5_accounts, bridge_instructions, trade_mappings, bridge_sync_logs).
 * Ephemeral memory maps are used only as a short-lived L1 cache within the current request process.
 * No hardcoded demo tokens or simulated account connections are pre-seeded.
 */
export class BridgeStore {
  private static instance: BridgeStore;

  // L1 execution cache (ephemeral per-lambda instance)
  private terminalsByHash = new Map<string, RegisteredTerminal>();
  private accountToHash = new Map<string, string>();
  private lastSyncWriteByAccountId = new Map<string, number>();
  private instructions = new Map<string, BridgeInstruction>();
  private idempotencyIndex = new Map<string, string>();
  private tradeMappings = new Map<string, TradeMapping>();
  private processedChildDealKeys = new Set<string>();

  private constructor() {
    // No mock or hardcoded demo terminals pre-seeded.
    // Terminals must authentically exist in public.mt5_accounts.
  }

  public static getInstance(): BridgeStore {
    if (!BridgeStore.instance) {
      BridgeStore.instance = new BridgeStore();
    }
    return BridgeStore.instance;
  }

  public static hashToken(token: string): string {
    return crypto.createHash('sha256').update(token.trim()).digest('hex');
  }

  public static generateSecureToken(prefix: string = 'ts_live'): string {
    const randomHex = crypto.randomBytes(24).toString('hex');
    return `${prefix}_${randomHex}`;
  }

  /**
   * Register or re-provision an MT5 terminal token in database
   */
  public async registerTerminal(
    token: string,
    account: {
      accountId: string;
      userId: string;
      accountRole: 'parent' | 'child';
      accountNumber: string;
      brokerServer: string;
      brokerName: string;
    },
    supabaseClient?: SupabaseClient
  ): Promise<RegisteredTerminal> {
    const hash = BridgeStore.hashToken(token);
    const prefix = token.substring(0, 12) + '...';

    let isDurable = false;

    // Persist to Supabase mt5_accounts if client is available
    if (supabaseClient) {
      try {
        const { error } = await supabaseClient
          .from('mt5_accounts')
          .update({
            terminal_token_hash: hash,
            terminal_token_prefix: prefix,
            terminal_token_created_at: new Date().toISOString(),
            connection_status: 'disconnected', // Initially disconnected until genuine EA connects
          })
          .eq('id', account.accountId);

        if (!error) {
          isDurable = true;
        } else {
          console.warn('[BridgeStore] Supabase token persistence error:', error.message);
        }
      } catch (err: any) {
        console.warn('[BridgeStore] Supabase token write exception:', err.message);
      }
    }

    const reg: RegisteredTerminal = {
      tokenHash: hash,
      rawTokenPrefix: prefix,
      accountId: account.accountId,
      userId: account.userId,
      accountRole: account.accountRole,
      accountNumber: account.accountNumber,
      brokerServer: account.brokerServer,
      brokerName: account.brokerName,
      lastSeenAt: new Date().toISOString(),
      pingMs: 15,
      status: 'disconnected',
      isDurableDb: isDurable,
    };

    this.terminalsByHash.set(hash, reg);
    this.accountToHash.set(account.accountId, hash);
    return reg;
  }

  /**
   * Authenticate incoming request via terminal token
   * Queries Supabase public.mt5_accounts by SHA-256 hash.
   * Flips connection_status to 'connected' and updates last_sync in database upon genuine authentication.
   */
  public async authenticateTerminal(
    token?: string,
    supabaseClient?: SupabaseClient,
    options?: AuthenticateTerminalOptions
  ): Promise<RegisteredTerminal | null> {
    if (!token) return null;
    const hash = BridgeStore.hashToken(token);

    // 1. Direct query against Supabase PostgreSQL
    if (supabaseClient) {
      try {
        const extendedCols =
          'id, user_id, account_role, account_type, account_number, broker_server, broker_name, broker_id, trading_symbol, symbol_verified, connection_status, last_sync, error_message, ping_ms, verified_balance, verified_equity, balance_verified_at, verified_symbol_specs';
        const baseCols =
          'id, user_id, account_role, account_type, account_number, broker_server, broker_name, connection_status, last_sync, error_message, ping_ms';

        let { data: acc, error } = await supabaseClient
          .from('mt5_accounts')
          .select(extendedCols)
          .eq('terminal_token_hash', hash)
          .maybeSingle();

        if (error && isMissingSchemaColumnError(error)) {
          const fallbackRes = await supabaseClient
            .from('mt5_accounts')
            .select(baseCols)
            .eq('terminal_token_hash', hash)
            .maybeSingle();
          acc = fallbackRes.data as any;
          error = fallbackRes.error;
        }

        if (error) {
          console.error('[BridgeStore] Supabase terminal token query error:', error.message);
          return null;
        }

        if (acc) {
          if (acc.account_type !== 'demo') {
            console.warn(
              `[BridgeStore] Terminal rejected by Demo-only safeguard: account ${acc.id} (#${acc.account_number}) has account_type=${String(acc.account_type)}.`
            );
            this.terminalsByHash.delete(hash);
            this.accountToHash.delete(acc.id);
            return null;
          }

          // Verify user profile is active and not suspended
          const { data: profile, error: profErr } = await supabaseClient
            .from('profiles')
            .select('id, status, role')
            .eq('id', acc.user_id)
            .maybeSingle();

          if (profErr) {
            console.error('[BridgeStore] Supabase profile verification error:', profErr.message);
            return null;
          }

          if (profile && profile.status !== 'active') {
            console.warn(`[BridgeStore] Terminal rejected: owner user ${acc.user_id} is ${profile.status}.`);
            this.terminalsByHash.delete(hash);
            return null;
          }

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const touchDbMode = options?.touchDb || 'always';
          const throttleMs = options?.throttleMs ?? 15_000;
          const telemetry = options?.telemetry;
          const telemetryFields: Record<string, any> = {};
          const verifiedTelemetryFields: Record<string, any> = {};

          if (telemetry) {
            let balanceOrEquityVerified = false;
            if (typeof telemetry.balance === 'number' && Number.isFinite(telemetry.balance) && telemetry.balance >= 0) {
              telemetryFields.balance = telemetry.balance;
              verifiedTelemetryFields.verified_balance = telemetry.balance;
              balanceOrEquityVerified = true;
            }
            if (typeof telemetry.equity === 'number' && Number.isFinite(telemetry.equity) && telemetry.equity >= 0) {
              telemetryFields.equity = telemetry.equity;
              verifiedTelemetryFields.verified_equity = telemetry.equity;
              balanceOrEquityVerified = true;
            }
            if (balanceOrEquityVerified) {
              verifiedTelemetryFields.balance_verified_at = nowIso;
            }
            if (typeof telemetry.margin === 'number' && Number.isFinite(telemetry.margin)) {
              telemetryFields.margin = telemetry.margin;
            }
            if (typeof telemetry.freeMargin === 'number' && Number.isFinite(telemetry.freeMargin)) {
              telemetryFields.free_margin = telemetry.freeMargin;
            }
            if (typeof telemetry.pingMs === 'number' && Number.isFinite(telemetry.pingMs) && telemetry.pingMs >= 0) {
              telemetryFields.ping_ms = Math.round(telemetry.pingMs);
            }
            if (typeof telemetry.autoTradingEnabled === 'boolean') {
              telemetryFields.auto_trading_enabled = telemetry.autoTradingEnabled;
            }
            if (typeof telemetry.currency === 'string' && telemetry.currency.trim()) {
              telemetryFields.currency = telemetry.currency.trim().toUpperCase();
            }
            if (typeof telemetry.leverage === 'number' && Number.isFinite(telemetry.leverage) && telemetry.leverage > 0) {
              telemetryFields.leverage = Math.round(telemetry.leverage);
            }
            if (telemetry.symbolSpecsExplicitlyEmpty) {
              verifiedTelemetryFields.verified_symbol_specs = null;
              verifiedTelemetryFields.symbol_verified = false;
            } else if (telemetry.verifiedSymbolSpecs) {
              if (Object.keys(telemetry.verifiedSymbolSpecs).length === 0) {
                verifiedTelemetryFields.verified_symbol_specs = null;
                verifiedTelemetryFields.symbol_verified = false;
              } else {
                const existingSpecs =
                  (acc as any).verified_symbol_specs && typeof (acc as any).verified_symbol_specs === 'object'
                    ? { ...(acc as any).verified_symbol_specs }
                    : {};
                for (const [sym, spec] of Object.entries(telemetry.verifiedSymbolSpecs)) {
                  existingSpecs[sym] = {
                    ...spec,
                    verifiedAt: nowIso,
                  };
                }
                verifiedTelemetryFields.verified_symbol_specs = existingSpecs;

                // Only mark symbol_verified = true when the EA heartbeat itself reports valid broker
                // symbolSpecs for the exact registered trading_symbol. Never infer or mark verified without EA proof.
                const registeredSym = typeof (acc as any).trading_symbol === 'string' ? (acc as any).trading_symbol.trim() : '';
                const hasExactEaSpec = Boolean(
                  registeredSym &&
                    Object.prototype.hasOwnProperty.call(telemetry.verifiedSymbolSpecs, registeredSym) &&
                    RiskEngine.extractValidBrokerLimits(telemetry.verifiedSymbolSpecs[registeredSym])
                );
                verifiedTelemetryFields.symbol_verified = hasExactEaSpec;
              }
            }
          }

          const hasTelemetry =
            Object.keys(telemetryFields).length > 0 || Object.keys(verifiedTelemetryFields).length > 0;
          const dbLastSyncMs = acc.last_sync ? Date.parse(acc.last_sync) : NaN;
          const memLastSyncMs = this.lastSyncWriteByAccountId.get(acc.id) ?? 0;
          const latestSyncMs = Math.max(Number.isFinite(dbLastSyncMs) ? dbLastSyncMs : 0, memLastSyncMs);
          const isStaleWriteNeeded =
            acc.connection_status !== 'connected' ||
            acc.error_message != null ||
            latestSyncMs === 0 ||
            nowMs - latestSyncMs >= throttleMs;

          const shouldWriteDb =
            touchDbMode === 'always' ||
            (touchDbMode === 'throttled' && (isStaleWriteNeeded || hasTelemetry));

          if (shouldWriteDb) {
            const baseUpdate = {
              connection_status: 'connected',
              last_sync: nowIso,
              error_message: null,
              ...telemetryFields,
            };
            let { error: statusUpdateErr } = await supabaseClient
              .from('mt5_accounts')
              .update({
                ...baseUpdate,
                ...verifiedTelemetryFields,
              })
              .eq('id', acc.id);

            if (statusUpdateErr && isMissingSchemaColumnError(statusUpdateErr)) {
              const retryRes = await supabaseClient
                .from('mt5_accounts')
                .update(baseUpdate)
                .eq('id', acc.id);
              statusUpdateErr = retryRes.error;
            }

            if (statusUpdateErr) {
              console.warn('[BridgeStore] Failed to update terminal connection_status:', statusUpdateErr.message);
            } else {
              this.lastSyncWriteByAccountId.set(acc.id, nowMs);
            }
          }

          const registeredSym = typeof (acc as any).trading_symbol === 'string' ? (acc as any).trading_symbol.trim() : '';
          const effectiveSpecs =
            Object.prototype.hasOwnProperty.call(verifiedTelemetryFields, 'verified_symbol_specs')
              ? verifiedTelemetryFields.verified_symbol_specs
              : (acc as any).verified_symbol_specs;
          const activeSpec =
            effectiveSpecs && typeof effectiveSpecs === 'object' && registeredSym
              ? effectiveSpecs[registeredSym]
              : undefined;
          const specVerifiedAt =
            activeSpec && typeof activeSpec.verifiedAt === 'string' ? activeSpec.verifiedAt : null;
          const effectiveSymbolVerified =
            typeof verifiedTelemetryFields.symbol_verified === 'boolean'
              ? verifiedTelemetryFields.symbol_verified
              : Boolean((acc as any).symbol_verified) &&
                (!RiskEngine.isGoldSymbol(registeredSym) || RiskEngine.isSymbolSpecFresh(activeSpec, nowMs).fresh);

          const registered: RegisteredTerminal = {
            tokenHash: hash,
            rawTokenPrefix: token.substring(0, 12) + '...',
            accountId: acc.id,
            userId: acc.user_id,
            accountRole: acc.account_role === 'parent' ? 'parent' : 'child',
            accountNumber: acc.account_number,
            brokerServer: acc.broker_server,
            brokerName: acc.broker_name || 'MetaTrader 5',
            tradingSymbol: (acc as any).trading_symbol ?? null,
            symbolVerified: effectiveSymbolVerified,
            previousSymbolVerified: Boolean((acc as any).symbol_verified),
            symbolVerifiedAt: effectiveSymbolVerified ? specVerifiedAt : null,
            lastSeenAt: nowIso,
            pingMs: typeof telemetryFields.ping_ms === 'number' ? telemetryFields.ping_ms : (Number(acc.ping_ms) || 12),
            status: 'connected',
            previousConnectionStatus: acc.connection_status || 'disconnected',
            isDurableDb: true,
          };

          this.terminalsByHash.set(hash, registered);
          this.accountToHash.set(acc.id, hash);
          return registered;
        }

        // Database is authoritative: evict any stale cached token and reject
        this.terminalsByHash.delete(hash);
        return null;
      } catch (err: any) {
        console.error('[BridgeStore] Supabase terminal token query exception:', err.message);
        return null;
      }
    }

    // 2. Ephemeral cache check (strictly when no Supabase client is passed in unit tests)
    const cached = this.terminalsByHash.get(hash);
    if (cached) {
      const prevStatus = cached.status;
      cached.lastSeenAt = new Date().toISOString();
      cached.status = 'connected';
      cached.previousConnectionStatus = prevStatus;
      return cached;
    }

    return null;
  }

  public getTerminalByAccountId(accountId: string): RegisteredTerminal | null {
    const hash = this.accountToHash.get(accountId);
    if (!hash) return null;
    return this.terminalsByHash.get(hash) || null;
  }

  /**
   * Create or retrieve existing instruction using durable database + idempotency
   */
  public async queueInstruction(
    params: Omit<BridgeInstruction, 'instructionId' | 'createdAt' | 'status' | 'retryCount'>,
    supabaseClient?: SupabaseClient
  ): Promise<{ instruction: BridgeInstruction; isDuplicate: boolean }> {
    // 1. Authoritative check on Supabase for idempotency_key
    if (supabaseClient) {
      try {
        const { data: dbExisting, error: lookupErr } = await supabaseClient
          .from('bridge_instructions')
          .select('*')
          .eq('idempotency_key', params.idempotencyKey)
          .maybeSingle();

        if (lookupErr) {
          console.error('[BridgeStore] Supabase idempotency check error:', lookupErr.message);
          throw new Error(`Database idempotency check failed: ${lookupErr.message}`);
        }

        if (dbExisting) {
          const hasSL = dbExisting.sl != null && dbExisting.sl !== '';
          const hasTP = dbExisting.tp != null && dbExisting.tp !== '';
          const mapped: BridgeInstruction = {
            instructionId: dbExisting.id,
            idempotencyKey: dbExisting.idempotency_key,
            action: dbExisting.action,
            childAccountId: dbExisting.child_account_id,
            parentAccountId: dbExisting.parent_account_id,
            parentTicket: String(dbExisting.parent_ticket),
            childTicket: dbExisting.child_ticket != null ? String(dbExisting.child_ticket) : undefined,
            symbol: dbExisting.symbol,
            orderType: dbExisting.order_type,
            lots: Number(dbExisting.lots),
            openPrice: dbExisting.open_price != null && dbExisting.open_price !== '' ? Number(dbExisting.open_price) : undefined,
            sl: hasSL ? Number(dbExisting.sl) : undefined,
            tp: hasTP ? Number(dbExisting.tp) : undefined,
            hasSL,
            hasTP,
            hasSl: hasSL,
            hasTp: hasTP,
            magicNumber: dbExisting.magic_number != null ? String(dbExisting.magic_number) : '888999',
            comment: dbExisting.comment || '',
            createdAt: dbExisting.created_at,
            status: dbExisting.status,
            retryCount: Number(dbExisting.retry_count) || 0,
          };

          if (params.action === 'OPEN') {
            const { data: existingMap, error: mapFindErr } = await supabaseClient
              .from('trade_mappings')
              .select('id')
              .eq('parent_trade_ticket', String(params.parentTicket))
              .eq('child_account_id', params.childAccountId)
              .maybeSingle();

            if (!mapFindErr && !existingMap) {
              const { error: repairErr } = await supabaseClient.from('trade_mappings').insert({
                id: `map_${dbExisting.id}`,
                parent_trade_ticket: String(params.parentTicket),
                child_trade_ticket: dbExisting.child_ticket != null ? String(dbExisting.child_ticket) : null,
                parent_account_id: params.parentAccountId,
                child_account_id: params.childAccountId,
                symbol: params.symbol,
                order_type: params.orderType,
                parent_lots: params.lots,
                child_lots: params.lots,
                status: 'PENDING',
                retry_count: 0,
              });
              if (repairErr && repairErr.code !== '23505') {
                throw new Error(`Failed to recover missing trade_mappings row: ${repairErr.message}`);
              }
            }
          }

          this.instructions.set(mapped.instructionId, mapped);
          this.idempotencyIndex.set(params.idempotencyKey, mapped.instructionId);
          return { instruction: mapped, isDuplicate: true };
        }
      } catch (err: any) {
        console.error('[BridgeStore] Supabase idempotency check exception:', err.message);
        throw err;
      }
    } else {
      // 2. L1 cache idempotency check (strictly when no Supabase client is provided)
      const existingId = this.idempotencyIndex.get(params.idempotencyKey);
      if (existingId) {
        const existing = this.instructions.get(existingId);
        if (existing) {
          return { instruction: existing, isDuplicate: true };
        }
      }
    }

    const instructionId = `inst_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const hasSL = params.hasSL !== undefined ? params.hasSL : (params.sl != null && (params.sl as any) !== '');
    const hasTP = params.hasTP !== undefined ? params.hasTP : (params.tp != null && (params.tp as any) !== '');
    const instruction: BridgeInstruction = {
      ...params,
      parentTicket: String(params.parentTicket),
      childTicket: params.childTicket != null ? String(params.childTicket) : undefined,
      magicNumber: params.magicNumber != null ? String(params.magicNumber) : '888999',
      sl: hasSL ? Number(params.sl) : undefined,
      tp: hasTP ? Number(params.tp) : undefined,
      hasSL,
      hasTP,
      hasSl: hasSL,
      hasTp: hasTP,
      instructionId,
      createdAt: new Date().toISOString(),
      status: 'QUEUED',
      retryCount: 0,
    };

    // 3. Write to durable PostgreSQL tables
    if (supabaseClient) {
      try {
        const coreInstructionInsert: Record<string, any> = {
          id: instructionId,
          idempotency_key: params.idempotencyKey,
          action: params.action,
          child_account_id: params.childAccountId,
          parent_account_id: params.parentAccountId,
          parent_ticket: String(params.parentTicket),
          child_ticket: params.childTicket != null ? String(params.childTicket) : null,
          symbol: params.symbol,
          order_type: params.orderType,
          lots: params.lots,
          open_price: params.openPrice != null && (params.openPrice as any) !== '' ? params.openPrice : null,
          sl: params.sl != null && (params.sl as any) !== '' ? params.sl : null,
          tp: params.tp != null && (params.tp as any) !== '' ? params.tp : null,
          magic_number: params.magicNumber != null ? String(params.magicNumber) : '888999',
          comment: params.comment,
          status: 'QUEUED',
          retry_count: 0,
        };
        const extInstructionInsert: Record<string, any> = {
          ...coreInstructionInsert,
          ...(params.activationEpoch != null ? { activation_epoch: params.activationEpoch } : {}),
          ...(params.parentEventTimestamp ? { parent_event_timestamp: params.parentEventTimestamp } : {}),
        };

        let { error: insErr } = await supabaseClient.from('bridge_instructions').insert(extInstructionInsert);
        if (insErr && isMissingSchemaColumnError(insErr)) {
          const fallbackIns = await supabaseClient.from('bridge_instructions').insert(coreInstructionInsert);
          insErr = fallbackIns.error;
        }

        if (insErr) {
          // If unique constraint race condition hit, retrieve existing
          if (insErr.code === '23505') {
            const { data: raceExisting } = await supabaseClient
              .from('bridge_instructions')
              .select('*')
              .eq('idempotency_key', params.idempotencyKey)
              .maybeSingle();

            if (raceExisting) {
              const raceHasSL = raceExisting.sl != null && raceExisting.sl !== '';
              const raceHasTP = raceExisting.tp != null && raceExisting.tp !== '';
              const mapped: BridgeInstruction = {
                instructionId: raceExisting.id,
                idempotencyKey: raceExisting.idempotency_key,
                action: raceExisting.action,
                childAccountId: raceExisting.child_account_id,
                parentAccountId: raceExisting.parent_account_id,
                parentTicket: String(raceExisting.parent_ticket),
                childTicket: raceExisting.child_ticket != null ? String(raceExisting.child_ticket) : undefined,
                symbol: raceExisting.symbol,
                orderType: raceExisting.order_type,
                lots: Number(raceExisting.lots),
                openPrice: raceExisting.open_price != null && raceExisting.open_price !== '' ? Number(raceExisting.open_price) : undefined,
                sl: raceHasSL ? Number(raceExisting.sl) : undefined,
                tp: raceHasTP ? Number(raceExisting.tp) : undefined,
                hasSL: raceHasSL,
                hasTP: raceHasTP,
                hasSl: raceHasSL,
                hasTp: raceHasTP,
                magicNumber: raceExisting.magic_number != null ? String(raceExisting.magic_number) : '888999',
                comment: raceExisting.comment || '',
                activationEpoch: raceExisting.activation_epoch != null ? Number(raceExisting.activation_epoch) : undefined,
                parentEventTimestamp: raceExisting.parent_event_timestamp || undefined,
                createdAt: raceExisting.created_at,
                status: raceExisting.status,
                retryCount: Number(raceExisting.retry_count) || 0,
              };
              return { instruction: mapped, isDuplicate: true };
            }
          }
          console.error('[BridgeStore] bridge_instructions insert error:', insErr.message);
          throw new Error(`Failed to persist instruction: ${insErr.message}`);
        }

        if (params.action === 'OPEN') {
          const parentTicketStr = String(params.parentTicket);
          const effectiveParentLots = params.parentLots != null && Number.isFinite(Number(params.parentLots)) ? Number(params.parentLots) : params.lots;
          const { data: existingMap, error: mapLookupErr } = await supabaseClient
            .from('trade_mappings')
            .select('id')
            .eq('parent_trade_ticket', parentTicketStr)
            .eq('child_account_id', params.childAccountId)
            .maybeSingle();

          if (mapLookupErr) {
            try {
              const instTbl: any = supabaseClient.from('bridge_instructions');
              if (typeof instTbl?.delete === 'function') {
                await instTbl.delete().eq('id', instructionId);
              }
            } catch (_) {}
            throw new Error(`Failed to verify existing trade mapping: ${mapLookupErr.message}`);
          }

          const coreMapUpdate = {
            parent_account_id: params.parentAccountId,
            symbol: params.symbol,
            order_type: params.orderType,
            parent_lots: effectiveParentLots,
            child_lots: params.lots,
            status: 'PENDING',
            retry_count: 0,
            updated_at: new Date().toISOString(),
          };
          const extMapFields = {
            child_remaining_lots: params.lots,
            partial_close_count: 0,
            ...(params.activationEpoch != null ? { activation_epoch: params.activationEpoch } : {}),
            ...(params.parentEventTimestamp ? { parent_event_timestamp: params.parentEventTimestamp } : {}),
          };

          let mapErr: any = null;
          if (existingMap?.id) {
            let updRes = await supabaseClient
              .from('trade_mappings')
              .update({ ...coreMapUpdate, ...extMapFields })
              .eq('id', existingMap.id);
            if (updRes.error && isMissingSchemaColumnError(updRes.error)) {
              updRes = await supabaseClient
                .from('trade_mappings')
                .update(coreMapUpdate)
                .eq('id', existingMap.id);
            }
            mapErr = updRes.error;
          } else {
            const coreMapInsert = {
              id: `map_${instructionId}`,
              parent_trade_ticket: parentTicketStr,
              child_trade_ticket: null,
              parent_account_id: params.parentAccountId,
              child_account_id: params.childAccountId,
              symbol: params.symbol,
              order_type: params.orderType,
              parent_lots: effectiveParentLots,
              child_lots: params.lots,
              status: 'PENDING',
              retry_count: 0,
            };
            let insMapRes = await supabaseClient.from('trade_mappings').insert({
              ...coreMapInsert,
              ...extMapFields,
            });
            if (insMapRes.error && isMissingSchemaColumnError(insMapRes.error)) {
              insMapRes = await supabaseClient.from('trade_mappings').insert(coreMapInsert);
            }
            if (insMapRes.error?.code === '23505') {
              let conflictUpd = await supabaseClient
                .from('trade_mappings')
                .update({ ...coreMapUpdate, ...extMapFields })
                .eq('parent_trade_ticket', parentTicketStr)
                .eq('child_account_id', params.childAccountId);
              if (conflictUpd.error && isMissingSchemaColumnError(conflictUpd.error)) {
                conflictUpd = await supabaseClient
                  .from('trade_mappings')
                  .update(coreMapUpdate)
                  .eq('parent_trade_ticket', parentTicketStr)
                  .eq('child_account_id', params.childAccountId);
              }
              mapErr = conflictUpd.error;
            } else {
              mapErr = insMapRes.error;
            }
          }

          if (mapErr) {
            console.error('[BridgeStore] trade_mappings persistence error:', mapErr.message);
            try {
              const instTbl: any = supabaseClient.from('bridge_instructions');
              if (typeof instTbl?.delete === 'function') {
                await instTbl.delete().eq('id', instructionId);
              }
            } catch (_) {}
            throw new Error(`Failed to persist trade mapping: ${mapErr.message}`);
          }
        }
      } catch (dbErr: any) {
        console.error('[BridgeStore] Supabase bridge persistence exception:', dbErr.message);
        throw dbErr;
      }
    }

    // Cache in local process
    this.instructions.set(instructionId, instruction);
    this.idempotencyIndex.set(params.idempotencyKey, instructionId);

    if (params.action === 'OPEN') {
      const mappingKey = `${params.parentTicket}_${params.childAccountId}`;
      this.tradeMappings.set(mappingKey, {
        id: `map_${instructionId}`,
        parentTradeTicket: params.parentTicket,
        childTradeTicket: 0,
        mentorId: '',
        traderId: '',
        parentAccountId: params.parentAccountId,
        childAccountId: params.childAccountId,
        symbol: params.symbol,
        orderType: params.orderType,
        parentLots: params.lots,
        childLots: params.lots,
        openTime: instruction.createdAt,
        latencyMs: 0,
        status: 'PENDING',
        retryCount: 0,
      });
    }

    await this.addSyncLog({
      eventType: `BRIDGE_${params.action}_QUEUED`,
      level: 'info',
      details: `Instruction ${instructionId} (${params.action} ${params.symbol} ${params.lots} lots) queued for child account ${params.childAccountId}`,
      ticket: params.parentTicket,
    }, supabaseClient);

    return { instruction, isDuplicate: false };
  }

  /**
   * Cancel only QUEUED OPEN instructions for a child/parent assignment.
   * Never touches CLOSE/MODIFY instructions and never generates liquidation orders.
   */
  public async cancelQueuedOpenInstructions(
    supabaseClient: SupabaseClient | undefined,
    params: { childAccountId?: string; parentAccountId?: string; reason?: string }
  ): Promise<number> {
    const reason = params.reason || 'Assignment paused, suspended, or deactivated prior to execution';
    let cancelled = 0;

    for (const inst of this.instructions.values()) {
      if (inst.action !== 'OPEN' || inst.status !== 'QUEUED') continue;
      if (params.childAccountId && inst.childAccountId !== params.childAccountId) continue;
      if (params.parentAccountId && inst.parentAccountId !== params.parentAccountId) continue;
      inst.status = 'FAILED';
      cancelled += 1;
    }

    if (!supabaseClient || typeof (supabaseClient as any).from !== 'function') {
      return cancelled;
    }

    let query = supabaseClient
      .from('bridge_instructions')
      .select('id, child_account_id, parent_ticket')
      .eq('action', 'OPEN')
      .eq('status', 'QUEUED');

    if (params.childAccountId) query = query.eq('child_account_id', params.childAccountId);
    if (params.parentAccountId) query = query.eq('parent_account_id', params.parentAccountId);

    const { data: queuedRows, error: qErr } = await query;
    if (qErr || !Array.isArray(queuedRows) || queuedRows.length === 0) {
      return cancelled;
    }

    let dbCancelled = 0;
    const nowIso = new Date().toISOString();
    for (const row of queuedRows) {
      const { data: updatedRow, error: updErr } = await supabaseClient
        .from('bridge_instructions')
        .update({ status: 'FAILED' })
        .eq('id', row.id)
        .eq('status', 'QUEUED')
        .select('id')
        .maybeSingle();

      if (!updErr && updatedRow?.id) {
        dbCancelled += 1;
        await supabaseClient
          .from('trade_mappings')
          .update({
            status: 'FAILED',
            error_message: reason,
            updated_at: nowIso,
          })
          .eq('child_account_id', row.child_account_id)
          .eq('parent_trade_ticket', String(row.parent_ticket))
          .eq('status', 'PENDING');
      }
    }

    return dbCancelled;
  }

  /**
   * Evaluate $50 pause / $100 resume hysteresis on verified child balance telemetry.
   * Never overrides manual suspension ('suspended'), manual pause ('paused'), or 'inactive'.
   */
  public async evaluateChildBalanceHysteresis(
    supabaseClient: SupabaseClient | undefined,
    childAccountId: string,
    verifiedBalance: number,
    nowIso: string = new Date().toISOString()
  ): Promise<{ pausedCount: number; resumedCount: number; cancelledOpenCount: number }> {
    if (!supabaseClient || typeof (supabaseClient as any).from !== 'function') {
      return { pausedCount: 0, resumedCount: 0, cancelledOpenCount: 0 };
    }
    if (!Number.isFinite(verifiedBalance) || verifiedBalance < 0) {
      return { pausedCount: 0, resumedCount: 0, cancelledOpenCount: 0 };
    }

    const { data: assignments, error } = await supabaseClient
      .from('mentor_assignments')
      .select('id, status, balance_pause_active, activation_epoch, parent_account_id, suspended_at, suspended_by')
      .eq('child_account_id', childAccountId);

    if (error || !Array.isArray(assignments) || assignments.length === 0) {
      return { pausedCount: 0, resumedCount: 0, cancelledOpenCount: 0 };
    }

    let pausedCount = 0;
    let resumedCount = 0;
    let cancelledOpenCount = 0;

    for (const a of assignments) {
      if (verifiedBalance < BALANCE_PAUSE_THRESHOLD_USD) {
        if (!a.balance_pause_active) {
          const { error: pauseErr } = await supabaseClient
            .from('mentor_assignments')
            .update({
              balance_pause_active: true,
              pause_reason: 'LOW_BALANCE_UNDER_50',
              paused_at: nowIso,
            })
            .eq('id', a.id);

          if (!pauseErr) {
            pausedCount += 1;
            cancelledOpenCount += await this.cancelQueuedOpenInstructions(supabaseClient, {
              childAccountId,
              parentAccountId: a.parent_account_id || undefined,
              reason: `Child verified balance $${verifiedBalance.toFixed(2)} fell below $${BALANCE_PAUSE_THRESHOLD_USD} threshold`,
            });
            await this.addSyncLog(
              {
                eventType: 'CHILD_BALANCE_PAUSED',
                level: 'warn',
                details: `Child account ${childAccountId} paused automatically (verified balance $${verifiedBalance.toFixed(2)} < $${BALANCE_PAUSE_THRESHOLD_USD}). Open positions kept intact.`,
              },
              supabaseClient
            );
          }
        }
      } else if (verifiedBalance >= BALANCE_RESUME_THRESHOLD_USD) {
        // Auto-resume ONLY when status is strictly 'active' (never override manual suspended/paused/inactive)
        if (a.balance_pause_active === true && a.status === 'active' && !a.suspended_at && !a.suspended_by) {
          const nextEpoch = (Number(a.activation_epoch) || 1) + 1;
          const { error: resErr } = await supabaseClient
            .from('mentor_assignments')
            .update({
              balance_pause_active: false,
              pause_reason: null,
              resumed_at: nowIso,
              activated_at: nowIso,
              activation_epoch: nextEpoch,
            })
            .eq('id', a.id);

          if (!resErr) {
            resumedCount += 1;
            await this.addSyncLog(
              {
                eventType: 'CHILD_BALANCE_RESUMED',
                level: 'info',
                details: `Child account ${childAccountId} auto-resumed at epoch ${nextEpoch} (verified balance $${verifiedBalance.toFixed(2)} >= $${BALANCE_RESUME_THRESHOLD_USD}).`,
              },
              supabaseClient
            );
          }
        }
      }
    }

    return { pausedCount, resumedCount, cancelledOpenCount };
  }

  /**
   * Poll pending instructions with durable cross-instance lease locking
   */
  public async pollPendingInstructions(
    childAccountId: string,
    limit: number = 20,
    supabaseClient?: SupabaseClient
  ): Promise<BridgeInstruction[]> {
    const now = Date.now();
    const leaseTimeIso = new Date(now + 15000).toISOString();

    // 1. Primary: Authoritative atomic claiming via PostgreSQL RPC (FOR UPDATE SKIP LOCKED)
    if (supabaseClient && typeof (supabaseClient as any).rpc === 'function') {
      try {
        const { data: rpcRows, error: rpcErr } = await supabaseClient.rpc(
          'claim_pending_instructions',
          {
            p_child_account_id: childAccountId,
            p_limit: limit,
            p_lease_seconds: 15,
          }
        );

        if (!rpcErr && Array.isArray(rpcRows)) {
          const rpcInstructions: BridgeInstruction[] = rpcRows.map((r: any) => {
            const hasSL = r.sl != null && r.sl !== '';
            const hasTP = r.tp != null && r.tp !== '';
            const parsedLease = r.lease_expires_at ? new Date(r.lease_expires_at).getTime() : NaN;
            const validLease = !isNaN(parsedLease) && parsedLease > 0 ? parsedLease : now + 15000;

            return {
              instructionId: r.id,
              idempotencyKey: r.idempotency_key,
              action: r.action,
              childAccountId: r.child_account_id,
              parentAccountId: r.parent_account_id,
              parentTicket: String(r.parent_ticket),
              childTicket: r.child_ticket != null ? String(r.child_ticket) : undefined,
              symbol: r.symbol,
              orderType: r.order_type,
              lots: Number(r.lots),
              openPrice: r.open_price != null && r.open_price !== '' ? Number(r.open_price) : undefined,
              sl: hasSL ? Number(r.sl) : undefined,
              tp: hasTP ? Number(r.tp) : undefined,
              hasSL,
              hasTP,
              hasSl: hasSL,
              hasTp: hasTP,
              slippageMaxPips: this.instructions.get(r.id)?.slippageMaxPips,
              magicNumber: r.magic_number != null ? String(r.magic_number) : '888999',
              comment: r.comment || '',
              activationEpoch: r.activation_epoch != null ? Number(r.activation_epoch) : undefined,
              parentEventTimestamp: r.parent_event_timestamp || undefined,
              createdAt: r.created_at,
              status: 'IN_FLIGHT',
              leaseExpiresAt: validLease,
              retryCount: Number(r.retry_count) || 0,
            };
          });
          await this.attachSlippageToInstructions(childAccountId, rpcInstructions, supabaseClient);
          return rpcInstructions;
        } else if (rpcErr) {
          console.warn('[BridgeStore] claim_pending_instructions RPC notice:', rpcErr.message);
        }
      } catch (err: any) {
        console.warn('[BridgeStore] claim_pending_instructions RPC exception:', err.message);
      }
    }

    // 2. Secondary: Atomic conditional update fallback (prevents race condition across serverless instances)
    if (supabaseClient && typeof (supabaseClient as any).from === 'function') {
      const nowIso = new Date(now).toISOString();
      const { data: candidateRows, error: candErr } = await supabaseClient
        .from('bridge_instructions')
        .select('*')
        .eq('child_account_id', childAccountId)
        .or(`status.eq.QUEUED,and(status.eq.IN_FLIGHT,lease_expires_at.lt.${nowIso})`)
        .order('created_at', { ascending: true })
        .limit(limit);

      if (candErr) {
        console.error('[BridgeStore] bridge_instructions poll query error:', candErr.message);
        throw new Error(`Failed to query pending instructions: ${candErr.message}`);
      }

      if (candidateRows && candidateRows.length > 0) {
        // Load assignments for this child so secondary fallback mirrors claim_pending_instructions gating for OPEN
        const { data: childAssignments } = await supabaseClient
          .from('mentor_assignments')
          .select('parent_account_id, status, balance_pause_active, activated_at, activation_epoch')
          .eq('child_account_id', childAccountId);
        const assignByParent = new Map<string, any>();
        for (const a of childAssignments || []) {
          if (a?.parent_account_id) {
            assignByParent.set(a.parent_account_id, a);
          }
        }

        const deliverableInstructions: BridgeInstruction[] = [];

        for (const cand of candidateRows) {
          const currentRetries = Number(cand.retry_count) || 0;
          const isExpiredLease = cand.status === 'IN_FLIGHT';

          // Fail/cancel blocked or pre-activation QUEUED OPEN instructions (CLOSE/MODIFY always allowed)
          if (cand.action === 'OPEN' && cand.status === 'QUEUED') {
            const assign = assignByParent.get(cand.parent_account_id);
            const eventTimeStr = cand.parent_event_timestamp || cand.created_at;
            const eventTimeMs = eventTimeStr ? Date.parse(eventTimeStr) : NaN;
            const activatedAtMs = assign?.activated_at ? Date.parse(assign.activated_at) : NaN;
            const isPreActivationEpoch =
              assign?.activation_epoch != null &&
              cand.activation_epoch != null &&
              Number(cand.activation_epoch) < Number(assign.activation_epoch);
            const isPreActivationTime =
              Number.isFinite(activatedAtMs) && Number.isFinite(eventTimeMs) && eventTimeMs < activatedAtMs;

            const openBlocked =
              !assign ||
              assign.status !== 'active' ||
              assign.balance_pause_active === true ||
              isPreActivationEpoch ||
              isPreActivationTime;

            if (openBlocked) {
              await supabaseClient
                .from('bridge_instructions')
                .update({ status: 'FAILED' })
                .eq('id', cand.id)
                .eq('status', 'QUEUED');

              await supabaseClient
                .from('trade_mappings')
                .update({
                  status: 'FAILED',
                  error_message:
                    assign?.balance_pause_active
                      ? 'Cancelled: child account paused due to low verified balance'
                      : isPreActivationEpoch || isPreActivationTime
                      ? 'Cancelled: instruction predates assignment activation boundary'
                      : 'Cancelled: assignment inactive, paused, or suspended before execution',
                  updated_at: nowIso,
                })
                .eq('child_account_id', childAccountId)
                .eq('parent_trade_ticket', String(cand.parent_ticket))
                .eq('status', 'PENDING');
              continue;
            }
          }

          // Retry limit check (5 max attempts)
          if (isExpiredLease && currentRetries >= 5) {
            await supabaseClient
              .from('bridge_instructions')
              .update({ status: 'FAILED' })
              .eq('id', cand.id)
              .eq('status', 'IN_FLIGHT');

            await supabaseClient
              .from('trade_mappings')
              .update({
                status: 'FAILED',
                error_message: 'Max retries (5) exceeded without broker ACK',
                updated_at: new Date().toISOString(),
              })
              .eq('child_account_id', childAccountId)
              .eq('parent_trade_ticket', String(cand.parent_ticket))
              .eq('status', 'PENDING');

            await this.addSyncLog(
              {
                eventType: 'INSTRUCTION_MAX_RETRIES_EXCEEDED',
                level: 'error',
                details: `Instruction ${cand.id} exceeded 5 retries without receiver ACK. Marked as FAILED.`,
                ticket: cand.parent_ticket != null ? String(cand.parent_ticket) : undefined,
              },
              supabaseClient
            );
            continue;
          }

          const nextRetryCount = isExpiredLease ? currentRetries + 1 : currentRetries;

          // Atomic conditional claim:
          // - For QUEUED: status must still be 'QUEUED'
          // - For expired IN_FLIGHT: status must still be 'IN_FLIGHT' AND lease_expires_at still < nowIso (and retry_count unchanged)
          let claimQuery = supabaseClient
            .from('bridge_instructions')
            .update({
              status: 'IN_FLIGHT',
              lease_expires_at: leaseTimeIso,
              retry_count: nextRetryCount,
            })
            .eq('id', cand.id)
            .eq('child_account_id', childAccountId)
            .eq('status', cand.status);

          if (isExpiredLease) {
            claimQuery = claimQuery.lt('lease_expires_at', nowIso).eq('retry_count', currentRetries);
          }

          const { data: claimedRow, error: claimErr } = await claimQuery
            .select('*')
            .maybeSingle();

          // If another serverless instance already acquired this row, claimedRow is null
          if (claimedRow && !claimErr) {
            const hasSL = claimedRow.sl != null && claimedRow.sl !== '';
            const hasTP = claimedRow.tp != null && claimedRow.tp !== '';
            const parsedLease = claimedRow.lease_expires_at ? new Date(claimedRow.lease_expires_at).getTime() : NaN;
            const validLease = !isNaN(parsedLease) && parsedLease > 0 ? parsedLease : now + 15000;

            deliverableInstructions.push({
              instructionId: claimedRow.id,
              idempotencyKey: claimedRow.idempotency_key,
              action: claimedRow.action,
              childAccountId: claimedRow.child_account_id,
              parentAccountId: claimedRow.parent_account_id,
              parentTicket: String(claimedRow.parent_ticket),
              childTicket: claimedRow.child_ticket != null ? String(claimedRow.child_ticket) : undefined,
              symbol: claimedRow.symbol,
              orderType: claimedRow.order_type,
              lots: Number(claimedRow.lots),
              openPrice: claimedRow.open_price != null && claimedRow.open_price !== '' ? Number(claimedRow.open_price) : undefined,
              sl: hasSL ? Number(claimedRow.sl) : undefined,
              tp: hasTP ? Number(claimedRow.tp) : undefined,
              hasSL,
              hasTP,
              hasSl: hasSL,
              hasTp: hasTP,
              slippageMaxPips: this.instructions.get(claimedRow.id)?.slippageMaxPips,
              magicNumber: claimedRow.magic_number != null ? String(claimedRow.magic_number) : '888999',
              comment: claimedRow.comment || '',
              activationEpoch: claimedRow.activation_epoch != null ? Number(claimedRow.activation_epoch) : undefined,
              parentEventTimestamp: claimedRow.parent_event_timestamp || undefined,
              createdAt: claimedRow.created_at,
              status: 'IN_FLIGHT',
              leaseExpiresAt: validLease,
              retryCount: nextRetryCount,
            });
          }
        }

        await this.attachSlippageToInstructions(childAccountId, deliverableInstructions, supabaseClient);
        return deliverableInstructions;
      }

      // When Supabase is configured, DB is authoritative: return empty array if no rows exist
      return [];
    }

    // 2. Ephemeral process fallback (strictly for offline unit tests without database)
    const result: BridgeInstruction[] = [];
    for (const inst of this.instructions.values()) {
      if (inst.childAccountId !== childAccountId) continue;

      const isQueued = inst.status === 'QUEUED';
      const isLeaseExpired = inst.status === 'IN_FLIGHT' && inst.leaseExpiresAt && inst.leaseExpiresAt < now;

      if (isQueued || isLeaseExpired) {
        if (isLeaseExpired && inst.retryCount >= 5) {
          inst.status = 'FAILED';
          continue;
        }
        inst.status = 'IN_FLIGHT';
        inst.leaseExpiresAt = now + 15000;
        if (isLeaseExpired) {
          inst.retryCount += 1;
        }
        result.push(inst);
      }
    }

    return result;
  }

  private async attachSlippageToInstructions(
    childAccountId: string,
    instructions: BridgeInstruction[],
    supabaseClient?: SupabaseClient
  ): Promise<void> {
    if (!supabaseClient || instructions.length === 0) return;
    try {
      const { data: assignRows, error } = await supabaseClient
        .from('mentor_assignments')
        .select('parent_account_id, slippage_max_pips')
        .eq('child_account_id', childAccountId)
        .eq('status', 'active');
      if (error || !Array.isArray(assignRows)) return;

      const slippageByParent = new Map<string, number>();
      for (const a of assignRows) {
        if (a?.parent_account_id && a?.slippage_max_pips != null && Number.isFinite(Number(a.slippage_max_pips))) {
          slippageByParent.set(a.parent_account_id, Number(a.slippage_max_pips));
        }
      }

      for (const inst of instructions) {
        if (inst.slippageMaxPips === undefined && inst.parentAccountId && slippageByParent.has(inst.parentAccountId)) {
          inst.slippageMaxPips = slippageByParent.get(inst.parentAccountId);
        }
      }
    } catch {
      // Non-fatal fallback for legacy schemas without slippage_max_pips
    }
  }

  /**
   * Process execution ACK from Child Receiver EA with durable Supabase sync
   */
  public async acknowledgeInstruction(
    childAccountId: string,
    ack: ExecutionAckPayload,
    supabaseClient?: SupabaseClient
  ): Promise<{ success: boolean; statusCode?: number; duplicate?: boolean; instruction?: BridgeInstruction; error?: string }> {
    let inst = supabaseClient ? undefined : this.instructions.get(ack.instructionId);

    // 1. Authoritative lookup from Supabase
    if (supabaseClient && typeof (supabaseClient as any).from === 'function') {
      try {
        const { data: dbInst, error: lookupErr } = await supabaseClient
          .from('bridge_instructions')
          .select('*')
          .eq('id', ack.instructionId)
          .maybeSingle();

        if (lookupErr) {
          console.error('[BridgeStore] Supabase instruction lookup error:', lookupErr.message);
          return { success: false, statusCode: 500, error: `Database lookup error: ${lookupErr.message}` };
        }

        if (dbInst) {
          const hasSL = dbInst.sl != null && dbInst.sl !== '';
          const hasTP = dbInst.tp != null && dbInst.tp !== '';
          inst = {
            instructionId: dbInst.id,
            idempotencyKey: dbInst.idempotency_key,
            action: dbInst.action,
            childAccountId: dbInst.child_account_id,
            parentAccountId: dbInst.parent_account_id,
            parentTicket: String(dbInst.parent_ticket),
            childTicket: dbInst.child_ticket != null ? String(dbInst.child_ticket) : undefined,
            symbol: dbInst.symbol,
            orderType: dbInst.order_type,
            lots: Number(dbInst.lots),
            openPrice: dbInst.open_price != null && dbInst.open_price !== '' ? Number(dbInst.open_price) : undefined,
            sl: hasSL ? Number(dbInst.sl) : undefined,
            tp: hasTP ? Number(dbInst.tp) : undefined,
            hasSL,
            hasTP,
            hasSl: hasSL,
            hasTp: hasTP,
            magicNumber: dbInst.magic_number != null ? String(dbInst.magic_number) : '888999',
            comment: dbInst.comment || '',
            createdAt: dbInst.created_at,
            status: dbInst.status,
            retryCount: Number(dbInst.retry_count) || 0,
          };
        }
      } catch (err: any) {
        console.error('[BridgeStore] Supabase instruction lookup exception:', err.message);
        return { success: false, statusCode: 500, error: `Database lookup exception: ${err.message}` };
      }
    }

    if (!inst) {
      return { success: false, statusCode: 404, error: `Instruction ${ack.instructionId} not found` };
    }

    // Strict tenant/child ownership validation: prevent cross-account ACK tampering
    if (inst.childAccountId !== childAccountId) {
      console.warn(
        `[BridgeStore] Security rejection: Child account ${childAccountId} attempted to ACK instruction ${ack.instructionId} owned by ${inst.childAccountId}`
      );
      await this.addSyncLog(
        {
          eventType: 'SECURITY_ACK_OWNERSHIP_REJECTED',
          level: 'error',
          details: `Child ${childAccountId} attempted unauthorized ACK on instruction ${ack.instructionId} belonging to ${inst.childAccountId}`,
          ticket: inst.parentTicket,
        },
        supabaseClient
      );
      return {
        success: false,
        statusCode: 403,
        error: `Forbidden: Instruction ${ack.instructionId} does not belong to authenticated child account.`,
      };
    }

    // Idempotency guard: if instruction already reached a terminal state, avoid re-writing or corrupting state
    if (inst.status === 'COMPLETED' || inst.status === 'FAILED') {
      return { success: true, duplicate: true, instruction: inst };
    }

    const nextStatus = ack.status === 'EXECUTED' ? 'COMPLETED' : 'FAILED';
    const childTicketStr = ack.childTicket != null && String(ack.childTicket).trim() !== '' && String(ack.childTicket).trim() !== '0'
      ? String(ack.childTicket).trim()
      : undefined;

    let isPartialCloseRemaining = false;
    let remainingLotsAfterClose: number | undefined;

    // 2. Persist execution outcome to Supabase PostgreSQL
    if (supabaseClient && typeof (supabaseClient as any).from === 'function') {
      try {
        let instUpdateQuery: any = supabaseClient
          .from('bridge_instructions')
          .update({
            status: nextStatus,
            child_ticket: childTicketStr || null,
          })
          .eq('id', ack.instructionId);

        if (typeof instUpdateQuery?.eq === 'function') {
          instUpdateQuery = instUpdateQuery.eq('child_account_id', childAccountId);
        }

        const { error: instUpdateErr } = await instUpdateQuery;

        if (instUpdateErr) {
          console.error('[BridgeStore] Supabase instruction ACK update error:', instUpdateErr.message);
          return { success: false, statusCode: 500, error: `Failed to persist instruction ACK: ${instUpdateErr.message}` };
        }

        // Update trade_mappings (fail loudly if persistence fails)
        if (inst.action === 'OPEN') {
          const { error: mapUpdateErr } = await supabaseClient
            .from('trade_mappings')
            .update({
              child_trade_ticket: childTicketStr || null,
              status: ack.status,
              latency_ms: ack.executionLatencyMs || 0,
              error_message: ack.brokerErrorMessage || null,
              updated_at: new Date().toISOString(),
            })
            .eq('parent_trade_ticket', String(inst.parentTicket))
            .eq('child_account_id', inst.childAccountId);

          if (mapUpdateErr) {
            console.error('[BridgeStore] Supabase OPEN trade_mappings update error:', mapUpdateErr.message);
            return {
              success: false,
              statusCode: 500,
              error: `Failed to persist OPEN trade_mapping execution outcome: ${mapUpdateErr.message}`,
            };
          }
        } else if (inst.action === 'CLOSE' && ack.status === 'EXECUTED') {
          const isPartialCloseInst = inst.idempotencyKey.includes('_CLOSE_PARTIAL_');
          const { data: currentMap } = await supabaseClient
            .from('trade_mappings')
            .select('id, child_lots, child_remaining_lots, partial_close_count')
            .eq('parent_trade_ticket', String(inst.parentTicket))
            .eq('child_account_id', inst.childAccountId)
            .maybeSingle();

          const currentRemaining =
            currentMap?.child_remaining_lots != null && Number.isFinite(Number(currentMap.child_remaining_lots))
              ? Number(currentMap.child_remaining_lots)
              : currentMap?.child_lots != null && Number.isFinite(Number(currentMap.child_lots))
              ? Number(currentMap.child_lots)
              : Number(inst.lots);
          const closedLotsVal =
            ack.executedLots != null && Number.isFinite(Number(ack.executedLots)) && Number(ack.executedLots) > 0
              ? Number(ack.executedLots)
              : Number(inst.lots);
          const nextRemaining = Math.max(0, Number((currentRemaining - closedLotsVal).toFixed(8)));
          const nextPartialCount = (Number(currentMap?.partial_close_count) || 0) + (isPartialCloseInst ? 1 : 0);

          if (isPartialCloseInst && nextRemaining > 1e-6) {
            isPartialCloseRemaining = true;
            remainingLotsAfterClose = nextRemaining;

            const partialMapUpdate = {
              status: 'EXECUTED',
              child_remaining_lots: nextRemaining,
              partial_close_count: nextPartialCount,
              ...(childTicketStr ? { child_trade_ticket: childTicketStr } : {}),
              updated_at: new Date().toISOString(),
            };
            let { error: partialMapErr } = await supabaseClient
              .from('trade_mappings')
              .update(partialMapUpdate)
              .eq('parent_trade_ticket', String(inst.parentTicket))
              .eq('child_account_id', inst.childAccountId);

            if (partialMapErr && isMissingSchemaColumnError(partialMapErr)) {
              const fallbackRes = await supabaseClient
                .from('trade_mappings')
                .update({
                  status: 'EXECUTED',
                  ...(childTicketStr ? { child_trade_ticket: childTicketStr } : {}),
                  updated_at: new Date().toISOString(),
                })
                .eq('parent_trade_ticket', String(inst.parentTicket))
                .eq('child_account_id', inst.childAccountId);
              partialMapErr = fallbackRes.error;
            }

            if (partialMapErr) {
              console.error('[BridgeStore] Supabase partial CLOSE trade_mappings update error:', partialMapErr.message);
              return {
                success: false,
                statusCode: 500,
                error: `Failed to persist partial CLOSE trade_mapping state: ${partialMapErr.message}`,
              };
            }
          } else {
            const fullCloseUpdate = {
              status: 'CLOSED',
              child_remaining_lots: 0,
              partial_close_count: nextPartialCount,
              ...(childTicketStr ? { child_trade_ticket: childTicketStr } : {}),
              updated_at: new Date().toISOString(),
            };
            let { error: closeMapErr } = await supabaseClient
              .from('trade_mappings')
              .update(fullCloseUpdate)
              .eq('parent_trade_ticket', String(inst.parentTicket))
              .eq('child_account_id', inst.childAccountId);

            if (closeMapErr && isMissingSchemaColumnError(closeMapErr)) {
              const fallbackRes = await supabaseClient
                .from('trade_mappings')
                .update({
                  status: 'CLOSED',
                  ...(childTicketStr ? { child_trade_ticket: childTicketStr } : {}),
                  updated_at: new Date().toISOString(),
                })
                .eq('parent_trade_ticket', String(inst.parentTicket))
                .eq('child_account_id', inst.childAccountId);
              closeMapErr = fallbackRes.error;
            }

            if (closeMapErr) {
              console.error('[BridgeStore] Supabase CLOSE trade_mappings update error:', closeMapErr.message);
              return {
                success: false,
                statusCode: 500,
                error: `Failed to persist CLOSE trade_mapping state: ${closeMapErr.message}`,
              };
            }
          }
        } else if (inst.action === 'MODIFY') {
          const { error: modMapErr } = await supabaseClient
            .from('trade_mappings')
            .update({
              latency_ms: ack.executionLatencyMs || 0,
              error_message: ack.status === 'EXECUTED' ? null : (ack.brokerErrorMessage || 'SL/TP modify failed'),
              ...(ack.status === 'EXECUTED' && childTicketStr ? { child_trade_ticket: childTicketStr } : {}),
              updated_at: new Date().toISOString(),
            })
            .eq('parent_trade_ticket', String(inst.parentTicket))
            .eq('child_account_id', inst.childAccountId);

          if (modMapErr) {
            console.error('[BridgeStore] Supabase MODIFY trade_mappings update error:', modMapErr.message);
            return {
              success: false,
              statusCode: 500,
              error: `Failed to persist MODIFY trade_mapping outcome: ${modMapErr.message}`,
            };
          }
        }

        // Persist durable child trade lifecycle record without fabricating realized P&L
        await this.syncChildAckToTradesTable(inst, ack, childTicketStr, supabaseClient, remainingLotsAfterClose);
      } catch (err: any) {
        console.error('[BridgeStore] Supabase ack persistence exception:', err.message);
        return { success: false, statusCode: 500, error: `Database ACK persistence exception: ${err.message}` };
      }
    }

    inst.status = nextStatus;
    if (childTicketStr) {
      inst.childTicket = childTicketStr;
    }

    // Update in-memory mapping
    const mappingKey = `${inst.parentTicket}_${inst.childAccountId}`;
    const map = this.tradeMappings.get(mappingKey);
    if (map) {
      if (childTicketStr) map.childTradeTicket = childTicketStr;
      if (inst.action === 'OPEN') {
        map.status = ack.status;
      } else if (inst.action === 'CLOSE' && ack.status === 'EXECUTED') {
        if (isPartialCloseRemaining) {
          map.status = 'EXECUTED';
        } else {
          map.status = 'CLOSED';
          map.closeTime = new Date().toISOString();
          if (ack.realizedProfit != null && Number.isFinite(Number(ack.realizedProfit))) {
            map.childProfitUSD = Number(ack.realizedProfit);
          }
        }
      }
      map.latencyMs = ack.executionLatencyMs || map.latencyMs;
      map.errorMessage = ack.brokerErrorMessage || undefined;
    }

    await this.addSyncLog({
      eventType: `BROKER_ACK_${ack.status}`,
      level: ack.status === 'EXECUTED' ? 'success' : 'error',
      details: `Receiver reported ${ack.status} for parent ticket #${inst.parentTicket}${childTicketStr ? ` -> child #${childTicketStr}` : ''}. Latency: ${ack.executionLatencyMs ?? 0}ms. ${ack.brokerErrorMessage || ''}`,
      ticket: childTicketStr || inst.parentTicket,
      latencyMs: ack.executionLatencyMs,
    }, supabaseClient);

    return { success: true, instruction: inst };
  }

  /**
   * Persist durable parent trade OPEN into public.trades (never fabricates realized P&L)
   */
  public async recordParentTradeOpen(
    params: {
      accountId: string;
      userId: string;
      ticket: string;
      symbol: string;
      orderType: OrderType;
      lots: number;
      openPrice?: number;
      sl?: number;
      tp?: number;
      comment?: string;
    },
    supabaseClient?: SupabaseClient
  ): Promise<void> {
    if (!supabaseClient || typeof (supabaseClient as any).from !== 'function') return;
    await this.upsertTradeLifecycle(
      {
        accountId: params.accountId,
        userId: params.userId,
        ticket: String(params.ticket),
        symbol: params.symbol,
        type: params.orderType,
        volume: params.lots,
        requestedVolume: params.lots,
        openPrice: params.openPrice ?? 0,
        sl: params.sl,
        tp: params.tp,
        status: 'OPEN',
        executionStatus: 'EXECUTED',
        isRealized: false,
        profit: null,
        openTime: new Date().toISOString(),
        notes: params.comment,
      },
      supabaseClient
    );
  }

  /**
   * Persist durable parent trade CLOSE into public.trades and trade_mappings
   * strictly from authoritative EA deal fields (never invents profit when unavailable).
   */
  public async recordParentTradeClose(
    params: {
      accountId: string;
      userId?: string;
      ticket: string;
      closePrice?: number;
      realizedProfit?: number;
      commission?: number;
      swap?: number;
    },
    supabaseClient?: SupabaseClient
  ): Promise<void> {
    if (!supabaseClient || typeof (supabaseClient as any).from !== 'function') return;
    const nowIso = new Date().toISOString();
    const hasProfit = params.realizedProfit != null && Number.isFinite(Number(params.realizedProfit));

    try {
      const updateFields: Record<string, any> = {
        status: 'CLOSED',
        close_time: nowIso,
        updated_at: nowIso,
      };
      if (params.closePrice != null && Number.isFinite(Number(params.closePrice))) {
        updateFields.close_price = Number(params.closePrice);
      }
      if (hasProfit) {
        updateFields.profit = Number(params.realizedProfit);
        updateFields.is_realized = true;
      }
      if (params.commission != null && Number.isFinite(Number(params.commission))) {
        updateFields.commission = Number(params.commission);
      }
      if (params.swap != null && Number.isFinite(Number(params.swap))) {
        updateFields.swap = Number(params.swap);
      }

      const { data: existing } = await supabaseClient
        .from('trades')
        .select('id')
        .eq('account_id', params.accountId)
        .eq('ticket', String(params.ticket))
        .maybeSingle();

      if (existing?.id) {
        const { error: updErr } = await supabaseClient
          .from('trades')
          .update(updateFields)
          .eq('id', existing.id);
        if (updErr) {
          // Retry with pre-Migration-08 column subset if updated_at/is_realized missing in DB or mock
          const legacyFields: Record<string, any> = {
            status: 'CLOSED',
            close_time: nowIso,
          };
          if (updateFields.close_price !== undefined) legacyFields.close_price = updateFields.close_price;
          if (updateFields.profit !== undefined) legacyFields.profit = updateFields.profit;
          if (updateFields.commission !== undefined) legacyFields.commission = updateFields.commission;
          if (updateFields.swap !== undefined) legacyFields.swap = updateFields.swap;
          await supabaseClient.from('trades').update(legacyFields).eq('id', existing.id);
        }
      }

      if (hasProfit || params.closePrice != null) {
        const mapPatch: Record<string, any> = {
          close_time: nowIso,
          updated_at: nowIso,
        };
        if (hasProfit) mapPatch.parent_profit_usd = Number(params.realizedProfit);
        if (params.closePrice != null && Number.isFinite(Number(params.closePrice))) {
          mapPatch.close_price = Number(params.closePrice);
        }
        await supabaseClient
          .from('trade_mappings')
          .update(mapPatch)
          .eq('parent_account_id', params.accountId)
          .eq('parent_trade_ticket', String(params.ticket));
      }
    } catch {
      // Non-fatal in pre-Migration-08 or legacy test mocks
    }
  }

  /**
   * Persist child-initiated manual closures and SL/TP exits into public.trades and trade_mappings.
   * Handles both FULL and PARTIAL child exits idempotently without inventing P&L.
   */
  public async recordChildTradeDeal(
    params: {
      accountId: string;
      ticket: string;
      positionId?: string;
      dealTicket?: string;
      closeType?: string;
      closeReason?: string;
      closedLots?: number;
      remainingLots?: number;
      closePrice?: number;
      realizedProfit: number;
      commission?: number;
      swap?: number;
    },
    supabaseClient?: SupabaseClient
  ): Promise<{ updatedTrade: boolean; updatedMapping: boolean; duplicate?: boolean; closeType: 'PARTIAL' | 'FULL' }> {
    const dealKey = params.dealTicket ? `${params.accountId}:${String(params.dealTicket).trim()}` : '';
    const isPartial =
      String(params.closeType || '').toUpperCase() === 'PARTIAL' &&
      params.remainingLots != null &&
      Number.isFinite(Number(params.remainingLots)) &&
      Number(params.remainingLots) > 1e-6;
    const normalizedCloseType: 'PARTIAL' | 'FULL' = isPartial ? 'PARTIAL' : 'FULL';

    if (dealKey && this.processedChildDealKeys.has(dealKey)) {
      return { updatedTrade: false, updatedMapping: false, duplicate: true, closeType: normalizedCloseType };
    }

    if (!supabaseClient || typeof (supabaseClient as any).from !== 'function') {
      return { updatedTrade: false, updatedMapping: false, closeType: normalizedCloseType };
    }

    const nowIso = new Date().toISOString();
    const candidateTickets = Array.from(
      new Set(
        [params.ticket, params.positionId]
          .filter((v): v is string => Boolean(v && String(v).trim() !== '' && String(v).trim() !== '0'))
          .map((v) => String(v).trim())
      )
    );

    let updatedTrade = false;
    let updatedMapping = false;

    try {
      // 1. Update matching child trade row in public.trades
      for (const candidate of candidateTickets) {
        const { data: existingTrade } = await supabaseClient
          .from('trades')
          .select('id, status')
          .eq('account_id', params.accountId)
          .eq('ticket', candidate)
          .maybeSingle();

        if (!existingTrade?.id) continue;

        if (isPartial) {
          const remLots = Number(params.remainingLots);
          const { error: partErr } = await supabaseClient
            .from('trades')
            .update({
              volume: remLots,
              status: 'OPEN',
              updated_at: nowIso,
            })
            .eq('id', existingTrade.id);

          if (partErr && isMissingSchemaColumnError(partErr)) {
            await supabaseClient
              .from('trades')
              .update({ volume: remLots, status: 'OPEN' })
              .eq('id', existingTrade.id);
          }
          updatedTrade = true;
          break;
        } else {
          const tradePatch: Record<string, any> = {
            status: 'CLOSED',
            profit: params.realizedProfit,
            is_realized: true,
            close_time: nowIso,
            execution_status: 'CLOSED',
            updated_at: nowIso,
          };
          if (params.closePrice != null && Number.isFinite(Number(params.closePrice))) {
            tradePatch.close_price = Number(params.closePrice);
          }
          if (params.commission != null && Number.isFinite(Number(params.commission))) {
            tradePatch.commission = Number(params.commission);
          }
          if (params.swap != null && Number.isFinite(Number(params.swap))) {
            tradePatch.swap = Number(params.swap);
          }

          const { error: updErr } = await supabaseClient
            .from('trades')
            .update(tradePatch)
            .eq('id', existingTrade.id);

          if (updErr && isMissingSchemaColumnError(updErr)) {
            const { execution_status: _es, updated_at: _ua, is_realized: _ir, ...legacyPatch } = tradePatch;
            await supabaseClient.from('trades').update(legacyPatch).eq('id', existingTrade.id);
          }
          updatedTrade = true;
          break;
        }
      }

      // 2. Update matching trade_mappings row(s) for this child account
      for (const candidate of candidateTickets) {
        const { data: mapRows } = await supabaseClient
          .from('trade_mappings')
          .select('id, status, partial_close_count, parent_trade_ticket')
          .eq('child_account_id', params.accountId)
          .eq('child_trade_ticket', candidate);

        if (!Array.isArray(mapRows) || mapRows.length === 0) continue;

        for (const mapRow of mapRows) {
          if (mapRow.status === 'CLOSED') continue;

          if (isPartial) {
            const remLots = Number(params.remainingLots);
            const nextPartialCount = (Number(mapRow.partial_close_count) || 0) + 1;
            const partMapPatch = {
              status: 'EXECUTED',
              child_remaining_lots: remLots,
              partial_close_count: nextPartialCount,
              updated_at: nowIso,
            };
            const { error: pmErr } = await supabaseClient
              .from('trade_mappings')
              .update(partMapPatch)
              .eq('id', mapRow.id);
            if (pmErr && isMissingSchemaColumnError(pmErr)) {
              await supabaseClient
                .from('trade_mappings')
                .update({ status: 'EXECUTED', updated_at: nowIso })
                .eq('id', mapRow.id);
            }
            updatedMapping = true;
          } else {
            const fullMapPatch: Record<string, any> = {
              status: 'CLOSED',
              child_remaining_lots: 0,
              child_profit_usd: params.realizedProfit,
              close_time: nowIso,
              updated_at: nowIso,
            };
            if (params.closePrice != null && Number.isFinite(Number(params.closePrice))) {
              fullMapPatch.close_price = Number(params.closePrice);
            }
            const { error: fmErr } = await supabaseClient
              .from('trade_mappings')
              .update(fullMapPatch)
              .eq('id', mapRow.id);
            if (fmErr && isMissingSchemaColumnError(fmErr)) {
              const { child_remaining_lots: _crl, ...legacyMapPatch } = fullMapPatch;
              await supabaseClient.from('trade_mappings').update(legacyMapPatch).eq('id', mapRow.id);
            }
            updatedMapping = true;

            if (mapRow.parent_trade_ticket) {
              const l1Key = `${mapRow.parent_trade_ticket}_${params.accountId}`;
              const l1Map = this.tradeMappings.get(l1Key);
              if (l1Map) {
                l1Map.status = 'CLOSED';
                l1Map.closeTime = nowIso;
                l1Map.childProfitUSD = params.realizedProfit;
              }
            }
          }
        }

        if (updatedMapping) break;
      }

      if (dealKey) {
        if (this.processedChildDealKeys.size >= 5000) {
          this.processedChildDealKeys.clear();
        }
        this.processedChildDealKeys.add(dealKey);
      }

      const reasonLabel = params.closeReason ? String(params.closeReason).trim() : 'MT5_DEAL';
      await this.addSyncLog(
        {
          eventType: isPartial ? 'BRIDGE_CHILD_TRADE_PARTIAL_CLOSE' : 'BRIDGE_CHILD_TRADE_CLOSED',
          level: 'info',
          details: isPartial
            ? `Child trade #${params.ticket} partial exit (${reasonLabel}): ${params.closedLots ?? '?'} lots closed, ${params.remainingLots} lots remaining, realized ${params.realizedProfit.toFixed(2)}.`
            : `Child trade #${params.ticket} closed (${reasonLabel}) — realized P&L ${params.realizedProfit.toFixed(2)}.`,
          ticket: params.ticket,
        },
        supabaseClient
      );
    } catch {
      // Non-fatal in legacy schemas
    }

    return { updatedTrade, updatedMapping, closeType: normalizedCloseType };
  }

  private async syncChildAckToTradesTable(
    inst: BridgeInstruction,
    ack: ExecutionAckPayload,
    childTicketStr: string | undefined,
    supabaseClient: SupabaseClient,
    remainingLotsAfterPartialClose?: number
  ): Promise<void> {
    try {
      const { data: childAcc } = await supabaseClient
        .from('mt5_accounts')
        .select('id, user_id')
        .eq('id', inst.childAccountId)
        .maybeSingle();

      const ownerUserId = childAcc?.user_id;
      if (!ownerUserId) return;

      const nowIso = new Date().toISOString();
      if (inst.action === 'OPEN') {
        let resolvedMappingId = `map_${inst.instructionId}`;
        try {
          const { data: matchedMap } = await supabaseClient
            .from('trade_mappings')
            .select('id')
            .eq('parent_trade_ticket', String(inst.parentTicket))
            .eq('child_account_id', inst.childAccountId)
            .maybeSingle();
          if (matchedMap?.id) {
            resolvedMappingId = matchedMap.id;
          }
        } catch (_) {}

        const effectiveTicket = childTicketStr || `failed_${inst.instructionId}`;
        const isExecuted = ack.status === 'EXECUTED';
        await this.upsertTradeLifecycle(
          {
            accountId: inst.childAccountId,
            userId: ownerUserId,
            ticket: effectiveTicket,
            symbol: inst.symbol,
            type: inst.orderType,
            volume: isExecuted ? Number(ack.executedLots ?? inst.lots) : 0,
            requestedVolume: inst.lots,
            openPrice: ack.fillPrice != null && Number.isFinite(Number(ack.fillPrice)) ? Number(ack.fillPrice) : (inst.openPrice ?? 0),
            sl: inst.sl,
            tp: inst.tp,
            status: isExecuted ? 'OPEN' : 'CANCELLED',
            openTime: nowIso,
            mappingId: resolvedMappingId,
            parentTicket: String(inst.parentTicket),
            executionStatus: ack.status,
            rejectionReason: ack.brokerErrorMessage || undefined,
            isRealized: false,
            profit: null,
            notes: sanitizeTradeNotesForStudent(inst.comment) ?? undefined,
          },
          supabaseClient
        );
      } else if (inst.action === 'CLOSE' && ack.status === 'EXECUTED') {
        const targetTicket = childTicketStr || (inst.childTicket ? String(inst.childTicket) : undefined);
        const hasRealized = ack.realizedProfit != null && Number.isFinite(Number(ack.realizedProfit));
        const closePriceVal =
          ack.closePrice != null && Number.isFinite(Number(ack.closePrice))
            ? Number(ack.closePrice)
            : ack.fillPrice != null && Number.isFinite(Number(ack.fillPrice))
            ? Number(ack.fillPrice)
            : undefined;

        if (remainingLotsAfterPartialClose != null && remainingLotsAfterPartialClose > 1e-6) {
          if (targetTicket) {
            await supabaseClient
              .from('trades')
              .update({
                volume: remainingLotsAfterPartialClose,
                status: 'OPEN',
                updated_at: nowIso,
              })
              .eq('account_id', inst.childAccountId)
              .eq('ticket', targetTicket);
          }
          return;
        }

        const patch: Record<string, any> = {
          status: 'CLOSED',
          close_time: nowIso,
          execution_status: 'CLOSED',
          updated_at: nowIso,
        };
        if (closePriceVal !== undefined) patch.close_price = closePriceVal;
        if (hasRealized) {
          patch.profit = Number(ack.realizedProfit);
          patch.is_realized = true;
        }
        if (ack.commission != null && Number.isFinite(Number(ack.commission))) {
          patch.commission = Number(ack.commission);
        }
        if (ack.swap != null && Number.isFinite(Number(ack.swap))) {
          patch.swap = Number(ack.swap);
        }

        if (targetTicket) {
          const { error: updErr } = await supabaseClient
            .from('trades')
            .update(patch)
            .eq('account_id', inst.childAccountId)
            .eq('ticket', targetTicket);
          if (updErr) {
            const legacyPatch: Record<string, any> = { status: 'CLOSED', close_time: nowIso };
            if (closePriceVal !== undefined) legacyPatch.close_price = closePriceVal;
            if (hasRealized) legacyPatch.profit = Number(ack.realizedProfit);
            await supabaseClient
              .from('trades')
              .update(legacyPatch)
              .eq('account_id', inst.childAccountId)
              .eq('ticket', targetTicket);
          }
        }

        const mapPatch: Record<string, any> = {
          close_time: nowIso,
          updated_at: nowIso,
        };
        if (hasRealized) mapPatch.child_profit_usd = Number(ack.realizedProfit);
        if (closePriceVal !== undefined) mapPatch.close_price = closePriceVal;
        await supabaseClient
          .from('trade_mappings')
          .update(mapPatch)
          .eq('parent_trade_ticket', String(inst.parentTicket))
          .eq('child_account_id', inst.childAccountId);
      } else if (inst.action === 'MODIFY' && ack.status === 'EXECUTED') {
        const targetTicket = childTicketStr || (inst.childTicket ? String(inst.childTicket) : undefined);
        if (targetTicket) {
          await supabaseClient
            .from('trades')
            .update({
              sl: inst.sl ?? null,
              tp: inst.tp ?? null,
              updated_at: nowIso,
            })
            .eq('account_id', inst.childAccountId)
            .eq('ticket', targetTicket);
        }
      }
    } catch {
      // Graceful non-fatal fallback if trades table or extended columns are absent in mock/legacy DB
    }
  }

  private async upsertTradeLifecycle(
    record: {
      accountId: string;
      userId: string;
      ticket: string;
      symbol: string;
      type: OrderType;
      volume: number;
      requestedVolume?: number;
      openPrice: number;
      closePrice?: number;
      sl?: number;
      tp?: number;
      profit: number | null;
      pips?: number;
      status: 'OPEN' | 'CLOSED' | 'PENDING' | 'CANCELLED';
      openTime: string;
      closeTime?: string;
      commission?: number;
      swap?: number;
      mappingId?: string;
      parentTicket?: string;
      executionStatus?: string;
      rejectionReason?: string;
      isRealized: boolean;
      notes?: string;
    },
    supabaseClient: SupabaseClient
  ): Promise<void> {
    try {
      const { data: existing, error: findErr } = await supabaseClient
        .from('trades')
        .select('id')
        .eq('account_id', record.accountId)
        .eq('ticket', record.ticket)
        .maybeSingle();

      if (findErr) return;

      const fullPayload: Record<string, any> = {
        account_id: record.accountId,
        user_id: record.userId,
        ticket: record.ticket,
        symbol: record.symbol,
        type: record.type,
        volume: record.volume,
        requested_volume: record.requestedVolume ?? record.volume,
        open_price: record.openPrice,
        close_price: record.closePrice ?? null,
        sl: record.sl ?? null,
        tp: record.tp ?? null,
        profit: record.profit,
        pips: record.pips ?? null,
        status: record.status,
        open_time: record.openTime,
        close_time: record.closeTime ?? null,
        commission: record.commission ?? 0,
        swap: record.swap ?? 0,
        mapping_id: record.mappingId ?? null,
        parent_ticket: record.parentTicket ?? null,
        execution_status: record.executionStatus ?? null,
        rejection_reason: record.rejectionReason ?? null,
        is_realized: record.isRealized,
        notes: record.notes ?? null,
        updated_at: new Date().toISOString(),
      };

      if (existing?.id) {
        const { error: updErr } = await supabaseClient.from('trades').update(fullPayload).eq('id', existing.id);
        if (updErr) {
          const {
            requested_volume: _rv,
            mapping_id: _mi,
            parent_ticket: _pt,
            execution_status: _es,
            rejection_reason: _rr,
            is_realized: _ir,
            updated_at: _ua,
            ...basePayload
          } = fullPayload;
          await supabaseClient.from('trades').update(basePayload).eq('id', existing.id);
        }
      } else {
        const insertPayload: Record<string, any> = { id: crypto.randomUUID(), ...fullPayload };
        const { error: insErr } = await supabaseClient.from('trades').insert([insertPayload]);
        if (insErr) {
          const {
            requested_volume: _rv,
            mapping_id: _mi,
            parent_ticket: _pt,
            execution_status: _es,
            rejection_reason: _rr,
            is_realized: _ir,
            updated_at: _ua,
            ...basePayload
          } = insertPayload;
          await supabaseClient.from('trades').insert([basePayload]);
        }
      }
    } catch {
      // Graceful fallback for unit tests whose DbState omits public.trades
    }
  }

  public getChildTicketForParent(parentTicket: number | string, childAccountId: string): string | undefined {
    const mappingKey = `${parentTicket}_${childAccountId}`;
    const mapping = this.tradeMappings.get(mappingKey);
    return mapping?.childTradeTicket && mapping.childTradeTicket !== '0' && mapping.childTradeTicket !== 0
      ? String(mapping.childTradeTicket)
      : undefined;
  }

  public static sanitizeBigintTicket(ticket?: number | string | null): string | null {
    if (ticket === null || ticket === undefined) return null;
    const raw = String(ticket).trim();
    if (!/^[1-9]\d{0,18}$/.test(raw)) return null;
    try {
      const n = BigInt(raw);
      if (n <= 0n || n > 9223372036854775807n) return null;
      return raw;
    } catch {
      return null;
    }
  }

  public async getTradeMappingsStrict(
    supabaseClient?: SupabaseClient
  ): Promise<{ rows: TradeMapping[]; error?: string; schemaMissing?: boolean }> {
    if (supabaseClient && typeof (supabaseClient as any).from === 'function') {
      try {
        const { data: rows, error } = await supabaseClient
          .from('trade_mappings')
          .select('*')
          .order('open_time', { ascending: false })
          .limit(200);

        if (error) {
          const schemaMissing = isMissingRelationError(error);
          if (!schemaMissing) {
            console.error('[BridgeStore] Supabase getTradeMappingsStrict error:', error.message);
          }
          return { rows: [], error: error.message, schemaMissing };
        }

        if (Array.isArray(rows)) {
          if (rows.length === 0) return { rows: [] };

          // Hydrate mentorId (parent user_id) & traderId (child user_id) from mt5_accounts
          const accountOwnerMap = new Map<string, string>();
          try {
            const { data: accRows } = await supabaseClient
              .from('mt5_accounts')
              .select('id, user_id');
            if (Array.isArray(accRows)) {
              for (const acc of accRows) {
                if (acc?.id && acc?.user_id) {
                  accountOwnerMap.set(acc.id, acc.user_id);
                }
              }
            }
          } catch (_) {
            // Non-fatal hydration fallback
          }

          return {
            rows: rows.map((r) => ({
              id: r.id,
              parentTradeTicket: String(r.parent_trade_ticket),
              childTradeTicket: r.child_trade_ticket != null ? String(r.child_trade_ticket) : '0',
              mentorId: accountOwnerMap.get(r.parent_account_id) || '',
              traderId: accountOwnerMap.get(r.child_account_id) || '',
              parentAccountId: r.parent_account_id,
              childAccountId: r.child_account_id,
              symbol: r.symbol,
              orderType: r.order_type as OrderType,
              parentLots: Number(r.parent_lots),
              childLots: Number(r.child_lots),
              openTime: r.open_time,
              closeTime: r.close_time || undefined,
              closePrice: r.close_price != null ? Number(r.close_price) : undefined,
              latencyMs: Number(r.latency_ms) || 0,
              status: r.status as MappingExecutionStatus,
              errorMessage: r.error_message || undefined,
              retryCount: Number(r.retry_count) || 0,
              parentProfitUSD: r.parent_profit_usd != null ? Number(r.parent_profit_usd) : undefined,
              childProfitUSD: r.child_profit_usd != null ? Number(r.child_profit_usd) : undefined,
            })),
          };
        }
      } catch (err: any) {
        const schemaMissing = isMissingRelationError(err);
        if (!schemaMissing) {
          console.error('[BridgeStore] Supabase getTradeMappingsStrict exception:', err?.message || err);
        }
        return { rows: [], error: err?.message || 'Unknown error', schemaMissing };
      }
    }
    return { rows: Array.from(this.tradeMappings.values()) };
  }

  public async getTradeMappings(supabaseClient?: SupabaseClient): Promise<TradeMapping[]> {
    const res = await this.getTradeMappingsStrict(supabaseClient);
    return res.rows;
  }

  public async getSyncLogsStrict(
    supabaseClient?: SupabaseClient
  ): Promise<{ rows: SyncLog[]; error?: string; schemaMissing?: boolean }> {
    if (supabaseClient && typeof (supabaseClient as any).from === 'function') {
      try {
        const { data: rows, error } = await supabaseClient
          .from('bridge_sync_logs')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(200);

        if (error) {
          const schemaMissing = isMissingRelationError(error);
          if (!schemaMissing) {
            console.error('[BridgeStore] Supabase getSyncLogsStrict error:', error.message);
          }
          return { rows: [], error: error.message, schemaMissing };
        } else if (Array.isArray(rows)) {
          return {
            rows: rows.map((r) => ({
              id: r.id,
              timestamp: r.created_at,
              eventType: r.event_type,
              level: r.level as any,
              details: r.details,
              latencyMs: r.latency_ms ? Number(r.latency_ms) : undefined,
              ticket: r.ticket != null ? String(r.ticket) : undefined,
            })),
          };
        }
      } catch (err: any) {
        const schemaMissing = isMissingRelationError(err);
        if (!schemaMissing) {
          console.error('[BridgeStore] Supabase getSyncLogsStrict exception:', err?.message || err);
        }
        return { rows: [], error: err?.message || 'Unknown error', schemaMissing };
      }
    }
    return { rows: [] };
  }

  public async getSyncLogs(supabaseClient?: SupabaseClient): Promise<SyncLog[]> {
    const res = await this.getSyncLogsStrict(supabaseClient);
    return res.rows;
  }

  public async addSyncLog(
    log: Omit<SyncLog, 'id' | 'timestamp'>,
    supabaseClient?: SupabaseClient
  ): Promise<boolean> {
    if (supabaseClient && typeof (supabaseClient as any).from === 'function') {
      try {
        const cleanDetails = sanitizeAuditText(log.details);
        const safeTicket = BridgeStore.sanitizeBigintTicket(log.ticket);
        const res: any = await supabaseClient
          .from('bridge_sync_logs')
          .insert({
            event_type: log.eventType,
            level: log.level,
            details: cleanDetails,
            ticket: safeTicket,
            latency_ms: log.latencyMs ?? null,
            created_at: new Date().toISOString(),
          });
        if (res?.error) {
          console.error('[BridgeStore] Sync log write error:', res.error.message, { eventType: log.eventType });
          return false;
        }
        return true;
      } catch (err: any) {
        console.error('[BridgeStore] Sync log write exception:', err?.message || err, { eventType: log.eventType });
        return false;
      }
    }
    return false;
  }
}
