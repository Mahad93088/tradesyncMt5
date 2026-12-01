import assert from 'node:assert';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/apiApp.js';
import { RiskEngine, SYMBOL_VERIFICATION_FRESHNESS_MS } from '../src/server/riskEngine.js';
import { BridgeStore } from '../src/server/bridgeStore.js';

interface DbState {
  profiles: Record<string, any>[];
  mt5_accounts: Record<string, any>[];
  brokers: Record<string, any>[];
  broker_symbols: Record<string, any>[];
  mentor_assignments: Record<string, any>[];
  bridge_instructions: Record<string, any>[];
  trade_mappings: Record<string, any>[];
  bridge_sync_logs: Record<string, any>[];
  trades: Record<string, any>[];
  audit_logs: Record<string, any>[];
  subscription_plans: Record<string, any>[];
  subscriptions: Record<string, any>[];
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
        if (f.op === 'lt') return String(row[f.col!] ?? '') < String(f.val ?? '');
        if (f.op === 'in') return Array.isArray(f.val) && f.val.includes(row[f.col!]);
        if (f.op === 'or' && f.expr) {
          if (f.expr.includes('status.eq.QUEUED')) {
            const nowIso = new Date().toISOString();
            return (
              row.status === 'QUEUED' ||
              (row.status === 'IN_FLIGHT' && String(row.lease_expires_at || '') < nowIso)
            );
          }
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
        lt(col: string, val: any) {
          filters.push({ op: 'lt', col, val });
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
    async rpc(fnName: string, args: Record<string, any>) {
      if (fnName === 'claim_pending_instructions' || fnName === 'claim_bridge_instructions') {
        const claimed: any[] = [];
        const now = Date.now();
        const leaseMs = args.p_lease_seconds ? Number(args.p_lease_seconds) * 1000 : (args.p_lease_ms || 15_000);
        const leaseIso = new Date(now + leaseMs).toISOString();
        for (const row of state.bridge_instructions) {
          if (row.child_account_id !== args.p_child_account_id) continue;
          const isQueued = row.status === 'QUEUED';
          const isExpired =
            row.status === 'IN_FLIGHT' && row.lease_expires_at && Date.parse(row.lease_expires_at) <= now;
          if (isQueued || isExpired) {
            row.status = 'IN_FLIGHT';
            row.lease_expires_at = leaseIso;
            if (isExpired) row.retry_count = (Number(row.retry_count) || 0) + 1;
            claimed.push({ ...row });
            if (claimed.length >= (args.p_limit || 20)) break;
          }
        }
        return { data: claimed, error: null };
      }
      return { data: [], error: null };
    },
  };
}

async function httpJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: any } = {}
) {
  const raw = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
    body: raw,
  });
  const json: any = await res.json();
  return { status: res.status, json };
}

