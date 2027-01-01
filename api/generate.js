const Anthropic = require('@anthropic-ai/sdk');
const { supabase, songAllowance, FREE_GENRES, getUser, getProfile } = require('./_lib/supabase');
const { getJsonBody } = require('./_lib/body');
const { cancelEmail, sendSongEmail } = require('./_lib/resend');
const { CRAFT, EDITOR_SYSTEM, editorPrompt, readEdit, pickOpening, recentSongsNote, cleanLyrics } = require('./_lib/songcraft');

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = 'claude-opus-4-8';

// vercel.json gives this function 60 seconds. Editing must be done by 45 so
// titles, chords and saving fit in the rest.
const EDIT_DEADLINE_MS = 45000;
const MIN_EDIT_MS = 12000;
const TOTAL_MS = 54000;

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const startedAt = Date.now();

  // Auth
  const user = await getUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const name = user.user_metadata?.name || user.user_metadata?.full_name;
  const profile = await getProfile(user.id, user.email, name);
  if (!profile) return res.status(500).json({ error: 'Profile not found' });

  // Monthly reset check
  const now = new Date();
  const resetAt = new Date(profile.usage_reset_at);
  const daysSinceReset = (now - resetAt) / (1000 * 60 * 60 * 24);
  const allowance = songAllowance(profile);
  let currentUsage = allowance.used;

  if (daysSinceReset >= 30 && profile.plan === 'free') {
    await supabase
      .from('profiles')
      .update({ usage_count: 0, usage_reset_at: now.toISOString() })
      .eq('id', user.id);
    currentUsage = 0;
  }

  // Enforce plan limit
  const limit = allowance.limit;
  if (currentUsage >= limit) {
    return res.status(429).json({
      error: allowance.trial ? 'Trial song limit reached' : 'Monthly generation limit reached',
      plan: profile.plan,
      usage: currentUsage,
      limit
    });
  }

  // Parse request body
  let body;
  try {
    body = await getJsonBody(req);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }

  const { topic, genre, genres, moods, structure, tempo, rhyme, pov, words, styleNotes, language, mixLanguages, sectionLanguages, artistStyle, narrative, detail } = body;
  if (!topic) return res.status(400).json({ error: 'topic is required' });

  // Resolve genre display — narrative mode may pass a genres array
  const advGenres = Array.isArray(genres) && genres.length > 0 ? genres : null;
  const blend = advGenres && (!genre || advGenres.includes(genre));
  const genreDisplay = blend
    ? advGenres.join(' + ')
    : (genre || 'Unspecified');

  // Detect if this is a rap/hip-hop track
  const allGenres = blend ? advGenres : (genre ? [genre] : []);

  // Free accounts may only write in the starter genres. Checked server-side so
  // unlocking the buttons in the browser gets you nothing.
  if (profile.plan === 'free') {
    const blocked = allGenres.filter(g => !FREE_GENRES.includes(g));
    if (blocked.length > 0) {
      return res.status(403).json({
        error: 'This genre is available on Pro',
        blockedGenres: blocked,
        freeGenres: FREE_GENRES,
        plan: profile.plan
      });
    }
  }
  const isRapTrack = allGenres.some(g => /rap|hip.?hop|trap/i.test(g));
  const rapInstruction = isRapTrack
    ? '\nRAP STRUCTURE NOTE: This is a Rap / Hip Hop track. Write VERSE sections as rap bars — strong multi-syllable rhyme schemes, internal rhymes, rhythm and flow, wordplay. The CHORUS/HOOK may be sung or rapped. Prioritize cadence, punch lines, and lyrical density over standard song structure.'
    : '';

  const moodStr = Array.isArray(moods) ? moods.join(', ') : (moods || 'Unspecified');
  const primaryLang = language || 'English';
  const isMixed = !!(mixLanguages && sectionLanguages && Object.keys(sectionLanguages).length);

  // Build language instruction block
  let langInstruction = '';
  if (isMixed) {
    const assignments = Object.entries(sectionLanguages)
      .map(([sect, lang]) => `  ${sect} → ${lang}`)
      .join('\n');
    langInstruction = `\nLanguage: Mixed (per section — see below)\nPer-section language assignments:\n${assignments}\nIMPORTANT: Keep all section labels in English (VERSE 1, CHORUS, BRIDGE, etc.) but write the lyrics for each section in the language assigned to that section type. If a section type is not listed, write it in ${primaryLang}.`;
  } else if (primaryLang !== 'English') {
    langInstruction = `\nLanguage: Write ALL lyrics in ${primaryLang}. Keep section labels in English (VERSE 1, CHORUS, BRIDGE, etc.) but the lyric lines must be written in ${primaryLang}.`;
  }

  const lyricsSys = `You are a working songwriter with deep knowledge of many genres and languages.

${CRAFT}

Label each section clearly (VERSE 1, CHORUS, BRIDGE and so on). Write the chorus out in full each time. Use only the sections you were asked for. Return only the lyrics as plain text, with no markdown, explanation or commentary.`;

  // Point of view — build a strong, explicit enforcement instruction, not just the raw value.
  // Models default to first person very readily, especially when working from a first-person
  // narrative brief, so a bare "Point of view: X" line is often not enough on its own.
  const povValue = pov || 'First person (I / me / my)';
  const povEmphasis = (() => {
    if (/third/i.test(povValue)) return 'Refer to the subject using "he", "she", "they", or their name/role — never "I", "me", "my", or "we". Write about them, not as them.';
    if (/second/i.test(povValue)) return 'Address the subject directly as "you" / "your" throughout — never "I", "me", or "my".';
    if (/shifting/i.test(povValue)) return 'Deliberately shift perspective across sections (e.g. first person in the verses, second person in the chorus) rather than staying in one voice the whole song.';
    return '';
  })();
  const povInstruction = povEmphasis
    ? `\n\nPOINT OF VIEW — NON-NEGOTIABLE: This song must be written in ${povValue}. ${povEmphasis} Re-read every line before finishing and rewrite any line that slips into the wrong point of view.`
    : '';

  let lyricsUsr;
  if (narrative) {
    // Advanced mode — treat the full input as a rich creative brief
    const genreLine = advGenres && advGenres.length > 1
      ? `Genre blend: ${genreDisplay} — weave elements of each style together naturally`
      : `Genre: ${genreDisplay}`;
    lyricsUsr = `Write complete song lyrics based on the following narrative from the songwriter:

---
${topic}
---

Use this narrative as your primary creative source. Pull specific details, emotions, images, and characters directly from it. If the narrative includes any lyric lines or partial verses, treat them as style and tone reference — match that voice. Let the story guide every word.

${genreLine}
${moods && moods.length ? `Mood: ${moodStr}\n` : ''}Structure: ${structure || 'Verse / Chorus / Verse / Chorus / Bridge / Chorus'}
Tempo: ${tempo || 'Mid tempo'}
Rhyme scheme: ${rhyme || 'Mixed, rhyme where it feels natural'}
Point of view: ${povValue}
${words ? `Words to include: ${words}\n` : ''}${styleNotes ? `Style notes: ${styleNotes}\n` : ''}${langInstruction}${povInstruction}

Write the complete lyrics now. Label every section. Stay true to the narrative.${artistStyle ? `\n\nARTIST STYLE: Write in the distinct lyrical style of ${artistStyle} — their characteristic vocabulary, rhyme patterns, phrasing, themes, and flow. The lyrics should sound like they could genuinely be from that artist.` : ''}${rapInstruction}`;
  } else {
    lyricsUsr = `Write complete song lyrics:

Topic: ${topic}
${detail ? `A real detail from the songwriter: ${String(detail).slice(0, 500)}
(This is true and it matters. Build the song around it. Don't just mention it.)
` : ''}Genre: ${genreDisplay}${blend && advGenres.length > 1 ? ' (weave these together naturally)' : ''}
Mood: ${moodStr}
Structure: ${structure || 'Verse / Chorus / Verse / Chorus / Bridge / Chorus'}
Tempo: ${tempo || 'Mid tempo'}
Rhyme scheme: ${rhyme || 'Mixed, rhyme where it feels natural'}
Point of view: ${povValue}
Words to include: ${words || 'None'}
Style notes: ${styleNotes || 'None'}${langInstruction}${povInstruction}

Write the complete lyrics now. Label every section.${artistStyle ? `\n\nARTIST STYLE: Write in the distinct lyrical style of ${artistStyle} — their characteristic vocabulary, rhyme patterns, phrasing, themes, and flow. The lyrics should sound like they could genuinely be from that artist.` : ''}${rapInstruction}`;
  }

  // Kept out of the brief the editor sees: it's a nudge for the first draft only.
  const openingNote = narrative
    ? ''
    : `\n\nIf it suits the topic, open ${pickOpening()}.`;

  const briefStructure = structure || 'Verse / Chorus / Verse / Chorus / Bridge / Chorus';

  // What this customer already has, so the next one isn't the same song again.
  // Nice to have: if it can't be read, write the song without it.
  let recentNote = '';
  try {
    const { data: recent, error } = await supabase
      .from('songs')
      .select('title, lyrics')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(5);
    if (error) throw new Error(error.message);
    recentNote = recentSongsNote(recent);
  } catch (e) {
    console.warn('[generate] recent songs not loaded:', e.message);
  }

  try {
    // 1. Draft
    const draftMsg = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 3000,
      system: lyricsSys,
      messages: [{ role: 'user', content: lyricsUsr + recentNote + openingNote }]
    }, { timeout: 50000 });
    const draft = cleanLyrics(draftMsg.content[0].text);

    // 2. Edit. If it's slow, fails or comes back broken, the draft still goes out.
    let lyrics = draft;
    const editTime = EDIT_DEADLINE_MS - (Date.now() - startedAt);
    if (editTime >= MIN_EDIT_MS) {
      try {
        const editMsg = await anthropic.messages.create({
          model: MODEL,
          max_tokens: 4000,
          system: EDITOR_SYSTEM,
          messages: [{ role: 'user', content: editorPrompt(lyricsUsr, draft) }]
        }, { timeout: editTime, maxRetries: 0 });
        const edited = readEdit(editMsg.content[0]?.text, draft, briefStructure);
        if (edited) lyrics = edited;
        else console.warn('[generate] edit was incomplete, keeping the draft');
      } catch (e) {
        console.warn('[generate] edit skipped:', e.message);
      }
    } else {
      console.warn('[generate] no time left to edit, keeping the draft');
    }

    // 3. Titles and chords, from the finished song. Nice to have: a failure here
    // must not cost the customer the lyrics.
    const extrasTime = { timeout: Math.max(5000, TOTAL_MS - (Date.now() - startedAt)), maxRetries: 0 };
    const [titlesMsg, chordsMsg] = await Promise.all([
      anthropic.messages.create({
        model: MODEL,
        max_tokens: 200,
        system: 'You title songs. Respond with ONLY a JSON array of exactly 3 title strings. No prose, no backticks, no markdown.',
        messages: [{ role: 'user', content: `Suggest 3 titles for this ${genreDisplay} song. Make the first one the hook as a listener would remember it. The others can come from a striking detail in the lyrics. Keep them short and use the language of the lyrics.\n\n${lyrics}` }]
      }, extrasTime).catch(e => { console.warn('[generate] titles failed:', e.message); return null; }),
      anthropic.messages.create({
        model: MODEL,
        max_tokens: 400,
        system: 'You are a music theorist. Suggest chord progressions that real musicians use. Respond in EXACTLY the format requested, nothing else.',
        messages: [{ role: 'user', content: `Chord progression for this song. Fit the chords to what each section is saying, and make the chorus lift.

Genre: ${genreDisplay}
Mood: ${moodStr}
Tempo: ${tempo || 'Mid tempo'}
Structure: ${briefStructure}

Lyrics:
${lyrics}

Respond EXACTLY:
KEY: [key]
STRUMMING: [pattern]

[section]: [chords with em dashes]
(one line per section)` }]
      }, extrasTime).catch(e => { console.warn('[generate] chords failed:', e.message); return null; })
    ]);

    const chordsRaw = chordsMsg?.content[0]?.text || '';

    // Parse titles
    let titles = [];
    try {
      const m = titlesMsg.content[0].text.match(/\[[\s\S]*?\]/);
      if (m) titles = JSON.parse(m[0]);
    } catch { /* titles optional */ }

    // Increment usage (one count per full generation)
    const newUsage = currentUsage + 1;
    const usageUpdate = { [allowance.column]: newUsage };

    // First-ever generation — cancel the 48h nudge email, it's no longer needed.
    // AWAITED, for exactly the reason spelled out above the song email below:
    // Vercel can freeze this function the moment the response is sent, and a
    // bare .catch() with no await gets killed mid-flight. When that happened,
    // the nudge shipped 48h later telling someone their "first song is waiting"
    // two days after they'd already written one.
    //
    // Only clear email_nudge_id once Resend confirms the cancel. Nulling it on
    // failure throws away the one handle we have, guaranteeing the nudge fires.
    if (currentUsage === 0 && profile.email_nudge_id) {
      const canceled = await cancelEmail(profile.email_nudge_id);
      if (canceled) usageUpdate.email_nudge_id = null;
      else console.warn('[generate] nudge cancel did not confirm — keeping id', profile.email_nudge_id);
    }

    await supabase
      .from('profiles')
      .update(usageUpdate)
      .eq('id', user.id);

    // Email every free user a copy of their song. Song history itself is free
    // (commit 6fbad48), so this is no longer the only copy — it is the thing
    // that pulls them back to the site. Awaited (not fire-and-forget):
    // Vercel can freeze this function the instant the response is sent, which
    // silently kills any request still in flight that isn't part of the
    // awaited chain — a bare .catch() with no await here would drop the send.
    if (profile.plan === 'free') {
      let sentId = null;
      try {
        const sent = await sendSongEmail(user.email, name, { title: titles?.[0] || null, lyrics, genre: genreDisplay });
        // resendRequest returns null on a non-2xx instead of throwing, so a
        // missing id is a failure even though nothing was raised.
        sentId = sent?.id || null;
        if (!sentId) console.warn('[generate] song email returned no id — counting as a failure');
      } catch (e) {
        console.warn('[generate] song email failed:', e.message);
      }

      // Record the outcome. This email is the main thing pulling a free user
      // back to the site, and a silent failure used to leave no trace anywhere
      // but a Vercel log line that ages out. These columns are the record.
      const emailUpdate = sentId
        ? { song_email_last_at: new Date().toISOString(), song_email_last_id: sentId, song_email_fail_count: 0 }
        : { song_email_fail_count: (profile.song_email_fail_count || 0) + 1 };

      const { error: emailLogErr } = await supabase
        .from('profiles')
        .update(emailUpdate)
        .eq('id', user.id);
      if (emailLogErr) console.warn('[generate] song email log write failed:', emailLogErr.message);
    }

    return res.status(200).json({
      lyrics,
      titles,
      chords: chordsRaw,
      usage: newUsage,
      limit,
      plan: profile.plan
    });

  } catch (e) {
    console.error('Generate error:', e);
    return res.status(500).json({ error: e.message || 'Generation failed' });
  }
};
