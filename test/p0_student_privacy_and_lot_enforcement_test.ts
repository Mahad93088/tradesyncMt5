import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/apiApp.js';
import { BridgeStore } from '../src/server/bridgeStore.js';
import {
  buildCloudNotifications,
  buildCloudTrades,
  mapAssignmentsToLinks,
  mapDbTradeToTrade,
  sanitizeTradeComment,
} from '../src/context/cloudStateUtils.js';
import {
  createInitialAppState,
  createDemoSimulationActions,
} from '../src/context/AppContext.js';
import {
  INITIAL_USERS,
  INITIAL_MT5_ACCOUNTS,
  INITIAL_MENTOR_PROFILES,
  INITIAL_PLANS,
  INITIAL_SUBSCRIPTIONS,
  INITIAL_PARENT_CHILD_LINKS,
  INITIAL_OPEN_TRADES,
  INITIAL_TRADE_MAPPINGS,
  INITIAL_SYNC_LOGS,
  INITIAL_SYSTEM_HEALTH,
  INITIAL_NOTIFICATIONS,
} from '../src/data/mockData.js';
import { STANDARD_DEMO_ACCOUNTS, mt5AdminService } from '../src/services/mt5AdminService.js';
import { supabaseDataService } from '../src/services/supabaseDataService.js';
import { sanitizeAssignmentForStudent, sanitizeTradeRowForStudent } from '../src/server/studentPrivacy.js';

interface DbState {
  profiles: Record<string, any>[];
  mt5_accounts: Record<string, any>[];
  mentor_assignments: Record<string, any>[];
  mentor_trader_invitations: Record<string, any>[];
  subscription_plans: Record<string, any>[];
  subscriptions: Record<string, any>[];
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
      async getUser(jwt: string) {
        if (jwt === 'jwt-admin') return { data: { user: { id: state.profiles[0].id, email: state.profiles[0].email } }, error: null };
        if (jwt === 'jwt-mentor') return { data: { user: { id: state.profiles[1].id, email: state.profiles[1].email } }, error: null };
        if (jwt === 'jwt-trader') return { data: { user: { id: state.profiles[2].id, email: state.profiles[2].email } }, error: null };
        if (jwt === 'jwt-other') return { data: { user: { id: state.profiles[3].id, email: state.profiles[3].email } }, error: null };
        return { data: { user: null }, error: { message: 'Invalid JWT' } };
      },
    },
  };
}

