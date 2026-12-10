# Scansion

A poet's margin for Fresh. While you write verse, Scansion quietly counts
and listens:

- **Rhyme letters in the gutter** — every line gets its rhyme letter (A, B,
  C…), coloured by rhyme group, so `ABAB CDCD` is visible at a glance.
  Rhyming end-words are tinted and underlined in the same colour.
- **Syllable counts and beat bars** in a right-hand margin, so the shape of
  the poem shows. Counts that stray from what the form expects turn amber:
  ten-ish for sonnets, blank verse and heroic couplets; long-long-short-short-long
  for a limerick; otherwise the poem's own most common line length. In a
  haiku or tanka, lines that hit their count turn green.
- **A form header** above each poem: *haiku*, *tanka*, *limerick*,
  *Shakespearean / Petrarchan / Spenserian sonnet*, *villanelle*,
  *terza rima*, *ballad stanzas*, *heroic couplets*, *blank verse*,
  *free verse*…, plus the full rhyme scheme and average syllables per line.

It never writes a word for you. Everything is deterministic and offline:
syllables come from English spelling rules plus a small exceptions table,
and rhymes from a spelling-to-sound approximation of each line's final
vowel and what follows it. Counts are approximate — trust your ear.

![Sonnet 18 in the margin](screenshots/sonnet.png)

![A notebook of drafts: a haiku, a quatrain with one limping line, a limerick](screenshots/drafts.png)

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#scansion
   ```

## Usage

Scansion turns itself on for files ending in `.poem`, `.poems`, `.verse`,
`.lyrics`, `.lyric`, `.haiku` or `.sonnet`. In any other buffer (a Markdown
draft, a notes file) run it from the command palette (`Ctrl+P`):

| Command | What it does |
|---|---|
| `Scansion: Toggle Verse Margin` | Turn the margin on or off for this buffer |
| `Scansion: Describe This Poem` | Status line: form, rhyme scheme and per-line syllable counts of the poem under the cursor |
| `Scansion: What Rhymes With This Line?` | Status line: the other end-words in this poem sharing this line's rhyme |

A buffer can hold several poems. A new poem starts after a Markdown heading
(`# Title`), a separator line (`---`, `***`, `* * *`), or three blank lines.
A single blank line separates stanzas. YAML front matter is skipped.

## Settings

In `config.json` under `plugins.scansion`:

| Setting | Default | |
|---|---|---|
| `extensions` | `[".poem", ".poems", ".verse", ".lyrics", ".lyric", ".haiku", ".sonnet"]` | Files that open with the margin on |
| `column` | `0` | Column where the margin ends; `0` = just right of each poem's longest line |
| `bars` | `true` | Draw a beat bar next to each count |
| `headers` | `true` | Show the form header above each poem |
| `tint` | `true` | Tint rhyming end-words |

## Limits

English only. Syllable counting by rule is right for the large majority of
words but not all (`Scansion` will happily count "fire" as one syllable or
two depending on who's reading). Rhyme detection is by sound class, so it
catches `night / light / bright`, `love / dove`, `nation / station`,
`eyes / skies`, but treats slant rhymes as different and can't tell
`wind` (air) from `wind` (a clock). Stress and metre are not analysed — the
beat bar counts syllables, not feet.
