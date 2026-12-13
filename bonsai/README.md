# Bonsai

A little bonsai that grows as you write.

Pick which files count. Every word you **type by hand** in a counted file
grows a tree in the sidebar; reach the goal and it bursts into blossom and
sheds a few petals. Pasted text, agent edits and other plugins' inserts don't
count, and deleting never takes growth away: the tree measures effort, not
output. Nothing is ever written into your files.

Think [Forest](https://www.forestapp.cc/) (grow a tree while you focus) meets
[cbonsai](https://gitlab.com/jallbrit/cbonsai) (grow a bonsai in your
terminal), living in the sidebar next to your draft.

![Counting toward the daily goal: the tree fills in as you write](screenshots/daily.png)

![Goal reached: the tree blooms and sheds a few petals](screenshots/bloom.png)

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#bonsai
   ```

## Choosing which files count

Nothing is counted until you choose. Run **Bonsai: Toggle Panel**: the Bonsai
section shows the file you're editing and how it counts.

| Option | What it does |
|---|---|
| **Daily goal** | Words typed by hand in this file grow today's shared tree |
| **File goal** | This file gets its own tree and its own daily goal. Its words still add to the daily total |
| **Don't count** | Never counted, and Bonsai stops asking |

A file you haven't chosen for shows **Not counted**. Words you type there are
kept aside (until you close Fresh) and added the moment you pick Daily goal or
File goal, so you can start writing first and decide later. Nothing is written
to disk for a file you haven't chosen to count. Once you've typed 20 words in
such a file, Bonsai reminds you, once, in the status line.

![A file that isn't counted yet](screenshots/unset.png)

The choice is remembered per file (by path). An unsaved buffer can be counted
too; its choice and today's words move to the file when you save it. **Save
As** takes the choice along to the new name.

## The panel

The Bonsai section sits in the sidebar, under the file explorer, and follows
the file you're editing:

- **Counting: daily goal / Counting: file goal**, a progress bar and the word
  count. With a file goal, the daily total is shown on the line below.
- The three options. Click one, or focus the panel and use `Tab` and `Space`.
- **Daily goal** / **File goal** field: change the goal in place
  (`←`/`→` in steps of 50, or type a number).
- **History**: words typed by hand per day over the last 14 days you wrote,
  and the days you reached your goal.

![History](screenshots/history.png)

## Commands

| Command | What it does |
|---|---|
| `Bonsai: Toggle Panel` | Show or hide the Bonsai section in the sidebar |
| `Bonsai: Focus Panel` | Move the keyboard to the panel (`Tab` between controls, `Esc` to leave) |
| `Bonsai: Count This File Toward Daily Goal` | Same as choosing **Daily goal** |
| `Bonsai: Set a Goal for This File` | Same as choosing **File goal**; asks for the number of words |
| `Bonsai: Don't Count This File` | Same as choosing **Don't count** |
| `Bonsai: Forget Choice for This File` | Back to **Not counted** |
| `Bonsai: Set Daily Goal` | The daily goal (default 500 words) |
| `Bonsai: History` | Open the History view |
| `Bonsai: New Shape` | Grow the tree you're looking at in a different shape (progress is kept) |

The status bar shows how the current file counts: `Daily 42%`, `File 39%`, or
`Not counted` (nothing for a file you chose not to count). Turn it off with
**Settings → Plugins → bonsai → Status Bar Badge**.

## Settings

| Setting | Default | |
|---|---|---|
| `daily_goal` | `500` | Words for a full daily tree, 10–100000. A goal set with `Bonsai: Set Daily Goal` or the panel's field takes over until you change this setting |
| `status_bar_badge` | `true` | Show the current file's progress in the status bar |
| `panel_rows` | `0` | Height of the Bonsai section in rows (`0` fits it to the screen) |

## How it grows

- A seeded random-walk "gardener" (inspired by cbonsai) plans the whole tree
  up front from the day (and, for a file goal, the file) and the panel size:
  the trunk climbs and sways, throws off branches that alternate left and
  right, and every dying tip bursts into leaves. The plan is revealed stroke
  by stroke as you write — trunk first, branches together, leaves last — so
  the same day always grows the same tree.
- A word counts when you type its letters one keystroke at a time and then
  finish it (space, punctuation, Enter). Each letter of a word in progress
  already nudges the tree.
- Progress is stored per day in Fresh's plugin state, not in your project.
  Per-file records older than a month are cleaned up.

## Limitations

- With several cursors, each cursor's keystroke counts.
- Text that arrives several characters at a time (an input method committing
  a phrase) isn't counted, and words are found by spaces and punctuation, so
  scripts written without spaces between words (Chinese, Japanese, Thai)
  don't count yet.
- The tree is sized from the sidebar's configured width; if you drag the
  sidebar narrower, the right edge of the tree is cut.
- Changing a file's choice to **Don't count** keeps the words it already
  added today.
- Progress is saved about a second after each word, so the last word or two
  before quitting may be lost. Two Fresh instances open at once each keep
  their own count, and the last one to save wins.
