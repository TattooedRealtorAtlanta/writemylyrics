-- When a canceled subscription stops. Set only after the customer cancels and
-- until the plan actually ends, so the site can say so. Safe to run again.
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS plan_ends_at timestamptz;
