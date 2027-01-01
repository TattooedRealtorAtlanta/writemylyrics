const Stripe = require('stripe');
const { supabase } = require('./_lib/supabase');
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
          const sub = await stripe.subscriptions.retrieve(session.subscription);
          if (['canceled', 'incomplete_expired', 'unpaid'].includes(sub.status)) break;

          const update = { stripe_subscription_id: sub.id };
          // Still 'incomplete' means payment is pending: link it now, and
          // customer.subscription.updated turns on Pro once it's paid.
          if (['active', 'trialing', 'past_due'].includes(sub.status)) update.plan = plan;

          const rows = check(await supabase
            .from('profiles')
            .update(update)
            .eq('id', supabase_id)
            .select('id'), 'Upgrade after checkout failed');
          if (!rows.length) {
            // Retrying won't help: the account is gone.
            console.error('Paid checkout has no matching account:', session.id);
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
            .update({ plan: newPlan })
            .eq('stripe_subscription_id', sub.id), 'Plan update failed');
        } else if (['unpaid', 'canceled', 'incomplete_expired'].includes(sub.status)) {
          // Renewal failed and Stripe gave up retrying: stop giving Pro away.
          // past_due is left alone on purpose so a card that is retried and
          // succeeds doesn't bounce the customer to Free in between.
          check(await supabase
            .from('profiles')
            .update({ plan: 'free' })
            .eq('stripe_subscription_id', sub.id), 'Downgrade failed');
        }
        break;
      }

      case 'customer.subscription.deleted': {
        // Subscription cancelled — downgrade to free
        const sub = event.data.object;
        check(await supabase
          .from('profiles')
          .update({ plan: 'free', stripe_subscription_id: null })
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
