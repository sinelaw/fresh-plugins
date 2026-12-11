# Corkboard

Your manuscript as index cards pinned to a board — the Scrivener corkboard,
for plain-text writers.

Every scene becomes a card: its title, your synopsis (or, if you haven't
written one, your own first sentence in grey), a word-count meter and a
coloured status pin. Chapters become rows. Pick a card up with `<` / `>` and
the **real text moves** in your manuscript, as a single undo step — so you can
try a new order the way you would on a desk full of index cards.

Corkboard never writes, summarises or suggests a word of your story. Everything
runs locally and offline.

![A novella laid out as index cards](screenshots/board.png)

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#corkboard
   ```

## Usage

Open a manuscript and run **Corkboard: Open** from the command palette. The
board opens as a tab, with the card you were writing in already picked.

| Key | What it does |
|---|---|
| `←` `→` / `h` `l` | Previous / next card (across chapters) |
| `↑` `↓` / `k` `j` | Card above / below on the board |
| `Home` `End` / `g` `G` | First / last card |
| `Enter` | Open the manuscript at that scene |
| `<` `>` / `H` `L` / `Alt+←` `Alt+→` | Move the card earlier / later — the scene's text moves with it, across chapter boundaries too |
| `s` | Cycle the card's status: none → idea → draft → revise → done |
| `r` | Re-read the manuscript (it also refreshes by itself as you type) |
| `q` / `Esc` | Close the board and go back to the manuscript |

Moving a card or changing its status is an ordinary edit of your manuscript:
`Ctrl+Z` in the manuscript puts it back.

## What becomes a card

**Markdown** (`.md`, `.txt`, anything that isn't Fountain)

- The shallowest heading level is a **chapter** (a row on the board), the next
  level down is a **scene** (a card). Deeper headings stay inside their card.
- A single `# Title` above several `## Chapters` is treated as the title, so
  the chapters become rows and the `###` scenes become cards.
- With only one heading level, every heading is a card.

**Fountain** (`.fountain`, `.spmd`)

- `#` sections are chapters (acts, sequences), scene headings (`INT.`, `EXT.`,
  `EST.`, `I/E`, or a forced `.HEADING`) are cards.

## Synopsis and status

Write the line on the card yourself, right under the heading, in either form:

```markdown
### The Lamp Room #done
= Mara climbs the 112 steps on her first night and finds the great lens cracked.

### Letters From Inland #draft
<!-- Her brother's letters stop arriving; the supply boat brings only flour. -->
```

`= …` is Fountain's synopsis syntax; an HTML comment stays invisible when the
Markdown is rendered. Without one, the card shows your scene's first sentence
in grey italics.

The status is a tag at the end of the heading — `#idea`, `#draft`, `#revise`
or `#done` — and colours the card's pin, border and meter. Press `s` on the
board to cycle it without leaving the board.

## Inspiration

- [Scrivener's corkboard](https://www.literatureandlatte.com/blog/organize-your-scrivener-project-with-the-corkboard),
  the feature many novelists name as the reason they use Scrivener.
- The Obsidian writers' plugins that rebuild it —
  [Corkboard](https://community.obsidian.md/plugins/corkboard),
  [Index Cards](https://community.obsidian.md/plugins/index-cards) and
  [StoryLine](https://forum.obsidian.md/t/plugin-storyline-obsidian-plugin-for-writers/111494).
