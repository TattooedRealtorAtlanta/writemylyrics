const fs = require('fs');
const path = require('path');
const { supabase } = require('./supabase');

// Texting apps and social sites don't run a page's scripts, so the song's title
// and first lines have to be in the HTML we send. vercel.json bundles song.html
// with this function.
// Read on first use: if it ever went missing, only this page breaks, not all of /api/songs.
let template;
const getTemplate = () => template ||= fs.readFileSync(path.join(__dirname, '..', '..', 'song.html'), 'utf8');
const META = /<!--SONG_META-->[\s\S]*?<!--\/SONG_META-->/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const LABEL = /^\W*(VERSE|CHORUS|BRIDGE|PRE-?CHORUS|INTRO|OUTRO|HOOK|BREAK|TAG|REFRAIN)/i;

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function firstLines(lyrics) {
  const text = String(lyrics || '').replace(/[*_]{1,2}/g, '').split('\n')
    .map(l => l.trim()).filter(l => l && !LABEL.test(l)).slice(0, 2).join(' / ');
  return text.length > 180 ? text.slice(0, 177) + '...' : text;
}

function songMeta(song) {
  const title = esc(song.title || 'Untitled Song');
  const by = esc(song.author_name || 'Anonymous');
  const desc = esc(firstLines(song.lyrics) || 'Read this song on WriteMyLyrics.');
  const url = `https://www.writemylyrics.ai/song/${song.id}`;
  return `<title>${title} — WriteMyLyrics</title>
<link rel="canonical" href="${url}" id="canonical-link">
<meta name="description" content="${desc}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="WriteMyLyrics">
<meta property="og:title" content="${title} by ${by}">
<meta property="og:description" content="${desc}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="https://www.writemylyrics.ai/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">`;
}

async function songPage(id, res) {
  let song = null;
  if (UUID.test(id)) {
    const { data, error } = await supabase
      .from('gallery_songs')
      .select('id, title, author_name, lyrics')
      .eq('id', id)
      .maybeSingle();
    if (error) console.error('[song page]', error.message);
    song = data;
  }
  const meta = song
    ? songMeta(song)
    : '<title>Song not found — WriteMyLyrics</title>\n<meta name="robots" content="noindex">';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60');
  // A function, so a "$" in a title isn't treated as a replacement pattern.
  return res.status(song ? 200 : 404).send(getTemplate().replace(META, () => meta));
}

module.exports = { songPage };
