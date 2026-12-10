#!/usr/bin/env node
// fence-guard: a Claude Code PreToolUse hook that refuses edits which would
// break a fence set with the Fresh "fences" plugin.
//
// It reads the hook payload on stdin, finds the nearest `.fences.json` above
// the target file, works out what the file would contain after the edit, and
// blocks the tool call (exit code 2, reason on stderr) when a fenced block of
// text that is intact today would no longer be there verbatim.
//
// Wire it up in .claude/settings.json (Fresh: "Fences: Copy Claude Code Hook
// Config" puts this on the clipboard with the right path):
//
//   { "hooks": { "PreToolUse": [ { "matcher": "Edit|MultiEdit|Write",
//       "hooks": [ { "type": "command", "command": "node /path/to/fence-guard.mjs" } ] } ] } }
//
// No dependencies; Node 18+.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function findStore(startDir) {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, ".fences.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function replaceOnce(text, oldStr, newStr, all) {
  if (oldStr === "") return null;
  if (all) return text.split(oldStr).join(newStr);
  const i = text.indexOf(oldStr);
  if (i < 0) return null;
  return text.slice(0, i) + newStr + text.slice(i + oldStr.length);
}

/** The file's content after the tool call, or null when we can't tell. */
function proposed(tool, input, current) {
  if (tool === "Write") return typeof input.content === "string" ? input.content : null;
  if (tool === "Edit") {
    return replaceOnce(current, input.old_string ?? "", input.new_string ?? "", !!input.replace_all);
  }
  if (tool === "MultiEdit") {
    let text = current;
    for (const e of Array.isArray(input.edits) ? input.edits : []) {
      const next = replaceOnce(text, e.old_string ?? "", e.new_string ?? "", !!e.replace_all);
      if (next === null) return null;
      text = next;
    }
    return text;
  }
  return null;
}

function main() {
  let payload;
  try {
    payload = JSON.parse(readStdin() || "{}");
  } catch {
    return 0;
  }
  const tool = payload.tool_name;
  const input = payload.tool_input || {};
  if (!["Edit", "MultiEdit", "Write"].includes(tool) || typeof input.file_path !== "string") return 0;
  const target = resolve(payload.cwd || process.cwd(), input.file_path);
  const storePath = findStore(dirname(target));
  if (!storePath) return 0;
  let store;
  try {
    store = JSON.parse(readFileSync(storePath, "utf8"));
  } catch {
    return 0;
  }
  const root = dirname(storePath);
  const rel = relative(root, target).split(sep).join("/");
  const fences = (store.fences || []).filter((f) => f && f.file === rel && typeof f.text === "string");
  if (fences.length === 0) return 0;
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  const after = proposed(tool, input, current);
  if (after === null) return 0; // the tool itself will reject a non-matching edit
  const count = (text, needle) => text.split(needle).length - 1;
  // Broken = an intact copy of the fenced text would disappear. Counting
  // copies also catches an edit to one of two identical blocks.
  const broken = fences.filter((f) => f.text !== "" && count(after, f.text) < count(current, f.text));
  if (broken.length === 0) return 0;
  const lines = broken.map((f) => {
    // Report where the fenced text is now; the stored lines may be stale.
    const start = current.slice(0, current.indexOf(f.text)).split("\n").length;
    const end = start + f.text.split("\n").length - 1;
    const where = start === end ? `line ${start}` : `lines ${start}-${end}`;
    return `  - ${rel} ${where}${f.reason ? `: ${f.reason}` : ""}`;
  });
  process.stderr.write(
    `Blocked by a fence. A human has marked this code as off-limits to agents:\n${lines.join("\n")}\n` +
      `Do not change, move or delete fenced code. Make your change outside the fence, ` +
      `or stop and ask the user. (Fences are listed in ${relative(payload.cwd || process.cwd(), storePath) || ".fences.json"}.)\n`,
  );
  return 2;
}

process.exit(main());
