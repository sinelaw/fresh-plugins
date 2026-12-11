/// <reference path="./lib/fresh.d.ts" />

// Prompt Blame — `git blame`, but the answer is the prompt.
//
// When an agent wrote the code, "who wrote this line?" is always "the agent".
// The useful question is *why*: which request of yours produced it, what the
// agent said it was doing, and what else that request changed. Claude Code
// and Codex CLI already keep that record on disk, as JSONL transcripts:
//
//   ~/.claude/projects/<encoded-cwd>/<session>.jsonl   (+ <session>/subagents/)
//   ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
//
// This plugin reads those transcripts (read-only, nothing leaves the machine),
// pulls out every edit the agent made to the open file together with the user
// prompt that led to it, and matches the inserted text back onto the buffer:
//
//   * a gutter bar on every line an agent prompt wrote, one colour per prompt
//   * a ghost hint at the end of the cursor line: `◆ #3 · 2h ago · "add backoff…"`
//   * optional header lines above each block naming its prompt
//   * "Why Is This Line Here?": the full prompt, what the agent said, the
//     edit itself, the line's lineage, and the other files that prompt touched
//   * "Prompts Behind This File": every prompt that shaped the file, by share
//
// Matching is by content, newest edit first, so it survives later edits,
// reformatting and commits. Lines no transcript explains are left unmarked:
// they are yours, or older than the transcripts.

const editor = getEditor();

// ─── Types ──────────────────────────────────────────────────────────────────

type Source = "claude" | "codex";

interface Prompt {
  key: string; // unique: transcript path + "#" + n
  source: Source;
  session: string; // short session id
  n: number; // 1-based prompt number within its session
  text: string;
  ts: number; // ms since epoch, 0 if unknown
  cwd: string;
  branch: string;
  subagent: boolean; // a sub-agent's task, written by the parent agent
}

interface Edit {
  file: string; // absolute path
  ts: number;
  prompt: Prompt;
  tool: string; // Edit / Write / MultiEdit / apply_patch
  blocks: string[]; // inserted text, one per hunk
  removed: string[]; // removed text, aligned with `blocks` ("" when none)
  said: string; // the agent's last words before the edit
}

interface TranscriptIndex {
  size: number;
  edits: Edit[];
}

interface Run {
  start: number; // 0-based line, inclusive
  end: number; // inclusive
  edit: Edit;
}

interface BufferState {
  path: string;
  edits: Edit[]; // edits to this file, oldest first
  owner: (Edit | null)[]; // per line
  lineStarts: number[]; // byte offset of each line
  lineEnds: number[]; // byte offset of each line's end (before \n)
  lines: string[];
  runs: Run[];
  prompts: Prompt[]; // prompts owning at least one line, oldest first
  colorOf: Map<string, RGB>;
  numberOf: Map<string, number>; // prompt key -> file-local number
  computing: boolean;
  dirty: boolean;
  lastHintLine: number;
}

type RGB = [number, number, number];

// ─── Constants & settings ───────────────────────────────────────────────────

const NS = "prompt-blame";
const HINT_ID = "prompt-blame-hint";
const STATUS_TOKEN = "share";
const PANEL_NAME = "*Prompt Blame*";
const PANEL_MODE = "prompt-blame-panel";
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_CODEX_FILES = 300;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

// Distinct, readable on dark and light backgrounds.
const PALETTE: RGB[] = [
  [97, 175, 239], // blue
  [198, 120, 221], // violet
  [229, 192, 123], // amber
  [86, 182, 194], // teal
  [224, 108, 117], // rose
  [152, 195, 121], // green
  [209, 154, 102], // orange
  [190, 160, 255], // lavender
];
const DIM: RGB = [128, 128, 128];

editor.defineConfigBoolean("enabled", {
  default: true,
  description: "Mark lines written by an agent prompt (gutter bars and a hint on the cursor line).",
});
editor.defineConfigBoolean("headers", {
  default: false,
  description: "Show a header line naming the prompt above each block an agent wrote.",
});
editor.defineConfigBoolean("cursor_hint", {
  default: true,
  description: "Show the prompt behind the cursor line as a ghost hint at the end of the line.",
});
editor.defineConfigBoolean("status_bar_badge", {
  default: true,
  description: "Show how much of the current file agent prompts wrote (e.g. ✦ 64% · 4 prompts) in the status bar.",
});

type Cfg = { enabled?: boolean; headers?: boolean; cursor_hint?: boolean; status_bar_badge?: boolean };
function cfg(): Cfg {
  return (editor.getPluginConfig() ?? {}) as Cfg;
}

// Session toggles start from the settings and can be flipped by commands.
let enabled = cfg().enabled !== false;
let headers = cfg().headers === true;
let cursorHint = cfg().cursor_hint !== false;

const states = new Map<number, BufferState>();
const transcriptCache = new Map<string, TranscriptIndex>();

// ─── Small helpers ──────────────────────────────────────────────────────────

function utf8Len(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function clip(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, Math.max(0, max - 1)).join("") + "…";
}

function shortId(id: string): string {
  return id.replace(/^rollout-[0-9T:-]+-/, "").slice(0, 8);
}

