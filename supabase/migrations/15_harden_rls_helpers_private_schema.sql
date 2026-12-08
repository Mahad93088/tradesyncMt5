-- ==============================================================================
-- TradeSync MT5: Migration 15 - Move SECURITY DEFINER RLS Helpers to Private Schema
-- ==============================================================================
-- Security Remediation:
--   1. Eliminates direct Supabase PostgREST /rest/v1/rpc/ exposure and boolean
--      UUID-oracle probing of SECURITY DEFINER (and companion RLS) helpers in
--      the exposed `public` schema:
--        - public.is_trade_owner(UUID)
--        - public.is_mentor_of_trade_owner(UUID)
--        - public.is_assigned_mentor(UUID)
--        - public.is_admin()
--        - public.is_mentor()
--        - public.is_mentor_of(UUID)
--        - public.is_service_role_or_admin()
--   2. Creates non-exposed `private_rls` schema (not listed in PostgREST
--      db-schemas), grants USAGE strictly to authenticated, service_role, and
--      postgres (revoked from PUBLIC and anon), and recreates all 7 helpers in
--      `private_rls` owned by `postgres` with `SET search_path = pg_catalog, pg_temp`.
--   3. Updates every active RLS policy and trigger function across Migrations
--      01-14 to reference `private_rls.*`, preserving 1:1 authorization
--      semantics for owner, mentor, student, admin, and service_role paths.
--   4. Drops the legacy `public.*` helper functions so PostgREST exposes zero
--      `/rest/v1/rpc/` endpoints for them.
--   5. Re-asserts service_role/postgres-only execution on
--      `public.claim_pending_instructions(UUID, INT, INT)` and
--      `public.promote_user_to_admin(TEXT)`.
--
-- Transactional and idempotent. Does NOT weaken RLS, RBAC, or demo-only guards.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Create Non-Exposed Private Schema for RLS Helpers
-- ------------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS private_rls;

REVOKE ALL ON SCHEMA private_rls FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private_rls TO authenticated, service_role, postgres;

-- ------------------------------------------------------------------------------
-- 2. Define Hardened RLS Helper Functions in private_rls
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_rls.is_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = v_uid
          AND p.role = 'admin'
          AND p.status = 'active'
    );
END;
$$;

CREATE OR REPLACE FUNCTION private_rls.is_mentor()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = v_uid
          AND p.role = 'mentor'
          AND p.status = 'active'
    );
END;
$$;

CREATE OR REPLACE FUNCTION private_rls.is_mentor_of(target_trader_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL OR target_trader_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.mentor_assignments ma
        JOIN public.profiles mp ON mp.id = ma.mentor_id
        WHERE ma.mentor_id = v_uid
          AND ma.trader_id = target_trader_id
          AND ma.status = 'active'
          AND mp.role = 'mentor'
          AND mp.status = 'active'
    );
END;
$$;

CREATE OR REPLACE FUNCTION private_rls.is_trade_owner(p_trade_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL OR p_trade_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.trades t
        WHERE t.id = p_trade_id
          AND t.user_id = v_uid
    );
END;
$$;

CREATE OR REPLACE FUNCTION private_rls.is_mentor_of_trade_owner(p_trade_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL OR p_trade_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.trades t
        WHERE t.id = p_trade_id
          AND t.user_id IS NOT NULL
          AND private_rls.is_mentor_of(t.user_id)
    );
END;
$$;

CREATE OR REPLACE FUNCTION private_rls.is_assigned_mentor(p_mentor_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL OR p_mentor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.mentor_assignments ma
        WHERE ma.trader_id = v_uid
          AND ma.mentor_id = p_mentor_id
          AND ma.status = 'active'
    );
END;
$$;

CREATE OR REPLACE FUNCTION private_rls.is_service_role_or_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_jwt_role TEXT := '';
    v_claims_raw TEXT := '';
BEGIN
    BEGIN
        v_jwt_role := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
        IF v_jwt_role = '' THEN
            v_claims_raw := COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '');
            IF v_claims_raw <> '' THEN
                v_jwt_role := COALESCE(v_claims_raw::jsonb ->> 'role', '');
            END IF;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        v_jwt_role := '';
    END;

    IF current_user IN ('postgres', 'service_role', 'supabase_admin')
       OR session_user IN ('postgres', 'service_role', 'supabase_admin')
       OR v_jwt_role = 'service_role' THEN
        RETURN TRUE;
    END IF;

    RETURN private_rls.is_admin();
END;
$$;

ALTER FUNCTION private_rls.is_admin() OWNER TO postgres;
REVOKE ALL ON FUNCTION private_rls.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_rls.is_admin() TO authenticated, service_role, postgres;

ALTER FUNCTION private_rls.is_mentor() OWNER TO postgres;
REVOKE ALL ON FUNCTION private_rls.is_mentor() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_rls.is_mentor() TO authenticated, service_role, postgres;

