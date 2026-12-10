# Fences

**Fence off the code agents must not touch, and see the moment one is breached.**

Select the hand-tuned constants, the migration that already ran in production,
or the security check you reasoned through line by line, and run
*Fences: Fence Selection*. Say why in one line. From then on:

- **The fence is drawn in the editor.** A header with your reason, a rail in
  the gutter and a footer box in the code, with a mark on the scrollbar.
- **It follows its code.** A fence is anchored to its text, not its line
  numbers. When an agent adds code above it, the fence moves with the code.
- **A breach shows up right away.** When a file changes on disk (an agent
  wrote it) and a fence's text is gone, the fence turns red. The changed
  lines are highlighted, the original lines are shown inline (`- BURST = 42`)
  and the status bar alerts you. This works even if the file isn't open.
- **One command puts it back.** *Fences: Restore Fenced Code* writes the
  fenced text back into the buffer. *Fences: Re-seal Fence* accepts a change
  you meant to make.
- **Agents are told.** *Fences: Write to AGENTS.md* adds or updates a "do not
  modify" section in `AGENTS.md` (or `CLAUDE.md`) that lists every fence and
  the reason for it.
- **Agents are stopped.** `fence-guard.mjs` is a dependency-free Claude Code
  `PreToolUse` hook. It refuses any `Edit`, `MultiEdit` or `Write` that would
  break an intact fence and tells the agent why. *Fences: Copy Claude Code
  Hook Config* puts the settings snippet on your clipboard.

![A fence in the editor](screenshots/fenced.png)

![An agent changed fenced code on disk: the fence turns red, the original lines show inline, and the panel lists it](screenshots/breach.png)

![Claude Code blocked by the fence-guard hook](screenshots/hook.png)

## Why

When agents write most of the code, the human's job shifts to deciding what
must not change: numbers that came from a load test, a constant-time
comparison, an ordering that took a week of debugging. Comments like
`# DO NOT CHANGE` get "cleaned up". Fences make that intent explicit and
checkable. Agents can read it, a hook enforces it, and the editor shows you
when it was ignored.

Your own edits are not breaches. A fence you change and save in the editor
turns amber ("edited by you"), not red, until you re-seal it or undo the
change. Only changes that arrive from outside the editor raise the alarm.

## Commands

| Command | What it does |
|---|---|
| Fences: Fence Selection | Fence the selected lines (or the current line) and ask why |
| Fences: Show Fences | Panel with every fence and its state: intact, followed, edited by you, breached or missing |
| Fences: Check All Fences | Re-check every fence against the disk and report |
| Fences: Next Breach | Jump to the next changed fence |
| Fences: Restore Fenced Code | Put the fenced text back (in the buffer; save to write it) |
| Fences: Re-seal Fence | Accept the current text as the fenced version |
| Fences: Edit Fence Reason | Change the reason |
| Fences: Remove Fence | Take the fence down |
| Fences: Write to AGENTS.md | Write or update the managed `<!-- fences:start -->` block |
| Fences: Copy Claude Code Hook Config | Copy the `PreToolUse` hook snippet for `.claude/settings.json` |

Panel keys: `Enter` open · `r` restore · `s` re-seal · `e` reason · `d` remove ·
`a` AGENTS.md · `g` check · `q`/`Esc` close.

The status bar token `fences` shows `╫ 2` (fences in this file), or
`✖ 1 breached`.

## Files

- `.fences.json` sits at the project root (Fresh's working directory). It
  holds each fence's file, last known lines, reason, seal date and exact text.
  Commit it so teammates, CI and hooks all see the same fences. Fresh reloads
  it when it changes on disk, for example after a `git pull`.
- The AGENTS.md block sits between `<!-- fences:start … -->` and
  `<!-- fences:end -->`. Anything outside it is left alone.

## Enforcing fences in Claude Code

Merge this into `.claude/settings.json`. The command palette version has the
real path to the script.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|MultiEdit|Write",
        "hooks": [{ "type": "command", "command": "node \"/path/to/fresh/plugins/packages/fences/fence-guard.mjs\"" }]
      }
    ]
  }
}
```

The hook finds the nearest `.fences.json` above the file being edited and
works out what the file would contain after the edit. If an intact fenced
block would no longer be there verbatim, it exits with code 2 and explains why,
which Claude Code shows to the agent. It needs Node 18+ and nothing else.
Tests: `node --test fences/tests/fence-guard.test.cjs`.

## Limits

- Fences are whole lines inside one file. A fence on very generic text (a lone
  `}`) can follow the wrong copy, so fence lines that mean something.
- An agent that writes through the shell (`sed -i`, a script) gets past the
  hook. The editor still flags the breach as soon as the file changes.
- `Remove Fence` can't be undone, except by fencing the code again or by
  restoring `.fences.json` from git.
