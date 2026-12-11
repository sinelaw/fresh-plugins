# Read Receipts

Eyes-on coverage for code you didn't write.

When an agent writes the code, your job is to read it before you sign off —
and it is very easy to believe you have read a file you only scrolled past.
Read Receipts quietly watches what is actually on your screen while you work
and keeps, per line, how long it has had your attention. A line gets its
receipt once it has been on screen long enough to read at your reading speed.

| Mark | Meaning |
|---|---|
| dim green `│` | **read** — on screen long enough to read |
| amber `╎` | **skimmed** — scrolled past, not long enough |
| red `┃` | **unread** — never on screen while you were here |
| violet `┃` | **new since** — appeared after you first opened the file (an agent rewrote it on disk, a paste…) and not read yet |

Blank lines and lone brackets never need reading, so they get no mark.

Receipts are keyed by the *content* of each line, not its line number: they
follow code that moves, and they disappear the moment an agent changes a
line. Lines you type yourself get a receipt straight away.

The status bar shows `◉ 62% read · 14 new` for the current file.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#read-receipts
   ```

## Commands

| Command | What it does |
|---|---|
| `Read Receipts: Report` | Side panel: every file you've opened with a coverage bar (read / skimmed / new / unread), most-unread first. `Enter` opens a file at its first unread line, `q` closes |
| `Read Receipts: Next Unread Lines` | Jump to the next run of lines you haven't read (wraps around) |
| `Read Receipts: Toggle Spotlight` | Tint unread (red) and new (violet) lines, fade the ones you've read |
| `Read Receipts: Toggle Gutter` | Show or hide the gutter marks |
| `Read Receipts: Forget This File` | Throw away this file's receipts (run twice within 5 s) |

## Settings

In **Settings → Plugins → read-receipts**:

- **Reading Speed** (default `25`) — characters per second. A line needs
  `length ÷ speed` seconds on screen (between 0.5 s and 8 s). Lower is stricter.
- **Idle Seconds** (default `60`) — stop counting after this long with no
  scrolling, cursor movement or typing; you've probably looked away.
- **Status Bar Badge** — show or hide `◉ 62% read`.

## How it works

- Once a second, the visible lines of the active split share one and a half
  seconds of "attention"; the lines within four of the cursor get three times
  their share, because that is where your eyes are.
- Each line is hashed after collapsing whitespace. The record for a file is a
  map from line hash to seconds of attention and the time that line first
  appeared. It lives in Fresh's plugin state — never in your project — and is
  pruned to the lines that still exist whenever it is saved.
- A line that first appeared after the file was first tracked, and hasn't been
  read since, is **new**. That is how lines an agent rewrote while the file
  was open (or closed) stand out from lines you simply haven't got to yet.

## Limitations

- It measures screen time, not understanding. It is a mirror for "have I
  actually looked at this?", not a proof.
- Only the active split counts. With line wrap on, a screenful holds fewer
  buffer lines than rows, so the last few rows' worth of lines can get a
  little credit they didn't earn.
- Identical lines share a receipt (read `return null;` once and it is read
  everywhere in that file).
- Files over 2 MB aren't tracked.
