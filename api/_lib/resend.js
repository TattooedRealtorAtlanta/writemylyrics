// Read at call time, not module load time — ensures Vercel env vars are always current
function getKey() { return process.env.RESEND_API_KEY; }

const FROM = 'Scott at WriteMyLyrics <support@writemylyrics.ai>';
const APP_URL = 'https://writemylyrics.ai';

async function resendRequest(path, body, idempotencyKey) {
  const key = getKey();
  if (!key) {
    console.warn('[resend] RESEND_API_KEY not set — skipping email');
    return null;
  }
  console.log(`[resend] sending to ${path}`, { to: body.to, subject: body.subject, scheduled_at: body.scheduled_at || 'immediate' });
  const res = await fetch(`https://api.resend.com${path}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${key}`,
      'Content-Type': 'application/json',
      // Stops a repeated Stripe event from sending the same email twice.
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`[resend] ${path} failed (${res.status}):`, JSON.stringify(data));
    return null;
  }
  console.log(`[resend] success — email id: ${data.id}`);
  return data;
}

// Cancel a scheduled email by ID — called when user generates their first song.
// Returns true ONLY when Resend confirms the cancel. The caller uses that to
// decide whether it's safe to forget the stored email ID, so never return true
// on a path that didn't actually cancel anything.
async function cancelEmail(emailId) {
  const key = getKey();
  if (!key || !emailId) return false;
  try {
    const res = await fetch(`https://api.resend.com/emails/${emailId}/cancel`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}` },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn(`[resend] cancel ${emailId} failed (${res.status}):`, body);
      return false;
    }
    console.log(`[resend] canceled scheduled email ${emailId}`);
    return true;
  } catch (e) {
    console.warn(`[resend] cancel ${emailId} threw:`, e.message);
    return false;
  }
}

function emailWrapper(content) {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0d0c10;font-family:'Helvetica Neue',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0d0c10;padding:40px 20px">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#18161e;border:1px solid #2a2535;border-radius:12px;overflow:hidden">
        <tr>
          <td style="padding:32px 36px 0">
            <p style="margin:0 0 24px;font-family:'Georgia',serif;font-size:22px;font-weight:700;color:#c9943a;letter-spacing:.02em">WriteMyLyrics</p>
          </td>
        </tr>
        <tr>
          <td style="padding:0 36px 36px;color:#c8c4d4;font-size:15px;line-height:1.75">
            ${content}
          </td>
        </tr>
        <tr>
          <td style="padding:20px 36px;border-top:1px solid #2a2535;font-size:12px;color:#6b6480">
            WriteMyLyrics · <a href="${APP_URL}" style="color:#c9943a;text-decoration:none">writemylyrics.ai</a> ·
            You're receiving this because you signed up for WriteMyLyrics.
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function ctaButton(text, url) {
  return `<p style="margin:28px 0 0">
    <a href="${url}" style="display:inline-block;background:#c9943a;color:#07060a;font-weight:700;font-size:14px;padding:13px 28px;border-radius:7px;text-decoration:none;letter-spacing:.03em">${text}</a>
  </p>`;
}

// ── EMAIL 1 — immediate welcome ───────────────────────────────────────────────
async function sendWelcomeEmail(toEmail, name) {
  const firstName = (name || '').split(' ')[0] || 'there';
  const html = emailWrapper(`
    <p style="margin:0 0 16px;font-size:17px;font-weight:600;color:#f0edf8">Hey ${firstName},</p>
    <p style="margin:0 0 16px">I'm Scott — the founder of WriteMyLyrics. Welcome, and thanks for signing up.</p>
    <p style="margin:0 0 16px">Here's all you need to do to generate your first song:</p>
    <ol style="margin:0 0 16px;padding-left:22px">
      <li style="margin-bottom:10px">Type what your song is about in the <strong style="color:#f0edf8">Topic</strong> field</li>
      <li style="margin-bottom:10px">Pick a genre and mood if you want — or leave them blank</li>
      <li>Hit <strong style="color:#c9943a">Write This Song</strong></li>
    </ol>
    <p style="margin:0 0 16px">That's it. You get complete lyrics in under a minute — verse, chorus, bridge, chord progressions, everything.</p>
    <p style="margin:0 0 0">You've got 3 free songs this month. Make them count.</p>
    ${ctaButton('Write Your First Song →', APP_URL)}
    <p style="margin:32px 0 0;color:#a09ab8">— Scott<br><span style="font-size:13px;color:#6b6480">Founder, WriteMyLyrics</span></p>
  `);

  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: 'Welcome to WriteMyLyrics — let\'s write your first song',
    html,
  });
}

// ── EMAIL 2 — 48 hour nudge (only if no songs generated) ─────────────────────
async function scheduleNudgeEmail(toEmail, name, signupTime) {
  const firstName = (name || '').split(' ')[0] || 'there';
  const sendAt = new Date(signupTime.getTime() + 48 * 60 * 60 * 1000).toISOString();

  const html = emailWrapper(`
    <p style="margin:0 0 16px;font-size:17px;font-weight:600;color:#f0edf8">Hey ${firstName},</p>
    <p style="margin:0 0 16px">You signed up for WriteMyLyrics a couple days ago. If you haven't had a chance to write anything yet, here's a quick starting point:</p>
    <p style="margin:0 0 16px;padding:16px 20px;background:#0d0c10;border-left:3px solid #c9943a;border-radius:4px;font-style:italic;color:#f0edf8">
      "A song about leaving home for the first time"
    </p>
    <p style="margin:0 0 16px">Paste that into the Topic field, pick <strong style="color:#f0edf8">Country</strong> or <strong style="color:#f0edf8">Singer-Songwriter</strong>, and hit Write This Song. You'll have a full song in under a minute.</p>
    <p style="margin:0 0 0">Or use whatever's actually on your mind — that always works better anyway.</p>
    ${ctaButton('Go Write Your First Song →', APP_URL)}
    <p style="margin:32px 0 0;color:#a09ab8">— Scott</p>
  `);

  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: 'Your first song is waiting',
    html,
    scheduled_at: sendAt,
  });
}

// ── NURTURE DAY 3 — zero-song users only ─────────────────────────────────────
async function sendDay3Email(toEmail, name) {
  const firstName = (name || '').split(' ')[0] || 'there';
  const html = emailWrapper(`
    <p style="margin:0 0 16px;font-size:17px;font-weight:600;color:#f0edf8">Hey ${firstName},</p>
    <p style="margin:0 0 16px">You signed up a few days ago. I noticed you haven't written anything yet.</p>
    <p style="margin:0 0 16px">That's fine — it can feel like a bigger lift than it actually is. Here's something to paste into the Topic field right now:</p>
    <p style="margin:0 0 16px;padding:16px 20px;background:#0d0c10;border-left:3px solid #c9943a;border-radius:4px;font-style:italic;color:#f0edf8">
      "A song about leaving something behind"
    </p>
    <p style="margin:0 0 16px">Pick any genre, hit <strong style="color:#c9943a">Write This Song</strong>. Full lyrics in under a minute. See how it feels.</p>
    <p style="margin:0 0 0">You've still got your 3 free songs.</p>
    ${ctaButton('Write Your First Song →', APP_URL)}
    <p style="margin:32px 0 0;color:#a09ab8">— Scott<br><span style="font-size:13px;color:#6b6480">Founder, WriteMyLyrics</span></p>
  `);

  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: 'You haven\'t written a song yet',
    html,
  });
}

// ── NURTURE DAY 7 — Pro feature showcase ─────────────────────────────────────
async function sendDay7Email(toEmail, name) {
  const firstName = (name || '').split(' ')[0] || 'there';
  const html = emailWrapper(`
    <p style="margin:0 0 16px;font-size:17px;font-weight:600;color:#f0edf8">Hey ${firstName},</p>
    <p style="margin:0 0 16px">A week in. If you've been on the free plan, here are three things you're missing:</p>
    <p style="margin:0 0 8px"><strong style="color:#f0edf8">Karaoke Mode</strong> — sync your lyrics to your voice, word by word. Use it to practice performing before you hit record.</p>
    <p style="margin:0 0 8px"><strong style="color:#f0edf8">Quick Refine</strong> — highlight any section, tell it what to change, and it rewrites just that part while leaving everything else intact.</p>
    <p style="margin:0 0 16px"><strong style="color:#f0edf8">Shareable Links</strong> — send your song to anyone. No account required to view it.</p>
    <p style="margin:0 0 0">All of that is $15/month. No contract, cancel anytime.</p>
    ${ctaButton('See What Pro Unlocks →', `${APP_URL}/pricing`)}
    <p style="margin:32px 0 0;color:#a09ab8">— Scott<br><span style="font-size:13px;color:#6b6480">Founder, WriteMyLyrics</span></p>
  `);

  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: '3 things Pro unlocks',
    html,
  });
}

// ── NURTURE DAY 14 — re-engagement + upgrade push ────────────────────────────
async function sendDay14Email(toEmail, name) {
  const firstName = (name || '').split(' ')[0] || 'there';
  const html = emailWrapper(`
    <p style="margin:0 0 16px;font-size:17px;font-weight:600;color:#f0edf8">Hey ${firstName},</p>
    <p style="margin:0 0 16px">Two weeks since you signed up. Quick check-in.</p>
    <p style="margin:0 0 16px">If you've been bumping into the 3-song limit, <strong style="color:#f0edf8">Pro</strong> removes it entirely: unlimited songs, Karaoke Mode, Quick Refine, shareable links, and a commercial use license.</p>
    <p style="margin:0 0 16px">If you haven't written much yet — no judgment. The tool is here whenever you're ready.</p>
    <p style="margin:0 0 0">Pro is $15/month. No contract.</p>
    ${ctaButton('Upgrade to Pro →', `${APP_URL}/pricing`)}
    <p style="margin:32px 0 0;color:#a09ab8">— Scott<br><span style="font-size:13px;color:#6b6480">Founder, WriteMyLyrics</span></p>
  `);

  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: 'Still writing?',
    html,
  });
}

// Escape HTML special chars, then turn plain-text lyrics into <br>-separated HTML
function lyricsToHtml(lyrics) {
  const escaped = String(lyrics || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return escaped.replace(/\n/g, '<br>');
}

// ── FREE-TIER SONG COPY — sent right after every generation ────────────────
// Free plan has no in-app history (Pro/Unlimited only), so without this a
// generated song is gone the moment the tab closes unless the user manually
// copies or downloads it. This gives every free user a persisted copy and a
// reason to come back, without touching the Pro history/save feature itself.
async function sendSongEmail(toEmail, name, { title, lyrics, genre }) {
  const firstName = (name || '').split(' ')[0] || 'there';
  const subject = title ? `Your song: ${title}` : 'Your song is ready';
  const html = emailWrapper(`
    <p style="margin:0 0 16px;font-size:17px;font-weight:600;color:#f0edf8">Hey ${firstName},</p>
    <p style="margin:0 0 16px">Here's the ${genre ? `${genre} ` : ''}song you just wrote, saved so you don't lose it:</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px">
      <tr><td style="padding:18px 20px;background:#0d0c10;border:1px solid #2a2535;border-radius:8px;font-size:14px;line-height:1.7;color:#e4e0f0">
        ${title ? `<p style="margin:0 0 12px;font-weight:700;color:#c9943a">${String(title).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>` : ''}
        ${lyricsToHtml(lyrics)}
      </td></tr>
    </table>
    <p style="margin:0 0 12px">This one is saved in your account, so you can open it again whenever you want. The copy above is just so it is in your inbox too.</p>
    <p style="margin:0 0 0">Pro adds a shareable link for every song, Karaoke Mode, Quick Refine for reworking one section without touching the rest, and co-writers who can leave suggestions.</p>
    ${ctaButton('Write Another Song →', APP_URL)}
    <p style="margin:32px 0 0;color:#a09ab8">— Scott<br><span style="font-size:13px;color:#6b6480">Founder, WriteMyLyrics</span></p>
  `);

  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject,
    html,
  });
}

// ── TRIAL EMAILS ─────────────────────────────────────────────────────────────
// Billing notices, so they state the amount, the date and how to cancel.
const MANAGE_URL = 'https://www.writemylyrics.ai/?manage=1';

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function billingDate(date) {
  return new Date(date).toLocaleDateString('en-US', {
    month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York'
  });
}

function trialEmail(name, paragraphs, button, url) {
  const firstName = esc((name || '').split(' ')[0] || 'there');
  return emailWrapper(`
    <p style="margin:0 0 16px;font-size:17px;font-weight:600;color:#f0edf8">Hey ${firstName},</p>
    ${paragraphs.map(p => `<p style="margin:0 0 16px">${p}</p>`).join('\n    ')}
    ${ctaButton(button, url)}
    <p style="margin:32px 0 0;color:#a09ab8">— Scott<br><span style="font-size:13px;color:#6b6480">Founder, WriteMyLyrics</span></p>
  `);
}

const strong = s => `<strong style="color:#f0edf8">${s}</strong>`;

async function sendTrialStartEmail(toEmail, name, { endsAt, price, songLimit, key }) {
  const date = billingDate(endsAt);
  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: `Your free Pro trial has started. First charge is ${date}`,
    html: trialEmail(name, [
      `Your free trial of WriteMyLyrics Pro is on. You weren't charged today.`,
      `${strong(`On ${date}, your card will be charged ${price}, then ${price} every month until you cancel.`)}`,
      `If you don't want that, cancel before ${date} and you won't be charged. The button below takes you to Settings. Tap Manage subscription, then cancel. You'll keep Pro until the trial ends.`,
      `The trial includes up to ${songLimit} songs, and rewrites count toward that. Everything else in Pro is open.`,
    ], 'Manage or cancel your trial', MANAGE_URL),
  }, key);
}

