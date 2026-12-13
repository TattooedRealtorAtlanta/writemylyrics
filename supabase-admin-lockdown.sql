-- ============================================================
-- WriteMyLyrics — Admin RPC lockdown (2026-12-13)
--
-- The admin_* functions are SECURITY DEFINER and were executable by the
-- public anon key, so anyone could read customer emails from the browser
-- regardless of the admin page password. This version:
--   * only answers callers signed in as an admin account (is_wml_admin)
--   * revokes execute from anon/public
--   * excludes test accounts (is_test_account)
--   * reports MRR as $15 x paying Pro subscribers (stripe_subscription_id set),
--     so comped Pro accounts don't count as revenue
-- ============================================================

CREATE OR REPLACE FUNCTION public.is_test_account(addr text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT addr IS NULL
      OR addr ILIKE 'wml-smoketest-%'
      OR addr ILIKE '%@mailinator.com';
$$;

CREATE OR REPLACE FUNCTION public.is_wml_admin()
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT lower(coalesce(auth.jwt() ->> 'email', '')) IN
         ('semiddleton2001@yahoo.com', 'semiddleton2024@gmail.com');
$$;

CREATE OR REPLACE FUNCTION public.admin_get_stats()
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE result json;
BEGIN
  IF NOT is_wml_admin() THEN RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501'; END IF;
  SELECT json_build_object(
    'total_users',    (SELECT count(*)::int FROM profiles WHERE NOT is_test_account(email)),
    'plan_free',      (SELECT count(*)::int FROM profiles WHERE plan = 'free'      AND NOT is_test_account(email)),
    'plan_pro',       (SELECT count(*)::int FROM profiles WHERE plan = 'pro'       AND NOT is_test_account(email)),
    'plan_unlimited', (SELECT count(*)::int FROM profiles WHERE plan = 'unlimited' AND NOT is_test_account(email)),
    'signups_today',  (SELECT count(*)::int FROM profiles WHERE created_at >= current_date              AND NOT is_test_account(email)),
    'signups_week',   (SELECT count(*)::int FROM profiles WHERE created_at >= date_trunc('week', now()) AND NOT is_test_account(email)),
    'total_songs',    (SELECT count(*)::int FROM songs s JOIN profiles p ON p.id = s.user_id WHERE NOT is_test_account(p.email)),
    'songs_today',    (SELECT count(*)::int FROM songs s JOIN profiles p ON p.id = s.user_id WHERE s.created_at >= current_date AND NOT is_test_account(p.email)),
    'songs_week',     (SELECT count(*)::int FROM songs s JOIN profiles p ON p.id = s.user_id WHERE s.created_at >= date_trunc('week', now()) AND NOT is_test_account(p.email)),
    'top_genres', (
      SELECT COALESCE(json_agg(g), '[]'::json) FROM (
        SELECT s.genre, count(*)::int AS cnt
        FROM songs s JOIN profiles p ON p.id = s.user_id
        WHERE s.genre IS NOT NULL AND s.genre <> '' AND NOT is_test_account(p.email)
        GROUP BY s.genre ORDER BY cnt DESC LIMIT 5) g),
    'monthly_revenue_pro',       (SELECT count(*)::int FROM profiles WHERE plan = 'pro' AND stripe_subscription_id IS NOT NULL) * 15,
    'monthly_revenue_unlimited', 0,
    'monthly_revenue_total',     (SELECT count(*)::int FROM profiles WHERE plan = 'pro' AND stripe_subscription_id IS NOT NULL) * 15
  ) INTO result;
  RETURN result;
END; $$;

CREATE OR REPLACE FUNCTION public.admin_get_recent_signups()
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE result json;
BEGIN
  IF NOT is_wml_admin() THEN RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501'; END IF;
  SELECT COALESCE(json_agg(u), '[]'::json) INTO result FROM (
    SELECT email, name, plan, usage_count, created_at
    FROM profiles WHERE NOT is_test_account(email)
    ORDER BY created_at DESC LIMIT 10) u;
  RETURN result;
END; $$;

CREATE OR REPLACE FUNCTION public.admin_get_feedback()
RETURNS TABLE(id uuid, user_id uuid, email text, rating smallint, comment text, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT is_wml_admin() THEN RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501'; END IF;
  RETURN QUERY
    SELECT f.id, f.user_id, p.email, f.rating, f.comment, f.created_at
    FROM feedback f LEFT JOIN profiles p ON p.id = f.user_id
    ORDER BY f.created_at DESC LIMIT 10;
END; $$;

REVOKE EXECUTE ON FUNCTION public.admin_get_stats()          FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.admin_get_recent_signups() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.admin_get_feedback()       FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.admin_get_stats()          TO authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_get_recent_signups() TO authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_get_feedback()       TO authenticated;
