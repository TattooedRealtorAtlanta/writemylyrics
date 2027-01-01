const Stripe = require('stripe');
const { supabase, songAllowance, getUser, getProfile } = require('./_lib/supabase');
const { sendWelcomeEmail, scheduleNudgeEmail, sendDay3Email, sendDay7Email, sendDay14Email, sendTrialReminderEmail, sendPasswordResetEmail } = require('./_lib/resend');

const NURTURE_BATCH = 50; // max users to email per cron run per tier

/**
 * Remind trial users at least 2 days before their first charge. Runs daily, so
 * the window is 3 days wide and each reminder lands 2 to 3 days ahead. Stripe
 * is asked first so nobody who already canceled is told they'll be charged.
 */
async function sendTrialReminders() {
  const now = Date.now();
  const { data: due, error } = await supabase
    .from('profiles')
    .select('id, email, name, stripe_subscription_id')
    .eq('trial_reminder_sent', false)
    .not('stripe_subscription_id', 'is', null)
    .gt('trial_ends_at', new Date(now).toISOString())
    .lte('trial_ends_at', new Date(now + 3 * 24 * 60 * 60 * 1000).toISOString());
  if (error) throw new Error(error.message);
  if (!due.length) return 0;

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let sent = 0;
  for (const u of due) {
    try {
      const sub = await stripe.subscriptions.retrieve(u.stripe_subscription_id);
      if (sub.status !== 'trialing' || sub.cancel_at_period_end || sub.cancel_at) continue;
      const cents = sub.items.data[0].price.unit_amount;
      const result = await sendTrialReminderEmail(u.email, u.name, {
        endsAt: sub.trial_end * 1000,
        price: `$${cents % 100 ? (cents / 100).toFixed(2) : cents / 100}`,
        key: `trial-reminder/${sub.id}`
      });
      // Not accepted: leave the flag off so tomorrow's run tries again.
      if (!result?.id) continue;
      await supabase.from('profiles').update({ trial_reminder_sent: true }).eq('id', u.id);
      sent++;
    } catch (e) {
      console.error('[trial reminder]', u.id, e.message);
    }
  }
  return sent;
}

async function handleNurtureCron(res) {
  // First, because it's about money and the rest is marketing.
  let trialReminders = 0;
  try {
    trialReminders = await sendTrialReminders();
  } catch (e) {
    console.error('[trial reminders]', e.message);
  }

  const now = new Date();
  const sent = { day3: 0, day7: 0, day14: 0, trialReminders };

  // Cutoffs: send if signed up at least N days ago and flag not yet set.
  // Using <= threshold (not a narrow window) so missed cron runs self-heal on next run.
  // 60-day upper bound prevents emailing very old accounts if migration ran late.
  const upper = new Date(now - 60 * 24 * 60 * 60 * 1000).toISOString();
  const cut3  = new Date(now -  3 * 24 * 60 * 60 * 1000).toISOString();
  const cut7  = new Date(now -  7 * 24 * 60 * 60 * 1000).toISOString();
  const cut14 = new Date(now - 14 * 24 * 60 * 60 * 1000).toISOString();

  // ── Day 3: zero-song users ────────────────────────────────────────────────
  const { data: day3Users } = await supabase
    .from('profiles')
    .select('id, email, name')
    .eq('warn3_sent', false)
    .eq('usage_count', 0)
    .is('trial_used_at', null)
    .lte('created_at', cut3)
    .gte('created_at', upper)
    .limit(NURTURE_BATCH);

  for (const u of day3Users || []) {
    const { data: claimed } = await supabase
      .from('profiles')
      .update({ warn3_sent: true })
      .eq('id', u.id)
      .eq('warn3_sent', false)
      .select('id')
      .single();
    if (claimed) {
      await sendDay3Email(u.email, u.name).catch(e => console.error('[nurture day3]', u.id, e.message));
      sent.day3++;
    }
  }

  // ── Day 7: all users ──────────────────────────────────────────────────────
  const { data: day7Users } = await supabase
    .from('profiles')
    .select('id, email, name')
    .eq('warn7_sent', false)
    .lte('created_at', cut7)
    .gte('created_at', upper)
    .limit(NURTURE_BATCH);

  for (const u of day7Users || []) {
    const { data: claimed } = await supabase
      .from('profiles')
      .update({ warn7_sent: true })
      .eq('id', u.id)
      .eq('warn7_sent', false)
      .select('id')
      .single();
    if (claimed) {
      await sendDay7Email(u.email, u.name).catch(e => console.error('[nurture day7]', u.id, e.message));
      sent.day7++;
    }
  }

  // ── Day 14: free-plan users only (upgrade push) ───────────────────────────
  const { data: day14Users } = await supabase
    .from('profiles')
    .select('id, email, name')
    .eq('warn14_sent', false)
    .eq('plan', 'free')
    .lte('created_at', cut14)
    .gte('created_at', upper)
    .limit(NURTURE_BATCH);

  for (const u of day14Users || []) {
    const { data: claimed } = await supabase
      .from('profiles')
      .update({ warn14_sent: true })
      .eq('id', u.id)
      .eq('warn14_sent', false)
      .select('id')
      .single();
    if (claimed) {
      await sendDay14Email(u.email, u.name).catch(e => console.error('[nurture day14]', u.id, e.message));
      sent.day14++;
    }
  }

  console.log('[nurture cron] sent:', sent);
  return res.status(200).json({ ok: true, sent });
}

