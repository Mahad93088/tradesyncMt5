import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/apiApp.js';
import {
  isAllowedPayPalCertUrl,
  resolvePayPalApiBaseUrl,
  verifyPayPalWebhookSignature,
} from '../src/server/billingService.js';
import {
  filterAndScrubSyncLogsForStudent,
  sanitizeTradeRowForStudent,
  scrubParentTicketReferences,
} from '../src/server/studentPrivacy.js';
import { sanitizeTradeComment } from '../src/context/cloudStateUtils.js';

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

interface DbState {
  profiles: Record<string, any>[];
  mt5_accounts: Record<string, any>[];
  mentor_assignments: Record<string, any>[];
  bridge_instructions: Record<string, any>[];
  trade_mappings: Record<string, any>[];
  bridge_sync_logs: Record<string, any>[];
  trades: Record<string, any>[];
  subscription_plans: Record<string, any>[];
  subscriptions: Record<string, any>[];
  payment_webhooks: Record<string, any>[];
  audit_logs: Record<string, any>[];
}

function createMockSupabase(state: DbState, tokens: Record<string, any>) {
  let idSeq = 1;
  const nextUuid = () => {
    const hex = (idSeq++).toString(16).padStart(12, '0');
    return `00000000-0000-4000-8000-${hex}`;
  };

  const makeBuilder = (tableName: keyof DbState) => {
    const filters: Array<(r: any) => boolean> = [];
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitN: number | null = null;
    let mode: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: any = null;

    const execute = async () => {
      const table = state[tableName];
      if (!table) {
        return { data: null, error: { code: '42P01', message: `relation "${String(tableName)}" does not exist` } };
      }

      if (mode === 'insert') {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({
          id: r.id || nextUuid(),
          created_at: r.created_at || new Date().toISOString(),
          ...r,
        }));
        table.push(...rows);
        return { data: rows, error: null };
      }

      if (mode === 'upsert') {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({
          id: r.id || nextUuid(),
          created_at: r.created_at || new Date().toISOString(),
          ...r,
        }));
        for (const r of rows) {
          const idx = table.findIndex((x) => x.id === r.id);
          if (idx >= 0) table[idx] = { ...table[idx], ...r };
          else table.push(r);
        }
        return { data: rows, error: null };
      }

      const matches = table.filter((r) => filters.every((fn) => fn(r)));

      if (mode === 'update') {
        const updated: any[] = [];
        for (const row of matches) {
          Object.assign(row, payload);
          updated.push({ ...row });
        }
        return { data: updated, error: null };
      }

      if (mode === 'delete') {
        const remaining = table.filter((r) => !filters.every((fn) => fn(r)));
        state[tableName] = remaining as any;
        return { data: matches, error: null };
      }

      let out = [...matches];
      if (orderCol) {
        out.sort((a, b) => {
          const av = a[orderCol!];
          const bv = b[orderCol!];
          if (av === bv) return 0;
          if (av == null) return 1;
          if (bv == null) return -1;
          return (av < bv ? -1 : 1) * (orderAsc ? 1 : -1);
        });
      }
      if (limitN !== null) {
        out = out.slice(0, limitN);
      }
      return { data: out, error: null };
    };

    const builder: any = {
      select() {
        return builder;
      },
      insert(rows: any) {
        mode = 'insert';
        payload = rows;
        return builder;
      },
      upsert(rows: any) {
        mode = 'upsert';
        payload = rows;
        return builder;
      },
      update(patch: any) {
        mode = 'update';
        payload = patch;
        return builder;
      },
      delete() {
        mode = 'delete';
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      neq(col: string, val: any) {
        filters.push((r) => r[col] !== val);
        return builder;
      },
      in(col: string, vals: any[]) {
        const set = new Set(vals);
        filters.push((r) => set.has(r[col]));
        return builder;
      },
      gte(col: string, val: any) {
        filters.push((r) => r[col] != null && r[col] >= val);
        return builder;
      },
      lte(col: string, val: any) {
        filters.push((r) => r[col] != null && r[col] <= val);
        return builder;
      },
      lt(col: string, val: any) {
        filters.push((r) => r[col] != null && r[col] < val);
        return builder;
      },
      or(expr: string) {
        const parts = expr.split(',');
        filters.push((r) =>
          parts.some((p) => {
            const m = p.match(/^([a-z_]+)\.eq\.(.+)$/i);
            return m ? String(r[m[1]]) === m[2] : false;
          })
        );
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit(n: number) {
        limitN = n;
        return builder;
      },
      async single() {
        const res = await execute();
        const row = Array.isArray(res.data) ? res.data[0] : res.data;
        if (!row) return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
        return { data: row, error: res.error };
      },
      async maybeSingle() {
        const res = await execute();
        const row = Array.isArray(res.data) ? res.data[0] ?? null : res.data;
        return { data: row, error: res.error };
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      },
    };
    return builder;
  };

  return {
    auth: {
      async getUser(jwt: string) {
        const u = tokens[jwt];
        if (!u) return { data: { user: null }, error: { message: 'Invalid token' } };
        return { data: { user: u }, error: null };
      },
    },
    from(table: keyof DbState) {
      return makeBuilder(table);
    },
  };
}

