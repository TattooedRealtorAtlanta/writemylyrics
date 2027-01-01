const Stripe = require('stripe');
const { supabase, getUser, getProfile, TRIAL_DAYS, TRIAL_SONG_LIMIT } = require('./_lib/supabase');
const { getJsonBody } = require('./_lib/body');
const { billingDate } = require('./_lib/resend');

const PRICE_IDS = {
  pro: process.env.STRIPE_PRO_PRICE_ID
};

/**
 * Open Stripe's customer portal, where the user can cancel, change their card
 * and see invoices. Lives here rather than in its own file because the Vercel
 * Hobby plan is at its 12-function limit. What the portal allows is set in
 * Stripe: Settings > Billing > Customer portal.
 */
async function openPortal(req, res, user) {
  try {
    const name = user.user_metadata?.name || user.user_metadata?.full_name;
    const profile = await getProfile(user.id, user.email, name);
    if (!profile?.stripe_customer_id) {
      return res.status(404).json({ error: 'There is no paid subscription on this account.' });
    }

    const origin =
      (req.headers.origin && req.headers.origin !== 'null')
        ? req.headers.origin
        : 'https://www.writemylyrics.ai';

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const session = await stripe.billingPortal.sessions.create({
      customer: profile.stripe_customer_id,
      return_url: `${origin}/`
    });
    return res.status(200).json({ url: session.url });
  } catch (e) {
    console.error('Stripe portal error:', e.message);
    return res.status(503).json({ error: 'Could not open billing. Please try again in a minute.' });
  }
}

/**
 * End the free trial now and charge the first month. Only ever called from a
 * button that says the card will be charged today.
 */
