import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/apiApp.js';
import {
  BLOCKED_LIVE_ACCOUNT_LABEL,
  formatAccountTypeBadgeLabel,
  isBlockedLegacyAccountType,
  isSupportedDemoAccountType,
  normalizeStoredAccountType,
  parseStrictNonNegativeBalance,
} from '../src/lib/accountValidation.js';
import { mapServerAccountToMT5Account } from '../src/context/cloudStateUtils.js';

interface DbState {
  profiles: Record<string, any>[];
  mt5_accounts: Record<string, any>[];
  mentor_assignments: Record<string, any>[];
  mentor_trader_invitations: Record<string, any>[];
  mentor_profiles: Record<string, any>[];
  mentor_subscriptions: Record<string, any>[];
  bridge_instructions: Record<string, any>[];
  trade_mappings: Record<string, any>[];
  bridge_sync_logs: Record<string, any>[];
  trades: Record<string, any>[];
  audit_logs: Record<string, any>[];
}

function createMockSupabase(state: DbState) {
  const applyFilters = (
    rows: Record<string, any>[],
    filters: Array<{ op: string; col?: string; val?: any; expr?: string }>
  ) =>
    rows.filter((row) =>
      filters.every((f) => {
        if (f.op === 'eq') return row[f.col!] === f.val;
        if (f.op === 'neq') return row[f.col!] !== f.val;
        if (f.op === 'in') return Array.isArray(f.val) && f.val.includes(row[f.col!]);
        if (f.op === 'or' && f.expr) {
          const parts = f.expr.split(/,(?=[a-z_]+\.)/i);
          return parts.some((part) => {
            const eqMatch = part.match(/^([a-z_]+)\.eq\.(.+)$/i);
            if (eqMatch) return String(row[eqMatch[1]]) === eqMatch[2];
            const inMatch = part.match(/^([a-z_]+)\.in\.\((.+)\)$/i);
            if (inMatch) {
              const vals = inMatch[2].split(',').map((s) => s.trim());
              return vals.includes(String(row[inMatch[1]]));
            }
            return false;
          });
        }
        return true;
      })
    );

  return {
    from(tableName: keyof DbState) {
      const filters: Array<{ op: string; col?: string; val?: any; expr?: string }> = [];
      let orderCol: string | null = null;
      let orderAsc = true;
      let limitNum: number | null = null;
      let mode: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
      let payload: any = null;
      let upsertOnConflict: string | null = null;

      const execute = async () => {
        const table = state[tableName];
        if (!table) return { data: null, error: { message: `Table ${String(tableName)} not found` } };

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

        if (mode === 'upsert') {
          const items = Array.isArray(payload) ? payload : [payload];
          const conflictCols = upsertOnConflict ? upsertOnConflict.split(',').map((s) => s.trim()) : [];
          const out: any[] = [];
          for (const item of items) {
            const existing =
              conflictCols.length > 0
                ? table.find((r) => conflictCols.every((c) => r[c] === item[c]))
                : null;
            if (existing) {
              Object.assign(existing, item);
              out.push({ ...existing });
            } else {
              const copy = {
                id: item.id || crypto.randomUUID(),
                created_at: item.created_at || new Date().toISOString(),
                ...item,
              };
              table.push(copy);
              out.push({ ...copy });
            }
          }
          return { data: out, error: null };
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

        let matched = applyFilters(table, filters);
        if (orderCol) {
          matched = [...matched].sort((a, b) => {
            const av = a[orderCol!];
            const bv = b[orderCol!];
            if (av === bv) return 0;
            return (av < bv ? -1 : 1) * (orderAsc ? 1 : -1);
          });
        }
        if (limitNum !== null) matched = matched.slice(0, limitNum);
        return { data: matched.map((r) => ({ ...r })), error: null };
      };

      const builder: any = {
        select() {
          if (mode === 'select') mode = 'select';
          return builder;
        },
        insert(vals: any) {
          mode = 'insert';
          payload = vals;
          return builder;
        },
        upsert(vals: any, opts?: { onConflict?: string }) {
          mode = 'upsert';
          payload = vals;
          upsertOnConflict = opts?.onConflict || null;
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
        or(expr: string) {
          filters.push({ op: 'or', expr });
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderCol = col;
          orderAsc = opts?.ascending !== false;
          return builder;
        },
        limit(n: number) {
          limitNum = n;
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
          if (!res.data || res.data.length === 0) return { data: null, error: { message: 'Row not found' } };
          return { data: res.data[0], error: null };
        },
        then(resolve: any, reject: any) {
          return execute().then(resolve, reject);
        },
      };
      return builder;
    },
    auth: {
      admin: {
        async createUser() {
          return { data: { user: { id: crypto.randomUUID() } }, error: null };
        },
      },
    },
  };
}

async function startServer(app: any) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address() as any;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function runTests() {
  console.log('--- Running Demo Consistency, Strict Balance, Assignment Lookup & Env Isolation Tests ---');

  // =========================================================================
  // 1. Account type helpers & cloud mapper preserve legacy 'live' as blocked
  // =========================================================================
  assert.strictEqual(normalizeStoredAccountType('demo'), 'demo');
  assert.strictEqual(normalizeStoredAccountType(' DEMO '), 'demo');
  assert.strictEqual(normalizeStoredAccountType('live'), 'live');
  assert.strictEqual(normalizeStoredAccountType('REAL'), 'live');
  assert.strictEqual(normalizeStoredAccountType(undefined), 'live');

  assert.strictEqual(isSupportedDemoAccountType('demo'), true);
  assert.strictEqual(isSupportedDemoAccountType('live'), false);
  assert.strictEqual(isBlockedLegacyAccountType('live'), true);
  assert.strictEqual(isBlockedLegacyAccountType('demo'), false);

  assert.strictEqual(formatAccountTypeBadgeLabel('demo'), 'Demo');
  assert.strictEqual(formatAccountTypeBadgeLabel('live'), BLOCKED_LIVE_ACCOUNT_LABEL);

  const mappedLive = mapServerAccountToMT5Account({
    id: 'acc-live-1',
    user_id: 'u1',
    account_number: '112233',
    broker_server: 'XMGlobal-Real',
    broker_name: 'XM Global',
    account_role: 'parent',
    account_type: 'live',
    balance: 0,
    equity: 0,
  });
  assert.strictEqual(mappedLive.accountType, 'live', 'Legacy live account must NOT be silently coerced to demo');
  assert.strictEqual(mappedLive.balance, 0, 'Zero balance must be preserved');

  console.log('✓ 1. Account type normalization and legacy live preservation verified.');

  // =========================================================================
  // 2. Strict Balance Validation helper (accept 0, reject missing/invalid/negative)
  // =========================================================================
  assert.deepStrictEqual(parseStrictNonNegativeBalance(0, 'Balance'), { valid: true, value: 0 });
  assert.deepStrictEqual(parseStrictNonNegativeBalance('0', 'Balance'), { valid: true, value: 0 });
  assert.deepStrictEqual(parseStrictNonNegativeBalance('0.00', 'Balance'), { valid: true, value: 0 });
  assert.deepStrictEqual(parseStrictNonNegativeBalance(250.5, 'Balance'), { valid: true, value: 250.5 });

  for (const bad of [undefined, null, '', '   ', NaN, Infinity, -Infinity, 'abc', true, false, {}, [], -0.01, -500]) {
    const check = parseStrictNonNegativeBalance(bad, 'Balance');
    assert.strictEqual(check.valid, false, `Expected invalid for ${String(bad)}`);
  }
  console.log('✓ 2. parseStrictNonNegativeBalance accepts 0 and rejects missing/null/empty/NaN/non-numeric/negative.');

  // =========================================================================
  // 3. Browser Supabase lazy proxy & zero unconfigured network calls + zero hardcoded secrets
  // =========================================================================
  {
    const prevViteUrl = process.env.VITE_SUPABASE_URL;
    const prevViteKey = process.env.VITE_SUPABASE_ANON_KEY;
    const prevNextUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevNextKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_ANON_KEY;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (..._args: any[]) => {
      fetchCalls++;
      throw new Error('Unexpected fetch call when Supabase is unconfigured');
    }) as any;

    try {
      const mod = await import(`../src/lib/supabase.js?nocache=${Date.now()}`);
      assert.strictEqual(mod.isSupabaseConfigured(), false);
      assert.strictEqual(fetchCalls, 0, 'Importing unconfigured supabase.ts must make zero network requests');
      assert.ok(mod.getSupabaseConfigError().length > 10);
      assert.throws(() => {
        // Accessing client method throws config error without calling fetch
        return (mod.supabase as any).auth.getSession();
      }, /not configured/i);
      assert.strictEqual(fetchCalls, 0, 'Accessing unconfigured supabase proxy must make zero network requests');
    } finally {
      globalThis.fetch = origFetch;
      if (prevViteUrl !== undefined) process.env.VITE_SUPABASE_URL = prevViteUrl;
      if (prevViteKey !== undefined) process.env.VITE_SUPABASE_ANON_KEY = prevViteKey;
      if (prevNextUrl !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = prevNextUrl;
      if (prevNextKey !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevNextKey;
    }

    // Verify zero hardcoded project ref / key fallbacks in target files
    for (const rel of ['src/lib/supabase.ts', 'src/server/apiApp.ts', 'src/components/common/AuthModal.tsx']) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.ok(!content.includes('wwujgvgyrcjxaobgfvwb'), `${rel} must not contain hardcoded Supabase project ref`);
      assert.ok(!content.includes('sb_publishable_qpUeMJZNYbgXqSf5yRlOog_OrCN7w-V'), `${rel} must not contain hardcoded publishable key`);
      assert.ok(!content.includes('FALLBACK_PROJECT_REF'), `${rel} must not define FALLBACK_PROJECT_REF`);
      assert.ok(!content.includes('FALLBACK_PUBLISHABLE_KEY'), `${rel} must not define FALLBACK_PUBLISHABLE_KEY`);
    }
  }
  console.log('✓ 3. Unconfigured browser Supabase lazy proxy makes 0 network calls and zero hardcoded fallbacks remain.');

  // =========================================================================
  // 4. Server unconfigured env fails closed (503) cleanly
  // =========================================================================
  {
    const unconfiguredApp = createApiApp({
      supabaseUrlOverride: '',
      publishableKeyOverride: '',
      serviceRoleKeyOverride: '',
      serviceRoleClientOverride: null,
    });
    const srv = await startServer(unconfiguredApp);
    try {
      const healthRes = await fetch(`${srv.baseUrl}/api/health`);
      assert.strictEqual(healthRes.status, 200);
      const healthJson: any = await healthRes.json();
      assert.strictEqual(healthJson.supabaseConfigured, false);
      assert.strictEqual(healthJson.supabaseUrl, null);
      assert.strictEqual(healthJson.hasPublishableKey, false);

      const verifyRes = await fetch(`${srv.baseUrl}/api/supabase/verify`);
      assert.strictEqual(verifyRes.status, 503);

      const protectedRes = await fetch(`${srv.baseUrl}/api/v1/bridge/my-accounts`, {
        headers: { Authorization: 'Bearer some-jwt-token' },
      });
      assert.strictEqual(protectedRes.status, 503);
      const protectedJson: any = await protectedRes.json();
      assert.strictEqual(protectedJson.code, 'SUPABASE_CONFIG_MISSING');
    } finally {
      await srv.close();
    }
  }
  console.log('✓ 4. Unconfigured server createApiApp fails closed (503) with no fallback project.');

  // =========================================================================
  // 5. Registration Balance Validation (0 accepted; invalid rejected) & Assignment Demo-Only Lookups
  // =========================================================================
  const adminId = '11111111-1111-4111-8111-111111111111';
  const mentorLiveOnlyId = '22222222-2222-4222-8222-222222222222';
  const mentorDemoId = '33333333-3333-4333-8333-333333333333';
  const traderLiveOnlyId = '44444444-4444-4444-8444-444444444444';
  const traderDemoId = '55555555-5555-4555-8555-555555555555';

  const liveParentAccId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const liveChildAccId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const demoParentAccId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const demoChildAccId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  const preExistingAssignmentId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const invLiveParentId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const invLiveChildId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
  const reqLiveId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3';

  const state: DbState = {
    profiles: [
      { id: adminId, email: 'admin@tradesync.io', full_name: 'Admin', role: 'admin', status: 'active' },
      { id: mentorLiveOnlyId, email: 'mentor-live@tradesync.io', full_name: 'Mentor LiveOnly', role: 'mentor', status: 'active' },
      { id: mentorDemoId, email: 'mentor-demo@tradesync.io', full_name: 'Mentor Demo', role: 'mentor', status: 'active' },
      { id: traderLiveOnlyId, email: 'trader-live@tradesync.io', full_name: 'Trader LiveOnly', role: 'trader', status: 'active' },
      { id: traderDemoId, email: 'trader-demo@tradesync.io', full_name: 'Trader Demo', role: 'trader', status: 'active' },
    ],
    mt5_accounts: [
      {
        id: liveParentAccId,
        user_id: mentorLiveOnlyId,
        account_number: '990001',
        broker_server: 'XMGlobal-Real',
        broker_name: 'XM Global',
        account_role: 'parent',
        account_type: 'live',
        balance: 5000,
        equity: 5000,
      },
      {
        id: liveChildAccId,
        user_id: traderLiveOnlyId,
        account_number: '990002',
        broker_server: 'XMGlobal-Real',
        broker_name: 'XM Global',
        account_role: 'child',
        account_type: 'live',
        balance: 1000,
        equity: 1000,
      },
      {
        id: demoParentAccId,
        user_id: mentorDemoId,
        account_number: '770001',
        broker_server: 'XMGlobal-MT5 7',
        broker_name: 'XM Global',
        account_role: 'parent',
        account_type: 'demo',
        balance: 0,
        equity: 0,
        terminal_token_hash: '',
      },
      {
        id: demoChildAccId,
        user_id: traderDemoId,
        account_number: '770002',
        broker_server: 'XMGlobal-MT5 7',
        broker_name: 'XM Global',
        account_role: 'child',
        account_type: 'demo',
        balance: 500,
        equity: 500,
      },
    ],
    mentor_assignments: [
      {
        id: preExistingAssignmentId,
        mentor_id: mentorDemoId,
        trader_id: traderLiveOnlyId,
        parent_account_id: demoParentAccId,
        child_account_id: liveChildAccId,
        status: 'inactive',
        lot_mode: 'parent_lot',
        lot_multiplier: 1.0,
        fixed_lot: 0.1,
      },
    ],
    mentor_trader_invitations: [
      {
        id: invLiveParentId,
        mentor_id: mentorLiveOnlyId,
        trader_id: traderDemoId,
        invited_email: 'trader-demo@tradesync.io',
        direction: 'mentor_invite',
        status: 'pending',
      },
      {
        id: invLiveChildId,
        mentor_id: mentorDemoId,
        trader_id: traderLiveOnlyId,
        invited_email: 'trader-live@tradesync.io',
        direction: 'mentor_invite',
        status: 'pending',
      },
      {
        id: reqLiveId,
        mentor_id: mentorLiveOnlyId,
        trader_id: traderDemoId,
        invited_email: 'trader-demo@tradesync.io',
        direction: 'student_request',
        status: 'pending',
      },
    ],
    mentor_profiles: [
      { user_id: mentorDemoId, strategy_name: 'Gold Demo', max_followers: 50, invite_code: `TS-${mentorDemoId.slice(0, 8).toUpperCase()}` },
      { user_id: mentorLiveOnlyId, strategy_name: 'Legacy Live', max_followers: 50, invite_code: `TS-${mentorLiveOnlyId.slice(0, 8).toUpperCase()}` },
    ],
    mentor_subscriptions: [
      { mentor_id: mentorDemoId, plan_id: 'gold', status: 'active' },
      { mentor_id: mentorLiveOnlyId, plan_id: 'gold', status: 'active' },
    ],
    bridge_instructions: [],
    trade_mappings: [],
    bridge_sync_logs: [],
    trades: [],
    audit_logs: [],
  };

  const mockDb = createMockSupabase(state);
  const app = createApiApp({
    supabaseUrlOverride: 'https://test.supabase.co',
    publishableKeyOverride: 'test-anon-key',
    serviceRoleKeyOverride: 'test-service-role-key',
    serviceRoleClientOverride: mockDb as any,
    authUserResolverOverride: async (jwt: string) => {
      if (jwt === 'jwt-admin') return { user: { id: adminId, email: 'admin@tradesync.io' } };
      if (jwt === 'jwt-mentor-live') return { user: { id: mentorLiveOnlyId, email: 'mentor-live@tradesync.io' } };
      if (jwt === 'jwt-mentor-demo') return { user: { id: mentorDemoId, email: 'mentor-demo@tradesync.io' } };
      if (jwt === 'jwt-trader-live') return { user: { id: traderLiveOnlyId, email: 'trader-live@tradesync.io' } };
      if (jwt === 'jwt-trader-demo') return { user: { id: traderDemoId, email: 'trader-demo@tradesync.io' } };
      return { user: null, error: { message: 'Invalid' } };
    },
  });

  const srv = await startServer(app);
  try {
    // 5a. Registration accepts 0 cleanly on both admin & bridge endpoints
    const zeroAdminReg = await fetch(`${srv.baseUrl}/api/v1/admin/accounts/register`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountRole: 'child',
        userId: traderDemoId,
        brokerName: 'XM Global',
        brokerServer: 'XMGlobal-MT5 7',
        accountNumber: '770099',
        accountType: 'demo',
        balance: 0,
      }),
    });
    assert.strictEqual(zeroAdminReg.status, 200);
    const zeroAdminJson: any = await zeroAdminReg.json();
    assert.strictEqual(zeroAdminJson.account.balance, 0);
    assert.strictEqual(zeroAdminJson.account.equity, 0);
    const persistedZeroAdmin = state.mt5_accounts.find((a) => a.account_number === '770099');
    assert.strictEqual(persistedZeroAdmin?.balance, 0);
    assert.strictEqual(persistedZeroAdmin?.equity, 0);
    assert.strictEqual(persistedZeroAdmin?.free_margin, 0);

    const zeroSelfReg = await fetch(`${srv.baseUrl}/api/v1/bridge/accounts/register`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader-demo', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountRole: 'child',
        brokerName: 'XM Global',
        brokerServer: 'XMGlobal-MT5 7',
        accountNumber: '770100',
        accountType: 'demo',
        balance: '0',
      }),
    });
    assert.strictEqual(zeroSelfReg.status, 200);
    const zeroSelfJson: any = await zeroSelfReg.json();
    assert.strictEqual(zeroSelfJson.account.balance, 0);
    assert.strictEqual(zeroSelfJson.account.equity, 0);

    // 5b. Registration rejects explicitly passed null, empty, NaN, negative balances/equity
    for (const badBal of [null, '', '   ', 'abc', -1, -100, false]) {
      const payload: Record<string, any> = {
        accountRole: 'child',
        userId: traderDemoId,
        brokerName: 'XM Global',
        brokerServer: 'XMGlobal-MT5 7',
        accountNumber: '770101',
        accountType: 'demo',
        balance: badBal,
      };

      const badAdminRes = await fetch(`${srv.baseUrl}/api/v1/admin/accounts/register`, {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt-admin', 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.strictEqual(badAdminRes.status, 400, `Admin register must reject balance=${String(badBal)}`);
      assert.strictEqual((await badAdminRes.json() as any).code, 'INVALID_BALANCE');

      const badBridgeRes = await fetch(`${srv.baseUrl}/api/v1/bridge/accounts/register`, {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt-trader-demo', 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.strictEqual(badBridgeRes.status, 400, `Bridge register must reject balance=${String(badBal)}`);
      assert.strictEqual((await badBridgeRes.json() as any).code, 'INVALID_BALANCE');
    }

    // 5b-bis. Omitting balance, currency, and leverage succeeds without fake hardcoded defaults, and EA heartbeat populates verified values
    const omittedAdminReg = await fetch(`${srv.baseUrl}/api/v1/admin/accounts/register`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountRole: 'child',
        userId: traderDemoId,
        brokerName: 'XM Global',
        brokerServer: 'XMGlobal-MT5 7',
        accountNumber: '770198',
        accountType: 'demo',
      }),
    });
    assert.strictEqual(omittedAdminReg.status, 200);
    const omittedAdminJson: any = await omittedAdminReg.json();
    assert.strictEqual(omittedAdminJson.account.balance, null);
    assert.strictEqual(omittedAdminJson.account.currency, null);
    assert.strictEqual(omittedAdminJson.account.leverage, null);

    const omittedSelfReg = await fetch(`${srv.baseUrl}/api/v1/bridge/accounts/register`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader-demo', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountRole: 'child',
        brokerName: 'XM Global',
        brokerServer: 'XMGlobal-MT5 7',
        accountNumber: '770199',
        accountType: 'demo',
      }),
    });
    assert.strictEqual(omittedSelfReg.status, 200);
    const omittedSelfJson: any = await omittedSelfReg.json();
    assert.strictEqual(omittedSelfJson.account.balance, null);
    assert.strictEqual(omittedSelfJson.account.currency, null);
    assert.strictEqual(omittedSelfJson.account.leverage, null);

    const hbVerifyRes = await fetch(`${srv.baseUrl}/api/v1/bridge/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Terminal-Token': omittedSelfJson.terminalToken,
      },
      body: JSON.stringify({
        tradeMode: 'demo',
        balance: 420.5,
        equity: 425.0,
        currency: 'EUR',
        leverage: 200,
      }),
    });
    assert.strictEqual(hbVerifyRes.status, 200);
    const syncedAcc = state.mt5_accounts.find((a) => a.account_number === '770199');
    assert.strictEqual(syncedAcc?.verified_balance, 420.5);
    assert.strictEqual(syncedAcc?.currency, 'EUR');
    assert.strictEqual(syncedAcc?.leverage, 200);

    const negEquityRes = await fetch(`${srv.baseUrl}/api/v1/bridge/accounts/register`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader-demo', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountRole: 'child',
        brokerName: 'XM Global',
        brokerServer: 'XMGlobal-MT5 7',
        accountNumber: '770102',
        accountType: 'demo',
        balance: 0,
        equity: -5,
      }),
    });
    assert.strictEqual(negEquityRes.status, 400);
    assert.strictEqual((await negEquityRes.json() as any).code, 'INVALID_BALANCE');

    // 5c. Assignment Lookup Safety: exclude legacy 'live' accounts across all endpoints
    // Join with mentor having only 'live' parent -> blocked
    const joinLiveMentor = await fetch(`${srv.baseUrl}/api/v1/bridge/assignments/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader-demo', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCodeOrMentorId: mentorLiveOnlyId,
        childAccountId: demoChildAccId,
      }),
    });
    assert.strictEqual(joinLiveMentor.status, 400);
    assert.strictEqual((await joinLiveMentor.json() as any).code, 'MENTOR_NO_PARENT_ACCOUNT');

    // Join with demo mentor but explicitly targeting a 'live' childAccountId -> 403 DEMO_ONLY_SAFETY_BLOCK
    const joinLiveChild = await fetch(`${srv.baseUrl}/api/v1/bridge/assignments/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader-live', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCodeOrMentorId: mentorDemoId,
        childAccountId: liveChildAccId,
      }),
    });
    assert.strictEqual(joinLiveChild.status, 403);
    assert.strictEqual((await joinLiveChild.json() as any).code, 'DEMO_ONLY_SAFETY_BLOCK');

    // Join with traderLiveOnly omitting childAccountId (has only live child) -> 400 NO_CHILD_ACCOUNT
    const joinAutoLiveChild = await fetch(`${srv.baseUrl}/api/v1/bridge/assignments/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader-live', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCodeOrMentorId: mentorDemoId,
      }),
    });
    assert.strictEqual(joinAutoLiveChild.status, 400);
    assert.strictEqual((await joinAutoLiveChild.json() as any).code, 'NO_CHILD_ACCOUNT');

    // Mentor approves join request when mentor only has live parent -> 400
    const decideLiveParent = await fetch(`${srv.baseUrl}/api/v1/bridge/mentor/requests/${reqLiveId}/decide`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-mentor-live', 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.strictEqual(decideLiveParent.status, 400);

    // Trader responds accept to invite from live-only mentor -> 400
    const acceptLiveParentInv = await fetch(`${srv.baseUrl}/api/v1/bridge/trader/invitations/${invLiveParentId}/respond`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader-demo', 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }),
    });
    assert.strictEqual(acceptLiveParentInv.status, 400);

    // Trader responds accept explicitly with live childAccountId -> 403 DEMO_ONLY_SAFETY_BLOCK
    const acceptExplicitLiveChild = await fetch(`${srv.baseUrl}/api/v1/bridge/trader/invitations/${invLiveChildId}/respond`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader-live', 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'accept', childAccountId: liveChildAccId }),
    });
    assert.strictEqual(acceptExplicitLiveChild.status, 403);
    assert.strictEqual((await acceptExplicitLiveChild.json() as any).code, 'DEMO_ONLY_SAFETY_BLOCK');

    // Admin PUT /api/admin/traders/:id with mentorId targeting live-only trader must NOT touch pre-existing assignment
    const adminPutLiveTrader = await fetch(`${srv.baseUrl}/api/admin/traders/${traderLiveOnlyId}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer jwt-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mentorId: mentorDemoId }),
    });
    assert.strictEqual(adminPutLiveTrader.status, 200);
    const existingAssignAfter = state.mentor_assignments.find((a) => a.id === preExistingAssignmentId);
    assert.strictEqual(existingAssignAfter?.status, 'inactive', 'Existing assignment must not be modified or activated using live child');
    assert.strictEqual(state.mentor_assignments.length, 1, 'No new assignment may be created for legacy live accounts');
  } finally {
    await srv.close();
  }
  console.log('✓ 5. Zero-balance handling, invalid balance rejection, and Demo-only assignment lookups verified.');

  // =========================================================================
  // 6. UI & Documentation Consistency Static Checks
  // =========================================================================
  {
    const accountDetails = fs.readFileSync(path.resolve(process.cwd(), 'src/components/admin/AccountDetailsModal.tsx'), 'utf8');
    assert.ok(accountDetails.includes('BLOCKED_LIVE_ACCOUNT_LABEL'));
    assert.ok(!accountDetails.includes('Live Broker Account'));

    const parentView = fs.readFileSync(path.resolve(process.cwd(), 'src/components/admin/ParentAccountsView.tsx'), 'utf8');
    assert.ok(parentView.includes('BLOCKED_LIVE_ACCOUNT_LABEL'));
    assert.ok(!parentView.includes('>Live</option>'));

    const assignModal = fs.readFileSync(path.resolve(process.cwd(), 'src/components/admin/AssignParentModal.tsx'), 'utf8');
    assert.ok(assignModal.includes('isSupportedDemoAccountType'));
    assert.ok(assignModal.includes('BLOCKED_LIVE_ACCOUNT_LABEL'));

    const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'public/schema.sql'), 'utf8');
    assert.ok(schemaSql.includes("CHECK (account_type = 'demo')"));

    const archModal = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/ArchitectureModal.tsx'), 'utf8');
    assert.ok(archModal.includes("account_type TEXT NOT NULL DEFAULT 'demo' CHECK (account_type = 'demo')"));

    const authModal = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/AuthModal.tsx'), 'utf8');
    assert.ok(authModal.includes("account_type TEXT NOT NULL DEFAULT 'demo' CHECK (account_type = 'demo')"));
  }
  console.log('✓ 6. UI & documentation Demo-Only consistency checks passed.');
  console.log('ALL DEMO CONSISTENCY & ENV ISOLATION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
