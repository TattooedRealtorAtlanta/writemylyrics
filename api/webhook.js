const Stripe = require('stripe');
const { supabase, TRIAL_SONG_LIMIT } = require('./_lib/supabase');
const { sendTrialStartEmail, sendTrialCardUsedEmail } = require('./_lib/resend');
const { getRawBody } = require('./_lib/body');

const PLAN_FROM_PRICE = {
  [process.env.STRIPE_PRO_PRICE_ID]: 'pro',
  [process.env.STRIPE_UNLIMITED_PRICE_ID]: 'unlimited'
};

// supabase-js returns errors instead of throwing them. Throw, so the handler
// answers 500 and Stripe retries the event instead of dropping it.
function check({ data, error }, what) {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}

const toIso = seconds => new Date(seconds * 1000).toISOString();

// The date a canceled subscription stops, or null if it will renew.
function endsOn(sub) {
  const at = sub.cancel_at || (sub.cancel_at_period_end &&
    (sub.trial_end || sub.current_period_end || sub.items?.data?.[0]?.current_period_end));
  return at ? toIso(at) : null;
}

function priceOf(sub) {
  const cents = sub.items?.data?.[0]?.price?.unit_amount || 0;
  return `$${cents % 100 ? (cents / 100).toFixed(2) : cents / 100}`;
}

/**
 * Record this card's trial. Returns false if the card already had one on a
 * different subscription. Safe to run again for the same subscription.
 */
async function claimTrialCard(sub) {
  const fingerprint = sub.default_payment_method?.card?.fingerprint;
  if (!fingerprint) {
    console.warn('Trial has no card fingerprint to check:', sub.id);
    return true;
  }
  const { error } = await supabase
    .from('trial_cards')
    .insert({ fingerprint, stripe_subscription_id: sub.id });
  if (!error) return true;
  if (error.code !== '23505') throw new Error('Trial card check failed: ' + error.message);

  const rows = check(await supabase
    .from('trial_cards')
    .select('stripe_subscription_id')
    .eq('fingerprint', fingerprint), 'Trial card lookup failed');
  return rows[0]?.stripe_subscription_id === sub.id;
}

// An email problem must not make Stripe resend a payment event.
async function sendQuietly(promise) {
  try {
    if (!await promise) console.error('Trial email was not accepted');
  } catch (e) {
    console.error('Trial email failed:', e.message);
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const sig = req.headers['stripe-signature'];

  // Must read raw body before any JSON parsing for signature verification
  let rawBody;
  try {
    rawBody = await getRawBody(req);
  } catch (e) {
    return res.status(400).json({ error: 'Could not read request body' });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      rawBody,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (e) {
    console.error('Webhook signature error:', e.message);
    return res.status(400).json({ error: `Webhook error: ${e.message}` });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const { supabase_id, plan } = session.metadata || {};
        if (supabase_id && plan && session.subscription) {
          // A retry can arrive hours later, so go by what the subscription is
          // now. Otherwise a late retry could hand Pro back after a cancel.
          const sub = await stripe.subscriptions.retrieve(session.subscription, {
            expand: ['default_payment_method']
          });
          if (['canceled', 'incomplete_expired', 'unpaid'].includes(sub.status)) break;

          const trialing = sub.status === 'trialing';
          if (trialing && !await claimTrialCard(sub)) {
            // Card already had a trial: cancel, don't charge. Mark the account
            // first so a failed cancel is retried by Stripe from here.
            const rows = check(await supabase
              .from('profiles')
              .update({ trial_used_at: new Date().toISOString() })
              .eq('id', supabase_id)
              .select('email, name'), 'Marking trial as used failed');
            await stripe.subscriptions.cancel(sub.id);
            if (rows.length) {
              await sendQuietly(sendTrialCardUsedEmail(rows[0].email, rows[0].name, {
                price: priceOf(sub), key: `trial-card-used/${sub.id}`
              }));
            }
            break;
          }

          const update = {
            stripe_subscription_id: sub.id,
            trial_used_at: new Date().toISOString(),
            trial_ends_at: trialing ? toIso(sub.trial_end) : null,
            plan_ends_at: endsOn(sub)
          };
          // Still 'incomplete' means payment is pending: link it now, and
          // customer.subscription.updated turns on Pro once it's paid.
          if (['active', 'trialing', 'past_due'].includes(sub.status)) update.plan = plan;

          const rows = check(await supabase
            .from('profiles')
            .update(update)
            .eq('id', supabase_id)
            .select('id, email, name'), 'Upgrade after checkout failed');
          if (!rows.length) {
            // Retrying won't help: the account is gone.
            console.error('Paid checkout has no matching account:', session.id);
            // Nobody could sign in to cancel it, so don't let it start charging.
            if (trialing) await stripe.subscriptions.cancel(sub.id);
          } else if (trialing) {
            await sendQuietly(sendTrialStartEmail(rows[0].email, rows[0].name, {
              endsAt: update.trial_ends_at, price: priceOf(sub),
              songLimit: TRIAL_SONG_LIMIT, key: `trial-start/${sub.id}`
            }));
          }
        }
        break;
      }

      case 'customer.subscription.updated': {
        // Handle plan changes made directly in Stripe dashboard
        const sub = event.data.object;
        const priceId = sub.items?.data?.[0]?.price?.id;
        const newPlan = PLAN_FROM_PRICE[priceId];
        if (newPlan && ['active', 'trialing'].includes(sub.status)) {
          check(await supabase
            .from('profiles')
            .update({
              plan: newPlan,
              trial_ends_at: sub.status === 'trialing' ? toIso(sub.trial_end) : null,
              plan_ends_at: endsOn(sub)
            })
            .eq('stripe_subscription_id', sub.id), 'Plan update failed');
        } else if (sub.status === 'past_due' && sub.trial_end &&
                   sub.trial_end === (sub.current_period_start ?? sub.items?.data?.[0]?.current_period_start)) {
          // The first charge after a trial was declined. Keep the trial's song
          // cap while Stripe retries, so a bad card doesn't get unlimited songs.
          check(await supabase
            .from('profiles')
            .update({ trial_ends_at: toIso(sub.trial_end) })
            .eq('stripe_subscription_id', sub.id), 'Keeping trial cap failed');
        } else if (['unpaid', 'canceled', 'incomplete_expired'].includes(sub.status)) {
          // Renewal failed and Stripe gave up retrying: stop giving Pro away.
          // past_due is left alone on purpose so a card that is retried and
          // succeeds doesn't bounce the customer to Free in between.
          check(await supabase
            .from('profiles')
            .update({ plan: 'free', trial_ends_at: null, plan_ends_at: null })
            .eq('stripe_subscription_id', sub.id), 'Downgrade failed');
        }
        break;
      }

      case 'customer.subscription.deleted': {
        // Subscription cancelled — downgrade to free
        const sub = event.data.object;
        check(await supabase
          .from('profiles')
          .update({ plan: 'free', stripe_subscription_id: null, trial_ends_at: null, plan_ends_at: null })
          .eq('stripe_subscription_id', sub.id), 'Downgrade after cancel failed');
        break;
      }

      default:
        // Unhandled event type — acknowledge and move on
        break;
    }
  } catch (e) {
    console.error('Webhook handler error:', e);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }

  return res.status(200).json({ received: true });
};