async function startProNow(res, user) {
  try {
    const profile = await getProfile(user.id, user.email);
    if (!profile?.stripe_subscription_id) {
      return res.status(404).json({ error: 'There is no trial on this account.' });
    }
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    let sub = await stripe.subscriptions.retrieve(profile.stripe_subscription_id);

    if (sub.status === 'trialing') {
      // error_if_incomplete: if the card is declined, nothing changes and the
      // trial carries on.
      sub = await stripe.subscriptions.update(sub.id, {
        trial_end: 'now',
        cancel_at_period_end: false,
        proration_behavior: 'none',
        payment_behavior: 'error_if_incomplete'
      });
    }
    if (sub.status !== 'active') {
      return res.status(409).json({ error: 'Your subscription needs attention. Open Settings, then Manage subscription.' });
    }

    // The webhook does this too. Doing it here means no wait for the customer.
    const { error } = await supabase
      .from('profiles')
      .update({ trial_ends_at: null, plan_ends_at: null })
      .eq('id', user.id);
    if (error) console.error('Clearing trial failed, webhook will retry:', error.message);
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('Start Pro now error:', e.message);
    if (e.type === 'StripeCardError') {
      return res.status(402).json({ error: 'Your card was declined. Update it in Settings, under Manage subscription.' });
    }
    return res.status(503).json({ error: 'Could not start Pro. Please check Settings before trying again.' });
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const user = await getUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  let body;
  try {
    body = await getJsonBody(req);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }

  if (body.action === 'portal') return openPortal(req, res, user);

  if (body.action === 'start_now') return startProNow(res, user);

  const { plan } = body;
  if (!plan || !PRICE_IDS[plan]) {
    return res.status(400).json({ error: 'plan must be "pro"' });
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  const name = user.user_metadata?.name || user.user_metadata?.full_name;
  const profile = await getProfile(user.id, user.email, name);

  // Get or create Stripe customer
  let customerId = profile?.stripe_customer_id;
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: user.email,
      name: profile?.name,
      metadata: { supabase_id: user.id }
    });
    customerId = customer.id;
    const { error: saveErr } = await supabase
      .from('profiles')
      .update({ stripe_customer_id: customerId })
      .eq('id', user.id);
    if (saveErr) {
      // An unsaved customer would get a second one next time, and the
      // existing-subscription check below would miss the first.
      console.error('Saving Stripe customer failed:', saveErr.message);
      return res.status(503).json({ error: 'Could not start checkout. Please try again in a minute.' });
    }
  }

  // Never sell a second subscription to someone who already has one. If the
  // webhook was slow or failed, the app can still show Free after a payment,
  // and the customer pays again (this double-charged our first subscriber on
  // 2026-12-13). Instead, repair the profile from Stripe and tell the client.
  let trial = false;
  try {
    // Close older unfinished checkouts first, so two open tabs can't both be
    // paid. Must run before the subscription check: if one is paid right now,
    // either expiring it fails (and we stop) or the check below sees it.
    for await (const open of stripe.checkout.sessions.list({
      customer: customerId, status: 'open', limit: 100
    })) {
      await stripe.checkout.sessions.expire(open.id);
    }

    const existing = await stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 10
    });
    const live = existing.data.find(s =>
      ['active', 'trialing', 'past_due'].includes(s.status)
    );
    if (live) {
      await supabase
        .from('profiles')
        .update({
          plan,
          stripe_subscription_id: live.id,
          trial_used_at: new Date().toISOString(),
          trial_ends_at: live.status === 'trialing' ? new Date(live.trial_end * 1000).toISOString() : null
        })
        .eq('id', user.id);
      return res.status(200).json({ alreadySubscribed: true, plan });
    }

    // One trial per account, and never for someone who has had Pro before.
    // One per card is enforced in the webhook, once the card is known.
    trial = !profile.trial_used_at &&
      !existing.data.some(s => s.status !== 'incomplete_expired');
  } catch (e) {
    // If Stripe can't be checked, refuse rather than risk a double charge.
    console.error('Existing subscription check failed:', e.message);
    return res.status(503).json({ error: 'Could not verify your subscription. Please try again in a minute.' });
  }

  // The button promised a free trial but this account can't have one. Say so
  // rather than sending them to a page that charges today.
  if (body.trial === true && !trial) {
    return res.status(200).json({ trialUnavailable: true });
  }

  // Determine origin for redirect URLs
  const origin =
    (req.headers.origin && req.headers.origin !== 'null')
      ? req.headers.origin
      : 'https://writemylyrics.ai';

  // Look the amount up from Stripe rather than hard-coding it. The GA4
  // purchase value then tracks whatever is actually charged, and can't drift
  // the way the $9/$19 revenue multipliers in supabase-admin.sql did when the
  // live price moved to $15.
  let amount = 0;
  let currency = 'USD';
  try {
    const price = await stripe.prices.retrieve(PRICE_IDS[plan]);
    amount = (price.unit_amount || 0) / 100;
    currency = (price.currency || 'usd').toUpperCase();
  } catch (e) {
    // Non-fatal: a failed lookup costs the revenue figure on one event, not
    // the checkout itself. Never block a sale over analytics.
    console.error('Stripe price lookup failed:', e.message);
  }

  // A trial has to state the price it turns into, so don't offer one without it.
  if (trial && !amount) {
    return res.status(503).json({ error: 'Could not start checkout. Please try again in a minute.' });
  }
  const priceText = `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
  const firstCharge = billingDate(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
  const trialParams = trial ? {
    subscription_data: { trial_period_days: TRIAL_DAYS },
    payment_method_collection: 'always',
    // Cards only: the one-trial-per-card check needs a card.
    payment_method_types: ['card'],
    // Short expiry keeps the date below accurate. Stripe's minimum is 30 minutes.
    expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
    custom_text: {
      submit: {
        message: `Free for ${TRIAL_DAYS} days, up to ${TRIAL_SONG_LIMIT} songs. On ${firstCharge} your card is charged ${priceText}, then ${priceText} every month until you cancel. To cancel: Settings, then Manage subscription. One trial per card.`
      }
    }
  } : {};

  try {
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: PRICE_IDS[plan], quantity: 1 }],
      success_url: `${origin}/?checkout=success&plan=${plan}&value=${trial ? 0 : amount}${trial ? '&trial=1' : ''}&currency=${currency}&sid={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/?checkout=cancel`,
      allow_promotion_codes: true,
      metadata: { supabase_id: user.id, plan },
      ...trialParams
    });

    return res.status(200).json({ url: session.url });
  } catch (e) {
    console.error('Stripe checkout error:', e);
    return res.status(500).json({ error: e.message });
  }
};
