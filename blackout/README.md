# Blackout

Blackout poetry in your editor. Open any page of text — a chapter of an old
novel, a news story, a manual, a draft you gave up on — and press `Space` on
the words you want to keep. Everything else disappears under marker ink until
only your poem is left standing on the page.

Only the line under the cursor is lit, like a torch over a page of
redactions, so you can read what you are choosing from. Kept words sit on a
scrap of paper and shine through the ink.

The plugin never picks a word and never edits the source text. It is a
marker pen; the choosing — which is the whole art form — is yours.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#blackout
   ```

## Usage

Open a page and run **Blackout: Start / Stop on This Page** from the command
palette (`Ctrl+P`). The page goes dark and the keys below take over (the
source text is read-only while you work; arrows, Page Up/Down and mouse still
move around):

| Key | What it does |
|---|---|
| `Space` / `Enter` | Keep the word under the cursor (or ink it back out). Keeping steps to the next word, so a phrase is `Space Space Space` |
| `Tab` / `Shift+Tab` | Next / previous word |
| `n` / `N` | Next / previous kept word |
| `v` | Preview the finished page — the torch goes out and even the cursor's line is inked |
| `i` | Change ink: **marker** (black bars), **redaction** (grey bars), **erasure** (white space) |
| `y` | Copy the poem — kept words in reading order — to the clipboard |
| `e` | Export `<name>.blackout.txt`: the poem, then the whole inked page as plain text you can paste anywhere |
| `X` | Ink out every kept word and start over |
| `q` / `Esc` | Done — leave the page as it was |

Every action is also in the command palette under `Blackout:`.

Kept words are remembered per file between sessions. They are tracked with
editor markers, so edits made to the source outside blackout mode move them
along; a kept word that gets edited away is let go, and Blackout tells you
how many.

The poem reads the kept words in order, one poem line per source line, with
a stanza break wherever the source had a blank line between them.

## Where to find pages

Anything public-domain is fair game: Project Gutenberg, old newspapers,
the terms of service you never read, your own rejected drafts.