function ago(ts: number): string {
  if (!ts) return "?";
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return editor.t("time.now");
  if (s < 3600) return editor.t("time.min", { n: String(Math.floor(s / 60)) });
  if (s < 86400) return editor.t("time.hour", { n: String(Math.floor(s / 3600)) });
  if (s < 86400 * 60) return editor.t("time.day", { n: String(Math.floor(s / 86400)) });
  return editor.t("time.month", { n: String(Math.floor(s / (86400 * 30))) });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function stamp(ts: number): string {
  if (!ts) return "?";
  const d = new Date(ts);
  const pad = (n: number) => (n < 10 ? "0" + n : String(n));
  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function sourceLabel(s: Source): string {
  return s === "claude" ? "Claude Code" : "Codex";
}

function trimKey(line: string): string {
  return line.trim();
}

// A line worth matching on its own: has some letters/digits and isn't tiny.
function distinctive(t: string): boolean {
  return t.length >= 6 && /[A-Za-z0-9]{2}/.test(t);
}

function isAbs(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

function normPath(p: string): string {
  // Collapse "/./" and "//" and resolve "..", keep it absolute.
  const parts = p.replace(/\\/g, "/").split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  const drive = /^[A-Za-z]:$/.test(out[0] ?? "");
  return drive ? out.join("/") : "/" + out.join("/");
}

function encodeProjectDir(path: string): string {
  const trimmed = path === "/" ? path : path.replace(/\/+$/, "");
  return trimmed.replace(/[^A-Za-z0-9]/g, "-");
}

// ─── Transcript parsing: Claude Code ────────────────────────────────────────

function cleanClaudePrompt(raw: string): string {
  let s = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(s);
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(s);
    s = name[1].trim() + (args && args[1].trim() ? " " + args[1].trim() : "");
  }
  if (/^<local-command-|^Caveat: The messages below/.test(s.trim())) return "";
  if (/^\[Request interrupted by user/.test(s.trim())) return "";
  return s.trim();
}

// An Edit's old/new strings carry unchanged context lines around the real
// change; strip the common leading and trailing lines so only what the agent
// actually wrote is attributed to it.
function changedPart(oldS: string, newS: string): { added: string; removed: string } {
  const a = oldS ? oldS.split("\n") : [];
  const b = newS.split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre].trim() === b[pre].trim()) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf].trim() === b[b.length - 1 - suf].trim()
  ) suf++;
  return {
    added: b.slice(pre, b.length - suf).join("\n"),
    removed: a.slice(pre, a.length - suf).join("\n"),
  };
}

const RECORD_RE = /"type":\s*"(user|assistant)"/;

function parseClaude(path: string, text: string): Edit[] {
  const edits: Edit[] = [];
  const isSub = path.includes("/subagents/");
  const base = editor.pathBasename(path).replace(/\.jsonl$/, "");
  let n = 0;
  let current: Prompt | null = null;
  let said = "";
  const orphan = (ts: number, cwd: string, branch: string): Prompt => ({
    key: path + "#0",
    source: "claude",
    session: shortId(base),
    n: 0,
    text: editor.t("prompt.unknown"),
    ts,
    cwd,
    branch,
    subagent: isSub,
  });

  for (const line of text.split("\n")) {
    if (!line || line.charCodeAt(0) !== 123 /* { */) continue;
    // Only user and assistant records matter; skip the rest unparsed.
    if (!RECORD_RE.test(line)) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = d.timestamp ? Date.parse(d.timestamp) || 0 : 0;
    const content = d.message?.content;
    if (d.type === "user") {
      // Meta records are mostly injected context (skills, caveats), but a
      // scheduled task's prompt also arrives as one: keep those, and keep the
      // first one when there is no real prompt yet.
      const scheduled = /schedul|trigger/.test(JSON.stringify(d.origin ?? ""));
      if (d.isMeta && !scheduled && current !== null) continue;
      let raw = "";
      if (typeof content === "string") raw = content;
      else if (Array.isArray(content)) {
        if (content.some((c: any) => c && c.type === "tool_result")) continue;
        raw = content
          .filter((c: any) => c && c.type === "text" && typeof c.text === "string")
          .map((c: any) => c.text)
          .join("\n");
      }
      const t = cleanClaudePrompt(raw);
      if (!t) continue;
      n++;
      current = {
        key: path + "#" + n,
        source: "claude",
        session: shortId(d.sessionId ?? base),
        n,
        text: t,
        ts,
        cwd: d.cwd ?? "",
        branch: d.gitBranch ?? "",
        subagent: isSub,
      };
      said = "";
    } else if (d.type === "assistant" && Array.isArray(content)) {
      for (const c of content) {
        if (!c) continue;
        if (c.type === "text" && typeof c.text === "string" && c.text.trim()) said = c.text.trim();
        if (c.type !== "tool_use" || !c.input) continue;
        const inp = c.input;
        const file = typeof inp.file_path === "string" ? inp.file_path : null;
        if (!file) continue;
        const blocks: string[] = [];
        const removed: string[] = [];
        const pair = (o: unknown, nw: unknown) => {
          if (typeof nw !== "string") return;
          const ch = changedPart(typeof o === "string" ? o : "", nw);
          if (!ch.added && !ch.removed) return;
          blocks.push(ch.added);
          removed.push(ch.removed);
        };
        if (c.name === "Edit") pair(inp.old_string, inp.new_string);
        else if (c.name === "Write" && typeof inp.content === "string") {
          blocks.push(inp.content);
          removed.push("");
        }
        else if (c.name === "MultiEdit" && Array.isArray(inp.edits)) {
          for (const e of inp.edits) if (e) pair(e.old_string, e.new_string);
        } else continue;
        if (!blocks.length && !removed.length) continue;
        const cwd = d.cwd ?? current?.cwd ?? "";
        const abs = isAbs(file) ? normPath(file) : normPath(editor.pathJoin(cwd || "/", file));
        edits.push({
          file: abs,
          ts,
          prompt: current ?? orphan(ts, cwd, d.gitBranch ?? ""),
          tool: c.name,
          blocks,
          removed,
          said,
        });
      }
    }
  }
  return edits;
}

// ─── Transcript parsing: Codex CLI ──────────────────────────────────────────

interface PatchFile {
  path: string;
  blocks: string[];
  removed: string[];
  kind: string;
}

function parsePatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let plus: string[] = [];
  let minus: string[] = [];
  const flush = () => {
    if (!cur) return;
    if (plus.length || minus.length) {
      cur.blocks.push(plus.join("\n"));
      cur.removed.push(minus.join("\n"));
    }
    plus = [];
    minus = [];
  };
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      flush();
      cur = { path: header[2].trim(), blocks: [], removed: [], kind: header[1] };
      files.push(cur);
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move && cur) {
      cur.path = move[1].trim();
      continue;
    }
    if (!cur || line.startsWith("*** ")) {
      flush();
      continue;
    }
    if (line.startsWith("+")) {
      plus.push(line.slice(1));
    } else if (line.startsWith("-")) {
      if (plus.length) flush();
      minus.push(line.slice(1));
    } else {
      flush();
    }
  }
  flush();
  return files.filter((f) => f.kind !== "Delete");
}