ALTER FUNCTION private_rls.is_mentor_of(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION private_rls.is_mentor_of(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_rls.is_mentor_of(UUID) TO authenticated, service_role, postgres;

ALTER FUNCTION private_rls.is_trade_owner(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION private_rls.is_trade_owner(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_rls.is_trade_owner(UUID) TO authenticated, service_role, postgres;

ALTER FUNCTION private_rls.is_mentor_of_trade_owner(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION private_rls.is_mentor_of_trade_owner(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_rls.is_mentor_of_trade_owner(UUID) TO authenticated, service_role, postgres;

ALTER FUNCTION private_rls.is_assigned_mentor(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION private_rls.is_assigned_mentor(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_rls.is_assigned_mentor(UUID) TO authenticated, service_role, postgres;

ALTER FUNCTION private_rls.is_service_role_or_admin() OWNER TO postgres;
REVOKE ALL ON FUNCTION private_rls.is_service_role_or_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private_rls.is_service_role_or_admin() TO authenticated, service_role, postgres;

-- ------------------------------------------------------------------------------
-- 3. Update Trigger Functions to Call private_rls.is_admin() (No public.* Dependency)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_profile_security()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, private_rls
AS $$
DECLARE
    jwt_role TEXT;
    caller_is_admin BOOLEAN := FALSE;
BEGIN
    BEGIN
        jwt_role := COALESCE(current_setting('request.jwt.claim.role', true), '');
    EXCEPTION WHEN OTHERS THEN
        jwt_role := '';
    END;

    caller_is_admin := (
        private_rls.is_admin()
        OR current_user IN ('postgres', 'service_role')
        OR session_user IN ('postgres', 'service_role')
        OR jwt_role = 'service_role'
    );

    IF TG_OP = 'INSERT' THEN
        IF NOT caller_is_admin THEN
            NEW.role := 'trader';
            NEW.status := 'active';
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NOT caller_is_admin THEN
            IF (OLD.role IS DISTINCT FROM NEW.role) THEN
                RAISE EXCEPTION 'Security error: Users cannot modify their account role. Admin authorization required.';
            END IF;

            IF (OLD.status IS DISTINCT FROM NEW.status) THEN
                RAISE EXCEPTION 'Security error: Users cannot alter their account status (active/suspended). Admin authorization required.';
            END IF;

            IF (OLD.id IS DISTINCT FROM NEW.id) THEN
                RAISE EXCEPTION 'Security error: User ID cannot be changed.';
            END IF;

            IF (OLD.email IS DISTINCT FROM NEW.email) THEN
                RAISE EXCEPTION 'Security error: Primary email cannot be changed directly in public.profiles.';
            END IF;

            IF (OLD.created_at IS DISTINCT FROM NEW.created_at) THEN
                RAISE EXCEPTION 'Security error: Account creation timestamp cannot be modified.';
            END IF;
        END IF;
        NEW.updated_at = now();
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_profile_security() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.protect_profile_security() TO postgres, service_role;

CREATE OR REPLACE FUNCTION public.protect_trade_feedback()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, private_rls
AS $$
DECLARE
    jwt_role TEXT;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF (OLD.trade_id IS DISTINCT FROM NEW.trade_id
            OR OLD.author_id IS DISTINCT FROM NEW.author_id
            OR OLD.created_at IS DISTINCT FROM NEW.created_at) THEN
            BEGIN
                jwt_role := COALESCE(current_setting('request.jwt.claim.role', true), '');
            EXCEPTION WHEN OTHERS THEN
                jwt_role := '';
            END;

            IF NOT (
                private_rls.is_admin()
                OR current_user IN ('postgres', 'service_role')
                OR session_user IN ('postgres', 'service_role')
                OR jwt_role = 'service_role'
            ) THEN
                RAISE EXCEPTION 'Security error: Feedback author_id, trade_id, and created_at cannot be modified.';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_trade_feedback() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.protect_trade_feedback() TO postgres, service_role;

CREATE OR REPLACE FUNCTION public.enforce_notifications_immutable_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, private_rls
AS $$
DECLARE
    v_jwt_role TEXT := '';
    v_claims_raw TEXT := '';
    v_is_privileged BOOLEAN := FALSE;
BEGIN
    BEGIN
        v_jwt_role := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
        IF v_jwt_role = '' THEN
            v_claims_raw := COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '');
            IF v_claims_raw <> '' THEN
                v_jwt_role := COALESCE(v_claims_raw::jsonb ->> 'role', '');
            END IF;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        v_jwt_role := '';
    END;

    v_is_privileged :=
        session_user IN ('postgres', 'supabase_admin')
        OR v_jwt_role = 'service_role'
        OR private_rls.is_admin();

    IF v_is_privileged THEN
        RETURN NEW;
    END IF;

    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Security error: Authenticated session required to update notifications.';
    END IF;

    IF OLD.user_id IS DISTINCT FROM auth.uid() THEN
        RAISE EXCEPTION 'Security error: Users may only mark their own notifications as read.';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.target_role IS DISTINCT FROM OLD.target_role
       OR NEW.type IS DISTINCT FROM OLD.type
       OR NEW.title IS DISTINCT FROM OLD.title
       OR NEW.message IS DISTINCT FROM OLD.message
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Security error: Only notifications.is_read may be updated by non-admin users.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_notifications_immutable_columns() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_notifications_immutable_columns() TO postgres, service_role;

CREATE OR REPLACE FUNCTION public.protect_mentor_assignment_membership_billing()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, auth, private_rls
AS $$
DECLARE
    v_jwt_role TEXT := '';
    v_claims_raw TEXT := '';
    v_is_backend_service BOOLEAN := FALSE;
    v_is_privileged BOOLEAN := FALSE;
BEGIN
    BEGIN
        v_jwt_role := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
        IF v_jwt_role = '' THEN
            v_claims_raw := COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '');
            IF v_claims_raw <> '' THEN
                v_jwt_role := COALESCE(v_claims_raw::jsonb ->> 'role', '');
            END IF;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        v_jwt_role := '';
    END;

    v_is_backend_service :=
        current_user IN ('postgres', 'service_role', 'supabase_admin')
        OR session_user IN ('postgres', 'service_role', 'supabase_admin')
        OR v_jwt_role = 'service_role';

    v_is_privileged := v_is_backend_service OR private_rls.is_admin();

    IF NOT v_is_privileged THEN
        IF TG_OP = 'INSERT' THEN
            IF NEW.membership_status IS DISTINCT FROM 'active'
               OR NEW.membership_price_usd IS DISTINCT FROM 0.00
               OR NEW.billing_period IS DISTINCT FROM 'monthly' THEN
                RAISE EXCEPTION 'Security error: Protected membership billing fields (membership_status, membership_price_usd, billing_period) are server-managed on direct client inserts.';
            END IF;
        ELSIF TG_OP = 'UPDATE' THEN
            IF NEW.membership_status IS DISTINCT FROM OLD.membership_status
               OR NEW.membership_price_usd IS DISTINCT FROM OLD.membership_price_usd
               OR NEW.billing_period IS DISTINCT FROM OLD.billing_period THEN
                RAISE EXCEPTION 'Security error: Protected membership billing fields (membership_status, membership_price_usd, billing_period) cannot be modified directly by traders or non-privileged clients.';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_mentor_assignment_membership_billing() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.protect_mentor_assignment_membership_billing() TO service_role, postgres;

CREATE OR REPLACE FUNCTION public.protect_mt5_account_security()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, auth, private_rls
AS $$
DECLARE
    v_jwt_role TEXT := '';
    v_claims_raw TEXT := '';
    v_is_backend_service BOOLEAN := FALSE;
    v_is_privileged BOOLEAN := FALSE;
    v_caller_role TEXT := NULL;
    v_caller_status TEXT := NULL;
BEGIN
    BEGIN
        v_jwt_role := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
        IF v_jwt_role = '' THEN
            v_claims_raw := COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '');
            IF v_claims_raw <> '' THEN
                v_jwt_role := COALESCE(v_claims_raw::jsonb ->> 'role', '');
            END IF;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        v_jwt_role := '';
    END;

    v_is_backend_service :=
        current_user IN ('postgres', 'service_role', 'supabase_admin')
        OR session_user IN ('postgres', 'service_role', 'supabase_admin')
        OR v_jwt_role = 'service_role';

    v_is_privileged := v_is_backend_service OR private_rls.is_admin();

    -- Unconditional Demo-only safeguard: applies to EVERY caller including
    -- service_role, postgres, supabase_admin, admins, mentors, and traders.
    IF NEW.account_type IS DISTINCT FROM 'demo' THEN
        RAISE EXCEPTION 'Security violation: Only Demo MT5 accounts (account_type = demo) may be created or updated; live/real accounts are strictly prohibited for all roles including service_role and postgres.';
    END IF;

    IF NOT v_is_privileged THEN
        IF TG_OP = 'INSERT' THEN
            SELECT p.role, p.status
            INTO v_caller_role, v_caller_status
            FROM public.profiles p
            WHERE p.id = auth.uid();

            IF v_caller_role IS NULL OR v_caller_status IS DISTINCT FROM 'active' THEN
                RAISE EXCEPTION 'Security violation: Active user profile is required to create an MT5 account.';
            END IF;

            IF NOT (
                (v_caller_role = 'trader' AND NEW.account_role = 'child')
                OR (v_caller_role = 'mentor' AND NEW.account_role = 'parent')
            ) THEN
                RAISE EXCEPTION 'Security violation: Account role (%) is not permitted for caller profile role (%).',
                    COALESCE(NEW.account_role, 'NULL'), v_caller_role;
            END IF;

            IF NEW.terminal_token_hash IS NOT NULL
               OR NEW.terminal_token_prefix IS NOT NULL
               OR NEW.terminal_token_created_at IS NOT NULL THEN
                RAISE EXCEPTION 'Security violation: Terminal token hash and metadata are server-managed.';
            END IF;

            IF NEW.symbol_verified IS NOT FALSE THEN
                RAISE EXCEPTION 'Security violation: symbol_verified is server-managed and cannot be pre-verified on direct client inserts.';
            END IF;

            IF NEW.connection_status IS DISTINCT FROM 'disconnected' THEN
                RAISE EXCEPTION 'Security violation: Direct client inserts must use connection_status = disconnected; connected and telemetry states are server-managed.';
            END IF;

            IF NEW.verified_balance IS NOT NULL
               OR NEW.verified_equity IS NOT NULL
               OR NEW.balance_verified_at IS NOT NULL
               OR COALESCE(NEW.verified_symbol_specs, '{}'::jsonb) IS DISTINCT FROM '{}'::jsonb THEN
                RAISE EXCEPTION 'Security violation: Verified EA telemetry columns (verified_balance, verified_equity, balance_verified_at, verified_symbol_specs) are server-managed.';
            END IF;

            IF NEW.balance IS DISTINCT FROM 0.00
               OR NEW.equity IS DISTINCT FROM 0.00
               OR NEW.margin IS DISTINCT FROM 0.00
               OR NEW.free_margin IS DISTINCT FROM 0.00
               OR NEW.ping_ms IS DISTINCT FROM 0
               OR NEW.error_message IS NOT NULL
               OR NEW.last_sync IS DISTINCT FROM now()
               OR NEW.created_at IS DISTINCT FROM now() THEN
                RAISE EXCEPTION 'Security violation: Server-managed telemetry and timestamp columns (balance, equity, margin, free_margin, ping_ms, error_message, last_sync, created_at) cannot be supplied or forged on direct client inserts.';
            END IF;
        ELSIF TG_OP = 'UPDATE' THEN
            IF NEW.id IS DISTINCT FROM OLD.id
               OR NEW.user_id IS DISTINCT FROM OLD.user_id
               OR NEW.account_role IS DISTINCT FROM OLD.account_role
               OR NEW.account_type IS DISTINCT FROM OLD.account_type
               OR NEW.terminal_token_hash IS DISTINCT FROM OLD.terminal_token_hash
               OR NEW.terminal_token_prefix IS DISTINCT FROM OLD.terminal_token_prefix
               OR NEW.terminal_token_created_at IS DISTINCT FROM OLD.terminal_token_created_at
               OR NEW.symbol_verified IS DISTINCT FROM OLD.symbol_verified
               OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                RAISE EXCEPTION 'Security violation: Protected mt5_accounts columns (id, user_id, account_role, account_type, terminal_token_*, symbol_verified, created_at) cannot be modified by non-admin callers.';
            END IF;

            IF NEW.balance IS DISTINCT FROM OLD.balance
               OR NEW.equity IS DISTINCT FROM OLD.equity
               OR NEW.margin IS DISTINCT FROM OLD.margin
               OR NEW.free_margin IS DISTINCT FROM OLD.free_margin
               OR NEW.ping_ms IS DISTINCT FROM OLD.ping_ms
               OR NEW.last_sync IS DISTINCT FROM OLD.last_sync
               OR NEW.error_message IS DISTINCT FROM OLD.error_message
               OR NEW.verified_balance IS DISTINCT FROM OLD.verified_balance
               OR NEW.verified_equity IS DISTINCT FROM OLD.verified_equity
               OR NEW.balance_verified_at IS DISTINCT FROM OLD.balance_verified_at
               OR NEW.verified_symbol_specs IS DISTINCT FROM OLD.verified_symbol_specs THEN
                RAISE EXCEPTION 'Security violation: Server-managed telemetry columns cannot be modified by non-admin callers.';
            END IF;

            IF NEW.connection_status IS DISTINCT FROM OLD.connection_status
               AND NEW.connection_status IS DISTINCT FROM 'disconnected' THEN
                RAISE EXCEPTION 'Security violation: Non-admin callers cannot establish connection_status = % without trusted EA heartbeat; only disconnecting is permitted.',
                    COALESCE(NEW.connection_status, 'NULL');
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_mt5_account_security() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.protect_mt5_account_security() TO service_role, postgres;

CREATE OR REPLACE FUNCTION public.validate_mentor_assignment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, private_rls
AS $$
DECLARE
    v_jwt_role TEXT := '';
    v_claims_raw TEXT := '';
    v_is_privileged BOOLEAN := FALSE;
    v_is_fk_cleanup BOOLEAN := FALSE;
    v_now TIMESTAMPTZ := now();
    v_mentor_role TEXT;
    v_mentor_status TEXT;
    v_trader_role TEXT;
    v_trader_status TEXT;
    v_parent_user_id UUID;
    v_parent_role TEXT;
    v_parent_type TEXT;
    v_child_user_id UUID;
    v_child_role TEXT;
    v_child_type TEXT;
    v_max_followers INTEGER := NULL;
    v_distinct_active_traders INTEGER := 0;
BEGIN
    BEGIN
        v_jwt_role := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
        IF v_jwt_role = '' THEN
            v_claims_raw := COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '');
            IF v_claims_raw <> '' THEN
                v_jwt_role := COALESCE(v_claims_raw::jsonb ->> 'role', '');
            END IF;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        v_jwt_role := '';
    END;

    v_is_privileged :=
        session_user IN ('postgres', 'supabase_admin')
        OR v_jwt_role = 'service_role'
        OR private_rls.is_admin();

    -- 1. Preserve FK ON DELETE SET NULL clean deactivation
    IF TG_OP = 'UPDATE' THEN
        IF (
            (OLD.parent_account_id IS NOT NULL AND NEW.parent_account_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM public.mt5_accounts a WHERE a.id = OLD.parent_account_id))
            OR (OLD.child_account_id IS NOT NULL AND NEW.child_account_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.mt5_accounts a WHERE a.id = OLD.child_account_id))
        )
        AND NEW.mentor_id IS NOT DISTINCT FROM OLD.mentor_id
        AND NEW.trader_id IS NOT DISTINCT FROM OLD.trader_id
        AND NEW.assigned_at IS NOT DISTINCT FROM OLD.assigned_at
        AND NEW.lot_mode IS NOT DISTINCT FROM OLD.lot_mode
        AND NEW.lot_multiplier IS NOT DISTINCT FROM OLD.lot_multiplier
        AND NEW.fixed_lot IS NOT DISTINCT FROM OLD.fixed_lot
        AND NEW.risk_percent IS NOT DISTINCT FROM OLD.risk_percent
        AND NEW.max_lot_cap IS NOT DISTINCT FROM OLD.max_lot_cap
        AND NEW.min_lot_clamp IS NOT DISTINCT FROM OLD.min_lot_clamp
        AND NEW.slippage_max_pips IS NOT DISTINCT FROM OLD.slippage_max_pips
        AND NEW.max_drawdown_percent IS NOT DISTINCT FROM OLD.max_drawdown_percent
        AND NEW.sync_sl_tp IS NOT DISTINCT FROM OLD.sync_sl_tp
        AND NEW.copy_pending_orders IS NOT DISTINCT FROM OLD.copy_pending_orders
        AND NEW.symbol_prefix IS NOT DISTINCT FROM OLD.symbol_prefix
        AND NEW.symbol_suffix IS NOT DISTINCT FROM OLD.symbol_suffix THEN
            NEW.status := 'inactive';
            v_is_fk_cleanup := TRUE;
            RETURN NEW;
        END IF;
    END IF;

    -- 2. Require complete MT5 account pairing for active assignments & reactivations
    IF NOT v_is_fk_cleanup AND NEW.status = 'active' THEN
        IF NEW.parent_account_id IS NULL OR NEW.child_account_id IS NULL THEN
            RAISE EXCEPTION 'Security error: Active mentor assignments require both parent_account_id and child_account_id.';
        END IF;
    END IF;

    -- 3. Anti-Self-Assignment Checks
    IF NEW.mentor_id = NEW.trader_id THEN
        RAISE EXCEPTION 'Security error: A user cannot assign themselves as their own mentor.';
    END IF;

    IF NEW.parent_account_id IS NOT NULL
       AND NEW.child_account_id IS NOT NULL
       AND NEW.parent_account_id = NEW.child_account_id THEN
        RAISE EXCEPTION 'Security error: An MT5 account cannot be assigned as its own parent copy master.';
    END IF;

    -- 4. Mentor & Trader Profile Verification
    SELECT p.role, p.status
    INTO v_mentor_role, v_mentor_status
    FROM public.profiles p
    WHERE p.id = NEW.mentor_id;

    IF v_mentor_role IS DISTINCT FROM 'mentor' THEN
        RAISE EXCEPTION 'Security error: Target mentor_id is not a verified mentor profile.';
    END IF;

    IF (TG_OP = 'INSERT' OR NEW.status = 'active') AND v_mentor_status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'Security error: Target mentor_id is not a verified active mentor.';
    END IF;

    SELECT p.role, p.status
    INTO v_trader_role, v_trader_status
    FROM public.profiles p
    WHERE p.id = NEW.trader_id;

    IF v_trader_role IS DISTINCT FROM 'trader' THEN
        RAISE EXCEPTION 'Security error: Target trader_id is not a valid trader profile.';
    END IF;

    IF (TG_OP = 'INSERT' OR NEW.status = 'active') AND v_trader_status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'Security error: Trader account must be active to create or activate an assignment.';
    END IF;

    -- 5. Parent & Child MT5 Account Ownership, Role Parity, and Demo-Only Validation
    IF NEW.parent_account_id IS NOT NULL THEN
        SELECT a.user_id, a.account_role, a.account_type
        INTO v_parent_user_id, v_parent_role, v_parent_type
        FROM public.mt5_accounts a
        WHERE a.id = NEW.parent_account_id;

        IF v_parent_user_id IS NULL THEN
            RAISE EXCEPTION 'Security error: Parent MT5 account (%) does not exist.', NEW.parent_account_id;
        END IF;
        IF v_parent_role IS DISTINCT FROM 'parent' THEN
            RAISE EXCEPTION 'Security error: Parent MT5 account (%) must have account_role = parent.', NEW.parent_account_id;
        END IF;
        IF v_parent_type IS DISTINCT FROM 'demo' THEN
            RAISE EXCEPTION 'Security error: Only Demo MT5 parent accounts may be assigned.';
        END IF;
        IF v_parent_user_id IS DISTINCT FROM NEW.mentor_id THEN
            RAISE EXCEPTION 'Security error: Parent MT5 account (%) is not owned by mentor_id (%).', NEW.parent_account_id, NEW.mentor_id;
        END IF;
    END IF;

    IF NEW.child_account_id IS NOT NULL THEN
        SELECT a.user_id, a.account_role, a.account_type
        INTO v_child_user_id, v_child_role, v_child_type
        FROM public.mt5_accounts a
        WHERE a.id = NEW.child_account_id;

        IF v_child_user_id IS NULL THEN
            RAISE EXCEPTION 'Security error: Child MT5 account (%) does not exist.', NEW.child_account_id;
        END IF;
        IF v_child_role IS DISTINCT FROM 'child' THEN
            RAISE EXCEPTION 'Security error: Child MT5 account (%) must have account_role = child.', NEW.child_account_id;
        END IF;
        IF v_child_type IS DISTINCT FROM 'demo' THEN
            RAISE EXCEPTION 'Security error: Only Demo MT5 child accounts may be assigned.';
        END IF;
        IF v_child_user_id IS DISTINCT FROM NEW.trader_id THEN
            RAISE EXCEPTION 'Security error: Child MT5 account (%) is not owned by trader_id (%).', NEW.child_account_id, NEW.trader_id;
        END IF;
    END IF;

    -- 6. Lot & Risk Configuration Validation
    IF NEW.lot_mode IS NULL OR NEW.lot_mode NOT IN ('parent_lot', 'multiplier', 'fixed', 'fixed_lot', 'equity_ratio', 'risk_percent') THEN
        RAISE EXCEPTION 'Validation error: Invalid lot_mode (%).', COALESCE(NEW.lot_mode, 'NULL');
    END IF;
    IF NEW.lot_multiplier IS NULL OR NEW.lot_multiplier <= 0 OR NEW.lot_multiplier > 100 THEN
        RAISE EXCEPTION 'Validation error: lot_multiplier must be > 0 and <= 100.';
    END IF;
    IF NEW.fixed_lot IS NULL OR NEW.fixed_lot < 0.01 OR NEW.fixed_lot > 100 THEN
        RAISE EXCEPTION 'Validation error: fixed_lot must be between 0.01 and 100.';
    END IF;
    IF NEW.risk_percent IS NULL OR NEW.risk_percent <= 0 OR NEW.risk_percent > 100 THEN
        RAISE EXCEPTION 'Validation error: risk_percent must be > 0 and <= 100.';
    END IF;
    IF NEW.min_lot_clamp IS NULL OR NEW.min_lot_clamp < 0.01 OR NEW.min_lot_clamp > 100 THEN
        RAISE EXCEPTION 'Validation error: min_lot_clamp must be between 0.01 and 100.';
    END IF;
    IF NEW.max_lot_cap IS NULL OR NEW.max_lot_cap < NEW.min_lot_clamp OR NEW.max_lot_cap > 100 THEN
        RAISE EXCEPTION 'Validation error: max_lot_cap must be >= min_lot_clamp and <= 100.';
    END IF;
    IF NEW.slippage_max_pips IS NULL OR NEW.slippage_max_pips < 0 OR NEW.slippage_max_pips > 100 THEN
        RAISE EXCEPTION 'Validation error: slippage_max_pips must be between 0 and 100.';
    END IF;
    IF NEW.max_drawdown_percent IS NULL OR NEW.max_drawdown_percent < 0 OR NEW.max_drawdown_percent >= 100 THEN
        RAISE EXCEPTION 'Validation error: max_drawdown_percent must be between 0 and < 100.';
    END IF;

    -- 7. Anti-Hijacking, Caller Ownership & Student Suspension/Hysteresis Guards
    IF NOT v_is_privileged AND NOT v_is_fk_cleanup THEN
        IF auth.uid() IS NULL THEN
            RAISE EXCEPTION 'Security error: Authenticated session required to modify mentor assignments.';
        END IF;

        IF TG_OP = 'INSERT' THEN
            IF NEW.trader_id IS DISTINCT FROM auth.uid() THEN
                RAISE EXCEPTION 'Security error: Users can only create assignments for their own trader profile.';
            END IF;

            IF NEW.suspended_by IS NOT NULL
               OR NEW.suspended_at IS NOT NULL
               OR NEW.suspension_reason IS NOT NULL
               OR NEW.balance_pause_active IS DISTINCT FROM FALSE
               OR NEW.pause_reason IS NOT NULL
               OR NEW.paused_at IS NOT NULL
               OR NEW.resumed_at IS NOT NULL THEN
                RAISE EXCEPTION 'Security error: Server-managed suspension and balance-pause fields cannot be forged on direct client inserts.';
            END IF;
        ELSIF TG_OP = 'UPDATE' THEN
            IF auth.uid() NOT IN (OLD.mentor_id, OLD.trader_id) THEN
                RAISE EXCEPTION 'Security error: Caller is not a party to this mentor assignment.';
            END IF;

            IF OLD.mentor_id IS DISTINCT FROM NEW.mentor_id
               OR OLD.trader_id IS DISTINCT FROM NEW.trader_id
               OR OLD.assigned_at IS DISTINCT FROM NEW.assigned_at THEN
                RAISE EXCEPTION 'Security error: Assignment ownership and creation timestamp cannot be transferred.';
            END IF;

            IF auth.uid() = OLD.trader_id AND auth.uid() IS DISTINCT FROM OLD.mentor_id THEN
                IF OLD.status = 'suspended' AND NEW.status IS DISTINCT FROM OLD.status THEN
                    RAISE EXCEPTION 'Security error: Suspended assignments can only be unsuspended by the owning mentor or an administrator.';
                END IF;

                IF NEW.status = 'suspended'
                   OR NEW.suspended_by IS DISTINCT FROM OLD.suspended_by
                   OR NEW.suspended_at IS DISTINCT FROM OLD.suspended_at
                   OR NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason
                   OR NEW.balance_pause_active IS DISTINCT FROM OLD.balance_pause_active
                   OR NEW.pause_reason IS DISTINCT FROM OLD.pause_reason
                   OR NEW.paused_at IS DISTINCT FROM OLD.paused_at
                   OR NEW.resumed_at IS DISTINCT FROM OLD.resumed_at
                   OR NEW.activated_at IS DISTINCT FROM OLD.activated_at
                   OR NEW.activation_epoch IS DISTINCT FROM OLD.activation_epoch THEN
                    RAISE EXCEPTION 'Security error: Students cannot modify server-managed suspension, balance-pause, or activation-boundary fields.';
                END IF;
            END IF;

            IF auth.uid() = OLD.mentor_id AND auth.uid() IS DISTINCT FROM OLD.trader_id THEN
                IF NEW.lot_mode IS DISTINCT FROM OLD.lot_mode
                   OR NEW.lot_multiplier IS DISTINCT FROM OLD.lot_multiplier
                   OR NEW.fixed_lot IS DISTINCT FROM OLD.fixed_lot
                   OR NEW.risk_percent IS DISTINCT FROM OLD.risk_percent
                   OR NEW.max_lot_cap IS DISTINCT FROM OLD.max_lot_cap
                   OR NEW.min_lot_clamp IS DISTINCT FROM OLD.min_lot_clamp
                   OR NEW.slippage_max_pips IS DISTINCT FROM OLD.slippage_max_pips
                   OR NEW.max_drawdown_percent IS DISTINCT FROM OLD.max_drawdown_percent
                   OR NEW.sync_sl_tp IS DISTINCT FROM OLD.sync_sl_tp
                   OR NEW.copy_pending_orders IS DISTINCT FROM OLD.copy_pending_orders
                   OR NEW.symbol_prefix IS DISTINCT FROM OLD.symbol_prefix
                   OR NEW.symbol_suffix IS DISTINCT FROM OLD.symbol_suffix
                   OR NEW.parent_account_id IS DISTINCT FROM OLD.parent_account_id
                   OR NEW.child_account_id IS DISTINCT FROM OLD.child_account_id
                   OR NEW.balance_pause_active IS DISTINCT FROM OLD.balance_pause_active
                   OR NEW.pause_reason IS DISTINCT FROM OLD.pause_reason
                   OR NEW.paused_at IS DISTINCT FROM OLD.paused_at
                   OR NEW.resumed_at IS DISTINCT FROM OLD.resumed_at THEN
                    RAISE EXCEPTION 'Security error: Only the assigned trader or an administrator may modify risk settings or account pairing; balance pause is telemetry-managed.';
                END IF;
            END IF;
        END IF;
    END IF;

    -- 8. Future-Only Activation Boundary & Epoch Advancement
    IF TG_OP = 'INSERT' THEN
        IF NEW.status = 'active' THEN
            NEW.activated_at := COALESCE(NEW.activated_at, v_now);
            NEW.activation_epoch := GREATEST(COALESCE(NEW.activation_epoch, 1), 1);
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF OLD.status IS DISTINCT FROM 'active' AND NEW.status = 'active' THEN
            NEW.activated_at := v_now;
            NEW.activation_epoch := COALESCE(OLD.activation_epoch, 1) + 1;
            NEW.resumed_at := COALESCE(NEW.resumed_at, v_now);
        ELSIF NEW.status = 'active'
          AND OLD.balance_pause_active IS TRUE
          AND NEW.balance_pause_active IS FALSE THEN
            NEW.activated_at := v_now;
            NEW.activation_epoch := COALESCE(OLD.activation_epoch, 1) + 1;
            NEW.resumed_at := COALESCE(NEW.resumed_at, v_now);
        END IF;

        IF NEW.status = 'suspended' AND OLD.status IS DISTINCT FROM 'suspended' THEN
            NEW.suspended_at := COALESCE(NEW.suspended_at, v_now);
        END IF;
    END IF;

    -- 9. Atomic Plan Follower Capacity Enforcement
    IF NOT v_is_fk_cleanup
       AND NEW.status = 'active'
       AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'active') THEN
        PERFORM pg_advisory_xact_lock(hashtext('mentor_quota_' || NEW.mentor_id::text));

        SELECT CASE lower(btrim(COALESCE(sp.code, '')))
                   WHEN 'trial' THEN 2
                   WHEN 'silver' THEN 50
                   WHEN 'gold' THEN 100
                   ELSE COALESCE(sp.max_followers, sp.max_child_accounts)
               END
        INTO v_max_followers
        FROM public.subscriptions s
        JOIN public.subscription_plans sp ON sp.id = s.plan_id
        WHERE (s.mentor_id = NEW.mentor_id OR s.user_id = NEW.mentor_id)
          AND s.status IN ('active', 'trial')
          AND (s.current_period_end IS NULL OR s.current_period_end > v_now)
        ORDER BY s.created_at DESC
        LIMIT 1;

        IF v_max_followers IS NULL OR v_max_followers <= 0 THEN
            RAISE EXCEPTION 'Capacity error: Mentor does not have an active, unexpired subscription plan.';
        END IF;

        SELECT COUNT(DISTINCT ma.trader_id)
        INTO v_distinct_active_traders
        FROM public.mentor_assignments ma
        WHERE ma.mentor_id = NEW.mentor_id
          AND ma.status = 'active'
          AND ma.trader_id IS DISTINCT FROM NEW.trader_id;

        IF v_distinct_active_traders >= v_max_followers THEN
            RAISE EXCEPTION 'Capacity limit reached: Plan allows up to % active student trader(s). Upgrade plan to activate additional students.', v_max_followers;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.validate_mentor_assignment() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.validate_mentor_assignment() TO postgres, service_role;

-- ------------------------------------------------------------------------------
-- 4. Update All Active RLS Policies to Reference private_rls.* Helpers
-- ------------------------------------------------------------------------------

-- ---- PROFILES POLICIES ----
DROP POLICY IF EXISTS "profiles_select_policy" ON public.profiles;
CREATE POLICY "profiles_select_policy"
    ON public.profiles FOR SELECT
    USING (
        auth.uid() = id
        OR private_rls.is_admin()
        OR private_rls.is_mentor_of(id)
        OR private_rls.is_assigned_mentor(public.profiles.id)
    );

DROP POLICY IF EXISTS "profiles_update_policy" ON public.profiles;
CREATE POLICY "profiles_update_policy"
    ON public.profiles FOR UPDATE
    USING (
        auth.uid() = id
        OR private_rls.is_admin()
    )
    WITH CHECK (
        auth.uid() = id
        OR private_rls.is_admin()
    );

DROP POLICY IF EXISTS "profiles_insert_policy" ON public.profiles;
CREATE POLICY "profiles_insert_policy"
    ON public.profiles FOR INSERT
    WITH CHECK (
        auth.uid() = id
        OR private_rls.is_admin()
    );

DROP POLICY IF EXISTS "profiles_delete_policy" ON public.profiles;
CREATE POLICY "profiles_delete_policy"
    ON public.profiles FOR DELETE
    USING (private_rls.is_admin());

-- ---- MENTOR_ASSIGNMENTS POLICIES ----
DROP POLICY IF EXISTS "mentor_assignments_select_policy" ON public.mentor_assignments;
CREATE POLICY "mentor_assignments_select_policy"
    ON public.mentor_assignments FOR SELECT
    USING (
        mentor_id = auth.uid()
        OR trader_id = auth.uid()
        OR private_rls.is_admin()
    );

DROP POLICY IF EXISTS "mentor_assignments_insert_policy" ON public.mentor_assignments;
CREATE POLICY "mentor_assignments_insert_policy"
    ON public.mentor_assignments FOR INSERT
    WITH CHECK (
        (
            status <> 'active'
            OR (parent_account_id IS NOT NULL AND child_account_id IS NOT NULL)
        )
        AND (
            parent_account_id IS NULL
            OR child_account_id IS NULL
            OR parent_account_id <> child_account_id
        )
        AND mentor_id <> trader_id
        AND (
            private_rls.is_admin()
            OR (
                trader_id = auth.uid()
                AND EXISTS (
                    SELECT 1
                    FROM public.profiles p
                    WHERE p.id = auth.uid()
                      AND p.role = 'trader'
                      AND p.status = 'active'
                )
                AND EXISTS (
                    SELECT 1
                    FROM public.mentor_directory md
                    WHERE md.id = mentor_id
                      AND md.role = 'mentor'
                      AND md.status = 'active'
                )
                AND (
                    child_account_id IS NULL
                    OR EXISTS (
                        SELECT 1
                        FROM public.mt5_accounts a
                        WHERE a.id = child_account_id
                          AND a.user_id = auth.uid()
                          AND a.account_role = 'child'
                          AND a.account_type = 'demo'
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS "mentor_assignments_update_policy" ON public.mentor_assignments;
CREATE POLICY "mentor_assignments_update_policy"
    ON public.mentor_assignments FOR UPDATE
    USING (
        private_rls.is_admin()
        OR (
            (mentor_id = auth.uid() OR trader_id = auth.uid())
            AND EXISTS (
                SELECT 1
                FROM public.profiles p
                WHERE p.id = auth.uid()
                  AND p.status = 'active'
            )
        )
    )
    WITH CHECK (
        (
            status <> 'active'
            OR (parent_account_id IS NOT NULL AND child_account_id IS NOT NULL)
        )
        AND (
            parent_account_id IS NULL
            OR child_account_id IS NULL
            OR parent_account_id <> child_account_id
        )
        AND mentor_id <> trader_id
        AND (
            private_rls.is_admin()
            OR (
                (mentor_id = auth.uid() OR trader_id = auth.uid())
                AND EXISTS (
                    SELECT 1
                    FROM public.profiles p
                    WHERE p.id = auth.uid()
                      AND p.status = 'active'
                )
                AND (
                    trader_id IS DISTINCT FROM auth.uid()
                    OR child_account_id IS NULL
                    OR EXISTS (
                        SELECT 1
                        FROM public.mt5_accounts a
                        WHERE a.id = child_account_id
                          AND a.user_id = auth.uid()
                          AND a.account_role = 'child'
                          AND a.account_type = 'demo'
                    )
                )
                AND (
                    mentor_id IS DISTINCT FROM auth.uid()
                    OR parent_account_id IS NULL
                    OR EXISTS (
                        SELECT 1
                        FROM public.mt5_accounts a
                        WHERE a.id = parent_account_id
                          AND a.user_id = auth.uid()
                          AND a.account_role = 'parent'
                          AND a.account_type = 'demo'
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS "mentor_assignments_delete_policy" ON public.mentor_assignments;
CREATE POLICY "mentor_assignments_delete_policy"
    ON public.mentor_assignments FOR DELETE
    USING (
        private_rls.is_admin()
        OR (
            (mentor_id = auth.uid() OR trader_id = auth.uid())
            AND EXISTS (
                SELECT 1
                FROM public.profiles p
                WHERE p.id = auth.uid()
                  AND p.status = 'active'
            )
        )
    );

-- ---- MT5_ACCOUNTS POLICIES ----
DROP POLICY IF EXISTS "mt5_accounts_select_policy" ON public.mt5_accounts;
CREATE POLICY "mt5_accounts_select_policy"
    ON public.mt5_accounts FOR SELECT
    USING (
        user_id = auth.uid()
        OR private_rls.is_admin()
        OR private_rls.is_mentor_of(user_id)
    );

DROP POLICY IF EXISTS "mt5_accounts_insert_policy" ON public.mt5_accounts;
CREATE POLICY "mt5_accounts_insert_policy"
    ON public.mt5_accounts FOR INSERT
    WITH CHECK (
        account_type = 'demo'
        AND (
            private_rls.is_admin()
            OR (
                user_id = auth.uid()
                AND terminal_token_hash IS NULL
                AND terminal_token_prefix IS NULL
                AND terminal_token_created_at IS NULL
                AND connection_status = 'disconnected'
                AND balance = 0
                AND equity = 0
                AND margin = 0
                AND free_margin = 0
                AND ping_ms = 0
                AND error_message IS NULL
                AND EXISTS (
                    SELECT 1
                    FROM public.profiles p
                    WHERE p.id = auth.uid()
                      AND p.status = 'active'
                      AND (
                          (p.role = 'trader' AND account_role = 'child')
                          OR (p.role = 'mentor' AND account_role = 'parent')
                      )
                )
            )
        )
    );

DROP POLICY IF EXISTS "mt5_accounts_update_policy" ON public.mt5_accounts;
CREATE POLICY "mt5_accounts_update_policy"
    ON public.mt5_accounts FOR UPDATE
    USING (
        private_rls.is_admin()
        OR (
            user_id = auth.uid()
            AND EXISTS (
                SELECT 1
                FROM public.profiles p
                WHERE p.id = auth.uid()
                  AND p.status = 'active'
            )
        )
    )
    WITH CHECK (
        account_type = 'demo'
        AND (
            private_rls.is_admin()
            OR (
                user_id = auth.uid()
                AND EXISTS (
                    SELECT 1
                    FROM public.profiles p
                    WHERE p.id = auth.uid()
                      AND p.status = 'active'
                )
            )
        )
    );

DROP POLICY IF EXISTS "mt5_accounts_delete_policy" ON public.mt5_accounts;
CREATE POLICY "mt5_accounts_delete_policy"
    ON public.mt5_accounts FOR DELETE
    USING (
        private_rls.is_admin()
        OR (
            user_id = auth.uid()
            AND EXISTS (
                SELECT 1
                FROM public.profiles p
                WHERE p.id = auth.uid()
                  AND p.status = 'active'
            )
        )
    );

-- ---- TRADES POLICIES ----
DROP POLICY IF EXISTS "trades_select_policy" ON public.trades;
CREATE POLICY "trades_select_policy"
    ON public.trades FOR SELECT
    USING (
        user_id = auth.uid()
        OR private_rls.is_admin()
        OR private_rls.is_mentor_of(user_id)
    );

DROP POLICY IF EXISTS "trades_insert_policy" ON public.trades;
CREATE POLICY "trades_insert_policy"
    ON public.trades FOR INSERT
    WITH CHECK (
        (
            user_id = auth.uid()
            AND EXISTS (
                SELECT 1 FROM public.mt5_accounts
                WHERE id = account_id AND user_id = auth.uid()
            )
        )
        OR private_rls.is_admin()
    );

DROP POLICY IF EXISTS "trades_update_policy" ON public.trades;
CREATE POLICY "trades_update_policy"
    ON public.trades FOR UPDATE
    USING (
        user_id = auth.uid()
        OR private_rls.is_admin()
    )
    WITH CHECK (
        (
            user_id = auth.uid()
            AND EXISTS (
                SELECT 1 FROM public.mt5_accounts
                WHERE id = account_id AND user_id = auth.uid()
            )
        )
        OR private_rls.is_admin()
    );

DROP POLICY IF EXISTS "trades_delete_policy" ON public.trades;
CREATE POLICY "trades_delete_policy"
    ON public.trades FOR DELETE
    USING (
        user_id = auth.uid()
        OR private_rls.is_admin()
    );

-- ---- TRADE_FEEDBACK POLICIES (Preserves Migration 14 Boolean ACL Compatibility) ----
DROP POLICY IF EXISTS "trade_feedback_select_policy" ON public.trade_feedback;
CREATE POLICY "trade_feedback_select_policy"
    ON public.trade_feedback FOR SELECT
    USING (
        author_id = auth.uid()
        OR private_rls.is_admin()
        OR private_rls.is_trade_owner(trade_feedback.trade_id)
    );

DROP POLICY IF EXISTS "trade_feedback_insert_policy" ON public.trade_feedback;
CREATE POLICY "trade_feedback_insert_policy"
    ON public.trade_feedback FOR INSERT
    WITH CHECK (
        private_rls.is_admin()
        OR (
            author_id = auth.uid()
            AND private_rls.is_mentor_of_trade_owner(trade_feedback.trade_id)
        )
    );

DROP POLICY IF EXISTS "trade_feedback_modify_policy" ON public.trade_feedback;
CREATE POLICY "trade_feedback_modify_policy"
    ON public.trade_feedback FOR UPDATE
    USING (author_id = auth.uid() OR private_rls.is_admin())
    WITH CHECK (
        (
            author_id = auth.uid()
            AND trade_id = trade_feedback.trade_id
        )
        OR private_rls.is_admin()
    );

DROP POLICY IF EXISTS "trade_feedback_delete_policy" ON public.trade_feedback;
CREATE POLICY "trade_feedback_delete_policy"
    ON public.trade_feedback FOR DELETE
    USING (author_id = auth.uid() OR private_rls.is_admin());

-- ---- BRIDGE PERSISTENCE POLICIES ----
DROP POLICY IF EXISTS "Service role and admin full access to bridge_instructions" ON public.bridge_instructions;
CREATE POLICY "Service role and admin full access to bridge_instructions"
    ON public.bridge_instructions FOR ALL
    USING (private_rls.is_service_role_or_admin())
    WITH CHECK (private_rls.is_service_role_or_admin());

DROP POLICY IF EXISTS "Account owners can view their bridge_instructions" ON public.bridge_instructions;
CREATE POLICY "Account owners can view their bridge_instructions"
    ON public.bridge_instructions FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.mt5_accounts a
            WHERE (a.id = child_account_id OR a.id = parent_account_id)
              AND a.user_id = auth.uid()
        )
        OR private_rls.is_service_role_or_admin()
    );

DROP POLICY IF EXISTS "Service role and admin full access to trade_mappings" ON public.trade_mappings;
CREATE POLICY "Service role and admin full access to trade_mappings"
    ON public.trade_mappings FOR ALL
    USING (private_rls.is_service_role_or_admin())
    WITH CHECK (private_rls.is_service_role_or_admin());

DROP POLICY IF EXISTS "Users can view their trade mappings" ON public.trade_mappings;
CREATE POLICY "Users can view their trade mappings"
    ON public.trade_mappings FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.mt5_accounts a
            WHERE (a.id = child_account_id OR a.id = parent_account_id)
              AND a.user_id = auth.uid()
        )
        OR private_rls.is_service_role_or_admin()
    );

DROP POLICY IF EXISTS "Service role and admin full access to bridge_sync_logs" ON public.bridge_sync_logs;
CREATE POLICY "Service role and admin full access to bridge_sync_logs"
    ON public.bridge_sync_logs FOR ALL
    USING (private_rls.is_service_role_or_admin())
    WITH CHECK (private_rls.is_service_role_or_admin());

-- ---- SAAS PRODUCT, BILLING, SETTINGS & AUDIT POLICIES ----
DROP POLICY IF EXISTS "mentor_profiles_select_policy" ON public.mentor_profiles;
CREATE POLICY "mentor_profiles_select_policy"
    ON public.mentor_profiles FOR SELECT
    USING (user_id = auth.uid() OR private_rls.is_admin());

DROP POLICY IF EXISTS "mentor_profiles_modify_policy" ON public.mentor_profiles;
CREATE POLICY "mentor_profiles_modify_policy"
    ON public.mentor_profiles FOR ALL
    USING (
        private_rls.is_admin()
        OR (user_id = auth.uid() AND private_rls.is_mentor())
    )
    WITH CHECK (
        private_rls.is_admin()
        OR (user_id = auth.uid() AND private_rls.is_mentor())
    );

DROP POLICY IF EXISTS "mentor_groups_select_policy" ON public.mentor_groups;
CREATE POLICY "mentor_groups_select_policy"
    ON public.mentor_groups FOR SELECT
    USING (mentor_id = auth.uid() OR private_rls.is_admin());

DROP POLICY IF EXISTS "mentor_groups_modify_policy" ON public.mentor_groups;
CREATE POLICY "mentor_groups_modify_policy"
    ON public.mentor_groups FOR ALL
    USING (private_rls.is_admin() OR (mentor_id = auth.uid() AND private_rls.is_mentor()))
    WITH CHECK (private_rls.is_admin() OR (mentor_id = auth.uid() AND private_rls.is_mentor()));

DROP POLICY IF EXISTS "platform_settings_admin_policy" ON public.platform_settings;
CREATE POLICY "platform_settings_admin_policy"
    ON public.platform_settings FOR ALL
    USING (private_rls.is_admin())
    WITH CHECK (private_rls.is_admin());

DROP POLICY IF EXISTS "audit_logs_admin_select_policy" ON public.audit_logs;
CREATE POLICY "audit_logs_admin_select_policy"
    ON public.audit_logs FOR SELECT
    USING (private_rls.is_admin());

DROP POLICY IF EXISTS "notifications_select_policy" ON public.notifications;
CREATE POLICY "notifications_select_policy"
    ON public.notifications FOR SELECT
    USING (
        private_rls.is_admin()
        OR user_id = auth.uid()
        OR (
            user_id IS NULL
            AND (
                target_role = 'all'
                OR EXISTS (
                    SELECT 1 FROM public.profiles p
                    WHERE p.id = auth.uid() AND p.status = 'active' AND p.role = target_role
                )
            )
        )
    );

DROP POLICY IF EXISTS "notifications_update_own_policy" ON public.notifications;
CREATE POLICY "notifications_update_own_policy"
    ON public.notifications FOR UPDATE
    USING (user_id = auth.uid() OR private_rls.is_admin())
    WITH CHECK (user_id = auth.uid() OR private_rls.is_admin());

DROP POLICY IF EXISTS "subscription_plans_select_policy" ON public.subscription_plans;
CREATE POLICY "subscription_plans_select_policy"
    ON public.subscription_plans FOR SELECT
    USING (is_active = TRUE OR private_rls.is_admin());

DROP POLICY IF EXISTS "subscription_plans_admin_policy" ON public.subscription_plans;
CREATE POLICY "subscription_plans_admin_policy"
    ON public.subscription_plans FOR ALL
    USING (private_rls.is_admin())
    WITH CHECK (private_rls.is_admin());

DROP POLICY IF EXISTS "subscriptions_select_policy" ON public.subscriptions;
CREATE POLICY "subscriptions_select_policy"
    ON public.subscriptions FOR SELECT
    USING (user_id = auth.uid() OR mentor_id = auth.uid() OR private_rls.is_admin());

DROP POLICY IF EXISTS "payments_select_policy" ON public.payments;
CREATE POLICY "payments_select_policy"
    ON public.payments FOR SELECT
    USING (user_id = auth.uid() OR private_rls.is_admin());

DROP POLICY IF EXISTS "invoices_select_policy" ON public.invoices;
CREATE POLICY "invoices_select_policy"
    ON public.invoices FOR SELECT
    USING (user_id = auth.uid() OR private_rls.is_admin());

DROP POLICY IF EXISTS "payment_webhooks_admin_select_policy" ON public.payment_webhooks;
CREATE POLICY "payment_webhooks_admin_select_policy"
    ON public.payment_webhooks FOR SELECT
    USING (private_rls.is_admin());

DROP POLICY IF EXISTS "brokers_admin_write" ON public.brokers;
CREATE POLICY "brokers_admin_write"
    ON public.brokers FOR ALL
    TO authenticated
    USING (private_rls.is_admin())
    WITH CHECK (private_rls.is_admin());

DROP POLICY IF EXISTS "broker_symbols_admin_write" ON public.broker_symbols;
CREATE POLICY "broker_symbols_admin_write"
    ON public.broker_symbols FOR ALL
    TO authenticated
    USING (private_rls.is_admin())
    WITH CHECK (private_rls.is_admin());

DROP POLICY IF EXISTS "mentor_invitations_select_scoped" ON public.mentor_trader_invitations;
CREATE POLICY "mentor_invitations_select_scoped"
    ON public.mentor_trader_invitations FOR SELECT
    TO authenticated
    USING (
        private_rls.is_admin()
        OR mentor_id = auth.uid()
        OR trader_id = auth.uid()
        OR (
            NULLIF(TRIM(lower(invited_email)), '') IS NOT NULL
            AND NULLIF(TRIM(lower(invited_email)), '') = NULLIF(
                TRIM(lower((SELECT p.email FROM public.profiles p WHERE p.id = auth.uid()))),
                ''
            )
        )
    );

DROP POLICY IF EXISTS "mentor_invitations_mentor_manage" ON public.mentor_trader_invitations;
CREATE POLICY "mentor_invitations_mentor_manage"
    ON public.mentor_trader_invitations FOR ALL
    TO authenticated
    USING (private_rls.is_admin() OR (mentor_id = auth.uid() AND private_rls.is_mentor()))
    WITH CHECK (private_rls.is_admin() OR (mentor_id = auth.uid() AND private_rls.is_mentor()));

-- ------------------------------------------------------------------------------
-- 5. Remove Legacy Public RPC Helper Functions (Eliminate /rest/v1/rpc/* Oracle)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.is_trade_owner(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_mentor_of_trade_owner(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_assigned_mentor(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_service_role_or_admin() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_mentor_of(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_mentor() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon, authenticated, service_role;

DROP FUNCTION IF EXISTS public.is_trade_owner(UUID);
DROP FUNCTION IF EXISTS public.is_mentor_of_trade_owner(UUID);
DROP FUNCTION IF EXISTS public.is_assigned_mentor(UUID);
DROP FUNCTION IF EXISTS public.is_service_role_or_admin();
DROP FUNCTION IF EXISTS public.is_mentor_of(UUID);
DROP FUNCTION IF EXISTS public.is_mentor();
DROP FUNCTION IF EXISTS public.is_admin();

-- Re-assert strict service_role / postgres execution only on backend-only RPCs
REVOKE ALL ON FUNCTION public.claim_pending_instructions(UUID, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_pending_instructions(UUID, INT, INT) TO service_role, postgres;

REVOKE ALL ON FUNCTION public.promote_user_to_admin(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_user_to_admin(TEXT) TO postgres, service_role;

-- ------------------------------------------------------------------------------
-- 6. Reload PostgREST Schema & Function Metadata
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

COMMIT;
