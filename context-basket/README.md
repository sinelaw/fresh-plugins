# Context Basket

**Hand-pick what your coding agent sees.** Pin whole files or exact line
ranges, say *why* each one matters, watch a live token budget, and copy the
lot out as one prompt bundle (Claude-style XML or Markdown) for any agent:
`claude -p`, Codex, Aider, a web chat.

![Context Basket panel next to a pinned range](screenshots/basket-panel.png)

An agent is only as good as what it reads. When the code is written by agents,
the human's lever is choosing context: the three functions that matter, the
doc that holds the invariants, the test that has to pass. Context Basket makes
that a deliberate, visible act inside the editor instead of a pile of
copy-paste, and it never writes a word for you: the bundle is exactly the text
you picked plus the notes you wrote.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#context-basket
   ```

## What it does

- **Pins files and line ranges.** Select lines and run *Add Selection* (with no
  selection it pins the whole file), or right-click a file in the explorer or a
  tab and choose *Add to Context Basket*. Each pin asks for an optional
  one-line **why**, which ships with the code so the agent knows what to look
  at.
- **Pins follow the code.** A pin remembers the text it covers, not just its
  line numbers. When an agent (or you) inserts lines above it, the pin moves
  with its code (`↕ followed its code (shifted +4)`). When the pinned code
  itself is edited, the pin is flagged `~ edited since you pinned it`, and `r`
  re-pins it to the current text. A deleted file shows as `✗`.
- **Shows the budget.** The panel has a gauge of the bundle's estimated tokens
  (about 4 characters a token) against a budget you set (default 32k). It goes
  amber past 75% and red, with how much to cut, once you are over.
- **Marks pins where you read.** Pinned lines get an orange bar in the gutter
  and on the scrollbar, a header line above each range with its number and
  note, and pinned files get a `◆`/`◇` in the file explorer.
- **Exports one bundle.** Copy it to the clipboard as XML or Markdown, or write
  it to a file (`.xml` or `.md`). Text comes from the open buffer when the file
  is open, unsaved edits included, otherwise from disk. Code fences grow when
  the code itself contains backticks.
- **Remembers.** Each project (working directory) keeps its own basket, brief
  and budget across restarts.

![The exported XML bundle beside an over-budget basket](screenshots/xml-bundle.png)

### Bundle format (XML)

```xml
<context_bundle items="3" approx_tokens="561">
<brief>
Fix the logout-vs-refresh race (invariant 2) without changing SessionManager's public API.
</brief>
<document index="1" source="src/auth/session.ts" lines="32-43" why="the refresh path that races with logout">
  async current(userId: string): Promise<Session> {
  …
</document>
<document index="2" source="docs/ARCHITECTURE.md" why="invariants the fix must keep">
…
</document>
</context_bundle>
```

## Commands

| Command | What it does |
|---------|--------------|
| `Context Basket: Add Selection` | Pin the selected lines (the whole file if nothing is selected) |
| `Context Basket: Add File` | Pin the whole current file |
| `Context Basket: Show` | Toggle the basket panel |
| `Context Basket: Set Brief` | The task description at the top of the bundle |
| `Context Basket: Set Token Budget` | e.g. `32k`, `200k`, `1m` |
| `Context Basket: Copy Bundle (XML)` | Copy everything as Claude-style XML |
| `Context Basket: Copy Bundle (Markdown)` | Copy everything as Markdown |
| `Context Basket: Export Bundle to File` | Write the bundle to a file and open it |
| `Context Basket: Remove Pin at Cursor` | Drop the pin covering the cursor line |
| `Context Basket: Clear` | Empty this project's basket |

Right-click a file in the file explorer or a file tab for **Add to Context
Basket**.

## Keys in the panel

| Key | Action |
|-----|--------|
| `Enter` | Open the pin beside the panel (on the brief line: edit the brief) |
| `d` / `Delete` | Drop the pin |
| `n` | Edit the pin's *why* |
| `K` / `J` | Move the pin up / down (bundle order) |
| `r` | Re-pin a changed range to its current text |
| `b` | Edit the brief |
| `B` | Set the token budget |
| `c` / `m` | Copy the bundle as XML / Markdown |
| `e` | Export the bundle to a file |
| `g` | Refresh |
| `q` / `Esc` | Close the panel |

## Notes

- Token counts are estimates (characters ÷ 4), meant for budgeting, not
  billing; real tokenizers differ by model and language.
- Everything is local and offline. Nothing is sent anywhere; the clipboard
  copy uses Fresh's clipboard (system clipboard and OSC 52, as configured).
- The basket is stored with Fresh's plugin state (`stateSet`), keyed by the
  working directory, so it never adds files to your repository.