async function runTests() {
  console.log('=== Cross-Broker Gold Symbol Resolution Tests (PDF Point 4) ===\n');

  // ---------------------------------------------------------------------------
  // 1. RiskEngine Unit Verification: isGoldSymbol & resolveGoldChildSymbol
  // ---------------------------------------------------------------------------
  for (const sym of ['GOLD', 'XAUUSD', 'XAUUSD.a', 'XAUUSD.p', 'XAUUSDm', 'XAUUSD.pro', 'GOLDm', 'GOLD.a', 'mXAUUSD']) {
    assert.strictEqual(RiskEngine.isGoldSymbol(sym), true, `Expected USD Gold symbol "${sym}" to be recognized`);
  }
  for (const sym of ['EURUSD', 'XAUEUR', 'XAUGBP', 'XAGUSD', 'BTCUSD', 'GOLDFISH', 'GOLD ', '']) {
    assert.strictEqual(RiskEngine.isGoldSymbol(sym), false, `Expected non-Gold symbol "${sym}" to be rejected`);
  }

  const validSpec = { minLot: 0.01, maxLot: 50, lotStep: 0.01, verifiedAt: new Date().toISOString() };
  assert.strictEqual(
    RiskEngine.resolveGoldChildSymbol({
      parentSymbol: 'GOLD',
      childTradingSymbol: 'XAUUSD.a',
      childSymbolVerified: true,
      childVerifiedSymbolSpecs: { 'XAUUSD.a': validSpec },
    }).childSymbol,
    'XAUUSD.a'
  );
  assert.strictEqual(
    RiskEngine.resolveGoldChildSymbol({
      parentSymbol: 'GOLD',
      childTradingSymbol: 'XAUUSD.a',
      childSymbolVerified: true,
      childVerifiedSymbolSpecs: { 'XAUUSD.a': { minLot: 0.01, maxLot: 50, lotStep: 0.01 } },
    }).code,
    'STALE_GOLD_SYMBOL_VERIFICATION',
    'Missing verifiedAt must reject safely'
  );
  assert.strictEqual(
    RiskEngine.resolveGoldChildSymbol({
      parentSymbol: 'GOLD',
      childTradingSymbol: 'XAUUSD.a',
      childSymbolVerified: true,
      childVerifiedSymbolSpecs: {
        'XAUUSD.a': {
          minLot: 0.01,
          maxLot: 50,
          lotStep: 0.01,
          verifiedAt: new Date(Date.now() - SYMBOL_VERIFICATION_FRESHNESS_MS - 15_000).toISOString(),
        },
      },
    }).code,
    'STALE_GOLD_SYMBOL_VERIFICATION',
    'Expired verifiedAt must reject safely'
  );
  assert.strictEqual(
    RiskEngine.resolveGoldChildSymbol({
      parentSymbol: 'GOLD',
      childTradingSymbol: 'GOLD',
      childSymbolVerified: false,
      childVerifiedSymbolSpecs: { GOLD: validSpec },
    }).code,
    'UNVERIFIED_GOLD_SYMBOL'
  );
  assert.strictEqual(
    RiskEngine.resolveGoldChildSymbol({
      parentSymbol: 'GOLD',
      childTradingSymbol: 'XAUUSD.a',
      childSymbolVerified: true,
      childVerifiedSymbolSpecs: { GOLD: validSpec },
    }).code,
    'GOLD_SYMBOL_SPECS_MISSING'
  );
  assert.strictEqual(
    RiskEngine.resolveGoldChildSymbol({
      parentSymbol: 'GOLD',
      childTradingSymbol: 'XAUUSD.a',
      childSymbolVerified: true,
      childVerifiedSymbolSpecs: { 'XAUUSD.a': validSpec, 'GOLD.a': validSpec },
      symbolSuffix: '.a',
    }).code,
    'GOLD_SYMBOL_AFFIX_MISMATCH'
  );
  assert.strictEqual(
    RiskEngine.resolveGoldChildSymbol({
      parentSymbol: 'XAUUSD.a',
      childTradingSymbol: 'XAUUSD.a',
      childSymbolVerified: true,
      childVerifiedSymbolSpecs: { 'XAUUSD.a': validSpec },
      mappingSymbol: 'GOLD',
    }).code,
    'GOLD_MAPPING_SYMBOL_MISMATCH'
  );
  console.log('[PASS] 1. RiskEngine Gold classifier & strict three-way symbol resolver verified.');

  // ---------------------------------------------------------------------------
  // 2. Integration Setup: Parent (XM GOLD / Exness XAUUSDm) & Heterogeneous Children
  // ---------------------------------------------------------------------------
  const adminId = crypto.randomUUID();
  const mentorId = crypto.randomUUID();
  const mentorExnessId = crypto.randomUUID();
  const studentIcId = crypto.randomUUID();
  const studentExnessId = crypto.randomUUID();
  const studentPepId = crypto.randomUUID();
  const studentSameBrokerUnverifiedId = crypto.randomUUID();
  const studentUntypedId = crypto.randomUUID();
  const studentAdminAffixId = crypto.randomUUID();

  const xmBrokerId = crypto.randomUUID();
  const icBrokerId = crypto.randomUUID();
  const pepBrokerId = crypto.randomUUID();
  const exnessBrokerId = crypto.randomUUID();

  const parentXmAccId = crypto.randomUUID();
  const parentExnessAccId = crypto.randomUUID();
  const childSameBrokerUnverifiedAccId = crypto.randomUUID();
  const childUntypedAccId = crypto.randomUUID();
  const childAdminAffixAccId = crypto.randomUUID();

  const parentXmToken = BridgeStore.generateSecureToken('ts_parent');
  const parentExnessToken = BridgeStore.generateSecureToken('ts_parent');
  const childSameUnverifiedToken = BridgeStore.generateSecureToken('ts_child');
  const childUntypedToken = BridgeStore.generateSecureToken('ts_child');
  const childAdminAffixToken = BridgeStore.generateSecureToken('ts_child');

  const nowIso = new Date().toISOString();

  const state: DbState = {
    profiles: [
      { id: adminId, email: 'admin@tradesync.local', full_name: 'Admin', role: 'admin', status: 'active' },
      { id: mentorId, email: 'mentor-xm@tradesync.local', full_name: 'XM Gold Mentor', role: 'mentor', status: 'active' },
      { id: mentorExnessId, email: 'mentor-ex@tradesync.local', full_name: 'Exness Gold Mentor', role: 'mentor', status: 'active' },
      { id: studentIcId, email: 'stu-ic@tradesync.local', full_name: 'IC Student', role: 'trader', status: 'active' },
      { id: studentExnessId, email: 'stu-ex@tradesync.local', full_name: 'Exness Student', role: 'trader', status: 'active' },
      { id: studentPepId, email: 'stu-pep@tradesync.local', full_name: 'Pepperstone Student', role: 'trader', status: 'active' },
      { id: studentSameBrokerUnverifiedId, email: 'stu-same@tradesync.local', full_name: 'XM Unverified', role: 'trader', status: 'active' },
      { id: studentUntypedId, email: 'stu-untyped@tradesync.local', full_name: 'Untyped Student', role: 'trader', status: 'active' },
      { id: studentAdminAffixId, email: 'stu-affix@tradesync.local', full_name: 'Affix Bypass Test', role: 'trader', status: 'active' },
    ],
    brokers: [
      { id: xmBrokerId, name: 'XM Global', slug: 'xm_global', server_prefixes: ['XMGlobal-MT5'], is_active: true },
      { id: icBrokerId, name: 'IC Markets', slug: 'ic_markets', server_prefixes: ['ICMarketsSC-Demo'], is_active: true },
      { id: pepBrokerId, name: 'Pepperstone', slug: 'pepperstone', server_prefixes: ['Pepperstone-Demo'], is_active: true },
      { id: exnessBrokerId, name: 'Exness', slug: 'exness', server_prefixes: ['Exness-MT5Trial'], is_active: true },
    ],
    broker_symbols: [
      // Notice is_verified=true on catalog metadata MUST NEVER mark mt5_accounts.symbol_verified=true at registration
      { id: crypto.randomUUID(), broker_id: xmBrokerId, symbol_code: 'GOLD', asset_class: 'Metals', base_currency: 'XAU', quote_currency: 'USD', is_active: true, is_verified: true },
      { id: crypto.randomUUID(), broker_id: icBrokerId, symbol_code: 'XAUUSD.a', asset_class: 'Metals', base_currency: 'XAU', quote_currency: 'USD', is_active: true, is_verified: true },
      { id: crypto.randomUUID(), broker_id: icBrokerId, symbol_code: 'XAUUSD', asset_class: 'Metals', base_currency: 'XAU', quote_currency: 'USD', is_active: true, is_verified: true },
      { id: crypto.randomUUID(), broker_id: pepBrokerId, symbol_code: 'XAUUSD.p', asset_class: 'Metals', base_currency: 'XAU', quote_currency: 'USD', is_active: true, is_verified: true },
      { id: crypto.randomUUID(), broker_id: exnessBrokerId, symbol_code: 'XAUUSDm', asset_class: 'Metals', base_currency: 'XAU', quote_currency: 'USD', is_active: true, is_verified: true },
    ],
    mt5_accounts: [
      {
        id: parentXmAccId,
        user_id: mentorId,
        account_role: 'parent',
        account_type: 'demo',
        account_number: '501001',
        broker_id: xmBrokerId,
        broker_name: 'XM Global',
        broker_server: 'XMGlobal-MT5 7',
        trading_symbol: 'GOLD',
        symbol_verified: true,
        balance: 50000,
        equity: 50000,
        verified_balance: 50000,
        verified_equity: 50000,
        balance_verified_at: nowIso,
        connection_status: 'connected',
        terminal_token_hash: BridgeStore.hashToken(parentXmToken),
      },
      {
        id: parentExnessAccId,
        user_id: mentorExnessId,
        account_role: 'parent',
        account_type: 'demo',
        account_number: '501002',
        broker_id: exnessBrokerId,
        broker_name: 'Exness',
        broker_server: 'Exness-MT5Trial6',
        trading_symbol: 'XAUUSDm',
        symbol_verified: true,
        balance: 50000,
        equity: 50000,
        verified_balance: 50000,
        verified_equity: 50000,
        balance_verified_at: nowIso,
        connection_status: 'connected',
        terminal_token_hash: BridgeStore.hashToken(parentExnessToken),
      },
      {
        // Same-broker XM child with GOLD registered, but symbol_verified=false (no EA symbolSpecs)
        id: childSameBrokerUnverifiedAccId,
        user_id: studentSameBrokerUnverifiedId,
        account_role: 'child',
        account_type: 'demo',
        account_number: '601004',
        broker_id: xmBrokerId,
        broker_name: 'XM Global',
        broker_server: 'XMGlobal-MT5 2',
        trading_symbol: 'GOLD',
        symbol_verified: false,
        balance: 10000,
        equity: 10000,
        verified_balance: 10000,
        verified_equity: 10000,
        balance_verified_at: nowIso,
        connection_status: 'connected',
        terminal_token_hash: BridgeStore.hashToken(childSameUnverifiedToken),
      },
      {
        // Untyped child without trading_symbol or EA specs -> must reject (zero legacy passthrough)
        id: childUntypedAccId,
        user_id: studentUntypedId,
        account_role: 'child',
        account_type: 'demo',
        account_number: '601005',
        broker_id: xmBrokerId,
        broker_name: 'XM Global',
        broker_server: 'XMGlobal-MT5 2',
        trading_symbol: null,
        symbol_verified: false,
        balance: 10000,
        equity: 10000,
        verified_balance: 10000,
        verified_equity: 10000,
        balance_verified_at: nowIso,
        connection_status: 'connected',
        terminal_token_hash: BridgeStore.hashToken(childUntypedToken),
      },
      {
        // Verified XAUUSD.a child where Admin also tried setting a mismatched suffix '.bypass'
        id: childAdminAffixAccId,
        user_id: studentAdminAffixId,
        account_role: 'child',
        account_type: 'demo',
        account_number: '601006',
        broker_id: icBrokerId,
        broker_name: 'IC Markets',
        broker_server: 'ICMarketsSC-Demo',
        trading_symbol: 'XAUUSD.a',
        symbol_verified: true,
        verified_symbol_specs: {
          'XAUUSD.a': { minLot: 0.01, maxLot: 50, lotStep: 0.01, verifiedAt: nowIso },
        },
        balance: 10000,
        equity: 10000,
        verified_balance: 10000,
        verified_equity: 10000,
        balance_verified_at: nowIso,
        connection_status: 'connected',
        terminal_token_hash: BridgeStore.hashToken(childAdminAffixToken),
      },
    ],
    mentor_assignments: [
      {
        id: crypto.randomUUID(),
        mentor_id: mentorId,
        trader_id: studentSameBrokerUnverifiedId,
        parent_account_id: parentXmAccId,
        child_account_id: childSameBrokerUnverifiedAccId,
        status: 'active',
        lot_mode: 'parent_lot',
        lot_multiplier: 1.0,
        fixed_lot: 0.1,
        sync_sl_tp: true,
        copy_pending_orders: false,
        symbol_prefix: '',
        symbol_suffix: '',
      },
      {
        id: crypto.randomUUID(),
        mentor_id: mentorId,
        trader_id: studentUntypedId,
        parent_account_id: parentXmAccId,
        child_account_id: childUntypedAccId,
        status: 'active',
        lot_mode: 'parent_lot',
        lot_multiplier: 1.0,
        fixed_lot: 0.1,
        sync_sl_tp: true,
        copy_pending_orders: false,
        symbol_prefix: '',
        symbol_suffix: '',
      },
      {
        id: crypto.randomUUID(),
        mentor_id: mentorId,
        trader_id: studentAdminAffixId,
        parent_account_id: parentXmAccId,
        child_account_id: childAdminAffixAccId,
        status: 'active',
        lot_mode: 'parent_lot',
        lot_multiplier: 1.0,
        fixed_lot: 0.1,
        sync_sl_tp: true,
        copy_pending_orders: false,
        symbol_prefix: '',
        symbol_suffix: '.bypass',
      },
    ],
    bridge_instructions: [],
    trade_mappings: [],
    bridge_sync_logs: [],
    trades: [],
    audit_logs: [],
    subscription_plans: [
      {
        id: 'plan_gold_100',
        code: 'gold_100',
        name: 'Gold 100',
        max_followers: 100,
        max_child_accounts: 100,
        is_active: true,
      },
    ],
    subscriptions: [
      {
        id: crypto.randomUUID(),
        user_id: mentorId,
        mentor_id: mentorId,
        plan_id: 'plan_gold_100',
        status: 'active',
        current_period_start: nowIso,
        current_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        user_id: mentorExnessId,
        mentor_id: mentorExnessId,
        plan_id: 'plan_gold_100',
        status: 'active',
        current_period_start: nowIso,
        current_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
      },
    ],
  };

  const mockDb = createMockSupabase(state);
  const app = createApiApp({
    supabaseUrlOverride: 'https://mock.supabase.co',
    serviceRoleKeyOverride: 'mock-service-role-key',
    serviceRoleClientOverride: mockDb as any,
    authUserResolverOverride: async (jwt: string) => {
      const map: Record<string, string> = {
        'jwt-admin': adminId,
        'jwt-mentor-xm': mentorId,
        'jwt-stu-ic': studentIcId,
        'jwt-stu-ex': studentExnessId,
        'jwt-stu-pep': studentPepId,
      };
      const uid = map[jwt];
      const prof = state.profiles.find((p) => p.id === uid);
      if (!prof) return { user: null, error: { message: 'Invalid test JWT' } };
      return { user: { id: prof.id, email: prof.email }, error: null };
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // -------------------------------------------------------------------------
    // 3. Account Registration Must Never Pre-Verify Without EA Evidence
    // -------------------------------------------------------------------------
    // 3a. Non-Gold / unsupported symbol rejected safely
    const badSymReg = await httpJson(baseUrl, 'POST', '/api/v1/bridge/accounts/register', {
      headers: { Authorization: 'Bearer jwt-stu-ic' },
      body: {
        accountRole: 'child',
        accountType: 'demo',
        accountNumber: '601099',
        brokerName: 'Custom Demo',
        brokerServer: 'Custom-Demo01',
        tradingSymbol: 'XAUEUR',
        balance: 5000,
      },
    });
    assert.strictEqual(badSymReg.status, 400);
    assert.strictEqual(badSymReg.json.code, 'UNSUPPORTED_GOLD_SYMBOL');

    // 3b. Registering IC Markets XAUUSD.a even when catalog is_verified=true -> account symbol_verified MUST start false!
    const regIcRes = await httpJson(baseUrl, 'POST', '/api/v1/bridge/accounts/register', {
      headers: { Authorization: 'Bearer jwt-stu-ic' },
      body: {
        accountRole: 'child',
        accountType: 'demo',
        accountNumber: '601001',
        brokerId: icBrokerId,
        brokerName: 'IC Markets',
        brokerServer: 'ICMarketsSC-Demo',
        tradingSymbol: 'XAUUSD.a',
        balance: 10000,
      },
    });
    assert.strictEqual(regIcRes.status, 200);
    const icAccId = regIcRes.json.account.id;
    const icToken = regIcRes.json.terminalToken;
    assert.strictEqual(
      state.mt5_accounts.find((a) => a.id === icAccId)?.symbol_verified,
      false,
      'symbol_verified must remain false at registration until EA heartbeat delivers symbolSpecs'
    );

    // 3c. Admin registering Exness XAUUSDm -> starts symbol_verified=false
    const regExRes = await httpJson(baseUrl, 'POST', '/api/v1/admin/accounts/register', {
      headers: { Authorization: 'Bearer jwt-admin' },
      body: {
        userId: studentExnessId,
        accountRole: 'child',
        accountType: 'demo',
        accountNumber: '601002',
        brokerId: exnessBrokerId,
        brokerName: 'Exness',
        brokerServer: 'Exness-MT5Trial6',
        tradingSymbol: 'XAUUSDm',
        parentAccountId: parentXmAccId,
        balance: 10000,
        lotSettings: { copyMode: 'parent_lot' },
      },
    });
    assert.strictEqual(regExRes.status, 200);
    const exAccId = regExRes.json.account.id;
    const exToken = regExRes.json.terminalToken;
    assert.strictEqual(state.mt5_accounts.find((a) => a.id === exAccId)?.symbol_verified, false);

    // 3d. Registering Pepperstone XAUUSD.p
    const regPepRes = await httpJson(baseUrl, 'POST', '/api/v1/admin/accounts/register', {
      headers: { Authorization: 'Bearer jwt-admin' },
      body: {
        userId: studentPepId,
        accountRole: 'child',
        accountType: 'demo',
        accountNumber: '601003',
        brokerId: pepBrokerId,
        brokerName: 'Pepperstone',
        brokerServer: 'Pepperstone-Demo01',
        tradingSymbol: 'XAUUSD.p',
        parentAccountId: parentXmAccId,
        balance: 10000,
        lotSettings: { copyMode: 'parent_lot' },
      },
    });
    assert.strictEqual(regPepRes.status, 200);
    const pepAccId = regPepRes.json.account.id;
    const pepToken = regPepRes.json.terminalToken;

    // 3e. Omitting tradingSymbol with brokerId defaults to XM's active 'GOLD' instead of hardcoding 'XAUUSD'
    const regXmDefaultRes = await httpJson(baseUrl, 'POST', '/api/v1/bridge/accounts/register', {
      headers: { Authorization: 'Bearer jwt-stu-ic' },
      body: {
        accountRole: 'child',
        accountType: 'demo',
        accountNumber: '601777',
        brokerId: xmBrokerId,
        brokerServer: 'XMGlobal-MT5 2',
        balance: 5000,
      },
    });
    assert.strictEqual(regXmDefaultRes.status, 200);
    assert.strictEqual(
      state.mt5_accounts.find((a) => a.account_number === '601777')?.trading_symbol,
      'GOLD'
    );
    console.log('[PASS] 2. Account registration initializes symbol_verified=false and defaults to broker catalog symbol.');

    // -------------------------------------------------------------------------
    // 4. Student Link, Affix Restriction Preservation & Exact Spec Validation
    // -------------------------------------------------------------------------
    // Student cannot set symbolSuffix / symbolPrefix on link or lot-settings
    const stuAffixJoin = await httpJson(baseUrl, 'POST', '/api/v1/bridge/assignments/join', {
      headers: { Authorization: 'Bearer jwt-stu-ic' },
      body: {
        inviteCodeOrMentorId: mentorId,
        childAccountId: icAccId,
        lotSettings: { copyMode: 'parent_lot', symbolSuffix: '.a' },
      },
    });
    assert.strictEqual(stuAffixJoin.status, 400);
    assert.strictEqual(stuAffixJoin.json.code, 'STUDENT_SYMBOL_AFFIX_FORBIDDEN');

    // Valid student join succeeds cleanly
    const stuOkJoin = await httpJson(baseUrl, 'POST', '/api/v1/bridge/assignments/join', {
      headers: { Authorization: 'Bearer jwt-stu-ic' },
      body: {
        inviteCodeOrMentorId: mentorId,
        childAccountId: icAccId,
        lotSettings: { copyMode: 'parent_lot' },
      },
    });
    assert.strictEqual(stuOkJoin.status, 200);
    const icAssignId = stuOkJoin.json.assignment.id;

    // Wrong EA heartbeat symbolSpecs ({ GOLD } sent for XAUUSD.a account) MUST NOT mark symbol_verified=true
    const icWrongHb = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': icToken, 'X-Account-Number': '601001' },
      body: {
        tradeMode: 'DEMO',
        balance: 10000,
        equity: 10000,
        pingMs: 18,
        symbolSpecs: { GOLD: { minLot: 0.01, maxLot: 100, lotStep: 0.01 } },
      },
    });
    assert.strictEqual(icWrongHb.status, 200);
    assert.strictEqual(icWrongHb.json.symbolVerified, false);
    assert.strictEqual(state.mt5_accounts.find((a) => a.id === icAccId)?.symbol_verified, false);

    // Fixed lot-settings check MUST reject when verified_symbol_specs only contains GOLD (never fall back from XAUUSD.a!)
    const icMismatchLotCheck = await httpJson(baseUrl, 'POST', `/api/v1/bridge/assignments/${icAssignId}/lot-settings`, {
      headers: { Authorization: 'Bearer jwt-stu-ic' },
      body: { copyMode: 'fixed', fixedLot: 0.2 },
    });
    assert.strictEqual(icMismatchLotCheck.status, 400);
    assert.strictEqual(icMismatchLotCheck.json.code, 'GOLD_SYMBOL_SPECS_MISSING');

    // Non-DEMO heartbeat still blocked (403) and leaves symbol_verified=false
    const realHbBlock = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': icToken },
      body: {
        tradeMode: 'REAL',
        balance: 10000,
        symbolSpecs: { 'XAUUSD.a': { minLot: 0.01, maxLot: 50, lotStep: 0.01 } },
      },
    });
    assert.strictEqual(realHbBlock.status, 403);
    assert.strictEqual(realHbBlock.json.code, 'DEMO_ONLY_SAFETY_BLOCK');

    // Authentic DEMO EA heartbeats reporting exact broker symbolSpecs verify their registered trading_symbols
    const icValidHb = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': icToken },
      body: {
        tradeMode: 'DEMO',
        balance: 10000,
        equity: 10000,
        pingMs: 12,
        symbolSpecs: { 'XAUUSD.a': { minLot: 0.01, maxLot: 50, lotStep: 0.01 } },
      },
    });
    assert.strictEqual(icValidHb.status, 200);
    assert.strictEqual(icValidHb.json.symbolVerified, true);
    assert.strictEqual(state.mt5_accounts.find((a) => a.id === icAccId)?.symbol_verified, true);

    // Exness child sends exact XAUUSDm specs
    const exValidHb = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': exToken },
      body: {
        tradeMode: 'DEMO',
        balance: 10000,
        equity: 10000,
        pingMs: 14,
        symbolSpecs: { XAUUSDm: { minLot: 0.01, maxLot: 100, lotStep: 0.01 } },
      },
    });
    assert.strictEqual(exValidHb.status, 200);
    assert.strictEqual(exValidHb.json.symbolVerified, true);

    // Pepperstone child sends exact XAUUSD.p specs with coarse step 0.1 and minLot 0.1
    const pepValidHb = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': pepToken },
      body: {
        tradeMode: 'DEMO',
        balance: 10000,
        equity: 10000,
        pingMs: 16,
        symbolSpecs: { 'XAUUSD.p': { minLot: 0.1, maxLot: 20, lotStep: 0.1 } },
      },
    });
    assert.strictEqual(pepValidHb.status, 200);
    assert.strictEqual(pepValidHb.json.symbolVerified, true);

    // Fixed lot validation now uses XAUUSD.a specs accurately (0.25 valid on 0.01 step; restore parent_lot afterwards)
    const icValidLot = await httpJson(baseUrl, 'POST', `/api/v1/bridge/assignments/${icAssignId}/lot-settings`, {
      headers: { Authorization: 'Bearer jwt-stu-ic' },
      body: { copyMode: 'fixed', fixedLot: 0.25 },
    });
    assert.strictEqual(icValidLot.status, 200);
    await httpJson(baseUrl, 'POST', `/api/v1/bridge/assignments/${icAssignId}/lot-settings`, {
      headers: { Authorization: 'Bearer jwt-stu-ic' },
      body: { copyMode: 'parent_lot' },
    });
    console.log('[PASS] 3. Heartbeat symbolSpecs promotion, student affix prohibition, demo guard, & exact spec validation verified.');

    // -------------------------------------------------------------------------
    // 5. Cross-Broker Trade Open: GOLD -> XAUUSD.a, XAUUSDm, XAUUSD.p
    //    AND Strict Rejections for Same-Broker Unverified, Untyped, & Affix Bypass
    // -------------------------------------------------------------------------
    state.bridge_sync_logs = [];
    const parentTicket1 = '910001';
    const openRes = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-open', {
      headers: { 'X-Terminal-Token': parentXmToken },
      body: {
        ticket: parentTicket1,
        symbol: 'GOLD',
        type: 'BUY',
        lots: 0.4,
        openPrice: 2725.5,
        sl: 2710.0,
        tp: 2750.0,
      },
    });
    assert.strictEqual(openRes.status, 200);
    assert.strictEqual(openRes.json.childInstructionsQueued, 3, 'Only the 3 EA-verified children should queue OPEN');

    const instByChild = new Map<string, any>(
      openRes.json.instructions.map((i: any) => [i.childAccountId, i])
    );
    assert.strictEqual(instByChild.get(icAccId)?.symbol, 'XAUUSD.a');
    assert.strictEqual(instByChild.get(exAccId)?.symbol, 'XAUUSDm');
    assert.strictEqual(instByChild.get(pepAccId)?.symbol, 'XAUUSD.p');
    assert.strictEqual(instByChild.has(childSameBrokerUnverifiedAccId), false, 'Same-broker unverified GOLD must NOT pass through');
    assert.strictEqual(instByChild.has(childUntypedAccId), false, 'Untyped child must NOT blindly copy GOLD');
    assert.strictEqual(instByChild.has(childAdminAffixAccId), false, 'Admin suffix .bypass must NEVER bypass EA verification');

    assert.ok(state.bridge_sync_logs.some((l) => l.event_type === 'UNVERIFIED_GOLD_SYMBOL'));
    assert.ok(state.bridge_sync_logs.some((l) => l.event_type === 'GOLD_CHILD_SYMBOL_UNCONFIGURED'));
    assert.ok(state.bridge_sync_logs.some((l) => l.event_type === 'GOLD_SYMBOL_AFFIX_MISMATCH'));

    // Verify trade_mappings stored exact child broker symbols
    assert.strictEqual(state.trade_mappings.find((m) => m.child_account_id === icAccId)?.symbol, 'XAUUSD.a');
    assert.strictEqual(state.trade_mappings.find((m) => m.child_account_id === exAccId)?.symbol, 'XAUUSDm');
    assert.strictEqual(state.trade_mappings.find((m) => m.child_account_id === pepAccId)?.symbol, 'XAUUSD.p');
    console.log('[PASS] 4. Cross-broker OPEN translated GOLD -> XAUUSD.a/XAUUSDm/XAUUSD.p and safely rejected unverified/affix-bypass targets.');

    // Simulate child ACK EXECUTED for all 3
    for (const [accId, token, ticketStr] of [
      [icAccId, icToken, '810001'],
      [exAccId, exToken, '810002'],
      [pepAccId, pepToken, '810003'],
    ] as const) {
      const poll = await httpJson(baseUrl, 'GET', '/api/v1/bridge/instructions/pending', {
        headers: { 'X-Terminal-Token': token },
      });
      assert.strictEqual(poll.json.count, 1);
      await httpJson(baseUrl, 'POST', '/api/v1/bridge/instructions/ack', {
        headers: { 'X-Terminal-Token': token },
        body: {
          instructionId: poll.json.instructions[0].instructionId,
          status: 'EXECUTED',
          childTicket: ticketStr,
          fillPrice: 2725.6,
          executedLots: 0.4,
        },
      });
    }

    // -------------------------------------------------------------------------
    // 6. Partial Close Consistency + Child Broker Step Enforcement
    //    Closing 0.05 of 0.40 parent lots (12.5%):
    //    - IC Markets XAUUSD.a (minLot 0.01, step 0.01): 0.40 * 0.125 = 0.05 -> QUEUED on XAUUSD.a
    //    - Exness XAUUSDm (minLot 0.01, step 0.01): 0.40 * 0.125 = 0.05 -> QUEUED on XAUUSDm
    //    - Pepperstone XAUUSD.p (minLot 0.10, step 0.10): 0.05 < minLot 0.10 -> REJECTED cleanly!
    // -------------------------------------------------------------------------
    const partialRes = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-close', {
      headers: { 'X-Terminal-Token': parentXmToken },
      body: {
        ticket: parentTicket1,
        closeType: 'PARTIAL',
        closedLots: 0.05,
        remainingLots: 0.35,
        totalLots: 0.4,
        dealTicket: '7701',
      },
    });
    assert.strictEqual(partialRes.status, 200);
    assert.strictEqual(partialRes.json.closeInstructionsQueued, 2);
    const partialByChild = new Map<string, any>(
      partialRes.json.instructions.map((i: any) => [i.childAccountId, i])
    );
    assert.strictEqual(partialByChild.get(icAccId)?.symbol, 'XAUUSD.a');
    assert.strictEqual(partialByChild.get(icAccId)?.lots, 0.05);
    assert.strictEqual(partialByChild.get(exAccId)?.symbol, 'XAUUSDm');
    assert.strictEqual(partialByChild.get(exAccId)?.lots, 0.05);
    assert.strictEqual(
      partialRes.json.rejectedChildren.some((r: any) => r.childAccountId === pepAccId),
      true,
      'Pepperstone XAUUSD.p partial close below minLot 0.10 must reject without silent bump'
    );

    // -------------------------------------------------------------------------
    // 7. Three-Way Disagreement Protection on MODIFY & Full CLOSE
    //    Simulate drift: Exness trading_symbol changes to XAUUSD.pro (disagrees with XAUUSDm mapping),
    //    and Pepperstone symbol_verified is revoked to false.
    //    Only IC Markets (3-way match on XAUUSD.a) may execute MODIFY and full CLOSE!
    // -------------------------------------------------------------------------
    state.mt5_accounts.find((a) => a.id === exAccId)!.trading_symbol = 'XAUUSD.pro';
    state.mt5_accounts.find((a) => a.id === pepAccId)!.symbol_verified = false;
    state.bridge_sync_logs = [];

    const modRes = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-modify', {
      headers: { 'X-Terminal-Token': parentXmToken },
      body: { ticket: parentTicket1, sl: 2718.0, tp: 2760.0 },
    });
    assert.strictEqual(modRes.status, 200);
    assert.strictEqual(modRes.json.modifiedCount, 1);
    assert.strictEqual(modRes.json.rejectedChildren.length, 2);
    const modIcInst = state.bridge_instructions.find(
      (i) => i.action === 'MODIFY' && i.child_account_id === icAccId && i.parent_ticket === parentTicket1
    );
    assert.strictEqual(modIcInst?.symbol, 'XAUUSD.a');
    assert.ok(state.bridge_sync_logs.some((l) => l.event_type === 'GOLD_MAPPING_SYMBOL_MISMATCH'));
    assert.ok(state.bridge_sync_logs.some((l) => l.event_type === 'UNVERIFIED_GOLD_SYMBOL'));

    const fullCloseRes = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-close', {
      headers: { 'X-Terminal-Token': parentXmToken },
      body: { ticket: parentTicket1, closeType: 'FULL', closePrice: 2745.0 },
    });
    assert.strictEqual(fullCloseRes.status, 200);
    assert.strictEqual(fullCloseRes.json.closeInstructionsQueued, 1);
    assert.strictEqual(fullCloseRes.json.instructions[0].childAccountId, icAccId);
    assert.strictEqual(fullCloseRes.json.instructions[0].symbol, 'XAUUSD.a');
    assert.strictEqual(fullCloseRes.json.rejectedChildren.length, 2);
    console.log('[PASS] 5. Partial CLOSE, SL/TP MODIFY, and Full CLOSE use identical resolved child symbols and fail closed on disagreement.');

    // -------------------------------------------------------------------------
    // 8. Reverse Broker Combination: Exness Parent (XAUUSDm) -> XM Global Child (GOLD)
    //    AND Standard XAUUSD Child + Non-Gold Parent Mismatch Guard
    // -------------------------------------------------------------------------
    const xmChildRes = await httpJson(baseUrl, 'POST', '/api/v1/admin/accounts/register', {
      headers: { Authorization: 'Bearer jwt-admin' },
      body: {
        userId: studentExnessId,
        accountRole: 'child',
        accountType: 'demo',
        accountNumber: '609001',
        brokerId: xmBrokerId,
        brokerName: 'XM Global',
        brokerServer: 'XMGlobal-MT5 2',
        tradingSymbol: 'GOLD',
        parentAccountId: parentExnessAccId,
        balance: 10000,
        lotSettings: { copyMode: 'parent_lot' },
      },
    });
    assert.strictEqual(xmChildRes.status, 200);
    const xmChildAccId = xmChildRes.json.account.id;
    const xmChildToken = xmChildRes.json.terminalToken;

    await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': xmChildToken },
      body: {
        tradeMode: 'DEMO',
        balance: 10000,
        equity: 10000,
        pingMs: 11,
        symbolSpecs: { GOLD: { minLot: 0.01, maxLot: 100, lotStep: 0.01 } },
      },
    });

    const exToXmOpen = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-open', {
      headers: { 'X-Terminal-Token': parentExnessToken },
      body: { ticket: '920001', symbol: 'XAUUSDm', type: 'SELL', lots: 0.2, openPrice: 2730.0 },
    });
    assert.strictEqual(exToXmOpen.status, 200);
    assert.strictEqual(exToXmOpen.json.childInstructionsQueued, 1);
    assert.strictEqual(exToXmOpen.json.instructions[0].symbol, 'GOLD');

    // Cross-asset mismatch (parent broadcasts EURUSD onto GOLD-registered child) must reject safely
    const crossAssetOpen = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-open', {
      headers: { 'X-Terminal-Token': parentExnessToken },
      body: { ticket: '920002', symbol: 'EURUSD', type: 'BUY', lots: 0.2, openPrice: 1.09 },
    });
    assert.strictEqual(crossAssetOpen.status, 200);
    assert.strictEqual(crossAssetOpen.json.childInstructionsQueued, 0);
    assert.ok(state.bridge_sync_logs.some((l) => l.event_type === 'GOLD_SYMBOL_MISMATCH' && l.ticket === '920002'));
    console.log('[PASS] 6. Reverse Exness (XAUUSDm) -> XM (GOLD) copy & cross-asset mismatch rejection verified.');

    // -------------------------------------------------------------------------
    // 9. Edge-Case Fix 1: Omitted symbolSpecs vs Explicit Empty symbolSpecs: {}
    // -------------------------------------------------------------------------
    // 9a. Unrelated heartbeat omitting symbolSpecs MUST NOT invalidate verification
    const omittedSpecsHb = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': xmChildToken },
      body: { tradeMode: 'DEMO', balance: 10050, equity: 10050, pingMs: 10 },
    });
    assert.strictEqual(omittedSpecsHb.status, 200);
    assert.strictEqual(omittedSpecsHb.json.symbolVerified, true);
    assert.strictEqual(state.mt5_accounts.find((a) => a.id === xmChildAccId)?.symbol_verified, true);
    assert.ok(state.mt5_accounts.find((a) => a.id === xmChildAccId)?.verified_symbol_specs?.GOLD);

    // 9b. Explicit empty symbolSpecs: {} MUST clear symbol_verified & verified_symbol_specs and log event
    state.bridge_sync_logs = [];
    const emptySpecsHb = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': xmChildToken },
      body: { tradeMode: 'DEMO', balance: 10050, equity: 10050, pingMs: 10, symbolSpecs: {} },
    });
    assert.strictEqual(emptySpecsHb.status, 200);
    assert.strictEqual(emptySpecsHb.json.symbolVerified, false);
    assert.strictEqual(emptySpecsHb.json.symbolVerifiedAt, null);
    assert.strictEqual(state.mt5_accounts.find((a) => a.id === xmChildAccId)?.symbol_verified, false);
    assert.strictEqual(state.mt5_accounts.find((a) => a.id === xmChildAccId)?.verified_symbol_specs, null);
    assert.ok(
      state.bridge_sync_logs.some((l) => l.event_type === 'GOLD_SYMBOL_VERIFICATION_INVALIDATED'),
      'Expected GOLD_SYMBOL_VERIFICATION_INVALIDATED sync log when empty symbolSpecs clears prior verification'
    );

    const afterEmptyOpen = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-open', {
      headers: { 'X-Terminal-Token': parentExnessToken },
      body: { ticket: '920003', symbol: 'XAUUSDm', type: 'BUY', lots: 0.2, openPrice: 2732.0 },
    });
    assert.strictEqual(afterEmptyOpen.status, 200);
    assert.strictEqual(afterEmptyOpen.json.childInstructionsQueued, 0);
    assert.ok(state.bridge_sync_logs.some((l) => l.event_type === 'UNVERIFIED_GOLD_SYMBOL' && l.ticket === '920003'));

    // Restore XM child verification via fresh EA heartbeat
    const restoreXmHb = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': xmChildToken },
      body: {
        tradeMode: 'DEMO',
        balance: 10050,
        equity: 10050,
        symbolSpecs: { GOLD: { minLot: 0.01, maxLot: 100, lotStep: 0.01 } },
      },
    });
    assert.strictEqual(restoreXmHb.status, 200);
    assert.strictEqual(restoreXmHb.json.symbolVerified, true);
    assert.ok(restoreXmHb.json.symbolVerifiedAt);
    console.log('[PASS] 7. Empty symbolSpecs invalidation vs omitted-field preservation verified.');

    // -------------------------------------------------------------------------
    // 10. Edge-Case Fix 2: Independent Symbol Verification Freshness
    //     Fresh balance_verified_at MUST NOT mask stale symbolSpecs.verifiedAt!
    // -------------------------------------------------------------------------
    const staleSpecIso = new Date(Date.now() - SYMBOL_VERIFICATION_FRESHNESS_MS - 30_000).toISOString();
    const xmAccRow = state.mt5_accounts.find((a) => a.id === xmChildAccId)!;
    xmAccRow.balance_verified_at = new Date().toISOString();
    xmAccRow.verified_symbol_specs = {
      GOLD: { minLot: 0.01, maxLot: 100, lotStep: 0.01, verifiedAt: staleSpecIso },
    };

    // Omitted-symbolSpecs heartbeat while Gold verifiedAt is stale reports symbolVerified=false
    const staleHbCheck = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': xmChildToken },
      body: { tradeMode: 'DEMO', balance: 10050, equity: 10050 },
    });
    assert.strictEqual(staleHbCheck.status, 200);
    assert.strictEqual(staleHbCheck.json.symbolVerified, false);

    // OPEN, MODIFY, Partial CLOSE, and Full CLOSE must all reject stale symbol verification with STALE_GOLD_SYMBOL_VERIFICATION
    state.bridge_sync_logs = [];
    const staleOpen = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-open', {
      headers: { 'X-Terminal-Token': parentExnessToken },
      body: { ticket: '920004', symbol: 'XAUUSDm', type: 'BUY', lots: 0.2, openPrice: 2733.0 },
    });
    assert.strictEqual(staleOpen.status, 200);
    assert.strictEqual(staleOpen.json.childInstructionsQueued, 0);
    assert.ok(
      state.bridge_sync_logs.some((l) => l.event_type === 'STALE_GOLD_SYMBOL_VERIFICATION' && l.ticket === '920004')
    );

    const staleMod = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-modify', {
      headers: { 'X-Terminal-Token': parentExnessToken },
      body: { ticket: '920001', sl: 2740.0, tp: 2710.0 },
    });
    assert.strictEqual(staleMod.status, 200);
    assert.strictEqual(staleMod.json.modifiedCount, 0);
    assert.strictEqual(staleMod.json.rejectedChildren.length, 1);

    const stalePartial = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-close', {
      headers: { 'X-Terminal-Token': parentExnessToken },
      body: { ticket: '920001', closeType: 'PARTIAL', closedLots: 0.05, remainingLots: 0.15, totalLots: 0.2 },
    });
    assert.strictEqual(stalePartial.status, 200);
    assert.strictEqual(stalePartial.json.closeInstructionsQueued, 0);
    assert.strictEqual(stalePartial.json.rejectedChildren.length, 1);

    const staleFull = await httpJson(baseUrl, 'POST', '/api/v1/bridge/events/trade-close', {
      headers: { 'X-Terminal-Token': parentExnessToken },
      body: { ticket: '920001', closeType: 'FULL', closePrice: 2720.0 },
    });
    assert.strictEqual(staleFull.status, 200);
    assert.strictEqual(staleFull.json.closeInstructionsQueued, 0);
    assert.strictEqual(staleFull.json.rejectedChildren.length, 1);
    assert.ok(
      state.bridge_sync_logs.filter((l) => l.event_type === 'STALE_GOLD_SYMBOL_VERIFICATION' && l.ticket === '920001').length >= 3
    );
    console.log('[PASS] 8. Independent symbol verification freshness enforced across OPEN/MODIFY/CLOSE and heartbeat.');

    // -------------------------------------------------------------------------
    // 11. Edge-Case Fix 3: Fixed-Lot Pre-Validation Pending vs Verified Distinction
    // -------------------------------------------------------------------------
    // 11a. Unconnected child without EA specs (pending_verification): safe setup allowed, NEVER marked verified
    const unconnReg = await httpJson(baseUrl, 'POST', '/api/v1/bridge/accounts/register', {
      headers: { Authorization: 'Bearer jwt-stu-pep' },
      body: {
        accountRole: 'child',
        accountType: 'demo',
        accountNumber: '609055',
        brokerId: pepBrokerId,
        brokerName: 'Pepperstone',
        brokerServer: 'Pepperstone-Demo02',
        tradingSymbol: 'XAUUSD.p',
        balance: 5000,
      },
    });
    assert.strictEqual(unconnReg.status, 200);
    const unconnPepId = unconnReg.json.account.id;
    const unconnPepToken = unconnReg.json.terminalToken;

    const pendingAdminAssign = await httpJson(baseUrl, 'POST', '/api/v1/admin/assignments', {
      headers: { Authorization: 'Bearer jwt-admin' },
      body: {
        mentorId,
        traderId: studentPepId,
        parentAccountId: parentXmAccId,
        childAccountId: unconnPepId,
        replaceExisting: true,
        lotSettings: { copyMode: 'fixed', fixedLot: 0.25 },
      },
    });
    assert.strictEqual(pendingAdminAssign.status, 200, 'Safe pre-EA assignment setup must not be blocked');
    assert.strictEqual(pendingAdminAssign.json.lotValidation?.status, 'pending_verification');
    assert.strictEqual(pendingAdminAssign.json.lotValidation?.verified, false);
    assert.strictEqual(pendingAdminAssign.json.lotValidation?.verifiedBrokerLimits, undefined);

    // 11b. Student lot-settings check while pending verification also reports pending_verification (verified=false)
    const unconnAssignId = pendingAdminAssign.json.assignmentId;
    const pendingStudentLot = await httpJson(baseUrl, 'POST', `/api/v1/bridge/assignments/${unconnAssignId}/lot-settings`, {
      headers: { Authorization: 'Bearer jwt-stu-pep' },
      body: { copyMode: 'fixed', fixedLot: 0.25 },
    });
    assert.strictEqual(pendingStudentLot.status, 200);
    assert.strictEqual(pendingStudentLot.json.lotValidation?.status, 'pending_verification');
    assert.strictEqual(pendingStudentLot.json.lotValidation?.verified, false);
    assert.strictEqual(pendingStudentLot.json.lotValidation?.verifiedBrokerLimits, undefined);

    // 11c. Once EA sends XAUUSD.p specs (minLot=0.1, step=0.1), BOTH Admin & Student validation enforce broker limits
    const pepFreshHb = await httpJson(baseUrl, 'POST', '/api/v1/bridge/heartbeat', {
      headers: { 'X-Terminal-Token': unconnPepToken },
      body: {
        tradeMode: 'DEMO',
        balance: 5000,
        equity: 5000,
        symbolSpecs: { 'XAUUSD.p': { minLot: 0.1, maxLot: 20, lotStep: 0.1 } },
      },
    });
    assert.strictEqual(pepFreshHb.status, 200);
    assert.strictEqual(pepFreshHb.json.symbolVerified, true);

    const adminBelowMin = await httpJson(baseUrl, 'POST', '/api/v1/admin/assignments', {
      headers: { Authorization: 'Bearer jwt-admin' },
      body: {
        mentorId,
        traderId: studentPepId,
        parentAccountId: parentXmAccId,
        childAccountId: unconnPepId,
        replaceExisting: true,
        lotSettings: { copyMode: 'fixed', fixedLot: 0.05 },
      },
    });
    assert.strictEqual(adminBelowMin.status, 400);
    assert.strictEqual(adminBelowMin.json.code, 'BROKER_VOLUME_BELOW_MIN');

    const adminStepMismatch = await httpJson(baseUrl, 'POST', '/api/v1/admin/assignments', {
      headers: { Authorization: 'Bearer jwt-admin' },
      body: {
        mentorId,
        traderId: studentPepId,
        parentAccountId: parentXmAccId,
        childAccountId: unconnPepId,
        replaceExisting: true,
        lotSettings: { copyMode: 'fixed', fixedLot: 0.25 },
      },
    });
    assert.strictEqual(adminStepMismatch.status, 400);
    assert.strictEqual(adminStepMismatch.json.code, 'BROKER_VOLUME_STEP_MISMATCH');

    const adminValidFixed = await httpJson(baseUrl, 'POST', '/api/v1/admin/assignments', {
      headers: { Authorization: 'Bearer jwt-admin' },
      body: {
        mentorId,
        traderId: studentPepId,
        parentAccountId: parentXmAccId,
        childAccountId: unconnPepId,
        replaceExisting: true,
        lotSettings: { copyMode: 'fixed', fixedLot: 0.2 },
      },
    });
    assert.strictEqual(adminValidFixed.status, 200);
    assert.strictEqual(adminValidFixed.json.lotValidation?.status, 'verified');
    assert.strictEqual(adminValidFixed.json.lotValidation?.verified, true);
    assert.deepStrictEqual(adminValidFixed.json.lotValidation?.verifiedBrokerLimits, {
      minLot: 0.1,
      maxLot: 20,
      lotStep: 0.1,
    });

    // Student lot-settings after EA verification also enforces & confirms verified limits
    const studentStepBad = await httpJson(baseUrl, 'POST', `/api/v1/bridge/assignments/${unconnAssignId}/lot-settings`, {
      headers: { Authorization: 'Bearer jwt-stu-pep' },
      body: { copyMode: 'fixed', fixedLot: 0.25 },
    });
    assert.strictEqual(studentStepBad.status, 400);
    assert.strictEqual(studentStepBad.json.code, 'BROKER_VOLUME_STEP_MISMATCH');

    const studentVerifiedOk = await httpJson(baseUrl, 'POST', `/api/v1/bridge/assignments/${unconnAssignId}/lot-settings`, {
      headers: { Authorization: 'Bearer jwt-stu-pep' },
      body: { copyMode: 'fixed', fixedLot: 0.3 },
    });
    assert.strictEqual(studentVerifiedOk.status, 200);
    assert.strictEqual(studentVerifiedOk.json.lotValidation?.status, 'verified');
    assert.strictEqual(studentVerifiedOk.json.lotValidation?.verified, true);
    console.log('[PASS] 9. Fixed-lot pending vs verified pre-validation enforced on student & admin routes.');

    console.log('\nALL CROSS-BROKER GOLD SYMBOL RESOLUTION TESTS PASSED.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
