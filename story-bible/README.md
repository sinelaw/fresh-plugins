# Story Bible

Your story bible, woven into the manuscript.

Keep your characters, places and things in a plain Markdown file beside your
chapters. Story Bible lights up every one of them where it appears, shows the
note you wrote when the cursor lands on a name, spotlights every other mention
of that name, catches names that have *drifted* (“Tobias” when your bible says
“Tobiah”), and opens a **Cast** panel that shows who appears in this chapter,
how often and where.

![A chapter with every bible name coloured by category, the note for Isolde under her line, and a misspelt name flagged](screenshots/lens.png)

It only shows you what you already wrote down. Story Bible never suggests,
invents or writes a name, a fact or a sentence. Everything runs locally and
offline.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#story-bible
   ```

## Write your bible

Create `BIBLE.md` (or `story-bible.md` or `codex.md`) in the manuscript folder
or any parent folder, up to six levels up. Chapters in sub-folders find it on
their own.

```markdown
# Characters

## Mara Quill
aka: Mara, Quill, the Cartographer
Thirty-one. Draws coastlines for the Admiralty; ink always on her left cuff.

## Tobiah Venn
aka: Toby, Venn
Harbour pilot, sixty, half-deaf in the right ear.

# Places

## Saltmarrow
aka: the Marrow
Tidal city built on pilings. Streets flood twice a day.

# Ignore
- Admiralty
```

- `#` headings are **categories**, and each category gets its own colour.
  `##` headings are **entries**.
- If you'd rather keep a `#` title at the top, use `##` for categories and
  `###` for entries. Story Bible notices the `###` headings and switches.
- An `aka:` line lists **aliases**, separated by commas. `aliases:`, `also:`
  and `**aka**:` work too.
- The first line of text under an entry is its **note**. That's the line shown
  on the card.
- Names listed under an `Ignore` category are never flagged as near-misses.
- Matching respects capitals, so Quill the character is not confused with a
  quill pen. “the Widow” also matches “The Widow” at the start of a sentence,
  and “The Shoals” also matches “the Shoals”.

When you save the bible, every open chapter re-reads it.

## What you see

| | |
|---|---|
| **Lens** | Every name and alias is coloured by its category, in all prose files (`.md`, `.txt`, `.fountain`, `.org`, `.rst`, `.adoc`, `.tex`, …) that have a bible beside them or in a parent folder. |
| **Card** | When the cursor rests on a name, its note appears on a line under the paragraph (“mention 2 of 5 here”), and the status bar shows it too. |
| **Spotlight** | When the cursor rests on a name, every other mention of the same entry gets a tinted background, so you can see at a glance where the name comes up. |
| **Name drift** | A capitalised word that is one slip away from a bible name is underlined in red, and its card asks *did you mean …?*. This catches “Tobias” for “Tobiah”, “Isolda” for “Isolde” and “Saltmarow” for “Saltmarrow”. Words you also use in lower case elsewhere (Then, Mare) are left alone. |
| **Cast panel** | Each entry with its mention count, a strip showing where in the chapter it is mentioned, and the line of its first mention. Entries that don't appear are listed as *not in this chapter*, and near-miss names are listed at the bottom. Press `Enter` on a row to jump to its first mention, or `q` to close. |

![The Cast panel beside a chapter: mention counts, where-in-the-chapter strips, absent characters and a name-drift warning](screenshots/cast.png)

## Commands

| Command | What it does |
|---|---|
| `Story Bible: Toggle Lens` | Turn the lens on or off for this buffer |
| `Story Bible: Cast Panel` | Open or close the Cast panel for this chapter |
| `Story Bible: Next Mention` | Jump to the next mention of the name under the cursor, wrapping to the top. With the cursor on no name, jump to the next mention of any entry. |
| `Story Bible: Next Misspelt Name` | Jump to the next near-miss name |
| `Story Bible: Open Entry` | Open the bible at the entry for the name under the cursor |
| `Story Bible: Add Name Under Cursor` | Open the bible and add the word under the cursor as a new entry heading under *Unsorted*, ready for you to write its note. Story Bible adds only the heading. |
| `Story Bible: Reload` | Re-read the bible from disk |

If you use any of them often, you can bind them to keys in your keybindings.

## Settings

| Setting | Default | |
|---|---|---|
| `auto_enable` | `true` | Turn the lens on automatically for prose files that have a bible |
| `inline_card` | `true` | Show the note on a line under the cursor. Turn it off to show the note in the status bar only. |
| `case_sensitive` | `true` | Match names only with their capitals |

You can change these under *Settings → Plugin Settings → story-bible*, or in
`config.json`:

```json
{ "plugins": { "story-bible": { "settings": { "inline_card": false } } } }
```

## Inspiration

This is the terminal version of the
[Codex](https://www.novelcrafter.com/help/docs/codex/codex-mentions) in
Novelcrafter, where writers see the names and aliases from their codex
highlighted in the prose and can find every place an entry is mentioned.
Story Bible keeps the bible as a plain Markdown file that you own and can put
under version control.

## Limitations

- Name drift only looks at capitalised words of four letters or more. It
  allows one slip (two for names of eight letters or more), and except for
  those longer names the first letter must match.
- Files over 4 MB are skipped. Files over about 100 KB are painted only around
  the part of the file that is on screen.
- The bible is read from disk, so changes appear in the chapters when you save
  the bible.
