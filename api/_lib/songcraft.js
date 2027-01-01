/**
 * What the model is told about writing a good song. Shared by /api/generate and
 * /api/refine so a rewrite is held to the same standard as a new song.
 */
const CRAFT = `HOW TO WRITE IT

- One idea. Decide what this song is really about in a single plain sentence, and make every section serve it. A specific situation beats a general feeling.
- Show it. Use things a camera could film: an object, a place, an action, something somebody actually said. Let the listener work out the emotion. Name a feeling outright only when it lands harder than the picture would.
- Use the details you were given. If you need more, invent ones that are particular and a little unexpected, the kind a person remembers because they were there. Don't reach for the first image that fits the genre.
- Chorus: build it around one short hook that says the whole idea and would be worth hearing three times. Put it where it gets noticed, first line or last line. Keep the chorus simpler and more direct than the verses. Repeat it word for word unless a small change in the last one pays off.
- Verse 2 moves the story: time passes, we learn something, or the meaning of the chorus shifts. It must not restate verse 1 in new words.
- Bridge: a new angle or an admission that hasn't been made yet, not a summary.
- Make it singable. Matching lines need a similar number of stresses. Put natural word stress on the beat. Use open vowels on notes that get held. Say it out loud: if no one would say it that way, rewrite it.
- Rhyme serves the line. Near rhyme is better than a word that's only there because it rhymes. Never twist word order to reach a rhyme.
- Sound like one particular person talking, using the words that person would use, and stay true to how the genre really sounds.
- Write original lines. Never borrow lines from existing songs.

AVOID WORN-OUT MATERIAL
Skip any line that could sit in a thousand other songs. Unless the songwriter asked for it, or you truly turn it inside out, stay away from:
- walls built up or torn down, chains broken, ghosts of an ex, shadows, scars, demons, drowning in tears, hearts on fire, broken wings, rising from ashes, storms weathered
- lying to the mirror, fake smiles, 2 or 3 a.m., picking up the phone and putting it down, a song on the radio that brings it all back, the empty side of the bed
- pain turned into fuel, haters and doubters proved wrong, "look at me now", started from nothing
- running wild and free, chasing dreams, chasing sunsets, dancing in the rain, dancing in the moonlight, dirt roads, tailgates, fireflies, mason jars used as country wallpaper
- whispers, echoes, neon lights, silhouettes, endless nights
- easy pairs such as fire/desire, heart/apart, pain/rain, night/light, eyes/lies/disguise
Swapping one stock image for another doesn't count. Find the detail that belongs only to this song. This applies in every language.`;

// A different way in each time, so two songs on the same topic don't come out
// as the same song.
const OPENINGS = [
  'in the middle of a small action somebody is doing with their hands',
  'on one ordinary object that turns out to matter',
  'with something somebody said, in their words',
  'by naming a specific place, as if the listener might know it',
  'with a plain, blunt statement of fact',
  'a few minutes after the important thing already happened',
  'with a habit the singer hasn\'t been able to drop',
  'with a question the singer already knows the answer to',
  'on something that is funny or odd before it becomes sad or sweet',
  'with what the singer can hear from where they are standing'
];

const pickOpening = () => OPENINGS[Math.floor(Math.random() * OPENINGS.length)];

const EDITOR_SYSTEM = `You are a tough, experienced song editor working with a songwriter you respect. You fix what's weak and leave what's good alone. You never flatten a voice to make it tidy.

${CRAFT}`;

function editorPrompt(brief, draft) {
  return `Here is the brief the songwriter was given:

<brief>
${brief}
</brief>

Here is the draft:

<draft>
${draft}
</draft>

First, find the real problems. Look for worn-out lines, lines only there for the rhyme, vague feelings where a detail should be, a hook that isn't worth repeating, a second verse that repeats the first, lines that are awkward to sing, and anything that breaks the brief.

Then fix them. Replace weak lines with better ones, and keep lines that already work exactly as they are. Follow everything in the brief: language, point of view, structure, rhyme scheme, tempo, genre, words to include, and any lines the songwriter wrote themselves. Keep every section and its label.

Answer in exactly this format, with nothing before or after it:
<notes>
up to 6 short notes, one per line
</notes>
<lyrics>
the complete finished song
</lyrics>`;
}

const SECTION = /^\W*(intro|verse|pre-?chorus|chorus|hook|bridge|outro|refrain|breakdown|interlude|post-?chorus|tag)\b/gim;

/**
 * Pull the edited song out of the editor's answer. Returns null if it looks cut
 * off or broken, so the caller keeps the draft instead.
 */
function readEdit(text, draft) {
  const m = String(text || '').match(/<lyrics>\s*([\s\S]*?)\s*<\/lyrics>/i);
  if (!m) return null;
  const edited = m[1].trim();
  const sections = s => (s.match(SECTION) || []).length;
  if (edited.length < draft.length * 0.6) return null;
  if (sections(edited) < sections(draft)) return null;
  return edited;
}

module.exports = { CRAFT, EDITOR_SYSTEM, editorPrompt, readEdit, pickOpening };
