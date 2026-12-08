import express, { type Request, type Response } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { RiskEngine } from './riskEngine.ts';
import {
  BridgeStore,
  type RegisteredTerminal,
  type AuthenticateTerminalOptions,
  type TerminalHeartbeatTelemetry,
  type VerifiedSymbolSpec,
} from './bridgeStore.ts';
import { createCorsAndSecurityMiddleware, SlidingWindowRateLimiter } from './securityMiddleware.ts';
import {
  checkMentorFollowerQuota,
  isMissingRelationError,
  resolveMentorPlanLimit,
  resolvePlanFollowerLimit,
  writeAuditLog,
  type PayPalWebhookVerificationParams,
  type PayPalWebhookVerificationResult,
} from './billingService.ts';
import {
  ALLOW_MENTOR_EMERGENCY_CLOSE,
  BALANCE_PAUSE_THRESHOLD_USD,
  CLIENT_PLAN_LIMITS,
} from '../config/policy.ts';
import { registerDay2Routes } from './day2Routes.ts';
import { registerBrokerRoutes } from './brokerRoutes.ts';
import { registerMentorStudentRoutes } from './mentorStudentRoutes.ts';
import { registerProfileRoutes } from './profileRoutes.ts';
import { parseStrictNonNegativeBalance } from '../lib/accountValidation.ts';
import {
  filterAndScrubSyncLogsForStudent,
  isStudentRole,
  sanitizeAssignmentForStudent,
  sanitizeTradeNotesForStudent,
  sanitizeTradeRowForStudent,
  scrubParentTicketReferences,
} from './studentPrivacy.ts';
import type { MappingExecutionStatus } from '../types/index.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const STALE_HEARTBEAT_THRESHOLD_MS = 90_000;

export function computeEffectiveConnectionStatus(
  connectionStatus: string | null | undefined,
  lastSync: string | null | undefined,
  errorMessage?: string | null,
  nowMs: number = Date.now(),
  staleThresholdMs: number = STALE_HEARTBEAT_THRESHOLD_MS
): { effectiveStatus: 'connected' | 'disconnected' | 'connecting' | 'error'; isStale: boolean; errorMessage?: string } {
  const normalized = (connectionStatus || 'disconnected').toLowerCase();
  if (normalized === 'connected') {
    const parsed = lastSync ? Date.parse(lastSync) : NaN;
    if (!Number.isFinite(parsed) || nowMs - parsed > staleThresholdMs) {
      const ageSeconds = Number.isFinite(parsed) ? Math.max(1, Math.round((nowMs - parsed) / 1000)) : null;
      return {
        effectiveStatus: 'disconnected',
        isStale: true,
        errorMessage:
          errorMessage ||
          (ageSeconds !== null ? `Heartbeat stale (${ageSeconds}s since last EA sync)` : 'Heartbeat stale (>90s offline)'),
      };
    }
    return {
      effectiveStatus: 'connected',
      isStale: false,
      errorMessage: errorMessage || undefined,
    };
  }

  const mappedStatus =
    normalized === 'error' || normalized === 'connecting' ? normalized : 'disconnected';
  return {
    effectiveStatus: mappedStatus,
    isStale: false,
    errorMessage: errorMessage || undefined,
  };
}

export interface ApiAppDependencies {
  serviceRoleClientOverride?: SupabaseClient | null;
  authUserResolverOverride?: (token: string) => Promise<{ user: any; error?: any }>;
  supabaseUrlOverride?: string;
  publishableKeyOverride?: string;
  serviceRoleKeyOverride?: string;
  allowedOriginsOverride?: string[];
  rateLimitOverrides?: Partial<Record<'ea_bridge' | 'webhook' | 'auth_sensitive' | 'default_api', number>>;
  paypalFetchOverride?: typeof fetch;
  paypalApiBaseUrlOverride?: string;
  verifyPayPalWebhookOverride?: (
    params: PayPalWebhookVerificationParams
  ) => Promise<PayPalWebhookVerificationResult>;
}