/**
 * Cancel every Stripe subscription that could still bill this user.
 * Throws if Stripe or the database can't confirm it, so the caller can stop
 * before deleting the account.
 */
async function cancelBilling(userId) {
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('stripe_customer_id, stripe_subscription_id')
    .eq('id', userId)
    .maybeSingle();

  if (error) throw new Error('Profile lookup failed: ' + error.message);

  const customerId = profile?.stripe_customer_id;
  const subscriptionId = profile?.stripe_subscription_id;
  if (!customerId && !subscriptionId) return; // never went to checkout

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const ended = ['canceled', 'incomplete_expired'];
  const toCancel = new Set();

  // Check Stripe itself, not just the saved ID: a customer can have a
  // subscription the profile doesn't know about (see 2026-12-13 double charge).
  if (customerId) {
    // Close unfinished checkouts first so one can't be paid after deletion.
    for await (const session of stripe.checkout.sessions.list({
      customer: customerId, status: 'open', limit: 100
    })) {
      await stripe.checkout.sessions.expire(session.id);
    }
    for await (const sub of stripe.subscriptions.list({
      customer: customerId, status: 'all', limit: 100
    })) {
      if (!ended.includes(sub.status)) toCancel.add(sub.id);
    }
  }

  if (subscriptionId && !toCancel.has(subscriptionId)) {
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    if (!ended.includes(sub.status)) toCancel.add(sub.id);
  }

  for (const id of toCancel) {
    await stripe.subscriptions.cancel(id);
  }
}

/**
 * Email a password reset link. Always answers the same way, so it can't be used
 * to find out which emails have accounts.
 */
async function handleReset(req, res) {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!email || email.length > 254 || !email.includes('@')) {
    return res.status(400).json({ error: 'Please enter your email.' });
  }
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id, name')
    .eq('email', email)
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error('[reset] lookup failed:', error.message);
    return res.status(503).json({ error: 'Please try again in a minute.' });
  }
  if (profile) {
    try {
      // One every 2 minutes, so nobody can flood someone's inbox.
      const { data: found } = await supabase.auth.admin.getUserById(profile.id);
      const last = Date.parse(found?.user?.recovery_sent_at || '') || 0;
      if (Date.now() - last > 2 * 60 * 1000) {
        const { data, error: linkErr } = await supabase.auth.admin.generateLink({ type: 'recovery', email });
        if (linkErr) throw linkErr;
        const sent = await sendPasswordResetEmail(email, profile.name, data.properties.hashed_token);
        if (!sent?.id) console.error('[reset] email was not accepted');
      }
    } catch (e) {
      console.error('[reset]', e.message);
    }
  }
  return res.status(200).json({ ok: true });
}

