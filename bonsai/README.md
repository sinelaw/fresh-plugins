# Bonsai

A little bonsai that grows as you write.

Every day you get a new seed. Each word you **type by hand** — in any file —
grows today's tree a stroke or two; when you reach your daily goal it bursts
into blossom and sheds a few petals. Pasted text, agent edits and other
plugins' inserts don't count, and deleting never takes growth away: the tree
measures effort, not output. Nothing is ever written into your files.

Think [Forest](https://www.forestapp.cc/) (grow a tree while you focus) meets
[cbonsai](https://gitlab.com/jallbrit/cbonsai) (grow a bonsai in your
terminal), living in a side panel next to your draft.

![Halfway through today's words: the bonsai is filling in](screenshots/growing.png)

![Goal reached: the tree blooms and sheds a few petals](screenshots/bloom.png)

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#bonsai
   ```

## Commands

| Command | What it does |
|---|---|
| `Bonsai: Toggle Panel` | Show or hide today's tree in a side panel |
| `Bonsai: Time-Lapse` | Watch today's tree grow from seed to full size in a few seconds, then return to where you are |
| `Bonsai: Replant` | Plant a different seed for today: same progress, new shape |
| `Bonsai: Set Daily Goal` | How many hand-typed words grow the tree to full size (default 500) |
| `Bonsai: Garden` | Your last two weeks of trees in the status line: `🌱🌿🌳🌸` |

Inside the panel: `t` time-lapse, `r` replant, `g` garden, `q`/`Esc` close.

The status bar shows today's growth, e.g. `🌿 34%`. Turn it off with
**Settings → Plugins → bonsai → Status Bar Badge**.

## How it grows

- A seeded random-walk "gardener" (inspired by cbonsai) plans the whole tree
  up front from today's date and the panel size: the trunk climbs and sways,
  throws off branches that alternate left and right, and every dying tip
  bursts into leaves. The plan is then revealed stroke by stroke as you write,
  so the same day always grows the same tree.
- A word counts when you type its letters one keystroke at a time and then
  finish it (space, punctuation, Enter). Each letter of a word in progress
  already nudges the tree, so it moves while you type.
- Progress is stored per day in Fresh's plugin state (not in your project);
  yesterday's tree stays in the garden.

## Settings

| Setting | Default | |
|---|---|---|
| `daily_goal` | `500` | Words typed by hand for a full tree (overridden by `Bonsai: Set Daily Goal`) |
| `status_bar_badge` | `true` | Show today's growth in the status bar |