function findPatches(v: unknown, out: string[], depth = 0): void {
  if (depth > 6 || v === null || v === undefined) return;
  if (typeof v === "string") {
    if (!v.includes("*** Begin Patch")) return;
    const re = /\*\*\* Begin Patch[\s\S]*?(\*\*\* End Patch|$)/g;
    let m: RegExpExecArray | null;
    let found = false;
    while ((m = re.exec(v))) {
      out.push(m[0]);
      found = true;
      if (m[0].length === 0) break;
    }
    if (!found && v.trim().startsWith("{")) {
      try {
        findPatches(JSON.parse(v), out, depth + 1);
      } catch {
        /* not JSON */
      }
    }
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) findPatches(x, out, depth + 1);
    return;
  }
  if (typeof v === "object") {
    for (const k of Object.keys(v as object)) findPatches((v as any)[k], out, depth + 1);
  }
}

function parseCodex(path: string, text: string): Edit[] {
  const edits: Edit[] = [];
  const base = editor.pathBasename(path).replace(/\.jsonl$/, "");
  let session = shortId(base);
  let cwd = "";
  let branch = "";
  let n = 0;
  let current: Prompt | null = null;
  let said = "";
  const seen = new Set<string>();

  for (const line of text.split("\n")) {
    if (!line || line.charCodeAt(0) !== 123) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = d.timestamp ? Date.parse(d.timestamp) || 0 : 0;
    const p = d.payload ?? {};
    if (d.type === "session_meta") {
      if (typeof p.cwd === "string") cwd = p.cwd;
      if (typeof p.id === "string") session = shortId(p.id);
      if (p.git && typeof p.git.branch === "string") branch = p.git.branch;
      continue;
    }
    if (d.type === "turn_context" && typeof p.cwd === "string") {
      cwd = p.cwd;
      continue;
    }
    if (d.type === "event_msg" && p.type === "user_message" && typeof p.message === "string") {
      const t = p.message.trim();
      if (!t) continue;
      n++;
      current = { key: path + "#" + n, source: "codex", session, n, text: t, ts, cwd, branch, subagent: false };
      said = "";
      continue;
    }
    if (d.type === "response_item" && p.type === "message" && p.role === "assistant" && Array.isArray(p.content)) {
      const t = p.content
        .filter((c: any) => c && typeof c.text === "string")
        .map((c: any) => c.text)
        .join("\n")
        .trim();
      if (t) said = t;
      continue;
    }
    if (!line.includes("Begin Patch")) continue;
    if (d.type !== "response_item") continue;
    const patches: string[] = [];
    findPatches(p, patches);
    for (const patch of patches) {
      if (seen.has(patch)) continue;
      seen.add(patch);
      for (const f of parsePatch(patch)) {
        if (!f.blocks.some((b) => b)) continue;
        const abs = isAbs(f.path) ? normPath(f.path) : normPath(editor.pathJoin(cwd || "/", f.path));
        const prompt: Prompt = current ?? {
          key: path + "#0",
          source: "codex",
          session,
          n: 0,
          text: editor.t("prompt.unknown"),
          ts,
          cwd,
          branch,
          subagent: false,
        };
        edits.push({ file: abs, ts, prompt, tool: "apply_patch", blocks: f.blocks, removed: f.removed, said });
      }
    }
  }
  return edits;
}

// ─── Transcript discovery & cache ───────────────────────────────────────────

function statSize(path: string): number | null {
  const st = editor.fileStat(path) as { isFile?: boolean; size?: number } | null;
  if (!st || !st.isFile) return null;
  return typeof st.size === "number" ? st.size : 0;
}

function loadTranscript(path: string, source: Source): Edit[] {
  const size = statSize(path);
  if (size === null || size > MAX_TRANSCRIPT_BYTES) return [];
  const hit = transcriptCache.get(path);
  if (hit && hit.size === size) return hit.edits;
  const text = editor.readFile(path);
  if (text === null) return [];
  let edits: Edit[] = [];
  try {
    edits = source === "claude" ? parseClaude(path, text) : parseCodex(path, text);
  } catch (e) {
    editor.debug(`prompt-blame: could not parse ${path}: ${e}`);
  }
  transcriptCache.set(path, { size, edits });
  return edits;
}

function claudeTranscriptsFor(file: string): string[] {
  const root = editor.getEnv("CLAUDE_CONFIG_DIR") || editor.pathJoin(editor.getHomeDir(), ".claude");
  const projects = editor.pathJoin(root, "projects");
  if (!editor.fileExists(projects)) return [];
  const wanted = new Set<string>();
  let dir = editor.pathDirname(file);
  for (let i = 0; i < 64; i++) {
    wanted.add(encodeProjectDir(dir));
    const up = editor.pathDirname(dir);
    if (!up || up === dir) break;
    dir = up;
  }
  const out: string[] = [];
  for (const p of editor.readDir(projects)) {
    if (!p.is_dir || !wanted.has(p.name)) continue;
    const pdir = editor.pathJoin(projects, p.name);
    for (const e of editor.readDir(pdir)) {
      if (e.is_file && e.name.endsWith(".jsonl")) out.push(editor.pathJoin(pdir, e.name));
      if (e.is_dir) {
        const sub = editor.pathJoin(pdir, e.name, "subagents");
        for (const s of editor.readDir(sub)) {
          if (s.is_file && s.name.endsWith(".jsonl")) out.push(editor.pathJoin(sub, s.name));
        }
      }
    }
  }
  return out;
}