module.exports = async function handler(req, res) {
  // ── CRON: GET /api/user?action=nurture ──────────────────────────────────
  // Invoked daily by Vercel Cron. Requires CRON_SECRET env var set in Vercel dashboard.
  const urlObj = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'GET' && urlObj.searchParams.get('action') === 'nurture') {
    const cronSecret = process.env.CRON_SECRET;
    const authHeader = req.headers.authorization || '';
    if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return handleNurtureCron(res);
  }
  if (req.method === 'POST' && urlObj.searchParams.get('action') === 'reset') {
    return handleReset(req, res);
  }

  const user = await getUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  // ── GET: return profile ──────────────────────────────────────────────────
  if (req.method === 'GET') {
    const name = user.user_metadata?.name || user.user_metadata?.full_name;

    let profile;
    try {
      profile = await getProfile(user.id, user.email, name);
    } catch (e) {
      console.error('[/api/user GET] getProfile threw:', e.message);
      return res.status(500).json({ error: e.message });
    }

    if (!profile) {
      console.error('[/api/user GET] getProfile returned null for user:', user.id);
      return res.status(500).json({ error: 'Profile not found' });
    }

    // ── Send welcome emails on first login ───────────────────────────────
    // Atomic claim: only proceeds for the row where welcome_sent is still false.
    // If two requests race, only one UPDATE returns a row — prevents duplicates.
    if (!profile.welcome_sent) {
      const { data: claimed, error: claimErr } = await supabase
        .from('profiles')
        .update({ welcome_sent: true })
        .eq('id', user.id)
        .eq('welcome_sent', false)
        .select('id')
        .single();

      if (claimErr) {
        // Most likely cause: migration not yet run — welcome_sent column missing
        console.error('[/api/user] welcome_sent claim failed:', claimErr.message, '| code:', claimErr.code);
      }

      if (claimed) {
        // This request won the race — send all three emails
        const signupTime = new Date();
        const displayName = profile.name || name || '';
        const toEmail = profile.email || user.email;

        try {
          // Email 1 — immediate
          await sendWelcomeEmail(toEmail, displayName);

          // Email 2 — 48h nudge (scheduled; store ID so we can cancel on first gen)
          const nudgeResult = await scheduleNudgeEmail(toEmail, displayName, signupTime);
          if (nudgeResult?.id) {
            await supabase
              .from('profiles')
              .update({ email_nudge_id: nudgeResult.id })
              .eq('id', user.id);
          }
          // Day 7 / Day 14 emails are handled by the daily nurture cron (/api/user?action=nurture)

        } catch (emailErr) {
          // Email failure must never break the login flow
          console.error('[/api/user] welcome email error:', emailErr.message);
        }
      }
    }

    // Reset monthly usage if 30+ days have passed
    const now = new Date();
    const resetAt = new Date(profile.usage_reset_at);
    const daysSinceReset = (now - resetAt) / (1000 * 60 * 60 * 24);
    let usageCount = profile.usage_count;

    if (daysSinceReset >= 30 && profile.plan === 'free') {
      await supabase
        .from('profiles')
        .update({ usage_count: 0, usage_reset_at: now.toISOString() })
        .eq('id', user.id);
      usageCount = 0;
    }

    // Count paying Pro members (active Stripe subscription only) for upgrade modal
    let proCount = 0;
    try {
      const { count } = await supabase
        .from('profiles')
        .select('id', { count: 'exact', head: true })
        .in('plan', ['pro', 'unlimited'])
        .not('stripe_subscription_id', 'is', null)
        .is('trial_ends_at', null);
      proCount = count || 0;
    } catch { /* non-critical */ }

    // Lifetime song count — used client-side to distinguish true new users from monthly resets
    let songsCount = 0;
    try {
      const { count } = await supabase
        .from('songs')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', user.id);
      songsCount = count || 0;
    } catch { /* non-critical */ }

    const allowance = songAllowance(profile);

    return res.status(200).json({
      id: profile.id,
      email: profile.email,
      name: profile.name,
      plan: profile.plan,
      usage: allowance.trial ? allowance.used : usageCount,
      limit: allowance.limit,
      trial_ends_at: allowance.trial ? profile.trial_ends_at : null,
      plan_ends_at: profile.plan !== 'free' ? profile.plan_ends_at || null : null,
      trial_eligible: profile.plan === 'free' && !profile.trial_used_at,
      reset_at: profile.usage_reset_at || null,
      pro_count: proCount,
      songs_count: songsCount,
      // Settings defaults
      default_genre:     profile.default_genre     || null,
      default_moods:     profile.default_moods     || null,
      default_tempo:     profile.default_tempo     || null,
      default_structure: profile.default_structure || null,
      default_pov:       profile.default_pov       || null,
      default_language:  profile.default_language  || null,
    });
  }

  // ── PATCH: save settings ─────────────────────────────────────────────────
  if (req.method === 'PATCH') {
    const {
      display_name,
      default_genre,
      default_moods,
      default_tempo,
      default_structure,
      default_pov,
      default_language,
    } = req.body || {};

    const updates = {};
    if (display_name   !== undefined) updates.name             = String(display_name).trim().slice(0, 80) || null;
    if (default_genre  !== undefined) updates.default_genre    = default_genre  || null;
    if (default_moods  !== undefined) updates.default_moods    = default_moods  || null;
    if (default_tempo  !== undefined) updates.default_tempo    = default_tempo  || null;
    if (default_structure !== undefined) updates.default_structure = default_structure || null;
    if (default_pov    !== undefined) updates.default_pov      = default_pov    || null;
    if (default_language !== undefined) updates.default_language = default_language || null;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    const { data, error } = await supabase
      .from('profiles')
      .update(updates)
      .eq('id', user.id)
      .select()
      .single();

    if (error) {
      console.error('[/api/user PATCH] update error:', error.message);
      return res.status(500).json({ error: error.message });
    }

    return res.status(200).json({
      id: data.id,
      email: data.email,
      name: data.name,
      plan: data.plan,
      default_genre:     data.default_genre     || null,
      default_moods:     data.default_moods     || null,
      default_tempo:     data.default_tempo     || null,
      default_structure: data.default_structure || null,
      default_pov:       data.default_pov       || null,
      default_language:  data.default_language  || null,
    });
  }

  // ── DELETE: permanently delete account and all associated data ──────────
  if (req.method === 'DELETE') {
    // Stop billing first. If that can't be confirmed, keep the account so
    // nobody is charged for an account that no longer exists.
    try {
      await cancelBilling(user.id);
    } catch (e) {
      console.error('[/api/user DELETE] cancelBilling error:', e.message);
      return res.status(503).json({
        error: 'We could not cancel your subscription, so your account was not deleted. Please try again in a minute.'
      });
    }

    // supabase.auth.admin.deleteUser cascades through all foreign keys:
    // profiles, songs, song_versions, song_votes, song_cowriters, song_suggestions
    const { error } = await supabase.auth.admin.deleteUser(user.id);
    if (error) {
      console.error('[/api/user DELETE] deleteUser error:', error.message);
      return res.status(500).json({ error: 'Failed to delete account: ' + error.message });
    }
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