async function runTests() {
  console.log('=== P0 Student Privacy, Lot-Settings Enforcement & Registration UI Tests ===');

  const adminId = crypto.randomUUID();
  const mentorId = crypto.randomUUID();
  const unnamedMentorId = crypto.randomUUID();
  const traderId = crypto.randomUUID();
  const otherTraderId = crypto.randomUUID();

  const parentAccId = crypto.randomUUID();
  const unnamedParentAccId = crypto.randomUUID();
  const childAccId = crypto.randomUUID();
  const otherChildAccId = crypto.randomUUID();
  const assignId = crypto.randomUUID();
  const otherAssignId = crypto.randomUUID();
  const inviteId = crypto.randomUUID();
  const unnamedInviteId = crypto.randomUUID();
  const planId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const state: DbState = {
    profiles: [
      { id: adminId, email: 'admin@tradesync.local', full_name: 'Admin', role: 'admin', status: 'active' },
      { id: mentorId, email: 'mentor-secret@tradesync.local', full_name: 'Gold Master Mentor', role: 'mentor', status: 'active' },
      { id: traderId, email: 'student1@tradesync.local', full_name: 'Student One', role: 'trader', status: 'active' },
      { id: otherTraderId, email: 'student2@tradesync.local', full_name: 'Student Two', role: 'trader', status: 'active' },
      { id: unnamedMentorId, email: 'unnamed-mentor-secret@tradesync.local', full_name: '', role: 'mentor', status: 'active' },
    ],
    mt5_accounts: [
      {
        id: parentAccId,
        user_id: mentorId,
        account_number: '99001122',
        broker_name: 'XM Global',
        broker_server: 'XMGlobal-MT5 7',
        account_role: 'parent',
        account_type: 'demo',
        balance: 100000,
        equity: 101500,
        margin: 0,
        free_margin: 101500,
        currency: 'USD',
        leverage: 500,
        connection_status: 'connected',
        last_sync: new Date().toISOString(),
        auto_trading_enabled: true,
      },
      {
        id: childAccId,
        user_id: traderId,
        account_number: '77001122',
        broker_name: 'IC Markets',
        broker_server: 'ICMarketsSC-Demo',
        account_role: 'child',
        account_type: 'demo',
        trading_symbol: 'XAUUSD',
        balance: 5000,
        equity: 5120,
        verified_balance: 5000,
        verified_equity: 5120,
        verified_symbol_specs: {
          XAUUSD: { minLot: 0.1, maxLot: 5.0, lotStep: 0.1 },
        },
        margin: 250,
        free_margin: 4870,
        currency: 'USD',
        leverage: 200,
        connection_status: 'connected',
        last_sync: new Date().toISOString(),
        auto_trading_enabled: true,
      },
      {
        id: otherChildAccId,
        user_id: otherTraderId,
        account_number: '77009999',
        broker_name: 'XM Global',
        broker_server: 'XMGlobal-MT5 2',
        account_role: 'child',
        account_type: 'demo',
        trading_symbol: 'GOLD',
        balance: 2500,
        equity: 2500,
        margin: 0,
        free_margin: 2500,
        currency: 'USD',
        leverage: 100,
        connection_status: 'connected',
        last_sync: nowIso,
        auto_trading_enabled: true,
      },
      {
        id: unnamedParentAccId,
        user_id: unnamedMentorId,
        account_number: '99008877',
        broker_name: 'Pepperstone',
        broker_server: 'Pepperstone-Demo',
        account_role: 'parent',
        account_type: 'demo',
        balance: 50000,
        equity: 50000,
        margin: 0,
        free_margin: 50000,
        currency: 'USD',
        leverage: 500,
        connection_status: 'connected',
        last_sync: nowIso,
        auto_trading_enabled: true,
      },
    ],
    mentor_assignments: [
      {
        id: assignId,
        mentor_id: mentorId,
        trader_id: traderId,
        parent_account_id: parentAccId,
        child_account_id: childAccId,
        status: 'active',
        lot_mode: 'parent_lot',
        lot_multiplier: 1.0,
        fixed_lot: 0.2,
        risk_percent: 1.0,
        max_lot_cap: 50.0,
        min_lot_clamp: 0.01,
        slippage_max_pips: 3.0,
        max_drawdown_percent: 20.0,
        sync_sl_tp: true,
        copy_pending_orders: false,
        symbol_prefix: '',
        symbol_suffix: '',
        suspended_by: adminId,
        assigned_at: nowIso,
      },
      {
        id: otherAssignId,
        mentor_id: mentorId,
        trader_id: otherTraderId,
        parent_account_id: parentAccId,
        child_account_id: otherChildAccId,
        status: 'paused',
        lot_mode: 'parent_lot',
        lot_multiplier: 1.0,
        fixed_lot: 0.1,
        risk_percent: 1.0,
        max_lot_cap: 50.0,
        min_lot_clamp: 0.01,
        slippage_max_pips: 3.0,
        max_drawdown_percent: 20.0,
        sync_sl_tp: true,
        copy_pending_orders: false,
        symbol_prefix: '',
        symbol_suffix: '',
        assigned_at: nowIso,
      },
    ],
    mentor_trader_invitations: [
      {
        id: inviteId,
        mentor_id: mentorId,
        trader_id: traderId,
        invited_email: 'student1@tradesync.local',
        direction: 'mentor_to_trader',
        status: 'pending',
        message: 'Join my gold demo desk',
        created_at: nowIso,
      },
      {
        id: unnamedInviteId,
        mentor_id: unnamedMentorId,
        trader_id: otherTraderId,
        invited_email: 'student2@tradesync.local',
        direction: 'mentor_to_trader',
        status: 'pending',
        message: 'Join unnamed mentor',
        created_at: nowIso,
      },
    ],
    subscription_plans: [
      {
        id: planId,
        code: 'silver',
        name: 'Silver',
        max_followers: 50,
        max_child_accounts: 50,
        is_active: true,
      },
    ],
    subscriptions: [
      {
        id: crypto.randomUUID(),
        user_id: mentorId,
        mentor_id: mentorId,
        plan_id: planId,
        status: 'active',
        current_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        user_id: unnamedMentorId,
        mentor_id: unnamedMentorId,
        plan_id: planId,
        status: 'active',
        current_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
        created_at: nowIso,
      },
    ],
    bridge_instructions: [
      {
        id: 'inst-s1-open',
        idempotency_key: '88112233_' + childAccId + '_OPEN',
        action: 'OPEN',
        child_account_id: childAccId,
        parent_account_id: parentAccId,
        parent_ticket: '88112233',
        child_ticket: '55112233',
        symbol: 'XAUUSD',
        order_type: 'BUY',
        lots: 0.2,
        comment: 'TradeSync Copy (M#88112233)',
        status: 'COMPLETED',
        created_at: nowIso,
      },
      {
        id: 'inst-s2-open',
        idempotency_key: '88112233_' + otherChildAccId + '_OPEN',
        action: 'OPEN',
        child_account_id: otherChildAccId,
        parent_account_id: parentAccId,
        parent_ticket: '88112233',
        child_ticket: '66998877',
        symbol: 'GOLD',
        order_type: 'BUY',
        lots: 0.1,
        comment: 'TradeSync Copy (M#88112233)',
        status: 'COMPLETED',
        created_at: nowIso,
      },
    ],
    trade_mappings: [
      {
        id: crypto.randomUUID(),
        parent_trade_ticket: '88112233',
        child_trade_ticket: '55112233',
        parent_account_id: parentAccId,
        child_account_id: childAccId,
        symbol: 'XAUUSD',
        order_type: 'BUY',
        parent_lots: 2.5,
        child_lots: 0.2,
        open_time: nowIso,
        latency_ms: 42,
        status: 'EXECUTED',
        retry_count: 0,
        parent_profit_usd: 450.25,
        child_profit_usd: 36.02,
      },
      {
        id: crypto.randomUUID(),
        parent_trade_ticket: '88112233',
        child_trade_ticket: '66998877',
        parent_account_id: parentAccId,
        child_account_id: otherChildAccId,
        symbol: 'GOLD',
        order_type: 'BUY',
        parent_lots: 2.5,
        child_lots: 0.1,
        open_time: nowIso,
        latency_ms: 51,
        status: 'EXECUTED',
        retry_count: 0,
        parent_profit_usd: 450.25,
        child_profit_usd: 18.01,
      },
    ],
    bridge_sync_logs: [
      {
        id: crypto.randomUUID(),
        event_type: 'BRIDGE_PARENT_TRADE_OPEN',
        level: 'info',
        details: 'Parent trade #88112233 (BUY XAUUSD 2.5 lots) queued across 2 active child account(s).',
        ticket: '88112233',
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        event_type: 'CHILD_BALANCE_PAUSED_SKIPPED',
        level: 'warn',
        details: `Skipped copy for child ${otherChildAccId}: verified balance $14.50 < $50.`,
        ticket: '88112233',
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        event_type: 'BROKER_ACK_EXECUTED',
        level: 'success',
        details: 'Receiver reported EXECUTED for parent ticket #88112233 -> child #55112233. Latency: 42ms. ',
        ticket: '55112233',
        latency_ms: 42,
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        event_type: 'BROKER_ACK_EXECUTED',
        level: 'success',
        details: 'Receiver reported EXECUTED for parent ticket #88112233 -> child #66998877. Latency: 51ms. ',
        ticket: '66998877',
        latency_ms: 51,
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        event_type: 'CHILD_BALANCE_PAUSED',
        level: 'warn',
        details: `Child account ${childAccId} paused automatically (verified balance $35.00 < $50). Open positions kept intact.`,
        ticket: null,
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        event_type: 'CHILD_BALANCE_PAUSED',
        level: 'warn',
        details: `Child account ${otherChildAccId} paused automatically (verified balance $12.00 < $50). Open positions kept intact.`,
        ticket: null,
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        event_type: 'BRIDGE_TERMINAL_CONNECTED',
        level: 'success',
        details: 'PARENT MT5 Demo terminal #99001122 (XMGlobal-MT5 7) connected via EA heartbeat.',
        ticket: null,
        latency_ms: 15,
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        event_type: 'BRIDGE_TERMINAL_CONNECTED',
        level: 'success',
        details: 'CHILD MT5 Demo terminal #77001122 (ICMarketsSC-Demo) connected via EA heartbeat.',
        ticket: null,
        latency_ms: 21,
        created_at: nowIso,
      },
      {
        id: crypto.randomUUID(),
        event_type: 'LOT_SETTINGS_UPDATED',
        level: 'info',
        details: `Updated lot sizing for assignment ${assignId} (mode=parent_lot) by student1@tradesync.local.`,
        ticket: null,
        created_at: nowIso,
      },
    ],
    trades: [
      {
        id: crypto.randomUUID(),
        ticket: '88112233',
        account_id: parentAccId,
        symbol: 'XAUUSD',
        type: 'BUY',
        volume: 2.5,
        open_price: 2650.5,
        profit: 450.25,
        status: 'OPEN',
        notes: 'Master signal',
        open_time: nowIso,
      },
      {
        id: crypto.randomUUID(),
        ticket: '55112233',
        account_id: childAccId,
        parent_ticket: '88112233',
        mapping_id: 'map_secret_s1',
        symbol: 'XAUUSD',
        type: 'BUY',
        volume: 0.2,
        open_price: 2650.7,
        profit: 36.02,
        status: 'OPEN',
        notes: 'TradeSync Copy (M#88112233)',
        rejection_reason: `Margin shortfall on Parent #88112233 (${parentAccId})`,
        open_time: nowIso,
      },
      {
        id: crypto.randomUUID(),
        ticket: '66998877',
        account_id: otherChildAccId,
        parent_ticket: '88112233',
        symbol: 'GOLD',
        type: 'BUY',
        volume: 0.1,
        open_price: 2650.8,
        profit: 18.01,
        status: 'OPEN',
        notes: 'Close Parent #88112233',
        open_time: nowIso,
      },
    ],
    audit_logs: [],
  };

  const mockSupabase = createMockSupabase(state) as any;
  const tokenMap = new Map<string, string>([
    ['jwt-admin', adminId],
    ['jwt-mentor', mentorId],
    ['jwt-trader', traderId],
    ['jwt-other', otherTraderId],
  ]);
  const app = createApiApp({
    supabaseUrlOverride: 'https://mock.supabase.co',
    serviceRoleKeyOverride: 'mock-service-role-key',
    serviceRoleClientOverride: mockSupabase,
    authUserResolverOverride: async (token: string) => {
      const uid = tokenMap.get(token);
      if (!uid) return { user: null, error: 'Invalid token' };
      const profile = state.profiles.find((p) => p.id === uid);
      return { user: { id: uid, email: profile?.email }, error: null };
    },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // =========================================================================
    // FIX 1: Student API Privacy across 4 endpoints
    // =========================================================================

    // 1a. GET /api/v1/bridge/mentors/directory
    const stuDirRes = await fetch(`${baseUrl}/api/v1/bridge/mentors/directory`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stuDirRes.status, 200);
    const stuDirText = await stuDirRes.text();
    const stuDirJson = JSON.parse(stuDirText);
    assert.ok(stuDirJson.mentors.length >= 1);
    const stuMentor = stuDirJson.mentors.find((m: any) => m.id === mentorId);
    assert.ok(stuMentor);
    assert.strictEqual(stuMentor.fullName, 'Gold Master Mentor');
    assert.strictEqual(stuMentor.inviteCode, `TS-${mentorId.slice(0, 8).toUpperCase()}`);
    assert.strictEqual(stuMentor.connectionStatus, 'connected');
    assert.strictEqual(stuMentor.parentAccountNumber, undefined);
    assert.strictEqual(stuMentor.parentAccountId, undefined);
    assert.strictEqual(stuMentor.brokerName, undefined);
    assert.strictEqual(stuMentor.brokerServer, undefined);
    assert.strictEqual(stuMentor.activeFollowersCount, undefined);
    assert.ok(!stuDirText.includes('99001122'), 'Parent MT5 login must never appear in student directory');
    assert.ok(!stuDirText.includes(parentAccId), 'Parent account UUID must never appear in student directory');

    const mentorDirRes = await fetch(`${baseUrl}/api/v1/bridge/mentors/directory`, {
      headers: { Authorization: 'Bearer jwt-mentor' },
    });
    assert.strictEqual(mentorDirRes.status, 200);
    const mentorDirJson = await mentorDirRes.json();
    const mentorEntry = mentorDirJson.mentors.find((m: any) => m.id === mentorId);
    assert.ok(mentorEntry);
    assert.strictEqual(mentorEntry.parentAccountNumber, '99001122');
    assert.strictEqual(mentorEntry.parentAccountId, parentAccId);
    assert.strictEqual(mentorEntry.activeFollowersCount, 1);

    // 1b. GET /api/v1/bridge/my-accounts
    const stuMyAccRes = await fetch(`${baseUrl}/api/v1/bridge/my-accounts`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stuMyAccRes.status, 200);
    const stuMyAccText = await stuMyAccRes.text();
    const stuMyAccJson = JSON.parse(stuMyAccText);
    assert.strictEqual(stuMyAccJson.accounts.length, 1);
    assert.strictEqual(stuMyAccJson.accounts[0].account_number, '77001122');
    assert.strictEqual(stuMyAccJson.accounts[0].assigned_parent_id, undefined);
    assert.deepStrictEqual(stuMyAccJson.accounts[0].verified_symbol_specs, {
      XAUUSD: { minLot: 0.1, maxLot: 5.0, lotStep: 0.1 },
    });
    assert.strictEqual(stuMyAccJson.linkedAccounts.length, 0);
    assert.strictEqual(stuMyAccJson.assignments.length, 1);
    assert.strictEqual(stuMyAccJson.assignments[0].parent_account_id, undefined);
    assert.strictEqual(stuMyAccJson.assignments[0].suspended_by, undefined);
    assert.strictEqual(stuMyAccJson.trades.length, 1);
    assert.strictEqual(stuMyAccJson.trades[0].ticket, '55112233');
    assert.strictEqual(stuMyAccJson.trades[0].parent_ticket, undefined);
    assert.strictEqual(stuMyAccJson.trades[0].notes, 'TradeSync Copy', 'trades.notes must scrub (M#<parentTicket>) in /my-accounts');
    const mentorPeerProfile = stuMyAccJson.profiles.find((p: any) => p.id === mentorId);
    assert.strictEqual(mentorPeerProfile?.email, undefined, 'Peer mentor email must not leak to student');
    assert.ok(!stuMyAccText.includes('99001122'), 'Parent account number must never leak in student my-accounts');
    assert.ok(!stuMyAccText.includes(parentAccId), 'Parent account ID must never leak in student my-accounts');
    assert.ok(!stuMyAccText.includes('88112233'), 'Parent ticket must never leak in student my-accounts');
    assert.ok(!stuMyAccText.includes('mentor-secret@tradesync.local'));
    assert.ok(!stuMyAccText.includes('66998877'), 'Other student ticket must never leak in student1 my-accounts');

    const mentorMyAccRes = await fetch(`${baseUrl}/api/v1/bridge/my-accounts`, {
      headers: { Authorization: 'Bearer jwt-mentor' },
    });
    assert.strictEqual(mentorMyAccRes.status, 200);
    const mentorMyAccJson = await mentorMyAccRes.json();
    assert.strictEqual(mentorMyAccJson.linkedAccounts.length, 2);
    assert.strictEqual(mentorMyAccJson.assignments[0].parent_account_id, parentAccId);

    // 1c. GET /api/v1/bridge/mappings
    const stuMapRes = await fetch(`${baseUrl}/api/v1/bridge/mappings`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stuMapRes.status, 200);
    const stuMapText = await stuMapRes.text();
    const stuMapJson = JSON.parse(stuMapText);
    assert.strictEqual(stuMapJson.mappings.length, 1);
    const m0 = stuMapJson.mappings[0];
    assert.strictEqual(m0.childTradeTicket, '55112233');
    assert.strictEqual(m0.childLots, 0.2);
    assert.strictEqual(m0.childProfitUSD, 36.02);
    assert.strictEqual(m0.parentTradeTicket, undefined);
    assert.strictEqual(m0.parentLots, undefined);
    assert.strictEqual(m0.parentProfitUSD, undefined);
    assert.strictEqual(m0.parentAccountId, undefined);
    assert.strictEqual(m0.parent_ticket, undefined);
    assert.ok(!stuMapText.includes('88112233'), 'Parent ticket must never appear in student mappings');
    assert.ok(!stuMapText.includes(parentAccId), 'Parent account ID must never appear in student mappings');
    assert.ok(!stuMapText.includes('450.25'), 'Parent profit must never appear in student mappings');
    assert.ok(!stuMapText.includes('66998877'), 'Student2 child ticket must never appear in student1 mappings');

    const mentorMapRes = await fetch(`${baseUrl}/api/v1/bridge/mappings`, {
      headers: { Authorization: 'Bearer jwt-mentor' },
    });
    assert.strictEqual(mentorMapRes.status, 200);
    const mentorMapJson = await mentorMapRes.json();
    assert.strictEqual(mentorMapJson.mappings[0].parentTradeTicket, '88112233');
    assert.strictEqual(mentorMapJson.mappings[0].parentLots, 2.5);
    assert.strictEqual(mentorMapJson.mappings[0].parentProfitUSD, 450.25);

    // 1d. GET /api/v1/bridge/trades (including notes scrubbing across student1, student2, mentor)
    const stuTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stuTradesRes.status, 200);
    const stuTradesText = await stuTradesRes.text();
    const stuTradesJson = JSON.parse(stuTradesText);
    assert.strictEqual(stuTradesJson.trades.length, 1);
    assert.strictEqual(stuTradesJson.trades[0].ticket, '55112233');
    assert.strictEqual(stuTradesJson.trades[0].parent_ticket, undefined);
    assert.strictEqual(stuTradesJson.trades[0].notes, 'TradeSync Copy');
    assert.ok(!stuTradesText.includes('88112233'), 'Parent ticket must never leak in student trades');
    assert.ok(!stuTradesText.includes('66998877'), 'Student2 trade must never leak in student1 trades');

    const stu2TradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades`, {
      headers: { Authorization: 'Bearer jwt-other' },
    });
    assert.strictEqual(stu2TradesRes.status, 200);
    const stu2TradesText = await stu2TradesRes.text();
    const stu2TradesJson = JSON.parse(stu2TradesText);
    assert.strictEqual(stu2TradesJson.trades.length, 1);
    assert.strictEqual(stu2TradesJson.trades[0].ticket, '66998877');
    assert.strictEqual(stu2TradesJson.trades[0].notes, null, 'Close Parent #88112233 must sanitize to null');
    assert.ok(!stu2TradesText.includes('88112233'));
    assert.ok(!stu2TradesText.includes('55112233'));

    // 1e. GET /api/v1/bridge/my-logs (Student1 vs Student2 vs Mentor vs Admin + 403 on /logs)
    const stuForbiddenLogsRes = await fetch(`${baseUrl}/api/v1/bridge/logs`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stuForbiddenLogsRes.status, 403, 'Students must be forbidden from /api/v1/bridge/logs');

    const stu1LogsRes = await fetch(`${baseUrl}/api/v1/bridge/my-logs`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stu1LogsRes.status, 200);
    const stu1LogsText = await stu1LogsRes.text();
    const stu1LogsJson = JSON.parse(stu1LogsText);
    assert.strictEqual(stu1LogsJson.logs.length, 4, 'Student1 sees only own child ACK, own balance pause, own terminal connect, own lot update');
    assert.ok(stu1LogsJson.logs.every((l: any) => l.ticket !== '88112233' && l.ticket !== '66998877'));
    assert.ok(!stu1LogsText.includes('88112233'), 'Parent ticket must never appear in student1 /my-logs');
    assert.ok(!stu1LogsText.includes('2.5'), 'Parent lots must never appear in student1 /my-logs');
    assert.ok(!stu1LogsText.includes('2 active child'), 'Follower counts must never appear in student1 /my-logs');
    assert.ok(!stu1LogsText.includes(otherChildAccId), 'Student2 child ID must never appear in student1 /my-logs');
    assert.ok(!stu1LogsText.includes('$14.50') && !stu1LogsText.includes('$35.00'), 'Raw balances must never appear in student1 /my-logs');
    assert.ok(!stu1LogsText.includes('ICMarketsSC-Demo') && !stu1LogsText.includes('XMGlobal-MT5'), 'Broker server strings must never appear in student1 /my-logs');
    assert.ok(!stu1LogsText.includes('99001122') && !stu1LogsText.includes('77001122'), 'Account numbers must not appear in student1 /my-logs');
    assert.ok(!stu1LogsText.includes('66998877'), 'Student2 child ticket must never appear in student1 /my-logs');

    const stu2LogsRes = await fetch(`${baseUrl}/api/v1/bridge/my-logs`, {
      headers: { Authorization: 'Bearer jwt-other' },
    });
    assert.strictEqual(stu2LogsRes.status, 200);
    const stu2LogsText = await stu2LogsRes.text();
    const stu2LogsJson = JSON.parse(stu2LogsText);
    assert.strictEqual(stu2LogsJson.logs.length, 2, 'Student2 sees only Student2 child ACK and Student2 balance pause');
    assert.ok(!stu2LogsText.includes('88112233'), 'Parent ticket must never appear in student2 /my-logs');
    assert.ok(!stu2LogsText.includes('55112233'), 'Student1 child ticket must never appear in student2 /my-logs');
    assert.ok(!stu2LogsText.includes(childAccId), 'Student1 child ID must never appear in student2 /my-logs');
    assert.ok(!stu2LogsText.includes(assignId), 'Student1 assignment ID must never appear in student2 /my-logs');

    const mentorLogsRes = await fetch(`${baseUrl}/api/v1/bridge/my-logs`, {
      headers: { Authorization: 'Bearer jwt-mentor' },
    });
    assert.strictEqual(mentorLogsRes.status, 200);
    const mentorLogsJson = await mentorLogsRes.json();
    assert.ok(
      mentorLogsJson.logs.some((l: any) => l.eventType === 'BRIDGE_PARENT_TRADE_OPEN' && l.ticket === '88112233'),
      'Mentor retains access to parent-ticketed sync logs'
    );

    const adminLogsRes = await fetch(`${baseUrl}/api/v1/bridge/logs`, {
      headers: { Authorization: 'Bearer jwt-admin' },
    });
    assert.strictEqual(adminLogsRes.status, 200);
    const adminLogsJson = await adminLogsRes.json();
    assert.strictEqual(adminLogsJson.logs.length, state.bridge_sync_logs.length, 'Admin retains access to all bridge logs');

    // 1f. GET /api/v1/bridge/trader/invitations (no mentor email fallback) & cross-student mutations
    const stu1InvRes = await fetch(`${baseUrl}/api/v1/bridge/trader/invitations`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stu1InvRes.status, 200);
    const stu1InvJson = await stu1InvRes.json();
    assert.strictEqual(stu1InvJson.invitations.length, 1);
    assert.strictEqual(stu1InvJson.invitations[0].mentorName, 'Gold Master Mentor');

    const stu2InvRes = await fetch(`${baseUrl}/api/v1/bridge/trader/invitations`, {
      headers: { Authorization: 'Bearer jwt-other' },
    });
    assert.strictEqual(stu2InvRes.status, 200);
    const stu2InvText = await stu2InvRes.text();
    const stu2InvJson = JSON.parse(stu2InvText);
    assert.strictEqual(stu2InvJson.invitations.length, 1);
    assert.strictEqual(stu2InvJson.invitations[0].mentorName, 'Verified Mentor', 'Blank mentor full_name must fall back to Verified Mentor, never email');
    assert.ok(!stu2InvText.includes('unnamed-mentor-secret@tradesync.local'));

    // Cross-student mutation rejection
    const crossStatusRes = await fetch(`${baseUrl}/api/v1/bridge/assignments/${assignId}/status`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-other', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paused' }),
    });
    assert.strictEqual(crossStatusRes.status, 403, 'Student2 cannot mutate Student1 assignment status');

    const crossLotRes = await fetch(`${baseUrl}/api/v1/bridge/assignments/${assignId}/lot-settings`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-other', 'Content-Type': 'application/json' },
      body: JSON.stringify({ copyMode: 'parent_lot' }),
    });
    assert.strictEqual(crossLotRes.status, 403, 'Student2 cannot mutate Student1 assignment lot settings');

    // BridgeStore ACK trade sync sanitizes child trades.notes while preserving bridge_instructions.comment
    const testBridgeStore = BridgeStore.getInstance();
    const ackInstId = 'inst-ack-notes-test';
    state.bridge_instructions.push({
      id: ackInstId,
      idempotency_key: `99112233_${childAccId}_OPEN`,
      action: 'OPEN',
      child_account_id: childAccId,
      parent_account_id: parentAccId,
      parent_ticket: '99112233',
      symbol: 'XAUUSD',
      order_type: 'BUY',
      lots: 0.2,
      comment: 'Gold Copy (M#99112233)',
      status: 'IN_FLIGHT',
      retry_count: 0,
      created_at: nowIso,
    });
    state.trade_mappings.push({
      id: crypto.randomUUID(),
      parent_trade_ticket: '99112233',
      child_trade_ticket: null,
      parent_account_id: parentAccId,
      child_account_id: childAccId,
      symbol: 'XAUUSD',
      order_type: 'BUY',
      parent_lots: 1.0,
      child_lots: 0.2,
      open_time: nowIso,
      status: 'PENDING',
      retry_count: 0,
    });
    const ackRes = await testBridgeStore.acknowledgeInstruction(
      childAccId,
      { instructionId: ackInstId, status: 'EXECUTED', childTicket: '55990011', fillPrice: 2660.1, executionLatencyMs: 29 },
      mockSupabase
    );
    assert.strictEqual(ackRes.success, true);
    const syncedChildTrade = state.trades.find((t) => t.ticket === '55990011');
    assert.ok(syncedChildTrade, 'ACK should sync child trade into public.trades');
    assert.strictEqual(syncedChildTrade.notes, 'Gold Copy', 'Synced child trade.notes must remove (M#...)');
    assert.strictEqual(syncedChildTrade.parent_ticket, '99112233', 'Internal parent_ticket remains preserved for DB reconciliation');
    const preservedInst = state.bridge_instructions.find((i) => i.id === ackInstId);
    assert.strictEqual(preservedInst?.comment, 'Gold Copy (M#99112233)', 'EA instruction comment preserves M# tag');

    // Verify client helpers handle redacted student responses cleanly without 'undefined' or parent leakage
    const rebuilt = buildCloudTrades(
      [{ id: 't-raw', ticket: '55112233', account_id: childAccId, parent_ticket: '88112233', symbol: 'XAUUSD', type: 'BUY', volume: 0.2, open_price: 2650, status: 'OPEN', notes: 'Gold Copy (M#88112233)' }],
      stuMapJson.mappings,
      { studentSafe: true }
    );
    assert.strictEqual(rebuilt.length, 1);
    assert.strictEqual(rebuilt[0].ticket, '55112233');
    assert.strictEqual(rebuilt[0].comment, 'Gold Copy');
    assert.strictEqual(rebuilt[0].parentTicket, undefined);

    const leakedMappingFallback = buildCloudTrades(
      [],
      [{ ...stuMapJson.mappings[0], id: 'map-leak-1', childTradeTicket: '0', parentTradeTicket: '88112233' }],
      { studentSafe: true }
    );
    assert.strictEqual(leakedMappingFallback[0].ticket, 'map-map-leak', 'buildCloudTrades must never fall back to parentTradeTicket');
    assert.ok(!String(leakedMappingFallback[0].ticket).includes('88112233'));

    assert.deepStrictEqual(
      buildCloudNotifications(mentorLogsJson.logs, 'trader'),
      [],
      'buildCloudNotifications must return [] for trader role'
    );
    assert.ok(
      buildCloudNotifications(mentorLogsJson.logs, 'mentor').length >= 1,
      'buildCloudNotifications continues working for mentor/admin'
    );
    assert.strictEqual(sanitizeTradeComment('Close Parent #88112233'), undefined);
    assert.strictEqual(mapDbTradeToTrade({ id: 't-local', ticket: '55112233', account_id: childAccId, symbol: 'XAUUSD', type: 'BUY', volume: 0.2, open_price: 2650, status: 'OPEN', notes: 'TS-COPY:#88112233' }, { studentSafe: true }).comment, undefined);

    const mappedLinks = mapAssignmentsToLinks(stuMyAccJson.assignments, stuMyAccJson.profiles, stuMapJson.mappings, []);
    assert.strictEqual(mappedLinks[0].totalTradesCopied, 1);

    console.log('[PASS] FIX 1: Student API privacy enforced across all bridge endpoints (/directory, /my-accounts, /mappings, /trades, /my-logs, /trader/invitations) & preserved for Mentor/Admin.');

    // =========================================================================
    // FIX 2: Student Lot-Settings Backend Enforcement
    // =========================================================================
    const lotUrl = `${baseUrl}/api/v1/bridge/assignments/${assignId}/lot-settings`;
    const studentDirectAttacks: Array<{ name: string; body: Record<string, any>; expectedCode: string }> = [
      { name: 'equity_ratio mode', body: { copyMode: 'equity_ratio', multiplier: 1.0 }, expectedCode: 'STUDENT_LOT_MODE_RESTRICTED' },
      { name: 'risk_percent mode', body: { copyMode: 'risk_percent', multiplier: 1.0 }, expectedCode: 'STUDENT_LOT_MODE_RESTRICTED' },
      { name: 'customType risk_percent bypass', body: { mode: 'parent_lot', customType: 'risk_percent' }, expectedCode: 'STUDENT_LOT_MODE_RESTRICTED' },
      { name: 'copyPendingOrders true', body: { copyMode: 'parent_lot', copyPendingOrders: true }, expectedCode: 'STUDENT_PENDING_ORDERS_FORBIDDEN' },
      { name: 'syncSlTp false', body: { copyMode: 'parent_lot', syncSlTp: false }, expectedCode: 'STUDENT_SL_TP_SYNC_REQUIRED' },
      { name: 'non-empty symbolPrefix', body: { copyMode: 'parent_lot', symbolPrefix: 'fx.' }, expectedCode: 'STUDENT_SYMBOL_AFFIX_FORBIDDEN' },
      { name: 'non-empty symbolSuffix', body: { copyMode: 'parent_lot', symbolSuffix: '.m' }, expectedCode: 'STUDENT_SYMBOL_AFFIX_FORBIDDEN' },
      { name: 'riskPercent field', body: { copyMode: 'parent_lot', riskPercent: 2.5 }, expectedCode: 'UNSUPPORTED_STUDENT_LOT_FIELD' },
      { name: 'maxLotCap field', body: { copyMode: 'parent_lot', maxLotCap: 10 }, expectedCode: 'UNSUPPORTED_STUDENT_LOT_FIELD' },
      { name: 'minLotClamp field', body: { copyMode: 'parent_lot', minLotClamp: 0.05 }, expectedCode: 'UNSUPPORTED_STUDENT_LOT_FIELD' },
      { name: 'maxDrawdownProtectionPercent field', body: { copyMode: 'parent_lot', maxDrawdownProtectionPercent: 5 }, expectedCode: 'UNSUPPORTED_STUDENT_LOT_FIELD' },
      { name: 'maxDrawdownPercent field', body: { copyMode: 'parent_lot', maxDrawdownPercent: 5 }, expectedCode: 'UNSUPPORTED_STUDENT_LOT_FIELD' },
      { name: 'slippageMaxPips field', body: { copyMode: 'parent_lot', slippageMaxPips: 15 }, expectedCode: 'UNSUPPORTED_STUDENT_LOT_FIELD' },
      { name: 'unknown key', body: { copyMode: 'parent_lot', adminOverride: true }, expectedCode: 'UNSUPPORTED_STUDENT_LOT_FIELD' },
    ];

    for (const atk of studentDirectAttacks) {
      const r = await fetch(lotUrl, {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt-trader', 'Content-Type': 'application/json' },
        body: JSON.stringify(atk.body),
      });
      assert.strictEqual(r.status, 400, `Expected 400 for student attack "${atk.name}", got ${r.status}`);
      const j = await r.json();
      assert.strictEqual(j.code, atk.expectedCode, `Expected code ${atk.expectedCode} for "${atk.name}", got ${j.code}`);
    }

    // Verified broker volume validation without silently increasing lot size (minLot=0.10, maxLot=5.0, lotStep=0.10)
    const belowBrokerMinRes = await fetch(lotUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader', 'Content-Type': 'application/json' },
      body: JSON.stringify({ copyMode: 'fixed', fixedLot: 0.05 }),
    });
    assert.strictEqual(belowBrokerMinRes.status, 400);
    const belowMinJson = await belowBrokerMinRes.json();
    assert.strictEqual(belowMinJson.code, 'BROKER_VOLUME_BELOW_MIN');
    assert.ok(String(belowMinJson.error).includes('silently increased'));

    const aboveBrokerMaxRes = await fetch(lotUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader', 'Content-Type': 'application/json' },
      body: JSON.stringify({ copyMode: 'fixed', fixedLot: 6.0 }),
    });
    assert.strictEqual(aboveBrokerMaxRes.status, 400);
    const aboveMaxJson = await aboveBrokerMaxRes.json();
    assert.strictEqual(aboveMaxJson.code, 'BROKER_VOLUME_ABOVE_MAX');

    const stepMismatchRes = await fetch(lotUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader', 'Content-Type': 'application/json' },
      body: JSON.stringify({ copyMode: 'fixed', fixedLot: 0.15 }),
    });
    assert.strictEqual(stepMismatchRes.status, 400);
    const stepJson = await stepMismatchRes.json();
    assert.strictEqual(stepJson.code, 'BROKER_VOLUME_STEP_MISMATCH');

    // Valid student lot modes: fixed (aligned to broker step), multiplier, parent_lot
    for (const validBody of [
      { copyMode: 'fixed', fixedLot: 0.3, syncSlTp: true, copyPendingOrders: false },
      { copyMode: 'multiplier', multiplier: 0.5 },
      { copyMode: 'parent_lot' },
    ]) {
      const okRes = await fetch(lotUrl, {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt-trader', 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      });
      assert.strictEqual(okRes.status, 200);
      const okJson = await okRes.json();
      assert.strictEqual(okJson.assignment.copy_pending_orders, false);
      assert.strictEqual(okJson.assignment.sync_sl_tp, true);
      assert.strictEqual(okJson.assignment.symbol_prefix, '');
      assert.strictEqual(okJson.assignment.symbol_suffix, '');
      assert.strictEqual(okJson.assignment.parent_account_id, undefined, 'lot-settings must strip parent_account_id for students');
      assert.strictEqual(okJson.assignment.suspended_by, undefined, 'lot-settings must strip suspended_by for students');
    }

    // Verify assignment status, join, and invitation respond strip parent_account_id & suspended_by for students
    const stuStatusRes = await fetch(`${baseUrl}/api/v1/bridge/assignments/${assignId}/status`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paused' }),
    });
    assert.strictEqual(stuStatusRes.status, 200);
    const stuStatusJson = await stuStatusRes.json();
    assert.strictEqual(stuStatusJson.assignment.parent_account_id, undefined, 'status mutation must strip parent_account_id for students');
    assert.strictEqual(stuStatusJson.assignment.suspended_by, undefined, 'status mutation must strip suspended_by for students');

    const stuJoinRes = await fetch(`${baseUrl}/api/v1/bridge/assignments/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-other', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCodeOrMentorId: `TS-${mentorId.slice(0, 8).toUpperCase()}`,
        childAccountId: otherChildAccId,
        lotSettings: { copyMode: 'parent_lot' },
      }),
    });
    assert.strictEqual(stuJoinRes.status, 200);
    const stuJoinJson = await stuJoinRes.json();
    assert.strictEqual(stuJoinJson.assignment.parent_account_id, undefined, 'join mutation must strip parent_account_id for students');
    assert.strictEqual(stuJoinJson.assignment.suspended_by, undefined, 'join mutation must strip suspended_by for students');

    const stuInviteRespondRes = await fetch(`${baseUrl}/api/v1/bridge/trader/invitations/${inviteId}/respond`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-trader', 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'accept', childAccountId: childAccId }),
    });
    assert.strictEqual(stuInviteRespondRes.status, 200);
    const stuInviteRespondJson = await stuInviteRespondRes.json();
    assert.strictEqual(stuInviteRespondJson.assignment.parent_account_id, undefined, 'invitation respond must strip parent_account_id for students');
    assert.strictEqual(stuInviteRespondJson.assignment.suspended_by, undefined, 'invitation respond must strip suspended_by for students');

    // Mentor retains parent_account_id on status mutation
    const mentorStatusRes = await fetch(`${baseUrl}/api/v1/bridge/assignments/${assignId}/status`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-mentor', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paused' }),
    });
    assert.strictEqual(mentorStatusRes.status, 200);
    const mentorStatusJson = await mentorStatusRes.json();
    assert.strictEqual(mentorStatusJson.assignment.parent_account_id, parentAccId, 'Mentor retains parent_account_id on assignment response');

    // Also verify /api/v1/bridge/accounts/register and /api/v1/bridge/assignments/join enforce student restrictions
    const regAttack = await fetch(`${baseUrl}/api/v1/bridge/accounts/register`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-other', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountRole: 'child',
        brokerName: 'XM Global',
        brokerServer: 'XMGlobal-MT5 2',
        accountNumber: '77008888',
        accountType: 'demo',
        balance: 10000,
        lotSettings: { copyMode: 'equity_ratio', maxLotCap: 5 },
      }),
    });
    assert.strictEqual(regAttack.status, 400);

    const joinAttack = await fetch(`${baseUrl}/api/v1/bridge/assignments/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-other', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCodeOrMentorId: `TS-${mentorId.slice(0, 8).toUpperCase()}`,
        childAccountId: otherChildAccId,
        lotSettings: { copyMode: 'multiplier', multiplier: 1.0, slippageMaxPips: 15 },
      }),
    });
    assert.strictEqual(joinAttack.status, 400);

    // Admin retains unrestricted full 12-control access & full assignment fields
    const adminLotRes = await fetch(lotUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        copyMode: 'risk_percent',
        riskPercent: 2.0,
        maxLotCap: 10.0,
        minLotClamp: 0.1,
        maxDrawdownProtectionPercent: 12.0,
        slippageMaxPips: 25.0,
        copyPendingOrders: true,
        syncSlTp: false,
        symbolPrefix: 'fx.',
        symbolSuffix: '.pro',
      }),
    });
    assert.strictEqual(adminLotRes.status, 200);
    const adminLotJson = await adminLotRes.json();
    assert.strictEqual(adminLotJson.assignment.lot_mode, 'risk_percent');
    assert.strictEqual(adminLotJson.assignment.copy_pending_orders, true);
    assert.strictEqual(adminLotJson.assignment.sync_sl_tp, false);
    assert.strictEqual(adminLotJson.assignment.symbol_prefix, 'fx.');
    assert.strictEqual(adminLotJson.assignment.symbol_suffix, '.pro');
    assert.strictEqual(adminLotJson.assignment.parent_account_id, parentAccId);

    console.log('[PASS] FIX 2: Student lot-settings direct API bypasses blocked (400), broker volume limits enforced, assignment responses scrubbed, Admin/Mentor access preserved.');

    // =========================================================================
    // FIX 3: Student Registration UI & Client Payload Guards
    // =========================================================================
    const registerModalSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/components/admin/RegisterMT5AccountModal.tsx'),
      'utf-8'
    );
    const connectChildSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/components/trader/ConnectChildAccountModal.tsx'),
      'utf-8'
    );
    const appCtxSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/context/AppContext.tsx'),
      'utf-8'
    );

    assert.ok(connectChildSrc.includes('RegisterMT5AccountModal'), 'ConnectChildAccountModal wraps RegisterMT5AccountModal');
    assert.ok(connectChildSrc.includes('defaultRole="child"'));
    assert.ok(
      registerModalSrc.includes("accountRole === 'child' && isAdminCaller"),
      'Parent Mentor Account & Lot Copy Mode block must be strictly Admin-only'
    );
    assert.ok(
      !registerModalSrc.includes('followerAccounts'),
      'RegisterMT5AccountModal must not read followerAccounts for parent dropdowns'
    );
    assert.ok(
      registerModalSrc.includes("accountRole === 'child' && !isAdminCaller"),
      'Student child registration renders student-only lot size control'
    );
    assert.ok(
      registerModalSrc.includes('Default Copied Lot Size'),
      'Student registration renders Default Copied Lot Size control'
    );
    assert.ok(
      appCtxSrc.includes("currentUser.role === 'admin' ? adminPayload : studentPayload"),
      'AppContext must send only student-permitted lot payload for non-admin callers'
    );

    const copiedTradesSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/components/trader/CopiedTradesTable.tsx'),
      'utf-8'
    );
    assert.ok(
      appCtxSrc.includes("else if (isTraderCaller) {\n          setNotifications([]);"),
      'AppContext must never fall back to syncLog notifications for trader callers'
    );
    assert.ok(
      copiedTradesSrc.includes('sanitizeTradeComment(t.comment)'),
      'CopiedTradesTable must sanitize searchable comments'
    );

    console.log('[PASS] FIX 3: Student registration UI, notifications fallback, and searchable trade comments verified.');

    // =========================================================================
    // FIX 4: Local Demo / Simulation Mode Defense-in-Depth Hardening (PDF Point 10)
    // =========================================================================
    const originalLocalStorage = (globalThis as any).localStorage;
    try {
      const storageMap = new Map<string, string>();
      let getItemCount = 0;
      let setItemCount = 0;
      let clearCount = 0;

      const resetStorageMetrics = () => {
        getItemCount = 0;
        setItemCount = 0;
        clearCount = 0;
      };

      (globalThis as any).localStorage = {
        getItem(key: string) {
          getItemCount += 1;
          return storageMap.has(key) ? storageMap.get(key)! : null;
        },
        setItem(key: string, value: string) {
          setItemCount += 1;
          storageMap.set(key, String(value));
        },
        removeItem(key: string) {
          storageMap.delete(key);
        },
        clear() {
          clearCount += 1;
          storageMap.clear();
        },
      };

      // Poison localStorage with fake demo records before Cloud Mode initialization
      storageMap.set('tradesync_users', JSON.stringify(INITIAL_USERS));
      storageMap.set('tradesync_mt5_accounts', JSON.stringify(INITIAL_MT5_ACCOUNTS));
      storageMap.set('tradesync_mentor_profiles', JSON.stringify(INITIAL_MENTOR_PROFILES));
      storageMap.set('tradesync_plans', JSON.stringify(INITIAL_PLANS));
      storageMap.set('tradesync_subscriptions', JSON.stringify(INITIAL_SUBSCRIPTIONS));
      storageMap.set('tradesync_links', JSON.stringify(INITIAL_PARENT_CHILD_LINKS));
      storageMap.set('tradesync_trades', JSON.stringify(INITIAL_OPEN_TRADES));
      storageMap.set('tradesync_trade_mappings', JSON.stringify(INITIAL_TRADE_MAPPINGS));
      storageMap.set('tradesync_sync_logs', JSON.stringify(INITIAL_SYNC_LOGS));
      storageMap.set('tradesync_audit_logs', JSON.stringify([{ id: 'poison_audit' }]));
      storageMap.set('tradesync_health', JSON.stringify(INITIAL_SYSTEM_HEALTH));
      storageMap.set('tradesync_notifications', JSON.stringify(INITIAL_NOTIFICATIONS));

      const cloudAuthUser: any = {
        id: traderId,
        email: 'student1@tradesync.local',
        fullName: 'Student One',
        role: 'trader',
        status: 'active',
        createdAt: nowIso,
      };

      resetStorageMetrics();
      const cloudInit = createInitialAppState({ isCloudMode: true, authUser: cloudAuthUser });
      assert.strictEqual(getItemCount, 0, 'Cloud Mode initializer must never call localStorage.getItem');
      assert.strictEqual(cloudInit.currentUser.id, traderId);
      assert.strictEqual(cloudInit.currentUser.role, 'trader');
      assert.deepStrictEqual(cloudInit.users, [cloudAuthUser]);
      assert.deepStrictEqual(cloudInit.mt5Accounts, []);
      assert.deepStrictEqual(cloudInit.mentorProfiles, []);
      assert.deepStrictEqual(cloudInit.subscriptionPlans, []);
      assert.deepStrictEqual(cloudInit.subscriptions, []);
      assert.deepStrictEqual(cloudInit.parentChildLinks, []);
      assert.deepStrictEqual(cloudInit.trades, []);
      assert.deepStrictEqual(cloudInit.tradeMappings, []);
      assert.deepStrictEqual(cloudInit.syncLogs, []);
      assert.deepStrictEqual(cloudInit.auditLogs, []);
      assert.deepStrictEqual(cloudInit.notifications, []);

      resetStorageMetrics();
      const cloudFallbackInit = createInitialAppState({ isCloudMode: true, authUser: null });
      assert.strictEqual(getItemCount, 0, 'Cloud Mode initializer with null authUser must still skip localStorage');
      assert.strictEqual(cloudFallbackInit.currentUser.role, 'trader');
      assert.strictEqual(cloudFallbackInit.currentUser.status, 'pending');
      assert.deepStrictEqual(cloudFallbackInit.users, []);

      // Cloud Mode simulation/demo guard tests
      const cloudAccounts: any[] = [
        {
          id: parentAccId,
          userId: mentorId,
          accountNumber: '99001122',
          brokerName: 'XM Global',
          brokerServer: 'XMGlobal-MT5 7',
          accountRole: 'parent',
          accountType: 'demo',
          balance: 100000,
          equity: 100000,
          margin: 0,
          freeMargin: 100000,
          currency: 'USD',
          leverage: 500,
          connectionStatus: 'connected',
          pingMs: 12,
          isInvestorPassword: false,
          autoTradingEnabled: true,
          lastSync: nowIso,
        },
      ];
      const cloudTrades: any[] = [
        {
          id: 'cloud_trade_1',
          ticket: 9001,
          accountId: parentAccId,
          symbol: 'XAUUSD',
          type: 'BUY',
          lots: 1.0,
          openPrice: 2650,
          currentPrice: 2652,
          profit: 200,
          openTime: nowIso,
          status: 'OPEN',
          magicNumber: 7701,
        },
      ];
      const cloudLinks: any[] = [
        {
          id: assignId,
          mentorId,
          traderId,
          mentorName: 'Gold Master Mentor',
          traderName: 'Student One',
          parentAccountId: parentAccId,
          childAccountId: childAccId,
          status: 'active',
          lotSettings: {
            mode: 'parent_lot',
            customType: 'multiplier',
            multiplier: 1,
            fixedLot: 0.1,
            riskPercent: 1,
            syncSlTp: true,
            copyPendingOrders: false,
          },
          linkedAt: nowIso,
          totalTradesCopied: 3,
          totalProfitUSD: 120,
          lastSyncAt: nowIso,
        },
      ];

      let cloudSetterCalls = 0;
      let cloudAuditCalls = 0;
      const trackNoopSetter = <T>(val: T): React.Dispatch<React.SetStateAction<T>> => {
        let stateVal = val;
        return (updater: React.SetStateAction<T>) => {
          cloudSetterCalls += 1;
          stateVal = typeof updater === 'function' ? (updater as (p: T) => T)(stateVal) : updater;
        };
      };

      const cloudSimActions = createDemoSimulationActions({
        isCloudMode: true,
        currentUser: cloudAuthUser,
        users: [cloudAuthUser],
        mt5Accounts: cloudAccounts,
        parentChildLinks: cloudLinks,
        trades: cloudTrades,
        tradeMappings: [],
        setUsers: trackNoopSetter<any[]>([cloudAuthUser]),
        setCurrentUser: trackNoopSetter<any>(cloudAuthUser),
        setMt5Accounts: trackNoopSetter<any[]>(cloudAccounts),
        setMentorProfiles: trackNoopSetter<any[]>([]),
        setSubscriptionPlans: trackNoopSetter<any[]>([]),
        setSubscriptions: trackNoopSetter<any[]>([]),
        setParentChildLinks: trackNoopSetter<any[]>(cloudLinks),
        setTrades: trackNoopSetter<any[]>(cloudTrades),
        setTradeMappings: trackNoopSetter<any[]>([]),
        setSyncLogs: trackNoopSetter<any[]>([]),
        setSystemHealth: trackNoopSetter<any>(cloudInit.systemHealth),
        setNotifications: trackNoopSetter<any[]>([]),
        addAuditLog: () => {
          cloudAuditCalls += 1;
        },
      });

      resetStorageMetrics();
      const cloudOrderRes = cloudSimActions.simulateParentOrder('XAUUSD', 'BUY', 1.0);
      assert.strictEqual(cloudOrderRes.success, false, 'simulateParentOrder must be blocked in Cloud Mode');
      const cloudCloseRes = cloudSimActions.simulateParentClose(9001);
      assert.strictEqual(cloudCloseRes.success, false, 'simulateParentClose must be blocked in Cloud Mode');
      cloudSimActions.simulateErrorEvent('disconnect');
      cloudSimActions.simulateErrorEvent('slippage');
      cloudSimActions.simulateErrorEvent('margin');
      cloudSimActions.resetDemoData();
      const cloudSeedRes = cloudSimActions.seedDemoAccounts();
      assert.strictEqual(cloudSeedRes.createdCount, 0, 'seedDemoAccounts must create 0 accounts in Cloud Mode');
      assert.deepStrictEqual(cloudSeedRes.accounts, cloudAccounts);
      assert.strictEqual(cloudSetterCalls, 0, 'Cloud Mode must block all demo state mutations');
      assert.strictEqual(cloudAuditCalls, 0, 'Cloud Mode must block demo audit log writes');
      assert.strictEqual(clearCount, 0, 'Cloud Mode resetDemoData must never clear localStorage');
      assert.strictEqual(setItemCount, 0, 'Cloud Mode seedDemoAccounts must never write to localStorage');
      assert.strictEqual(cloudTrades[0].status, 'OPEN', 'Cloud trade status must remain untouched');

      // Local Demo Mode preservation tests
      resetStorageMetrics();
      const localPopulatedInit = createInitialAppState({ isCloudMode: false });
      assert.ok(getItemCount > 0, 'Local Demo Mode initializer should read from localStorage');
      assert.strictEqual(localPopulatedInit.currentUser.id, INITIAL_USERS[0].id);
      assert.strictEqual(localPopulatedInit.mt5Accounts.length, INITIAL_MT5_ACCOUNTS.length);

      storageMap.clear();
      resetStorageMetrics();
      const localDefaultInit = createInitialAppState({ isCloudMode: false });
      assert.ok(getItemCount > 0, 'Local Demo Mode checks localStorage even when empty before falling back');
      assert.strictEqual(localDefaultInit.users.length, INITIAL_USERS.length);
      assert.strictEqual(localDefaultInit.trades.length, INITIAL_OPEN_TRADES.length);

      let demoUsers = [...INITIAL_USERS];
      let demoCurrentUser = INITIAL_USERS[0];
      let demoAccounts = [...INITIAL_MT5_ACCOUNTS];
      let demoMentorProfiles = [...INITIAL_MENTOR_PROFILES];
      let demoPlans = [...INITIAL_PLANS];
      let demoSubscriptions = [...INITIAL_SUBSCRIPTIONS];
      let demoLinks = [...INITIAL_PARENT_CHILD_LINKS];
      let demoTrades = [...INITIAL_OPEN_TRADES];
      let demoMappings = [...INITIAL_TRADE_MAPPINGS];
      let demoSyncLogs = [...INITIAL_SYNC_LOGS];
      let demoHealth = { ...INITIAL_SYSTEM_HEALTH };
      let demoNotifications = [...INITIAL_NOTIFICATIONS];
      const demoAuditLogs: any[] = [];

      const applyUpdater = <T>(current: T, updater: React.SetStateAction<T>): T =>
        typeof updater === 'function' ? (updater as (prev: T) => T)(current) : updater;

      const buildLocalDemoActions = () =>
        createDemoSimulationActions({
          isCloudMode: false,
          currentUser: demoCurrentUser,
          users: demoUsers,
          mt5Accounts: demoAccounts,
          parentChildLinks: demoLinks,
          trades: demoTrades,
          tradeMappings: demoMappings,
          setUsers: (u) => { demoUsers = applyUpdater(demoUsers, u); },
          setCurrentUser: (u) => { demoCurrentUser = applyUpdater(demoCurrentUser, u); },
          setMt5Accounts: (u) => { demoAccounts = applyUpdater(demoAccounts, u); },
          setMentorProfiles: (u) => { demoMentorProfiles = applyUpdater(demoMentorProfiles, u); },
          setSubscriptionPlans: (u) => { demoPlans = applyUpdater(demoPlans, u); },
          setSubscriptions: (u) => { demoSubscriptions = applyUpdater(demoSubscriptions, u); },
          setParentChildLinks: (u) => { demoLinks = applyUpdater(demoLinks, u); },
          setTrades: (u) => { demoTrades = applyUpdater(demoTrades, u); },
          setTradeMappings: (u) => { demoMappings = applyUpdater(demoMappings, u); },
          setSyncLogs: (u) => { demoSyncLogs = applyUpdater(demoSyncLogs, u); },
          setSystemHealth: (u) => { demoHealth = applyUpdater(demoHealth, u); },
          setNotifications: (u) => { demoNotifications = applyUpdater(demoNotifications, u); },
          addAuditLog: (entry) => {
            demoAuditLogs.unshift({
              ...entry,
              id: `audit_test_${demoAuditLogs.length + 1}`,
              timestamp: new Date().toISOString(),
            });
          },
        });

      const localOrderRes = buildLocalDemoActions().simulateParentOrder('XAUUSD', 'BUY', 0.5);
      assert.strictEqual(localOrderRes.success, true, 'simulateParentOrder must succeed in Local Demo Mode');
      assert.ok(typeof localOrderRes.ticket === 'number');
      assert.ok((localOrderRes.childCount ?? 0) >= 1, 'Local Demo order should mirror to connected demo child accounts');
      assert.ok(
        demoTrades.some((t) => t.ticket === localOrderRes.ticket && t.status === 'OPEN'),
        'Local Demo parent trade must be added as OPEN'
      );
      assert.ok(
        demoMappings.some((m) => m.parentTradeTicket === localOrderRes.ticket),
        'Local Demo trade mappings must be created'
      );
      assert.ok(demoAuditLogs.some((a) => a.action === 'SIMULATED_TRADE_DISPATCHED'));

      const localCloseRes = buildLocalDemoActions().simulateParentClose(localOrderRes.ticket!);
      assert.strictEqual(localCloseRes.success, true, 'simulateParentClose must succeed in Local Demo Mode');
      assert.strictEqual(localCloseRes.closedTicket, localOrderRes.ticket);
      const closedParent = demoTrades.find((t) => t.ticket === localOrderRes.ticket);
      assert.strictEqual(closedParent?.status, 'CLOSED');
      assert.ok(demoAuditLogs.some((a) => a.action === 'SIMULATED_TRADE_CLOSED'));

      const logsBeforeErr = demoSyncLogs.length;
      const notifsBeforeErr = demoNotifications.length;
      buildLocalDemoActions().simulateErrorEvent('disconnect');
      assert.strictEqual(demoSyncLogs.length, logsBeforeErr + 1);
      assert.strictEqual(demoNotifications.length, notifsBeforeErr + 1);
      assert.strictEqual(
        demoAccounts.find((a) => a.id === 'mt5_child_2')?.connectionStatus,
        'disconnected',
        'Local Demo disconnect simulation must update mt5_child_2'
      );

      resetStorageMetrics();
      const localSeedRes = buildLocalDemoActions().seedDemoAccounts();
      assert.strictEqual(
        localSeedRes.createdCount,
        STANDARD_DEMO_ACCOUNTS.length,
        'seedDemoAccounts must add missing standard demo accounts in Local Demo Mode'
      );
      assert.strictEqual(setItemCount, 2, 'seedDemoAccounts must persist accounts & users to localStorage in Local Demo Mode');
      assert.ok(storageMap.has('tradesync_mt5_accounts'));
      assert.ok(storageMap.has('tradesync_users'));

      resetStorageMetrics();
      buildLocalDemoActions().resetDemoData();
      assert.strictEqual(clearCount, 1, 'resetDemoData must clear localStorage in Local Demo Mode');
      assert.strictEqual(demoAccounts.length, INITIAL_MT5_ACCOUNTS.length);
      assert.strictEqual(demoTrades.length, INITIAL_OPEN_TRADES.length);
      assert.strictEqual(demoUsers.length, INITIAL_USERS.length);
      assert.strictEqual(demoCurrentUser.id, INITIAL_USERS[0].id);
    } finally {
      if (originalLocalStorage === undefined) {
        delete (globalThis as any).localStorage;
      } else {
        (globalThis as any).localStorage = originalLocalStorage;
      }
    }

    console.log('[PASS] FIX 4: Cloud Mode simulation/localStorage guards enforced and Local Demo Mode preserved.');

    // =========================================================================
    // FIX 5: PDF Point 10 Phase 1 Application Code Prerequisites
    // =========================================================================

    // 5a. Account-scoped GET /api/v1/bridge/trades?accountId=... RBAC + privacy
    const unauthAcctTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=${childAccId}`);
    assert.strictEqual(unauthAcctTradesRes.status, 401, 'Unauthenticated account trades request must return 401');

    const badUuidTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=not-a-uuid`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(badUuidTradesRes.status, 400, 'Malformed accountId query must return 400');

    const stuOwnAcctTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=${childAccId}`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stuOwnAcctTradesRes.status, 200);
    const stuOwnAcctTradesText = await stuOwnAcctTradesRes.text();
    const stuOwnAcctTradesJson = JSON.parse(stuOwnAcctTradesText);
    assert.strictEqual(stuOwnAcctTradesJson.trades.length, 2);
    const stuTrade55 = stuOwnAcctTradesJson.trades.find((t: any) => t.ticket === '55112233');
    assert.ok(stuTrade55);
    assert.strictEqual(stuTrade55.notes, 'TradeSync Copy');
    assert.ok(stuOwnAcctTradesJson.trades.every((t: any) => t.parent_ticket === undefined), 'parent_ticket must be stripped');
    assert.ok(stuOwnAcctTradesJson.trades.every((t: any) => t.mapping_id === undefined), 'mapping_id must be stripped');
    assert.ok(!stuOwnAcctTradesText.includes('88112233'), 'Parent ticket must not appear in scoped student trades');
    assert.ok(!stuOwnAcctTradesText.includes('99112233'), 'ACK parent ticket must not appear in scoped student trades');
    assert.ok(!stuOwnAcctTradesText.includes('map_secret_s1'), 'mapping_id must not appear in scoped student trades');
    assert.ok(!stuOwnAcctTradesText.includes(parentAccId), 'Parent account UUID must not appear in rejection_reason');

    const stuCrossAcctTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=${otherChildAccId}`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stuCrossAcctTradesRes.status, 403, 'Student must be blocked from reading another student account trades');

    const stuParentAcctTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=${parentAccId}`, {
      headers: { Authorization: 'Bearer jwt-trader' },
    });
    assert.strictEqual(stuParentAcctTradesRes.status, 403, 'Student must be blocked from reading mentor parent account trades');

    const mentorParentAcctTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=${parentAccId}`, {
      headers: { Authorization: 'Bearer jwt-mentor' },
    });
    assert.strictEqual(mentorParentAcctTradesRes.status, 200);
    const mentorParentAcctTradesJson = await mentorParentAcctTradesRes.json();
    assert.strictEqual(mentorParentAcctTradesJson.trades.length, 1);
    assert.strictEqual(mentorParentAcctTradesJson.trades[0].ticket, '88112233');

    const mentorChildAcctTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=${childAccId}`, {
      headers: { Authorization: 'Bearer jwt-mentor' },
    });
    assert.strictEqual(mentorChildAcctTradesRes.status, 200);
    const mentorChildAcctTradesJson = await mentorChildAcctTradesRes.json();
    assert.strictEqual(mentorChildAcctTradesJson.trades.length, 2);
    assert.ok(mentorChildAcctTradesJson.trades.some((t: any) => t.ticket === '55112233'));

    const unownedChildId = crypto.randomUUID();
    state.mt5_accounts.push({
      id: unownedChildId,
      user_id: crypto.randomUUID(),
      account_number: '77999999',
      broker_name: 'Demo Broker',
      broker_server: 'Demo-Server',
      account_role: 'child',
      account_type: 'demo',
      balance: 1000,
      equity: 1000,
      margin: 0,
      free_margin: 1000,
      currency: 'USD',
      leverage: 100,
      connection_status: 'connected',
      last_sync: nowIso,
      auto_trading_enabled: true,
    });
    const mentorUnassignedRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=${unownedChildId}`, {
      headers: { Authorization: 'Bearer jwt-mentor' },
    });
    assert.strictEqual(mentorUnassignedRes.status, 403, 'Mentor must be blocked from unassigned child account trades');

    const adminChildAcctTradesRes = await fetch(`${baseUrl}/api/v1/bridge/trades?accountId=${childAccId}`, {
      headers: { Authorization: 'Bearer jwt-admin' },
    });
    assert.strictEqual(adminChildAcctTradesRes.status, 200);
    const adminChildAcctTradesJson = await adminChildAcctTradesRes.json();
    const adminTrade55 = adminChildAcctTradesJson.trades.find((t: any) => t.ticket === '55112233');
    assert.strictEqual(adminTrade55?.mapping_id, 'map_secret_s1', 'Admin retains full mapping_id visibility');

    // 5b. mt5AdminService.getAccountTrades Cloud Mode + Local Demo Mode
    const svcStuTrades = await mt5AdminService.getAccountTrades(childAccId, true, [], {
      accessToken: 'jwt-trader',
      apiBaseUrl: baseUrl,
    });
    assert.strictEqual(svcStuTrades.length, 2);
    const svcStuTrade55 = svcStuTrades.find((t) => t.ticket === '55112233');
    assert.ok(svcStuTrade55);
    assert.strictEqual(svcStuTrade55.dataSource, 'supabase');
    assert.strictEqual(svcStuTrade55.notes, 'TradeSync Copy');
    assert.ok(!JSON.stringify(svcStuTrades).includes('88112233'), 'mt5AdminService.getAccountTrades must never expose parent ticket to student');
    assert.ok(!JSON.stringify(svcStuTrades).includes('99112233'), 'mt5AdminService.getAccountTrades must never expose ACK parent ticket to student');
    assert.ok(!JSON.stringify(svcStuTrades).includes('map_secret_s1'), 'mt5AdminService.getAccountTrades must never expose mapping_id to student');
    assert.ok(!JSON.stringify(svcStuTrades).includes(parentAccId), 'mt5AdminService.getAccountTrades must never expose parentAccountId');

    const svcStuCrossTrades = await mt5AdminService.getAccountTrades(
      otherChildAccId,
      true,
      [
        {
          id: 'demo-fallback-leak',
          ticket: 999999,
          accountId: otherChildAccId,
          symbol: 'EURUSD',
          type: 'BUY',
          lots: 1,
          openPrice: 1.1,
          currentPrice: 1.1,
          profit: 10,
          openTime: nowIso,
          status: 'OPEN',
        },
      ],
      { accessToken: 'jwt-trader', apiBaseUrl: baseUrl }
    );
    assert.strictEqual(svcStuCrossTrades.length, 0, 'Cloud Mode getAccountTrades must return [] on forbidden account and never fall back to demoTrades');

    const svcMentorParentTrades = await mt5AdminService.getAccountTrades(parentAccId, true, [], {
      accessToken: 'jwt-mentor',
      apiBaseUrl: baseUrl,
    });
    assert.strictEqual(svcMentorParentTrades.length, 1);
    assert.strictEqual(svcMentorParentTrades[0].ticket, '88112233');

    const svcAdminChildTrades = await mt5AdminService.getAccountTrades(childAccId, true, [], {
      accessToken: 'jwt-admin',
      apiBaseUrl: baseUrl,
    });
    assert.strictEqual(svcAdminChildTrades.length, 2);

    const svcLocalTrades = await mt5AdminService.getAccountTrades('demo_acc_1', false, [
      {
        id: 'local-t-1',
        ticket: 123456,
        accountId: 'demo_acc_1',
        symbol: 'XAUUSD',
        type: 'BUY',
        lots: 0.1,
        openPrice: 2650,
        currentPrice: 2652,
        profit: 20,
        openTime: nowIso,
        status: 'OPEN',
      },
    ]);
    assert.strictEqual(svcLocalTrades.length, 1);
    assert.strictEqual(svcLocalTrades[0].dataSource, 'demo_harness');

    // 5c. Legacy supabaseDataService direct browser trade methods disabled & static checks
    const disabledGetTrades = await supabaseDataService.getTrades();
    assert.strictEqual(disabledGetTrades.data, null);
    assert.ok(disabledGetTrades.error?.toLowerCase().includes('disabled'));

    const disabledAddTrade = await supabaseDataService.addTrade({} as any);
    assert.strictEqual(disabledAddTrade.data, null);
    assert.ok(disabledAddTrade.error?.toLowerCase().includes('disabled'));

    const disabledCloseTrade = await supabaseDataService.closeTrade('t1', 1.1, 10);
    assert.strictEqual(disabledCloseTrade.data, null);
    assert.ok(disabledCloseTrade.error?.toLowerCase().includes('disabled'));

    const adminSvcFile = fs.readFileSync(path.resolve(process.cwd(), 'src/services/mt5AdminService.ts'), 'utf8');
    const dataSvcFile = fs.readFileSync(path.resolve(process.cwd(), 'src/services/supabaseDataService.ts'), 'utf8');
    assert.strictEqual(adminSvcFile.includes(".from('trades')"), false, 'mt5AdminService must not directly query Supabase trades table');
    assert.strictEqual(dataSvcFile.includes(".from('trades')"), false, 'supabaseDataService must not directly query or write Supabase trades table');
    assert.strictEqual(dataSvcFile.includes(".from('mentor_assignments')"), false, 'supabaseDataService must not directly query mentor_assignments table');

    // 5d. Suspension reason PII removal & audit attribution preservation
    const suspTargetId = crypto.randomUUID();
    const suspChildId = crypto.randomUUID();
    const suspAssignId = crypto.randomUUID();
    state.profiles.push({
      id: suspTargetId,
      email: 'suspend.target@tradesync.local',
      full_name: 'Suspend Target',
      role: 'trader',
      status: 'active',
    });
    state.mt5_accounts.push({
      id: suspChildId,
      user_id: suspTargetId,
      account_number: '77888888',
      broker_name: 'Demo Broker',
      broker_server: 'Demo-Server',
      account_role: 'child',
      account_type: 'demo',
      balance: 1000,
      equity: 1000,
      margin: 0,
      free_margin: 1000,
      currency: 'USD',
      leverage: 100,
      connection_status: 'connected',
      last_sync: nowIso,
      auto_trading_enabled: true,
    });
    state.mentor_assignments.push({
      id: suspAssignId,
      mentor_id: mentorId,
      trader_id: suspTargetId,
      parent_account_id: parentAccId,
      child_account_id: suspChildId,
      status: 'active',
      lot_mode: 'parent_lot',
      lot_multiplier: 1.0,
      fixed_lot: 0.1,
      assigned_at: nowIso,
    });

    const suspendRes = await fetch(`${baseUrl}/api/admin/user-status`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer jwt-admin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserId: suspTargetId, status: 'suspended' }),
    });
    assert.strictEqual(suspendRes.status, 200);
    const updatedAssign = state.mentor_assignments.find((a) => a.id === suspAssignId);
    assert.ok(updatedAssign);
    assert.strictEqual(updatedAssign.status, 'suspended');
    assert.strictEqual(updatedAssign.suspended_by, adminId, 'suspended_by attribution must remain intact');
    assert.strictEqual(
      updatedAssign.suspension_reason,
      'Account status changed to suspended by administrator',
      'suspension_reason must use neutral action text without admin email or UUID'
    );
    assert.ok(!String(updatedAssign.suspension_reason).includes('admin@tradesync.local'));
    assert.ok(!String(updatedAssign.suspension_reason).includes(adminId));
    assert.ok(
      state.audit_logs.some((l) => l.action === 'ADMIN_USER_STATUS_CHANGED' && l.actor_id === adminId && l.target_id === suspTargetId),
      'Authorized audit_logs attribution must be preserved'
    );

    const legacySanitizedAssign = sanitizeAssignmentForStudent({
      id: suspAssignId,
      parent_account_id: parentAccId,
      suspended_by: adminId,
      suspension_reason: `Account status changed to suspended by admin admin@tradesync.local`,
    });
    assert.strictEqual(legacySanitizedAssign.parent_account_id, undefined);
    assert.strictEqual(legacySanitizedAssign.suspended_by, undefined);
    assert.strictEqual(legacySanitizedAssign.suspension_reason, 'Account status changed to suspended by administrator');

    const sanitizedTradeUnit = sanitizeTradeRowForStudent({
      id: 't-u-1',
      parent_ticket: '999888',
      mapping_id: 'map_999888',
      notes: 'Copy (M#999888)',
      rejection_reason: `Blocked by Parent #999888 ${adminId} admin@tradesync.local`,
    });
    assert.strictEqual((sanitizedTradeUnit as any).parent_ticket, undefined);
    assert.strictEqual((sanitizedTradeUnit as any).mapping_id, undefined);
    assert.strictEqual(sanitizedTradeUnit.notes, 'Copy');
    assert.ok(!String(sanitizedTradeUnit.rejection_reason).includes('999888'));
    assert.ok(!String(sanitizedTradeUnit.rejection_reason).includes(adminId));
    assert.ok(!String(sanitizedTradeUnit.rejection_reason).includes('admin@tradesync.local'));

    console.log('[PASS] FIX 5: Phase 1 Point 10 trades migration, legacy disables & suspension PII scrubbing verified.');
    console.log('\nALL P0 STUDENT PRIVACY & LOT ENFORCEMENT TESTS PASSED.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
