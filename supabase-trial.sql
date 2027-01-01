-- WriteMyLyrics: 7-day Pro trial. Safe to run more than once.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS trial_used_at       timestamptz,              -- set once a trial or Pro has ever started
  ADD COLUMN IF NOT EXISTS trial_ends_at       timestamptz,              -- set only while the trial song cap applies
  ADD COLUMN IF NOT EXISTS trial_usage         integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS trial_reminder_sent boolean NOT NULL DEFAULT false;

-- Anyone who already subscribed doesn't get a trial.
UPDATE public.profiles SET trial_used_at = now()
WHERE trial_used_at IS NULL AND (plan <> 'free' OR stripe_subscription_id IS NOT NULL);

-- One trial per card. Kept after account deletion so a new account can't reuse
-- the card. Holds Stripe's fingerprint, never a card number.
CREATE TABLE IF NOT EXISTS public.trial_cards (
  fingerprint            text PRIMARY KEY,
  stripe_subscription_id text NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.trial_cards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.trial_cards FROM anon, authenticated;
GRANT SELECT, INSERT ON public.trial_cards TO service_role;

-- Admin revenue: don't count people still on a free trial.
CREATE OR REPLACE FUNCTION public.admin_get_stats()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
    'monthly_revenue_pro',       (SELECT count(*)::int FROM profiles WHERE plan = 'pro' AND stripe_subscription_id IS NOT NULL AND trial_ends_at IS NULL) * 15,
    'monthly_revenue_unlimited', 0,
    'monthly_revenue_total',     (SELECT count(*)::int FROM profiles WHERE plan = 'pro' AND stripe_subscription_id IS NOT NULL AND trial_ends_at IS NULL) * 15
  ) INTO result;
  RETURN result;
END; $function$;
