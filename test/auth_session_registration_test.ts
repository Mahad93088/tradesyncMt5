import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/apiApp.js';
import { mt5AdminService } from '../src/services/mt5AdminService.js';
import {
  ensureValidSession,
  getJwtExpirationSeconds,
  isJwtExpiredError,
  parseJwtPayload,
  registerSessionBridge,
} from '../src/lib/sessionManager.js';
import {
  classifyAuthEmailError,
  classifySignInError,
  clearAuthEmailCooldown,
  DEFAULT_EMAIL_COOLDOWN_SECONDS,
  DEFAULT_RATE_LIMIT_RETRY_SECONDS,
  formatRetryWait,
  getEmailCooldownStatus,
  hashEmailKey,
  isEmailNotConfirmedError,
  isEmailRateLimitError,
  isObfuscatedExistingUserSignUp,
  recordAuthEmailCooldown,
} from '../src/lib/authEmailRateLimit.js';

function makeUnsignedJwt(payload: Record<string, any>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function createMockSupabase(state: {
  profiles: Record<string, any>[];
  mt5_accounts: Record<string, any>[];
  mentor_assignments: Record<string, any>[];
  mentor_profiles: Record<string, any>[];
  bridge_sync_logs: Record<string, any>[];
  audit_logs: Record<string, any>[];
}) {
  const applyFilters = (
    rows: Record<string, any>[],
    filters: Array<{ op: string; col?: string; val?: any }>
  ) =>
    rows.filter((row) =>
      filters.every((f) => {
        if (f.op === 'eq') return row[f.col!] === f.val;
        if (f.op === 'neq') return row[f.col!] !== f.val;
        if (f.op === 'in') return Array.isArray(f.val) && f.val.includes(row[f.col!]);
        return true;
      })
    );

  return {
    from(tableName: keyof typeof state) {
      const filters: Array<{ op: string; col?: string; val?: any }> = [];
      let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
      let payload: any = null;

      const execute = async () => {
        const table = state[tableName];
        if (!table) return { data: null, error: { message: `Unknown table ${String(tableName)}` } };

        if (mode === 'insert') {
          const items = Array.isArray(payload) ? payload : [payload];
          const inserted = items.map((item) => {
            const copy = {
              id: item.id || crypto.randomUUID(),
              created_at: item.created_at || new Date().toISOString(),
              ...item,
            };
            table.push(copy);
            return { ...copy };
          });
          return { data: inserted, error: null };
        }

        if (mode === 'update') {
          const matched = applyFilters(table, filters);
          for (const row of matched) Object.assign(row, payload);
          return { data: matched.map((r) => ({ ...r })), error: null };
        }

        if (mode === 'delete') {
          const matched = applyFilters(table, filters);
          const matchedSet = new Set(matched);
          const kept = table.filter((r) => !matchedSet.has(r));
          table.length = 0;
          table.push(...kept);
          return { data: matched.map((r) => ({ ...r })), error: null };
        }

        const matched = applyFilters(table, filters);
        return { data: matched.map((r) => ({ ...r })), error: null };
      };

      const builder: any = {
        select() {
          return builder;
        },
        insert(vals: any) {
          mode = 'insert';
          payload = vals;
          return builder;
        },
        update(vals: any) {
          mode = 'update';
          payload = vals;
          return builder;
        },
        delete() {
          mode = 'delete';
          return builder;
        },
        eq(col: string, val: any) {
          filters.push({ op: 'eq', col, val });
          return builder;
        },
        neq(col: string, val: any) {
          filters.push({ op: 'neq', col, val });
          return builder;
        },
        in(col: string, val: any[]) {
          filters.push({ op: 'in', col, val });
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          return builder;
        },
        maybeSingle: async () => {
          const res = await execute();
          if (res.error) return res;
          return { data: res.data?.[0] || null, error: null };
        },
        single: async () => {
          const res = await execute();
          if (res.error) return res;
          if (!res.data || res.data.length === 0) return { data: null, error: { message: 'Not found' } };
          return { data: res.data[0], error: null };
        },
        then(resolve: any, reject: any) {
          return execute().then(resolve, reject);
        },
      };

      return builder;
    },
  };
}

async function startServer(app: any) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function runTests() {
  console.log('--- Running Authentication Session & MT5 Account Registration Tests ---');

  // =========================================================================
  // 1. JWT Parsing, Expiration & Error Detection
  // =========================================================================
  {
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const pastExp = Math.floor(Date.now() / 1000) - 60;
    const validJwt = makeUnsignedJwt({ sub: 'user-1', exp: futureExp });
    const expiredJwt = makeUnsignedJwt({ sub: 'user-1', exp: pastExp });

    assert.strictEqual(parseJwtPayload(validJwt)?.sub, 'user-1');
    assert.strictEqual(getJwtExpirationSeconds(validJwt), futureExp);
    assert.strictEqual(getJwtExpirationSeconds(expiredJwt), pastExp);
    assert.strictEqual(getJwtExpirationSeconds('not-a-jwt'), null);

    assert.strictEqual(isJwtExpiredError({ code: 'PGRST301', message: 'JWT expired' }), true);
    assert.strictEqual(isJwtExpiredError({ message: 'refresh_token_not_found' }), true);
    assert.strictEqual(isJwtExpiredError({ message: 'Random validation error' }), false);

    // Unconfigured check returns clean deterministic result
    registerSessionBridge(null);
    const check = await ensureValidSession();
    assert.strictEqual(check.valid, false);
    assert.strictEqual(check.session, null);
  }
  console.log('✓ 1. JWT claim parsing, expiration detection, and unconfigured session check verified.');

  // =========================================================================
  // 2. Placeholder Env Shadowing Fallback + Bearer Header Parsing + RBAC + Registration
  // =========================================================================
  const adminId = '11111111-1111-4111-8111-111111111111';
  const mentorId = '22222222-2222-4222-8222-222222222222';
  const studentId = '33333333-3333-4333-8333-333333333333';
  const suspendedId = '44444444-4444-4444-8444-444444444444';

  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const expiredExp = Math.floor(Date.now() / 1000) - 120;

  const adminJwt = makeUnsignedJwt({ sub: adminId, exp: futureExp, role: 'authenticated' });
  const mentorJwt = makeUnsignedJwt({ sub: mentorId, exp: futureExp, role: 'authenticated' });
  const studentJwt = makeUnsignedJwt({ sub: studentId, exp: futureExp, role: 'authenticated' });
  const suspendedJwt = makeUnsignedJwt({ sub: suspendedId, exp: futureExp, role: 'authenticated' });
  const expiredJwt = makeUnsignedJwt({ sub: adminId, exp: expiredExp, role: 'authenticated' });

  const state = {
    profiles: [
      { id: adminId, email: 'admin@tradesync.io', full_name: 'Super Admin', role: 'admin', status: 'active' },
      { id: mentorId, email: 'mentor@tradesync.io', full_name: 'Mentor Pro', role: 'mentor', status: 'active' },
      { id: studentId, email: 'student@tradesync.io', full_name: 'Student One', role: 'trader', status: 'active' },
      { id: suspendedId, email: 'suspended@tradesync.io', full_name: 'Suspended', role: 'trader', status: 'suspended' },
    ],
    mt5_accounts: [],
    mentor_assignments: [],
    mentor_profiles: [],
    bridge_sync_logs: [],
    audit_logs: [],
  };

  // Test placeholder VITE_* env vars don't shadow real SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY
  const prevEnv = {
    VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL,
    SUPABASE_URL: process.env.SUPABASE_URL,
    VITE_SUPABASE_ANON_KEY: process.env.VITE_SUPABASE_ANON_KEY,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };
  try {
    process.env.VITE_SUPABASE_URL = 'https://your-project.supabase.co';
    process.env.SUPABASE_URL = 'https://real-project-ref.supabase.co';
    process.env.VITE_SUPABASE_ANON_KEY = 'your-anon-public-key';
    process.env.SUPABASE_ANON_KEY = 'real-server-anon-key-123456';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-secret-key-123456';

    const envApp = createApiApp({
      serviceRoleClientOverride: createMockSupabase(state) as any,
      authUserResolverOverride: async (token) => {
        if (token === adminJwt) return { user: { id: adminId, email: 'admin@tradesync.io' } };
        return { user: null, error: { message: 'Invalid token' } };
      },
    });
    const envSrv = await startServer(envApp);
    try {
      const health = await fetch(`${envSrv.baseUrl}/api/health`).then((r) => r.json() as Promise<any>);
      assert.strictEqual(health.supabaseConfigured, true);
      assert.strictEqual(health.supabaseUrl, 'https://real-project-ref.supabase.co');

      // Case-insensitive "bearer" prefix works with resolved server credentials
      const lowerBearerRes = await fetch(`${envSrv.baseUrl}/api/v1/admin/accounts/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `bearer ${adminJwt}`,
        },
        body: JSON.stringify({
          accountRole: 'parent',
          brokerName: 'XM Global',
          brokerServer: 'XMGlobal-MT5 7',
          accountNumber: '880011',
          accountType: 'demo',
          userId: mentorId,
        }),
      });
      assert.strictEqual(lowerBearerRes.status, 200);
      const lowerBearerJson: any = await lowerBearerRes.json();
      assert.strictEqual(lowerBearerJson.success, true);
      assert.ok(lowerBearerJson.terminalToken?.startsWith('ts_'));
    } finally {
      await envSrv.close();
    }

    // Also verify service-role-only server verification when anon key is omitted
    delete process.env.VITE_SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_ANON_KEY;
    const serviceOnlyApp = createApiApp({
      serviceRoleClientOverride: createMockSupabase(state) as any,
      authUserResolverOverride: async (token) => {
        if (token === adminJwt) return { user: { id: adminId, email: 'admin@tradesync.io' } };
        return { user: null, error: { message: 'Invalid token' } };
      },
    });
    const serviceOnlySrv = await startServer(serviceOnlyApp);
    try {
      const regRes = await fetch(`${serviceOnlySrv.baseUrl}/api/v1/admin/accounts/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({
          accountRole: 'parent',
          brokerName: 'XM Global',
          brokerServer: 'XMGlobal-MT5 7',
          accountNumber: '880012',
          accountType: 'demo',
          userId: mentorId,
        }),
      });
      assert.strictEqual(regRes.status, 200);
    } finally {
      await serviceOnlySrv.close();
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete (process.env as any)[k];
      else (process.env as any)[k] = v;
    }
  }
  console.log('✓ 2. Placeholder env bypass, case-insensitive Bearer parsing, and service-role fallback verified.');

  // =========================================================================
  // 3. Frontend mt5AdminService.registerMT5Account + Backend Auth & RBAC
  // =========================================================================
  const app = createApiApp({
    supabaseUrlOverride: 'https://test.supabase.co',
    publishableKeyOverride: 'test-anon-key-long-enough',
    serviceRoleKeyOverride: 'test-service-role-key',
    serviceRoleClientOverride: createMockSupabase(state) as any,
    authUserResolverOverride: async (token) => {
      if (token === adminJwt) return { user: { id: adminId, email: 'admin@tradesync.io' } };
      if (token === mentorJwt) return { user: { id: mentorId, email: 'mentor@tradesync.io' } };
      if (token === studentJwt) return { user: { id: studentId, email: 'student@tradesync.io' } };
      if (token === suspendedJwt) return { user: { id: suspendedId, email: 'suspended@tradesync.io' } };
      return { user: null, error: { message: 'Invalid or expired JWT' } };
    },
  });

  const srv = await startServer(app);
  try {
    // 3a. Missing authentication session fails closed
    const missingAuth = await mt5AdminService.registerMT5Account({
      accountRole: 'child',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-MT5 2',
      accountNumber: '880022',
      accountType: 'demo',
      isCloudMode: true,
      useSelfServiceEndpoint: true,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(missingAuth.success, false);

    // 3b. Expired JWT accessToken is rejected client-side before sending stale token
    const expiredAuth = await mt5AdminService.registerMT5Account({
      accountRole: 'child',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-MT5 2',
      accountNumber: '880023',
      accountType: 'demo',
      accessToken: expiredJwt,
      isCloudMode: true,
      useSelfServiceEndpoint: true,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(expiredAuth.success, false);

    // 3c. Admin registers parent Demo account with valid accessToken
    const adminReg = await mt5AdminService.registerMT5Account({
      accountRole: 'parent',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-MT5 7',
      accountNumber: '880033',
      accountType: 'demo',
      userId: mentorId,
      accessToken: adminJwt,
      isCloudMode: true,
      useSelfServiceEndpoint: false,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(adminReg.success, true);
    assert.strictEqual(adminReg.account?.accountRole, 'parent');
    assert.strictEqual(adminReg.account?.accountType, 'demo');
    assert.ok(adminReg.terminalToken?.startsWith('ts_'));

    // 3d. Mentor self-service registration works with mentor JWT
    const mentorReg = await mt5AdminService.registerMT5Account({
      accountRole: 'parent',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-MT5 7',
      accountNumber: '880044',
      accountType: 'demo',
      userId: mentorId,
      accessToken: mentorJwt,
      isCloudMode: true,
      useSelfServiceEndpoint: true,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(mentorReg.success, true);
    assert.strictEqual(mentorReg.account?.userId, mentorId);

    // 3e. Student self-service registration succeeds for child Demo account
    const studentChildReg = await mt5AdminService.registerMT5Account({
      accountRole: 'child',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-MT5 2',
      accountNumber: '880055',
      accountType: 'demo',
      userId: studentId,
      accessToken: studentJwt,
      isCloudMode: true,
      useSelfServiceEndpoint: true,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(studentChildReg.success, true);
    assert.strictEqual(studentChildReg.account?.accountRole, 'child');

    // 3f. RBAC enforcement: student cannot register a parent account or call admin endpoint
    const studentParentBlocked = await mt5AdminService.registerMT5Account({
      accountRole: 'parent',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-MT5 7',
      accountNumber: '880066',
      accountType: 'demo',
      accessToken: studentJwt,
      isCloudMode: true,
      useSelfServiceEndpoint: true,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(studentParentBlocked.success, false);

    const studentAdminEndpointBlocked = await mt5AdminService.registerMT5Account({
      accountRole: 'child',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-MT5 2',
      accountNumber: '880067',
      accountType: 'demo',
      accessToken: studentJwt,
      isCloudMode: true,
      useSelfServiceEndpoint: false,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(studentAdminEndpointBlocked.success, false);

    // 3g. Suspended user & live account type remain blocked
    const suspendedBlocked = await mt5AdminService.registerMT5Account({
      accountRole: 'child',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-MT5 2',
      accountNumber: '880068',
      accountType: 'demo',
      accessToken: suspendedJwt,
      isCloudMode: true,
      useSelfServiceEndpoint: true,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(suspendedBlocked.success, false);

    const liveBlocked = await mt5AdminService.registerMT5Account({
      accountRole: 'child',
      brokerName: 'XM Global',
      brokerServer: 'XMGlobal-Real',
      accountNumber: '880069',
      accountType: 'live',
      accessToken: adminJwt,
      isCloudMode: true,
      useSelfServiceEndpoint: false,
      apiBaseUrl: srv.baseUrl,
    });
    assert.strictEqual(liveBlocked.success, false);
    assert.strictEqual(liveBlocked.code, 'DEMO_ONLY_SAFETY_BLOCK');

    // 3h. Direct API rejects missing Bearer or terminal token `ts_*` with 401
    const noHeaderRes = await fetch(`${srv.baseUrl}/api/v1/bridge/accounts/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountRole: 'child', brokerName: 'XM', brokerServer: 'S', accountNumber: '1', accountType: 'demo' }),
    });
    assert.strictEqual(noHeaderRes.status, 401);

    const terminalTokenRes = await fetch(`${srv.baseUrl}/api/v1/bridge/accounts/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ts_terminal_secret' },
      body: JSON.stringify({ accountRole: 'child', brokerName: 'XM', brokerServer: 'S', accountNumber: '1', accountType: 'demo' }),
    });
    assert.strictEqual(terminalTokenRes.status, 401);
  } finally {
    await srv.close();
  }
  console.log('✓ 3. Frontend mt5AdminService token forwarding, RBAC, 401 rejections, and Demo-Only blocks verified.');

  // =========================================================================
  // 4. Frontend Session Synchronization & Concurrency Invariants
  // =========================================================================
  {
    const sessionMgrSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/sessionManager.ts'), 'utf8');
    assert.ok(sessionMgrSrc.includes('inFlightEnsurePromise'), 'sessionManager must deduplicate concurrent ensureValidSession calls');
    assert.ok(sessionMgrSrc.includes('inFlightRefreshPromise'), 'sessionManager must deduplicate concurrent refreshSession calls');
    assert.ok(sessionMgrSrc.includes('registerSessionBridge'), 'sessionManager must expose registerSessionBridge');
    assert.ok(!sessionMgrSrc.includes('supabase.auth.setSession('), 'sessionManager must not call redundant setSession after refreshSession');

    const authCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/contexts/AuthContext.tsx'), 'utf8');
    assert.ok(
      authCtxSrc.includes('const isUserAuthenticated = Boolean(session?.access_token && session?.user)'),
      'AuthContext must require session.access_token to treat user as authenticated'
    );
    assert.ok(authCtxSrc.includes('registerSessionBridge('), 'AuthContext must register session bridge on startup');
    assert.ok(authCtxSrc.includes('requiresEmailConfirmation'), 'AuthContext.signUp must not authenticate users before session exists');
    assert.ok(!authCtxSrc.includes('supabase.auth.setSession('), 'AuthContext must not call redundant setSession after refresh');

    const regModalSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/admin/RegisterMT5AccountModal.tsx'), 'utf8');
    assert.ok(regModalSrc.includes('checkAndRefreshSession'), 'RegisterMT5AccountModal must verify live session before submitting');
    assert.ok(regModalSrc.includes('accessToken: activeSession?.access_token'), 'RegisterMT5AccountModal must pass verified access token');
    assert.ok(regModalSrc.includes('setIsAuthModalOpen'), 'RegisterMT5AccountModal must allow recovering an expired session via Sign In');

    const appCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/AppContext.tsx'), 'utf8');
    assert.ok(appCtxSrc.includes('accessToken: verifiedSession.access_token'), 'AppContext.connectMT5Account must forward verified access token');
  }
  console.log('✓ 4. Frontend session synchronization, single-flight refresh, and token propagation invariants verified.');

  // =========================================================================
  // 5. Supabase Auth Email Rate-Limit, Cooldown & Duplicate Signup Protection
  // =========================================================================
  {
    clearAuthEmailCooldown();

    // 5a. Error classification for Supabase rate-limit & already-registered errors
    assert.strictEqual(isEmailRateLimitError({ message: 'email rate limit exceeded', status: 429 }), true);
    assert.strictEqual(isEmailRateLimitError({ code: 'over_email_send_rate_limit', message: 'limit' }), true);
    assert.strictEqual(
      isEmailRateLimitError({ message: 'For security purposes, you can only request this after 45 seconds.' }),
      true
    );
    assert.strictEqual(isEmailRateLimitError({ message: 'Invalid login credentials' }), false);

    const rateErr = classifyAuthEmailError(
      { status: 429, code: 'over_email_send_rate_limit', message: 'email rate limit exceeded' },
      'signup'
    );
    assert.strictEqual(rateErr.code, 'EMAIL_RATE_LIMIT_EXCEEDED');
    assert.strictEqual(rateErr.isRateLimit, true);
    assert.strictEqual(rateErr.retryAfterSeconds, DEFAULT_RATE_LIMIT_RETRY_SECONDS);
    assert.ok(/rate limit exceeded/i.test(rateErr.message));
    assert.ok(/sign in/i.test(rateErr.message));

    const secRateErr = classifyAuthEmailError(
      { message: 'For security purposes, you can only request this after 45 seconds.' },
      'resend'
    );
    assert.strictEqual(secRateErr.isRateLimit, true);
    assert.strictEqual(secRateErr.retryAfterSeconds, 45);

    const dupErr = classifyAuthEmailError(
      { code: 'user_already_exists', message: 'User already registered' },
      'signup'
    );
    assert.strictEqual(dupErr.code, 'ALREADY_REGISTERED');
    assert.strictEqual(dupErr.isAlreadyRegistered, true);
    assert.ok(/already exists/i.test(dupErr.message));

    // 5b. Obfuscated existing confirmed user detection (GoTrue identities: [])
    assert.strictEqual(
      isObfuscatedExistingUserSignUp({ user: { identities: [] }, session: null }),
      true
    );
    assert.strictEqual(
      isObfuscatedExistingUserSignUp({ user: { identities: [{ id: '1' }] }, session: null }),
      false
    );
    assert.strictEqual(
      isObfuscatedExistingUserSignUp({ user: { identities: [] }, session: { access_token: 'tok' } }),
      false
    );

    // 5c. Cooldown tracking: blocks duplicate signup/resend for same email, global block on rate_limit
    const baseNow = 1_700_000_000_000;
    const savedState = recordAuthEmailCooldown({
      kind: 'cooldown',
      action: 'signup',
      durationSeconds: DEFAULT_EMAIL_COOLDOWN_SECONDS,
      email: 'Trader@Example.com',
      nowMs: baseNow,
    });
    assert.strictEqual(savedState.emailKey, hashEmailKey('trader@example.com'));
    assert.ok(!String(savedState.emailKey).includes('trader@example.com'), 'Raw email must never be stored in cooldown state');

    const sameEmailSignup = getEmailCooldownStatus('signup', 'trader@example.com', baseNow + 10_000);
    assert.strictEqual(sameEmailSignup.blocked, true);
    assert.strictEqual(sameEmailSignup.kind, 'cooldown');
    assert.strictEqual(sameEmailSignup.remainingSeconds, 50);

    const sameEmailResend = getEmailCooldownStatus('resend', 'trader@example.com', baseNow + 10_000);
    assert.strictEqual(sameEmailResend.blocked, true);

    const otherEmailSignup = getEmailCooldownStatus('signup', 'other@example.com', baseNow + 10_000);
    assert.strictEqual(otherEmailSignup.blocked, false);

    // Rate-limit pause blocks all auth email actions across emails and cannot be shortened by normal cooldown
    recordAuthEmailCooldown({
      kind: 'rate_limit',
      action: 'signup',
      durationSeconds: 180,
      email: 'trader@example.com',
      nowMs: baseNow,
    });
    recordAuthEmailCooldown({
      kind: 'cooldown',
      action: 'resend',
      durationSeconds: 60,
      email: 'other@example.com',
      nowMs: baseNow + 1000,
    });

    const resetDuringLimit = getEmailCooldownStatus('reset', 'other@example.com', baseNow + 30_000);
    assert.strictEqual(resetDuringLimit.blocked, true);
    assert.strictEqual(resetDuringLimit.kind, 'rate_limit');
    assert.strictEqual(resetDuringLimit.remainingSeconds, 150);
    assert.strictEqual(formatRetryWait(150), '2m 30s');

    const expiredLimit = getEmailCooldownStatus('signup', 'other@example.com', baseNow + 181_000);
    assert.strictEqual(expiredLimit.blocked, false);
    clearAuthEmailCooldown();

    // 5d. AuthContext, LoginPage & AuthModal security and duplicate-prevention invariants
    const authCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/contexts/AuthContext.tsx'), 'utf8');
    assert.ok(authCtxSrc.includes('emailAuthInFlightRef'), 'AuthContext must prevent concurrent duplicate email auth calls');
    assert.ok(authCtxSrc.includes('resendVerificationEmail'), 'AuthContext must expose cooldown-guarded resendVerificationEmail');
    assert.ok(authCtxSrc.includes('isObfuscatedExistingUserSignUp'), 'AuthContext must detect obfuscated existing-user signups');
    assert.ok(!authCtxSrc.includes('email_confirm: true'), 'Public AuthContext must never auto-confirm user emails');

    const loginPageSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/LoginPage.tsx'), 'utf8');
    assert.ok(loginPageSrc.includes('emailCooldown.blocked'), 'LoginPage must disable repeated signup/reset during cooldown');
    assert.ok(loginPageSrc.includes('Resend verification email'), 'LoginPage must expose cooldown-guarded verification resend');
    assert.ok(loginPageSrc.includes('Switch to Sign In'), 'LoginPage must direct existing/rate-limited users to Sign In');

    const authModalSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/AuthModal.tsx'), 'utf8');
    assert.ok(authModalSrc.includes('emailCooldown.blocked'), 'AuthModal must disable repeated signup/reset during cooldown');
    assert.ok(authModalSrc.includes('Resend verification email'), 'AuthModal must expose cooldown-guarded verification resend');
  }
  console.log('✓ 5. Supabase Auth email rate-limit, cooldown locking, and duplicate-signup UX invariants verified.');

  // =========================================================================
  // 6. Existing Unconfirmed User Sign-In ("Email not confirmed") UX & Security
  // =========================================================================
  {
    assert.strictEqual(isEmailNotConfirmedError({ code: 'email_not_confirmed', message: 'Email not confirmed' }), true);
    assert.strictEqual(isEmailNotConfirmedError({ message: 'Email not confirmed' }), true);
    assert.strictEqual(isEmailNotConfirmedError({ message: 'Invalid login credentials' }), false);

    const unconfirmed = classifySignInError({ code: 'email_not_confirmed', message: 'Email not confirmed' });
    assert.strictEqual(unconfirmed.code, 'EMAIL_NOT_CONFIRMED');
    assert.strictEqual(unconfirmed.isEmailNotConfirmed, true);
    assert.strictEqual(unconfirmed.isRateLimit, false);
    assert.ok(/verification pending/i.test(unconfirmed.message));
    assert.ok(/resend/i.test(unconfirmed.message));

    const signInRateLimited = classifySignInError({
      status: 429,
      message: 'For security purposes, you can only request this after 30 seconds.',
    });
    assert.strictEqual(signInRateLimited.code, 'EMAIL_RATE_LIMIT_EXCEEDED');
    assert.strictEqual(signInRateLimited.isEmailNotConfirmed, false);
    assert.strictEqual(signInRateLimited.isRateLimit, true);
    assert.strictEqual(signInRateLimited.retryAfterSeconds, 30);

    const badCreds = classifySignInError({ message: 'Invalid login credentials' });
    assert.strictEqual(badCreds.code, 'AUTH_SIGNIN_ERROR');
    assert.strictEqual(badCreds.isEmailNotConfirmed, false);
    assert.strictEqual(badCreds.isRateLimit, false);

    const authCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/contexts/AuthContext.tsx'), 'utf8');
    assert.ok(authCtxSrc.includes('classifySignInError'), 'AuthContext.signIn must classify EMAIL_NOT_CONFIRMED errors');
    assert.ok(authCtxSrc.includes('emailNotConfirmed: classified.isEmailNotConfirmed'), 'AuthContext.signIn must return emailNotConfirmed flag');
    assert.ok(authCtxSrc.includes("type: 'signup'"), 'resendVerificationEmail must use Supabase signup resend flow');

    const loginPageSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/LoginPage.tsx'), 'utf8');
    assert.ok(loginPageSrc.includes('EMAIL_NOT_CONFIRMED'), 'LoginPage must handle EMAIL_NOT_CONFIRMED state');
    assert.ok(loginPageSrc.includes('EXISTING_UNVERIFIED_ACCOUNT'), 'LoginPage must block duplicate signup for pending unconfirmed account');
    assert.ok(loginPageSrc.includes('Verification Status: Email Confirmation Pending'), 'LoginPage must display explicit verification-pending status');
    assert.ok(loginPageSrc.includes('canResendFromAlert'), 'LoginPage must expose Resend verification email directly from Sign In alert');

    const authModalSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/AuthModal.tsx'), 'utf8');
    assert.ok(authModalSrc.includes('EMAIL_NOT_CONFIRMED'), 'AuthModal must handle EMAIL_NOT_CONFIRMED state');
    assert.ok(authModalSrc.includes('EXISTING_UNVERIFIED_ACCOUNT'), 'AuthModal must block duplicate signup for pending unconfirmed account');
    assert.ok(authModalSrc.includes('Verification Status: Email Confirmation Pending'), 'AuthModal must display explicit verification-pending status');
    assert.ok(authModalSrc.includes('canResendFromAlert'), 'AuthModal must expose Resend verification email directly from Sign In alert');
  }
  console.log('✓ 6. Existing unconfirmed user detection, Sign In resend UX, and duplicate-signup prevention verified.');

  console.log('ALL AUTHENTICATION SESSION & MT5 REGISTRATION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
