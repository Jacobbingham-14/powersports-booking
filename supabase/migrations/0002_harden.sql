-- ============================================================
-- Hardening pass — both items flagged by Supabase's security
-- advisor immediately after 0001. Applied while the database was
-- still empty, which is the cheapest time to move an extension
-- that a live index depends on.
-- ============================================================

-- A mutable search_path lets a caller shadow the objects a function
-- resolves. Pinning it empty forces builtin/qualified resolution.
-- now() is in pg_catalog, which is always implicitly on the path.
alter function public.touch_updated_at() set search_path = '';

-- Supabase convention: extensions live outside public so user objects
-- cannot shadow them. btree_gist backs the no_double_booking exclusion
-- constraint, so this was verified afterwards — constraint definition
-- unchanged and its index still reports indisvalid = true.
create schema if not exists extensions;
alter extension btree_gist set schema extensions;
