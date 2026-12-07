import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

function collectClientTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'server' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      collectClientTsFiles(full, out);
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function runTests() {
  console.log('=== Migration 14 Point 10 ACL Hardening Verification Tests ===');

  const root = process.cwd();
  const mig14Path = path.resolve(root, 'supabase/migrations/14_harden_point10_student_privacy_acls.sql');
  assert.ok(fs.existsSync(mig14Path), 'Migration 14 SQL file must exist');
  const sql = fs.readFileSync(mig14Path, 'utf8');

  // ---------------------------------------------------------------------------
  // 1. Transactional, Idempotent & PostgreSQL Syntax Safety
  // ---------------------------------------------------------------------------
  assert.ok(sql.includes('BEGIN;'), 'Migration 14 must open a transaction');
  assert.ok(sql.includes('COMMIT;'), 'Migration 14 must commit the transaction');
  assert.ok(
    sql.includes("NOTIFY pgrst, 'reload schema';"),
    'Migration 14 must reload the PostgREST schema & privilege cache'
  );
  assert.strictEqual(sql.includes('```'), false, 'Migration 14 must not contain markdown backticks');
  assert.strictEqual(
    /\btimezone\s*\(/i.test(sql),
    false,
    'Migration 14 must not use timezone(...) expressions'
  );
  console.log('[PASS] 1. Transaction wrapper, PostgREST reload notify, and syntax hygiene verified.');

  // ---------------------------------------------------------------------------
  // 2. Table & Column ACL Hardening on the 4 Target Point 10 Tables
  // ---------------------------------------------------------------------------
  const targetTables = ['bridge_instructions', 'trade_mappings', 'mentor_assignments', 'trades'] as const;

  for (const tbl of targetTables) {
    assert.ok(
      sql.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY;`),
      `Migration 14 must re-assert RLS on public.${tbl}`
    );
    assert.ok(
      sql.includes(`'${tbl}'`),
      `Migration 14 pg_attribute sweep list must include ${tbl}`
    );
  }

  // Table-level REVOKE ALL must appear BEFORE pg_attribute column-level sweep
  const tableRevokeIdx = sql.indexOf('REVOKE ALL PRIVILEGES ON TABLE');
  const pgAttributeIdx = sql.indexOf('FROM pg_attribute att');
  assert.ok(tableRevokeIdx > 0, 'Table-level REVOKE ALL PRIVILEGES ON TABLE must be present');
  assert.ok(pgAttributeIdx > tableRevokeIdx, 'pg_attribute column sweep must run after table-level REVOKE ALL');
  assert.ok(
    /REVOKE ALL PRIVILEGES ON TABLE[\s\S]*?public\.bridge_instructions[\s\S]*?public\.trade_mappings[\s\S]*?public\.mentor_assignments[\s\S]*?public\.trades[\s\S]*?FROM PUBLIC, anon, authenticated;/m.test(
      sql
    ),
    'All four tables must have ALL PRIVILEGES revoked from PUBLIC, anon, and authenticated'
  );
  assert.ok(
    sql.includes("AND cls.relkind IN ('r', 'p')"),
    'pg_attribute sweep must filter relkind IN (\'r\', \'p\') for ordinary/partitioned tables'
  );
  assert.ok(
    sql.includes('AND att.attnum > 0') && sql.includes('AND NOT att.attisdropped'),
    'pg_attribute sweep must cover every active non-dropped column'
  );
  assert.ok(
    sql.includes("'REVOKE ALL (%I) ON TABLE public.%I FROM PUBLIC, anon, authenticated;'"),
    'Migration 14 must revoke all column-level ACLs from PUBLIC, anon, and authenticated via pg_attribute'
  );
  assert.strictEqual(
    /GRANT\s+SELECT[\s\S]*?TO\s+(anon|authenticated)/i.test(sql),
    false,
    'Migration 14 must not grant any direct table or column SELECT on restricted tables to anon or authenticated'
  );
  assert.strictEqual(
    /(?:REVOKE|GRANT)\s+[^;]*\bON\s+TABLE\b[^;]*(public\.trade_feedback|public\.profiles)/i.test(sql),
    false,
    'Migration 14 must not alter table privileges on public.trade_feedback or public.profiles'
  );
  console.log('[PASS] 2. Table-level REVOKE ALL + pg_attribute column ACL sweep + zero unintended privilege changes verified.');

  // ---------------------------------------------------------------------------
  // 3. Backend service_role, postgres & claim_pending_instructions Compatibility
  // ---------------------------------------------------------------------------
  assert.ok(
    /GRANT ALL PRIVILEGES ON TABLE[\s\S]*?public\.bridge_instructions[\s\S]*?public\.trade_mappings[\s\S]*?public\.mentor_assignments[\s\S]*?public\.trades[\s\S]*?TO postgres, service_role;/m.test(
      sql
    ),
    'postgres and service_role must retain ALL PRIVILEGES on all four tables'
  );
  assert.ok(
    /REVOKE ALL ON FUNCTION public\.claim_pending_instructions\(UUID, INT, INT\)\s+FROM PUBLIC, anon, authenticated;/m.test(
      sql
    ),
    'claim_pending_instructions must remain revoked from PUBLIC, anon, and authenticated'
  );
  assert.ok(
    /GRANT EXECUTE ON FUNCTION public\.claim_pending_instructions\(UUID, INT, INT\)\s+TO service_role, postgres;/m.test(
      sql
    ),
    'claim_pending_instructions must remain executable by service_role and postgres'
  );
  console.log('[PASS] 3. postgres, service_role, and claim_pending_instructions RPC privileges verified.');

  // ---------------------------------------------------------------------------
  // 4. Hardened SECURITY DEFINER Helpers & Migration 01 Policy Parity
  // ---------------------------------------------------------------------------
  for (const fnName of ['is_trade_owner', 'is_mentor_of_trade_owner', 'is_assigned_mentor']) {
    assert.ok(
      sql.includes(`CREATE OR REPLACE FUNCTION public.${fnName}(`),
      `Boolean helper public.${fnName} must be defined`
    );
    assert.ok(
      new RegExp(
        `CREATE OR REPLACE FUNCTION public\\.${fnName}\\([\\s\\S]*?RETURNS BOOLEAN[\\s\\S]*?SECURITY DEFINER[\\s\\S]*?SET search_path = pg_catalog, pg_temp`,
        'm'
      ).test(sql),
      `public.${fnName} must be RETURNS BOOLEAN SECURITY DEFINER with SET search_path = pg_catalog, pg_temp`
    );
    assert.ok(
      new RegExp(
        `CREATE OR REPLACE FUNCTION public\\.${fnName}\\([\\s\\S]*?v_uid UUID := auth\\.uid\\(\\);[\\s\\S]*?IF v_uid IS NULL OR p_`,
        'm'
      ).test(sql),
      `public.${fnName} must handle NULL auth.uid() and NULL parameter safely`
    );
    assert.ok(
      sql.includes(`ALTER FUNCTION public.${fnName}(UUID) OWNER TO postgres;`),
      `public.${fnName} must set trusted OWNER TO postgres`
    );
    assert.ok(
      sql.includes(`REVOKE ALL ON FUNCTION public.${fnName}(UUID) FROM PUBLIC, anon;`),
      `public.${fnName} must revoke EXECUTE from PUBLIC and anon`
    );
    assert.ok(
      sql.includes(`GRANT EXECUTE ON FUNCTION public.${fnName}(UUID) TO authenticated, service_role, postgres;`),
      `public.${fnName} must grant EXECUTE to authenticated, service_role, and postgres`
    );
  }

  // Verify explicit schema qualification inside helper bodies (compatible with pg_catalog, pg_temp)
  assert.ok(
    /CREATE OR REPLACE FUNCTION public\.is_trade_owner\([\s\S]*?FROM public\.trades t/m.test(sql),
    'public.is_trade_owner must reference schema-qualified public.trades'
  );
  assert.ok(
    /CREATE OR REPLACE FUNCTION public\.is_mentor_of_trade_owner\([\s\S]*?FROM public\.trades t[\s\S]*?public\.is_mentor_of\(t\.user_id\)/m.test(
      sql
    ),
    'public.is_mentor_of_trade_owner must reference schema-qualified public.trades and public.is_mentor_of()'
  );
  assert.ok(
    /CREATE OR REPLACE FUNCTION public\.is_assigned_mentor\([\s\S]*?FROM public\.mentor_assignments ma/m.test(sql),
    'public.is_assigned_mentor must reference schema-qualified public.mentor_assignments'
  );

  // Exact Migration 01 authorization condition parity checks
  assert.ok(
    /CREATE POLICY "trade_feedback_select_policy"[\s\S]*?author_id = auth\.uid\(\)[\s\S]*?OR public\.is_admin\(\)[\s\S]*?OR public\.is_trade_owner\(trade_feedback\.trade_id\)/m.test(
      sql
    ),
    'trade_feedback_select_policy must preserve author_id = auth.uid(), is_admin(), and trade owner check'
  );
  assert.ok(
    /CREATE POLICY "trade_feedback_insert_policy"[\s\S]*?public\.is_admin\(\)[\s\S]*?author_id = auth\.uid\(\)[\s\S]*?AND public\.is_mentor_of_trade_owner\(trade_feedback\.trade_id\)/m.test(
      sql
    ),
    'trade_feedback_insert_policy must preserve is_admin() and active mentor of trade owner check'
  );
  assert.ok(
    /CREATE POLICY "profiles_select_policy"[\s\S]*?auth\.uid\(\) = id[\s\S]*?OR public\.is_admin\(\)[\s\S]*?OR public\.is_mentor_of\(id\)[\s\S]*?OR public\.is_assigned_mentor\(public\.profiles\.id\)/m.test(
      sql
    ),
    'profiles_select_policy must preserve self, is_admin(), is_mentor_of(id), and assigned mentor check'
  );
  console.log('[PASS] 4. Hardened SECURITY DEFINER helpers & Migration 01 RLS parity verified.');

  // ---------------------------------------------------------------------------
  // 5. Frontend PostgREST Dependency & Realtime Polling Fallback Audit
  // ---------------------------------------------------------------------------
  const clientFiles = collectClientTsFiles(path.resolve(root, 'src'));
  const forbiddenFromPattern = /\.from\(\s*['"`](bridge_instructions|trade_mappings|mentor_assignments|trades)['"`]\s*\)/;
  const offendingClientCalls: string[] = [];

  for (const file of clientFiles) {
    const content = fs.readFileSync(file, 'utf8');
    if (forbiddenFromPattern.test(content)) {
      offendingClientCalls.push(path.relative(root, file));
    }
  }
  assert.deepStrictEqual(
    offendingClientCalls,
    [],
    `Client code must not contain direct PostgREST .from(...) calls on Point 10 restricted tables: ${offendingClientCalls.join(', ')}`
  );

  const appContextSrc = fs.readFileSync(path.resolve(root, 'src/context/AppContext.tsx'), 'utf8');
  assert.ok(
    appContextSrc.includes('setInterval(syncCloudDashboard, 10000)'),
    'AppContext must preserve the 10-second syncCloudDashboard polling fallback when Realtime events stop for restricted tables'
  );

  const studentPrivacySrc = fs.readFileSync(path.resolve(root, 'src/server/studentPrivacy.ts'), 'utf8');
  assert.ok(studentPrivacySrc.includes('export function sanitizeTradeRowForStudent'));
  assert.ok(studentPrivacySrc.includes('export function sanitizeAssignmentForStudent'));
  assert.ok(studentPrivacySrc.includes('export function filterAndScrubSyncLogsForStudent'));
  console.log('[PASS] 5. Zero client .from(...) calls on restricted tables + 10s polling fallback + sanitizers verified.');

  console.log('\nALL MIGRATION 14 POINT 10 ACL HARDENING TESTS PASSED (5/5 groups).');
}

runTests();
