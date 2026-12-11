# Prompt Blame

`git blame`, but the answer is the prompt.

When an agent wrote the code, "who wrote this line?" is always "the agent".
The question a reviewer actually has is **why**: which of your requests
produced this line, what the agent said it was doing, and what else that
request changed. Claude Code and Codex CLI already keep that record on your
disk as JSONL transcripts. Prompt Blame reads them and weaves the answer into
the file you're looking at:

- a **coloured gutter bar** on every line an agent prompt wrote — one colour
  per prompt, so you can see at a glance which request shaped which block
  (also painted on the scrollbar);
- a **ghost hint** at the end of the cursor line:
  `◆ #3 · 2h ago · “add exponential backoff to fetchWithRetry…”`;
- optional **prompt headers** above each block;
- **Why Is This Line Here?** — a panel with the full prompt, the agent's last
  words before the edit, the edit itself (with the line marked), the line's
  *lineage* (every prompt that wrote it, oldest first) and every other file
  that prompt touched;
- **Prompts Behind This File** — every prompt that shaped the file, with a bar
  for how many lines it still owns, and how much of the file no prompt explains.

The status bar shows `✦ 64% · 4 prompts`: the share of non-blank lines that
came from a recorded prompt.

Nothing is generated, nothing leaves your machine, and no setup, git hooks or
API keys are needed: it works on the transcripts your agents already write,
including on uncommitted code.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#prompt-blame
   ```

## Commands

| Command | What it does |
|---|---|
| `Prompt Blame: Why Is This Line Here?` | Side panel for the cursor line: the prompt, what the agent said, the edit, lineage, other files changed (Enter opens a file, `q` closes) |
| `Prompt Blame: Prompts Behind This File` | Every prompt that wrote lines still in this file, by share (Enter jumps to its first block) |
| `Prompt Blame: Next Agent Block` | Jump to the next block written by an agent prompt |
| `Prompt Blame: Toggle Prompt Headers` | Show a header line naming the prompt above each block |
| `Prompt Blame: Toggle` | Show or hide the gutter bars, cursor hint and badge |
| `Prompt Blame: Rescan Agent Transcripts` | Forget the transcript cache and read everything again |

Settings (**Settings → Plugins → prompt-blame**): `enabled`, `headers`,
`cursor_hint`, `status_bar_badge`.

## Where it looks

| Agent | Transcripts | Edits it understands |
|---|---|---|
| Claude Code | `~/.claude/projects/<encoded cwd>/*.jsonl` and `…/<session>/subagents/*.jsonl` (`$CLAUDE_CONFIG_DIR` respected) — only the projects whose directory contains the file | `Edit`, `MultiEdit`, `Write` |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/*.jsonl` (`$CODEX_HOME` respected), newest 300 | `apply_patch` (Add/Update File) |

Transcripts are read once and cached by size, so reopening a file is cheap;
a transcript that grows (the agent is still working) is re-read on the next
open, save or reload.

## How lines are matched

Each edit's inserted text is matched back onto the current buffer by content,
**newest edit first**: a line belongs to the newest prompt whose edit contains
it. Runs of consecutive matching lines are found greedily (whitespace at the
ends of a line is ignored, so re-indenting and formatters don't break it), and
a run has to contain at least one distinctive line, so a lone `}` or
`return;` is never claimed on its own. Short gaps of blank or trivial lines
inside one prompt's block are filled in.

Because matching is by content, it survives later hand edits, reformatting,
commits and rebases. Lines no transcript explains are left unmarked: you
typed them, or they are older than the transcripts you still have.

## Limitations

- Agent edits made through shell commands (`sed -i`, `cat > file`, a code
  generator) are not in the transcript as edits, so they can't be traced.
- If the same line was inserted by two prompts, the newer one wins (the
  lineage view in **Why Is This Line Here?** lists both).
- Claude Code transcripts are only searched in project folders that are
  ancestors of the file (that's where Claude Code puts them).