async function sendTrialReminderEmail(toEmail, name, { endsAt, price, key }) {
  const date = billingDate(endsAt);
  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: `Your Pro trial ends ${date}. You'll be charged ${price}`,
    html: trialEmail(name, [
      `Your WriteMyLyrics Pro trial is almost over.`,
      `${strong(`On ${date}, your card will be charged ${price}, then ${price} every month until you cancel.`)}`,
      `Want to keep Pro? You don't need to do anything.`,
      `Don't want it? Cancel before ${date} and you won't be charged. The button below takes you to Settings. Tap Manage subscription, then cancel.`,
    ], 'Manage or cancel your trial', MANAGE_URL),
  }, key);
}

async function sendTrialCardUsedEmail(toEmail, name, { price, key }) {
  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: `Your trial didn't start, and you weren't charged`,
    html: trialEmail(name, [
      `The card you used has already had a free trial of WriteMyLyrics Pro, and it's one trial per card. So I canceled this one.`,
      `${strong(`You weren't charged, and you won't be.`)}`,
      `Your free plan still works. If you want Pro, it's ${price} a month and you can cancel anytime.`,
      `If you think this is a mistake, reply to this email.`,
    ], 'See plans', 'https://www.writemylyrics.ai/pricing'),
  }, key);
}

// ── PASSWORD RESET ───────────────────────────────────────────────────────────
async function sendPasswordResetEmail(toEmail, name, code) {
  const firstName = esc((name || '').split(' ')[0] || 'there');
  return resendRequest('/emails', {
    from: FROM,
    to: [toEmail],
    subject: 'Reset your WriteMyLyrics password',
    html: emailWrapper(`
    <p style="margin:0 0 16px;font-size:17px;font-weight:600;color:#f0edf8">Hey ${firstName},</p>
    <p style="margin:0 0 16px">Use the button below to choose a new password. The link works once and expires soon.</p>
    <p style="margin:0 0 16px">If you didn't ask for this, ignore this email. Your password stays the same.</p>
    ${ctaButton('Choose a new password', `https://www.writemylyrics.ai/#reset=${encodeURIComponent(code)}`)}
  `),
  });
}

module.exports = {
  sendPasswordResetEmail,
  billingDate,
  sendTrialStartEmail,
  sendTrialReminderEmail,
  sendTrialCardUsedEmail,
  sendWelcomeEmail,
  scheduleNudgeEmail,
  sendDay3Email,
  sendDay7Email,
  sendDay14Email,
  sendSongEmail,
  cancelEmail,
};
