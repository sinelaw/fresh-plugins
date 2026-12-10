# Handmade

An authorship ledger for your writing. Handmade watches *how* text arrives in a
file and keeps a byte-accurate record of it:

| Mark | Kind | What it means |
|---|---|---|
| green `│` | **by hand** | typed keystroke by keystroke |
| amber `┃` | **pasted** | arrived as a block in one go: a paste, a completion, another plugin |
| violet `┃` | **agent/disk** | changed on disk by another program (an AI agent, a script, `git checkout`), whether the file was open or closed |
| blue `┃` | **rewritten** | undo/redo, replace-all, multi-cursor edits, an on-save formatter |
| (none) | **original** | already in the file before Handmade started tracking it |

A heavy bar (`┃`) means most of the line is that kind; a dashed bar (`╏`/`╎`) means part of it.

It's the terminal take on [Grammarly Authorship](https://www.grammarly.com/authorship)
and Draftback-style writing history: a way to show — to yourself, an editor, a
teacher or a client — that the words are yours. Nothing is generated, nothing
leaves your machine. The plugin only watches.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#handmade
   ```

## Commands

| Command | What it does |
|---|---|
| `Handmade: Authorship Report` | Side panel: share of the file by kind, keystrokes, time spent writing, a 21-day "by hand" sparkline, and every passage you didn't type (Enter jumps to it, `q` closes) |
| `Handmade: Toggle X-Ray` | Tint every passage you didn't type: amber pasted, violet agent/disk, blue rewritten; original text is dimmed |
| `Handmade: Toggle Gutter` | Show or hide the gutter marks |
| `Handmade: Next Passage Not Typed by Hand` | Jump to the next pasted / agent / rewritten passage |
| `Handmade: Forget Ledger for This File` | Reset the file's history (run twice within 5 s) |

The status bar shows `¶ 87% by hand` — the share of the current file typed by hand.
Turn it off with **Settings → Plugins → handmade → Status Bar Badge**.

## How it works

- Each buffer has a run-length list of attributed byte ranges, updated from
  Fresh's `after_insert` / `after_delete` events. A one-character insert (or
  Enter with auto-indent, an indent, or an auto-closed pair) counts as typed;
  anything larger in one event counts as pasted.
- Edits that carry no insert/delete event (undo, replace-all, multi-cursor,
  formatters) are found by diffing a shadow copy of the buffer once typing
  pauses, and marked *rewritten*. Only the changed characters are re-marked.
- When the file is reloaded from disk, the changed parts are marked
  *agent/disk*. When you save, the ledger and a snapshot of the text (up to
  1 MB) are stored in Fresh's plugin state — **not** in your project — so the
  next time you open the file, anything that changed while it was closed is
  marked *agent/disk* too.
- The report's fingerprint hashes the text and the ledger, so you can tell at
  a glance whether either has changed.

## Limitations

- A terminal that doesn't support bracketed paste delivers pasted text as
  individual keystrokes, which Handmade can't tell from typing.
- Undoing a deletion of typed text brings the text back as *rewritten*, not
  *by hand*.
- Ledgers are tied to the file path; renaming a file outside Fresh starts a
  fresh ledger.
- Files over 2 MB aren't tracked. On files near that size, each pause in
  typing costs the plugin thread up to a second of work (the editor itself
  stays responsive); typical essays, chapters and notes are far smaller.
