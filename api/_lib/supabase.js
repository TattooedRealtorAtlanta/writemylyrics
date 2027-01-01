// Node.js 20 lacks native WebSocket — polyfill before @supabase/realtime-js loads
if (!globalThis.WebSocket) {
  globalThis.WebSocket = require('ws');
}

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  console.error('[supabase.js] MISSING ENV VARS — SUPABASE_URL:', !!SUPABASE_URL, '| SUPABASE_SECRET_KEY:', !!SUPABASE_SECRET_KEY);
}

// Service-role client — full DB access, never expose to browser
const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SECRET_KEY,
  { auth: { persistSession: false } }
);

const PLAN_LIMITS = { free: 3, pro: Infinity, unlimited: Infinity };

// Genres a free account may write in. Everything else is Pro.
// Values must match the data-v attributes on #genreGrid in index.html.
const FREE_GENRES = ['Country', 'Pop', 'Rock', 'Rap / Hip Hop', 'Military / Patriotic'];

/**
 * Verify a Supabase JWT and return the authenticated user.
 * Returns null if token is missing or invalid.
 */
async function getUser(req) {
  const auth = req.headers.authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error) {
    console.error('[getUser] supabase.auth.getUser error:', error.message);
    return null;
  }
  if (!user) return null;
  return user;
}

/**
 * Fetch (or auto-create) the user's profile row.
 */
async function getProfile(userId, email, name) {
  const { data: existing, error: fetchError } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single();

  if (fetchError && fetchError.code !== 'PGRST116') {
    // PGRST116 = "no rows found" — expected when profile doesn't exist yet
    console.error('[getProfile] fetch error:', fetchError.message, fetchError.code);
    throw new Error('DB fetch failed: ' + fetchError.message);
  }

  if (existing) return existing;

  // Create on first access if the DB trigger missed it
  const { data: created, error: insertError } = await supabase
    .from('profiles')
    .insert({
      id: userId,
      email,
      name: name || (email ? email.split('@')[0] : 'User'),
      plan: 'free',
      usage_count: 0,
      usage_reset_at: new Date().toISOString()
    })
    .select()
    .single();

  if (insertError) {
    console.error('[getProfile] insert error:', insertError.message, insertError.code);
    throw new Error('DB insert failed: ' + insertError.message);
  }

  return created;
}

// Pro trial. Songs and Tweak & Refine rewrites both count toward the cap.
const TRIAL_DAYS = 7;
const TRIAL_SONG_LIMIT = 20;

/**
 * How many songs this profile has used, out of how many, and which column
 * counts them. Trial songs are counted apart from the free monthly count so
 * canceling a trial doesn't eat into the free plan.
 */
function songAllowance(profile) {
  if (profile.plan !== 'free' && profile.trial_ends_at) {
    return { trial: true, column: 'trial_usage', used: profile.trial_usage || 0, limit: TRIAL_SONG_LIMIT };
  }
  return { trial: false, column: 'usage_count', used: profile.usage_count, limit: PLAN_LIMITS[profile.plan] ?? 3 };
}

module.exports = { supabase, PLAN_LIMITS, TRIAL_DAYS, TRIAL_SONG_LIMIT, songAllowance, FREE_GENRES, getUser, getProfile };