export function createApiApp(deps?: ApiAppDependencies) {
  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    })
  );

  // Defensive body-parser error handler to prevent unhandled 'SyntaxError: Unexpected end of JSON input'
  app.use((err: any, _req: Request, res: Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or incomplete JSON payload received in request body.',
      });
    }
    next(err);
  });

  // Security headers, configurable CORS allowlist (preserving non-browser MT5 EA WebRequests), and per-IP rate limiting
  app.use(createCorsAndSecurityMiddleware({ allowedOrigins: deps?.allowedOriginsOverride }));
  const rateLimiter = new SlidingWindowRateLimiter(deps?.rateLimitOverrides);
  app.use(rateLimiter.middleware());

  const cleanEnvValue = (val?: unknown): string => {
    if (typeof val !== 'string') return '';
    return val.trim().replace(/^['"]|['"]$/g, '').trim();
  };

  const isPlaceholderValue = (val?: string): boolean => {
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

  const normalizeSupabaseUrl = (url?: string): string => {
    if (!url) return '';
    let trimmed = cleanEnvValue(url);
    if (isPlaceholderValue(trimmed)) return '';
    trimmed = trimmed.replace(/\/+$/, '');
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return trimmed;
    }
    if (trimmed.includes('.supabase.co')) {
      return `https://${trimmed}`;
    }
    return `https://${trimmed}.supabase.co`;
  };

  const isValidUUID = (uuid: unknown): boolean => {
    if (typeof uuid !== 'string') return false;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid.trim());
  };

  const pickFirstNonPlaceholder = (...candidates: unknown[]): string => {
    for (const candidate of candidates) {
      const cleaned = cleanEnvValue(candidate);
      if (cleaned && !isPlaceholderValue(cleaned)) {
        return cleaned;
      }
    }
    return '';
  };

  // Supabase Configuration (Vercel & Node environment variables — no hardcoded fallbacks)
  const rawSupabaseUrl = pickFirstNonPlaceholder(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_URL
  );
  const rawPublishableKey = pickFirstNonPlaceholder(
    process.env.VITE_SUPABASE_ANON_KEY,
    process.env.SUPABASE_ANON_KEY,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  );

  const effectiveServerUrl = deps?.supabaseUrlOverride !== undefined
    ? deps.supabaseUrlOverride
    : rawSupabaseUrl;
  const effectivePublishableKey = deps?.publishableKeyOverride !== undefined
    ? deps.publishableKeyOverride
    : rawPublishableKey;

  const supabaseUrl = normalizeSupabaseUrl(effectiveServerUrl);
  const publishableKey = effectivePublishableKey;
  const rawServiceRoleKey = pickFirstNonPlaceholder(
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    process.env.SUPABASE_SECRET_KEY,
    process.env.SUPABASE_SERVICE_KEY,
    process.env.SERVICE_ROLE_KEY
  );
  const serviceRoleKey = deps?.serviceRoleKeyOverride !== undefined
    ? deps.serviceRoleKeyOverride
    : rawServiceRoleKey;

  const hasServiceRoleAccess = Boolean(deps?.serviceRoleClientOverride) || Boolean(supabaseUrl && serviceRoleKey);

  if (!hasServiceRoleAccess && process.env.NODE_ENV !== 'test') {
    console.warn(
      '[TradeSync API] WARNING: SUPABASE_SERVICE_ROLE_KEY is missing. MT5 bridge persistence & admin operations requiring service-role access will reject requests until configured.'
    );
  }

  // In-memory diagnostic record of the last GET /api/admin/users evaluation
  let lastAdminUsersDiagnostic: {
    timestamp: string;
    httpStatus: number;
    contentType: string;
    caller: {
      id: string;
      email: string;
      roleInDb?: string;
      statusInDb?: string;
      isOwner: boolean;
      isVerifiedAdmin: boolean;
    };
    clientMode: 'service_role' | 'authenticated_jwt';
    postgrestError: string | null;
    rawCountFromDb: number;
    users: Array<{
      id: string;
      email: string;
      fullName?: string;
      role: string;
      status: string;
      createdAt?: string;
    }>;
  } | null = null;

  // Helper to register routes on both /api/* and root /* (resilient to Vercel path rewrites)
  const registerRoute = (
    method: 'get' | 'post' | 'put' | 'delete',
    pathWithApi: string,
    handler: (req: Request, res: Response) => any
  ) => {
    const pathWithoutApi = pathWithApi.startsWith('/api') ? pathWithApi.slice(4) || '/' : pathWithApi;
    app[method](pathWithApi, handler);
    if (pathWithoutApi !== pathWithApi) {
      app[method](pathWithoutApi, handler);
    }
  };

  /**
   * Authoritative server-side Supabase service-role client.
   * Returns null if SUPABASE_SERVICE_ROLE_KEY is not configured.
   */
  const getServiceRoleClient = (): SupabaseClient | null => {
    if (deps?.serviceRoleClientOverride !== undefined) {
      return deps.serviceRoleClientOverride;
    }
    if (!supabaseUrl || !serviceRoleKey) {
      return null;
    }
    return createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  };

  const requireServiceRoleClient = (res: Response): SupabaseClient | null => {
    const client = getServiceRoleClient();
    if (!client) {
      res.status(503).json({
        success: false,
        code: 'SUPABASE_SERVICE_ROLE_MISSING',
        error:
          'Server Configuration Error: SUPABASE_SERVICE_ROLE_KEY is not configured on the server. Durable Supabase persistence is required and silent in-memory fallback is disabled.',
      });
      return null;
    }
    return client;
  };

  interface AuthenticatedCaller {
    user: { id: string; email?: string; app_metadata?: Record<string, any> };
    profile: { id: string; email?: string; full_name?: string; role: string; status: string } | null;
    isVerifiedAdmin: boolean;
    token: string;
    authClient: SupabaseClient;
  }

  /**
   * Authenticates browser/API callers via Supabase Auth JWT and validates active profile role.
   * Strictly prohibits email-prefix (e.g. admin@*), hardcoded email, or user_metadata admin elevation.
   */
  const authenticateSupabaseCaller = async (
    req: Request,
    res: Response,
    options: { requireAdmin?: boolean; requireServiceRole?: boolean } = {}
  ): Promise<AuthenticatedCaller | null> => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
      res.status(401).json({ success: false, error: 'Unauthorized: Missing or malformed Authorization Bearer token.' });
      return null;
    }

    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token || token.startsWith('ts_')) {
      res.status(401).json({
        success: false,
        error: 'Unauthorized: Endpoint requires a Supabase user JWT, not an MT5 terminal token.',
      });
      return null;
    }

    const serviceClient = getServiceRoleClient();
    const explicitEmptyConfig = deps?.supabaseUrlOverride === '' || deps?.publishableKeyOverride === '';
    const hasVerificationClient = Boolean(supabaseUrl && (publishableKey || serviceClient));
    if (explicitEmptyConfig || (!deps?.authUserResolverOverride && !hasVerificationClient)) {
      res.status(503).json({
        success: false,
        code: 'SUPABASE_CONFIG_MISSING',
        error: 'Supabase configuration is unavailable on the server.',
      });
      return null;
    }

    const authClient =
      supabaseUrl && publishableKey
        ? createClient(supabaseUrl, publishableKey, {
            auth: { autoRefreshToken: false, persistSession: false },
            global: { headers: { Authorization: `Bearer ${token}` } },
          })
        : null;

    let callerUser: any = null;
    let authError: any = null;
    if (deps?.authUserResolverOverride) {
      const resolved = await deps.authUserResolverOverride(token);
      callerUser = resolved.user;
      authError = resolved.error;
    } else {
      const verifierClient = authClient || serviceClient;
      const userRes = await verifierClient!.auth.getUser(token);
      callerUser = userRes.data?.user;
      authError = userRes.error;
    }

    if (authError || !callerUser) {
      res.status(401).json({ success: false, error: 'Unauthorized: Invalid or expired authentication token.' });
      return null;
    }

    if (options.requireServiceRole && !serviceClient) {
      requireServiceRoleClient(res);
      return null;
    }

    const queryClient = serviceClient || authClient;
    if (!queryClient) {
      res.status(503).json({
        success: false,
        code: 'SUPABASE_CONFIG_MISSING',
        error: 'Supabase configuration is unavailable on the server.',
      });
      return null;
    }
    const { data: callerProfile, error: profErr } = await queryClient
      .from('profiles')
      .select('id, email, full_name, role, status')
      .eq('id', callerUser.id)
      .maybeSingle();

    if (profErr) {
      console.error('[Auth] Failed to query caller profile:', profErr.message);
      res.status(500).json({ success: false, error: 'Failed to verify caller profile authorization.' });
      return null;
    }

    if (!callerProfile) {
      res.status(403).json({
        success: false,
        error: 'Forbidden: No active user profile found in public.profiles.',
      });
      return null;
    }

    if (callerProfile.status !== 'active') {
      res.status(403).json({
        success: false,
        error: `Forbidden: Account status is '${callerProfile.status}'. Active status required.`,
      });
      return null;
    }

    const isVerifiedAdmin = callerProfile.role === 'admin' && callerProfile.status === 'active';

    if (options.requireAdmin && !isVerifiedAdmin) {
      res.status(403).json({
        success: false,
        error: 'Forbidden: Verified active administrator privileges required.',
      });
      return null;
    }

    return {
      user: callerUser,
      profile: callerProfile,
      isVerifiedAdmin,
      token,
      authClient: (authClient || serviceClient)!,
    };
  };

  // System Health Endpoint
  registerRoute('get', '/api/health', (_req: Request, res: Response) => {
    const serviceReady = hasServiceRoleAccess;
    const missingServerEnv: string[] = [];
    if (!supabaseUrl) missingServerEnv.push('SUPABASE_URL');
    if (!publishableKey) missingServerEnv.push('SUPABASE_ANON_KEY');
    if (!serviceReady) missingServerEnv.push('SUPABASE_SERVICE_ROLE_KEY');
    res.json({
      status: 'ok',
      service: 'TradeSync MT5 Server Bridge',
      environment: process.env.NODE_ENV || 'development',
      platform: process.env.VERCEL ? 'vercel' : 'node_express',
      supabaseConfigured: Boolean(supabaseUrl && publishableKey),
      supabaseUrl: supabaseUrl || null,
      hasPublishableKey: Boolean(publishableKey),
      hasServiceRole: serviceReady,
      bridgePersistenceReady: serviceReady,
      serviceRoleRequiredForClient: false,
      missingServerEnv,
      timestamp: new Date().toISOString(),
    });
  });

  // Live Supabase Schema, Bridge Tables & RPC Verification Endpoint
  registerRoute('get', '/api/supabase/verify', async (_req: Request, res: Response) => {
    const configured = Boolean(supabaseUrl && publishableKey);
    const serviceClient = getServiceRoleClient();

    if (!configured) {
      return res.status(503).json({
        configured: false,
        projectUrl: null,
        hasServiceRole: false,
        authentication: { ok: false, version: 'GoTrue v2' },
        tables: {},
        rpcs: {},
        error: 'Supabase URL or publishable key missing.',
      });
    }

    const probeClient =
      serviceClient ||
      createClient(supabaseUrl, publishableKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

    const checkTable = async (tableName: string, columns = 'id') => {
      try {
        const { error } = await probeClient.from(tableName).select(columns).limit(1);
        if (!error) return { exists: true, accessible: true };
        const msg = error.message || '';
        const missing =
          msg.toLowerCase().includes('does not exist') ||
          msg.toLowerCase().includes('could not find the table') ||
          error.code === '42P01';
        return {
          exists: !missing,
          accessible: false,
          error: msg,
        };
      } catch (e: any) {
        return { exists: false, accessible: false, error: e.message };
      }
    };

    const [
      profilesStatus,
      mt5AccountsStatus,
      tradesStatus,
      assignmentsStatus,
      bridgeInstructionsStatus,
      tradeMappingsStatus,
      bridgeSyncLogsStatus,
    ] = await Promise.all([
      checkTable('profiles'),
      checkTable('mt5_accounts', serviceClient ? 'id, terminal_token_hash' : 'id'),
      checkTable('trades'),
      checkTable('mentor_assignments'),
      checkTable('bridge_instructions'),
      checkTable('trade_mappings'),
      checkTable('bridge_sync_logs'),
    ]);

    let rpcClaimStatus: { exists: boolean; verified: boolean; error?: string } = {
      exists: false,
      verified: false,
      error: serviceClient ? undefined : 'SUPABASE_SERVICE_ROLE_KEY required to verify claim_pending_instructions RPC',
    };

    if (serviceClient) {
      try {
        const { error: rpcErr } = await serviceClient.rpc('claim_pending_instructions', {
          p_child_account_id: '00000000-0000-0000-0000-000000000000',
          p_limit: 0,
          p_lease_seconds: 15,
        });
        if (!rpcErr) {
          rpcClaimStatus = { exists: true, verified: true };
        } else {
          const notFound =
            rpcErr.message.toLowerCase().includes('could not find the function') ||
            rpcErr.code === '42883';
          rpcClaimStatus = {
            exists: !notFound,
            verified: false,
            error: rpcErr.message,
          };
        }
      } catch (e: any) {
        rpcClaimStatus = { exists: false, verified: false, error: e.message };
      }
    }

    return res.json({
      configured: true,
      projectUrl: supabaseUrl,
      hasServiceRole: Boolean(serviceClient),
      authentication: { ok: true, version: 'GoTrue v2' },
      tables: {
        profiles: profilesStatus,
        mt5_accounts: mt5AccountsStatus,
        trades: tradesStatus,
        mentor_assignments: assignmentsStatus,
        bridge_instructions: bridgeInstructionsStatus,
        trade_mappings: tradeMappingsStatus,
        bridge_sync_logs: bridgeSyncLogsStatus,
      },
      rpcs: {
        claim_pending_instructions: rpcClaimStatus,
      },
    });
  });

  registerRoute('get', '/api/download-schema', (_req: Request, res: Response) => {
    const schemaPath = path.resolve(process.cwd(), 'supabase', 'schema.sql');
    res.setHeader('Content-Type', 'application/sql');
    res.setHeader('Content-Disposition', 'attachment; filename="schema.sql"');
    res.download(schemaPath, 'schema.sql', (err) => {
      if (err) {
        console.error('Download schema error:', err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to download schema.sql' });
        }
      }
    });
  });

  // Protected diagnostic endpoint (Active Super Admin only)
  registerRoute('get', '/api/admin/diagnostic/users', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true });
    if (!caller) return;

    res.json({
      status: 'ok',
      hasDiagnostic: Boolean(lastAdminUsersDiagnostic),
      lastEvaluation: lastAdminUsersDiagnostic,
      config: {
        supabaseConfigured: Boolean(supabaseUrl && publishableKey),
        hasPublishableKey: Boolean(publishableKey),
        hasServiceRole: hasServiceRoleAccess,
        platform: process.env.VERCEL ? 'vercel' : 'node_express',
        url: supabaseUrl ? 'configured' : 'missing',
      },
    });
  });

  // Directory of Registered Users for Authorized Super Admin Approval
  registerRoute('get', '/api/admin/users', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true });
      if (!caller) return;

      const serviceClient = getServiceRoleClient();
      const clientForQueries = serviceClient || caller.authClient;
      const callerEmail = (caller.profile?.email || caller.user.email || '').toLowerCase().trim();

      // Fetch registered profiles
      const { data: profiles, error: listError } = await clientForQueries
        .from('profiles')
        .select('id, email, full_name, role, status, created_at, avatar_url')
        .order('created_at', { ascending: false });

      if (listError) {
        console.error('[AdminAPI] GET /api/admin/users PostgREST error:', listError.message);
        lastAdminUsersDiagnostic = {
          timestamp: new Date().toISOString(),
          httpStatus: 500,
          contentType: 'application/json',
          caller: {
            id: caller.user.id,
            email: callerEmail,
            roleInDb: caller.profile?.role,
            statusInDb: caller.profile?.status,
            isOwner: false,
            isVerifiedAdmin: caller.isVerifiedAdmin,
          },
          clientMode: serviceClient ? 'service_role' : 'authenticated_jwt',
          postgrestError: listError.message,
          rawCountFromDb: 0,
          users: [],
        };
        return res.status(500).json({ error: listError.message });
      }

      const sanitizedUsers = (profiles || []).map((p: any) => ({
        id: p.id,
        email: p.email || '',
        fullName: p.full_name || '',
        role: p.role || 'trader',
        status: p.status || 'active',
        createdAt: p.created_at,
      }));

      lastAdminUsersDiagnostic = {
        timestamp: new Date().toISOString(),
        httpStatus: 200,
        contentType: 'application/json',
        caller: {
          id: caller.user.id,
          email: callerEmail,
          roleInDb: caller.profile?.role,
          statusInDb: caller.profile?.status,
          isOwner: false,
          isVerifiedAdmin: caller.isVerifiedAdmin,
        },
        clientMode: serviceClient ? 'service_role' : 'authenticated_jwt',
        postgrestError: null,
        rawCountFromDb: sanitizedUsers.length,
        users: sanitizedUsers,
      };

      return res.json({
        success: true,
        users: profiles || [],
      });
    } catch (err: any) {
      console.error('Error fetching admin users:', err);
      return res.status(500).json({ error: err.message || 'Error fetching user directory' });
    }
  });

  // Dedicated Approval Endpoint: Updates ONLY status = 'active' while preserving existing role
  registerRoute('post', '/api/admin/approve-user', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true });
      if (!caller) return;

      const clientForQueries = getServiceRoleClient() || caller.authClient;

      const { targetUserId } = req.body;
      if (!targetUserId || !isValidUUID(targetUserId)) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_APPROVED',
          targetType: 'profiles',
          targetId: targetUserId ? String(targetUserId) : null,
          result: 'failed',
          details: 'Rejected approve-user request: invalid or missing targetUserId UUID.',
        });
        return res.status(400).json({
          success: false,
          error: 'Invalid request: targetUserId must be a valid profile UUID (RFC 4122).',
        });
      }

      // Anti-self-approval protection
      if (targetUserId === caller.user.id) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_APPROVED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'denied',
          details: 'Blocked self-approval attempt by admin.',
        });
        return res.status(400).json({
          success: false,
          error: 'Security constraint violation: Administrators cannot approve their own account.',
        });
      }

      // Verify target user profile exists in public.profiles
      const { data: targetProfile, error: targetError } = await clientForQueries
        .from('profiles')
        .select('id, email, full_name, role, status')
        .eq('id', targetUserId)
        .maybeSingle();

      if (targetError) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_APPROVED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'failed',
          details: `Failed to query target profile: ${targetError.message}`,
        });
        return res.status(500).json({ success: false, error: `Failed to query target profile: ${targetError.message}` });
      }

      if (!targetProfile) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_APPROVED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'failed',
          details: 'Target user profile not found during approval.',
        });
        return res.status(404).json({
          success: false,
          error: 'Target user profile not found in public.profiles. Ensure the user has registered in Supabase first.',
        });
      }

      // Approval updates ONLY status = 'active'
      const { data: updatedProfile, error: updateError } = await clientForQueries
        .from('profiles')
        .update({
          status: 'active',
          updated_at: new Date().toISOString(),
        })
        .eq('id', targetUserId)
        .select('id, email, full_name, role, status, updated_at')
        .single();

      if (updateError) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_APPROVED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'denied',
          details: `Database update denied during approval: ${updateError.message}`,
        });
        return res.status(403).json({
          success: false,
          error: updateError.message.includes('Security error')
            ? updateError.message
            : `Database update denied by RLS policies: ${updateError.message}. Verify caller is active admin in public.profiles.`,
        });
      }

      await writeAuditLog(getServiceRoleClient(), {
        actorId: caller.user.id,
        actorRole: 'admin',
        action: 'ADMIN_USER_APPROVED',
        targetType: 'profiles',
        targetId: targetUserId,
        result: 'success',
        details: `Approved user ${targetProfile.email || targetUserId} with active status.`,
      });

      return res.status(200).json({
        success: true,
        message: `User ${targetProfile.email || targetUserId} successfully approved with active status. Role (${updatedProfile.role}) preserved.`,
        profile: updatedProfile,
      });
    } catch (err: any) {
      console.error('Server approval error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Internal server error during user approval' });
    }
  });

  // Protected Server-Side Admin Promotion Endpoint
  registerRoute('post', '/api/admin/promote-user', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true });
      if (!caller) return;

      const clientForQueries = getServiceRoleClient() || caller.authClient;

      const { targetUserId, newRole } = req.body;
      if (!targetUserId || !isValidUUID(targetUserId)) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_ROLE_PROMOTED',
          targetType: 'profiles',
          targetId: targetUserId ? String(targetUserId) : null,
          result: 'failed',
          details: 'Rejected promote-user request: invalid or missing targetUserId UUID.',
        });
        return res.status(400).json({
          success: false,
          error: 'Invalid request: targetUserId must be a valid profile UUID (RFC 4122). Sandbox demo IDs are not allowed in Cloud Mode.',
        });
      }

      // Anti-self-promotion protection
      if (targetUserId === caller.user.id) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_ROLE_PROMOTED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'denied',
          details: 'Blocked admin self-promotion attempt.',
        });
        return res.status(400).json({
          success: false,
          error: 'Security constraint violation: Super Administrators cannot alter or promote their own role.',
        });
      }

      if (newRole === 'admin') {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_ROLE_PROMOTED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'denied',
          details: 'Blocked attempt to grant admin privileges via promotion API.',
        });
        return res.status(400).json({
          success: false,
          error: 'Security constraint violation: Admin privileges cannot be granted through the promotion API.',
        });
      }

      if (!['mentor', 'trader'].includes(newRole)) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_ROLE_PROMOTED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'failed',
          details: `Rejected promote-user: invalid role '${String(newRole)}'.`,
        });
        return res.status(400).json({
          success: false,
          error: 'Invalid request: newRole must be mentor or trader',
        });
      }

      // Verify target user profile exists in public.profiles
      const { data: targetProfile, error: targetError } = await clientForQueries
        .from('profiles')
        .select('id, email, full_name, role, status')
        .eq('id', targetUserId)
        .maybeSingle();

      if (targetError) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_ROLE_PROMOTED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'failed',
          details: `Profile lookup error during promotion: ${targetError.message}`,
        });
        return res.status(500).json({ success: false, error: `Failed to query target profile: ${targetError.message}` });
      }

      if (!targetProfile) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_ROLE_PROMOTED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'failed',
          details: 'Target user profile not found during promotion.',
        });
        return res.status(404).json({
          success: false,
          error: 'Target user profile not found in public.profiles. Ensure the user has registered in Supabase first.',
        });
      }

      const { strategyName, monthlyFee } = req.body || {};
      const hasStrategyMetadata = Boolean(
        (strategyName !== undefined && String(strategyName).trim() !== '') ||
        (monthlyFee !== undefined && monthlyFee !== null && monthlyFee !== '')
      );

      // Elevate target user role to requested role and ensure status is active
      const { data: updatedProfile, error: updateError } = await clientForQueries
        .from('profiles')
        .update({
          role: newRole,
          status: 'active',
          updated_at: new Date().toISOString(),
        })
        .eq('id', targetUserId)
        .select('id, email, full_name, role, status, updated_at')
        .single();

      if (updateError) {
        await writeAuditLog(getServiceRoleClient(), {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_ROLE_PROMOTED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'denied',
          details: `Database promotion update denied: ${updateError.message}`,
        });
        return res.status(403).json({
          success: false,
          error: updateError.message.includes('Security error')
            ? updateError.message
            : `Database update denied by RLS policies: ${updateError.message}. Verify caller is active admin in public.profiles.`,
        });
      }

      let strategyProfilePersisted: boolean | null = hasStrategyMetadata ? false : null;
      const dbClient = getServiceRoleClient();
      if (dbClient && hasStrategyMetadata && newRole === 'mentor') {
        try {
          const inviteCode = `TS-${String(targetUserId).slice(0, 8).toUpperCase()}`;
          const resolvedPlan = await resolveMentorPlanLimit(dbClient, targetUserId);
          const authoritativeMaxFollowers = resolvedPlan.maxFollowers ?? CLIENT_PLAN_LIMITS.trial;
          const { error: mpErr } = await dbClient
            .from('mentor_profiles')
            .upsert(
              [
                {
                  user_id: targetUserId,
                  strategy_name: String(strategyName || 'Master Strategy').trim() || 'Master Strategy',
                  monthly_fee: monthlyFee != null && Number.isFinite(Number(monthlyFee)) ? Math.max(0, Number(monthlyFee)) : 0,
                  max_followers: authoritativeMaxFollowers,
                  invite_code: inviteCode,
                  updated_at: new Date().toISOString(),
                },
              ],
              { onConflict: 'user_id' }
            );
          if (!mpErr) strategyProfilePersisted = true;
        } catch {
          strategyProfilePersisted = false;
        }
      }

      if (dbClient) {
        await bridgeStore.addSyncLog(
          {
            eventType: 'ADMIN_USER_ROLE_PROMOTED',
            level: 'info',
            details: `Admin ${caller.profile?.email || caller.user.id} updated user ${targetProfile.email || targetUserId} to role='${newRole}', status='active'.${hasStrategyMetadata && !strategyProfilePersisted ? ' Note: strategy metadata not persisted (mentor_profiles table not provisioned).' : ''}`,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_ROLE_PROMOTED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'success',
          details: `Updated ${targetProfile.email || targetUserId} to role '${newRole}' with active status.`,
        });
      }

      return res.status(200).json({
        success: true,
        message: `User ${targetProfile.email || targetUserId} successfully updated to ${newRole} with active status`,
        profile: updatedProfile,
        ...(hasStrategyMetadata && !strategyProfilePersisted
          ? {
              strategyProfilePersisted: false,
              missingSchemaTable: 'mentor_profiles',
              warning:
                'Account role and active status were saved, but strategy profile fields (strategyName/monthlyFee) could not be persisted because the public.mentor_profiles table is not provisioned in PostgreSQL.',
            }
          : hasStrategyMetadata
          ? { strategyProfilePersisted: true }
          : {}),
      });
    } catch (err: any) {
      console.error('Server promotion error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Internal server error during promotion' });
    }
  });

  // Protected Server-Side Admin User Status Control (Approve, Activate, Suspend, Reactivate)
  registerRoute('post', '/api/admin/user-status', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const { targetUserId, status } = req.body || {};
      if (!targetUserId || !isValidUUID(targetUserId)) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_STATUS_CHANGED',
          targetType: 'profiles',
          targetId: targetUserId ? String(targetUserId) : null,
          result: 'failed',
          details: 'Rejected user-status request: invalid targetUserId UUID.',
        });
        return res.status(400).json({
          success: false,
          error: 'Invalid request: targetUserId must be a valid profile UUID (RFC 4122).',
        });
      }

      if (targetUserId === caller.user.id) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_STATUS_CHANGED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'denied',
          details: 'Blocked attempt by admin to alter own account status.',
        });
        return res.status(400).json({
          success: false,
          error: 'Security constraint violation: Administrators cannot suspend or alter their own account status.',
        });
      }

      const normalizedStatus = String(status || '').trim().toLowerCase();
      if (!['active', 'suspended', 'pending'].includes(normalizedStatus)) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_STATUS_CHANGED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'failed',
          details: `Rejected invalid user status '${normalizedStatus}'.`,
        });
        return res.status(400).json({
          success: false,
          error: 'Invalid status: must be active, suspended, or pending.',
        });
      }

      const { data: targetProfile, error: targetError } = await dbClient
        .from('profiles')
        .select('id, email, full_name, role, status')
        .eq('id', targetUserId)
        .maybeSingle();

      if (targetError) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_STATUS_CHANGED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'failed',
          details: `Profile lookup failed: ${targetError.message}`,
        });
        return res.status(500).json({ success: false, error: `Failed to query target profile: ${targetError.message}` });
      }

      if (!targetProfile) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_STATUS_CHANGED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'failed',
          details: 'Target user profile not found for status change.',
        });
        return res.status(404).json({ success: false, error: 'Target user profile not found in public.profiles.' });
      }

      if (targetProfile.role === 'admin' && normalizedStatus !== 'active') {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_STATUS_CHANGED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'denied',
          details: `Blocked attempt to change Super Admin (${targetProfile.email || targetUserId}) status to ${normalizedStatus}.`,
        });
        return res.status(403).json({
          success: false,
          error: 'Security constraint violation: Super Administrator accounts cannot be suspended via the dashboard API.',
        });
      }

      const { data: updatedProfile, error: updateError } = await dbClient
        .from('profiles')
        .update({
          status: normalizedStatus,
          updated_at: new Date().toISOString(),
        })
        .eq('id', targetUserId)
        .select('id, email, full_name, role, status, updated_at')
        .single();

      if (updateError) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_STATUS_CHANGED',
          targetType: 'profiles',
          targetId: targetUserId,
          result: 'denied',
          details: `User status update failed: ${updateError.message}`,
        });
        return res.status(403).json({
          success: false,
          error: updateError.message || 'Database update denied.',
        });
      }

      // When suspending or moving to pending, deactivate active copy-trading assignments for safety
      // and cancel queued OPEN instructions without touching existing open positions.
      let pausedAssignments = 0;
      if (normalizedStatus !== 'active') {
        const targetAssignStatus = normalizedStatus === 'suspended' ? 'suspended' : 'paused';
        const nowIso = new Date().toISOString();
        let { data: affected, error: affErr } = await dbClient
          .from('mentor_assignments')
          .update({
            status: targetAssignStatus,
            ...(targetAssignStatus === 'suspended'
              ? {
                  suspended_by: caller.user.id,
                  suspended_at: nowIso,
                  suspension_reason: 'Account status changed to suspended by administrator',
                }
              : {
                  paused_at: nowIso,
                  pause_reason: 'ADMIN_USER_STATUS_PENDING',
                }),
          })
          .or(`mentor_id.eq.${targetUserId},trader_id.eq.${targetUserId}`)
          .eq('status', 'active')
          .select('id, child_account_id, parent_account_id');

        if (affErr && (isMissingRiskColumnError(affErr) || String(affErr.message || '').includes('check constraint'))) {
          const fallbackRes = await dbClient
            .from('mentor_assignments')
            .update({ status: 'inactive' })
            .or(`mentor_id.eq.${targetUserId},trader_id.eq.${targetUserId}`)
            .eq('status', 'active')
            .select('id, child_account_id, parent_account_id');
          affected = fallbackRes.data;
        }

        const affectedRows = Array.isArray(affected) ? affected : [];
        pausedAssignments = affectedRows.length;
        for (const row of affectedRows) {
          if (row?.child_account_id) {
            await bridgeStore.cancelQueuedOpenInstructions(dbClient, {
              childAccountId: row.child_account_id,
              parentAccountId: row.parent_account_id || undefined,
              reason: `User ${targetUserId} status changed to ${normalizedStatus}`,
            });
          }
        }
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'ADMIN_USER_STATUS_CHANGED',
          level: normalizedStatus === 'suspended' ? 'warn' : 'info',
          details: `Admin ${caller.profile?.email || caller.user.id} updated user ${targetProfile.email || targetUserId} (${targetProfile.role}) status from '${targetProfile.status}' to '${normalizedStatus}'${pausedAssignments > 0 ? ` and paused ${pausedAssignments} active assignment(s)` : ''}.`,
        },
        dbClient
      );

      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: 'admin',
        action: 'ADMIN_USER_STATUS_CHANGED',
        targetType: 'profiles',
        targetId: targetUserId,
        result: 'success',
        details: `Changed ${targetProfile.email || targetUserId} status from ${targetProfile.status} to ${normalizedStatus}.`,
      });

      return res.status(200).json({
        success: true,
        profile: updatedProfile,
        pausedAssignments,
        message: `User ${targetProfile.email || targetUserId} status updated to ${normalizedStatus}.`,
      });
    } catch (err: any) {
      console.error('[AdminAPI] User status update error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Internal server error updating user status' });
    }
  });

  // Protected Server-Side Admin User Creation via Supabase Auth Admin (Preserves Admin Session)
  registerRoute('post', '/api/admin/users/create', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const {
        fullName,
        email,
        password,
        role = 'mentor',
        status = 'active',
        strategyName,
        description,
        monthlyFee,
        maxFollowers,
        planId,
        billingCycle = 'monthly',
        mentorId,
      } = req.body || {};

      const cleanName = String(fullName || '').trim();
      const cleanEmail = String(email || '').trim().toLowerCase();
      const rawPassword = String(password || '');
      const requestedRole = String(role || 'mentor').trim().toLowerCase();
      const requestedStatus = String(status || 'active').trim().toLowerCase();

      if (!cleanName || cleanName.length < 2) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_FULL_NAME',
          error: 'Full name is required (minimum 2 characters).',
        });
      }

      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_EMAIL',
          error: 'A valid email address is required.',
        });
      }

      if (!rawPassword || rawPassword.length < 6) {
        return res.status(400).json({
          success: false,
          code: 'WEAK_PASSWORD',
          error: 'Temporary password must be at least 6 characters.',
        });
      }

      if (requestedRole === 'admin') {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_CREATED',
          targetType: 'profiles',
          result: 'denied',
          details: `Blocked attempt to provision admin account (${cleanEmail}) via user creation API.`,
        });
        return res.status(403).json({
          success: false,
          code: 'ADMIN_ROLE_FORBIDDEN',
          error: 'Security constraint violation: Admin accounts cannot be created through the user provisioning API.',
        });
      }

      if (requestedRole !== 'mentor' && requestedRole !== 'trader') {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_CREATED',
          targetType: 'profiles',
          result: 'failed',
          details: `Rejected user creation for ${cleanEmail}: invalid role '${requestedRole}'.`,
        });
        return res.status(400).json({
          success: false,
          code: 'INVALID_ROLE',
          error: 'Invalid role: must be mentor or trader.',
        });
      }

      if (!['active', 'pending', 'suspended'].includes(requestedStatus)) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_CREATED',
          targetType: 'profiles',
          result: 'failed',
          details: `Rejected user creation for ${cleanEmail}: invalid status '${requestedStatus}'.`,
        });
        return res.status(400).json({
          success: false,
          code: 'INVALID_STATUS',
          error: 'Invalid status: must be active, pending, or suspended.',
        });
      }

      const hasStrategyMetadata = Boolean(
        (strategyName !== undefined && String(strategyName).trim() !== '') ||
        (description !== undefined && String(description).trim() !== '') ||
        (monthlyFee !== undefined && monthlyFee !== null && monthlyFee !== '') ||
        (maxFollowers !== undefined && maxFollowers !== null && maxFollowers !== '')
      );

      if (requestedRole === 'trader' && mentorId && isValidUUID(mentorId)) {
        const quotaCheck = await checkMentorFollowerQuota(dbClient, String(mentorId).trim());
        if (!quotaCheck.allowed) {
          return res.status(403).json({
            success: false,
            code: quotaCheck.code || 'PLAN_FOLLOWER_QUOTA_EXCEEDED',
            error: quotaCheck.error,
          });
        }
      }

      // Duplicate check against public.profiles before calling Auth Admin
      const { data: existingProf, error: existingErr } = await dbClient
        .from('profiles')
        .select('id, email')
        .eq('email', cleanEmail)
        .maybeSingle();

      if (existingErr) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_CREATED',
          targetType: 'profiles',
          result: 'failed',
          details: `Duplicate email lookup error for ${cleanEmail}: ${existingErr.message}`,
        });
        return res.status(500).json({
          success: false,
          error: `Failed to check existing email registrations: ${existingErr.message}`,
        });
      }

      if (existingProf) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_CREATED',
          targetType: 'profiles',
          targetId: existingProf.id,
          result: 'failed',
          details: `Rejected user creation: email ${cleanEmail} already exists.`,
        });
        return res.status(409).json({
          success: false,
          code: 'DUPLICATE_EMAIL',
          error: `A user account with email "${cleanEmail}" already exists. Approve or elevate the existing user instead.`,
        });
      }

      if (!dbClient.auth?.admin?.createUser) {
        return res.status(500).json({
          success: false,
          code: 'AUTH_ADMIN_UNAVAILABLE',
          error: 'Supabase Auth Admin client is unavailable on the server.',
        });
      }

      const { data: createdAuth, error: createAuthErr } = await dbClient.auth.admin.createUser({
        email: cleanEmail,
        password: rawPassword,
        email_confirm: true,
        user_metadata: {
          full_name: cleanName,
        },
      });

      if (createAuthErr) {
        const msg = createAuthErr.message || 'Failed to create Auth user.';
        const isDuplicate =
          msg.toLowerCase().includes('already') ||
          msg.toLowerCase().includes('registered') ||
          msg.toLowerCase().includes('exists');
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_CREATED',
          targetType: 'profiles',
          result: 'failed',
          details: `Auth Admin createUser failed for ${cleanEmail}: ${msg}`,
        });
        return res.status(isDuplicate ? 409 : 400).json({
          success: false,
          code: isDuplicate ? 'DUPLICATE_EMAIL' : 'AUTH_CREATE_FAILED',
          error: msg,
        });
      }

      const newUserId = createdAuth?.user?.id;
      if (!newUserId) {
        return res.status(500).json({
          success: false,
          error: 'Supabase Auth Admin createUser succeeded without returning a user ID.',
        });
      }

      const nowIso = new Date().toISOString();
      const { data: persistedProfile, error: profileUpsertErr } = await dbClient
        .from('profiles')
        .upsert(
          [
            {
              id: newUserId,
              email: cleanEmail,
              full_name: cleanName,
              role: requestedRole,
              status: requestedStatus,
              updated_at: nowIso,
            },
          ],
          { onConflict: 'id' }
        )
        .select('id, email, full_name, role, status, created_at, updated_at')
        .single();

      if (profileUpsertErr) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_USER_CREATED',
          targetType: 'profiles',
          targetId: newUserId,
          result: 'failed',
          details: `Profile upsert failed after auth creation for ${cleanEmail}: ${profileUpsertErr.message}`,
        });
        return res.status(500).json({
          success: false,
          error: `Auth user created (${newUserId}), but failed to set profile role/status in public.profiles: ${profileUpsertErr.message}`,
        });
      }

      let selectedPlan: any = null;
      if (planId && isValidUUID(planId)) {
        const { data: pRow } = await dbClient
          .from('subscription_plans')
          .select('*')
          .eq('id', String(planId).trim())
          .maybeSingle();
        if (pRow) selectedPlan = pRow;
      }

      let strategyProfilePersisted: boolean | null = hasStrategyMetadata || requestedRole === 'mentor' ? false : null;
      if (requestedRole === 'mentor') {
        try {
          const inviteCode = `TS-${String(newUserId).slice(0, 8).toUpperCase()}`;
          const resolvedPlan = selectedPlan ? resolvePlanFollowerLimit(selectedPlan) : null;
          const computedMaxFollowers =
            resolvedPlan?.valid && resolvedPlan.limit !== null && resolvedPlan.limit > 0
              ? resolvedPlan.limit
              : CLIENT_PLAN_LIMITS.trial;
          const { error: mpErr } = await dbClient
            .from('mentor_profiles')
            .upsert(
              [
                {
                  user_id: newUserId,
                  strategy_name: String(strategyName || `${cleanName}'s Strategy`).trim() || 'Master Strategy',
                  description: String(description || '').trim(),
                  monthly_fee: monthlyFee != null && Number.isFinite(Number(monthlyFee)) ? Math.max(0, Number(monthlyFee)) : 0,
                  max_followers: computedMaxFollowers,
                  invite_code: inviteCode,
                  updated_at: nowIso,
                },
              ],
              { onConflict: 'user_id' }
            );
          if (!mpErr) strategyProfilePersisted = true;
        } catch {
          strategyProfilePersisted = false;
        }
      }

      // Optional initial subscription assignment for mentor (respects trial_days if present)
      let subscriptionPersisted = false;
      if (selectedPlan) {
        const cycle = billingCycle === 'yearly' ? 'yearly' : 'monthly';
        const trialDays = Number(selectedPlan.trial_days ?? 0);
        const amount = Number(cycle === 'yearly' ? selectedPlan.yearly_price_usd : selectedPlan.monthly_price_usd);
        const nowMs = Date.now();
        const periodEndMs =
          trialDays > 0
            ? nowMs + trialDays * 86400_000
            : nowMs + (cycle === 'yearly' ? 365 : 30) * 86400_000;
        const { error: subErr } = await dbClient.from('subscriptions').insert([
          {
            user_id: newUserId,
            mentor_id: requestedRole === 'mentor' ? newUserId : null,
            plan_id: selectedPlan.id,
            status: trialDays > 0 ? 'trial' : 'active',
            billing_cycle: cycle,
            amount_usd: Number.isFinite(amount) ? amount : 0,
            currency: 'USD',
            current_period_start: nowIso,
            current_period_end: new Date(periodEndMs).toISOString(),
            cancel_at_period_end: false,
          },
        ]);
        if (!subErr) subscriptionPersisted = true;
      }

      // Optional mentor invitation when Admin provisions a Trader linked to a specific Mentor
      if (requestedRole === 'trader' && mentorId && isValidUUID(mentorId)) {
        await dbClient
          .from('mentor_trader_invitations')
          .insert([
            {
              mentor_id: String(mentorId).trim(),
              trader_id: newUserId,
              invited_email: cleanEmail,
              direction: 'mentor_invite',
              status: 'pending',
              message: 'Pre-assigned by Super Admin during trader provisioning. Connect your Child MT5 Demo account to activate copy trading.',
            },
          ])
          .then(() => null, () => null);
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'ADMIN_USER_CREATED',
          level: 'info',
          details: `Admin ${caller.profile?.email || caller.user.id} created ${requestedRole} user ${cleanEmail} (status='${requestedStatus}') via Auth Admin without altering admin session.${hasStrategyMetadata && !strategyProfilePersisted ? ' Strategy profile metadata not persisted (public.mentor_profiles missing).' : ''}`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: 'admin',
        action: 'ADMIN_USER_CREATED',
        targetType: 'profiles',
        targetId: newUserId,
        result: 'success',
        details: `Provisioned ${requestedRole} account ${cleanEmail} (${requestedStatus})${selectedPlan ? ` with plan ${selectedPlan.name}` : ''}.`,
      });

      const strategyWarning =
        hasStrategyMetadata && !strategyProfilePersisted
          ? 'User account was created and activated, but strategy profile fields (strategyName/monthlyFee) were not saved because the public.mentor_profiles table is not provisioned yet.'
          : undefined;

      return res.status(201).json({
        success: true,
        profile: persistedProfile,
        strategyProfilePersisted,
        subscriptionPersisted,
        missingSchemaTable: hasStrategyMetadata && !strategyProfilePersisted ? 'mentor_profiles' : undefined,
        warning: strategyWarning,
        message: `Successfully registered and approved ${cleanName} (${cleanEmail}) as ${requestedRole}.`,
      });
    } catch (err: any) {
      console.error('[AdminAPI] Auth Admin user creation error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Internal server error creating user' });
    }
  });

  // ==============================================================================
  // MT5 Expert Advisor Bridge Architecture Endpoints (Durable Persistence Required)
  // ==============================================================================
  const bridgeStore = BridgeStore.getInstance();

  const isStudentCaller = (caller: { isVerifiedAdmin: boolean; profile?: { role?: string | null } | null }): boolean =>
    isStudentRole(caller);

  type LotBrokerVerificationStatus =
    | 'verified'
    | 'pending_verification'
    | 'stale_verification'
    | 'unverified_mismatch';

  interface LotValidationSummary {
    status: LotBrokerVerificationStatus;
    verified: boolean;
    tradingSymbol: string | null;
    verifiedBrokerLimits?: { minLot: number; maxLot: number; lotStep: number };
    verifiedAt?: string;
    warning?: string;
  }

  const inspectChildSymbolVerificationState = (
    verifiedSymbolSpecs?: Record<string, any> | null,
    tradingSymbol?: string | null,
    symbolVerified?: boolean | null
  ): {
    status: LotBrokerVerificationStatus;
    verified: boolean;
    tradingSymbol: string | null;
    specSymbol?: string;
    brokerLimits?: { minLot: number; maxLot: number; lotStep: number };
    verifiedAt?: string;
    warning?: string;
    mismatchError?: string;
  } => {
    const cleanPreferred = String(tradingSymbol || '').trim();
    if (!verifiedSymbolSpecs || typeof verifiedSymbolSpecs !== 'object') {
      return {
        status: 'pending_verification',
        verified: false,
        tradingSymbol: cleanPreferred || null,
        warning:
          'EA broker symbolSpecs have not been received yet; only generic sizing bounds apply until live EA heartbeat verification.',
      };
    }

    const entries = Object.entries(verifiedSymbolSpecs);
    if (entries.length === 0) {
      return {
        status: 'pending_verification',
        verified: false,
        tradingSymbol: cleanPreferred || null,
        warning:
          'EA broker symbolSpecs are currently empty; waiting for live EA heartbeat symbolSpecs verification.',
      };
    }

    let matched: [string, any] | undefined;
    if (cleanPreferred) {
      // Exact symbol match only when trading_symbol is configured; never fall back to another broker symbol's specs.
      matched = entries.find(([sym]) => sym.trim() === cleanPreferred);
      if (!matched) {
        return {
          status: 'unverified_mismatch',
          verified: false,
          tradingSymbol: cleanPreferred,
          mismatchError: `Verified EA broker symbol specifications do not match registered symbol "${cleanPreferred}". Wait for live EA heartbeat verification for "${cleanPreferred}".`,
        };
      }
    } else {
      matched =
        entries.find(([sym]) => {
          const up = sym.trim().toUpperCase();
          return up.includes('XAU') || up.includes('GOLD');
        }) || entries[0];
    }

    if (!matched) {
      return {
        status: 'pending_verification',
        verified: false,
        tradingSymbol: cleanPreferred || null,
        warning: 'EA broker symbolSpecs unavailable; awaiting live EA verification.',
      };
    }

    const [specSym, specRaw] = matched;
    const limits = RiskEngine.extractValidBrokerLimits(specRaw);
    if (!limits) {
      if (cleanPreferred) {
        return {
          status: 'unverified_mismatch',
          verified: false,
          tradingSymbol: cleanPreferred,
          mismatchError: `Verified EA broker symbol specifications for "${cleanPreferred}" lack valid positive minLot/maxLot/lotStep bounds.`,
        };
      }
      return {
        status: 'pending_verification',
        verified: false,
        tradingSymbol: null,
        warning: `Recorded symbolSpecs for "${specSym}" lack valid bounds; awaiting live EA verification.`,
      };
    }

    const freshness = RiskEngine.isSymbolSpecFresh(specRaw);
    if (symbolVerified === false) {
      return {
        status: 'pending_verification',
        verified: false,
        tradingSymbol: cleanPreferred || specSym,
        specSymbol: specSym,
        brokerLimits: limits,
        warning: `Symbol "${cleanPreferred || specSym}" is not marked EA-verified yet; awaiting matching EA heartbeat.`,
      };
    }

    if (!freshness.fresh) {
      return {
        status: freshness.verifiedAt ? 'stale_verification' : 'pending_verification',
        verified: false,
        tradingSymbol: cleanPreferred || specSym,
        specSymbol: specSym,
        brokerLimits: limits,
        ...(freshness.verifiedAt ? { verifiedAt: freshness.verifiedAt } : {}),
        warning: freshness.verifiedAt
          ? `EA symbolSpecs verification timestamp (${freshness.verifiedAt}) is stale; live EA refresh required before execution.`
          : 'Recorded symbolSpecs lack an EA verification timestamp; awaiting live EA heartbeat.',
      };
    }

    return {
      status: 'verified',
      verified: true,
      tradingSymbol: cleanPreferred || specSym,
      specSymbol: specSym,
      brokerLimits: limits,
      verifiedAt: freshness.verifiedAt,
    };
  };

  const validateLotAgainstBrokerSpecs = (
    lotValue: number,
    verifiedSymbolSpecs?: Record<string, any> | null,
    tradingSymbol?: string | null,
    symbolVerified?: boolean | null
  ): {
    valid: boolean;
    verificationStatus: LotBrokerVerificationStatus;
    verifiedSymbol?: string;
    brokerLimits?: { minLot: number; maxLot: number; lotStep: number };
    verifiedAt?: string;
    warning?: string;
    code?: string;
    error?: string;
  } => {
    const inspection = inspectChildSymbolVerificationState(verifiedSymbolSpecs, tradingSymbol, symbolVerified);

    if (inspection.status === 'unverified_mismatch') {
      return {
        valid: false,
        verificationStatus: 'unverified_mismatch',
        code: 'GOLD_SYMBOL_SPECS_MISSING',
        error:
          inspection.mismatchError ||
          'Verified EA broker symbol specifications do not match the registered trading symbol.',
      };
    }

    if (!inspection.brokerLimits || !inspection.specSymbol) {
      return {
        valid: true,
        verificationStatus: inspection.status,
        warning: inspection.warning,
      };
    }

    const { minLot, maxLot, lotStep } = inspection.brokerLimits;
    const specSym = inspection.specSymbol;

    if (lotValue < minLot - 1e-9) {
      return {
        valid: false,
        verificationStatus: inspection.status,
        code: 'BROKER_VOLUME_BELOW_MIN',
        error: `Fixed lot ${lotValue} is below broker minimum (${minLot}) for ${specSym}. Volume will not be silently increased.`,
      };
    }
    if (lotValue > maxLot + 1e-9) {
      return {
        valid: false,
        verificationStatus: inspection.status,
        code: 'BROKER_VOLUME_ABOVE_MAX',
        error: `Fixed lot ${lotValue} exceeds broker maximum (${maxLot}) for ${specSym}.`,
      };
    }
    const base = minLot > 0 ? minLot : 0;
    const steps = (lotValue - base) / lotStep;
    if (Math.abs(steps - Math.round(steps)) > 1e-4) {
      return {
        valid: false,
        verificationStatus: inspection.status,
        code: 'BROKER_VOLUME_STEP_MISMATCH',
        error: `Fixed lot ${lotValue} does not align with broker volume step (${lotStep}) for ${specSym}.`,
      };
    }

    return {
      valid: true,
      verificationStatus: inspection.status,
      verifiedSymbol: specSym,
      ...(inspection.verified ? { brokerLimits: inspection.brokerLimits } : {}),
      ...(inspection.verifiedAt ? { verifiedAt: inspection.verifiedAt } : {}),
      ...(inspection.warning ? { warning: inspection.warning } : {}),
    };
  };

  const parseAndValidateAssignmentLotFields = (
    rawLotSettings: any,
    existingRow?: Record<string, any> | null,
    defaultCopyMode: string = 'parent_lot',
    options?: {
      enforceStudentRestrictions?: boolean;
      verifiedSymbolSpecs?: Record<string, any> | null;
      tradingSymbol?: string | null;
      symbolVerified?: boolean | null;
    }
  ): {
    error?: string;
    code?: string;
    normalizedLotMode: 'parent_lot' | 'multiplier' | 'fixed' | 'equity_ratio' | 'risk_percent';
    dbFields: Record<string, any>;
    lotSettings: ReturnType<typeof RiskEngine.normalizeLotSettingsFromRow>;
    lotValidation?: LotValidationSummary;
  } => {
    const enforceStudent = Boolean(options?.enforceStudentRestrictions);
    const fallbackSettings = RiskEngine.normalizeLotSettingsFromRow(existingRow);

    if (enforceStudent && rawLotSettings !== undefined && rawLotSettings !== null) {
      if (typeof rawLotSettings !== 'object' || Array.isArray(rawLotSettings)) {
        return {
          error: 'Invalid lotSettings payload: expected an object.',
          code: 'INVALID_LOT_SETTINGS',
          normalizedLotMode: 'parent_lot',
          dbFields: {},
          lotSettings: fallbackSettings,
        };
      }

      if (rawLotSettings.copyPendingOrders !== undefined && rawLotSettings.copyPendingOrders !== false) {
        return {
          error: 'Students cannot enable pending-order copying (copyPendingOrders must be false).',
          code: 'STUDENT_PENDING_ORDERS_FORBIDDEN',
          normalizedLotMode: 'parent_lot',
          dbFields: {},
          lotSettings: fallbackSettings,
        };
      }

      if (rawLotSettings.syncSlTp !== undefined && rawLotSettings.syncSlTp !== true) {
        return {
          error: 'SL/TP synchronization is mandatory for student accounts (syncSlTp cannot be false).',
          code: 'STUDENT_SL_TP_SYNC_REQUIRED',
          normalizedLotMode: 'parent_lot',
          dbFields: {},
          lotSettings: fallbackSettings,
        };
      }

      if (
        (rawLotSettings.symbolPrefix !== undefined &&
          rawLotSettings.symbolPrefix !== null &&
          String(rawLotSettings.symbolPrefix).trim() !== '') ||
        (rawLotSettings.symbolSuffix !== undefined &&
          rawLotSettings.symbolSuffix !== null &&
          String(rawLotSettings.symbolSuffix).trim() !== '')
      ) {
        return {
          error: 'Students cannot configure symbolPrefix or symbolSuffix overrides.',
          code: 'STUDENT_SYMBOL_AFFIX_FORBIDDEN',
          normalizedLotMode: 'parent_lot',
          dbFields: {},
          lotSettings: fallbackSettings,
        };
      }

      const allowedStudentKeys = new Set([
        'copyMode',
        'lotMode',
        'mode',
        'customType',
        'multiplier',
        'fixedLot',
        'copyPendingOrders',
        'syncSlTp',
        'symbolPrefix',
        'symbolSuffix',
      ]);
      const rejectedKeys = Object.keys(rawLotSettings).filter(
        (k) => rawLotSettings[k] !== undefined && !allowedStudentKeys.has(k)
      );
      if (rejectedKeys.length > 0) {
        return {
          error: `Students may only select lot size (parent_lot, multiplier, or fixed). Unsupported field(s) rejected: ${rejectedKeys.join(', ')}.`,
          code: 'UNSUPPORTED_STUDENT_LOT_FIELD',
          normalizedLotMode: 'parent_lot',
          dbFields: {},
          lotSettings: fallbackSettings,
        };
      }

      if (rawLotSettings.customType !== undefined && rawLotSettings.customType !== null) {
        const cleanCustom = String(rawLotSettings.customType).trim().toLowerCase();
        if (!['fixed', 'fixed_lot', 'multiplier'].includes(cleanCustom)) {
          return {
            error: `Students may only select parent_lot, multiplier, or fixed lot sizing. Unsupported customType "${cleanCustom}".`,
            code: 'STUDENT_LOT_MODE_RESTRICTED',
            normalizedLotMode: 'parent_lot',
            dbFields: {},
            lotSettings: fallbackSettings,
          };
        }
      }
    }

    const rawCopyMode = String(
      rawLotSettings?.copyMode ??
        rawLotSettings?.lotMode ??
        (rawLotSettings?.mode === 'custom_lot' ? rawLotSettings?.customType : rawLotSettings?.mode) ??
        existingRow?.lot_mode ??
        defaultCopyMode
    )
      .trim()
      .toLowerCase();

    let normalizedLotMode: 'parent_lot' | 'multiplier' | 'fixed' | 'equity_ratio' | 'risk_percent' = 'parent_lot';
    let uiMode: 'parent_lot' | 'custom_lot' = 'parent_lot';
    let uiCustomType: 'fixed' | 'multiplier' | 'equity_ratio' | 'risk_percent' = 'multiplier';

    if (rawCopyMode === 'fixed' || rawCopyMode === 'fixed_lot') {
      normalizedLotMode = 'fixed';
      uiMode = 'custom_lot';
      uiCustomType = 'fixed';
    } else if (rawCopyMode === 'multiplier') {
      normalizedLotMode = 'multiplier';
      uiMode = 'custom_lot';
      uiCustomType = 'multiplier';
    } else if (rawCopyMode === 'equity_ratio') {
      normalizedLotMode = 'equity_ratio';
      uiMode = 'custom_lot';
      uiCustomType = 'equity_ratio';
    } else if (rawCopyMode === 'risk_percent') {
      normalizedLotMode = 'risk_percent';
      uiMode = 'custom_lot';
      uiCustomType = 'risk_percent';
    } else if (rawCopyMode === 'parent_lot') {
      normalizedLotMode = 'parent_lot';
      uiMode = 'parent_lot';
      uiCustomType = 'multiplier';
    } else {
      return {
        error: `Invalid lot mode "${rawCopyMode}". Supported values: parent_lot, multiplier, fixed, equity_ratio, risk_percent.`,
        code: 'INVALID_LOT_MODE',
        normalizedLotMode: 'parent_lot',
        dbFields: {},
        lotSettings: fallbackSettings,
      };
    }

    if (enforceStudent && !['parent_lot', 'fixed', 'multiplier'].includes(normalizedLotMode)) {
      return {
        error: `Students may only select parent_lot, multiplier, or fixed lot sizing modes (requested "${normalizedLotMode}").`,
        code: 'STUDENT_LOT_MODE_RESTRICTED',
        normalizedLotMode: 'parent_lot',
        dbFields: {},
        lotSettings: fallbackSettings,
      };
    }

    const numVal = (v: unknown, fallback: number) => (v !== undefined && v !== null && v !== '' ? Number(v) : fallback);
    const mult = numVal(rawLotSettings?.multiplier, existingRow?.lot_multiplier != null ? Number(existingRow.lot_multiplier) : 1.0);
    const fixed = numVal(rawLotSettings?.fixedLot, existingRow?.fixed_lot != null ? Number(existingRow.fixed_lot) : 0.1);
    const riskPct = enforceStudent
      ? existingRow?.risk_percent != null
        ? Number(existingRow.risk_percent)
        : 1.0
      : numVal(rawLotSettings?.riskPercent, existingRow?.risk_percent != null ? Number(existingRow.risk_percent) : 1.0);
    const maxCap = enforceStudent
      ? existingRow?.max_lot_cap != null
        ? Number(existingRow.max_lot_cap)
        : 50.0
      : numVal(rawLotSettings?.maxLotCap, existingRow?.max_lot_cap != null ? Number(existingRow.max_lot_cap) : 50.0);
    const minClamp = enforceStudent
      ? existingRow?.min_lot_clamp != null
        ? Number(existingRow.min_lot_clamp)
        : 0.01
      : numVal(rawLotSettings?.minLotClamp, existingRow?.min_lot_clamp != null ? Number(existingRow.min_lot_clamp) : 0.01);
    const slippage = enforceStudent
      ? existingRow?.slippage_max_pips != null
        ? Number(existingRow.slippage_max_pips)
        : 3.0
      : numVal(rawLotSettings?.slippageMaxPips, existingRow?.slippage_max_pips != null ? Number(existingRow.slippage_max_pips) : 3.0);
    const maxDd = enforceStudent
      ? existingRow?.max_drawdown_percent != null
        ? Number(existingRow.max_drawdown_percent)
        : 20.0
      : numVal(
          rawLotSettings?.maxDrawdownProtectionPercent ?? rawLotSettings?.maxDrawdownPercent,
          existingRow?.max_drawdown_percent != null ? Number(existingRow.max_drawdown_percent) : 20.0
        );
    const syncSlTp = enforceStudent
      ? true
      : typeof rawLotSettings?.syncSlTp === 'boolean'
      ? rawLotSettings.syncSlTp
      : typeof existingRow?.sync_sl_tp === 'boolean'
      ? existingRow.sync_sl_tp
      : true;
    const copyPendingOrders = enforceStudent
      ? false
      : typeof rawLotSettings?.copyPendingOrders === 'boolean'
      ? rawLotSettings.copyPendingOrders
      : typeof existingRow?.copy_pending_orders === 'boolean'
      ? existingRow.copy_pending_orders
      : false;
    const symbolPrefix = enforceStudent
      ? ''
      : rawLotSettings?.symbolPrefix !== undefined
      ? String(rawLotSettings.symbolPrefix ?? '').trim()
      : String(existingRow?.symbol_prefix ?? '');
    const symbolSuffix = enforceStudent
      ? ''
      : rawLotSettings?.symbolSuffix !== undefined
      ? String(rawLotSettings.symbolSuffix ?? '').trim()
      : String(existingRow?.symbol_suffix ?? '');

    const candidateLotSettings = {
      mode: uiMode,
      customType: uiCustomType,
      fixedLot: fixed,
      multiplier: mult,
      riskPercent: riskPct,
      maxLotCap: maxCap,
      minLotClamp: minClamp,
      maxDrawdownProtectionPercent: maxDd,
      copyPendingOrders,
      syncSlTp,
      slippageMaxPips: slippage,
      symbolPrefix,
      symbolSuffix,
    };

    const validation = RiskEngine.validateLotSettings(candidateLotSettings);
    if (!validation.valid) {
      return {
        error: validation.reason || 'Invalid lot/risk settings.',
        code: 'INVALID_LOT_SETTINGS',
        normalizedLotMode,
        dbFields: {},
        lotSettings: candidateLotSettings,
      };
    }

    if (!Number.isFinite(mult) || mult <= 0 || mult > 100) {
      return {
        error: 'Lot multiplier must be greater than 0 and at most 100.',
        code: 'INVALID_LOT_MULTIPLIER',
        normalizedLotMode,
        dbFields: {},
        lotSettings: candidateLotSettings,
      };
    }
    if (!Number.isFinite(fixed) || fixed < 0.01 || fixed > 100) {
      return {
        error: 'Fixed lot size must be between 0.01 and 100 lots.',
        code: 'INVALID_FIXED_LOT',
        normalizedLotMode,
        dbFields: {},
        lotSettings: candidateLotSettings,
      };
    }

    const specInspection = inspectChildSymbolVerificationState(
      options?.verifiedSymbolSpecs,
      options?.tradingSymbol,
      options?.symbolVerified
    );

    if (normalizedLotMode === 'fixed') {
      const brokerSpecCheck = validateLotAgainstBrokerSpecs(
        fixed,
        options?.verifiedSymbolSpecs,
        options?.tradingSymbol,
        options?.symbolVerified
      );
      if (!brokerSpecCheck.valid) {
        return {
          error: brokerSpecCheck.error || 'Fixed lot violates broker volume limits.',
          code: brokerSpecCheck.code || 'BROKER_VOLUME_INVALID',
          normalizedLotMode,
          dbFields: {},
          lotSettings: candidateLotSettings,
        };
      }
    }

    const lotValidation: LotValidationSummary = {
      status: specInspection.status,
      verified: specInspection.verified,
      tradingSymbol: specInspection.tradingSymbol,
      ...(specInspection.verified && specInspection.brokerLimits
        ? { verifiedBrokerLimits: specInspection.brokerLimits }
        : {}),
      ...(specInspection.verifiedAt ? { verifiedAt: specInspection.verifiedAt } : {}),
      ...(specInspection.warning ? { warning: specInspection.warning } : {}),
    };

    const dbFields = {
      lot_mode: normalizedLotMode,
      lot_multiplier: mult,
      fixed_lot: fixed,
      risk_percent: riskPct,
      max_lot_cap: maxCap,
      min_lot_clamp: minClamp,
      slippage_max_pips: slippage,
      max_drawdown_percent: maxDd,
      sync_sl_tp: syncSlTp,
      copy_pending_orders: copyPendingOrders,
      symbol_prefix: symbolPrefix,
      symbol_suffix: symbolSuffix,
    };

    return {
      normalizedLotMode,
      dbFields,
      lotSettings: candidateLotSettings,
      lotValidation,
    };
  };

  const isMissingRiskColumnError = (err: any): boolean => {
    const msg = String(err?.message || '').toLowerCase();
    return err?.code === '42703' || msg.includes('does not exist') || msg.includes('schema cache');
  };

  const upsertAssignmentByChildAccount = async (
    dbClient: SupabaseClient,
    params: {
      mentorId: string;
      traderId: string;
      parentAccountId: string;
      childAccountId: string;
      dbFields: Record<string, any>;
    }
  ): Promise<{ assignment: any; persistedFields: string[]; error?: string }> => {
    const nowIso = new Date().toISOString();
    const { data: existingRows, error: findErr } = await dbClient
      .from('mentor_assignments')
      .select('*')
      .eq('child_account_id', params.childAccountId);

    if (findErr) {
      return { assignment: null, persistedFields: [], error: findErr.message };
    }

    let targetExisting = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;
    if (!targetExisting) {
      // Check legacy rows for this trader/mentor that lack child_account_id
      const { data: legacyRows } = await dbClient
        .from('mentor_assignments')
        .select('*')
        .eq('mentor_id', params.mentorId)
        .eq('trader_id', params.traderId);
      const legacyNullChild = (legacyRows || []).find((r: any) => !r.child_account_id);
      if (legacyNullChild) targetExisting = legacyNullChild;
    }

    const corePayload = {
      mentor_id: params.mentorId,
      trader_id: params.traderId,
      parent_account_id: params.parentAccountId,
      child_account_id: params.childAccountId,
      status: 'active',
      lot_mode: params.dbFields.lot_mode ?? 'parent_lot',
      lot_multiplier: params.dbFields.lot_multiplier ?? 1.0,
      fixed_lot: params.dbFields.fixed_lot ?? 0.1,
      assigned_at: nowIso,
    };

    const fullPayload = {
      ...corePayload,
      ...params.dbFields,
    };

    if (targetExisting?.id) {
      if (targetExisting.parent_account_id && targetExisting.parent_account_id !== params.parentAccountId) {
        await bridgeStore.cancelQueuedOpenInstructions(dbClient, {
          childAccountId: params.childAccountId,
          parentAccountId: targetExisting.parent_account_id,
          reason: 'Reassigned child account to a different mentor parent account',
        });
      }

      const nextEpoch = (Number(targetExisting.activation_epoch) || 1) + 1;
      const boundaryPayload = {
        ...fullPayload,
        activated_at: nowIso,
        activation_epoch: nextEpoch,
        resumed_at: nowIso,
        suspended_by: null,
        suspended_at: null,
        suspension_reason: null,
        paused_at: null,
        pause_reason: null,
      };

      const { data: updated, error: updErr } = await dbClient
        .from('mentor_assignments')
        .update(boundaryPayload)
        .eq('id', targetExisting.id)
        .select('*')
        .single();

      if (!updErr) {
        return { assignment: updated, persistedFields: Object.keys(params.dbFields) };
      }
      if (isMissingRiskColumnError(updErr)) {
        const { data: riskOnlyUpd, error: riskOnlyErr } = await dbClient
          .from('mentor_assignments')
          .update(fullPayload)
          .eq('id', targetExisting.id)
          .select('*')
          .single();
        if (!riskOnlyErr) {
          return { assignment: riskOnlyUpd, persistedFields: Object.keys(params.dbFields) };
        }
        if (isMissingRiskColumnError(riskOnlyErr)) {
          const { data: fallbackUpd, error: fallbackErr } = await dbClient
            .from('mentor_assignments')
            .update(corePayload)
            .eq('id', targetExisting.id)
            .select('*')
            .single();
          if (fallbackErr) return { assignment: null, persistedFields: [], error: fallbackErr.message };
          return { assignment: fallbackUpd, persistedFields: ['lot_mode', 'lot_multiplier', 'fixed_lot'] };
        }
        return { assignment: null, persistedFields: [], error: riskOnlyErr.message };
      }
      return { assignment: null, persistedFields: [], error: updErr.message };
    }

    const insertRow = {
      id: crypto.randomUUID(),
      ...fullPayload,
      activated_at: nowIso,
      activation_epoch: 1,
    };
    const { data: inserted, error: insErr } = await dbClient
      .from('mentor_assignments')
      .insert([insertRow])
      .select('*')
      .single();

    if (!insErr) {
      return { assignment: inserted, persistedFields: Object.keys(params.dbFields) };
    }
    if (isMissingRiskColumnError(insErr)) {
      const riskOnlyInsertRow = { id: crypto.randomUUID(), ...fullPayload };
      const { data: riskOnlyIns, error: riskOnlyErr } = await dbClient
        .from('mentor_assignments')
        .insert([riskOnlyInsertRow])
        .select('*')
        .single();
      if (!riskOnlyErr) {
        return { assignment: riskOnlyIns, persistedFields: Object.keys(params.dbFields) };
      }
      if (isMissingRiskColumnError(riskOnlyErr)) {
        const fallbackRow = { id: crypto.randomUUID(), ...corePayload };
        const { data: fallbackIns, error: fallbackErr } = await dbClient
          .from('mentor_assignments')
          .insert([fallbackRow])
          .select('*')
          .single();
        if (fallbackErr) return { assignment: null, persistedFields: [], error: fallbackErr.message };
        return { assignment: fallbackIns, persistedFields: ['lot_mode', 'lot_multiplier', 'fixed_lot'] };
      }
      return { assignment: null, persistedFields: [], error: riskOnlyErr.message };
    }
    return { assignment: null, persistedFields: [], error: insErr.message };
  };

  /**
  /**
   * Terminal Authentication Middleware / Helper
   * Validates device/terminal token strictly via headers (X-Terminal-Token or Authorization: Bearer ts_...).
   * Query-string token authentication is strictly forbidden.
   * Requires server-side SUPABASE_SERVICE_ROLE_KEY for durable database validation.
   */
  const authenticateTerminal = async (
    req: Request,
    options?: AuthenticateTerminalOptions
  ): Promise<{ terminal: RegisteredTerminal | null; dbClient?: SupabaseClient; error?: string; code?: string; status?: number }> => {
    if (typeof req.query?.token === 'string' && req.query.token.trim().length > 0 && !req.headers['x-terminal-token']) {
      return {
        terminal: null,
        error: 'Unauthorized: Query-string terminal tokens are disabled. Pass token via X-Terminal-Token header.',
        status: 401,
      };
    }

    const rawToken = (
      req.headers['x-terminal-token'] ||
      (typeof req.headers['authorization'] === 'string' && req.headers['authorization'].startsWith('Bearer ts_')
        ? req.headers['authorization'].replace(/^Bearer\s+/i, '')
        : undefined)
    )?.toString().trim();

    if (!rawToken) {
      return {
        terminal: null,
        error: 'Unauthorized: Missing terminal token in X-Terminal-Token header.',
        status: 401,
      };
    }

    const dbClient = getServiceRoleClient();
    if (!dbClient) {
      return {
        terminal: null,
        code: 'SUPABASE_SERVICE_ROLE_MISSING',
        error: 'Server Configuration Error: SUPABASE_SERVICE_ROLE_KEY is required for durable MT5 bridge authentication and persistence.',
        status: 503,
      };
    }

    const terminal = await bridgeStore.authenticateTerminal(rawToken, dbClient, options);
    if (!terminal) {
      return {
        terminal: null,
        error: 'Unauthorized: Invalid or unverified terminal authentication token.',
        status: 401,
      };
    }

    // Verify claimed account number against authoritative terminal registration
    const claimedAccountNumber = (req.body?.account_number || req.headers['x-account-number'])?.toString().trim();
    if (claimedAccountNumber && claimedAccountNumber !== terminal.accountNumber) {
      return {
        terminal: null,
        error: `Security violation: Claimed account number (${claimedAccountNumber}) does not match authenticated terminal record (${terminal.accountNumber}).`,
        status: 403,
      };
    }

    return { terminal, dbClient };
  };

  /**
   * Helper to safely read MQL5 source files across Node and Vercel environments
   */
  const getMql5Source = (fileName: string): string => {
    const candidatePaths = [
      path.resolve(process.cwd(), 'public', 'mql5', fileName),
      path.resolve(process.cwd(), 'dist', 'mql5', fileName),
      path.resolve(__dirname, '..', '..', 'public', 'mql5', fileName),
    ];
    for (const p of candidatePaths) {
      try {
        if (fs.existsSync(p)) {
          return fs.readFileSync(p, 'utf-8');
        }
      } catch (_) {}
    }
    return '';
  };

  /**
   * 1. Bridge Status & Terminal Health Check
   * GET /api/v1/bridge/status
   * Protected: Requires either a valid MT5 terminal token OR a verified Admin JWT.
   */
  registerRoute('get', '/api/v1/bridge/status', async (req: Request, res: Response) => {
    const hasTerminalAuth = Boolean(
      req.headers['x-terminal-token'] ||
      (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ts_'))
    );

    let authResult: { terminal: RegisteredTerminal | null; dbClient?: SupabaseClient; error?: string; code?: string; status?: number } = { terminal: null };
    if (hasTerminalAuth) {
      authResult = await authenticateTerminal(req);
      if (!authResult.terminal) {
        return res.status(authResult.status || 401).json({
          success: false,
          ...(authResult.code ? { code: authResult.code } : {}),
          error: authResult.error,
        });
      }
    } else {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
      if (!caller) return;
    }

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    const mappings = await bridgeStore.getTradeMappings(dbClient);

    let dbOperational = false;
    let dbLatencyMs: number | null = null;
    let dbError: string | null = null;
    const tableVerification = {
      bridgeInstructions: false,
      tradeMappings: false,
      bridgeSyncLogs: false,
      mt5Accounts: false,
      claimPendingRpc: false,
    };

    const pingStart = Date.now();
    let activeTerminalsCount = 0;
    let staleTerminalsCount = 0;
    let disconnectedTerminalsCount = 0;
    let totalTerminalsCount = 0;
    let pendingInstructionsCount = 0;
    const failedMappingsCount = mappings.filter(
      (m) => m.status !== 'EXECUTED' && m.status !== 'CLOSED' && m.status !== 'PENDING'
    ).length;
    const executedLatencies = mappings
      .filter((m) => (m.status === 'EXECUTED' || m.status === 'CLOSED') && m.latencyMs > 0)
      .map((m) => m.latencyMs);
    const averageCopyLatencyMs =
      executedLatencies.length > 0
        ? Math.round(executedLatencies.reduce((sum, v) => sum + v, 0) / executedLatencies.length)
        : 0;

    try {
      const [instRes, mapRes, logRes, accRes, rpcRes, allAccsRes, pendingInstRes] = await Promise.all([
        dbClient.from('bridge_instructions').select('id').limit(1),
        dbClient.from('trade_mappings').select('id').limit(1),
        dbClient.from('bridge_sync_logs').select('id').limit(1),
        dbClient.from('mt5_accounts').select('id, terminal_token_hash').limit(1),
        dbClient.rpc('claim_pending_instructions', {
          p_child_account_id: '00000000-0000-0000-0000-000000000000',
          p_limit: 0,
          p_lease_seconds: 15,
        }),
        dbClient.from('mt5_accounts').select('id, connection_status, last_sync, error_message'),
        dbClient.from('bridge_instructions').select('id, status').in('status', ['QUEUED', 'IN_FLIGHT']),
      ]);

      dbLatencyMs = Date.now() - pingStart;
      tableVerification.bridgeInstructions = !instRes.error;
      tableVerification.tradeMappings = !mapRes.error;
      tableVerification.bridgeSyncLogs = !logRes.error;
      tableVerification.mt5Accounts = !accRes.error;
      tableVerification.claimPendingRpc = !rpcRes.error;

      if (!allAccsRes.error && Array.isArray(allAccsRes.data)) {
        totalTerminalsCount = allAccsRes.data.length;
        const nowMs = Date.now();
        for (const acc of allAccsRes.data) {
          const eff = computeEffectiveConnectionStatus(
            acc.connection_status,
            acc.last_sync,
            acc.error_message,
            nowMs
          );
          if (eff.effectiveStatus === 'connected') {
            activeTerminalsCount += 1;
          } else {
            disconnectedTerminalsCount += 1;
            if (eff.isStale) staleTerminalsCount += 1;
          }
        }
      }

      if (!pendingInstRes.error && Array.isArray(pendingInstRes.data)) {
        pendingInstructionsCount = pendingInstRes.data.length;
      }

      if (!instRes.error && !mapRes.error && !rpcRes.error) {
        dbOperational = true;
      } else {
        dbError =
          instRes.error?.message ||
          mapRes.error?.message ||
          rpcRes.error?.message ||
          'Database schema tables or RPC not found';
      }
    } catch (err: any) {
      dbError = err.message || 'Database ping exception';
    }

    res.json({
      status: 'ok',
      service: 'TradeSync MT5 Bridge Server',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      databasePersistence: dbOperational,
      databaseDiagnostics: {
        configured: Boolean(supabaseUrl),
        hasServiceRole: true,
        connected: Boolean(dbLatencyMs !== null && !dbError),
        latencyMs: dbLatencyMs,
        tablesVerified: tableVerification,
        error: dbError,
      },
      bridgeTelemetry: {
        totalTerminalsCount,
        activeTerminalsCount,
        staleTerminalsCount,
        disconnectedTerminalsCount,
        pendingInstructionsCount,
        failedMappingsCount,
        averageCopyLatencyMs,
      },
      authenticatedTerminal: authResult.terminal
        ? {
            accountId: authResult.terminal.accountId,
            accountRole: authResult.terminal.accountRole,
            accountNumber: authResult.terminal.accountNumber,
            brokerServer: authResult.terminal.brokerServer,
            isDurableDb: authResult.terminal.isDurableDb,
          }
        : null,
      activeTradeMappingsCount: mappings.length,
    });
  });

  /**
   * 1b. Authenticated Terminal Heartbeat
   * POST /api/v1/bridge/heartbeat
   * Enforces terminal-token authentication, Demo-only tradeMode guard, and persists optional account telemetry.
   */
  registerRoute('post', '/api/v1/bridge/heartbeat', async (req: Request, res: Response) => {
    const rawTradeMode = req.body?.tradeMode ?? req.body?.trade_mode;
    if (rawTradeMode != null && String(rawTradeMode).trim() !== '' && String(rawTradeMode).trim().toLowerCase() !== 'demo') {
      const dbClient = getServiceRoleClient();
      const accNum = (req.body?.account_number || req.headers['x-account-number'] || '').toString().trim();
      if (dbClient) {
        await bridgeStore.addSyncLog(
          {
            eventType: 'DEMO_ONLY_SAFETY_BLOCK',
            level: 'error',
            details: `Blocked non-DEMO heartbeat (tradeMode=${String(rawTradeMode)})${accNum ? ` for account #${accNum}` : ''}.`,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: null,
          actorRole: 'system',
          action: 'DEMO_ONLY_SAFETY_BLOCK',
          targetType: 'mt5_accounts',
          targetId: accNum || null,
          result: 'denied',
          details: `Blocked non-DEMO heartbeat (tradeMode=${String(rawTradeMode)})${accNum ? ` for account #${accNum}` : ''}.`,
        });
      }
      return res.status(403).json({
        success: false,
        code: 'DEMO_ONLY_SAFETY_BLOCK',
        error: `Safety block: TradeSync bridge only accepts DEMO terminal heartbeats (received ${String(rawTradeMode)}).`,
      });
    }

    const telemetry: TerminalHeartbeatTelemetry = {};
    const parseFiniteNum = (val: unknown): { present: boolean; valid: boolean; value?: number } => {
      if (val === null || val === undefined || val === '') return { present: false, valid: true };
      const n = Number(val);
      return { present: true, valid: Number.isFinite(n), value: Number.isFinite(n) ? n : undefined };
    };

    const balanceParsed = parseFiniteNum(req.body?.balance);
    const equityParsed = parseFiniteNum(req.body?.equity);
    const marginParsed = parseFiniteNum(req.body?.margin);
    const freeMarginParsed = parseFiniteNum(req.body?.freeMargin ?? req.body?.free_margin);
    const pingParsed = parseFiniteNum(req.body?.pingMs ?? req.body?.ping_ms);
    const leverageParsed = parseFiniteNum(req.body?.leverage);
    const rawCurrency = req.body?.currency;
    const autoTradeRaw = req.body?.autoTradingEnabled ?? req.body?.auto_trading_enabled;

    if (balanceParsed.present && (!balanceParsed.valid || (balanceParsed.value ?? -1) < 0)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_TELEMETRY',
        error: 'Invalid balance telemetry: must be a finite number >= 0.',
      });
    }
    if (equityParsed.present && (!equityParsed.valid || (equityParsed.value ?? -1) < 0)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_TELEMETRY',
        error: 'Invalid equity telemetry: must be a finite number >= 0.',
      });
    }

    const rawSpecs = req.body?.symbolSpecs ?? req.body?.verifiedSymbolSpecs ?? req.body?.verified_symbol_specs;
    if (rawSpecs !== undefined && rawSpecs !== null) {
      const normalizedSpecs: Record<string, VerifiedSymbolSpec> = {};
      const entries: Array<[string, any]> = Array.isArray(rawSpecs)
        ? rawSpecs.map((item: any) => [String(item?.symbol || '').trim(), item])
        : typeof rawSpecs === 'object'
        ? Object.entries(rawSpecs)
        : [];

      if (!Array.isArray(rawSpecs) && typeof rawSpecs !== 'object') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_SYMBOL_SPECS',
          error: 'Invalid symbolSpecs payload: expected an object keyed by symbol or an array of specs.',
        });
      }

      for (const [rawSym, specObj] of entries) {
        const sym = String(rawSym || '').trim();
        const minLot = Number(specObj?.minLot ?? specObj?.volumeMin ?? specObj?.min_lot);
        const maxLot = Number(specObj?.maxLot ?? specObj?.volumeMax ?? specObj?.max_lot);
        const lotStep = Number(specObj?.lotStep ?? specObj?.volumeStep ?? specObj?.lot_step);
        if (
          !sym ||
          !Number.isFinite(minLot) ||
          minLot <= 0 ||
          !Number.isFinite(maxLot) ||
          maxLot < minLot ||
          !Number.isFinite(lotStep) ||
          lotStep <= 0
        ) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_SYMBOL_SPECS',
            error: `Invalid broker symbol specification for "${sym || 'unknown'}": minLot > 0, maxLot >= minLot, and lotStep > 0 are required.`,
          });
        }
        const contractSize = Number(specObj?.contractSize ?? specObj?.contract_size);
        const digits = Number(specObj?.digits);
        normalizedSpecs[sym] = {
          minLot,
          maxLot,
          lotStep,
          ...(Number.isFinite(contractSize) && contractSize > 0 ? { contractSize } : {}),
          ...(Number.isFinite(digits) && digits >= 0 ? { digits: Math.round(digits) } : {}),
        };
      }

      if (entries.length === 0) {
        telemetry.symbolSpecsExplicitlyEmpty = true;
      } else if (Object.keys(normalizedSpecs).length > 0) {
        telemetry.verifiedSymbolSpecs = normalizedSpecs;
      }
    }

    if (balanceParsed.valid && balanceParsed.value !== undefined) telemetry.balance = balanceParsed.value;
    if (equityParsed.valid && equityParsed.value !== undefined) telemetry.equity = equityParsed.value;
    if (marginParsed.valid && marginParsed.value !== undefined && marginParsed.value >= 0) telemetry.margin = marginParsed.value;
    if (freeMarginParsed.valid && freeMarginParsed.value !== undefined) telemetry.freeMargin = freeMarginParsed.value;
    if (pingParsed.valid && pingParsed.value !== undefined && pingParsed.value >= 0) telemetry.pingMs = Math.round(pingParsed.value);
    if (leverageParsed.valid && leverageParsed.value !== undefined && leverageParsed.value > 0) {
      telemetry.leverage = Math.round(leverageParsed.value);
    }
    if (typeof rawCurrency === 'string' && /^[A-Z0-9]{2,10}$/i.test(rawCurrency.trim())) {
      telemetry.currency = rawCurrency.trim().toUpperCase();
    }
    if (typeof autoTradeRaw === 'boolean') telemetry.autoTradingEnabled = autoTradeRaw;

    const auth = await authenticateTerminal(req, { touchDb: 'always', telemetry });
    if (!auth.terminal) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.code ? { code: auth.code } : {}),
        error: auth.error || 'Unauthorized: Invalid or unverified terminal authentication token.',
      });
    }

    const dbClient = auth.dbClient || getServiceRoleClient() || undefined;
    let hysteresis: { pausedCount: number; resumedCount: number; cancelledOpenCount: number } | undefined;
    if (auth.terminal.accountRole === 'child' && telemetry.balance !== undefined && dbClient) {
      hysteresis = await bridgeStore.evaluateChildBalanceHysteresis(
        dbClient,
        auth.terminal.accountId,
        telemetry.balance,
        auth.terminal.lastSeenAt
      );
    }

    if (telemetry.symbolSpecsExplicitlyEmpty && auth.terminal.previousSymbolVerified && !auth.terminal.symbolVerified) {
      await bridgeStore.addSyncLog(
        {
          eventType: 'GOLD_SYMBOL_VERIFICATION_INVALIDATED',
          level: 'warn',
          details: `EA heartbeat for terminal #${auth.terminal.accountNumber} explicitly sent empty symbolSpecs; cleared previous symbol verification for "${auth.terminal.tradingSymbol || 'unset'}".`,
        },
        dbClient
      );
    }

    if (auth.terminal.previousConnectionStatus !== 'connected') {
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_TERMINAL_CONNECTED',
          level: 'success',
          details: `${auth.terminal.accountRole.toUpperCase()} MT5 Demo terminal #${auth.terminal.accountNumber} (${auth.terminal.brokerServer}) connected via EA heartbeat.`,
          latencyMs: auth.terminal.pingMs,
        },
        dbClient
      );
    }

    return res.status(200).json({
      success: true,
      accountId: auth.terminal.accountId,
      accountRole: auth.terminal.accountRole,
      accountNumber: auth.terminal.accountNumber,
      brokerServer: auth.terminal.brokerServer,
      tradingSymbol: auth.terminal.tradingSymbol ?? null,
      symbolVerified: Boolean(auth.terminal.symbolVerified),
      symbolVerifiedAt: auth.terminal.symbolVerifiedAt ?? null,
      connectionStatus: 'connected',
      lastSync: auth.terminal.lastSeenAt,
      telemetry,
      ...(hysteresis ? { hysteresis } : {}),
    });
  });

  /**
   * 2. Provision or Refresh Terminal Authentication Token
   * POST /api/v1/bridge/terminals/token
   * Protected: Requires active Admin or owning tenant user + durable service-role DB.
   */
  registerRoute('post', '/api/v1/bridge/terminals/token', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const { accountId } = req.body;
      if (!accountId || !isValidUUID(accountId)) {
        return res.status(400).json({ success: false, error: 'Invalid or missing accountId UUID in request body.' });
      }

      const { data: dbAcc, error: accErr } = await dbClient
        .from('mt5_accounts')
        .select('id, user_id, account_role, account_type, account_number, broker_server, broker_name')
        .eq('id', accountId)
        .maybeSingle();

      if (accErr) {
        return res.status(500).json({ success: false, error: `Failed to verify target account: ${accErr.message}` });
      }

      if (!dbAcc) {
        return res.status(404).json({ success: false, error: 'MT5 account not found in database.' });
      }

      // Enforce Admin or Tenant Ownership
      if (!caller.isVerifiedAdmin && dbAcc.user_id !== caller.user.id) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'TERMINAL_TOKEN_ROTATED',
          targetType: 'mt5_accounts',
          targetId: dbAcc.id,
          result: 'denied',
          details: `Denied unauthorized terminal token rotation attempt on account #${dbAcc.account_number}.`,
        });
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only an administrator or the owning account holder may provision or rotate terminal tokens.',
        });
      }

      if (dbAcc.account_type !== 'demo') {
        await bridgeStore.addSyncLog(
          {
            eventType: 'DEMO_ONLY_SAFETY_BLOCK',
            level: 'error',
            details: `Blocked terminal token provisioning/rotation for non-DEMO MT5 account #${dbAcc.account_number} (account_type=${String(dbAcc.account_type)}).`,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'TERMINAL_TOKEN_ROTATED',
          targetType: 'mt5_accounts',
          targetId: dbAcc.id,
          result: 'denied',
          details: `Blocked terminal token provisioning/rotation on non-DEMO account #${dbAcc.account_number} (account_type=${String(dbAcc.account_type)}).`,
        });
        return res.status(403).json({
          success: false,
          code: 'DEMO_ONLY_SAFETY_BLOCK',
          error: 'Safety block: Terminal tokens can only be provisioned or rotated for Demo MT5 accounts (account_type = demo).',
        });
      }

      const targetRole: 'parent' | 'child' = dbAcc.account_role === 'parent' ? 'parent' : 'child';
      const rawToken = BridgeStore.generateSecureToken(targetRole === 'parent' ? 'ts_parent' : 'ts_child');

      const terminal = await bridgeStore.registerTerminal(
        rawToken,
        {
          accountId: dbAcc.id,
          userId: dbAcc.user_id,
          accountRole: targetRole,
          accountNumber: String(dbAcc.account_number),
          brokerServer: String(dbAcc.broker_server || ''),
          brokerName: String(dbAcc.broker_name || 'MetaTrader 5'),
        },
        dbClient
      );

      if (!terminal.isDurableDb) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'admin',
          action: 'TERMINAL_TOKEN_ROTATED',
          targetType: 'mt5_accounts',
          targetId: dbAcc.id,
          result: 'failed',
          details: `Failed to persist rotated token hash for account #${dbAcc.account_number}.`,
        });
        return res.status(500).json({
          success: false,
          error: 'Failed to persist terminal token hash to Supabase mt5_accounts.',
        });
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'TERMINAL_TOKEN_ROTATED',
          level: 'info',
          details: `Rotated terminal authentication token (${terminal.rawTokenPrefix}) for ${targetRole.toUpperCase()} account #${dbAcc.account_number}.`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'admin',
        action: 'TERMINAL_TOKEN_ROTATED',
        targetType: 'mt5_accounts',
        targetId: dbAcc.id,
        result: 'success',
        details: `Issued/rotated terminal token (${terminal.rawTokenPrefix}) for ${targetRole} MT5 account #${dbAcc.account_number}.`,
      });

      return res.status(200).json({
        success: true,
        terminalToken: rawToken,
        tokenPrefix: terminal.rawTokenPrefix,
        accountId: terminal.accountId,
        accountRole: terminal.accountRole,
        accountNumber: terminal.accountNumber,
        brokerServer: terminal.brokerServer,
        brokerName: terminal.brokerName,
        isDurableDb: terminal.isDurableDb,
        instructions: `Paste this token into the 'InpTerminalToken' parameter in your MT5 Expert Advisor.`,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Token generation failed' });
    }
  });

  /**
   * 2b. Admin MT5 Account Registration Endpoint
   * POST /api/v1/admin/accounts/register
   * Protected: Verified active Super Admin + durable service-role DB required.
   */
  registerRoute('post', '/api/v1/admin/accounts/register', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const {
        accountRole = 'parent',
        brokerName = 'XM',
        brokerId,
        tradingSymbol,
        brokerServer,
        accountNumber,
        accountType = 'demo',
        balance,
        equity,
        currency,
        leverage,
        userId,
        parentAccountId,
        lotSettings,
      } = req.body;

      if (!accountNumber || !String(accountNumber).trim()) {
        return res.status(400).json({ success: false, error: 'Account number is required' });
      }

      if (!brokerServer || !String(brokerServer).trim()) {
        return res.status(400).json({ success: false, error: 'MT5 Broker Server name is required (e.g. xmglobal_mt5 7)' });
      }

      if (String(accountType).trim().toLowerCase() !== 'demo') {
        await bridgeStore.addSyncLog(
          {
            eventType: 'DEMO_ONLY_SAFETY_BLOCK',
            level: 'error',
            details: `Blocked admin attempt to register non-DEMO MT5 account #${String(accountNumber).trim()} (accountType=${String(accountType)}).`,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_MT5_ACCOUNT_REGISTERED',
          targetType: 'mt5_accounts',
          result: 'denied',
          details: `Blocked non-DEMO MT5 registration for #${String(accountNumber).trim()} (accountType=${String(accountType)}).`,
        });
        return res.status(403).json({
          success: false,
          code: 'DEMO_ONLY_SAFETY_BLOCK',
          error: 'Safety block: TradeSync MT5 currently operates in Demo-Only mode. Only demo MT5 accounts are permitted.',
        });
      }

      const normalizedAccountType = 'demo' as const;
      const role: 'parent' | 'child' = accountRole === 'parent' ? 'parent' : 'child';
      const cleanAccNumber = String(accountNumber).trim();
      const cleanBrokerServer = String(brokerServer).trim();
      const cleanBrokerName = String(brokerName || 'XM').trim();

      let targetUserId: string | null = null;
      if (userId !== undefined && userId !== null && String(userId).trim() !== '') {
        if (!isValidUUID(userId)) {
          return res.status(400).json({ success: false, error: 'Invalid userId: must be a valid RFC 4122 UUID.' });
        }
        const { data: explicitProf, error: explicitErr } = await dbClient
          .from('profiles')
          .select('id, role, status')
          .eq('id', String(userId).trim())
          .maybeSingle();

        if (explicitErr) {
          return res.status(500).json({ success: false, error: `Failed to verify target userId: ${explicitErr.message}` });
        }
        if (!explicitProf) {
          return res.status(404).json({ success: false, error: 'Target userId profile not found in public.profiles.' });
        }
        if (explicitProf.status !== 'active') {
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: 'admin',
            action: 'ADMIN_MT5_ACCOUNT_REGISTERED',
            targetType: 'mt5_accounts',
            targetId: explicitProf.id,
            result: 'denied',
            details: `Blocked admin MT5 registration: target user ${explicitProf.id} has status=${explicitProf.status}.`,
          });
          return res.status(403).json({
            success: false,
            code: 'TARGET_USER_INACTIVE',
            error: `Target user profile is ${explicitProf.status}. Only active profiles can own MT5 accounts.`,
          });
        }
        if (role === 'parent' && explicitProf.role !== 'mentor') {
          return res.status(400).json({
            success: false,
            code: 'INVALID_MENTOR_ROLE',
            error: `Parent accounts can only be assigned to a verified active mentor profile (role = "mentor"). Provided profile has role "${explicitProf.role}".`,
          });
        }
        if (role === 'child' && explicitProf.role !== 'trader') {
          return res.status(400).json({
            success: false,
            code: 'INVALID_TRADER_ROLE',
            error: `Child accounts must belong to a verified active trader profile (role = "trader"). Provided profile has role "${explicitProf.role}".`,
          });
        }
        targetUserId = explicitProf.id;
      } else {
        const requiredProfileRole = role === 'parent' ? 'mentor' : 'trader';
        const { data: matchedProfiles, error: profQueryErr } = await dbClient
          .from('profiles')
          .select('id, role, status')
          .eq('status', 'active')
          .eq('role', requiredProfileRole)
          .limit(1);

        if (profQueryErr) {
          return res.status(500).json({
            success: false,
            error: `Failed to query verified ${requiredProfileRole} profiles: ${profQueryErr.message}`,
          });
        }

        if (!matchedProfiles || matchedProfiles.length === 0) {
          return res.status(400).json({
            success: false,
            code: role === 'parent' ? 'NO_ACTIVE_MENTOR' : 'NO_ACTIVE_TRADER',
            error:
              role === 'parent'
                ? 'No verified active mentor profile found. Please provision or approve a mentor (role = "mentor") before registering a Parent account.'
                : 'No active trader profile found. Please approve an active trader (role = "trader") before registering a Child account.',
          });
        }

        targetUserId = matchedProfiles[0].id;
      }

      let parsedBalance: number | undefined;
      if (balance !== undefined) {
        const balanceValidation = parseStrictNonNegativeBalance(balance, 'Balance');
        if (!balanceValidation.valid || balanceValidation.value === undefined) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_BALANCE',
            error: balanceValidation.error || 'Balance must be a valid non-negative number.',
          });
        }
        parsedBalance = balanceValidation.value;
      }

      let parsedEquity: number | undefined = parsedBalance;
      if (equity !== undefined) {
        const equityValidation = parseStrictNonNegativeBalance(equity, 'Equity');
        if (!equityValidation.valid || equityValidation.value === undefined) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_BALANCE',
            error: equityValidation.error || 'Equity must be a valid non-negative number.',
          });
        }
        parsedEquity = equityValidation.value;
      }

      const normalizedCurrency =
        currency !== undefined && currency !== null && String(currency).trim() !== ''
          ? String(currency).trim().toUpperCase()
          : undefined;
      const parsedLeverage =
        leverage !== undefined &&
        leverage !== null &&
        String(leverage).trim() !== '' &&
        Number.isFinite(Number(leverage)) &&
        Number(leverage) > 0
          ? Math.round(Number(leverage))
          : undefined;

      let parsedLotConfig = parseAndValidateAssignmentLotFields(role === 'child' ? lotSettings : undefined, null, 'parent_lot', {
        tradingSymbol: tradingSymbol ? String(tradingSymbol).trim() : undefined,
        symbolVerified: false,
      });
      if (role === 'child' && parsedLotConfig.error) {
        return res.status(400).json({
          success: false,
          code: parsedLotConfig.code || 'INVALID_LOT_SETTINGS',
          error: parsedLotConfig.error,
        });
      }

      let verifiedParentAcc: { id: string; user_id: string; account_role: string } | null = null;
      const hasParentLinkRequest =
        role === 'child' && parentAccountId !== undefined && parentAccountId !== null && String(parentAccountId).trim() !== '';

      if (hasParentLinkRequest) {
        const cleanParentId = String(parentAccountId).trim();
        if (!isValidUUID(cleanParentId)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_PARENT_ACCOUNT_ID',
            error: 'Invalid parentAccountId: must be a valid RFC 4122 UUID.',
          });
        }

        const { data: parentAcc, error: parentLookupErr } = await dbClient
          .from('mt5_accounts')
          .select('id, user_id, account_role, account_type')
          .eq('id', cleanParentId)
          .maybeSingle();

        if (parentLookupErr) {
          return res.status(500).json({
            success: false,
            error: `Failed to verify parent MT5 account: ${parentLookupErr.message}`,
          });
        }

        if (!parentAcc) {
          return res.status(404).json({
            success: false,
            code: 'PARENT_ACCOUNT_NOT_FOUND',
            error: `Parent MT5 account "${cleanParentId}" was not found.`,
          });
        }

        if (parentAcc.account_role !== 'parent') {
          return res.status(400).json({
            success: false,
            code: 'INVALID_PARENT_ACCOUNT_ROLE',
            error: `Target MT5 account "${cleanParentId}" has role "${parentAcc.account_role}", not "parent".`,
          });
        }

        if (parentAcc.account_type !== 'demo') {
          await bridgeStore.addSyncLog(
            {
              eventType: 'DEMO_ONLY_SAFETY_BLOCK',
              level: 'error',
              details: `Blocked admin registration linking child #${cleanAccNumber} to non-DEMO parent ${cleanParentId}.`,
            },
            dbClient
          );
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: 'admin',
            action: 'ADMIN_MT5_ACCOUNT_REGISTERED',
            targetType: 'mt5_accounts',
            targetId: cleanParentId,
            result: 'denied',
            details: `Blocked child #${cleanAccNumber} registration: parent ${cleanParentId} is non-DEMO.`,
          });
          return res.status(403).json({
            success: false,
            code: 'DEMO_ONLY_SAFETY_BLOCK',
            error: 'Safety block: Parent account must be a DEMO MT5 account.',
          });
        }

        const { data: parentOwnerProf, error: parentOwnerErr } = await dbClient
          .from('profiles')
          .select('id, role, status')
          .eq('id', parentAcc.user_id)
          .maybeSingle();

        if (parentOwnerErr) {
          return res.status(500).json({
            success: false,
            error: `Failed to verify parent account mentor profile: ${parentOwnerErr.message}`,
          });
        }

        if (!parentOwnerProf || parentOwnerProf.role !== 'mentor' || parentOwnerProf.status !== 'active') {
          return res.status(400).json({
            success: false,
            code: 'PARENT_MENTOR_NOT_VERIFIED',
            error: `Parent MT5 account "${cleanParentId}" is not owned by a verified active mentor (role = "mentor", status = "active").`,
          });
        }

        if (parentAcc.user_id === targetUserId) {
          return res.status(400).json({
            success: false,
            code: 'SELF_ASSIGNMENT_FORBIDDEN',
            error: 'Security error: A user cannot be assigned as their own mentor.',
          });
        }

        verifiedParentAcc = parentAcc;
      }

      const rawToken = BridgeStore.generateSecureToken(role === 'parent' ? 'ts_parent' : 'ts_child');
      const tokenHash = BridgeStore.hashToken(rawToken);
      const tokenPrefix = rawToken.substring(0, 12) + '...';

      let accountId = crypto.randomUUID();

      const { data: existingAcc, error: existErr } = await dbClient
        .from('mt5_accounts')
        .select('id, user_id, balance, equity, currency, leverage')
        .eq('account_number', cleanAccNumber)
        .eq('broker_server', cleanBrokerServer)
        .maybeSingle();

      if (existErr) {
        return res.status(500).json({ success: false, error: `Database lookup error: ${existErr.message}` });
      }

      if (verifiedParentAcc && existingAcc && verifiedParentAcc.id === existingAcc.id) {
        return res.status(400).json({
          success: false,
          code: 'SELF_ASSIGNMENT_FORBIDDEN',
          error: 'Security error: An MT5 account cannot be assigned as its own parent.',
        });
      }

      let resolvedBrokerId: string | null = brokerId && isValidUUID(brokerId) ? String(brokerId).trim() : null;
      let resolvedBrokerName = cleanBrokerName;
      const explicitTradingSymbol = tradingSymbol != null ? String(tradingSymbol).trim() : '';
      let resolvedTradingSymbol = explicitTradingSymbol || 'XAUUSD';
      // Never mark a symbol verified without live EA heartbeat symbolSpecs evidence.
      const resolvedSymbolVerified = false;

      if (resolvedBrokerId) {
        const { data: bRow, error: bErr } = await dbClient
          .from('brokers')
          .select('id, name, is_active')
          .eq('id', resolvedBrokerId)
          .maybeSingle();
        if (!bErr && bRow) {
          resolvedBrokerName = bRow.name;
          const { data: syms } = await dbClient
            .from('broker_symbols')
            .select('symbol_code, is_active, is_verified')
            .eq('broker_id', resolvedBrokerId)
            .eq('is_active', true);
          if (syms && syms.length > 0) {
            if (explicitTradingSymbol) {
              const matchedSym = syms.find((s: any) => s.symbol_code === resolvedTradingSymbol);
              if (!matchedSym) {
                return res.status(400).json({
                  success: false,
                  code: 'INVALID_BROKER_SYMBOL',
                  error: `Symbol "${resolvedTradingSymbol}" is not in the active Gold symbol list for ${bRow.name}. Allowed: ${syms.map((s: any) => s.symbol_code).join(', ')}.`,
                });
              }
            } else {
              resolvedTradingSymbol = String(syms[0].symbol_code || 'XAUUSD').trim();
            }
          }
        }
      }

      if (explicitTradingSymbol && !RiskEngine.isGoldSymbol(resolvedTradingSymbol)) {
        return res.status(400).json({
          success: false,
          code: 'UNSUPPORTED_GOLD_SYMBOL',
          error: `Unsupported Gold symbol "${resolvedTradingSymbol}". Expected a valid USD Gold symbol (e.g. GOLD, XAUUSD, XAUUSD.a, XAUUSD.p, XAUUSDm).`,
        });
      }

      const accountPayload: Record<string, any> = {
        id: accountId,
        user_id: targetUserId,
        account_number: cleanAccNumber,
        broker_server: cleanBrokerServer,
        broker_name: resolvedBrokerName,
        account_role: role,
        account_type: normalizedAccountType,
        ...(parsedBalance !== undefined ? { balance: parsedBalance, free_margin: parsedBalance, margin: 0 } : {}),
        ...(parsedEquity !== undefined ? { equity: parsedEquity } : {}),
        ...(normalizedCurrency !== undefined ? { currency: normalizedCurrency } : {}),
        ...(parsedLeverage !== undefined ? { leverage: parsedLeverage } : {}),
        connection_status: 'disconnected',
        is_investor_password: true,
        auto_trading_enabled: true,
      };
      const extendedFields: Record<string, any> = {
        ...(resolvedBrokerId ? { broker_id: resolvedBrokerId } : {}),
        trading_symbol: resolvedTradingSymbol,
        symbol_verified: resolvedSymbolVerified,
      };

      if (existingAcc) {
        accountId = existingAcc.id;
        const basePatch = {
          user_id: targetUserId,
          broker_name: resolvedBrokerName,
          account_role: role,
          account_type: normalizedAccountType,
          ...(parsedBalance !== undefined ? { balance: parsedBalance } : {}),
          ...(parsedEquity !== undefined ? { equity: parsedEquity } : {}),
          ...(normalizedCurrency !== undefined ? { currency: normalizedCurrency } : {}),
          ...(parsedLeverage !== undefined ? { leverage: parsedLeverage } : {}),
          connection_status: 'disconnected',
          terminal_token_hash: tokenHash,
          terminal_token_prefix: tokenPrefix,
          terminal_token_created_at: new Date().toISOString(),
        };
        let updRes = await dbClient
          .from('mt5_accounts')
          .update({ ...basePatch, ...extendedFields, verified_symbol_specs: null })
          .eq('id', accountId);
        if (updRes.error && (isMissingRelationError(updRes.error) || isMissingRiskColumnError(updRes.error))) {
          updRes = await dbClient.from('mt5_accounts').update({ ...basePatch, ...extendedFields }).eq('id', accountId);
        }
        if (updRes.error && (isMissingRelationError(updRes.error) || isMissingRiskColumnError(updRes.error))) {
          updRes = await dbClient.from('mt5_accounts').update(basePatch).eq('id', accountId);
        }

        if (updRes.error) {
          return res.status(500).json({
            success: false,
            error: `Failed to update MT5 account in Supabase: ${updRes.error.message}`,
          });
        }
      } else {
        const baseInsert = {
          ...accountPayload,
          terminal_token_hash: tokenHash,
          terminal_token_prefix: tokenPrefix,
          terminal_token_created_at: new Date().toISOString(),
        };
        let insRes = await dbClient.from('mt5_accounts').insert([{ ...baseInsert, ...extendedFields }]);
        if (insRes.error && isMissingRelationError(insRes.error)) {
          insRes = await dbClient.from('mt5_accounts').insert([baseInsert]);
        }

        if (insRes.error) {
          return res.status(500).json({
            success: false,
            error: `Failed to insert MT5 account in Supabase: ${insRes.error.message}`,
          });
        }
      }

      // If child account and verified parentAccountId provided, establish link in mentor_assignments keyed by child_account_id
      if (role === 'child' && verifiedParentAcc) {
        const upsertRes = await upsertAssignmentByChildAccount(dbClient, {
          mentorId: verifiedParentAcc.user_id,
          traderId: targetUserId!,
          parentAccountId: verifiedParentAcc.id,
          childAccountId: accountId,
          dbFields: parsedLotConfig.dbFields,
        });

        if (upsertRes.error) {
          if (!existingAcc) {
            await dbClient.from('mt5_accounts').delete().eq('id', accountId);
          }
          await bridgeStore.addSyncLog(
            {
              eventType: 'ADMIN_MT5_ACCOUNT_REGISTER_ERROR',
              level: 'error',
              details: `Child #${cleanAccNumber} registered but mentor assignment failed: ${upsertRes.error}`,
            },
            dbClient
          );
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: 'admin',
            action: 'ADMIN_MT5_ACCOUNT_REGISTERED',
            targetType: 'mt5_accounts',
            targetId: accountId,
            result: 'failed',
            details: `Mentor assignment failed during MT5 registration for #${cleanAccNumber}: ${upsertRes.error}`,
          });
          return res.status(422).json({
            success: false,
            code: 'MENTOR_ASSIGNMENT_FAILED',
            error: `Account assignment to mentor failed: ${upsertRes.error}`,
          });
        }
      }

      // Refresh L1 terminal registry cache
      await bridgeStore.registerTerminal(
        rawToken,
        {
          accountId,
          userId: targetUserId!,
          accountRole: role,
          accountNumber: cleanAccNumber,
          brokerServer: cleanBrokerServer,
          brokerName: cleanBrokerName,
        },
        dbClient
      );
      await bridgeStore.addSyncLog(
        {
          eventType: 'ADMIN_MT5_ACCOUNT_REGISTERED',
          level: 'info',
          details: `Admin ${caller.profile?.email || caller.user.id} registered ${role.toUpperCase()} MT5 Demo account #${cleanAccNumber} (${cleanBrokerServer}).`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: 'admin',
        action: 'ADMIN_MT5_ACCOUNT_REGISTERED',
        targetType: 'mt5_accounts',
        targetId: accountId,
        result: 'success',
        details: `Registered ${role.toUpperCase()} MT5 Demo account #${cleanAccNumber} (${cleanBrokerServer}).`,
      });

      const serverHost = `${req.protocol}://${req.get('host')}`;

      return res.status(200).json({
        success: true,
        account: {
          id: accountId,
          userId: targetUserId,
          accountNumber: cleanAccNumber,
          brokerName: cleanBrokerName,
          brokerServer: cleanBrokerServer,
          accountRole: role,
          accountType: normalizedAccountType,
          balance: parsedBalance ?? existingAcc?.balance ?? null,
          equity: parsedEquity ?? existingAcc?.equity ?? null,
          currency: normalizedCurrency ?? existingAcc?.currency ?? null,
          leverage: parsedLeverage ?? existingAcc?.leverage ?? null,
          connectionStatus: 'disconnected',
          isDurableDb: true,
          dbError: null,
        },
        terminalToken: rawToken, // Displayed strictly once!
        tokenPrefix,
        instructions: {
          serverUrl: serverHost,
          eaFileName: role === 'parent' ? 'TradeSync_Broadcaster.mq5' : 'TradeSync_Receiver.mq5',
          eaDownloadUrl: role === 'parent' ? '/api/mql5/download/broadcaster' : '/api/mql5/download/receiver',
          serverParam: cleanBrokerServer,
          tokenParam: rawToken,
        },
      });
    } catch (err: any) {
      console.error('[AdminAPI] Account registration error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Account registration failed' });
    }
  });

  /**
   * 2b-bis. Authenticated Tenant Self-Service MT5 Account Registration
   * POST /api/v1/bridge/accounts/register
   * Protected: Verified active Supabase user + durable service-role DB required.
   * Enforces strict self-ownership and role matching (mentor -> parent, trader -> child).
   */
  registerRoute('post', '/api/v1/bridge/accounts/register', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const {
        accountRole,
        brokerName = 'XM',
        brokerId,
        tradingSymbol,
        brokerServer,
        accountNumber,
        accountType = 'demo',
        balance,
        equity,
        currency,
        leverage,
        userId,
        parentAccountId,
        lotSettings,
      } = req.body || {};

      if (!accountNumber || !String(accountNumber).trim()) {
        return res.status(400).json({ success: false, error: 'Account number is required' });
      }
      if (!brokerServer || !String(brokerServer).trim()) {
        return res.status(400).json({ success: false, error: 'MT5 Broker Server name is required' });
      }
      if (String(accountType).trim().toLowerCase() !== 'demo') {
        await bridgeStore.addSyncLog(
          {
            eventType: 'DEMO_ONLY_SAFETY_BLOCK',
            level: 'error',
            details: `Blocked self-service registration of non-DEMO MT5 account #${String(accountNumber).trim()} by ${caller.profile?.email || caller.user.id}.`,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'MT5_ACCOUNT_REGISTERED',
          targetType: 'mt5_accounts',
          result: 'denied',
          details: `Blocked non-DEMO MT5 registration for #${String(accountNumber).trim()} (accountType=${String(accountType)}).`,
        });
        return res.status(403).json({
          success: false,
          code: 'DEMO_ONLY_SAFETY_BLOCK',
          error: 'Safety block: TradeSync MT5 currently operates in Demo-Only mode. Only demo MT5 accounts can be registered.',
        });
      }

      const normalizedAccountType = 'demo' as const;

      if (!caller.isVerifiedAdmin && userId && String(userId).trim() !== caller.user.id) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'MT5_ACCOUNT_REGISTERED',
          targetType: 'mt5_accounts',
          result: 'denied',
          details: `Blocked cross-tenant MT5 registration attempt targeting user ${String(userId).trim()}.`,
        });
        return res.status(403).json({
          success: false,
          code: 'TENANT_OWNERSHIP_FORBIDDEN',
          error: 'Forbidden: Non-admin users can only register MT5 accounts for their own profile.',
        });
      }

      let role: 'parent' | 'child';
      if (caller.isVerifiedAdmin) {
        role = accountRole === 'parent' ? 'parent' : 'child';
      } else if (caller.profile?.role === 'mentor') {
        if (accountRole && accountRole !== 'parent') {
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: 'mentor',
            action: 'MT5_ACCOUNT_REGISTERED',
            targetType: 'mt5_accounts',
            result: 'denied',
            details: `Blocked mentor attempt to register ${String(accountRole)} MT5 account.`,
          });
          return res.status(403).json({
            success: false,
            code: 'ROLE_MISMATCH',
            error: 'Forbidden: Mentor profiles can only register Parent/Master MT5 accounts.',
          });
        }
        role = 'parent';
      } else if (caller.profile?.role === 'trader') {
        if (accountRole && accountRole !== 'child') {
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: 'trader',
            action: 'MT5_ACCOUNT_REGISTERED',
            targetType: 'mt5_accounts',
            result: 'denied',
            details: `Blocked trader attempt to register ${String(accountRole)} MT5 account.`,
          });
          return res.status(403).json({
            success: false,
            code: 'ROLE_MISMATCH',
            error: 'Forbidden: Student/Trader profiles can only register Child/Follower MT5 accounts.',
          });
        }
        role = 'child';
      } else {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'MT5_ACCOUNT_REGISTERED',
          targetType: 'mt5_accounts',
          result: 'denied',
          details: `Blocked MT5 account registration for unsupported role "${caller.profile?.role || 'unknown'}".`,
        });
        return res.status(403).json({ success: false, error: 'Forbidden: Unsupported account role.' });
      }

      const targetUserId = caller.isVerifiedAdmin && userId && isValidUUID(userId) ? String(userId).trim() : caller.user.id;
      const cleanAccNumber = String(accountNumber).trim();
      const cleanBrokerServer = String(brokerServer).trim();
      const cleanBrokerName = String(brokerName || 'XM').trim();

      let parsedBalance: number | undefined;
      if (balance !== undefined) {
        const balanceValidation = parseStrictNonNegativeBalance(balance, 'Balance');
        if (!balanceValidation.valid || balanceValidation.value === undefined) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_BALANCE',
            error: balanceValidation.error || 'Balance must be a valid non-negative number.',
          });
        }
        parsedBalance = balanceValidation.value;
      }

      let parsedEquity: number | undefined = parsedBalance;
      if (equity !== undefined) {
        const equityValidation = parseStrictNonNegativeBalance(equity, 'Equity');
        if (!equityValidation.valid || equityValidation.value === undefined) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_BALANCE',
            error: equityValidation.error || 'Equity must be a valid non-negative number.',
          });
        }
        parsedEquity = equityValidation.value;
      }

      const normalizedCurrency =
        currency !== undefined && currency !== null && String(currency).trim() !== ''
          ? String(currency).trim().toUpperCase()
          : undefined;
      const parsedLeverage =
        leverage !== undefined &&
        leverage !== null &&
        String(leverage).trim() !== '' &&
        Number.isFinite(Number(leverage)) &&
        Number(leverage) > 0
          ? Math.round(Number(leverage))
          : undefined;

      const parsedLotConfig = parseAndValidateAssignmentLotFields(
        role === 'child' ? lotSettings : undefined,
        null,
        'parent_lot',
        {
          enforceStudentRestrictions: isStudentCaller(caller),
          tradingSymbol: tradingSymbol ? String(tradingSymbol).trim() : undefined,
        }
      );
      if (role === 'child' && parsedLotConfig.error) {
        return res.status(400).json({
          success: false,
          code: parsedLotConfig.code || 'INVALID_LOT_SETTINGS',
          error: parsedLotConfig.error,
        });
      }

      let verifiedParentAcc: { id: string; user_id: string; account_role: string } | null = null;
      const hasParentLinkRequest =
        role === 'child' && parentAccountId !== undefined && parentAccountId !== null && String(parentAccountId).trim() !== '';

      if (hasParentLinkRequest) {
        const cleanParentId = String(parentAccountId).trim();
        if (!isValidUUID(cleanParentId)) {
          return res.status(400).json({ success: false, code: 'INVALID_PARENT_ACCOUNT_ID', error: 'Invalid parentAccountId UUID.' });
        }
        const { data: parentAcc, error: parentLookupErr } = await dbClient
          .from('mt5_accounts')
          .select('id, user_id, account_role, account_type')
          .eq('id', cleanParentId)
          .maybeSingle();

        if (parentLookupErr) return res.status(500).json({ success: false, error: parentLookupErr.message });
        if (!parentAcc) return res.status(404).json({ success: false, error: 'Parent MT5 account not found.' });
        if (parentAcc.account_role !== 'parent') {
          return res.status(400).json({ success: false, error: 'Target account is not a parent account.' });
        }
        if (parentAcc.account_type !== 'demo') {
          await bridgeStore.addSyncLog(
            {
              eventType: 'DEMO_ONLY_SAFETY_BLOCK',
              level: 'error',
              details: `Blocked self-service registration linking child #${cleanAccNumber} to non-DEMO parent ${cleanParentId}.`,
            },
            dbClient
          );
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: (caller.profile?.role as any) || 'trader',
            action: 'MT5_ACCOUNT_REGISTERED',
            targetType: 'mt5_accounts',
            targetId: cleanParentId,
            result: 'denied',
            details: `Blocked self-service registration of #${cleanAccNumber}: parent ${cleanParentId} is non-DEMO.`,
          });
          return res.status(403).json({
            success: false,
            code: 'DEMO_ONLY_SAFETY_BLOCK',
            error: 'Safety block: Parent account must be a DEMO MT5 account.',
          });
        }

        const { data: parentOwnerProf } = await dbClient
          .from('profiles')
          .select('id, role, status')
          .eq('id', parentAcc.user_id)
          .maybeSingle();

        if (!parentOwnerProf || parentOwnerProf.role !== 'mentor' || parentOwnerProf.status !== 'active') {
          return res.status(400).json({ success: false, error: 'Parent account owner is not an active verified mentor.' });
        }
        if (parentAcc.user_id === targetUserId) {
          return res.status(400).json({ success: false, code: 'SELF_ASSIGNMENT_FORBIDDEN', error: 'Cannot assign self as mentor.' });
        }
        verifiedParentAcc = parentAcc;
      }

      const { data: existingAcc, error: existErr } = await dbClient
        .from('mt5_accounts')
        .select('id, user_id, balance, equity, currency, leverage')
        .eq('account_number', cleanAccNumber)
        .eq('broker_server', cleanBrokerServer)
        .maybeSingle();

      if (existErr) {
        return res.status(500).json({ success: false, error: `Database lookup error: ${existErr.message}` });
      }

      if (existingAcc && !caller.isVerifiedAdmin && existingAcc.user_id !== targetUserId) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'MT5_ACCOUNT_REGISTERED',
          targetType: 'mt5_accounts',
          targetId: existingAcc.id,
          result: 'denied',
          details: `Blocked cross-tenant re-registration of existing MT5 account #${cleanAccNumber} (${cleanBrokerServer}).`,
        });
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_OWNED_BY_OTHER_USER',
          error: 'Security error: This MT5 account number and broker server are already registered to another user.',
        });
      }

      if (verifiedParentAcc && existingAcc && verifiedParentAcc.id === existingAcc.id) {
        return res.status(400).json({ success: false, code: 'SELF_ASSIGNMENT_FORBIDDEN', error: 'An MT5 account cannot be its own parent.' });
      }

      const rawToken = BridgeStore.generateSecureToken(role === 'parent' ? 'ts_parent' : 'ts_child');
      const tokenHash = BridgeStore.hashToken(rawToken);
      const tokenPrefix = rawToken.substring(0, 12) + '...';
      let accountId = existingAcc ? existingAcc.id : crypto.randomUUID();

      let resolvedBrokerId: string | null = brokerId && isValidUUID(brokerId) ? String(brokerId).trim() : null;
      let resolvedBrokerName = cleanBrokerName;
      const explicitTradingSymbol = tradingSymbol != null ? String(tradingSymbol).trim() : '';
      let resolvedTradingSymbol = explicitTradingSymbol || 'XAUUSD';
      // Never mark a symbol verified without live EA heartbeat symbolSpecs evidence.
      const resolvedSymbolVerified = false;

      if (resolvedBrokerId) {
        const { data: bRow, error: bErr } = await dbClient
          .from('brokers')
          .select('id, name')
          .eq('id', resolvedBrokerId)
          .maybeSingle();
        if (!bErr && bRow) {
          resolvedBrokerName = bRow.name;
          const { data: syms } = await dbClient
            .from('broker_symbols')
            .select('symbol_code, is_active, is_verified')
            .eq('broker_id', resolvedBrokerId)
            .eq('is_active', true);
          if (syms && syms.length > 0) {
            if (explicitTradingSymbol) {
              const matchedSym = syms.find((s: any) => s.symbol_code === resolvedTradingSymbol);
              if (!matchedSym) {
                return res.status(400).json({
                  success: false,
                  code: 'INVALID_BROKER_SYMBOL',
                  error: `Symbol "${resolvedTradingSymbol}" is not in the active Gold symbol list for ${bRow.name}. Allowed: ${syms.map((s: any) => s.symbol_code).join(', ')}.`,
                });
              }
            } else {
              resolvedTradingSymbol = String(syms[0].symbol_code || 'XAUUSD').trim();
            }
          }
        }
      }

      if (explicitTradingSymbol && !RiskEngine.isGoldSymbol(resolvedTradingSymbol)) {
        return res.status(400).json({
          success: false,
          code: 'UNSUPPORTED_GOLD_SYMBOL',
          error: `Unsupported Gold symbol "${resolvedTradingSymbol}". Expected a valid USD Gold symbol (e.g. GOLD, XAUUSD, XAUUSD.a, XAUUSD.p, XAUUSDm).`,
        });
      }

      const extFields: Record<string, any> = {
        ...(resolvedBrokerId ? { broker_id: resolvedBrokerId } : {}),
        trading_symbol: resolvedTradingSymbol,
        symbol_verified: resolvedSymbolVerified,
      };

      if (existingAcc) {
        const basePatch = {
          user_id: targetUserId,
          broker_name: resolvedBrokerName,
          account_role: role,
          account_type: normalizedAccountType,
          ...(parsedBalance !== undefined ? { balance: parsedBalance } : {}),
          ...(parsedEquity !== undefined ? { equity: parsedEquity } : {}),
          ...(normalizedCurrency !== undefined ? { currency: normalizedCurrency } : {}),
          ...(parsedLeverage !== undefined ? { leverage: parsedLeverage } : {}),
          connection_status: 'disconnected',
          terminal_token_hash: tokenHash,
          terminal_token_prefix: tokenPrefix,
          terminal_token_created_at: new Date().toISOString(),
        };
        let updRes = await dbClient
          .from('mt5_accounts')
          .update({ ...basePatch, ...extFields, verified_symbol_specs: null })
          .eq('id', accountId);
        if (updRes.error && (isMissingRelationError(updRes.error) || isMissingRiskColumnError(updRes.error))) {
          updRes = await dbClient.from('mt5_accounts').update({ ...basePatch, ...extFields }).eq('id', accountId);
        }
        if (updRes.error && (isMissingRelationError(updRes.error) || isMissingRiskColumnError(updRes.error))) {
          updRes = await dbClient.from('mt5_accounts').update(basePatch).eq('id', accountId);
        }

        if (updRes.error) {
          return res.status(500).json({ success: false, error: `Failed to update MT5 account: ${updRes.error.message}` });
        }
      } else {
        const baseInsert = {
          id: accountId,
          user_id: targetUserId,
          account_number: cleanAccNumber,
          broker_server: cleanBrokerServer,
          broker_name: resolvedBrokerName,
          account_role: role,
          account_type: normalizedAccountType,
          ...(parsedBalance !== undefined ? { balance: parsedBalance, free_margin: parsedBalance, margin: 0 } : {}),
          ...(parsedEquity !== undefined ? { equity: parsedEquity } : {}),
          ...(normalizedCurrency !== undefined ? { currency: normalizedCurrency } : {}),
          ...(parsedLeverage !== undefined ? { leverage: parsedLeverage } : {}),
          connection_status: 'disconnected',
          is_investor_password: true,
          auto_trading_enabled: true,
          terminal_token_hash: tokenHash,
          terminal_token_prefix: tokenPrefix,
          terminal_token_created_at: new Date().toISOString(),
        };
        let insRes = await dbClient.from('mt5_accounts').insert([{ ...baseInsert, ...extFields }]);
        if (insRes.error && isMissingRelationError(insRes.error)) {
          insRes = await dbClient.from('mt5_accounts').insert([baseInsert]);
        }

        if (insRes.error) {
          return res.status(500).json({ success: false, error: `Failed to insert MT5 account: ${insRes.error.message}` });
        }
      }

      if (role === 'child' && verifiedParentAcc) {
        const upsertRes = await upsertAssignmentByChildAccount(dbClient, {
          mentorId: verifiedParentAcc.user_id,
          traderId: targetUserId,
          parentAccountId: verifiedParentAcc.id,
          childAccountId: accountId,
          dbFields: parsedLotConfig.dbFields,
        });

        if (upsertRes.error) {
          if (!existingAcc) {
            await dbClient.from('mt5_accounts').delete().eq('id', accountId);
          }
          await bridgeStore.addSyncLog(
            {
              eventType: 'MT5_ACCOUNT_REGISTER_ERROR',
              level: 'error',
              details: `Self-service MT5 #${cleanAccNumber} mentor assignment failed: ${upsertRes.error}`,
            },
            dbClient
          );
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: (caller.profile?.role as any) || 'trader',
            action: 'MT5_ACCOUNT_REGISTERED',
            targetType: 'mt5_accounts',
            targetId: accountId,
            result: 'failed',
            details: `Mentor assignment failed during self-service MT5 registration for #${cleanAccNumber}: ${upsertRes.error}`,
          });
          return res.status(422).json({
            success: false,
            code: 'MENTOR_ASSIGNMENT_FAILED',
            error: `Account assignment to mentor failed: ${upsertRes.error}`,
          });
        }
      }

      await bridgeStore.registerTerminal(
        rawToken,
        {
          accountId,
          userId: targetUserId,
          accountRole: role,
          accountNumber: cleanAccNumber,
          brokerServer: cleanBrokerServer,
          brokerName: cleanBrokerName,
        },
        dbClient
      );

      await bridgeStore.addSyncLog(
        {
          eventType: 'MT5_ACCOUNT_REGISTERED',
          level: 'info',
          details: `User ${caller.profile?.email || caller.user.id} (${caller.profile?.role}) registered ${role.toUpperCase()} MT5 account #${cleanAccNumber} (${cleanBrokerServer}).`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'MT5_ACCOUNT_REGISTERED',
        targetType: 'mt5_accounts',
        targetId: accountId,
        result: 'success',
        details: `Registered ${role.toUpperCase()} MT5 Demo account #${cleanAccNumber} (${cleanBrokerServer}).`,
      });

      const serverHost = `${req.protocol}://${req.get('host')}`;
      return res.status(200).json({
        success: true,
        account: {
          id: accountId,
          userId: targetUserId,
          accountNumber: cleanAccNumber,
          brokerName: cleanBrokerName,
          brokerServer: cleanBrokerServer,
          accountRole: role,
          accountType: normalizedAccountType,
          balance: parsedBalance ?? existingAcc?.balance ?? null,
          equity: parsedEquity ?? existingAcc?.equity ?? null,
          currency: normalizedCurrency ?? existingAcc?.currency ?? null,
          leverage: parsedLeverage ?? existingAcc?.leverage ?? null,
          connectionStatus: 'disconnected',
          isDurableDb: true,
          dbError: null,
        },
        terminalToken: rawToken,
        tokenPrefix,
        instructions: {
          serverUrl: serverHost,
          eaFileName: role === 'parent' ? 'TradeSync_Broadcaster.mq5' : 'TradeSync_Receiver.mq5',
          eaDownloadUrl: role === 'parent' ? '/api/mql5/download/broadcaster' : '/api/mql5/download/receiver',
          serverParam: cleanBrokerServer,
          tokenParam: rawToken,
        },
      });
    } catch (err: any) {
      console.error('[BridgeAPI] Self-service account registration error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Account registration failed' });
    }
  });

  /**
   * 2c. Authoritative Admin MT5 Accounts Retrieval Endpoint
   * GET /api/v1/admin/accounts
   * Protected: Verified active Super Admin + durable service-role DB required.
   * Explicitly excludes terminal_token_hash from projection.
   */
  registerRoute('get', '/api/v1/admin/accounts', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const coreAccountColumns =
        'id, user_id, account_number, broker_server, broker_name, account_role, account_type, balance, equity, margin, free_margin, currency, leverage, connection_status, ping_ms, is_investor_password, auto_trading_enabled, last_sync, error_message, created_at, terminal_token_prefix, terminal_token_created_at';
      const extendedAccountColumns = `${coreAccountColumns}, broker_id, trading_symbol, symbol_verified`;

      let [accResult, assignResult, profilesResult, mpResult]: [any, any, any, any] = await Promise.all([
        dbClient.from('mt5_accounts').select(extendedAccountColumns).order('created_at', { ascending: false }),
        dbClient.from('mentor_assignments').select('*').in('status', ['active', 'paused', 'suspended', 'inactive']),
        dbClient.from('profiles').select('id, full_name, email, role, avatar_url, status, created_at'),
        dbClient.from('mentor_profiles').select('*'),
      ]);

      if (accResult.error && isMissingRelationError(accResult.error)) {
        accResult = await dbClient.from('mt5_accounts').select(coreAccountColumns).order('created_at', { ascending: false });
      }

      if (accResult.error) {
        return res.status(500).json({ success: false, error: accResult.error.message });
      }
      if (assignResult.error) {
        return res.status(500).json({ success: false, error: assignResult.error.message });
      }
      if (profilesResult.error) {
        return res.status(500).json({ success: false, error: profilesResult.error.message });
      }

      const parentByChildMap = new Map<string, string>();
      for (const a of assignResult.data || []) {
        if (a.child_account_id && a.parent_account_id) {
          if (a.status === 'active' || !parentByChildMap.has(a.child_account_id)) {
            parentByChildMap.set(a.child_account_id, a.parent_account_id);
          }
        }
      }

      const nowMs = Date.now();
      const enrichedAccounts = (accResult.data || []).map((acc: any) => {
        const eff = computeEffectiveConnectionStatus(
          acc.connection_status,
          acc.last_sync,
          acc.error_message,
          nowMs
        );
        const { terminal_token_hash: _dropHash, ...safeAcc } = acc;
        return {
          ...safeAcc,
          assigned_parent_id: parentByChildMap.get(acc.id) ?? null,
          connection_status: eff.effectiveStatus,
          is_stale: eff.isStale,
          error_message: eff.errorMessage || null,
        };
      });

      return res.status(200).json({
        success: true,
        source: 'supabase',
        accounts: enrichedAccounts,
        assignments: assignResult.data || [],
        profiles: profilesResult.data || [],
        mentorProfiles: mpResult && !mpResult.error ? mpResult.data || [] : [],
      });
    } catch (err: any) {
      console.error('[AdminAPI] Failed to get accounts:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to get accounts' });
    }
  });

  /**
   * 2d. Tenant-Scoped Authenticated User Accounts & Links Endpoint
   * GET /api/v1/bridge/my-accounts
   * Protected: Verified active Supabase user + durable service-role DB required.
   */
  registerRoute('get', '/api/v1/bridge/my-accounts', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const studentCaller = isStudentCaller(caller);
      const coreAccountColumns =
        'id, user_id, account_number, broker_server, broker_name, account_role, account_type, balance, equity, margin, free_margin, currency, leverage, connection_status, ping_ms, is_investor_password, auto_trading_enabled, last_sync, error_message, created_at, terminal_token_prefix, terminal_token_created_at';
      const extendedAccountColumns = `${coreAccountColumns}, broker_id, trading_symbol, symbol_verified, verified_balance, verified_equity, balance_verified_at, verified_symbol_specs`;

      let [accRes, asMentorRes, asTraderRes]: [any, any, any] = await Promise.all([
        dbClient
          .from('mt5_accounts')
          .select(extendedAccountColumns)
          .eq('user_id', caller.user.id)
          .order('created_at', { ascending: false }),
        studentCaller
          ? Promise.resolve({ data: [], error: null } as any)
          : dbClient
              .from('mentor_assignments')
              .select('*')
              .eq('mentor_id', caller.user.id)
              .in('status', ['active', 'paused', 'suspended', 'inactive']),
        dbClient
          .from('mentor_assignments')
          .select('*')
          .eq('trader_id', caller.user.id)
          .in('status', ['active', 'paused', 'suspended', 'inactive']),
      ]);

      if (accRes.error && (isMissingRelationError(accRes.error) || isMissingRiskColumnError(accRes.error))) {
        accRes = await dbClient
          .from('mt5_accounts')
          .select(coreAccountColumns)
          .eq('user_id', caller.user.id)
          .order('created_at', { ascending: false });
      }

      if (accRes.error) {
        return res.status(500).json({ success: false, error: accRes.error.message });
      }

      const assignmentsMap = new Map<string, any>();
      for (const row of [...(asMentorRes.data || []), ...(asTraderRes.data || [])]) {
        assignmentsMap.set(row.id, row);
      }
      const rawAssignments = Array.from(assignmentsMap.values());

      // Load peer profile names strictly for users linked in the caller's own assignments
      const peerIds = new Set<string>([caller.user.id]);
      const linkedChildIds = new Set<string>();
      const linkedParentIds = new Set<string>();
      const parentByChildMap = new Map<string, string>();

      for (const a of rawAssignments) {
        if (a.mentor_id) peerIds.add(a.mentor_id);
        if (a.trader_id) peerIds.add(a.trader_id);
        if (!studentCaller && a.child_account_id && a.parent_account_id) {
          if (a.status === 'active' || !parentByChildMap.has(a.child_account_id)) {
            parentByChildMap.set(a.child_account_id, a.parent_account_id);
          }
        }
        if (!studentCaller && a.mentor_id === caller.user.id && a.child_account_id) {
          linkedChildIds.add(a.child_account_id);
        }
        if (!studentCaller && a.trader_id === caller.user.id && a.parent_account_id) {
          linkedParentIds.add(a.parent_account_id);
        }
      }

      const safeLinkedChildColumns =
        'id, user_id, account_number, broker_server, broker_name, account_role, account_type, balance, equity, margin, free_margin, currency, leverage, connection_status, ping_ms, auto_trading_enabled, last_sync, error_message';
      const safeLinkedParentColumns =
        'id, user_id, account_number, broker_server, broker_name, account_role, account_type, currency, connection_status, ping_ms, auto_trading_enabled, last_sync, error_message';

      const [peerProfilesRes, childAccRes, parentAccRes] = await Promise.all([
        dbClient
          .from('profiles')
          .select('id, full_name, email, role, status, avatar_url')
          .in('id', Array.from(peerIds)),
        linkedChildIds.size > 0
          ? dbClient.from('mt5_accounts').select(safeLinkedChildColumns).in('id', Array.from(linkedChildIds))
          : Promise.resolve({ data: [], error: null } as any),
        linkedParentIds.size > 0
          ? dbClient.from('mt5_accounts').select(safeLinkedParentColumns).in('id', Array.from(linkedParentIds))
          : Promise.resolve({ data: [], error: null } as any),
      ]);

      const nowMs = Date.now();
      const enrichAccount = (acc: any, isLinkedPeer = false) => {
        const eff = computeEffectiveConnectionStatus(
          acc.connection_status,
          acc.last_sync,
          acc.error_message,
          nowMs
        );
        const { terminal_token_hash: _dropHash, ...rest } = acc;
        const derivedParentId = parentByChildMap.get(acc.id) ?? null;
        if (isLinkedPeer) {
          const {
            terminal_token_prefix: _dropPrefix,
            terminal_token_created_at: _dropCreated,
            ...peerSafe
          } = rest;
          return {
            ...peerSafe,
            ...(!studentCaller && acc.account_role === 'child' ? { assigned_parent_id: derivedParentId } : {}),
            connection_status: eff.effectiveStatus,
            is_stale: eff.isStale,
            error_message: eff.errorMessage || null,
          };
        }
        return {
          ...rest,
          ...(!studentCaller && acc.account_role === 'child' ? { assigned_parent_id: derivedParentId } : {}),
          connection_status: eff.effectiveStatus,
          is_stale: eff.isStale,
          error_message: eff.errorMessage || null,
        };
      };

      const enrichedAccounts = (accRes.data || []).map((a: any) => enrichAccount(a, false));
      const linkedAccounts = studentCaller
        ? []
        : [
            ...((childAccRes?.data || []).map((a: any) => enrichAccount(a, true))),
            ...((parentAccRes?.data || []).map((a: any) => enrichAccount(a, true))),
          ];

      const assignments = studentCaller
        ? rawAssignments.map((a: any) => sanitizeAssignmentForStudent(a))
        : rawAssignments;

      const profiles = studentCaller
        ? (peerProfilesRes?.data || []).map((p: any) => {
            if (p.id === caller.user.id) return p;
            const { email: _dropEmail, ...safePeer } = p;
            return safePeer;
          })
        : peerProfilesRes?.data || [];

      // Load owned + mentor-scoped trades safely without leaking unrelated accounts
      const ownedAndChildIds = Array.from(
        new Set<string>([
          ...enrichedAccounts.map((a: any) => a.id),
          ...(studentCaller ? [] : (childAccRes?.data || []).map((c: any) => c.id)),
        ])
      );

      let scopedTrades: any[] = [];
      if (ownedAndChildIds.length > 0) {
        const { data: tradesData } = await dbClient
          .from('trades')
          .select('*')
          .in('account_id', ownedAndChildIds)
          .order('open_time', { ascending: false })
          .limit(200);
        scopedTrades = studentCaller
          ? (tradesData || []).map((t: any) => sanitizeTradeRowForStudent(t))
          : tradesData || [];
      }

      return res.status(200).json({
        success: true,
        source: 'supabase',
        accounts: enrichedAccounts,
        linkedAccounts,
        assignments,
        profiles,
        trades: scopedTrades,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to load user MT5 accounts' });
    }
  });

  /**
   * 2e. Persist MT5 Account Disconnection (Admin or Account Owner)
   * POST /api/v1/bridge/accounts/:accountId/connection
   * Security invariant: Dashboard users & admins CANNOT spoof connectionStatus = 'connected'.
   * Only an authenticated MT5 Expert Advisor heartbeat (POST /api/v1/bridge/heartbeat) can set 'connected'.
   */
  registerRoute('post', '/api/v1/bridge/accounts/:accountId/connection', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const { accountId } = req.params;
      if (!isValidUUID(accountId)) {
        return res.status(400).json({ success: false, error: 'Invalid accountId UUID.' });
      }

      const status = String(req.body?.connectionStatus || '').trim().toLowerCase();
      if (status !== 'connected' && status !== 'disconnected') {
        return res.status(400).json({ success: false, error: 'connectionStatus must be connected or disconnected.' });
      }

      const { data: acc, error: accErr } = await dbClient
        .from('mt5_accounts')
        .select('id, user_id, account_number, account_type')
        .eq('id', accountId)
        .maybeSingle();

      if (accErr) return res.status(500).json({ success: false, error: accErr.message });
      if (!acc) return res.status(404).json({ success: false, error: 'MT5 account not found.' });
      if (!caller.isVerifiedAdmin && acc.user_id !== caller.user.id) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'TERMINAL_DISCONNECTED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'denied',
          details: `Denied unauthorized connection state change on MT5 #${acc.account_number || accountId}.`,
        });
        return res.status(403).json({ success: false, error: 'Forbidden: Only admin or account owner can change connection state.' });
      }

      if (status === 'connected') {
        await bridgeStore.addSyncLog(
          {
            eventType: 'EA_HEARTBEAT_REQUIRED',
            level: 'warn',
            details: `Blocked dashboard connection spoof attempt for MT5 #${acc.account_number || accountId} by ${caller.profile?.email || caller.user.id}.`,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'TERMINAL_CONNECTION_SPOOF_BLOCKED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'denied',
          details: `Blocked manual 'connected' transition on MT5 #${acc.account_number || accountId}; authenticated EA heartbeat required.`,
        });
        return res.status(403).json({
          success: false,
          code: 'EA_HEARTBEAT_REQUIRED',
          error:
            'Forbidden: Terminals can only transition to connected via an authenticated MetaTrader 5 EA heartbeat (POST /api/v1/bridge/heartbeat).',
        });
      }

      const updatePayload: Record<string, any> = {
        connection_status: 'disconnected',
        ping_ms: 0,
        error_message: 'Manually disconnected via dashboard',
      };

      const { error: updErr } = await dbClient.from('mt5_accounts').update(updatePayload).eq('id', accountId);
      if (updErr) return res.status(500).json({ success: false, error: updErr.message });

      await bridgeStore.addSyncLog(
        {
          eventType: 'TERMINAL_SUSPENDED',
          level: 'warn',
          details: `User ${caller.profile?.email || caller.user.id} marked MT5 terminal #${acc.account_number || accountId} as disconnected.`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'TERMINAL_DISCONNECTED',
        targetType: 'mt5_accounts',
        targetId: accountId,
        result: 'success',
        details: `Marked MT5 terminal #${acc.account_number || accountId} as disconnected.`,
      });

      return res.status(200).json({ success: true, accountId, connectionStatus: 'disconnected' });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to update connection state' });
    }
  });

  /**
   * 2f. Persist MT5 Auto-Trading Toggle (Admin or Account Owner)
   * POST /api/v1/bridge/accounts/:accountId/auto-trading
   */
  registerRoute('post', '/api/v1/bridge/accounts/:accountId/auto-trading', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const { accountId } = req.params;
      if (!isValidUUID(accountId)) {
        return res.status(400).json({ success: false, error: 'Invalid accountId UUID.' });
      }

      const { data: acc, error: accErr } = await dbClient
        .from('mt5_accounts')
        .select('id, user_id, account_number, auto_trading_enabled')
        .eq('id', accountId)
        .maybeSingle();

      if (accErr) return res.status(500).json({ success: false, error: accErr.message });
      if (!acc) return res.status(404).json({ success: false, error: 'MT5 account not found.' });
      if (!caller.isVerifiedAdmin && acc.user_id !== caller.user.id) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'AUTO_TRADING_TOGGLED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'denied',
          details: `Denied unauthorized auto-trading toggle on MT5 #${acc.account_number || accountId}.`,
        });
        return res.status(403).json({ success: false, error: 'Forbidden: Only admin or account owner can toggle auto-trading.' });
      }

      const nextEnabled =
        typeof req.body?.enabled === 'boolean' ? req.body.enabled : !Boolean(acc.auto_trading_enabled);

      const { error: updErr } = await dbClient
        .from('mt5_accounts')
        .update({ auto_trading_enabled: nextEnabled })
        .eq('id', accountId);

      if (updErr) return res.status(500).json({ success: false, error: updErr.message });

      await bridgeStore.addSyncLog(
        {
          eventType: nextEnabled ? 'AUTO_TRADING_ENABLED' : 'AUTO_TRADING_PAUSED',
          level: nextEnabled ? 'info' : 'warn',
          details: `User ${caller.profile?.email || caller.user.id} ${nextEnabled ? 'enabled' : 'paused'} auto-trading on MT5 account #${acc.account_number || accountId}.`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'AUTO_TRADING_TOGGLED',
        targetType: 'mt5_accounts',
        targetId: accountId,
        result: 'success',
        details: `${nextEnabled ? 'Enabled' : 'Paused'} auto-trading on MT5 #${acc.account_number || accountId}.`,
      });

      return res.status(200).json({ success: true, accountId, autoTradingEnabled: nextEnabled });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to update auto-trading' });
    }
  });

  /**
   * 3. Parent Trade Open Event (Broadcaster EA hook)
   * POST /api/v1/bridge/events/trade-open
   */
  registerRoute('post', '/api/v1/bridge/events/trade-open', async (req: Request, res: Response) => {
    const auth = await authenticateTerminal(req);
    if (!auth.terminal) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.code ? { code: auth.code } : {}),
        error: auth.error,
      });
    }

    if (auth.terminal.accountRole !== 'parent') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Only verified Parent/Mentor terminals may broadcast trade events.',
      });
    }

    const {
      ticket,
      symbol,
      type,
      lots,
      openPrice,
      sl,
      tp,
      magicNumber = 888999,
      comment = 'TradeSync Master',
      eventTimestamp,
      openTime,
      timestamp,
    } = req.body;

    if (ticket == null || !symbol || !type || lots == null) {
      return res.status(400).json({
        success: false,
        error: 'Missing required trade parameters: ticket, symbol, type, lots',
      });
    }

    const parentTicketStr = String(ticket).trim();
    const parentLotsNum = Number(lots);
    if (!Number.isFinite(parentLotsNum) || parentLotsNum <= 0) {
      return res.status(400).json({
        success: false,
        error: 'Invalid trade volume: lots must be a positive finite number.',
      });
    }

    const rawEventTs = eventTimestamp ?? openTime ?? timestamp;
    let parentEventTimestampIso = new Date().toISOString();
    if (rawEventTs != null && String(rawEventTs).trim() !== '') {
      const parsedEventMs = Date.parse(String(rawEventTs).trim());
      if (!Number.isFinite(parsedEventMs)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_EVENT_TIMESTAMP',
          error: 'Invalid eventTimestamp: must be a valid ISO-8601 timestamp.',
        });
      }
      parentEventTimestampIso = new Date(parsedEventMs).toISOString();
    }

    const magicNumStr = magicNumber != null ? String(magicNumber).trim() : '888999';
    const dbClient = auth.dbClient || requireServiceRoleClient(res);
    if (!dbClient) return;

    if (auth.terminal.previousConnectionStatus !== 'connected') {
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_TERMINAL_CONNECTED',
          level: 'success',
          details: `PARENT MT5 Demo terminal #${auth.terminal.accountNumber} (${auth.terminal.brokerServer}) connected on trade-open broadcast.`,
          ticket: parentTicketStr,
        },
        dbClient
      );
    }

    // Resolve assigned active child accounts from PostgreSQL
    interface ChildCandidate {
      childAccountId: string;
      lotSettings: ReturnType<typeof RiskEngine.normalizeLotSettingsFromRow>;
      childBalance: number;
      childEquity: number;
      activationEpoch: number;
      resolvedChildSymbol: string;
      brokerLimits?: { minLot: number; maxLot: number; lotStep: number };
    }

    let assignedChildren: ChildCandidate[] = [];
    let parentBalance = 10000;
    let parentEquity = 10000;

    try {
      // 1. Authoritative check on Parent MT5 account & profile
      let { data: parentAcc, error: parentAccErr } = await dbClient
        .from('mt5_accounts')
        .select('id, user_id, account_role, account_type, connection_status, balance, equity, broker_id, broker_name, broker_server, trading_symbol, symbol_verified')
        .eq('id', auth.terminal.accountId)
        .maybeSingle();

      if (parentAccErr && (isMissingRelationError(parentAccErr) || isMissingRiskColumnError(parentAccErr))) {
        const fallbackParentRes = await dbClient
          .from('mt5_accounts')
          .select('id, user_id, account_role, account_type, connection_status, balance, equity')
          .eq('id', auth.terminal.accountId)
          .maybeSingle();
        parentAcc = fallbackParentRes.data as any;
        parentAccErr = fallbackParentRes.error;
      }

      if (parentAccErr) {
        return res.status(500).json({
          success: false,
          error: `Database error verifying parent account: ${parentAccErr.message}`,
        });
      }

      if (!parentAcc || parentAcc.account_role !== 'parent') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Authenticated terminal is not a registered Parent/Mentor account in database.',
        });
      }

      if (parentAcc.account_type && String(parentAcc.account_type).toLowerCase() !== 'demo') {
        await bridgeStore.addSyncLog(
          {
            eventType: 'DEMO_ONLY_SAFETY_BLOCK',
            level: 'error',
            details: `Blocked trade-open from non-DEMO parent account ${parentAcc.id} (account_type=${parentAcc.account_type}).`,
            ticket: parentTicketStr,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: parentAcc.user_id,
          actorRole: 'system',
          action: 'DEMO_ONLY_SAFETY_BLOCK',
          targetType: 'mt5_accounts',
          targetId: parentAcc.id,
          result: 'denied',
          details: `Blocked trade-open on non-DEMO parent account ${parentAcc.id}.`,
        });
        return res.status(403).json({
          success: false,
          code: 'DEMO_ONLY_SAFETY_BLOCK',
          error: 'Safety block: TradeSync bridge strictly enforces Demo-Only MT5 accounts.',
        });
      }

      const parentBalParsed = parseStrictNonNegativeBalance(parentAcc.balance, 'Parent Balance');
      parentBalance = parentBalParsed.valid && parentBalParsed.value !== undefined ? parentBalParsed.value : 0;
      const parentEqParsed = parseStrictNonNegativeBalance(parentAcc.equity, 'Parent Equity');
      parentEquity = parentEqParsed.valid && parentEqParsed.value !== undefined ? parentEqParsed.value : parentBalance;

      const { data: mentorProfile, error: mentorProfErr } = await dbClient
        .from('profiles')
        .select('id, role, status')
        .eq('id', parentAcc.user_id)
        .maybeSingle();

      if (mentorProfErr) {
        return res.status(500).json({
          success: false,
          error: `Database error verifying mentor profile: ${mentorProfErr.message}`,
        });
      }

      if (!mentorProfile || mentorProfile.role !== 'mentor' || mentorProfile.status !== 'active') {
        await bridgeStore.addSyncLog(
          {
            eventType: 'MENTOR_BROADCAST_DENIED',
            level: 'warn',
            details: `Blocked trade-open #${parentTicketStr}: parent owner role=${mentorProfile?.role || 'none'}, status=${mentorProfile?.status || 'inactive'}.`,
            ticket: parentTicketStr,
          },
          dbClient
        );
        return res.status(403).json({
          success: false,
          error: `Forbidden: Parent account owner must be an active verified mentor (role: ${mentorProfile?.role || 'none'}, status: ${mentorProfile?.status || 'inactive'}). Broadcasting disabled.`,
        });
      }

      // Persist durable parent trade OPEN into public.trades
      await bridgeStore.recordParentTradeOpen(
        {
          accountId: parentAcc.id,
          userId: parentAcc.user_id,
          ticket: parentTicketStr,
          symbol: String(symbol).trim(),
          orderType: type,
          lots: parentLotsNum,
          openPrice: openPrice != null && openPrice !== '' ? Number(openPrice) : 0,
          sl: sl != null && sl !== '' ? Number(sl) : undefined,
          tp: tp != null && tp !== '' ? Number(tp) : undefined,
          comment: String(comment || 'TradeSync Master'),
        },
        dbClient
      );

      // 2. Query active mentor assignments specifically paired with this parent account (including persisted risk settings)
      const { data: assignments, error: assignErr } = await dbClient
        .from('mentor_assignments')
        .select('*')
        .eq('parent_account_id', auth.terminal.accountId)
        .eq('status', 'active');

      if (assignErr) {
        console.error('[Bridge] Error querying active assignments:', assignErr.message);
        return res.status(500).json({
          success: false,
          error: `Failed to query mentor assignments: ${assignErr.message}`,
        });
      }

      const nowMs = Date.now();
      const parentEventMs = Date.parse(parentEventTimestampIso);

      if (assignments && assignments.length > 0) {
        for (const a of assignments) {
          if (!a.child_account_id) continue;

          // 2a. Enforce balance pause & activation boundary gates on the assignment
          if (a.balance_pause_active === true) {
            await bridgeStore.addSyncLog(
              {
                eventType: 'CHILD_BALANCE_PAUSED_SKIPPED',
                level: 'warn',
                details: `Skipped copy for child ${a.child_account_id}: assignment is paused due to verified balance < $${BALANCE_PAUSE_THRESHOLD_USD}.`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }

          if (a.activated_at) {
            const activatedMs = Date.parse(a.activated_at);
            if (Number.isFinite(activatedMs) && Number.isFinite(parentEventMs) && parentEventMs < activatedMs) {
              await bridgeStore.addSyncLog(
                {
                  eventType: 'PRE_ACTIVATION_TRADE_SKIPPED',
                  level: 'info',
                  details: `Skipped copy for child ${a.child_account_id}: parent trade timestamp (${parentEventTimestampIso}) precedes assignment activation (${a.activated_at}).`,
                  ticket: parentTicketStr,
                },
                dbClient
              );
              continue;
            }
          }

          // 3. Verify Child account exists, is assigned role 'child', and is DEMO
          let { data: childAcc, error: childAccErr } = await dbClient
            .from('mt5_accounts')
            .select(
              'id, user_id, account_role, account_type, connection_status, balance, equity, broker_id, broker_name, broker_server, trading_symbol, symbol_verified, verified_balance, verified_equity, balance_verified_at, verified_symbol_specs'
            )
            .eq('id', a.child_account_id)
            .maybeSingle();

          if (childAccErr && (isMissingRelationError(childAccErr) || isMissingRiskColumnError(childAccErr))) {
            const fallbackChildRes = await dbClient
              .from('mt5_accounts')
              .select('id, user_id, account_role, account_type, connection_status, balance, equity')
              .eq('id', a.child_account_id)
              .maybeSingle();
            childAcc = fallbackChildRes.data as any;
          }

          if (!childAcc || childAcc.account_role !== 'child') {
            await bridgeStore.addSyncLog(
              {
                eventType: 'ASSIGNMENT_REJECTED',
                level: 'warn',
                details: `Skipped copy for child account ${a.child_account_id}: not found or role is not child`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }

          if (childAcc.account_type && String(childAcc.account_type).toLowerCase() !== 'demo') {
            await bridgeStore.addSyncLog(
              {
                eventType: 'DEMO_ONLY_SAFETY_BLOCK',
                level: 'error',
                details: `Skipped copy for child account ${a.child_account_id}: non-DEMO account_type=${childAcc.account_type}.`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }

          // 3a. Fail closed on missing, stale, or below-$50 verified balance telemetry
          const verifiedBal =
            childAcc.verified_balance != null ? Number(childAcc.verified_balance) : NaN;
          const verifiedEq =
            childAcc.verified_equity != null ? Number(childAcc.verified_equity) : verifiedBal;
          const verifiedAtMs = childAcc.balance_verified_at ? Date.parse(childAcc.balance_verified_at) : NaN;
          const isTelemetryFresh =
            Number.isFinite(verifiedAtMs) && nowMs - verifiedAtMs <= STALE_HEARTBEAT_THRESHOLD_MS;

          if (!Number.isFinite(verifiedBal) || !isTelemetryFresh) {
            await bridgeStore.addSyncLog(
              {
                eventType: 'UNVERIFIED_OR_STALE_TELEMETRY',
                level: 'warn',
                details: `Skipped copy for child ${a.child_account_id}: verified balance telemetry is missing or stale (fail closed).`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }

          if (verifiedBal < BALANCE_PAUSE_THRESHOLD_USD) {
            await bridgeStore.evaluateChildBalanceHysteresis(
              dbClient,
              a.child_account_id,
              verifiedBal
            );
            await bridgeStore.addSyncLog(
              {
                eventType: 'CHILD_BALANCE_PAUSED_SKIPPED',
                level: 'warn',
                details: `Skipped copy for child ${a.child_account_id}: verified balance $${verifiedBal.toFixed(2)} < $${BALANCE_PAUSE_THRESHOLD_USD}.`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }

          // 4. Verify Trader user profile is active and not suspended
          const { data: traderProf } = await dbClient
            .from('profiles')
            .select('id, status')
            .eq('id', childAcc.user_id)
            .maybeSingle();

          if (!traderProf || traderProf.status !== 'active') {
            await bridgeStore.addSyncLog(
              {
                eventType: 'TRADER_INACTIVE_SKIPPED',
                level: 'warn',
                details: `Skipped copy for child ${a.child_account_id}: trader profile is ${traderProf?.status || 'unknown'}.`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }

          const lotSettings = RiskEngine.normalizeLotSettingsFromRow(a);
          const cleanParentSym = String(symbol).trim();
          const isGoldTradeOrAccount =
            RiskEngine.isGoldSymbol(cleanParentSym) || RiskEngine.isGoldSymbol(childAcc.trading_symbol);

          let resolvedChildSymbol = '';
          let brokerLimits: { minLot: number; maxLot: number; lotStep: number } | undefined;

          if (isGoldTradeOrAccount) {
            const symResolution = RiskEngine.resolveGoldChildSymbol({
              parentSymbol: cleanParentSym,
              childTradingSymbol: childAcc.trading_symbol,
              childSymbolVerified: childAcc.symbol_verified,
              childVerifiedSymbolSpecs: childAcc.verified_symbol_specs,
              symbolPrefix: lotSettings.symbolPrefix,
              symbolSuffix: lotSettings.symbolSuffix,
            });

            if (!symResolution.valid) {
              await bridgeStore.addSyncLog(
                {
                  eventType: symResolution.code || 'UNVERIFIED_GOLD_SYMBOL',
                  level: 'warn',
                  details: `Skipped Gold copy for child ${a.child_account_id} (parent "${cleanParentSym}" -> child "${childAcc.trading_symbol || 'unset'}"): ${symResolution.reason}`,
                  ticket: parentTicketStr,
                },
                dbClient
              );
              continue;
            }

            resolvedChildSymbol = symResolution.childSymbol;
            brokerLimits = symResolution.brokerLimits;
          } else {
            const targetChildSym = RiskEngine.adjustSymbol(
              cleanParentSym,
              lotSettings.symbolPrefix,
              lotSettings.symbolSuffix
            );
            const specsMap =
              childAcc.verified_symbol_specs && typeof childAcc.verified_symbol_specs === 'object'
                ? childAcc.verified_symbol_specs
                : {};
            const rawSpec = specsMap[targetChildSym] || specsMap[cleanParentSym];
            brokerLimits = RiskEngine.extractValidBrokerLimits(rawSpec);
            resolvedChildSymbol = targetChildSym;
          }

          assignedChildren.push({
            childAccountId: a.child_account_id,
            lotSettings,
            childBalance: verifiedBal,
            childEquity: Number.isFinite(verifiedEq) ? verifiedEq : verifiedBal,
            activationEpoch: Number(a.activation_epoch) || 1,
            resolvedChildSymbol,
            brokerLimits,
          });
        }
      }
    } catch (dbErr: any) {
      console.error('[Bridge] Supabase assignments query failure:', dbErr.message);
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_TRADE_OPEN_ERROR',
          level: 'error',
          details: `Failed resolving child assignments for parent ticket #${parentTicketStr}: ${dbErr.message}`,
          ticket: parentTicketStr,
        },
        dbClient
      );
      return res.status(500).json({
        success: false,
        error: `Bridge persistence error while resolving child assignments: ${dbErr.message}`,
      });
    }

    if (assignedChildren.length === 0) {
      await bridgeStore.addSyncLog(
        {
          eventType: 'NO_ACTIVE_CHILDREN',
          level: 'info',
          details: `Parent trade #${parentTicketStr} received, but no active, verified child accounts are currently assigned to parent ${auth.terminal.accountId}.`,
          ticket: parentTicketStr,
        },
        dbClient
      );

      return res.status(200).json({
        success: true,
        parentTicket: parentTicketStr,
        childInstructionsQueued: 0,
        message: 'No active, verified child account assignments found for this parent account.',
        instructions: [],
      });
    }

    const queuedInstructions = [];

    try {
      for (const child of assignedChildren) {
        const sizing = RiskEngine.calculateChildLots({
          parentSymbol: symbol,
          resolvedChildSymbol: child.resolvedChildSymbol,
          parentLots: parentLotsNum,
          orderType: type,
          parentEquity,
          parentBalance,
          childEquity: child.childEquity,
          childBalance: child.childBalance,
          lotSettings: child.lotSettings,
          brokerLimits: child.brokerLimits,
        });

        if (!sizing.valid) {
          await bridgeStore.addSyncLog(
            {
              eventType: 'RISK_ENGINE_REJECTED',
              level: 'warn',
              details: `Skipped copy for child ${child.childAccountId}: ${sizing.reason}`,
              ticket: parentTicketStr,
            },
            dbClient
          );
          continue;
        }

        const shouldSyncSlTp = child.lotSettings.syncSlTp !== false;
        const effectiveSl = shouldSyncSlTp && sl != null && sl !== '' ? Number(sl) : undefined;
        const effectiveTp = shouldSyncSlTp && tp != null && tp !== '' ? Number(tp) : undefined;
        const hasSL = effectiveSl !== undefined && Number.isFinite(effectiveSl);
        const hasTP = effectiveTp !== undefined && Number.isFinite(effectiveTp);

        // Durable idempotent queueing
        const idempotencyKey = `${parentTicketStr}_${child.childAccountId}_OPEN`;
        const { instruction, isDuplicate } = await bridgeStore.queueInstruction(
          {
            idempotencyKey,
            action: 'OPEN',
            childAccountId: child.childAccountId,
            parentAccountId: auth.terminal.accountId,
            parentTicket: parentTicketStr,
            symbol: sizing.childSymbol,
            orderType: type,
            lots: sizing.childLots,
            parentLots: parentLotsNum,
            openPrice: openPrice != null && openPrice !== '' ? Number(openPrice) : undefined,
            sl: hasSL ? effectiveSl : undefined,
            tp: hasTP ? effectiveTp : undefined,
            hasSL,
            hasTP,
            hasSl: hasSL,
            hasTp: hasTP,
            slippageMaxPips: child.lotSettings.slippageMaxPips,
            magicNumber: magicNumStr,
            comment: sanitizeTradeNotesForStudent(comment) || 'TradeSync Copy',
            activationEpoch: child.activationEpoch,
            parentEventTimestamp: parentEventTimestampIso,
          },
          dbClient
        );

        queuedInstructions.push({
          instructionId: instruction.instructionId,
          childAccountId: instruction.childAccountId,
          symbol: instruction.symbol,
          lots: instruction.lots,
          isDuplicate,
        });
      }

      if (queuedInstructions.length > 0) {
        await bridgeStore.addSyncLog(
          {
            eventType: 'BRIDGE_PARENT_TRADE_OPEN',
            level: 'info',
            details: `Parent trade #${parentTicketStr} (${type} ${String(symbol).trim()} ${parentLotsNum} lots) queued across ${queuedInstructions.length} active child account(s).`,
            ticket: parentTicketStr,
          },
          dbClient
        );
      }
    } catch (queueErr: any) {
      console.error('[TradeOpen] Instruction/mapping persistence error:', queueErr.message);
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_TRADE_OPEN_ERROR',
          level: 'error',
          details: `Failed queuing OPEN instructions/mappings for parent ticket #${parentTicketStr}: ${queueErr.message}`,
          ticket: parentTicketStr,
        },
        dbClient
      );
      return res.status(500).json({
        success: false,
        error: queueErr.message || 'Failed to persist trade-open instruction and mapping.',
      });
    }

    return res.status(200).json({
      success: true,
      parentTicket: parentTicketStr,
      childInstructionsQueued: queuedInstructions.length,
      instructions: queuedInstructions,
    });
  });

  /**
   * 4. Parent Trade Close Event (Broadcaster EA hook)
   * POST /api/v1/bridge/events/trade-close
   */
  registerRoute('post', '/api/v1/bridge/events/trade-close', async (req: Request, res: Response) => {
    const auth = await authenticateTerminal(req);
    if (!auth.terminal) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.code ? { code: auth.code } : {}),
        error: auth.error,
      });
    }
    const terminal = auth.terminal;

    if (terminal.accountRole !== 'parent') {
      return res.status(403).json({ success: false, error: 'Forbidden: Only Parent terminals may broadcast trade closures.' });
    }

    const {
      ticket,
      closeType,
      closedLots,
      remainingLots,
      totalLots,
      dealTicket,
      closePrice,
      realizedProfit,
      commission,
      swap,
    } = req.body;
    if (ticket == null) {
      return res.status(400).json({ success: false, error: 'Missing ticket parameter' });
    }

    const parentTicketStr = String(ticket).trim();
    const dbClient = auth.dbClient || requireServiceRoleClient(res);
    if (!dbClient) return;

    const normalizedCloseType = typeof closeType === 'string' ? closeType.trim().toUpperCase() : '';
    const remainingLotsNum = remainingLots != null && remainingLots !== '' ? Number(remainingLots) : 0;
    const isPartialClose =
      normalizedCloseType === 'PARTIAL' ||
      (Number.isFinite(remainingLotsNum) && remainingLotsNum > 0.00001 && normalizedCloseType !== 'FULL');

    try {
      // 1. Primary lookup: targeted query on trade_mappings for this parent account + ticket
      const { data: mapRows, error: mapErr } = await dbClient
        .from('trade_mappings')
        .select('*')
        .eq('parent_trade_ticket', parentTicketStr)
        .eq('parent_account_id', terminal.accountId);

      if (mapErr) {
        return res.status(500).json({ success: false, error: `Failed to query trade_mappings: ${mapErr.message}` });
      }

      let mappings = (mapRows || []).map((r: any) => ({
        id: r.id,
        parentTradeTicket: String(r.parent_trade_ticket),
        childTradeTicket: r.child_trade_ticket != null ? String(r.child_trade_ticket) : '0',
        parentAccountId: r.parent_account_id,
        childAccountId: r.child_account_id,
        symbol: r.symbol,
        orderType: r.order_type as any,
        parentLots: Number(r.parent_lots),
        childLots: Number(r.child_lots),
        childRemainingLots:
          r.child_remaining_lots != null && Number.isFinite(Number(r.child_remaining_lots))
            ? Number(r.child_remaining_lots)
            : Number(r.child_lots),
        partialCloseCount: Number(r.partial_close_count) || 0,
        status: r.status as any,
      }));

      // 2. Resilient fallback for delayed acknowledgments
      if (mappings.length === 0) {
        const { data: openInstructions, error: oiErr } = await dbClient
          .from('bridge_instructions')
          .select('child_account_id, symbol, order_type, lots, child_ticket')
          .eq('parent_account_id', terminal.accountId)
          .eq('parent_ticket', parentTicketStr)
          .eq('action', 'OPEN');

        if (oiErr) {
          console.warn('[TradeClose] Fallback instruction lookup notice:', oiErr.message);
        } else if (openInstructions && openInstructions.length > 0) {
          mappings = openInstructions.map((oi) => ({
            id: `map_fallback_${parentTicketStr}_${oi.child_account_id}`,
            parentTradeTicket: parentTicketStr,
            childTradeTicket: oi.child_ticket != null ? String(oi.child_ticket) : '0',
            parentAccountId: terminal.accountId,
            childAccountId: oi.child_account_id,
            symbol: oi.symbol,
            orderType: oi.order_type as any,
            parentLots: Number(oi.lots),
            childLots: Number(oi.lots),
            childRemainingLots: Number(oi.lots),
            partialCloseCount: 0,
            status: 'PENDING' as any,
          }));
        }
      }

      if (isPartialClose) {
        const closedLotsNum = closedLots != null && closedLots !== '' ? Number(closedLots) : NaN;
        if (!Number.isFinite(closedLotsNum) || closedLotsNum <= 0 || !Number.isFinite(remainingLotsNum) || remainingLotsNum <= 0) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_PARTIAL_CLOSE_VOLUME',
            error: 'Partial close requires positive finite closedLots and remainingLots.',
          });
        }

        // Update parent open trade volume cleanly without marking parent CLOSED
        await dbClient
          .from('trades')
          .update({ volume: remainingLotsNum, status: 'OPEN', updated_at: new Date().toISOString() })
          .eq('account_id', terminal.accountId)
          .eq('ticket', parentTicketStr);

        const openMappings = mappings.filter((m) => m.status !== 'CLOSED' && m.status !== 'FAILED');
        const queuedClose: any[] = [];
        const rejectedChildren: Array<{ childAccountId: string; reason: string }> = [];

        for (const map of openMappings) {
          let { data: childAcc, error: childAccErr } = await dbClient
            .from('mt5_accounts')
            .select('id, trading_symbol, symbol_verified, verified_symbol_specs')
            .eq('id', map.childAccountId)
            .maybeSingle();

          if (childAccErr && (isMissingRelationError(childAccErr) || isMissingRiskColumnError(childAccErr))) {
            const fbChild = await dbClient
              .from('mt5_accounts')
              .select('id, verified_symbol_specs')
              .eq('id', map.childAccountId)
              .maybeSingle();
            childAcc = fbChild.data as any;
          }

          let targetSymbol = String(map.symbol || '').trim();
          let brokerLimits: { minLot: number; maxLot: number; lotStep: number } | undefined;

          if (RiskEngine.isGoldSymbol(targetSymbol) || RiskEngine.isGoldSymbol(childAcc?.trading_symbol)) {
            const symResolution = RiskEngine.resolveGoldChildSymbol({
              parentSymbol: targetSymbol,
              childTradingSymbol: childAcc?.trading_symbol,
              childSymbolVerified: childAcc?.symbol_verified,
              childVerifiedSymbolSpecs: childAcc?.verified_symbol_specs,
              mappingSymbol: targetSymbol,
            });
            if (!symResolution.valid) {
              rejectedChildren.push({
                childAccountId: map.childAccountId,
                reason: symResolution.reason || 'Gold symbol verification failed on partial close.',
              });
              await bridgeStore.addSyncLog(
                {
                  eventType: symResolution.code || 'GOLD_CLOSE_SYMBOL_MISMATCH',
                  level: 'warn',
                  details: `Partial close rejected for child ${map.childAccountId} (parent #${parentTicketStr}): ${symResolution.reason}`,
                  ticket: parentTicketStr,
                },
                dbClient
              );
              continue;
            }
            targetSymbol = symResolution.childSymbol;
            brokerLimits = symResolution.brokerLimits;
          } else {
            const specsMap =
              childAcc?.verified_symbol_specs && typeof childAcc.verified_symbol_specs === 'object'
                ? childAcc.verified_symbol_specs
                : {};
            brokerLimits = RiskEngine.extractValidBrokerLimits(specsMap[targetSymbol]);
          }

          const inferredTotalLots =
            totalLots != null && Number.isFinite(Number(totalLots)) && Number(totalLots) > 0
              ? Number(totalLots)
              : Number.isFinite(map.parentLots) && map.parentLots >= closedLotsNum + remainingLotsNum - 1e-6
              ? map.parentLots
              : closedLotsNum + remainingLotsNum;

          const partialCalc = RiskEngine.calculatePartialChildCloseLots({
            symbol: targetSymbol,
            closedParentLots: closedLotsNum,
            remainingParentLots: remainingLotsNum,
            initialParentLots: inferredTotalLots,
            currentChildRemainingLots: map.childRemainingLots,
            partialCloseCount: map.partialCloseCount,
            brokerLimits,
          });

          if (!partialCalc.valid) {
            rejectedChildren.push({
              childAccountId: map.childAccountId,
              reason: partialCalc.reason || 'Partial close failed broker lot validation.',
            });
            await bridgeStore.addSyncLog(
              {
                eventType: 'PARTIAL_CLOSE_REJECTED',
                level: 'warn',
                details: `Partial close rejected for child ${map.childAccountId} (parent #${parentTicketStr}): ${partialCalc.reason}`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }

          const dealPart =
            dealTicket != null && String(dealTicket).trim() !== ''
              ? String(dealTicket).trim()
              : `${closedLotsNum}_${remainingLotsNum}_${map.partialCloseCount + 1}`;
          const idempotencyKey = `${parentTicketStr}_${map.childAccountId}_CLOSE_PARTIAL_${dealPart}`;
          const childTicketVal =
            map.childTradeTicket && String(map.childTradeTicket) !== '0'
              ? String(map.childTradeTicket)
              : undefined;

          const { instruction, isDuplicate } = await bridgeStore.queueInstruction(
            {
              idempotencyKey,
              action: 'CLOSE',
              childAccountId: map.childAccountId,
              parentAccountId: terminal.accountId,
              parentTicket: parentTicketStr,
              childTicket: childTicketVal,
              symbol: targetSymbol,
              orderType: map.orderType,
              lots: partialCalc.childCloseLots,
              magicNumber: '888999',
              comment: 'TradeSync Partial Close',
            },
            dbClient
          );

          queuedClose.push({
            instructionId: instruction.instructionId,
            childAccountId: instruction.childAccountId,
            childTicket: instruction.childTicket,
            symbol: instruction.symbol,
            lots: instruction.lots,
            childRemainingAfterLots: partialCalc.childRemainingLotsAfter,
            closeFraction: partialCalc.closeRatio,
            isDuplicate,
          });
        }

        if (queuedClose.length > 0) {
          await bridgeStore.addSyncLog(
            {
              eventType: 'BRIDGE_PARENT_TRADE_PARTIAL_CLOSE',
              level: 'info',
              details: `Parent trade #${parentTicketStr} proportional partial close (${closedLotsNum} closed / ${remainingLotsNum} remaining) queued across ${queuedClose.length} child terminal(s).`,
              ticket: parentTicketStr,
            },
            dbClient
          );
        }

        return res.status(200).json({
          success: true,
          parentTicket: parentTicketStr,
          closeType: 'PARTIAL',
          partialCloseHandled: 'queued',
          closeInstructionsQueued: queuedClose.length,
          instructions: queuedClose,
          rejectedChildren,
        });
      }

      // Full close: persist authoritative parent close deal fields (never fabricates realized P&L when omitted)
      await bridgeStore.recordParentTradeClose(
        {
          accountId: terminal.accountId,
          ticket: parentTicketStr,
          closePrice: closePrice != null && closePrice !== '' ? Number(closePrice) : undefined,
          realizedProfit: realizedProfit != null && realizedProfit !== '' ? Number(realizedProfit) : undefined,
          commission: commission != null && commission !== '' ? Number(commission) : undefined,
          swap: swap != null && swap !== '' ? Number(swap) : undefined,
        },
        dbClient
      );

      const queuedClose = [];
      const rejectedChildren: Array<{ childAccountId: string; reason: string }> = [];
      for (const map of mappings.filter((m) => m.status !== 'CLOSED' && m.status !== 'FAILED')) {
        let { data: childAcc, error: childAccErr } = await dbClient
          .from('mt5_accounts')
          .select('id, trading_symbol, symbol_verified, verified_symbol_specs')
          .eq('id', map.childAccountId)
          .maybeSingle();

        if (childAccErr && (isMissingRelationError(childAccErr) || isMissingRiskColumnError(childAccErr))) {
          const fbChild = await dbClient
            .from('mt5_accounts')
            .select('id, verified_symbol_specs')
            .eq('id', map.childAccountId)
            .maybeSingle();
          childAcc = fbChild.data as any;
        }

        let targetSymbol = String(map.symbol || '').trim();
        if (RiskEngine.isGoldSymbol(targetSymbol) || RiskEngine.isGoldSymbol(childAcc?.trading_symbol)) {
          const symResolution = RiskEngine.resolveGoldChildSymbol({
            parentSymbol: targetSymbol,
            childTradingSymbol: childAcc?.trading_symbol,
            childSymbolVerified: childAcc?.symbol_verified,
            childVerifiedSymbolSpecs: childAcc?.verified_symbol_specs,
            mappingSymbol: targetSymbol,
          });
          if (!symResolution.valid) {
            rejectedChildren.push({
              childAccountId: map.childAccountId,
              reason: symResolution.reason || 'Gold symbol verification failed on full close.',
            });
            await bridgeStore.addSyncLog(
              {
                eventType: symResolution.code || 'GOLD_CLOSE_SYMBOL_MISMATCH',
                level: 'warn',
                details: `Full close rejected for child ${map.childAccountId} (parent #${parentTicketStr}): ${symResolution.reason}`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }
          targetSymbol = symResolution.childSymbol;
        }

        const idempotencyKey = `${parentTicketStr}_${map.childAccountId}_CLOSE`;
        const childTicketVal = map.childTradeTicket && String(map.childTradeTicket) !== '0' ? String(map.childTradeTicket) : undefined;
        const lotsToClose = Number.isFinite(map.childRemainingLots) && map.childRemainingLots > 0
          ? map.childRemainingLots
          : map.childLots;
        const { instruction, isDuplicate } = await bridgeStore.queueInstruction(
          {
            idempotencyKey,
            action: 'CLOSE',
            childAccountId: map.childAccountId,
            parentAccountId: terminal.accountId,
            parentTicket: parentTicketStr,
            childTicket: childTicketVal,
            symbol: targetSymbol,
            orderType: map.orderType,
            lots: lotsToClose,
            magicNumber: '888999',
            comment: 'TradeSync Close',
          },
          dbClient
        );

        queuedClose.push({
          instructionId: instruction.instructionId,
          childAccountId: instruction.childAccountId,
          childTicket: instruction.childTicket,
          symbol: instruction.symbol,
          lots: instruction.lots,
          isDuplicate,
        });
      }

      if (queuedClose.length > 0) {
        await bridgeStore.addSyncLog(
          {
            eventType: 'BRIDGE_PARENT_TRADE_CLOSE',
            level: 'info',
            details: `Parent trade #${parentTicketStr} full close queued across ${queuedClose.length} follower terminal(s).`,
            ticket: parentTicketStr,
          },
          dbClient
        );
      }

      return res.status(200).json({
        success: true,
        parentTicket: parentTicketStr,
        closeInstructionsQueued: queuedClose.length,
        instructions: queuedClose,
        ...(rejectedChildren.length > 0 ? { rejectedChildren } : {}),
      });
    } catch (err: any) {
      console.error('[TradeClose] Execution error:', err.message);
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_TRADE_CLOSE_ERROR',
          level: 'error',
          details: `Failed queuing CLOSE instructions for parent ticket #${parentTicketStr}: ${err.message}`,
          ticket: parentTicketStr,
        },
        dbClient
      );
      return res.status(500).json({ success: false, error: err.message || 'Failed to queue close instructions' });
    }
  });

  /**
   * 5. Parent Trade Modify Event (Broadcaster EA hook)
   * POST /api/v1/bridge/events/trade-modify
   */
  registerRoute('post', '/api/v1/bridge/events/trade-modify', async (req: Request, res: Response) => {
    const auth = await authenticateTerminal(req);
    if (!auth.terminal) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.code ? { code: auth.code } : {}),
        error: auth.error,
      });
    }
    const terminal = auth.terminal;

    if (terminal.accountRole !== 'parent') {
      return res.status(403).json({ success: false, error: 'Forbidden: Only Parent terminals may broadcast trade modifications.' });
    }

    const { ticket, sl, tp } = req.body;
    if (ticket == null) {
      return res.status(400).json({ success: false, error: 'Missing ticket parameter' });
    }

    const parentTicketStr = String(ticket).trim();
    const dbClient = auth.dbClient || requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const { data: mapRows, error: mapErr } = await dbClient
        .from('trade_mappings')
        .select('*')
        .eq('parent_trade_ticket', parentTicketStr)
        .eq('parent_account_id', terminal.accountId);

      if (mapErr) {
        return res.status(500).json({ success: false, error: `Failed to query trade_mappings: ${mapErr.message}` });
      }

      let mappings = (mapRows || []).map((r: any) => ({
        id: r.id,
        parentTradeTicket: String(r.parent_trade_ticket),
        childTradeTicket: r.child_trade_ticket != null ? String(r.child_trade_ticket) : '0',
        mentorId: '',
        traderId: '',
        parentAccountId: r.parent_account_id,
        childAccountId: r.child_account_id,
        symbol: r.symbol,
        orderType: r.order_type as any,
        parentLots: Number(r.parent_lots),
        childLots: Number(r.child_lots),
        openTime: r.open_time,
        latencyMs: Number(r.latency_ms) || 0,
        status: r.status as any,
        retryCount: Number(r.retry_count) || 0,
      }));

      if (mappings.length === 0) {
        const { data: openInstructions, error: oiErr } = await dbClient
          .from('bridge_instructions')
          .select('child_account_id, symbol, order_type, lots, child_ticket')
          .eq('parent_account_id', terminal.accountId)
          .eq('parent_ticket', parentTicketStr)
          .eq('action', 'OPEN');

        if (oiErr) {
          console.warn('[TradeModify] Fallback lookup notice:', oiErr.message);
        } else if (openInstructions && openInstructions.length > 0) {
          mappings = openInstructions.map((oi) => ({
            id: `map_mod_${parentTicketStr}_${oi.child_account_id}`,
            parentTradeTicket: parentTicketStr,
            childTradeTicket: oi.child_ticket != null ? String(oi.child_ticket) : '0',
            mentorId: '',
            traderId: '',
            parentAccountId: terminal.accountId,
            childAccountId: oi.child_account_id,
            symbol: oi.symbol,
            orderType: oi.order_type as any,
            parentLots: Number(oi.lots),
            childLots: Number(oi.lots),
            openTime: new Date().toISOString(),
            latencyMs: 0,
            status: 'PENDING' as any,
            retryCount: 0,
          }));
        }
      }

      const { data: activeAssigns } = await dbClient
        .from('mentor_assignments')
        .select('*')
        .eq('parent_account_id', terminal.accountId)
        .eq('status', 'active');

      const syncSlTpByChild = new Map<string, boolean>();
      for (const a of activeAssigns || []) {
        if (a?.child_account_id) {
          syncSlTpByChild.set(a.child_account_id, a.sync_sl_tp !== false);
        }
      }

      let modifiedCount = 0;
      const rejectedChildren: Array<{ childAccountId: string; reason: string }> = [];
      for (const map of mappings) {
        if (syncSlTpByChild.get(map.childAccountId) === false) {
          await bridgeStore.addSyncLog(
            {
              eventType: 'SL_TP_MODIFY_SKIPPED',
              level: 'info',
              details: `Skipped SL/TP modification on child account ${map.childAccountId} for parent ticket #${parentTicketStr}: sync_sl_tp is disabled.`,
              ticket: parentTicketStr,
            },
            dbClient
          );
          continue;
        }

        let { data: childAcc, error: childAccErr } = await dbClient
          .from('mt5_accounts')
          .select('id, trading_symbol, symbol_verified, verified_symbol_specs')
          .eq('id', map.childAccountId)
          .maybeSingle();

        if (childAccErr && (isMissingRelationError(childAccErr) || isMissingRiskColumnError(childAccErr))) {
          const fbChild = await dbClient
            .from('mt5_accounts')
            .select('id, verified_symbol_specs')
            .eq('id', map.childAccountId)
            .maybeSingle();
          childAcc = fbChild.data as any;
        }

        let targetSymbol = String(map.symbol || '').trim();
        if (RiskEngine.isGoldSymbol(targetSymbol) || RiskEngine.isGoldSymbol(childAcc?.trading_symbol)) {
          const symResolution = RiskEngine.resolveGoldChildSymbol({
            parentSymbol: targetSymbol,
            childTradingSymbol: childAcc?.trading_symbol,
            childSymbolVerified: childAcc?.symbol_verified,
            childVerifiedSymbolSpecs: childAcc?.verified_symbol_specs,
            mappingSymbol: targetSymbol,
          });
          if (!symResolution.valid) {
            rejectedChildren.push({
              childAccountId: map.childAccountId,
              reason: symResolution.reason || 'Gold symbol verification failed on SL/TP modify.',
            });
            await bridgeStore.addSyncLog(
              {
                eventType: symResolution.code || 'GOLD_MODIFY_SYMBOL_MISMATCH',
                level: 'warn',
                details: `SL/TP modify rejected for child ${map.childAccountId} (parent #${parentTicketStr}): ${symResolution.reason}`,
                ticket: parentTicketStr,
              },
              dbClient
            );
            continue;
          }
          targetSymbol = symResolution.childSymbol;
        }

        const idempotencyKey = `${parentTicketStr}_${map.childAccountId}_MODIFY_${sl}_${tp}`;
        const childTicketVal = map.childTradeTicket && String(map.childTradeTicket) !== '0' ? String(map.childTradeTicket) : undefined;
        await bridgeStore.queueInstruction(
          {
            idempotencyKey,
            action: 'MODIFY',
            childAccountId: map.childAccountId,
            parentAccountId: terminal.accountId,
            parentTicket: parentTicketStr,
            childTicket: childTicketVal,
            symbol: targetSymbol,
            orderType: map.orderType,
            lots: map.childLots,
            sl: sl != null && sl !== '' ? Number(sl) : undefined,
            tp: tp != null && tp !== '' ? Number(tp) : undefined,
            hasSL: sl != null && sl !== '',
            hasTP: tp != null && tp !== '',
            hasSl: sl != null && sl !== '',
            hasTp: tp != null && tp !== '',
            magicNumber: '888999',
            comment: 'TradeSync SL/TP Modify',
          },
          dbClient
        );
        modifiedCount += 1;
      }

      if (modifiedCount > 0) {
        await bridgeStore.addSyncLog(
          {
            eventType: 'BRIDGE_PARENT_TRADE_MODIFY',
            level: 'info',
            details: `Parent ticket #${parentTicketStr} SL/TP modification queued across ${modifiedCount} follower terminal(s).`,
            ticket: parentTicketStr,
          },
          dbClient
        );
      }

      return res.status(200).json({
        success: true,
        parentTicket: parentTicketStr,
        modifiedCount,
        ...(rejectedChildren.length > 0 ? { rejectedChildren } : {}),
      });
    } catch (err: any) {
      console.error('[TradeModify] Execution error:', err.message);
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_TRADE_MODIFY_ERROR',
          level: 'error',
          details: `Failed queuing MODIFY instructions for parent ticket #${parentTicketStr}: ${err.message}`,
          ticket: parentTicketStr,
        },
        dbClient
      );
      return res.status(500).json({ success: false, error: err.message || 'Failed to queue modify instructions' });
    }
  });

  /**
   * 6. Child Pending Instructions Polling (Receiver EA hook)
   * GET /api/v1/bridge/instructions/pending
   */
  registerRoute('get', '/api/v1/bridge/instructions/pending', async (req: Request, res: Response) => {
    const auth = await authenticateTerminal(req, { touchDb: 'throttled', throttleMs: 15_000 });
    if (!auth.terminal) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.code ? { code: auth.code } : {}),
        error: auth.error,
      });
    }

    if (auth.terminal.accountRole !== 'child') {
      return res.status(403).json({ success: false, error: 'Forbidden: Only Child terminals may poll copy instructions.' });
    }

    const dbClient = auth.dbClient || requireServiceRoleClient(res);
    if (!dbClient) return;

    if (auth.terminal.previousConnectionStatus !== 'connected') {
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_TERMINAL_CONNECTED',
          level: 'success',
          details: `CHILD MT5 Demo terminal #${auth.terminal.accountNumber} (${auth.terminal.brokerServer}) connected on instruction poll.`,
          latencyMs: auth.terminal.pingMs,
        },
        dbClient
      );
    }

    try {
      const pending = await bridgeStore.pollPendingInstructions(auth.terminal.accountId, 20, dbClient);
      const sanitizedPending = pending.map(
        ({
          parentAccountId: _dropParentAccId,
          parentLots: _dropParentLots,
          parentEventTimestamp: _dropParentTs,
          idempotencyKey: _dropIdempotencyKey,
          comment,
          ...rest
        }) => ({
          ...rest,
          comment: scrubParentTicketReferences(comment) || 'TradeSync Copy',
        })
      );
      return res.status(200).json({
        success: true,
        count: sanitizedPending.length,
        instructions: sanitizedPending,
      });
    } catch (err: any) {
      console.error('[BridgePoll] Failed to poll pending instructions:', err.message);
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_POLL_ERROR',
          level: 'error',
          details: `Failed polling instructions for child #${auth.terminal.accountNumber}: ${err.message}`,
        },
        dbClient
      );
      return res.status(500).json({ success: false, error: err.message || 'Failed to poll pending instructions' });
    }
  });

  /**
   * 7. Child Execution Acknowledgment & Broker Results (Receiver EA hook)
   * POST /api/v1/bridge/instructions/ack
   */
  const VALID_ACK_STATUSES = new Set<MappingExecutionStatus>([
    'EXECUTED',
    'FAILED',
    'REJECTED_MARGIN',
    'REJECTED_OFF_QUOTES',
    'SLIPPAGE_EXCEEDED',
    'RETRIED',
    'SKIPPED_LOT_LIMIT',
  ]);

  registerRoute('post', '/api/v1/bridge/instructions/ack', async (req: Request, res: Response) => {
    const auth = await authenticateTerminal(req);
    if (!auth.terminal) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.code ? { code: auth.code } : {}),
        error: auth.error,
      });
    }

    if (auth.terminal.accountRole !== 'child') {
      return res.status(403).json({ success: false, error: 'Forbidden: Only Child terminals may acknowledge execution.' });
    }

    const {
      instructionId,
      status,
      childTicket,
      fillPrice,
      executedLots,
      realizedProfit,
      commission,
      swap,
      closePrice,
      brokerErrorCode,
      brokerErrorMessage,
      executionLatencyMs,
    } = req.body;

    if (!instructionId || !status) {
      return res.status(400).json({ success: false, error: 'Missing instructionId or status' });
    }

    if (!VALID_ACK_STATUSES.has(status)) {
      return res.status(400).json({ success: false, error: `Invalid execution acknowledgment status: ${status}` });
    }

    const dbClient = auth.dbClient || requireServiceRoleClient(res);
    if (!dbClient) return;

    const childTicketStr = childTicket != null ? String(childTicket).trim() : undefined;
    const ackResult = await bridgeStore.acknowledgeInstruction(
      auth.terminal.accountId,
      {
        instructionId: String(instructionId).trim(),
        status,
        childTicket: childTicketStr,
        fillPrice: fillPrice != null && fillPrice !== '' ? Number(fillPrice) : undefined,
        executedLots: executedLots != null && executedLots !== '' ? Number(executedLots) : undefined,
        realizedProfit: realizedProfit != null && realizedProfit !== '' ? Number(realizedProfit) : undefined,
        commission: commission != null && commission !== '' ? Number(commission) : undefined,
        swap: swap != null && swap !== '' ? Number(swap) : undefined,
        closePrice: closePrice != null && closePrice !== '' ? Number(closePrice) : undefined,
        brokerErrorCode: brokerErrorCode != null && brokerErrorCode !== '' ? Number(brokerErrorCode) : undefined,
        brokerErrorMessage: brokerErrorMessage != null ? String(brokerErrorMessage) : undefined,
        executionLatencyMs: executionLatencyMs != null && executionLatencyMs !== '' ? Number(executionLatencyMs) : undefined,
      },
      dbClient
    );

    if (!ackResult.success) {
      if ((ackResult.statusCode || 500) >= 500) {
        await bridgeStore.addSyncLog(
          {
            eventType: 'BRIDGE_ACK_PERSISTENCE_ERROR',
            level: 'error',
            details: `Failed persisting execution ACK for instruction ${String(instructionId).trim()}: ${ackResult.error}`,
          },
          dbClient
        );
      }
      return res.status(ackResult.statusCode || 404).json({ success: false, error: ackResult.error });
    }

    return res.status(200).json({
      success: true,
      acknowledged: true,
      duplicate: Boolean(ackResult.duplicate),
    });
  });

  /**
   * 7b. Authoritative Closed Deal Telemetry Hook (Broadcaster or Receiver EA)
   * POST /api/v1/bridge/events/trade-deal
   */
  registerRoute('post', '/api/v1/bridge/events/trade-deal', async (req: Request, res: Response) => {
    const auth = await authenticateTerminal(req);
    if (!auth.terminal) {
      return res.status(auth.status || 401).json({
        success: false,
        ...(auth.code ? { code: auth.code } : {}),
        error: auth.error,
      });
    }

    const dbClient = auth.dbClient || requireServiceRoleClient(res);
    if (!dbClient) return;

    const {
      ticket,
      positionId,
      dealTicket,
      closeType,
      closeReason,
      closedLots,
      remainingLots,
      closePrice,
      realizedProfit,
      commission,
      swap,
    } = req.body || {};
    if (ticket == null || !String(ticket).trim()) {
      return res.status(400).json({ success: false, error: 'Missing ticket parameter' });
    }

    const ticketStr = String(ticket).trim();
    const profitNum = realizedProfit != null && realizedProfit !== '' ? Number(realizedProfit) : undefined;
    if (profitNum === undefined || !Number.isFinite(profitNum)) {
      return res.status(400).json({ success: false, error: 'A finite numeric realizedProfit from MT5 deal history is required.' });
    }

    const closePriceNum =
      closePrice != null && closePrice !== '' && Number.isFinite(Number(closePrice))
        ? Number(closePrice)
        : undefined;
    const commissionNum =
      commission != null && commission !== '' && Number.isFinite(Number(commission))
        ? Number(commission)
        : undefined;
    const swapNum =
      swap != null && swap !== '' && Number.isFinite(Number(swap))
        ? Number(swap)
        : undefined;

    if (auth.terminal.accountRole === 'child') {
      const closedLotsNum =
        closedLots != null && closedLots !== '' && Number.isFinite(Number(closedLots))
          ? Number(closedLots)
          : undefined;
      const remainingLotsNum =
        remainingLots != null && remainingLots !== '' && Number.isFinite(Number(remainingLots))
          ? Number(remainingLots)
          : undefined;

      const childResult = await bridgeStore.recordChildTradeDeal(
        {
          accountId: auth.terminal.accountId,
          ticket: ticketStr,
          positionId: positionId != null && String(positionId).trim() ? String(positionId).trim() : undefined,
          dealTicket: dealTicket != null && String(dealTicket).trim() ? String(dealTicket).trim() : undefined,
          closeType: closeType != null ? String(closeType) : undefined,
          closeReason: closeReason != null ? String(closeReason) : undefined,
          closedLots: closedLotsNum,
          remainingLots: remainingLotsNum,
          closePrice: closePriceNum,
          realizedProfit: profitNum,
          commission: commissionNum,
          swap: swapNum,
        },
        dbClient
      );

      return res.status(200).json({
        success: true,
        ticket: ticketStr,
        realizedProfit: profitNum,
        closeType: childResult.closeType,
        ...(childResult.duplicate ? { duplicate: true } : {}),
      });
    }

    await bridgeStore.recordParentTradeClose(
      {
        accountId: auth.terminal.accountId,
        ticket: ticketStr,
        closePrice: closePriceNum,
        realizedProfit: profitNum,
        commission: commissionNum,
        swap: swapNum,
      },
      dbClient
    );

    return res.status(200).json({ success: true, ticket: ticketStr, realizedProfit: profitNum });
  });

  /**
   * 8. Bridge Diagnostic Mappings & Real Logs (Authenticated & Tenant-Scoped / Admin)
   * GET /api/v1/bridge/mappings
   */
  registerRoute('get', '/api/v1/bridge/mappings', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const mappingResult = await bridgeStore.getTradeMappingsStrict(dbClient);
      if (mappingResult.schemaMissing) {
        return res.status(200).json({ success: true, mappings: [], schemaMissing: true });
      }
      if (mappingResult.error) {
        return res.status(500).json({ success: false, error: `Failed to query trade_mappings: ${mappingResult.error}` });
      }
      const mappings = mappingResult.rows;
      if (caller.isVerifiedAdmin) {
        return res.status(200).json({ success: true, mappings });
      }

      // Tenant isolation: non-admin callers may only inspect mappings for their own MT5 accounts
      const { data: ownedAccounts, error: ownedErr } = await dbClient
        .from('mt5_accounts')
        .select('id')
        .eq('user_id', caller.user.id);

      if (ownedErr) {
        return res.status(500).json({ success: false, error: `Failed to verify account ownership: ${ownedErr.message}` });
      }

      const ownedIds = new Set((ownedAccounts || []).map((a: any) => a.id));
      const studentCaller = isStudentCaller(caller);

      if (studentCaller) {
        const studentMappings = mappings
          .filter((m) => Boolean(m.childAccountId && ownedIds.has(m.childAccountId)))
          .map(
            ({
              parentTradeTicket: _dropParentTicket,
              parentLots: _dropParentLots,
              parentProfitUSD: _dropParentProfit,
              parentAccountId: _dropParentAccId,
              ...rest
            }: any) => {
              delete rest.parent_ticket;
              delete rest.parent_lots;
              delete rest.parent_profit_usd;
              delete rest.parent_account_id;
              return rest;
            }
          );
        return res.status(200).json({ success: true, mappings: studentMappings });
      }

      const scopedMappings = mappings.filter(
        (m) => (m.parentAccountId && ownedIds.has(m.parentAccountId)) || (m.childAccountId && ownedIds.has(m.childAccountId))
      );

      return res.status(200).json({ success: true, mappings: scopedMappings });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to load bridge mappings' });
    }
  });

  registerRoute('get', '/api/v1/bridge/logs', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
    if (!caller) return;

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const logResult = await bridgeStore.getSyncLogsStrict(dbClient);
      if (logResult.schemaMissing) {
        return res.status(200).json({ success: true, logs: [], schemaMissing: true });
      }
      if (logResult.error) {
        return res.status(500).json({ success: false, error: `Failed to query bridge_sync_logs: ${logResult.error}` });
      }
      return res.status(200).json({ success: true, logs: logResult.rows });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to load bridge logs' });
    }
  });

  /**
   * 8a-tenant. Tenant-Scoped Sync Logs Endpoint (Mentors / Traders / Admins)
   * GET /api/v1/bridge/my-logs
   */
  registerRoute('get', '/api/v1/bridge/my-logs', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    if (!caller.isVerifiedAdmin && caller.profile?.status !== 'active') {
      return res.status(403).json({ success: false, error: 'Forbidden: Active profile required.' });
    }

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const logResult = await bridgeStore.getSyncLogsStrict(dbClient);
      if (logResult.schemaMissing) {
        return res.status(200).json({ success: true, logs: [], schemaMissing: true });
      }
      if (logResult.error) {
        return res.status(500).json({ success: false, error: `Failed to query bridge_sync_logs: ${logResult.error}` });
      }
      const logs = logResult.rows;
      if (caller.isVerifiedAdmin) {
        return res.status(200).json({ success: true, logs });
      }

      if (isStudentCaller(caller)) {
        const [ownedAccRes, traderAssignRes] = await Promise.all([
          dbClient
            .from('mt5_accounts')
            .select('id, account_number, broker_server, account_role')
            .eq('user_id', caller.user.id),
          dbClient
            .from('mentor_assignments')
            .select('id, child_account_id')
            .eq('trader_id', caller.user.id),
        ]);

        const ownedChildAccounts = (ownedAccRes.data || []).filter((a: any) => a.account_role !== 'parent');
        const ownedChildIdsRaw = ownedChildAccounts.map((a: any) => String(a.id)).filter(Boolean);
        const ownedChildIds = new Set<string>(ownedChildIdsRaw.map((id) => id.toLowerCase()));
        const ownedAssignmentIds = new Set<string>(
          (traderAssignRes.data || [])
            .map((a: any) => String(a.id || '').toLowerCase())
            .filter(Boolean)
        );

        if (ownedChildIdsRaw.length === 0 && ownedAssignmentIds.size === 0) {
          return res.status(200).json({ success: true, logs: [] });
        }

        const ownedChildTickets = new Set<string>();
        const parentTickets = new Set<string>();
        const parentTicketsByChildTicket = new Map<string, Set<string>>();

        if (ownedChildIdsRaw.length > 0) {
          const [mapRes, instRes] = await Promise.all([
            dbClient
              .from('trade_mappings')
              .select('parent_trade_ticket, child_trade_ticket')
              .in('child_account_id', ownedChildIdsRaw),
            dbClient
              .from('bridge_instructions')
              .select('parent_ticket, child_ticket')
              .in('child_account_id', ownedChildIdsRaw),
          ]);

          const registerTicketPair = (childRaw: unknown, parentRaw: unknown) => {
            const pTicket = parentRaw != null ? String(parentRaw).trim() : '';
            if (pTicket && pTicket !== '0') {
              parentTickets.add(pTicket);
            }
            const cTicket = childRaw != null ? String(childRaw).trim() : '';
            if (cTicket && cTicket !== '0') {
              ownedChildTickets.add(cTicket);
              if (pTicket && pTicket !== '0') {
                const existingSet = parentTicketsByChildTicket.get(cTicket) || new Set<string>();
                existingSet.add(pTicket);
                parentTicketsByChildTicket.set(cTicket, existingSet);
              }
            }
          };

          for (const m of mapRes.data || []) {
            registerTicketPair(m.child_trade_ticket, m.parent_trade_ticket);
          }
          for (const inst of instRes.data || []) {
            registerTicketPair(inst.child_ticket, inst.parent_ticket);
          }
        }

        const scopedStudentLogs = filterAndScrubSyncLogsForStudent(logs, {
          ownedChildIds,
          ownedAssignmentIds,
          ownedChildTickets,
          parentTickets,
          parentTicketsByChildTicket,
          ownedAccounts: ownedChildAccounts.map((a: any) => ({
            id: String(a.id),
            accountNumber: String(a.account_number || '').trim(),
            brokerServer: String(a.broker_server || '').trim(),
          })),
        });

        return res.status(200).json({ success: true, logs: scopedStudentLogs });
      }

      // Mentor tenant isolation: collect MT5 account IDs owned by caller (plus mentor's follower accounts)
      const [ownedAccRes, mentorAssignRes] = await Promise.all([
        dbClient.from('mt5_accounts').select('id').eq('user_id', caller.user.id),
        dbClient.from('mentor_assignments').select('child_account_id').eq('mentor_id', caller.user.id),
      ]);

      const scopedAccountIds = Array.from(
        new Set<string>([
          ...((ownedAccRes.data || []).map((a: any) => a.id)),
          ...((mentorAssignRes.data || []).map((a: any) => a.child_account_id).filter(Boolean)),
        ])
      );

      if (scopedAccountIds.length === 0) {
        return res.status(200).json({ success: true, logs: [] });
      }

      const idList = scopedAccountIds.join(',');
      const [mapRes, instRes] = await Promise.all([
        dbClient
          .from('trade_mappings')
          .select('parent_trade_ticket, child_trade_ticket')
          .or(`parent_account_id.in.(${idList}),child_account_id.in.(${idList})`),
        dbClient
          .from('bridge_instructions')
          .select('parent_ticket, child_ticket')
          .or(`parent_account_id.in.(${idList}),child_account_id.in.(${idList})`),
      ]);

      const allowedTickets = new Set<string>();
      for (const m of mapRes.data || []) {
        if (m.parent_trade_ticket != null) allowedTickets.add(String(m.parent_trade_ticket));
        if (m.child_trade_ticket != null) allowedTickets.add(String(m.child_trade_ticket));
      }
      for (const inst of instRes.data || []) {
        if (inst.parent_ticket != null) allowedTickets.add(String(inst.parent_ticket));
        if (inst.child_ticket != null) allowedTickets.add(String(inst.child_ticket));
      }

      const scopedLogs = logs.filter((l) => l.ticket != null && allowedTickets.has(String(l.ticket)));
      return res.status(200).json({ success: true, logs: scopedLogs });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to load bridge logs' });
    }
  });

  /**
   * 8b. Tenant-Scoped Trades Endpoint
   * GET /api/v1/bridge/trades
   */
  registerRoute('get', '/api/v1/bridge/trades', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    if (!caller.isVerifiedAdmin && caller.profile?.status !== 'active') {
      return res.status(403).json({ success: false, error: 'Forbidden: Active profile required.' });
    }

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    const rawAccountIdQuery = req.query?.accountId;
    if (rawAccountIdQuery !== undefined && typeof rawAccountIdQuery !== 'string') {
      return res.status(400).json({ success: false, error: 'Invalid accountId parameter.' });
    }
    const requestedAccountId = typeof rawAccountIdQuery === 'string' ? rawAccountIdQuery.trim() : '';
    if (requestedAccountId && !isValidUUID(requestedAccountId)) {
      return res.status(400).json({ success: false, error: 'Invalid accountId parameter: valid UUID required.' });
    }

    try {
      if (caller.isVerifiedAdmin) {
        let adminQuery = dbClient.from('trades').select('*');
        if (requestedAccountId) {
          adminQuery = adminQuery.eq('account_id', requestedAccountId);
        }
        const { data, error } = await adminQuery
          .order('open_time', { ascending: false })
          .limit(requestedAccountId ? 100 : 300);
        if (error) return res.status(500).json({ success: false, error: error.message });
        return res.status(200).json({ success: true, trades: data || [] });
      }

      const studentCaller = isStudentCaller(caller);
      const [ownedRes, mentorAssignRes] = await Promise.all([
        dbClient.from('mt5_accounts').select('id, account_role').eq('user_id', caller.user.id),
        !studentCaller && caller.profile?.role === 'mentor'
          ? dbClient
              .from('mentor_assignments')
              .select('child_account_id')
              .eq('mentor_id', caller.user.id)
              .in('status', ['active', 'paused', 'suspended', 'inactive'])
          : Promise.resolve({ data: [], error: null } as any),
      ]);

      const ownedAllowedIds = (ownedRes.data || [])
        .filter((a: any) => !studentCaller || String(a.account_role || '').toLowerCase() !== 'parent')
        .map((a: any) => a.id);

      const scopedAccountIds = Array.from(
        new Set<string>([
          ...ownedAllowedIds,
          ...(studentCaller ? [] : (mentorAssignRes.data || []).map((a: any) => a.child_account_id).filter(Boolean)),
        ])
      );

      if (requestedAccountId) {
        if (!scopedAccountIds.includes(requestedAccountId)) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: You do not have permission to access trades for this account.',
          });
        }

        const { data, error } = await dbClient
          .from('trades')
          .select('*')
          .eq('account_id', requestedAccountId)
          .order('open_time', { ascending: false })
          .limit(100);

        if (error) return res.status(500).json({ success: false, error: error.message });
        const tradesOut = studentCaller
          ? (data || []).map((t: any) => sanitizeTradeRowForStudent(t))
          : data || [];
        return res.status(200).json({ success: true, trades: tradesOut });
      }

      if (scopedAccountIds.length === 0) {
        return res.status(200).json({ success: true, trades: [] });
      }

      const { data, error } = await dbClient
        .from('trades')
        .select('*')
        .in('account_id', scopedAccountIds)
        .order('open_time', { ascending: false })
        .limit(200);

      if (error) return res.status(500).json({ success: false, error: error.message });
      const tradesOut = studentCaller
        ? (data || []).map((t: any) => sanitizeTradeRowForStudent(t))
        : data || [];
      return res.status(200).json({ success: true, trades: tradesOut });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to load trades' });
    }
  });

  /**
   * 8c. Verified Active Mentors Directory
   * GET /api/v1/bridge/mentors/directory
   */
  registerRoute('get', '/api/v1/bridge/mentors/directory', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const studentCaller = isStudentCaller(caller);
      const [mentorsRes, parentAccsRes, activeAssignRes] = await Promise.all([
        dbClient.from('profiles').select('id, full_name, role, status, avatar_url').eq('role', 'mentor').eq('status', 'active'),
        dbClient
          .from('mt5_accounts')
          .select('id, user_id, account_number, broker_name, broker_server, account_type, connection_status, last_sync, error_message, ping_ms')
          .eq('account_role', 'parent'),
        studentCaller
          ? Promise.resolve({ data: [], error: null } as any)
          : dbClient.from('mentor_assignments').select('id, mentor_id').eq('status', 'active'),
      ]);

      if (mentorsRes.error) return res.status(500).json({ success: false, error: mentorsRes.error.message });

      const nowMs = Date.now();
      const parentByUser = new Map<string, any>();
      for (const acc of parentAccsRes.data || []) {
        if (!parentByUser.has(acc.user_id)) parentByUser.set(acc.user_id, acc);
      }

      const followerCountByMentor = new Map<string, number>();
      if (!studentCaller) {
        for (const a of activeAssignRes.data || []) {
          followerCountByMentor.set(a.mentor_id, (followerCountByMentor.get(a.mentor_id) || 0) + 1);
        }
      }

      const directory = (mentorsRes.data || []).map((m: any) => {
        const parent = parentByUser.get(m.id);
        const eff = parent
          ? computeEffectiveConnectionStatus(parent.connection_status, parent.last_sync, parent.error_message, nowMs)
          : null;
        if (studentCaller) {
          return {
            id: m.id,
            fullName: m.full_name || 'Verified Mentor',
            avatarUrl: m.avatar_url || null,
            inviteCode: `TS-${String(m.id).slice(0, 8).toUpperCase()}`,
            accountType: parent?.account_type || null,
            connectionStatus: eff ? eff.effectiveStatus : 'disconnected',
            isStale: eff ? eff.isStale : false,
            lastSync: parent?.last_sync || null,
          };
        }
        return {
          id: m.id,
          fullName: m.full_name || 'Verified Mentor',
          avatarUrl: m.avatar_url || null,
          inviteCode: `TS-${String(m.id).slice(0, 8).toUpperCase()}`,
          parentAccountId: parent?.id || null,
          parentAccountNumber: parent?.account_number || null,
          brokerName: parent?.broker_name || null,
          brokerServer: parent?.broker_server || null,
          accountType: parent?.account_type || null,
          connectionStatus: eff ? eff.effectiveStatus : 'disconnected',
          isStale: eff ? eff.isStale : false,
          lastSync: parent?.last_sync || null,
          activeFollowersCount: followerCountByMentor.get(m.id) || 0,
        };
      });

      return res.status(200).json({ success: true, mentors: directory });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to load mentor directory' });
    }
  });

  /**
   * 8d. Student Join / Link to Verified Mentor
   * POST /api/v1/bridge/assignments/join
   */
  registerRoute('post', '/api/v1/bridge/assignments/join', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const { inviteCodeOrMentorId, childAccountId, traderId, lotSettings, requestApproval, message } = req.body || {};
      const query = String(inviteCodeOrMentorId || '').trim();
      if (!query) {
        return res.status(400).json({ success: false, error: 'Mentor invite code or mentor UUID is required.' });
      }

      const targetTraderId = caller.isVerifiedAdmin && traderId && isValidUUID(traderId) ? String(traderId).trim() : caller.user.id;
      if (!caller.isVerifiedAdmin && caller.profile?.role !== 'trader') {
        return res.status(403).json({ success: false, error: 'Forbidden: Only student/trader accounts can join a mentor.' });
      }

      const { data: activeMentors, error: mentorErr } = await dbClient
        .from('profiles')
        .select('id, full_name, role, status')
        .eq('role', 'mentor')
        .eq('status', 'active');

      if (mentorErr) return res.status(500).json({ success: false, error: mentorErr.message });

      const cleanUpper = query.toUpperCase();
      const matchedMentor = (activeMentors || []).find((m: any) => {
        const deterministicCode = `TS-${String(m.id).slice(0, 8).toUpperCase()}`;
        return (
          String(m.id).toLowerCase() === query.toLowerCase() ||
          deterministicCode === cleanUpper ||
          deterministicCode.replace('TS-', '') === cleanUpper.replace(/^TS-/, '')
        );
      });

      if (!matchedMentor) {
        return res.status(404).json({
          success: false,
          code: 'MENTOR_NOT_FOUND',
          error: 'No verified active mentor matched that invite code or ID.',
        });
      }

      if (matchedMentor.id === targetTraderId) {
        return res.status(400).json({
          success: false,
          code: 'SELF_ASSIGNMENT_FORBIDDEN',
          error: 'Security error: A user cannot link to themselves as mentor.',
        });
      }

      if (requestApproval) {
        const { data: reqRow, error: reqErr } = await dbClient
          .from('mentor_trader_invitations')
          .insert([
            {
              mentor_id: matchedMentor.id,
              trader_id: targetTraderId,
              invited_email: String(caller.profile?.email || '').toLowerCase() || `${targetTraderId}@trader.local`,
              direction: 'student_request',
              status: 'pending',
              message: String(message || 'Student requested approval to copy your strategy.').trim(),
            },
          ])
          .select('*')
          .single();

        if (reqErr) {
          if (isMissingRelationError(reqErr)) {
            return res.status(503).json({
              success: false,
              code: 'MIGRATION_10_REQUIRED',
              error: 'Join request queue table is not provisioned yet. Execute Migration 10 in Supabase.',
            });
          }
          return res.status(500).json({ success: false, error: reqErr.message });
        }

        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'STUDENT_JOIN_REQUEST_SENT',
          targetType: 'mentor_trader_invitations',
          targetId: reqRow.id,
          result: 'success',
          details: `Trader ${targetTraderId} submitted join approval request to mentor ${matchedMentor.full_name || matchedMentor.id}.`,
        });

        return res.status(201).json({
          success: true,
          pendingApproval: true,
          request: reqRow,
          mentorName: matchedMentor.full_name || 'Verified Mentor',
          message: `Join request submitted to ${matchedMentor.full_name || 'Verified Mentor'} for approval.`,
        });
      }

      const { data: parentAccs, error: pErr } = await dbClient
        .from('mt5_accounts')
        .select('id, user_id, account_role, account_type')
        .eq('user_id', matchedMentor.id)
        .eq('account_role', 'parent')
        .eq('account_type', 'demo')
        .limit(1);

      if (pErr) return res.status(500).json({ success: false, error: pErr.message });
      if (!parentAccs || parentAccs.length === 0) {
        return res.status(400).json({
          success: false,
          code: 'MENTOR_NO_PARENT_ACCOUNT',
          error: 'Selected mentor has not connected a Parent Master MT5 Demo account yet.',
        });
      }
      const parentAcc = parentAccs[0];

      let resolvedChildId: string | null = null;
      let resolvedChildAcc: any = null;
      if (childAccountId && String(childAccountId).trim()) {
        if (!isValidUUID(childAccountId)) {
          return res.status(400).json({ success: false, error: 'Invalid childAccountId UUID.' });
        }
        let { data: childAcc, error: cErr } = await dbClient
          .from('mt5_accounts')
          .select('id, user_id, account_role, account_type, trading_symbol, symbol_verified, verified_symbol_specs')
          .eq('id', String(childAccountId).trim())
          .maybeSingle();
        if (cErr && (isMissingRelationError(cErr) || isMissingRiskColumnError(cErr))) {
          const fallbackChild = await dbClient
            .from('mt5_accounts')
            .select('id, user_id, account_role, account_type')
            .eq('id', String(childAccountId).trim())
            .maybeSingle();
          childAcc = fallbackChild.data as any;
          cErr = fallbackChild.error;
        }
        if (cErr) return res.status(500).json({ success: false, error: cErr.message });
        if (!childAcc || childAcc.user_id !== targetTraderId || childAcc.account_role !== 'child') {
          return res.status(403).json({ success: false, error: 'Child account not found or does not belong to target trader.' });
        }
        if (childAcc.account_type && String(childAcc.account_type).toLowerCase() !== 'demo') {
          return res.status(403).json({
            success: false,
            code: 'DEMO_ONLY_SAFETY_BLOCK',
            error: 'Safety block: Only Demo MT5 accounts can be linked for copy trading.',
          });
        }
        resolvedChildId = childAcc.id;
        resolvedChildAcc = childAcc;
      } else {
        let ownChildrenRes: any = await dbClient
          .from('mt5_accounts')
          .select('id, account_type, trading_symbol, symbol_verified, verified_symbol_specs')
          .eq('user_id', targetTraderId)
          .eq('account_role', 'child')
          .eq('account_type', 'demo')
          .limit(1);
        if (ownChildrenRes.error && (isMissingRelationError(ownChildrenRes.error) || isMissingRiskColumnError(ownChildrenRes.error))) {
          ownChildrenRes = await dbClient
            .from('mt5_accounts')
            .select('id, account_type')
            .eq('user_id', targetTraderId)
            .eq('account_role', 'child')
            .eq('account_type', 'demo')
            .limit(1);
        }
        resolvedChildAcc = ownChildrenRes.data?.[0] || null;
        resolvedChildId = resolvedChildAcc?.id || null;
      }

      if (!resolvedChildId) {
        return res.status(400).json({
          success: false,
          code: 'NO_CHILD_ACCOUNT',
          error: 'Please connect your Child MT5 Demo account first before linking to a mentor.',
        });
      }

      const parsedLotConfig = parseAndValidateAssignmentLotFields(lotSettings, null, 'parent_lot', {
        enforceStudentRestrictions: isStudentCaller(caller),
        verifiedSymbolSpecs: resolvedChildAcc?.verified_symbol_specs,
        tradingSymbol: resolvedChildAcc?.trading_symbol,
        symbolVerified: resolvedChildAcc?.symbol_verified,
      });
      if (parsedLotConfig.error) {
        return res.status(400).json({
          success: false,
          code: parsedLotConfig.code || 'INVALID_LOT_SETTINGS',
          error: parsedLotConfig.error,
        });
      }

      const quotaCheck = await checkMentorFollowerQuota(dbClient, matchedMentor.id, resolvedChildId, targetTraderId);
      if (!quotaCheck.allowed) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'PLAN_FOLLOWER_QUOTA_EXCEEDED',
          targetType: 'mentor_assignments',
          targetId: matchedMentor.id,
          result: 'denied',
          details: quotaCheck.error || 'Mentor follower plan quota exceeded.',
        });
        return res.status(403).json({
          success: false,
          code: quotaCheck.code || 'PLAN_FOLLOWER_QUOTA_EXCEEDED',
          error: quotaCheck.error,
          quota: quotaCheck,
        });
      }

      const upsertRes = await upsertAssignmentByChildAccount(dbClient, {
        mentorId: matchedMentor.id,
        traderId: targetTraderId,
        parentAccountId: parentAcc.id,
        childAccountId: resolvedChildId,
        dbFields: parsedLotConfig.dbFields,
      });

      if (upsertRes.error || !upsertRes.assignment) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'MENTOR_LINK_CREATED',
          targetType: 'mentor_assignments',
          targetId: resolvedChildId,
          result: 'failed',
          details: `Failed to link child ${resolvedChildId} to mentor ${matchedMentor.id}: ${upsertRes.error || 'Unknown error'}.`,
        });
        return res.status(422).json({ success: false, error: upsertRes.error || 'Failed to persist mentor link.' });
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'MENTOR_LINK_CREATED',
          level: 'info',
          details: `Trader ${targetTraderId} linked child account ${resolvedChildId} to mentor ${matchedMentor.full_name || matchedMentor.id}.`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'MENTOR_LINK_CREATED',
        targetType: 'mentor_assignments',
        targetId: upsertRes.assignment?.id || resolvedChildId,
        result: 'success',
        details: `Linked child ${resolvedChildId} to mentor ${matchedMentor.full_name || matchedMentor.id}.`,
      });

      return res.status(200).json({
        success: true,
        assignment: isStudentCaller(caller)
          ? sanitizeAssignmentForStudent(upsertRes.assignment)
          : upsertRes.assignment,
        persistedFields: upsertRes.persistedFields,
        lotValidation: parsedLotConfig.lotValidation,
        mentorName: matchedMentor.full_name || 'Verified Mentor',
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to link to mentor' });
    }
  });

  /**
   * 8e. Pause / Resume Mentor Assignment Status ('active' | 'inactive')
   * POST /api/v1/bridge/assignments/:assignmentId/status
   */
  registerRoute('post', '/api/v1/bridge/assignments/:assignmentId/status', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const { assignmentId } = req.params;
      if (!isValidUUID(assignmentId)) {
        return res.status(400).json({ success: false, error: 'Invalid assignmentId UUID.' });
      }

      const rawStatus = String(req.body?.status || '').trim().toLowerCase();
      if (!['active', 'paused', 'suspended', 'inactive'].includes(rawStatus)) {
        return res.status(400).json({
          success: false,
          error: 'Status must be active, paused, suspended, or inactive.',
        });
      }
      const nextStatus = rawStatus as 'active' | 'paused' | 'suspended' | 'inactive';

      const { data: existing, error: findErr } = await dbClient
        .from('mentor_assignments')
        .select('*')
        .eq('id', assignmentId)
        .maybeSingle();

      if (findErr) return res.status(500).json({ success: false, error: findErr.message });
      if (!existing) return res.status(404).json({ success: false, error: 'Assignment not found.' });

      const isMentorOrAdmin = caller.isVerifiedAdmin || existing.mentor_id === caller.user.id;
      const isOwningTrader = existing.trader_id === caller.user.id;

      if (!isMentorOrAdmin && !isOwningTrader) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'ASSIGNMENT_STATUS_UPDATED',
          targetType: 'mentor_assignments',
          targetId: assignmentId,
          result: 'denied',
          details: `Denied unauthorized status update on assignment ${assignmentId}.`,
        });
        return res.status(403).json({ success: false, error: 'Forbidden: Only admin, mentor, or assigned trader can change link status.' });
      }

      if (nextStatus === 'suspended' && !isMentorOrAdmin) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'ASSIGNMENT_STATUS_UPDATED',
          targetType: 'mentor_assignments',
          targetId: assignmentId,
          result: 'denied',
          details: `Blocked student attempt to set status='suspended' on assignment ${assignmentId}.`,
        });
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN_SUSPENSION',
          error: 'Forbidden: Only owning mentor or admin can suspend a student assignment.',
        });
      }

      if (existing.status === 'suspended' && nextStatus !== 'suspended' && !isMentorOrAdmin) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'ASSIGNMENT_STATUS_UPDATED',
          targetType: 'mentor_assignments',
          targetId: assignmentId,
          result: 'denied',
          details: `Blocked student attempt to unsuspend mentor-suspended assignment ${assignmentId}.`,
        });
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN_UNSUSPEND_BY_STUDENT',
          error: 'Forbidden: Students cannot unsuspend a mentor- or admin-suspended assignment.',
        });
      }

      const nowIso = new Date().toISOString();
      let updatePatch: Record<string, any> = { status: nextStatus };

      if (nextStatus === 'active') {
        const [{ data: mentorProf }, { data: traderProf }, { data: childAcc }] = await Promise.all([
          dbClient.from('profiles').select('id, role, status').eq('id', existing.mentor_id).maybeSingle(),
          dbClient.from('profiles').select('id, status').eq('id', existing.trader_id).maybeSingle(),
          dbClient
            .from('mt5_accounts')
            .select('id, verified_balance')
            .eq('id', existing.child_account_id)
            .maybeSingle(),
        ]);
        if (!mentorProf || mentorProf.role !== 'mentor' || mentorProf.status !== 'active') {
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: (caller.profile?.role as any) || 'trader',
            action: 'ASSIGNMENT_STATUS_UPDATED',
            targetType: 'mentor_assignments',
            targetId: assignmentId,
            result: 'denied',
            details: `Blocked activation of assignment ${assignmentId}: mentor profile is not active.`,
          });
          return res.status(403).json({ success: false, error: 'Cannot activate link: mentor profile is not active.' });
        }
        if (!traderProf || traderProf.status !== 'active') {
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: (caller.profile?.role as any) || 'trader',
            action: 'ASSIGNMENT_STATUS_UPDATED',
            targetType: 'mentor_assignments',
            targetId: assignmentId,
            result: 'denied',
            details: `Blocked activation of assignment ${assignmentId}: trader profile is not active.`,
          });
          return res.status(403).json({ success: false, error: 'Cannot activate link: trader profile is not active.' });
        }
        const quotaCheck = await checkMentorFollowerQuota(
          dbClient,
          existing.mentor_id,
          existing.child_account_id,
          existing.trader_id
        );
        if (!quotaCheck.allowed) {
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: (caller.profile?.role as any) || 'trader',
            action: 'PLAN_FOLLOWER_QUOTA_EXCEEDED',
            targetType: 'mentor_assignments',
            targetId: assignmentId,
            result: 'denied',
            details: quotaCheck.error || `Follower quota exceeded activating assignment ${assignmentId}.`,
          });
          return res.status(403).json({
            success: false,
            code: quotaCheck.code || 'PLAN_FOLLOWER_QUOTA_EXCEEDED',
            error: quotaCheck.error,
            quota: quotaCheck,
          });
        }

        const nextEpoch = (Number(existing.activation_epoch) || 1) + 1;
        const verifiedBal = childAcc?.verified_balance != null ? Number(childAcc.verified_balance) : NaN;
        const balancePatch: Record<string, any> = {};
        if (existing.balance_pause_active === true && Number.isFinite(verifiedBal) && verifiedBal >= 100) {
          balancePatch.balance_pause_active = false;
          balancePatch.pause_reason = null;
        } else if (Number.isFinite(verifiedBal) && verifiedBal < BALANCE_PAUSE_THRESHOLD_USD) {
          balancePatch.balance_pause_active = true;
          balancePatch.pause_reason = 'LOW_BALANCE_UNDER_50';
        }

        updatePatch = {
          status: 'active',
          activated_at: nowIso,
          activation_epoch: nextEpoch,
          resumed_at: nowIso,
          suspended_by: null,
          suspended_at: null,
          suspension_reason: null,
          ...balancePatch,
        };
      } else if (nextStatus === 'suspended') {
        const cleanReason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 240) : null;
        updatePatch = {
          status: 'suspended',
          suspended_by: caller.user.id,
          suspended_at: nowIso,
          suspension_reason: cleanReason || null,
        };
      } else {
        updatePatch = {
          status: nextStatus,
          paused_at: nowIso,
        };
      }

      let { data: updated, error: updErr } = await dbClient
        .from('mentor_assignments')
        .update(updatePatch)
        .eq('id', assignmentId)
        .select('*')
        .single();

      if (updErr && (isMissingRiskColumnError(updErr) || String(updErr.message || '').includes('check constraint'))) {
        const legacyStatus = nextStatus === 'active' ? 'active' : 'inactive';
        const fallbackRes = await dbClient
          .from('mentor_assignments')
          .update({ status: legacyStatus })
          .eq('id', assignmentId)
          .select('*')
          .single();
        updated = fallbackRes.data;
        updErr = fallbackRes.error;
      }

      if (updErr) return res.status(500).json({ success: false, error: updErr.message });

      if (nextStatus !== 'active' && existing.child_account_id) {
        await bridgeStore.cancelQueuedOpenInstructions(dbClient, {
          childAccountId: existing.child_account_id,
          parentAccountId: existing.parent_account_id || undefined,
          reason: `Assignment ${assignmentId} changed to '${nextStatus}'`,
        });
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'ASSIGNMENT_STATUS_UPDATED',
          level: nextStatus === 'active' ? 'info' : 'warn',
          details: `Assignment ${assignmentId} status changed to '${nextStatus}' by ${caller.profile?.email || caller.user.id}. Open positions kept intact.`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'ASSIGNMENT_STATUS_UPDATED',
        targetType: 'mentor_assignments',
        targetId: assignmentId,
        result: 'success',
        details: `Assignment ${assignmentId} status changed to '${nextStatus}'.`,
      });

      return res.status(200).json({
        success: true,
        assignment: isStudentCaller(caller) ? sanitizeAssignmentForStudent(updated) : updated,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to update assignment status' });
    }
  });

  /**
   * 8f. Remove / Unlink Mentor Assignment
   * DELETE /api/v1/bridge/assignments/:assignmentId
   */
  registerRoute('delete', '/api/v1/bridge/assignments/:assignmentId', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const { assignmentId } = req.params;
      if (!isValidUUID(assignmentId)) {
        return res.status(400).json({ success: false, error: 'Invalid assignmentId UUID.' });
      }

      const { data: existing, error: findErr } = await dbClient
        .from('mentor_assignments')
        .select('*')
        .eq('id', assignmentId)
        .maybeSingle();

      if (findErr) return res.status(500).json({ success: false, error: findErr.message });
      if (!existing) return res.status(404).json({ success: false, error: 'Assignment not found.' });

      if (!caller.isVerifiedAdmin && existing.mentor_id !== caller.user.id && existing.trader_id !== caller.user.id) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'ASSIGNMENT_UNLINKED',
          targetType: 'mentor_assignments',
          targetId: assignmentId,
          result: 'denied',
          details: `Denied unauthorized removal of assignment ${assignmentId}.`,
        });
        return res.status(403).json({ success: false, error: 'Forbidden: Only admin, mentor, or assigned trader can remove this link.' });
      }

      if (existing.child_account_id) {
        await bridgeStore.cancelQueuedOpenInstructions(dbClient, {
          childAccountId: existing.child_account_id,
          parentAccountId: existing.parent_account_id || undefined,
          reason: `Assignment ${assignmentId} unlinked prior to execution`,
        });
      }

      const { error: delErr } = await dbClient.from('mentor_assignments').delete().eq('id', assignmentId);
      if (delErr) return res.status(500).json({ success: false, error: delErr.message });

      await bridgeStore.addSyncLog(
        {
          eventType: 'ASSIGNMENT_UNLINKED',
          level: 'warn',
          details: `Assignment ${assignmentId} removed by ${caller.profile?.email || caller.user.id}.`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'ASSIGNMENT_UNLINKED',
        targetType: 'mentor_assignments',
        targetId: assignmentId,
        result: 'success',
        details: `Removed mentor assignment ${assignmentId}.`,
      });

      return res.status(200).json({ success: true, assignmentId });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to unlink assignment' });
    }
  });

  /**
   * 8g. Persist Verified Lot Settings Columns on mentor_assignments
   * POST /api/v1/bridge/assignments/:assignmentId/lot-settings
   */
  registerRoute('post', '/api/v1/bridge/assignments/:assignmentId/lot-settings', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    try {
      const { assignmentId } = req.params;
      if (!isValidUUID(assignmentId)) {
        return res.status(400).json({ success: false, error: 'Invalid assignmentId UUID.' });
      }

      const { data: existing, error: findErr } = await dbClient
        .from('mentor_assignments')
        .select('*')
        .eq('id', assignmentId)
        .maybeSingle();

      if (findErr) return res.status(500).json({ success: false, error: findErr.message });
      if (!existing) return res.status(404).json({ success: false, error: 'Assignment not found.' });

      if (!caller.isVerifiedAdmin && existing.trader_id !== caller.user.id) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'LOT_SETTINGS_UPDATED',
          targetType: 'mentor_assignments',
          targetId: assignmentId,
          result: 'denied',
          details: `Denied unauthorized lot-settings modification on assignment ${assignmentId}.`,
        });
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only the assigned trader or an administrator may modify lot sizing parameters.',
        });
      }

      let childSpecAcc: any = null;
      if (existing.child_account_id) {
        let childSpecRes: any = await dbClient
          .from('mt5_accounts')
          .select('id, trading_symbol, symbol_verified, verified_symbol_specs')
          .eq('id', existing.child_account_id)
          .maybeSingle();
        if (childSpecRes.error && (isMissingRelationError(childSpecRes.error) || isMissingRiskColumnError(childSpecRes.error))) {
          childSpecRes = { data: null, error: null };
        }
        childSpecAcc = childSpecRes.data || null;
      }

      const parsedLotConfig = parseAndValidateAssignmentLotFields(req.body, existing, 'parent_lot', {
        enforceStudentRestrictions: isStudentCaller(caller),
        verifiedSymbolSpecs: childSpecAcc?.verified_symbol_specs,
        tradingSymbol: childSpecAcc?.trading_symbol,
        symbolVerified: childSpecAcc?.symbol_verified,
      });
      if (parsedLotConfig.error) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'LOT_SETTINGS_UPDATED',
          targetType: 'mentor_assignments',
          targetId: assignmentId,
          result: 'failed',
          details: `Invalid lot settings on assignment ${assignmentId}: ${parsedLotConfig.error}`,
        });
        return res.status(400).json({
          success: false,
          code: parsedLotConfig.code || 'INVALID_LOT_SETTINGS',
          error: parsedLotConfig.error,
        });
      }

      let updated: any = null;
      let persistedFields = Object.keys(parsedLotConfig.dbFields);
      let unpersistedSchemaFields: string[] = [];

      const { data: fullUpdated, error: fullUpdErr } = await dbClient
        .from('mentor_assignments')
        .update(parsedLotConfig.dbFields)
        .eq('id', assignmentId)
        .select('*')
        .single();

      if (!fullUpdErr) {
        updated = fullUpdated;
      } else if (isMissingRiskColumnError(fullUpdErr)) {
        const coreUpdate = {
          lot_mode: parsedLotConfig.dbFields.lot_mode,
          lot_multiplier: parsedLotConfig.dbFields.lot_multiplier,
          fixed_lot: parsedLotConfig.dbFields.fixed_lot,
        };
        const { data: coreUpdated, error: coreErr } = await dbClient
          .from('mentor_assignments')
          .update(coreUpdate)
          .eq('id', assignmentId)
          .select('*')
          .single();
        if (coreErr) return res.status(500).json({ success: false, error: coreErr.message });
        updated = coreUpdated;
        persistedFields = ['lot_mode', 'lot_multiplier', 'fixed_lot'];
        unpersistedSchemaFields = [
          'risk_percent',
          'max_lot_cap',
          'min_lot_clamp',
          'slippage_max_pips',
          'max_drawdown_percent',
          'sync_sl_tp',
          'copy_pending_orders',
          'symbol_prefix',
          'symbol_suffix',
        ];
      } else {
        return res.status(500).json({ success: false, error: fullUpdErr.message });
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'LOT_SETTINGS_UPDATED',
          level: 'info',
          details: `Updated lot sizing for assignment ${assignmentId} (mode=${parsedLotConfig.normalizedLotMode}) by ${caller.profile?.email || caller.user.id}.`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'LOT_SETTINGS_UPDATED',
        targetType: 'mentor_assignments',
        targetId: assignmentId,
        result: 'success',
        details: `Updated lot settings (mode=${parsedLotConfig.normalizedLotMode}) on assignment ${assignmentId}.`,
        metadata: { lotMode: parsedLotConfig.normalizedLotMode, persistedFields },
      });

      return res.status(200).json({
        success: true,
        assignment: isStudentCaller(caller) ? sanitizeAssignmentForStudent(updated) : updated,
        persistedFields,
        unpersistedSchemaFields,
        lotValidation: parsedLotConfig.lotValidation,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to update lot settings' });
    }
  });

  /**
   * 8h. Mentor / Admin Emergency Close Signal
   * POST /api/v1/bridge/mentor/emergency-close
   * Requires explicit confirmation flag and parent account ownership verification.
   */
  registerRoute('post', '/api/v1/bridge/mentor/emergency-close', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res, { requireServiceRole: true });
    if (!caller) return;

    const dbClient = requireServiceRoleClient(res);
    if (!dbClient) return;

    if (!ALLOW_MENTOR_EMERGENCY_CLOSE) {
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'mentor',
        action: 'EMERGENCY_CLOSE_DISABLED',
        targetType: 'trade_mappings',
        targetId: req.body?.parentTicket ? String(req.body.parentTicket) : null,
        result: 'denied',
        details: 'Blocked remote mentor emergency close request: feature is disabled by policy (ALLOW_MENTOR_EMERGENCY_CLOSE=false).',
      });
      await bridgeStore.addSyncLog(
        {
          eventType: 'EMERGENCY_CLOSE_DISABLED',
          level: 'warn',
          details: `Blocked mentor/admin emergency-close request by ${caller.profile?.email || caller.user.id}: follower positions remain under trader control.`,
        },
        dbClient
      );
      return res.status(403).json({
        success: false,
        code: 'EMERGENCY_CLOSE_DISABLED',
        error: 'Mentor-triggered remote closing of student positions is disabled. Open follower positions remain under trader control.',
      });
    }

    try {
      const { parentTicket, confirm } = req.body || {};
      if (confirm !== true) {
        return res.status(400).json({
          success: false,
          error: 'Explicit confirmation (confirm: true) is required to queue an emergency close signal.',
        });
      }
      if (parentTicket == null || !String(parentTicket).trim()) {
        return res.status(400).json({ success: false, error: 'parentTicket is required.' });
      }

      const ticketStr = String(parentTicket).trim();
      if (!caller.isVerifiedAdmin && caller.profile?.role !== 'mentor') {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'EMERGENCY_CLOSE_QUEUED',
          targetType: 'trade_mappings',
          targetId: ticketStr,
          result: 'denied',
          details: `Blocked unauthorized emergency close request for parent ticket #${ticketStr}.`,
        });
        return res.status(403).json({ success: false, error: 'Forbidden: Only active mentors or admins can dispatch emergency closes.' });
      }

      const { data: parentAccounts } = caller.isVerifiedAdmin
        ? await dbClient.from('mt5_accounts').select('id, user_id').eq('account_role', 'parent')
        : await dbClient.from('mt5_accounts').select('id, user_id').eq('user_id', caller.user.id).eq('account_role', 'parent');

      const allowedParentIds = new Set((parentAccounts || []).map((a: any) => a.id));
      if (allowedParentIds.size === 0) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'mentor',
          action: 'EMERGENCY_CLOSE_QUEUED',
          targetType: 'trade_mappings',
          targetId: ticketStr,
          result: 'failed',
          details: `Emergency close failed for #${ticketStr}: caller has no parent MT5 account.`,
        });
        return res.status(404).json({ success: false, error: 'No parent MT5 account found for caller.' });
      }

      const { data: mapRows, error: mapErr } = await dbClient
        .from('trade_mappings')
        .select('*')
        .eq('parent_trade_ticket', ticketStr);

      if (mapErr) return res.status(500).json({ success: false, error: mapErr.message });

      const ownedMappings = (mapRows || []).filter(
        (m: any) => allowedParentIds.has(m.parent_account_id) && m.status !== 'CLOSED'
      );

      if (ownedMappings.length === 0) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'mentor',
          action: 'EMERGENCY_CLOSE_QUEUED',
          targetType: 'trade_mappings',
          targetId: ticketStr,
          result: 'failed',
          details: `Emergency close failed: no active copied child positions found for parent ticket #${ticketStr}.`,
        });
        return res.status(404).json({
          success: false,
          error: `No active copied child positions found for parent ticket #${ticketStr}.`,
        });
      }

      const queued: any[] = [];
      for (const map of ownedMappings) {
        const idempotencyKey = `${ticketStr}_${map.child_account_id}_CLOSE`;
        const childTicketVal = map.child_trade_ticket != null && String(map.child_trade_ticket) !== '0' ? String(map.child_trade_ticket) : undefined;
        const { instruction, isDuplicate } = await bridgeStore.queueInstruction(
          {
            idempotencyKey,
            action: 'CLOSE',
            childAccountId: map.child_account_id,
            parentAccountId: map.parent_account_id,
            parentTicket: ticketStr,
            childTicket: childTicketVal,
            symbol: map.symbol,
            orderType: map.order_type as any,
            lots: Number(map.child_lots),
            magicNumber: '888999',
            comment: 'TradeSync Emergency Close',
          },
          dbClient
        );
        queued.push({
          instructionId: instruction.instructionId,
          childAccountId: instruction.childAccountId,
          isDuplicate,
        });
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'MENTOR_EMERGENCY_CLOSE',
          level: 'warn',
          details: `${caller.profile?.email || caller.user.id} queued emergency CLOSE for parent ticket #${ticketStr} across ${queued.length} follower terminal(s).`,
          ticket: ticketStr,
        },
        dbClient
      );

      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'mentor',
        action: 'EMERGENCY_CLOSE_QUEUED',
        targetType: 'trade_mappings',
        targetId: ticketStr,
        result: 'success',
        details: `Queued emergency CLOSE for parent ticket #${ticketStr} across ${queued.length} follower terminal(s).`,
      });

      return res.status(200).json({
        success: true,
        parentTicket: ticketStr,
        closeInstructionsQueued: queued.length,
        instructions: queued,
      });
    } catch (err: any) {
      await bridgeStore.addSyncLog(
        {
          eventType: 'BRIDGE_EMERGENCY_CLOSE_ERROR',
          level: 'error',
          details: `Emergency close failed: ${err?.message || 'Unknown error'}`,
          ticket: req.body?.parentTicket != null ? String(req.body.parentTicket) : undefined,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'mentor',
        action: 'EMERGENCY_CLOSE_QUEUED',
        targetType: 'trade_mappings',
        targetId: req.body?.parentTicket != null ? String(req.body.parentTicket) : undefined,
        result: 'failed',
        details: `Emergency close failed: ${err?.message || 'Unknown error'}`,
      });
      return res.status(500).json({ success: false, error: err.message || 'Failed to queue emergency close' });
    }
  });

  /**
   * 8i. Admin Parent-Child Account Assignment Endpoint
   * POST /api/v1/admin/assignments
   * Protected: Verified active Super Admin + durable service-role DB required.
   */
  registerRoute('post', '/api/v1/admin/assignments', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const {
        mentorId,
        traderId,
        parentAccountId,
        childAccountId,
        lotSettings,
        replaceExisting = false,
      } = req.body || {};

      const cleanMentorId = String(mentorId || '').trim();
      const cleanTraderId = String(traderId || '').trim();
      const cleanParentAccId = String(parentAccountId || '').trim();
      const cleanChildAccId = String(childAccountId || '').trim();

      if (!isValidUUID(cleanMentorId) || !isValidUUID(cleanTraderId)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_PROFILE_UUID',
          error: 'Valid mentorId and traderId profile UUIDs are required.',
        });
      }

      if (!isValidUUID(cleanParentAccId) || !isValidUUID(cleanChildAccId)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_ACCOUNT_UUID',
          error: 'Valid parentAccountId and childAccountId MT5 account UUIDs are required.',
        });
      }

      if (cleanMentorId === cleanParentAccId || cleanTraderId === cleanChildAccId) {
        return res.status(400).json({
          success: false,
          code: 'IDENTITY_CONFUSION',
          error: 'Security constraint violation: MT5 Account UUID cannot be used as mentor_id or trader_id.',
        });
      }

      if (cleanMentorId === cleanTraderId || cleanParentAccId === cleanChildAccId) {
        return res.status(400).json({
          success: false,
          code: 'SELF_ASSIGNMENT_FORBIDDEN',
          error: 'Security error: A user or MT5 account cannot be assigned to copy from itself.',
        });
      }

      // 1. Verify mentor & trader profiles + parent & child MT5 accounts from authoritative DB
      const [mentorProfRes, traderProfRes, parentAccRes, initialChildAccRes] = await Promise.all([
        dbClient.from('profiles').select('id, email, full_name, role, status').eq('id', cleanMentorId).maybeSingle(),
        dbClient.from('profiles').select('id, email, full_name, role, status').eq('id', cleanTraderId).maybeSingle(),
        dbClient.from('mt5_accounts').select('id, user_id, account_role, account_type, account_number').eq('id', cleanParentAccId).maybeSingle(),
        dbClient
          .from('mt5_accounts')
          .select('id, user_id, account_role, account_type, account_number, trading_symbol, symbol_verified, verified_symbol_specs')
          .eq('id', cleanChildAccId)
          .maybeSingle(),
      ]);

      let childAccRes = initialChildAccRes as any;
      if (childAccRes.error && (isMissingRelationError(childAccRes.error) || isMissingRiskColumnError(childAccRes.error))) {
        childAccRes = await dbClient
          .from('mt5_accounts')
          .select('id, user_id, account_role, account_type, account_number')
          .eq('id', cleanChildAccId)
          .maybeSingle();
      }

      if (mentorProfRes.error) return res.status(500).json({ success: false, error: mentorProfRes.error.message });
      if (traderProfRes.error) return res.status(500).json({ success: false, error: traderProfRes.error.message });
      if (parentAccRes.error) return res.status(500).json({ success: false, error: parentAccRes.error.message });
      if (childAccRes.error) return res.status(500).json({ success: false, error: childAccRes.error.message });

      const mentorProf = mentorProfRes.data;
      const traderProf = traderProfRes.data;
      const parentAcc = parentAccRes.data;
      const childAcc = childAccRes.data;

      if (!mentorProf || mentorProf.role !== 'mentor' || mentorProf.status !== 'active') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_MENTOR_PROFILE',
          error: `Security error: mentorId "${cleanMentorId}" must belong to a verified active mentor (role = "mentor", status = "active").`,
        });
      }

      if (!traderProf || traderProf.role !== 'trader' || traderProf.status !== 'active') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_TRADER_PROFILE',
          error: `Security error: traderId "${cleanTraderId}" must belong to an active trader profile (role = "trader", status = "active").`,
        });
      }

      if (!parentAcc) {
        return res.status(404).json({
          success: false,
          code: 'PARENT_ACCOUNT_NOT_FOUND',
          error: `Parent MT5 account "${cleanParentAccId}" was not found. Register it first via MT5 Account Registration.`,
        });
      }

      if (!childAcc) {
        return res.status(404).json({
          success: false,
          code: 'CHILD_ACCOUNT_NOT_FOUND',
          error: `Child MT5 account "${cleanChildAccId}" was not found. Register it first via MT5 Account Registration.`,
        });
      }

      if (parentAcc.account_role !== 'parent') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_PARENT_ACCOUNT_ROLE',
          error: `Account "${cleanParentAccId}" has account_role "${parentAcc.account_role}", expected "parent".`,
        });
      }

      if (childAcc.account_role !== 'child') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_CHILD_ACCOUNT_ROLE',
          error: `Account "${cleanChildAccId}" has account_role "${childAcc.account_role}", expected "child".`,
        });
      }

      if (parentAcc.account_type !== 'demo' || childAcc.account_type !== 'demo') {
        await bridgeStore.addSyncLog(
          {
            eventType: 'DEMO_ONLY_SAFETY_BLOCK',
            level: 'error',
            details: `Blocked admin assignment between parent ${cleanParentAccId} and child ${cleanChildAccId}: DEMO-only enforcement.`,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ASSIGNMENT_CREATED',
          targetType: 'mentor_assignments',
          targetId: cleanChildAccId,
          result: 'denied',
          details: 'Blocked non-DEMO parent-child assignment.',
        });
        return res.status(403).json({
          success: false,
          code: 'DEMO_ONLY_SAFETY_BLOCK',
          error: 'Safety block: Parent-child copy assignments are restricted strictly to DEMO MT5 accounts.',
        });
      }

      if (parentAcc.user_id !== cleanMentorId) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ASSIGNMENT_CREATED',
          targetType: 'mentor_assignments',
          targetId: cleanChildAccId,
          result: 'denied',
          details: `Parent MT5 account #${parentAcc.account_number} ownership mismatch with mentor ${cleanMentorId}.`,
        });
        return res.status(403).json({
          success: false,
          code: 'PARENT_ACCOUNT_OWNERSHIP_MISMATCH',
          error: 'Parent MT5 account ownership mismatch: associate this parent account with the target mentor first.',
        });
      }

      if (childAcc.user_id !== cleanTraderId) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ASSIGNMENT_CREATED',
          targetType: 'mentor_assignments',
          targetId: cleanChildAccId,
          result: 'denied',
          details: `Child MT5 account #${childAcc.account_number} ownership mismatch with trader ${cleanTraderId}.`,
        });
        return res.status(403).json({
          success: false,
          code: 'CHILD_ACCOUNT_OWNERSHIP_MISMATCH',
          error: 'Child MT5 account ownership mismatch: associate this child account with the target trader first.',
        });
      }

      // 2. Validate and normalize full lot & risk configuration against verified EA broker specs when present
      const parsedLotConfig = parseAndValidateAssignmentLotFields(lotSettings, null, 'multiplier', {
        verifiedSymbolSpecs: (childAcc as any).verified_symbol_specs,
        tradingSymbol: (childAcc as any).trading_symbol,
        symbolVerified: (childAcc as any).symbol_verified,
      });
      if (parsedLotConfig.error) {
        return res.status(400).json({
          success: false,
          code: parsedLotConfig.code || 'INVALID_LOT_SETTINGS',
          error: parsedLotConfig.error,
        });
      }

      // 3. Check duplicate / existing assignments specifically keyed by child_account_id
      const { data: existingRows, error: existingErr } = await dbClient
        .from('mentor_assignments')
        .select('*')
        .eq('child_account_id', cleanChildAccId);

      if (existingErr) {
        return res.status(500).json({ success: false, error: existingErr.message });
      }

      const activeExisting = (existingRows || []).find((r: any) => r.status === 'active');
      if (
        activeExisting &&
        !replaceExisting &&
        activeExisting.mentor_id === cleanMentorId &&
        activeExisting.parent_account_id === cleanParentAccId &&
        activeExisting.child_account_id === cleanChildAccId
      ) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ASSIGNMENT_CREATED',
          targetType: 'mentor_assignments',
          targetId: activeExisting.id,
          result: 'failed',
          details: `Rejected duplicate assignment for Child #${childAcc.account_number} -> Parent #${parentAcc.account_number}.`,
        });
        return res.status(409).json({
          success: false,
          code: 'DUPLICATE_ASSIGNMENT',
          error: `An active assignment already links Child #${childAcc.account_number} to Parent #${parentAcc.account_number}.`,
        });
      }

      if (activeExisting && !replaceExisting && activeExisting.mentor_id !== cleanMentorId) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ASSIGNMENT_CREATED',
          targetType: 'mentor_assignments',
          targetId: activeExisting.id,
          result: 'failed',
          details: `Rejected reassignment: Child #${childAcc.account_number} already assigned to another mentor.`,
        });
        return res.status(409).json({
          success: false,
          code: 'CHILD_ALREADY_ASSIGNED',
          error: `Child MT5 account #${childAcc.account_number} is already assigned to another mentor. Enable replaceExisting to reassign.`,
        });
      }

      const quotaCheck = await checkMentorFollowerQuota(dbClient, cleanMentorId, cleanChildAccId, cleanTraderId);
      if (!quotaCheck.allowed) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'PLAN_FOLLOWER_QUOTA_EXCEEDED',
          targetType: 'mentor_assignments',
          targetId: cleanMentorId,
          result: 'denied',
          details: quotaCheck.error || `Follower quota exceeded for mentor ${cleanMentorId}.`,
        });
        return res.status(403).json({
          success: false,
          code: quotaCheck.code || 'PLAN_FOLLOWER_QUOTA_EXCEEDED',
          error: quotaCheck.error,
          quota: quotaCheck,
        });
      }

      const upsertRes = await upsertAssignmentByChildAccount(dbClient, {
        mentorId: cleanMentorId,
        traderId: cleanTraderId,
        parentAccountId: cleanParentAccId,
        childAccountId: cleanChildAccId,
        dbFields: parsedLotConfig.dbFields,
      });

      if (upsertRes.error || !upsertRes.assignment) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ASSIGNMENT_CREATED',
          targetType: 'mentor_assignments',
          targetId: cleanChildAccId,
          result: 'failed',
          details: `Assignment persistence failed: ${upsertRes.error || 'Unknown error'}`,
        });
        return res.status(422).json({ success: false, error: upsertRes.error || 'Failed to save mentor assignment.' });
      }
      const persistedAssignment = upsertRes.assignment;

      await bridgeStore.addSyncLog(
        {
          eventType: 'ADMIN_ASSIGNMENT_CREATED',
          level: 'info',
          details: `Admin ${caller.profile?.email || caller.user.id} assigned Child #${childAcc.account_number} (${traderProf.email || cleanTraderId}) to Parent #${parentAcc.account_number} (${mentorProf.email || cleanMentorId}) [mode=${parsedLotConfig.normalizedLotMode}].`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: 'admin',
        action: 'ADMIN_ASSIGNMENT_CREATED',
        targetType: 'mentor_assignments',
        targetId: persistedAssignment?.id,
        result: 'success',
        details: `Assigned Child #${childAcc.account_number} to Parent #${parentAcc.account_number}.`,
      });

      return res.status(200).json({
        success: true,
        assignmentId: persistedAssignment?.id,
        assignment: persistedAssignment,
        persistedFields: upsertRes.persistedFields,
        lotValidation: parsedLotConfig.lotValidation,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to assign MT5 accounts' });
    }
  });

  /**
   * 8j. Admin Unassign Child Account Endpoint
   * POST /api/v1/admin/assignments/unassign
   */
  registerRoute('post', '/api/v1/admin/assignments/unassign', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const { assignmentId, traderId, childAccountId } = req.body || {};
      const cleanAssignId = assignmentId ? String(assignmentId).trim() : '';
      const cleanTraderId = traderId ? String(traderId).trim() : '';
      const cleanChildAccId = childAccountId ? String(childAccountId).trim() : '';

      if (!isValidUUID(cleanAssignId) && !isValidUUID(cleanTraderId) && !isValidUUID(cleanChildAccId)) {
        return res.status(400).json({
          success: false,
          error: 'Valid assignmentId, traderId, or childAccountId UUID is required.',
        });
      }

      let query = dbClient.from('mentor_assignments').select('*');
      if (isValidUUID(cleanAssignId)) {
        query = query.eq('id', cleanAssignId);
      } else if (isValidUUID(cleanChildAccId)) {
        query = query.eq('child_account_id', cleanChildAccId);
      } else {
        query = query.eq('trader_id', cleanTraderId);
      }

      const { data: matches, error: findErr } = await query;
      if (findErr) return res.status(500).json({ success: false, error: findErr.message });
      if (!matches || matches.length === 0) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ASSIGNMENT_REMOVED',
          targetType: 'mentor_assignments',
          targetId: cleanAssignId || cleanChildAccId || cleanTraderId,
          result: 'failed',
          details: 'Admin unassign failed: target mentor assignment not found.',
        });
        return res.status(404).json({ success: false, error: 'Target mentor assignment not found.' });
      }

      for (const row of matches) {
        if (row.child_account_id) {
          await bridgeStore.cancelQueuedOpenInstructions(dbClient, {
            childAccountId: row.child_account_id,
            parentAccountId: row.parent_account_id || undefined,
            reason: `Admin removed assignment ${row.id}`,
          });
        }
        const { error: delErr } = await dbClient.from('mentor_assignments').delete().eq('id', row.id);
        if (delErr) {
          await writeAuditLog(dbClient, {
            actorId: caller.user.id,
            actorRole: 'admin',
            action: 'ADMIN_ASSIGNMENT_REMOVED',
            targetType: 'mentor_assignments',
            targetId: row.id,
            result: 'failed',
            details: `Admin unassign failed for ${row.id}: ${delErr.message}`,
          });
          return res.status(500).json({ success: false, error: delErr.message });
        }
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'ADMIN_ASSIGNMENT_REMOVED',
          level: 'warn',
          details: `Admin ${caller.profile?.email || caller.user.id} unassigned ${matches.length} assignment record(s).`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: 'admin',
        action: 'ADMIN_ASSIGNMENT_REMOVED',
        targetType: 'mentor_assignments',
        targetId: matches[0]?.id,
        result: 'success',
        details: `Unassigned ${matches.length} mentor assignment record(s).`,
      });

      return res.status(200).json({
        success: true,
        removedCount: matches.length,
        assignmentIds: matches.map((m: any) => m.id),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to unassign child account' });
    }
  });

  /**
   * 8k. Admin Associate MT5 Account Owner Endpoint
   * POST /api/v1/admin/accounts/:accountId/owner
   * Enforces account existence (never creates fake records), Demo-only check, and role alignment.
   */
  registerRoute('post', '/api/v1/admin/accounts/:accountId/owner', async (req: Request, res: Response) => {
    try {
      const caller = await authenticateSupabaseCaller(req, res, { requireAdmin: true, requireServiceRole: true });
      if (!caller) return;

      const dbClient = requireServiceRoleClient(res);
      if (!dbClient) return;

      const { accountId } = req.params;
      const { profileId } = req.body || {};
      const cleanProfileId = String(profileId || '').trim();

      if (!isValidUUID(accountId) || !isValidUUID(cleanProfileId)) {
        return res.status(400).json({
          success: false,
          error: 'Valid accountId and profileId UUIDs are required.',
        });
      }

      const [accRes, profRes] = await Promise.all([
        dbClient
          .from('mt5_accounts')
          .select('id, user_id, account_role, account_type, account_number')
          .eq('id', accountId)
          .maybeSingle(),
        dbClient
          .from('profiles')
          .select('id, email, full_name, role, status')
          .eq('id', cleanProfileId)
          .maybeSingle(),
      ]);

      if (accRes.error) return res.status(500).json({ success: false, error: accRes.error.message });
      if (profRes.error) return res.status(500).json({ success: false, error: profRes.error.message });

      const acc = accRes.data;
      const targetProf = profRes.data;

      if (!acc) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ACCOUNT_OWNER_UPDATED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'failed',
          details: `Owner update failed: MT5 account ${accountId} not found.`,
        });
        return res.status(404).json({
          success: false,
          code: 'ACCOUNT_NOT_FOUND',
          error: `MT5 account "${accountId}" was not found. Missing records cannot be fabricated.`,
        });
      }

      if (acc.account_type !== 'demo') {
        await bridgeStore.addSyncLog(
          {
            eventType: 'DEMO_ONLY_SAFETY_BLOCK',
            level: 'error',
            details: `Blocked admin owner update for non-DEMO MT5 account #${acc.account_number}.`,
          },
          dbClient
        );
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ACCOUNT_OWNER_UPDATED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'denied',
          details: `Blocked owner association for non-DEMO MT5 #${acc.account_number}.`,
        });
        return res.status(403).json({
          success: false,
          code: 'DEMO_ONLY_SAFETY_BLOCK',
          error: 'Safety block: Owner association is restricted strictly to DEMO MT5 accounts.',
        });
      }

      if (!targetProf || targetProf.status !== 'active') {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ACCOUNT_OWNER_UPDATED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'failed',
          details: `Owner update failed for MT5 #${acc.account_number}: target profile ${cleanProfileId} inactive or missing.`,
        });
        return res.status(400).json({
          success: false,
          code: 'TARGET_PROFILE_INACTIVE',
          error: 'Target profile must exist and have status = "active".',
        });
      }

      if (acc.account_role === 'parent' && targetProf.role !== 'mentor') {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ACCOUNT_OWNER_UPDATED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'denied',
          details: `Blocked parent MT5 #${acc.account_number} assignment to non-mentor role "${targetProf.role}".`,
        });
        return res.status(400).json({
          success: false,
          code: 'INVALID_MENTOR_ROLE',
          error: `Parent MT5 account can only be owned by a verified active mentor (role = "mentor"), not "${targetProf.role}".`,
        });
      }

      if (acc.account_role === 'child' && targetProf.role !== 'trader') {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ACCOUNT_OWNER_UPDATED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'denied',
          details: `Blocked child MT5 #${acc.account_number} assignment to non-trader role "${targetProf.role}".`,
        });
        return res.status(400).json({
          success: false,
          code: 'INVALID_TRADER_ROLE',
          error: `Child MT5 account can only be owned by an active trader (role = "trader"), not "${targetProf.role}".`,
        });
      }

      const { error: updErr } = await dbClient
        .from('mt5_accounts')
        .update({ user_id: cleanProfileId })
        .eq('id', accountId);

      if (updErr) {
        await writeAuditLog(dbClient, {
          actorId: caller.user.id,
          actorRole: 'admin',
          action: 'ADMIN_ACCOUNT_OWNER_UPDATED',
          targetType: 'mt5_accounts',
          targetId: accountId,
          result: 'failed',
          details: `Owner update DB error for MT5 #${acc.account_number}: ${updErr.message}`,
        });
        return res.status(500).json({ success: false, error: updErr.message });
      }

      await bridgeStore.addSyncLog(
        {
          eventType: 'ADMIN_ACCOUNT_OWNER_UPDATED',
          level: 'info',
          details: `Admin ${caller.profile?.email || caller.user.id} associated ${acc.account_role.toUpperCase()} MT5 account #${acc.account_number} with ${targetProf.role} profile ${targetProf.email || cleanProfileId}.`,
        },
        dbClient
      );
      await writeAuditLog(dbClient, {
        actorId: caller.user.id,
        actorRole: 'admin',
        action: 'ADMIN_ACCOUNT_OWNER_UPDATED',
        targetType: 'mt5_accounts',
        targetId: accountId,
        result: 'success',
        details: `Associated ${acc.account_role.toUpperCase()} MT5 #${acc.account_number} with ${targetProf.email || cleanProfileId}.`,
      });

      return res.status(200).json({
        success: true,
        accountId,
        owner: {
          id: targetProf.id,
          fullName: targetProf.full_name || targetProf.email,
          email: targetProf.email,
          role: targetProf.role,
        },
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to update account owner' });
    }
  });

  /**
   * 9. Download MQL5 Broadcaster Source File
   * GET /api/mql5/download/broadcaster
   */
  registerRoute('get', '/api/mql5/download/broadcaster', (_req: Request, res: Response) => {
    const source = getMql5Source('TradeSync_Broadcaster.mq5');
    if (!source) {
      return res.status(404).send('TradeSync_Broadcaster.mq5 not found on server.');
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="TradeSync_Broadcaster.mq5"');
    res.send(source);
  });

  /**
   * 10. Download MQL5 Receiver Source File
   * GET /api/mql5/download/receiver
   */
  registerRoute('get', '/api/mql5/download/receiver', (_req: Request, res: Response) => {
    const source = getMql5Source('TradeSync_Receiver.mq5');
    if (!source) {
      return res.status(404).send('TradeSync_Receiver.mq5 not found on server.');
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="TradeSync_Receiver.mq5"');
    res.send(source);
  });

  // Register Day 2 SaaS Portal, Billing, Webhook, Audit, Settings & Group routes
  const sharedRouteCtx = {
    registerRoute,
    authenticateSupabaseCaller,
    requireServiceRoleClient,
    getServiceRoleClient,
    isValidUUID,
    paypalFetchOverride: deps?.paypalFetchOverride,
    paypalApiBaseUrlOverride: deps?.paypalApiBaseUrlOverride,
    verifyPayPalWebhookOverride: deps?.verifyPayPalWebhookOverride,
  };
  registerDay2Routes(sharedRouteCtx);
  registerBrokerRoutes(sharedRouteCtx);
  registerMentorStudentRoutes(sharedRouteCtx);
  registerProfileRoutes({
    registerRoute,
    authenticateSupabaseCaller,
    getServiceRoleClient,
    supabaseUrl,
    publishableKey,
  });

  return app;
}