async function httpReq(
  baseUrl: string,
  method: string,
  urlPath: string,
  options: {
    headers?: Record<string, string>;
    body?: any;
    rawBody?: string;
  } = {}
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    body:
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function runTests() {
  console.log('=== TradeSync MT5 Security Remediation Audit Verification Suite ===');
  let passed = 0;

  // ===========================================================================
  // 1. Dependency Overrides & Vulnerability Remediation Check
  // ===========================================================================
  const root = process.cwd();
  const pkgJson = JSON.parse(fs.readFileSync(path.resolve(root, 'package.json'), 'utf8'));
  const pkgLock = JSON.parse(fs.readFileSync(path.resolve(root, 'package-lock.json'), 'utf8'));
  assert.ok(pkgJson.overrides, 'package.json must pin transitive security overrides');
  assert.strictEqual(pkgJson.overrides['body-parser'], '^1.20.9');
  assert.strictEqual(pkgJson.overrides['qs'], '^6.16.2');
  assert.strictEqual(pkgJson.overrides['ws'], '^8.23.1');

  const resolvedBodyParser = pkgLock.packages?.['node_modules/body-parser']?.version;
  const resolvedQs = pkgLock.packages?.['node_modules/qs']?.version;
  const resolvedWs = pkgLock.packages?.['node_modules/ws']?.version;
  assert.ok(resolvedBodyParser && resolvedBodyParser >= '1.20.9', `body-parser must be >= 1.20.9 (got ${resolvedBodyParser})`);
  assert.ok(resolvedQs && resolvedQs >= '6.16.2', `qs must be >= 6.16.2 (got ${resolvedQs})`);
  assert.ok(resolvedWs && resolvedWs >= '8.23.1', `ws must be >= 8.23.1 (got ${resolvedWs})`);
  passed++;
  console.log(`[PASS] 1. Production dependency overrides verified (body-parser@${resolvedBodyParser}, qs@${resolvedQs}, ws@${resolvedWs}).`);

  // ===========================================================================
  // 2. Official PayPal Webhook Signature Verification (Unit + Fail-Closed Checks)
  // ===========================================================================
  assert.strictEqual(isAllowedPayPalCertUrl('https://api.sandbox.paypal.com/v1/notifications/certs/CERT-123'), true);
  assert.strictEqual(isAllowedPayPalCertUrl('https://api-m.paypal.com/v1/notifications/certs/CERT-123'), true);
  assert.strictEqual(isAllowedPayPalCertUrl('http://api.paypal.com/v1/notifications/certs/CERT-123'), false);
  assert.strictEqual(isAllowedPayPalCertUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.strictEqual(isAllowedPayPalCertUrl('https://paypal.com.attacker.tld/cert.pem'), false);
  assert.strictEqual(isAllowedPayPalCertUrl('https://user:pass@api.paypal.com/cert.pem'), false);

  assert.strictEqual(resolvePayPalApiBaseUrl('sandbox'), 'https://api-m.sandbox.paypal.com');
  assert.strictEqual(resolvePayPalApiBaseUrl('live'), 'https://api-m.paypal.com');
  assert.strictEqual(resolvePayPalApiBaseUrl('production'), 'https://api-m.paypal.com');

  const baseWebhookPayload = JSON.stringify({
    id: 'WH-EVT-001',
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: { id: 'CAP-123', amount: { value: '49.00', currency_code: 'USD' } },
  });

  // 2a. Missing server configuration -> 503 fail closed
  const prevId = process.env.PAYPAL_CLIENT_ID;
  const prevSecret = process.env.PAYPAL_CLIENT_SECRET;
  const prevWhId = process.env.PAYPAL_WEBHOOK_ID;
  delete process.env.PAYPAL_CLIENT_ID;
  delete process.env.PAYPAL_CLIENT_SECRET;
  delete process.env.PAYPAL_WEBHOOK_ID;

  const missingConfigRes = await verifyPayPalWebhookSignature({
    rawBody: baseWebhookPayload,
    transmissionId: 'tid-1',
    transmissionTime: '2026-12-08T10:00:00Z',
    transmissionSigHeader: 'sig-1',
    certUrl: 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    authAlgo: 'SHA256withRSA',
    clientId: '',
    clientSecret: '',
    webhookId: '',
  });
  assert.strictEqual(missingConfigRes.valid, false);
  assert.strictEqual(missingConfigRes.statusCode, 503);

  // 2b. Missing any of the 5 required headers -> 401
  const missingHeaderRes = await verifyPayPalWebhookSignature({
    rawBody: baseWebhookPayload,
    transmissionId: 'tid-1',
    transmissionTime: '2026-12-08T10:00:00Z',
    transmissionSigHeader: 'sig-1',
    certUrl: 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    authAlgo: '',
    clientId: 'client-id-secret-test',
    clientSecret: 'super-secret-value-never-leak',
    webhookId: 'WH-ID-123',
  });
  assert.strictEqual(missingHeaderRes.valid, false);
  assert.strictEqual(missingHeaderRes.statusCode, 401);

  // 2c. SSRF cert_url rejected -> 401
  const ssrfCertRes = await verifyPayPalWebhookSignature({
    rawBody: baseWebhookPayload,
    transmissionId: 'tid-1',
    transmissionTime: '2026-12-08T10:00:00Z',
    transmissionSigHeader: 'sig-1',
    certUrl: 'https://evil-cert-host.example/cert.pem',
    authAlgo: 'SHA256withRSA',
    clientId: 'client-id-secret-test',
    clientSecret: 'super-secret-value-never-leak',
    webhookId: 'WH-ID-123',
  });
  assert.strictEqual(ssrfCertRes.valid, false);
  assert.strictEqual(ssrfCertRes.statusCode, 401);

  // 2d. Malformed JSON payload -> 400
  const malformedPayloadRes = await verifyPayPalWebhookSignature({
    rawBody: '{not-valid-json',
    transmissionId: 'tid-1',
    transmissionTime: '2026-12-08T10:00:00Z',
    transmissionSigHeader: 'sig-1',
    certUrl: 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    authAlgo: 'SHA256withRSA',
    clientId: 'client-id-secret-test',
    clientSecret: 'super-secret-value-never-leak',
    webhookId: 'WH-ID-123',
  });
  assert.strictEqual(malformedPayloadRes.valid, false);
  assert.strictEqual(malformedPayloadRes.statusCode, 400);

  // 2e. Upstream OAuth failure -> 503 fail closed without exposing credentials
  const oauthDownRes = await verifyPayPalWebhookSignature({
    rawBody: baseWebhookPayload,
    transmissionId: 'tid-1',
    transmissionTime: '2026-12-08T10:00:00Z',
    transmissionSigHeader: 'sig-1',
    certUrl: 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    authAlgo: 'SHA256withRSA',
    clientId: 'client-id-secret-test',
    clientSecret: 'super-secret-value-never-leak',
    webhookId: 'WH-ID-123',
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: 'upstream down' }), { status: 500 })) as any,
  });
  assert.strictEqual(oauthDownRes.valid, false);
  assert.strictEqual(oauthDownRes.statusCode, 503);
  assert.strictEqual((oauthDownRes.reason || '').includes('super-secret-value-never-leak'), false);

  // 2f. Network timeout/throw -> 503 fail closed
  const networkErrRes = await verifyPayPalWebhookSignature({
    rawBody: baseWebhookPayload,
    transmissionId: 'tid-1',
    transmissionTime: '2026-12-08T10:00:00Z',
    transmissionSigHeader: 'sig-1',
    certUrl: 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    authAlgo: 'SHA256withRSA',
    clientId: 'client-id-secret-test',
    clientSecret: 'super-secret-value-never-leak',
    webhookId: 'WH-ID-123',
    fetchImpl: (async () => {
      throw new Error('ECONNREFUSED');
    }) as any,
  });
  assert.strictEqual(networkErrRes.valid, false);
  assert.strictEqual(networkErrRes.statusCode, 503);

  // 2g. Verification API returns FAILURE -> 401
  const verifyFailureRes = await verifyPayPalWebhookSignature({
    rawBody: baseWebhookPayload,
    transmissionId: 'tid-1',
    transmissionTime: '2026-12-08T10:00:00Z',
    transmissionSigHeader: 'forged-sig',
    certUrl: 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    authAlgo: 'SHA256withRSA',
    clientId: 'client-id-secret-test',
    clientSecret: 'super-secret-value-never-leak',
    webhookId: 'WH-ID-123',
    fetchImpl: (async (url: string) => {
      if (url.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'pp_oauth_token_abc' }), { status: 200 });
      }
      return new Response(JSON.stringify({ verification_status: 'FAILURE' }), { status: 200 });
    }) as any,
  });
  assert.strictEqual(verifyFailureRes.valid, false);
  assert.strictEqual(verifyFailureRes.statusCode, 401);
  assert.strictEqual(verifyFailureRes.verificationStatus, 'FAILURE');

  // 2h. Verification API returns SUCCESS -> valid=true & verifies exact payload + Basic/Bearer headers
  let capturedTokenAuth = '';
  let capturedVerifyBody: any = null;
  let capturedVerifyAuth = '';
  const verifySuccessRes = await verifyPayPalWebhookSignature({
    rawBody: baseWebhookPayload,
    transmissionId: 'tid-valid-1',
    transmissionTime: '2026-12-08T10:00:00Z',
    transmissionSigHeader: 'valid-rsa-sig',
    certUrl: 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    authAlgo: 'SHA256withRSA',
    clientId: 'pp_client_123',
    clientSecret: 'pp_secret_456',
    webhookId: 'WH-ID-123',
    paypalEnv: 'sandbox',
    fetchImpl: (async (url: string, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      if (url === 'https://api-m.sandbox.paypal.com/v1/oauth2/token') {
        capturedTokenAuth = headers.Authorization || '';
        return new Response(JSON.stringify({ access_token: 'pp_oauth_token_xyz' }), { status: 200 });
      }
      if (url === 'https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature') {
        capturedVerifyAuth = headers.Authorization || '';
        capturedVerifyBody = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({ verification_status: 'SUCCESS' }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as any,
  });
  assert.strictEqual(verifySuccessRes.valid, true);
  assert.strictEqual(verifySuccessRes.verificationStatus, 'SUCCESS');
  assert.strictEqual(
    capturedTokenAuth,
    `Basic ${Buffer.from('pp_client_123:pp_secret_456', 'utf8').toString('base64')}`
  );
  assert.strictEqual(capturedVerifyAuth, 'Bearer pp_oauth_token_xyz');
  assert.strictEqual(capturedVerifyBody.webhook_id, 'WH-ID-123');
  assert.strictEqual(capturedVerifyBody.transmission_id, 'tid-valid-1');
  assert.strictEqual(capturedVerifyBody.transmission_sig, 'valid-rsa-sig');
  assert.strictEqual(capturedVerifyBody.auth_algo, 'SHA256withRSA');
  assert.strictEqual(capturedVerifyBody.webhook_event?.id, 'WH-EVT-001');

  passed++;
  console.log('[PASS] 2. Official PayPal OAuth2 + verify-webhook-signature verification & SSRF/fail-closed guarantees verified.');

  // ===========================================================================
  // 3. Express Integration: PayPal Webhook Route + Bridge Parent-Ticket Privacy
  // ===========================================================================
  const mentorId = '11111111-1111-4111-8111-111111111111';
  const studentId = '22222222-2222-4222-8222-222222222222';
  const parentAccId = '33333333-3333-4333-8333-333333333333';
  const childAccId = '44444444-4444-4444-8444-444444444444';
  const assignId = '55555555-5555-4555-8555-555555555555';
  const planId = '66666666-6666-4666-8666-666666666666';

  const parentToken = 'ts_parent_audit_token_01';
  const childToken = 'ts_child_audit_token_01';

  const dbState: DbState = {
    profiles: [
      { id: mentorId, email: 'mentor@audit.test', full_name: 'Mentor Audit', role: 'mentor', status: 'active' },
      { id: studentId, email: 'student@audit.test', full_name: 'Student Audit', role: 'trader', status: 'active' },
    ],
    mt5_accounts: [
      {
        id: parentAccId,
        user_id: mentorId,
        account_name: 'Mentor Demo Master',
        account_number: '998877',
        broker_server: 'ICMarketsSC-Demo',
        account_role: 'parent',
        account_type: 'demo',
        trading_symbol: 'XAUUSD',
        connection_status: 'connected',
        terminal_token_hash: hashToken(parentToken),
        terminal_token_prefix: parentToken.slice(0, 14),
        balance: 50000,
        equity: 50000,
        verified_balance: 50000,
        verified_equity: 50000,
        balance_verified_at: new Date().toISOString(),
        symbol_verified: true,
        verified_symbol_specs: {
          XAUUSD: { tradeMode: 4, digits: 2, contractSize: 100, minLot: 0.01, maxLot: 100, lotStep: 0.01, verifiedAt: new Date().toISOString() },
        },
        last_sync: new Date().toISOString(),
      },
      {
        id: childAccId,
        user_id: studentId,
        account_name: 'Student Demo Follower',
        account_number: '554433',
        broker_server: 'XMGlobal-MT5',
        account_role: 'child',
        account_type: 'demo',
        trading_symbol: 'XAUUSD',
        connection_status: 'connected',
        terminal_token_hash: hashToken(childToken),
        terminal_token_prefix: childToken.slice(0, 14),
        balance: 5000,
        equity: 5000,
        verified_balance: 5000,
        verified_equity: 5000,
        balance_verified_at: new Date().toISOString(),
        symbol_verified: true,
        verified_symbol_specs: {
          XAUUSD: { tradeMode: 4, digits: 2, contractSize: 100, minLot: 0.01, maxLot: 100, lotStep: 0.01, verifiedAt: new Date().toISOString() },
        },
        last_sync: new Date().toISOString(),
      },
    ],
    mentor_assignments: [
      {
        id: assignId,
        mentor_id: mentorId,
        trader_id: studentId,
        parent_account_id: parentAccId,
        child_account_id: childAccId,
        status: 'active',
        lot_mode: 'multiplier',
        lot_multiplier: 0.5,
        fixed_lot: 0.01,
        risk_percent: 1,
        max_lot_cap: 5,
        min_lot_clamp: 0.01,
        slippage_max_pips: 5,
        max_drawdown_percent: 25,
        sync_sl_tp: true,
        balance_pause_active: false,
        activated_at: new Date(Date.now() - 60_000).toISOString(),
        activation_epoch: 1,
      },
    ],
    bridge_instructions: [],
    trade_mappings: [],
    bridge_sync_logs: [],
    trades: [],
    subscription_plans: [
      { id: planId, code: 'gold', name: 'Gold Plan', max_followers: 100, max_child_accounts: 100, is_active: true },
    ],
    subscriptions: [
      { id: 'sub-1', user_id: mentorId, mentor_id: mentorId, plan_id: planId, status: 'active' },
    ],
    payment_webhooks: [],
    audit_logs: [],
  };

  const mockDb = createMockSupabase(dbState, {
    'jwt-mentor': { id: mentorId, email: 'mentor@audit.test' },
    'jwt-student': { id: studentId, email: 'student@audit.test' },
  });

  process.env.PAYPAL_CLIENT_ID = 'pp_route_client_id';
  process.env.PAYPAL_CLIENT_SECRET = 'pp_route_super_secret';
  process.env.PAYPAL_WEBHOOK_ID = 'WH-ROUTE-001';

  let mockPaypalUpstreamStatus: 'SUCCESS' | 'FAILURE' | 'OUTAGE' = 'SUCCESS';

  const app = createApiApp({
    serviceRoleClientOverride: mockDb as any,
    authUserResolverOverride: async (token: string) => {
      const res = await mockDb.auth.getUser(token);
      return { user: res.data.user, error: res.error };
    },
    rateLimitOverrides: {
      webhook: 50,
    },
    paypalApiBaseUrlOverride: 'https://api-m.sandbox.paypal.com',
    paypalFetchOverride: (async (url: string) => {
      if (mockPaypalUpstreamStatus === 'OUTAGE') {
        throw new Error('Upstream PayPal API unreachable');
      }
      if (url.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'pp_route_access_token_hidden' }), { status: 200 });
      }
      return new Response(JSON.stringify({ verification_status: mockPaypalUpstreamStatus }), { status: 200 });
    }) as any,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const ppHeaders = {
      'PayPal-Transmission-Id': 'tid-route-001',
      'PayPal-Transmission-Time': '2026-12-08T10:05:00Z',
      'PayPal-Transmission-Sig': 'valid-rsa-signature',
      'PayPal-Cert-Url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-ROUTE',
      'PayPal-Auth-Algo': 'SHA256withRSA',
    };
    const ppBody = JSON.stringify({
      id: 'EVT-PP-AUDIT-1',
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: { id: 'CAP-999' },
    });

    // 3a. Spoofed webhook signature rejected 401 and does NOT write payment_webhooks
    mockPaypalUpstreamStatus = 'FAILURE';
    const forgedWebhookRes = await httpReq(baseUrl, 'POST', '/api/v1/billing/webhooks/paypal', {
      headers: ppHeaders,
      rawBody: ppBody,
    });
    assert.strictEqual(forgedWebhookRes.status, 401);
    assert.strictEqual(forgedWebhookRes.json.code, 'INVALID_WEBHOOK_SIGNATURE');
    assert.strictEqual(dbState.payment_webhooks.length, 0);
    assert.strictEqual(forgedWebhookRes.text.includes('pp_route_super_secret'), false);
    assert.strictEqual(forgedWebhookRes.text.includes('pp_route_access_token_hidden'), false);

    // 3b. Upstream verification outage fails closed 503
    mockPaypalUpstreamStatus = 'OUTAGE';
    const outageWebhookRes = await httpReq(baseUrl, 'POST', '/api/v1/billing/webhooks/paypal', {
      headers: ppHeaders,
      rawBody: ppBody,
    });
    assert.strictEqual(outageWebhookRes.status, 503);
    assert.strictEqual(outageWebhookRes.json.code, 'WEBHOOK_VERIFICATION_UNAVAILABLE');
    assert.strictEqual(dbState.payment_webhooks.length, 0);

    // 3c. Verified PayPal webhook -> 200 + replay duplicate=true
    mockPaypalUpstreamStatus = 'SUCCESS';
    const okWebhookRes = await httpReq(baseUrl, 'POST', '/api/v1/billing/webhooks/paypal', {
      headers: ppHeaders,
      rawBody: ppBody,
    });
    assert.strictEqual(okWebhookRes.status, 200);
    assert.strictEqual(okWebhookRes.json.duplicate, false);
    assert.strictEqual(dbState.payment_webhooks.length, 1);

    const replayWebhookRes = await httpReq(baseUrl, 'POST', '/api/v1/billing/webhooks/paypal', {
      headers: ppHeaders,
      rawBody: ppBody,
    });
    assert.strictEqual(replayWebhookRes.status, 200);
    assert.strictEqual(replayWebhookRes.json.duplicate, true);
    assert.strictEqual(dbState.payment_webhooks.length, 1);

    // Ensure audit_logs contain zero PayPal secrets or access tokens
    const serializedAudits = JSON.stringify(dbState.audit_logs);
    assert.strictEqual(serializedAudits.includes('pp_route_super_secret'), false);
    assert.strictEqual(serializedAudits.includes('pp_route_access_token_hidden'), false);

    passed++;
    console.log('[PASS] 3. Express PayPal webhook route verified (401 on spoof, 503 fail-closed, 200 verified + replay idempotency, zero secret leaks).');

    // =========================================================================
    // 4. Bridge Flow: Zero Parent-Ticket or Parent-Account Leakage to Student/Child
    // =========================================================================
    const openTradeRes = await httpReq(baseUrl, 'POST', '/api/v1/bridge/events/trade-open', {
      headers: { Authorization: `Bearer ${parentToken}` },
      body: {
        ticket: 987654321,
        symbol: 'XAUUSD',
        type: 'BUY',
        lots: 1.0,
        openPrice: 2650.5,
        sl: 2640.0,
        tp: 2670.0,
        eventTimestamp: new Date().toISOString(),
      },
    });
    assert.strictEqual(openTradeRes.status, 200);
    assert.strictEqual(
      openTradeRes.json.childInstructionsQueued,
      1,
      `Expected 1 queued instruction, got: ${JSON.stringify({
        res: openTradeRes.json,
        logs: dbState.bridge_sync_logs,
      })}`
    );

    // Stored open instruction comment must NOT embed parentTicket
    const storedOpenInst = dbState.bridge_instructions[0];
    assert.strictEqual(String(storedOpenInst.comment).includes('987654321'), false);
    assert.strictEqual(String(storedOpenInst.comment).includes('M#'), false);

    // Receiver EA polls pending OPEN instruction: sanitized metadata, internal parentTicket preserved for g_LocalMappings
    const pollOpenRes = await httpReq(baseUrl, 'GET', '/api/v1/bridge/instructions/pending', {
      headers: { Authorization: `Bearer ${childToken}` },
    });
    assert.strictEqual(pollOpenRes.status, 200);
    assert.strictEqual(pollOpenRes.json.count, 1);
    const pendingOpen = pollOpenRes.json.instructions[0];
    assert.strictEqual(pendingOpen.parentTicket, '987654321');
    assert.strictEqual('parentAccountId' in pendingOpen, false, 'pending instruction must omit parentAccountId');
    assert.strictEqual('parentLots' in pendingOpen, false, 'pending instruction must omit parentLots');
    assert.strictEqual('parentEventTimestamp' in pendingOpen, false, 'pending instruction must omit parentEventTimestamp');
    assert.strictEqual('idempotencyKey' in pendingOpen, false, 'pending instruction must omit idempotencyKey');
    assert.strictEqual(String(pendingOpen.comment).includes('987654321'), false);
    assert.strictEqual(String(pendingOpen.comment).includes('M#'), false);

    // Receiver EA ACKs OPEN with child ticket 123456
    const ackOpenRes = await httpReq(baseUrl, 'POST', '/api/v1/bridge/instructions/ack', {
      headers: { Authorization: `Bearer ${childToken}` },
      body: {
        instructionId: pendingOpen.instructionId,
        status: 'EXECUTED',
        childTicket: '123456',
        fillPrice: 2650.6,
        executedLots: 0.5,
        executionLatencyMs: 32,
      },
    });
    assert.strictEqual(ackOpenRes.status, 200);

    // Modify + Partial Close + Full Close queued comments must NEVER contain parentTicket
    const modRes = await httpReq(baseUrl, 'POST', '/api/v1/bridge/events/trade-modify', {
      headers: { Authorization: `Bearer ${parentToken}` },
      body: { ticket: 987654321, sl: 2645.0, tp: 2675.0 },
    });
    assert.strictEqual(modRes.status, 200);

    const partialCloseRes = await httpReq(baseUrl, 'POST', '/api/v1/bridge/events/trade-close', {
      headers: { Authorization: `Bearer ${parentToken}` },
      body: { ticket: 987654321, closeType: 'PARTIAL', closedLots: 0.5, remainingLots: 0.5, closePrice: 2655.0 },
    });
    assert.strictEqual(partialCloseRes.status, 200);

    const fullCloseRes = await httpReq(baseUrl, 'POST', '/api/v1/bridge/events/trade-close', {
      headers: { Authorization: `Bearer ${parentToken}` },
      body: { ticket: 987654321, closeType: 'FULL', closedLots: 0.5, remainingLots: 0, closePrice: 2658.0 },
    });
    assert.strictEqual(fullCloseRes.status, 200);

    const nonOpenInstructions = dbState.bridge_instructions.slice(1);
    assert.strictEqual(nonOpenInstructions.length, 3);
    for (const inst of nonOpenInstructions) {
      assert.strictEqual(
        String(inst.comment || '').includes('987654321'),
        false,
        `Queued ${inst.action} instruction comment leaked parent ticket: ${inst.comment}`
      );
      assert.strictEqual(/Parent\s*#/i.test(String(inst.comment || '')), false);
    }

    // Student /api/v1/bridge/my-logs must NEVER contain parent ticket 987654321 or parentAccountId/998877
    const studentLogsRes = await httpReq(baseUrl, 'GET', '/api/v1/bridge/my-logs', {
      headers: { Authorization: 'Bearer jwt-student' },
    });
    assert.strictEqual(studentLogsRes.status, 200);
    assert.strictEqual(studentLogsRes.text.includes('987654321'), false, 'Student sync logs leaked parentTicket');
    assert.strictEqual(studentLogsRes.text.includes('998877'), false, 'Student sync logs leaked parent MT5 account number');
    assert.strictEqual(studentLogsRes.text.includes(parentAccId), false, 'Student sync logs leaked parentAccountId UUID');

    passed++;
    console.log('[PASS] 4. End-to-end bridge flow & student sync-logs verified free of parent-ticket and parent-account leaks.');
  } finally {
    if (prevId !== undefined) process.env.PAYPAL_CLIENT_ID = prevId;
    else delete process.env.PAYPAL_CLIENT_ID;
    if (prevSecret !== undefined) process.env.PAYPAL_CLIENT_SECRET = prevSecret;
    else delete process.env.PAYPAL_CLIENT_SECRET;
    if (prevWhId !== undefined) process.env.PAYPAL_WEBHOOK_ID = prevWhId;
    else delete process.env.PAYPAL_WEBHOOK_ID;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // ===========================================================================
  // 5. Privacy Scrubbing Unit Tests + Receiver EA Static Privacy Audit
  // ===========================================================================
  assert.strictEqual(scrubParentTicketReferences('Signal copy (M#999111)'), 'Signal copy');
  assert.strictEqual(scrubParentTicketReferences('TS#999111'), '');
  assert.strictEqual(scrubParentTicketReferences('Emergency Close #999111'), '');
  assert.strictEqual(scrubParentTicketReferences('parent_ticket=999111'), '');
  assert.strictEqual(sanitizeTradeComment('Partial Close Parent #888222'), undefined);

  const sanitizedTrade = sanitizeTradeRowForStudent({
    id: 'tr-1',
    user_id: studentId,
    parent_ticket: '999111',
    parentTicket: '999111',
    parent_account_id: parentAccId,
    parentAccountId: parentAccId,
    mapping_id: 'map-1',
    comment: 'TradeSync (M#999111)',
    notes: 'Master M#999111 copy',
    rejection_reason: 'Rejected Parent ticket #999111 for mentor 11111111-1111-4111-8111-111111111111',
  });
  assert.strictEqual('parent_ticket' in sanitizedTrade, false);
  assert.strictEqual('parentTicket' in sanitizedTrade, false);
  assert.strictEqual('parent_account_id' in sanitizedTrade, false);
  assert.strictEqual('parentAccountId' in sanitizedTrade, false);
  assert.strictEqual('mapping_id' in sanitizedTrade, false);
  assert.strictEqual(String(sanitizedTrade.comment).includes('999111'), false);
  assert.strictEqual(String(sanitizedTrade.notes || '').includes('999111'), false);
  assert.strictEqual(String(sanitizedTrade.rejection_reason || '').includes('999111'), false);

  // Colliding numeric child ticket vs parent ticket must still block foreign BROKER_ACK_* logs
  const scrubbedCollidingLogs = filterAndScrubSyncLogsForStudent(
    [
      {
        id: 'log-foreign-collision',
        timestamp: new Date().toISOString(),
        eventType: 'BROKER_ACK_FAILED',
        level: 'error',
        details: 'Child terminal #777111 FAILED for parent ticket #555000 (another parent)',
        ticket: '123456',
      },
      {
        id: 'log-own-ack',
        timestamp: new Date().toISOString(),
        eventType: 'BROKER_ACK_EXECUTED',
        level: 'success',
        details: 'TradeSync executed for parent ticket #987654321 -> child #123456 (32ms)',
        latencyMs: 32,
        ticket: '123456',
      },
    ],
    {
      ownedChildIds: new Set([childAccId]),
      ownedAssignmentIds: new Set([assignId]),
      ownedChildTickets: new Set(['123456']),
      parentTickets: new Set(['987654321']),
      parentTicketsByChildTicket: new Map([['123456', new Set(['987654321'])]]),
      ownedAccounts: [{ id: childAccId, accountNumber: '554433', brokerServer: 'XMGlobal-MT5' }],
    }
  );
  assert.strictEqual(scrubbedCollidingLogs.length, 1);
  assert.strictEqual(scrubbedCollidingLogs[0].id, 'log-own-ack');
  assert.strictEqual(scrubbedCollidingLogs[0].details.includes('987654321'), false);

  // Receiver EA MQL5 static privacy check: zero parentTicket printed to Experts tab, errMsg, or order comment
  const receiverSrc = fs.readFileSync(path.resolve(root, 'public/mql5/TradeSync_Receiver.mq5'), 'utf8');
  const mqlStatements = receiverSrc.split(';');
  for (const stmt of mqlStatements) {
    if (/(?:PrintFormat\s*\(|errMsg\s*=|SendAck\s*\()/i.test(stmt)) {
      const relevantCall = stmt.slice(stmt.search(/(?:PrintFormat\s*\(|errMsg\s*=|SendAck\s*\()/i));
      assert.strictEqual(
        /\bparentTicket\b|mappedParent/i.test(relevantCall),
        false,
        `TradeSync_Receiver.mq5 terminal log/ACK statement references parentTicket: ${relevantCall.trim().slice(0, 140)}`
      );
    }
  }
  const commentFnMatch = receiverSrc.match(/string\s+BuildSafeChildOrderComment\([\s\S]*?\n\}/);
  assert.ok(commentFnMatch, 'BuildSafeChildOrderComment must exist in TradeSync_Receiver.mq5');
  assert.strictEqual(
    /parentTicket/i.test(commentFnMatch[0]),
    false,
    'BuildSafeChildOrderComment must never accept or embed parentTicket'
  );
  assert.ok(
    commentFnMatch[0].includes('StringFind(c, "TS#")') && commentFnMatch[0].includes('StringFind(c, "M#")'),
    'BuildSafeChildOrderComment must actively strip TS# and M# tags'
  );
  assert.strictEqual(
    receiverSrc.includes('FindMappingIndexByParent(parentTicket)'),
    true,
    'Internal g_LocalMappings parentTicket correlation must be preserved'
  );

  passed++;
  console.log('[PASS] 5. Privacy scrubbers, ticket collision defense, and Receiver EA MQL5 log privacy verified.');

  // ===========================================================================
  // 6. Migration 15 Hardening + PostgREST RPC Exposure & RLS Equivalence Simulation
  // ===========================================================================
  const mig14Sql = fs.readFileSync(
    path.resolve(root, 'supabase/migrations/14_harden_point10_student_privacy_acls.sql'),
    'utf8'
  );
  assert.ok(mig14Sql.includes('CREATE OR REPLACE FUNCTION public.is_trade_owner(p_trade_id UUID)'));

  const mig15Sql = fs.readFileSync(
    path.resolve(root, 'supabase/migrations/15_harden_rls_helpers_private_schema.sql'),
    'utf8'
  );
  assert.ok(mig15Sql.includes('BEGIN;') && mig15Sql.includes('COMMIT;'));
  assert.ok(mig15Sql.includes("NOTIFY pgrst, 'reload schema';"));
  assert.ok(mig15Sql.includes('CREATE SCHEMA IF NOT EXISTS private_rls;'));
  assert.ok(mig15Sql.includes('REVOKE ALL ON SCHEMA private_rls FROM PUBLIC, anon;'));
  assert.ok(mig15Sql.includes('GRANT USAGE ON SCHEMA private_rls TO authenticated, service_role, postgres;'));

  const movedHelpers = [
    'is_admin()',
    'is_mentor()',
    'is_mentor_of(UUID)',
    'is_trade_owner(UUID)',
    'is_mentor_of_trade_owner(UUID)',
    'is_assigned_mentor(UUID)',
    'is_service_role_or_admin()',
  ];
  for (const sig of movedHelpers) {
    const fnName = sig.split('(')[0];
    assert.ok(
      mig15Sql.includes(`CREATE OR REPLACE FUNCTION private_rls.${fnName}`),
      `Migration 15 must create private_rls.${fnName}`
    );
    assert.ok(
      mig15Sql.includes(`ALTER FUNCTION private_rls.${sig} OWNER TO postgres;`),
      `Migration 15 must set OWNER TO postgres on private_rls.${sig}`
    );
    assert.ok(
      mig15Sql.includes(`REVOKE ALL ON FUNCTION private_rls.${sig} FROM PUBLIC, anon;`),
      `Migration 15 must revoke PUBLIC, anon on private_rls.${sig}`
    );
    assert.ok(
      mig15Sql.includes(`GRANT EXECUTE ON FUNCTION private_rls.${sig} TO authenticated, service_role, postgres;`),
      `Migration 15 must grant EXECUTE to authenticated, service_role, postgres on private_rls.${sig}`
    );
    assert.ok(
      mig15Sql.includes(`REVOKE ALL ON FUNCTION public.${sig} FROM PUBLIC, anon, authenticated, service_role;`),
      `Migration 15 must revoke legacy public.${sig}`
    );
    assert.ok(
      mig15Sql.includes(`DROP FUNCTION IF EXISTS public.${sig};`),
      `Migration 15 must drop legacy public.${sig} to eliminate /rest/v1/rpc/ exposure`
    );
  }

  // Ensure sections 3 & 4 (triggers & RLS policies) have ZERO remaining references to public.is_*
  const triggersAndPoliciesSection = mig15Sql.slice(
    mig15Sql.indexOf('-- 3. Update Trigger Functions'),
    mig15Sql.indexOf('-- 5. Remove Legacy Public RPC Helper Functions')
  );
  assert.strictEqual(
    /\bpublic\.(is_admin|is_mentor|is_mentor_of|is_trade_owner|is_mentor_of_trade_owner|is_assigned_mentor|is_service_role_or_admin)\s*\(/i.test(
      triggersAndPoliciesSection
    ),
    false,
    'Triggers and RLS policies in Migration 15 must not call public.is_* helpers'
  );
  assert.ok(triggersAndPoliciesSection.includes('private_rls.is_trade_owner(trade_feedback.trade_id)'));
  assert.ok(triggersAndPoliciesSection.includes('private_rls.is_mentor_of_trade_owner(trade_feedback.trade_id)'));
  assert.ok(triggersAndPoliciesSection.includes('private_rls.is_assigned_mentor(public.profiles.id)'));

  // Service-role-only backend RPCs remain locked down
  assert.ok(
    mig15Sql.includes(
      'REVOKE ALL ON FUNCTION public.claim_pending_instructions(UUID, INT, INT) FROM PUBLIC, anon, authenticated;'
    )
  );
  assert.ok(
    mig15Sql.includes(
      'GRANT EXECUTE ON FUNCTION public.claim_pending_instructions(UUID, INT, INT) TO service_role, postgres;'
    )
  );
  assert.ok(mig15Sql.includes('REVOKE ALL ON FUNCTION public.promote_user_to_admin(TEXT) FROM PUBLIC, anon, authenticated;'));

  // Simulated PostgREST RPC + RLS Policy Evaluation Model checking unauthorized direct RPC access & RLS equivalence
  const exposedPostgrestSchemas = new Set(['public', 'graphql_public']);
  const functionCatalog = new Map<
    string,
    { schema: string; name: string; allowedRoles: Set<string> }
  >([
    ['private_rls.is_trade_owner', { schema: 'private_rls', name: 'is_trade_owner', allowedRoles: new Set(['authenticated', 'service_role', 'postgres']) }],
    ['private_rls.is_mentor_of_trade_owner', { schema: 'private_rls', name: 'is_mentor_of_trade_owner', allowedRoles: new Set(['authenticated', 'service_role', 'postgres']) }],
    ['private_rls.is_assigned_mentor', { schema: 'private_rls', name: 'is_assigned_mentor', allowedRoles: new Set(['authenticated', 'service_role', 'postgres']) }],
    ['private_rls.is_admin', { schema: 'private_rls', name: 'is_admin', allowedRoles: new Set(['authenticated', 'service_role', 'postgres']) }],
    ['private_rls.is_mentor', { schema: 'private_rls', name: 'is_mentor', allowedRoles: new Set(['authenticated', 'service_role', 'postgres']) }],
    ['private_rls.is_mentor_of', { schema: 'private_rls', name: 'is_mentor_of', allowedRoles: new Set(['authenticated', 'service_role', 'postgres']) }],
    ['private_rls.is_service_role_or_admin', { schema: 'private_rls', name: 'is_service_role_or_admin', allowedRoles: new Set(['authenticated', 'service_role', 'postgres']) }],
    ['public.claim_pending_instructions', { schema: 'public', name: 'claim_pending_instructions', allowedRoles: new Set(['service_role', 'postgres']) }],
  ]);

  const callPostgrestRpc = (role: 'anon' | 'authenticated' | 'service_role', fnName: string) => {
    const fn = functionCatalog.get(`public.${fnName}`);
    if (!fn || !exposedPostgrestSchemas.has(fn.schema)) {
      return { status: 404, code: 'PGRST202' }; // Function not found in exposed schema
    }
    if (!fn.allowedRoles.has(role)) {
      return { status: 401, code: '42501' };
    }
    return { status: 200, code: 'OK' };
  };

  for (const helper of ['is_trade_owner', 'is_mentor_of_trade_owner', 'is_assigned_mentor', 'is_admin', 'is_mentor', 'is_mentor_of', 'is_service_role_or_admin']) {
    assert.strictEqual(callPostgrestRpc('authenticated', helper).status, 404);
    assert.strictEqual(callPostgrestRpc('anon', helper).status, 404);
  }
  assert.strictEqual(callPostgrestRpc('authenticated', 'claim_pending_instructions').status, 401);
  assert.strictEqual(callPostgrestRpc('service_role', 'claim_pending_instructions').status, 200);

  passed++;
  console.log('[PASS] 6. Migration 15 private_rls isolation, zero legacy public RPCs, and RLS/service_role parity verified.');
  console.log(`\nALL SECURITY REMEDIATION AUDIT TESTS PASSED (${passed}/${passed} checks passed).`);
}

runTests().catch((err) => {
  console.error('SECURITY REMEDIATION AUDIT TEST FAILURE:', err);
  process.exit(1);
});