function codexTranscripts(): string[] {
  const root = editor.getEnv("CODEX_HOME") || editor.pathJoin(editor.getHomeDir(), ".codex");
  const sessions = editor.pathJoin(root, "sessions");
  if (!editor.fileExists(sessions)) return [];
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    const entries = editor.readDir(dir).sort((a, b) => (a.name < b.name ? 1 : -1)); // newest first
    for (const e of entries) {
      if (out.length >= MAX_CODEX_FILES) return;
      const p = editor.pathJoin(dir, e.name);
      if (e.is_dir && depth < 4) walk(p, depth + 1);
      else if (e.is_file && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(sessions, 0);
  return out;
}

function editsFor(file: string): Edit[] {
  const target = normPath(file);
  const all: Edit[] = [];
  for (const t of claudeTranscriptsFor(target)) {
    for (const e of loadTranscript(t, "claude")) if (e.file === target) all.push(e);
  }
  for (const t of codexTranscripts()) {
    for (const e of loadTranscript(t, "codex")) if (e.file === target) all.push(e);
  }
  all.sort((a, b) => a.ts - b.ts);
  return all;
}

// Every edit, in any file, made by one prompt.
function filesTouchedBy(prompt: Prompt): Map<string, number> {
  const files = new Map<string, number>();
  for (const idx of transcriptCache.values()) {
    for (const e of idx.edits) {
      if (e.prompt.key === prompt.key) files.set(e.file, (files.get(e.file) ?? 0) + 1);
    }
  }
  return files;
}

// ─── Attribution ────────────────────────────────────────────────────────────

// Match each edit's inserted text onto the buffer, newest edit first; a line
// belongs to the newest edit that contains it. Runs of matching lines are
// found greedily; a run must contain at least one distinctive line so that
// a lone `}` or `return;` is never claimed on its own.
function attribute(lines: string[], edits: Edit[]): (Edit | null)[] {
  const owner: (Edit | null)[] = new Array(lines.length).fill(null);
  const keys = lines.map(trimKey);
  const index = new Map<string, number[]>();
  keys.forEach((k, i) => {
    if (!k) return;
    const arr = index.get(k);
    if (arr) {
      if (arr.length < 64) arr.push(i);
    } else index.set(k, [i]);
  });

  for (let ei = edits.length - 1; ei >= 0; ei--) {
    const edit = edits[ei];
    for (const block of edit.blocks) {
      const b = block.split("\n").map(trimKey);
      let j = 0;
      while (j < b.length) {
        if (!b[j]) {
          j++;
          continue;
        }
        const cands = index.get(b[j]);
        if (!cands) {
          j++;
          continue;
        }
        let bestStart = -1;
        let bestLen = 0;
        let bestFree = 0;
        for (const s of cands) {
          let len = 0;
          let free = 0;
          while (j + len < b.length && s + len < keys.length && keys[s + len] === b[j + len]) {
            if (owner[s + len] === null) free++;
            len++;
          }
          // Prefer longer runs, then runs with more unclaimed lines.
          if (len > bestLen || (len === bestLen && free > bestFree)) {
            bestStart = s;
            bestLen = len;
            bestFree = free;
          }
        }
        if (bestLen === 0) {
          j++;
          continue;
        }
        let anchor = false;
        for (let k = 0; k < bestLen; k++) if (distinctive(b[j + k])) anchor = true;
        if (anchor && (bestLen >= 2 || distinctive(b[j]))) {
          for (let k = 0; k < bestLen; k++) {
            if (owner[bestStart + k] === null) owner[bestStart + k] = edit;
          }
          j += bestLen;
        } else j++;
      }
    }
  }

  // Close one- or two-line gaps of blank / trivial lines inside one prompt's block.
  for (let i = 1; i < lines.length; i++) {
    if (owner[i] !== null || owner[i - 1] === null) continue;
    let k = i;
    while (k < lines.length && k - i < 2 && owner[k] === null && !distinctive(keys[k])) k++;
    if (k < lines.length && owner[k] !== null && owner[k]!.prompt.key === owner[i - 1]!.prompt.key && k > i) {
      for (let m = i; m < k; m++) owner[m] = owner[i - 1];
    }
  }
  return owner;
}

function computeRuns(owner: (Edit | null)[]): Run[] {
  const runs: Run[] = [];
  for (let i = 0; i < owner.length; i++) {
    const e = owner[i];
    if (!e) continue;
    const last = runs[runs.length - 1];
    if (last && last.end === i - 1 && last.edit.prompt.key === e.prompt.key) last.end = i;
    else runs.push({ start: i, end: i, edit: e });
  }
  return runs;
}

// ─── Per-buffer state ───────────────────────────────────────────────────────

function bufferPath(bufferId: number): string | null {
  const info = editor.getBufferInfo(bufferId);
  if (!info || info.is_virtual) return null;
  const p = editor.getBufferPath(bufferId);
  return p ? normPath(p) : null;
}

async function refresh(bufferId: number, rescan: boolean): Promise<BufferState | null> {
  const path = bufferPath(bufferId);
  if (!path) return null;
  let st = states.get(bufferId);
  if (st && st.computing) {
    st.dirty = true;
    return st;
  }
  if (!st || st.path !== path) {
    st = {
      path,
      edits: [],
      owner: [],
      lineStarts: [],
      lineEnds: [],
      lines: [],
      runs: [],
      prompts: [],
      colorOf: new Map(),
      numberOf: new Map(),
      computing: false,
      dirty: false,
      lastHintLine: -1,
    };
    states.set(bufferId, st);
    rescan = true;
  }
  st.computing = true;
  try {
    do {
      st.dirty = false;
      if (rescan) st.edits = editsFor(path);
      rescan = false;
      const len = editor.getBufferLength(bufferId);
      if (len > MAX_BUFFER_BYTES || st.edits.length === 0) {
        st.lines = [];
        st.owner = [];
        st.lineStarts = [];
        st.lineEnds = [];
      } else {
        const text = await editor.getBufferText(bufferId);
        st.lines = text.split("\n");
        st.lineStarts = [];
        st.lineEnds = [];
        let off = 0;
        for (const l of st.lines) {
          st.lineStarts.push(off);
          const bl = utf8Len(l);
          st.lineEnds.push(off + (l.endsWith("\r") ? bl - 1 : bl));
          off += bl + 1;
        }
        st.owner = attribute(st.lines, st.edits);
      }
      st.runs = computeRuns(st.owner);
      const seen = new Map<string, Prompt>();
      for (const r of st.runs) seen.set(r.edit.prompt.key, r.edit.prompt);
      st.prompts = [...seen.values()].sort((a, b) => a.ts - b.ts);
      st.colorOf = new Map();
      st.numberOf = new Map();
      st.prompts.forEach((p, i) => {
        st!.colorOf.set(p.key, PALETTE[i % PALETTE.length]);
        st!.numberOf.set(p.key, i + 1);
      });
    } while (st.dirty);
  } finally {
    st.computing = false;
  }
  paint(bufferId);
  return st;
}

function agentLineCount(st: BufferState): number {
  let n = 0;
  for (const o of st.owner) if (o) n++;
  return n;
}

function shareText(st: BufferState): string {
  const total = st.lines.filter((l) => l.trim()).length;
  if (!st.prompts.length || total === 0) return "";
  let agent = 0;
  st.owner.forEach((o, i) => {
    if (o && st.lines[i].trim()) agent++;
  });
  const pct = Math.round((100 * agent) / total);
  return editor.t("status.badge", { pct: String(pct), n: String(st.prompts.length) });
}

// ─── Painting ───────────────────────────────────────────────────────────────

function promptLabel(st: BufferState, p: Prompt, width: number): string {
  const num = st.numberOf.get(p.key) ?? 0;
  const who = p.subagent ? editor.t("label.subagent") + " " : "";
  return `#${num} · ${ago(p.ts)} · ${who}“${clip(oneLine(p.text), width)}”`;
}

function paint(bufferId: number): void {
  const st = states.get(bufferId);
  editor.clearLineIndicators(bufferId, NS);
  editor.clearVirtualTextNamespace(bufferId, NS);
  editor.clearScrollbarMarkers(bufferId, NS);
  editor.removeVirtualText(bufferId, HINT_ID);
  if (!st) return;
  st.lastHintLine = -1;
  paintStatus(bufferId);
  if (!enabled || !st.runs.length) return;

  const byColor = new Map<string, { rgb: RGB; lines: number[] }>();
  for (const r of st.runs) {
    const rgb = st.colorOf.get(r.edit.prompt.key) ?? DIM;
    const k = rgb.join(",");
    let g = byColor.get(k);
    if (!g) byColor.set(k, (g = { rgb, lines: [] }));
    for (let i = r.start; i <= r.end; i++) g.lines.push(i);
  }
  for (const g of byColor.values()) {
    editor.setLineIndicators(bufferId, g.lines, NS, "▌", g.rgb[0], g.rgb[1], g.rgb[2], 6);
  }
  editor.setScrollbarMarkers(
    bufferId,
    NS,
    st.runs.map((r) => ({
      position: st.lineStarts[r.start],
      end: st.lineEnds[r.end],
      color: st.colorOf.get(r.edit.prompt.key) ?? DIM,
      priority: 1,
    })),
  );

  if (headers) {
    let prev = "";
    for (const r of st.runs) {
      const p = r.edit.prompt;
      // Only head a block when the prompt changes from the block above.
      if (p.key === prev && r.start > 0 && st.owner[r.start - 1] !== null) continue;
      prev = p.key;
      const rgb = st.colorOf.get(p.key) ?? DIM;
      const indent = (st.lines[r.start].match(/^\s*/) ?? [""])[0].replace(/\t/g, "    ");
      const num = `#${st.numberOf.get(p.key)}`;
      const head = `${indent}╭─ ${num} · `;
      const rest = `${ago(p.ts)} · ${sourceLabel(p.source)}${p.subagent ? " " + editor.t("label.subagent") : ""} · “${clip(oneLine(p.text), 72)}”`;
      const text = head + rest;
      const numStart = utf8Len(indent + "╭─ ");
      editor.addVirtualLine(
        bufferId,
        st.lineStarts[r.start],
        text,
        {
          fg: DIM,
          textOverlays: [
            { start: utf8Len(indent), end: numStart, fg: rgb },
            { start: numStart, end: numStart + utf8Len(num), fg: rgb, bold: true },
            { start: utf8Len(head), end: utf8Len(text), fg: rgb, italic: true },
          ],
        },
        true,
        NS,
        0,
      );
    }
  }
  if (bufferId === editor.getActiveBufferId()) paintHint(bufferId, lineAt(st, editor.getCursorPosition()));
}

// 0-based line holding byte offset `pos`.
function lineAt(st: BufferState, pos: number): number {
  let lo = 0;
  let hi = st.lineStarts.length - 1;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (st.lineStarts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function paintHint(bufferId: number, line: number): void {
  const st = states.get(bufferId);
  if (!st) return;
  if (st.lastHintLine === line) return;
  editor.removeVirtualText(bufferId, HINT_ID);
  st.lastHintLine = line;
  if (!enabled || !cursorHint) return;
  const e = st.owner[line];
  if (!e || line >= st.lineEnds.length) return;
  const rgb = st.colorOf.get(e.prompt.key) ?? DIM;
  // Keep the hint on the line: clip the prompt to the room left in the pane.
  const vp = editor.getViewport();
  const used = editor.stringWidth(st.lines[line].replace(/\t/g, "    ")) + 8; // + gutter
  const fixed = editor.stringWidth("   ◆ " + promptLabel(st, e.prompt, 0));
  const room = vp ? vp.width - used - fixed - 2 : 60;
  editor.addVirtualTextStyled(
    bufferId,
    HINT_ID,
    st.lineEnds[line],
    room < 16
      ? `   ◆ #${st.numberOf.get(e.prompt.key)} · ${ago(e.prompt.ts)}`
      : "   ◆ " + promptLabel(st, e.prompt, Math.min(72, room)),
    { fg: rgb, italic: true },
    true,
  );
}

function paintStatus(bufferId: number): void {
  const st = states.get(bufferId);
  const v = st && enabled ? shareText(st) : "";
  editor.setStatusBarValue(bufferId, STATUS_TOKEN, v);
}

// ─── Hooks ──────────────────────────────────────────────────────────────────

editor.on("after_file_open", (d) => {
  void refresh(d.buffer_id, true);
});
editor.on("buffer_activated", (d) => {
  if (d.buffer_id === panelBufferId) return;
  void refresh(d.buffer_id, true);
});
editor.on("after_file_save", (d) => {
  void refresh(d.buffer_id, true);
});
editor.on("after_file_revert", (d) => {
  void refresh(d.buffer_id, true);
});
editor.on("buffer_modified", (d) => {
  if (states.has(d.buffer_id)) void refresh(d.buffer_id, false);
});
editor.on("cursor_moved", (d) => {
  const st = states.get(d.buffer_id);
  if (st) paintHint(d.buffer_id, lineAt(st, d.new_position));
});
editor.on("buffer_closed", (d) => {
  states.delete(d.buffer_id);
});

// ─── Panel ──────────────────────────────────────────────────────────────────

let panelBufferId: number | null = null;
let panelSplitId: number | null = null;
let panelSource: number | null = null;

type Entry = TextPropertyEntry;

function heading(text: string, rgb?: RGB): Entry {
  return { text: " " + text + "\n", style: { fg: rgb ?? "syntax.keyword", bold: true } };
}
function plain(text: string, fg?: OverlayColorSpec, italic = false): Entry {
  return { text: text + "\n", style: fg ? { fg, italic } : { italic } };
}
function blank(): Entry {
  return { text: "\n" };
}

function wrap(text: string, width: number, indent: string): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    if (!para.trim()) {
      if (out.length && out[out.length - 1] !== indent) out.push(indent);
      continue;
    }
    let cur = "";
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if ((cur + " " + word).length > width && cur) {
        out.push(indent + cur);
        cur = word;
      } else cur = cur ? cur + " " + word : word;
    }
    if (cur) out.push(indent + cur);
  }
  return out;
}

function rangesText(lines: number[]): string {
  const parts: string[] = [];
  let i = 0;
  while (i < lines.length) {
    let j = i;
    while (j + 1 < lines.length && lines[j + 1] === lines[j] + 1) j++;
    parts.push(i === j ? String(lines[i] + 1) : `${lines[i] + 1}–${lines[j] + 1}`);
    i = j + 1;
  }
  return parts.join(", ");
}

function rel(path: string, cwd: string): string {
  if (cwd && path.startsWith(cwd.replace(/\/$/, "") + "/")) return path.slice(cwd.replace(/\/$/, "").length + 1);
  return path;
}

async function openPanel(entries: Entry[]): Promise<void> {
  if (panelBufferId !== null && editor.getBufferInfo(panelBufferId)) {
    editor.setVirtualBufferContent(panelBufferId, entries);
    if (panelSplitId !== null) editor.focusSplit(panelSplitId);
    return;
  }
  const res = await editor.createVirtualBufferInSplit({
    name: PANEL_NAME,
    mode: PANEL_MODE,
    readOnly: true,
    editingDisabled: true,
    showLineNumbers: false,
    direction: "vertical",
    ratio: 0.5,
    lineWrap: true,
    entries,
  });
  panelBufferId = res.bufferId;
  panelSplitId = res.splitId;
}

function closePanel(): void {
  if (panelSplitId !== null) editor.closeSplit(panelSplitId);
  if (panelBufferId !== null) editor.closeBuffer(panelBufferId, true);
  panelBufferId = null;
  panelSplitId = null;
}

function panelWidth(): number {
  const w = editor.getScreenSize().width;
  return Math.max(30, Math.min(90, Math.floor(w / 2) - 8));
}

function whyEntries(st: BufferState, line: number): Entry[] {
  const e = st.owner[line]!;
  const p = e.prompt;
  const rgb = st.colorOf.get(p.key) ?? DIM;
  const out: Entry[] = [];
  out.push(heading(editor.t("why.title", { line: String(line + 1), file: editor.pathBasename(st.path) })));
  out.push(blank());

  // The prompt.
  const meta = [
    sourceLabel(p.source),
    p.subagent ? editor.t("label.subagent") : "",
    `${stamp(p.ts)} (${ago(p.ts)})`,
    p.branch ? editor.t("why.branch", { branch: p.branch }) : "",
    editor.t("why.session", { id: p.session, n: String(p.n) }),
  ].filter(Boolean);
  out.push({
    text: ` ● #${st.numberOf.get(p.key)}  ${meta.join(" · ")}\n`,
    style: { fg: DIM },
    inlineOverlays: [{ start: 1, end: 1 + utf8Len(`● #${st.numberOf.get(p.key)}`), style: { fg: rgb, bold: true } }],
  });
  out.push(blank());
  out.push(heading(editor.t(p.subagent ? "why.task" : "why.you_asked"), rgb));
  const promptLines = wrap(p.text, panelWidth(), "   ");
  for (const l of promptLines.slice(0, 40)) out.push(plain(l, rgb));
  if (promptLines.length > 40) out.push(plain("   " + editor.t("why.more_lines", { n: String(promptLines.length - 40) }), DIM, true));

  if (e.said) {
    out.push(blank());
    out.push(heading(editor.t("why.agent_said")));
    const saidLines = wrap(e.said, panelWidth(), "   ");
    for (const l of saidLines.slice(0, 12)) out.push(plain(l, undefined, true));
    if (saidLines.length > 12) out.push(plain("   …", DIM));
  }

  // The edit that wrote this line.
  out.push(blank());
  out.push(heading(editor.t("why.the_edit", { tool: e.tool, time: stamp(e.ts) })));
  const MAX = 16;
  const lineKey = trimKey(st.lines[line]);
  let hunk = e.blocks.findIndex((b) => b.split("\n").some((l) => trimKey(l) === lineKey && lineKey !== ""));
  if (hunk < 0) hunk = Math.max(0, e.blocks.findIndex((b) => b !== ""));
  if (e.blocks.length > 1) {
    out.push(plain("   " + editor.t("why.hunk", { i: String(hunk + 1), n: String(e.blocks.length) }), DIM, true));
  }
  const diff: Entry[] = [];
  for (const l of (e.removed[hunk] ?? "") ? e.removed[hunk].split("\n") : []) {
    diff.push(plain("   - " + l, [224, 108, 117]));
  }
  for (const l of (e.blocks[hunk] ?? "").split("\n")) {
    const here = trimKey(l) === lineKey && lineKey !== "";
    diff.push({ text: "   + " + l + (here ? "   ◀" : "") + "\n", style: { fg: [152, 195, 121], bold: here } });
  }
  // Long hunks: keep a window around the marked line.
  const mark = diff.findIndex((d) => d.text.endsWith("◀\n"));
  const from = diff.length <= MAX ? 0 : Math.max(0, Math.min(diff.length - MAX, mark - Math.floor(MAX / 2)));
  if (from > 0) out.push(plain("   " + editor.t("why.more_lines", { n: String(from) }), DIM, true));
  for (const d of diff.slice(from, from + MAX)) out.push(d);
  if (diff.length > from + MAX) out.push(plain("   " + editor.t("why.more_lines", { n: String(diff.length - from - MAX) }), DIM, true));

  // This prompt's lines in this file.
  const mine: number[] = [];
  st.owner.forEach((o, i) => {
    if (o && o.prompt.key === p.key) mine.push(i);
  });
  out.push(blank());
  out.push(heading(editor.t("why.lines_here")));
  out.push(plain("   " + rangesText(mine)));

  // Lineage: every prompt whose edits put this exact line here, oldest first.
  if (lineKey) {
    const lineage: Edit[] = [];
    for (const ed of st.edits) {
      if (ed.blocks.some((b) => b.split("\n").some((l) => trimKey(l) === lineKey))) {
        if (!lineage.length || lineage[lineage.length - 1].prompt.key !== ed.prompt.key) lineage.push(ed);
      }
    }
    if (lineage.length > 1) {
      out.push(blank());
      out.push(heading(editor.t("why.lineage")));
      for (const ed of lineage) {
        const num = st.numberOf.get(ed.prompt.key);
        const c = st.colorOf.get(ed.prompt.key) ?? DIM;
        out.push(plain(`   ${num ? "#" + num : "·"}  ${stamp(ed.ts)}  “${clip(oneLine(ed.prompt.text), 60)}”`, c));
      }
    }
  }

  // Other files the same prompt touched.
  const files = filesTouchedBy(p);
  files.delete(st.path);
  out.push(blank());
  out.push(heading(editor.t("why.also_changed", { n: String(files.size) })));
  if (!files.size) out.push(plain("   " + editor.t("why.only_this_file"), DIM, true));
  for (const [f, n] of [...files.entries()].sort()) {
    out.push({
      text: `   ${rel(f, p.cwd)}  ` + editor.t("why.edits", { n: String(n) }) + "\n",
      properties: { pb_file: f },
      style: { fg: "syntax.function" },
    });
  }
  out.push(blank());
  out.push(plain(" " + editor.t("why.footer"), DIM, true));
  return out;
}

function fileEntries(st: BufferState): Entry[] {
  const out: Entry[] = [];
  out.push(heading(editor.t("file.title", { file: editor.pathBasename(st.path) })));
  const nonBlank = st.lines.filter((l) => l.trim()).length;
  const share = shareText(st);
  const sessions = new Set(st.prompts.map((p) => p.source + p.session)).size;
  out.push(plain(" " + editor.t("file.summary", { share, sessions: String(sessions), lines: String(nonBlank) }), DIM));
  out.push(blank());
  const counts = new Map<string, { lines: number; first: number }>();
  st.owner.forEach((o, i) => {
    if (!o) return;
    const c = counts.get(o.prompt.key);
    if (c) c.lines++;
    else counts.set(o.prompt.key, { lines: 1, first: i });
  });
  const maxLines = Math.max(1, ...[...counts.values()].map((c) => c.lines));
  for (const p of st.prompts) {
    const c = counts.get(p.key)!;
    const rgb = st.colorOf.get(p.key) ?? DIM;
    const num = `#${st.numberOf.get(p.key)}`;
    const bar = "█".repeat(Math.max(1, Math.round((10 * c.lines) / maxLines))).padEnd(10, " ");
    const meta = [stamp(p.ts), ago(p.ts), sourceLabel(p.source), editor.t("file.lines", { n: String(c.lines) })];
    if (p.subagent) meta.push(editor.t("label.subagent"));
    const head = ` ${bar}  ${num}  `;
    out.push({
      text: head + meta.join(" · ") + "\n",
      properties: { pb_line: c.first },
      style: { fg: DIM },
      inlineOverlays: [
        { start: 0, end: utf8Len(` ${bar}`), style: { fg: rgb } },
        { start: utf8Len(` ${bar}  `), end: utf8Len(` ${bar}  ${num}`), style: { fg: rgb, bold: true } },
      ],
    });
    out.push({
      text: " ".repeat(13) + `“${clip(oneLine(p.text), panelWidth() - 16)}”\n`,
      properties: { pb_line: c.first },
      style: { fg: rgb, italic: true },
    });
  }
  const unexplained = st.owner.filter((o, i) => !o && st.lines[i].trim()).length;
  out.push(blank());
  out.push(plain(" " + editor.t("file.unexplained", { n: String(unexplained) }), DIM, true));
  out.push(plain(" " + editor.t("file.footer"), DIM, true));
  return out;
}

// ─── Commands ───────────────────────────────────────────────────────────────

async function activeState(): Promise<{ id: number; st: BufferState } | null> {
  let id = editor.getActiveBufferId();
  if (id === panelBufferId && panelSource !== null) id = panelSource;
  const st = (states.get(id) && !states.get(id)!.computing ? states.get(id)! : await refresh(id, false)) ?? null;
  if (!st) {
    editor.setStatus(editor.t("status.no_file"));
    return null;
  }
  return { id, st };
}

registerHandler("prompt_blame_why", async () => {
  const a = await activeState();
  if (!a) return;
  const line = lineAt(a.st, editor.getCursorPosition());
  if (!a.st.edits.length) {
    editor.setStatus(editor.t("status.no_transcripts"));
    return;
  }
  if (!a.st.owner[line]) {
    editor.setStatus(editor.t("status.not_agent", { line: String(line + 1) }));
    return;
  }
  panelSource = a.id;
  await openPanel(whyEntries(a.st, line));
  // The source pane just got narrower: redraw its hint to fit.
  a.st.lastHintLine = -1;
  paintHint(a.id, line);
  editor.setStatus(editor.t("status.why", { label: promptLabel(a.st, a.st.owner[line]!.prompt, 40) }));
});

registerHandler("prompt_blame_file", async () => {
  const a = await activeState();
  if (!a) return;
  if (!a.st.prompts.length) {
    editor.setStatus(editor.t(a.st.edits.length ? "status.none_survive" : "status.no_transcripts"));
    return;
  }
  panelSource = a.id;
  await openPanel(fileEntries(a.st));
  editor.setStatus(shareText(a.st));
});

registerHandler("prompt_blame_next", async () => {
  const a = await activeState();
  if (!a) return;
  if (!a.st.runs.length) {
    editor.setStatus(editor.t("status.no_blocks"));
    return;
  }
  const cur = lineAt(a.st, editor.getCursorPosition());
  const next = a.st.runs.find((r) => r.start > cur) ?? a.st.runs[0];
  editor.setBufferCursor(a.id, a.st.lineStarts[next.start]);
  editor.setStatus(editor.t("status.jumped", { label: promptLabel(a.st, next.edit.prompt, 50) }));
});

registerHandler("prompt_blame_toggle", async () => {
  enabled = !enabled;
  for (const id of states.keys()) paint(id);
  if (enabled) await refresh(editor.getActiveBufferId(), true);
  editor.setStatus(editor.t(enabled ? "status.on" : "status.off"));
});

registerHandler("prompt_blame_headers", async () => {
  headers = !headers;
  if (headers && !enabled) enabled = true;
  for (const id of states.keys()) paint(id);
  editor.setStatus(editor.t(headers ? "status.headers_on" : "status.headers_off"));
});

registerHandler("prompt_blame_rescan", async () => {
  transcriptCache.clear();
  const st = await refresh(editor.getActiveBufferId(), true);
  if (!st) {
    editor.setStatus(editor.t("status.no_file"));
    return;
  }
  editor.setStatus(
    editor.t("status.rescanned", {
      edits: String(st.edits.length),
      transcripts: String(transcriptCache.size),
      prompts: String(st.prompts.length),
    }),
  );
});

registerHandler("prompt_blame_close", () => closePanel());

registerHandler("prompt_blame_goto", () => {
  if (panelBufferId === null) return;
  const props = editor.getTextPropertiesAtCursor(panelBufferId);
  const line = props.find((p) => typeof p.pb_line === "number");
  const file = props.find((p) => typeof p.pb_file === "string");
  const source = panelSource;
  if (line && source !== null) {
    const st = states.get(source);
    closePanel();
    editor.showBuffer(source);
    if (st) editor.setBufferCursor(source, st.lineStarts[line.pb_line as number] ?? 0);
  } else if (file) {
    closePanel();
    editor.openFile(file.pb_file as string, null, null);
  }
});

editor.registerCommand("%cmd.why", "%cmd.why_desc", "prompt_blame_why", null);
editor.registerCommand("%cmd.file", "%cmd.file_desc", "prompt_blame_file", null);
editor.registerCommand("%cmd.next", "%cmd.next_desc", "prompt_blame_next", null);
editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "prompt_blame_toggle", null);
editor.registerCommand("%cmd.headers", "%cmd.headers_desc", "prompt_blame_headers", null);
editor.registerCommand("%cmd.rescan", "%cmd.rescan_desc", "prompt_blame_rescan", null);

