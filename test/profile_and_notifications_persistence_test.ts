import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '../src/server/apiApp.js';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_TIMEZONE,
  areNotificationPreferencesEqual,
  normalizeNotificationPreferences,
  resolveProfileSettings,
  validateProfileSettingsInput,
} from '../src/lib/profileSettings.js';

function makeMockBackend(options?: {
  failProfileUpdateForIds?: Set<string>;
  failAuthMetadataUpdateForIds?: Set<string>;
}) {
  const state = {
    profiles: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        email: 'admin@tradesync.example',
        full_name: 'Admin One',
        phone: '+1 555 100 0001',
        avatar_url: '',
        role: 'admin',
        status: 'active',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'mentor@tradesync.example',
        full_name: 'Mentor One',
        phone: '+44 20 7946 0002',
        avatar_url: '',
        role: 'mentor',
        status: 'active',
        created_at: '2026-01-02T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        email: 'student@tradesync.example',
        full_name: 'Student One',
        phone: '',
        avatar_url: '',
        role: 'trader',
        status: 'active',
        created_at: '2026-01-03T00:00:00.000Z',
        updated_at: '2026-01-03T00:00:00.000Z',
      },
    ] as Record<string, any>[],
    authUsers: new Map<string, { id: string; email: string; user_metadata: Record<string, any> }>([
      [
        '11111111-1111-4111-8111-111111111111',
        { id: '11111111-1111-4111-8111-111111111111', email: 'admin@tradesync.example', user_metadata: { full_name: 'Admin One' } },
      ],
      [
        '22222222-2222-4222-8222-222222222222',
        { id: '22222222-2222-4222-8222-222222222222', email: 'mentor@tradesync.example', user_metadata: { full_name: 'Mentor One' } },
      ],
      [
        '33333333-3333-4333-8333-333333333333',
        { id: '33333333-3333-4333-8333-333333333333', email: 'student@tradesync.example', user_metadata: { full_name: 'Student One' } },
      ],
    ]),
    audit_logs: [] as Record<string, any>[],
  };

  const applyFilters = (
    rows: Record<string, any>[],
    filters: Array<{ op: string; col: string; val: any }>
  ) =>
    rows.filter((row) =>
      filters.every((f) => {
        if (f.op === 'eq') return row[f.col] === f.val;
        if (f.op === 'neq') return row[f.col] !== f.val;
        return true;
      })
    );

  const client: any = {
    auth: {
      admin: {
        async getUserById(userId: string) {
          const u = state.authUsers.get(userId);
          if (!u) return { data: { user: null }, error: { message: 'User not found' } };
          return {
            data: { user: { id: u.id, email: u.email, user_metadata: { ...u.user_metadata } } },
            error: null,
          };
        },
        async updateUserById(userId: string, attrs: { user_metadata?: Record<string, any> }) {
          if (options?.failAuthMetadataUpdateForIds?.has(userId)) {
            return { data: { user: null }, error: { message: 'Simulated Auth metadata persistence failure' } };
          }
          const u = state.authUsers.get(userId);
          if (!u) return { data: { user: null }, error: { message: 'User not found' } };
          u.user_metadata = { ...(attrs.user_metadata || {}) };
          return {
            data: { user: { id: u.id, email: u.email, user_metadata: { ...u.user_metadata } } },
            error: null,
          };
        },
      },
    },
    from(tableName: 'profiles' | 'audit_logs') {
      const filters: Array<{ op: string; col: string; val: any }> = [];
      let mode: 'select' | 'insert' | 'update' = 'select';
      let payload: any = null;

      const execute = async () => {
        const table = state[tableName];
        if (!table) return { data: null, error: { message: `Unknown table ${tableName}` } };

        if (mode === 'insert') {
          const items = Array.isArray(payload) ? payload : [payload];
          const inserted = items.map((item) => {
            const copy = { id: item.id || crypto.randomUUID(), ...item };
            table.push(copy);
            return { ...copy };
          });
          return { data: inserted, error: null };
        }

        if (mode === 'update') {
          const targetFilter = filters.find((f) => f.op === 'eq' && f.col === 'id');
          if (
            tableName === 'profiles' &&
            targetFilter &&
            options?.failProfileUpdateForIds?.has(targetFilter.val)
          ) {
            return { data: null, error: { message: 'Simulated PostgreSQL update failure' } };
          }
          const matched = applyFilters(table, filters);
          for (const row of matched) Object.assign(row, payload);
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
        eq(col: string, val: any) {
          filters.push({ op: 'eq', col, val });
          return builder;
        },
        async maybeSingle() {
          const res = await execute();
          if (res.error) return res;
          return { data: res.data && res.data.length > 0 ? res.data[0] : null, error: null };
        },
        async single() {
          const res = await execute();
          if (res.error) return res;
          if (!res.data || res.data.length === 0) {
            return { data: null, error: { message: 'No rows found', code: 'PGRST116' } };
          }
          return { data: res.data[0], error: null };
        },
        then(resolve: any, reject: any) {
          return execute().then(resolve, reject);
        },
      };

      return builder;
    },
  };

  return { state, client };
}

