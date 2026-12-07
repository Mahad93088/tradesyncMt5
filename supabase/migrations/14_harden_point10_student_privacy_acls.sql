-- ==============================================================================
-- TradeSync MT5: Migration 14 - Harden Point 10 Student Privacy Table & Column ACLs
-- ==============================================================================
-- Phase 2 PostgreSQL ACL Hardening for PDF Point 10 (Student API & UI Privacy):
--   1. Revokes all direct table-level and column-level PostgREST privileges from
--      PUBLIC, anon, and authenticated on:
--        - public.bridge_instructions
--        - public.trade_mappings
--        - public.mentor_assignments
--        - public.trades
--      preventing direct browser Supabase/PostgREST SELECT/DML exposure of
--      parent_account_id, parent_ticket, parent_trade_ticket, parent_lots,
--      notes, rejection_reason, suspended_by, or other users' rows.
--   2. Preserves full operational privileges on all four tables for postgres
--      and service_role so the Express backend API and
--      public.claim_pending_instructions(UUID, INT, INT) continue functioning.
--   3. Preserves all existing RLS policies (non-destructive ENABLE ROW LEVEL
--      SECURITY) as defense-in-depth and updates cross-table RLS policies on
--      public.trade_feedback and public.profiles to call strictly boolean
--      SECURITY DEFINER helpers instead of querying restricted tables directly
--      as authenticated.
--   4. Sweeps pg_attribute column-level ACLs across every non-dropped column of
--      all four tables after table-level REVOKE ALL.
--   5. Triggers PostgREST schema & privilege cache reload.
--
-- Realtime Impact Note:
--   Authenticated Postgres Changes (postgres_changes) subscriptions on
--   public.trades, public.trade_mappings, and public.mentor_assignments may
--   stop delivering events after their SELECT privileges are revoked. The
--   existing 10-second polling fallback in AppContext.tsx remains intact.
--
-- Transactional and idempotent. Does NOT weaken RLS or modify account types.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Re-assert Row-Level Security Remains Enabled (Defense-in-Depth)
-- ------------------------------------------------------------------------------
ALTER TABLE public.bridge_instructions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trade_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mentor_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trade_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 2. Boolean SECURITY DEFINER RLS Helpers for Dependent Policies
-- ------------------------------------------------------------------------------
-- Revoking direct SELECT on public.trades and public.mentor_assignments from
-- authenticated would otherwise cause cross-table RLS subqueries in
-- public.trade_feedback and public.profiles to fail with SQLSTATE 42501
-- ("permission denied for table ...").
-- These helpers return strictly BOOLEAN values, bind search_path to
-- pg_catalog, pg_temp with fully schema-qualified references, and expose
-- zero table columns or rows.

CREATE OR REPLACE FUNCTION public.is_trade_owner(p_trade_id UUID)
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

CREATE OR REPLACE FUNCTION public.is_mentor_of_trade_owner(p_trade_id UUID)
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
          AND public.is_mentor_of(t.user_id)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_assigned_mentor(p_mentor_id UUID)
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

ALTER FUNCTION public.is_trade_owner(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_trade_owner(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_trade_owner(UUID) TO authenticated, service_role, postgres;

ALTER FUNCTION public.is_mentor_of_trade_owner(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_mentor_of_trade_owner(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_mentor_of_trade_owner(UUID) TO authenticated, service_role, postgres;

ALTER FUNCTION public.is_assigned_mentor(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_assigned_mentor(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_assigned_mentor(UUID) TO authenticated, service_role, postgres;

-- Update dependent RLS policies on public.trade_feedback so authenticated
-- feedback reads and mentor inserts remain compatible after trades ACL revoke,
-- preserving exact 1:1 authorization parity with Migration 01.
DROP POLICY IF EXISTS "trade_feedback_select_policy" ON public.trade_feedback;
CREATE POLICY "trade_feedback_select_policy"
    ON public.trade_feedback FOR SELECT
    USING (
        author_id = auth.uid()
        OR public.is_admin()
        OR public.is_trade_owner(trade_feedback.trade_id)
    );

DROP POLICY IF EXISTS "trade_feedback_insert_policy" ON public.trade_feedback;
CREATE POLICY "trade_feedback_insert_policy"
    ON public.trade_feedback FOR INSERT
    WITH CHECK (
        public.is_admin()
        OR (
            author_id = auth.uid()
            AND public.is_mentor_of_trade_owner(trade_feedback.trade_id)
        )
    );

-- Update dependent RLS policy on public.profiles so authenticated profile reads
-- remain compatible after mentor_assignments ACL revoke, preserving exact 1:1
-- authorization parity with Migration 01.
DROP POLICY IF EXISTS "profiles_select_policy" ON public.profiles;
CREATE POLICY "profiles_select_policy"
    ON public.profiles FOR SELECT
    USING (
        auth.uid() = id
        OR public.is_admin()
        OR public.is_mentor_of(id)
        OR public.is_assigned_mentor(public.profiles.id)
    );

-- ------------------------------------------------------------------------------
-- 3. Revoke Direct Client Table & Column ACLs on Point 10 Sensitive Tables
-- ------------------------------------------------------------------------------
-- Table-level REVOKE ALL must run BEFORE sweeping/removing column-level ACLs.
REVOKE ALL PRIVILEGES ON TABLE
    public.bridge_instructions,
    public.trade_mappings,
    public.mentor_assignments,
    public.trades
FROM PUBLIC, anon, authenticated;

-- Sweep every existing non-dropped column across all four tables via
-- pg_attribute so no legacy column-level grant can survive for PUBLIC/anon/authenticated.
DO $$
DECLARE
    v_table_name TEXT;
    v_col RECORD;
BEGIN
    FOR v_table_name IN
        SELECT unnest(ARRAY[
            'bridge_instructions',
            'trade_mappings',
            'mentor_assignments',
            'trades'
        ])
    LOOP
        FOR v_col IN
            SELECT att.attname AS column_name
            FROM pg_attribute att
            JOIN pg_class cls ON cls.oid = att.attrelid
            JOIN pg_namespace ns ON ns.oid = cls.relnamespace
            WHERE ns.nspname = 'public'
              AND cls.relname = v_table_name
              AND cls.relkind IN ('r', 'p')
              AND att.attnum > 0
              AND NOT att.attisdropped
        LOOP
            EXECUTE format(
                'REVOKE ALL (%I) ON TABLE public.%I FROM PUBLIC, anon, authenticated;',
                v_col.column_name,
                v_table_name
            );
        END LOOP;
    END LOOP;
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. Preserve Backend service_role, postgres, and RPC Execution Privileges
-- ------------------------------------------------------------------------------
GRANT ALL PRIVILEGES ON TABLE
    public.bridge_instructions,
    public.trade_mappings,
    public.mentor_assignments,
    public.trades
TO postgres, service_role;

REVOKE ALL ON FUNCTION public.claim_pending_instructions(UUID, INT, INT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_pending_instructions(UUID, INT, INT)
    TO service_role, postgres;

-- ------------------------------------------------------------------------------
-- 5. Refresh PostgREST Schema & Privilege Cache
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

COMMIT;