editor.defineMode(PANEL_MODE, [
  ["q", "prompt_blame_close"],
  ["Escape", "prompt_blame_close"],
  ["Return", "prompt_blame_goto"],
], true, false, true);

// ─── Status bar badge ───────────────────────────────────────────────────────

editor.registerStatusBarElement(STATUS_TOKEN, editor.t("statusbar.label"));
function placeBadge(): void {
  enabled = cfg().enabled !== false;
  if (cfg().status_bar_badge === false) return;
  const token = `{${editor.pluginName()}:${STATUS_TOKEN}}`;
  const bar = editor.getConfig().editor?.status_bar ?? {};
  const placed = [...(bar.left ?? []), ...(bar.right ?? [])].includes(token);
  // Runtime layer only, never config.json. The path is joined at runtime
  // because `fresh --cmd script check` reads a literal "editor" + "." + name
  // as a call on the editor API.
  const rightPath = ["editor", "status_bar", "right"].join(".");
  if (!placed) editor.setSetting(rightPath, [token, ...(bar.right ?? [])]);
  paintStatus(editor.getActiveBufferId());
}
registerHandler("prompt_blame_ready", placeBadge);
editor.on("ready", "prompt_blame_ready");
editor.on("config_changed", "prompt_blame_ready");
if ((editor.getConfig().editor?.status_bar?.right ?? []).length > 0) placeBadge();

for (const b of editor.listBuffers()) {
  if (!b.is_virtual) void refresh(b.id, true);
}
editor.debug("Prompt Blame plugin loaded");