async function runTests() {
  console.log('=== TradeSync MT5 Profile & Notification Settings Persistence Tests ===\n');

  // 1. Unit tests for normalization & validation helpers
  assert.strictEqual(validateProfileSettingsInput({}).valid, false);
  assert.strictEqual(validateProfileSettingsInput({ fullName: 'A' }).valid, false);
  assert.strictEqual(
    validateProfileSettingsInput({
      fullName: '  Jane Trader  ',
      phone: ' +1 555 222 3333 ',
      timezone: 'UTC-5 (New York / EST)',
      notificationPreferences: { tradeExecutionAlerts: false },
    }).valid,
    true
  );
  assert.deepStrictEqual(
    normalizeNotificationPreferences({ dailyPerformanceDigest: true }),
    {
      tradeExecutionAlerts: true,
      terminalConnectionAlerts: true,
      dailyPerformanceDigest: true,
    }
  );
  assert.strictEqual(
    areNotificationPreferencesEqual(
      { tradeExecutionAlerts: false, terminalConnectionAlerts: true, dailyPerformanceDigest: true },
      { tradeExecutionAlerts: false, terminalConnectionAlerts: true, dailyPerformanceDigest: true }
    ),
    true
  );
  const emptyPhoneResolved = resolveProfileSettings({
    profileRow: { email: 'test@example.com', full_name: 'Test User', phone: '' },
    userMetadata: { phone: '+1 999 999 9999', timezone: 'UTC+8 (Singapore / HK)' },
  });
  assert.strictEqual(emptyPhoneResolved.phone, '', 'Explicit empty string phone on profile must not fall back to stale metadata');
  assert.strictEqual(emptyPhoneResolved.timezone, 'UTC+8 (Singapore / HK)');
  console.log('[PASS] 1. Profile settings validation, normalization, and resolution helpers behave accurately.');

  // 2. Express API integration tests (all 3 roles + isolation + failure handling + reload simulation)
  const failProfileIds = new Set<string>();
  const failMetadataIds = new Set<string>();
  const { state, client } = makeMockBackend({
    failProfileUpdateForIds: failProfileIds,
    failAuthMetadataUpdateForIds: failMetadataIds,
  });

  const tokenToUser: Record<string, string> = {
    'token-admin': '11111111-1111-4111-8111-111111111111',
    'token-mentor': '22222222-2222-4222-8222-222222222222',
    'token-student': '33333333-3333-4333-8333-333333333333',
    'token-missing-profile': '44444444-4444-4444-8444-444444444444',
  };

  const app = createApiApp({
    serviceRoleClientOverride: client,
    supabaseUrlOverride: 'https://mock-project.supabase.co',
    publishableKeyOverride: 'mock-anon-publishable-key-1234567890',
    authUserResolverOverride: async (token: string) => {
      const uid = tokenToUser[token];
      if (!uid) return { user: null, error: { message: 'Invalid token' } };
      const authRec = state.authUsers.get(uid);
      return {
        user: {
          id: uid,
          email: authRec?.email || `${uid}@example.com`,
          user_metadata: authRec?.user_metadata || {},
        },
        error: null,
      };
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 2a. Unauthenticated requests are rejected (401)
    const unauthGet = await fetch(`${baseUrl}/api/v1/profile/me`);
    assert.strictEqual(unauthGet.status, 401);
    const unauthPut = await fetch(`${baseUrl}/api/v1/profile/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Hacker' }),
    });
    assert.strictEqual(unauthPut.status, 401);
    console.log('[PASS] 2a. Unauthenticated GET/PUT /api/v1/profile/me requests fail closed with HTTP 401.');

    // 2b. Missing profile record is safely handled (403/404, no crash)
    const missingGet = await fetch(`${baseUrl}/api/v1/profile/me`, {
      headers: { Authorization: 'Bearer token-missing-profile' },
    });
    assert.strictEqual(missingGet.status, 403);
    const missingJson: any = await missingGet.json();
    assert.strictEqual(missingJson.success, false);
    console.log('[PASS] 2b. Missing profile record returns structured HTTP 403 error safely.');

    // 2c. Persistence across all 3 roles (admin, mentor, trader) and simulated reload/re-login
    const roleScenarios = [
      {
        label: 'Super Admin',
        token: 'token-admin',
        id: '11111111-1111-4111-8111-111111111111',
        role: 'admin',
        fullName: 'David Miller Updated',
        phone: '+1 555 888 9999',
        timezone: 'UTC-5 (New York / EST)',
        notificationPreferences: {
          tradeExecutionAlerts: false,
          terminalConnectionAlerts: true,
          dailyPerformanceDigest: true,
        },
      },
      {
        label: 'Mentor',
        token: 'token-mentor',
        id: '22222222-2222-4222-8222-222222222222',
        role: 'mentor',
        fullName: 'Alex Vance Pro',
        phone: '+44 20 7946 5555',
        timezone: 'UTC+1 (Frankfurt / CET)',
        notificationPreferences: {
          tradeExecutionAlerts: true,
          terminalConnectionAlerts: false,
          dailyPerformanceDigest: true,
        },
      },
      {
        label: 'Student/Trader',
        token: 'token-student',
        id: '33333333-3333-4333-8333-333333333333',
        role: 'trader',
        fullName: 'Jordan Student Updated',
        phone: '+65 8123 4567',
        timezone: 'UTC+8 (Singapore / HK)',
        notificationPreferences: {
          tradeExecutionAlerts: false,
          terminalConnectionAlerts: false,
          dailyPerformanceDigest: true,
        },
      },
    ];

    for (const s of roleScenarios) {
      // Save profile details first
      const putProfileRes = await fetch(`${baseUrl}/api/v1/profile/me`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${s.token}`,
        },
        body: JSON.stringify({
          fullName: s.fullName,
          phone: s.phone,
          timezone: s.timezone,
        }),
      });
      assert.strictEqual(putProfileRes.status, 200, `${s.label} profile PUT should return 200`);
      const putProfileJson: any = await putProfileRes.json();
      assert.strictEqual(putProfileJson.success, true);
      assert.strictEqual(putProfileJson.persisted, true);
      assert.strictEqual(putProfileJson.profile.fullName, s.fullName);
      assert.strictEqual(putProfileJson.profile.phone, s.phone);
      assert.strictEqual(putProfileJson.profile.timezone, s.timezone);

      // Save notification preferences separately (simulating two independent cards)
      const putNotifRes = await fetch(`${baseUrl}/api/v1/profile/me`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${s.token}`,
        },
        body: JSON.stringify({
          notificationPreferences: s.notificationPreferences,
        }),
      });
      assert.strictEqual(putNotifRes.status, 200, `${s.label} notification PUT should return 200`);
      const putNotifJson: any = await putNotifRes.json();
      assert.strictEqual(putNotifJson.success, true);
      assert.deepStrictEqual(putNotifJson.profile.notificationPreferences, s.notificationPreferences);
      assert.strictEqual(putNotifJson.profile.fullName, s.fullName, 'Notification save must preserve previously saved fullName');
      assert.strictEqual(putNotifJson.profile.timezone, s.timezone, 'Notification save must preserve previously saved timezone');

      // Simulate fresh reload / logout-then-login fetch
      const reloadGet = await fetch(`${baseUrl}/api/v1/profile/me`, {
        headers: { Authorization: `Bearer ${s.token}` },
      });
      assert.strictEqual(reloadGet.status, 200);
      const reloadJson: any = await reloadGet.json();
      assert.strictEqual(reloadJson.profile.id, s.id);
      assert.strictEqual(reloadJson.profile.role, s.role);
      assert.strictEqual(reloadJson.profile.fullName, s.fullName);
      assert.strictEqual(reloadJson.profile.phone, s.phone);
      assert.strictEqual(reloadJson.profile.timezone, s.timezone);
      assert.deepStrictEqual(reloadJson.profile.notificationPreferences, s.notificationPreferences);
    }
    console.log('[PASS] 2c. Profile details and notification preferences persist and restore across all roles (Admin, Mentor, Student).');

    // 2d. Cross-user isolation & anti-privilege-escalation checks
    const crossUserPut = await fetch(`${baseUrl}/api/v1/profile/me`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student',
      },
      body: JSON.stringify({
        userId: '11111111-1111-4111-8111-111111111111',
        fullName: 'Hijacked Admin',
      }),
    });
    assert.strictEqual(crossUserPut.status, 403);
    const adminCheckAfterAttack = await fetch(`${baseUrl}/api/v1/profile/me`, {
      headers: { Authorization: 'Bearer token-admin' },
    });
    const adminCheckJson: any = await adminCheckAfterAttack.json();
    assert.strictEqual(adminCheckJson.profile.fullName, 'David Miller Updated');

    const roleTamperPut = await fetch(`${baseUrl}/api/v1/profile/me`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student',
      },
      body: JSON.stringify({
        fullName: 'Student Escalate',
        role: 'admin',
      }),
    });
    assert.strictEqual(roleTamperPut.status, 403);
    console.log('[PASS] 2d. Cross-user profile targeting and privilege-field escalation are strictly blocked with HTTP 403.');

    // 2e. Backend save failure does NOT return success and rolls back partial profile updates
    failMetadataIds.add('22222222-2222-4222-8222-222222222222');
    const failedSaveRes = await fetch(`${baseUrl}/api/v1/profile/me`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-mentor',
      },
      body: JSON.stringify({
        fullName: 'Should Not Persist',
        phone: '+44 00 0000 0000',
        notificationPreferences: { dailyPerformanceDigest: false },
      }),
    });
    assert.strictEqual(failedSaveRes.status, 500);
    const failedSaveJson: any = await failedSaveRes.json();
    assert.strictEqual(failedSaveJson.success, false);
    assert.strictEqual(failedSaveJson.persisted, false);
    failMetadataIds.delete('22222222-2222-4222-8222-222222222222');

    // Verify mentor profile in DB remained at previous persisted state (atomic rollback)
    const mentorAfterFail = await fetch(`${baseUrl}/api/v1/profile/me`, {
      headers: { Authorization: 'Bearer token-mentor' },
    });
    const mentorAfterFailJson: any = await mentorAfterFail.json();
    assert.strictEqual(mentorAfterFailJson.profile.fullName, 'Alex Vance Pro');
    assert.strictEqual(mentorAfterFailJson.profile.phone, '+44 20 7946 5555');
    assert.strictEqual(mentorAfterFailJson.profile.notificationPreferences.dailyPerformanceDigest, true);
    console.log('[PASS] 2e. Failed backend metadata save returns error (500, success:false) and rolls back partial public.profiles writes.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 3. Static & architectural checks on frontend persistence & UI components
  const readFile = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
  const settingsView = readFile('src/components/common/AccountSettingsView.tsx');
  const adminProfileView = readFile('src/components/admin/AdminProfileView.tsx');
  const appContextSrc = readFile('src/context/AppContext.tsx');
  const authContextSrc = readFile('src/contexts/AuthContext.tsx');

  // Verify fake hardcoded phone fallback was removed from AccountSettingsView
  assert.strictEqual(
    settingsView.includes('+1 (555) 389-1024'),
    false,
    'AccountSettingsView must not contain fake hardcoded phone fallback "+1 (555) 389-1024"'
  );
  // Verify both views handle saving, errors, unsaved changes, and notification preferences persistence
  for (const [name, src] of [
    ['AccountSettingsView.tsx', settingsView],
    ['AdminProfileView.tsx', adminProfileView],
  ] as const) {
    assert.strictEqual(src.includes('await updateCurrentUserProfile'), true, `${name} must await updateCurrentUserProfile`);
    assert.strictEqual(src.includes('Save Notification Preferences'), true, `${name} must allow saving notification preferences`);
    assert.strictEqual(src.includes('Unsaved changes'), true, `${name} must distinguish unsaved local drafts from persisted state`);
    assert.strictEqual(src.includes('Retry Load'), true, `${name} must handle missing/error profile load safely`);
  }

  assert.strictEqual(
    appContextSrc.includes("fetch('/api/v1/profile/me'") && appContextSrc.includes("method: 'PUT'"),
    true,
    'AppContext must persist profile & notification updates via PUT /api/v1/profile/me'
  );
  assert.strictEqual(
    authContextSrc.includes('/api/v1/profile/me') && authContextSrc.includes('applyProfileSnapshot'),
    true,
    'AuthContext must hydrate persisted settings from /api/v1/profile/me and apply confirmed snapshots'
  );
  console.log('[PASS] 3. Frontend components and contexts implement awaited persistence, hydration, error handling, and dirty-state guards.');

  console.log('\nALL PROFILE & NOTIFICATION SETTINGS PERSISTENCE TESTS PASSED.');
}

runTests().catch((err) => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
