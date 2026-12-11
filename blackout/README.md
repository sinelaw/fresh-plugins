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

![Working on a page of Moby-Dick: the torch lights line 12](screenshots/torch.png)

![The finished page (v)](screenshots/finished-page.png)

![The export: the poem, then the inked page as plain text](screenshots/export.png)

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
| `e` | Export `<name>.blackout.txt` next to the page: the poem, then the whole inked page as plain text you can paste anywhere. Exporting again replaces it |
| `X` | Ink out every kept word and start over |
| `?` | Show these keys in the status bar |
| `q` / `Esc` | Done — leave the page as it was |

Every action is also in the command palette under `Blackout:`.

Kept words are remembered per file between sessions, along with the ink.
They are tracked with editor markers, so edits made to the source outside
blackout mode move them along. When you come back to a page whose text has
shifted, each remembered word is re-anchored to the nearest identical word;
a word that is gone from the page is let go, and Blackout tells you how many.

Pages up to 10,000 lines work; a keep redraws only its own line, so even a
long chapter stays quick. Scripts written without spaces (Chinese, Japanese,
Korean) are handled one character at a time, and touching characters stay
together in the poem.

The poem reads the kept words in order, one poem line per source line, with
a stanza break wherever the source had a blank line between them.

## Where to find pages

Anything public-domain is fair game: Project Gutenberg, old newspapers,
the terms of service you never read, your own rejected drafts.
