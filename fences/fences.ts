/// <reference path="./lib/fresh.d.ts" />
/**
 * Fences
 *
 * Draw a fence around code that agents must not touch: the hand-tuned
 * constant, the migration that already ran in production, the security check
 * you reasoned through line by line. Fences live in `.fences.json` at the
 * project root (commit it), so every teammate, editor and agent hook sees
 * the same boundaries.
 *
 *   - Fenced code is boxed in the editor: a header line with your reason, a
 *     rail in the gutter and a footer line.
 *   - Fences are anchored to their text, not their line numbers: when an agent
 *     adds code above one, the fence follows its code.
 *   - When a file changes on disk (an agent wrote it) and a fence's text is
 *     no longer there, the fence turns red, the changed lines are marked, the
 *     original lines are shown inline, and you get a status alert, even if
 *     the file is not open.
 *   - `Fences: Restore` puts the fenced text back; `Fences: Re-seal` accepts
 *     a change you made on purpose.
 *   - `Fences: Write to AGENTS.md` tells agents where the fences are, and
 *     `fence-guard.mjs` (shipped with this plugin) is a Claude Code hook that
 *     refuses edits that would break a fence before they happen.
 *
 * Nothing is generated: a fence is exactly the text the human selected.
 */
const editor = getEditor();

// ── Model ───────────────────────────────────────────────────────────────

interface Fence {
  id: string;
  /** Path relative to the project root (forward slashes). */
  file: string;
  /** 1-based inclusive line range where the fence was last seen. */
  start: number;
  end: number;
  /** Why this code is fenced, in the human's words. */
  reason: string;
  /** The exact fenced text (lines joined with "\n", no trailing newline). */
  text: string;
  /** ISO date the fence was set or last re-sealed. */
  sealed: string;
}

interface FenceStore {
  version: number;
  fences: Fence[];
}

type Status = "intact" | "moved" | "breached" | "editing" | "missing";

interface DiffOp {
  kind: "same" | "add" | "del";
  text: string;
  /** 0-based index into the current file's lines (same/add), or the index
   * of the current line the deleted line sits above (del). */
  at: number;
}

interface Resolved {
  fence: Fence;
  status: Status;
  /** Current 0-based line range [start, end) in the file. Empty when the
   * fenced text was deleted outright (start === end). */
  start: number;
  end: number;
  diff: DiffOp[];
  added: number;
  removed: number;
}

const FENCE_FILE = ".fences.json";
const DECOR_NS = "fences";
const PANEL_ID = "fences";
const PANEL_MODE = "fences-panel";
const STATUS_TOKEN = "fences";
const AGENTS_START = "<!-- fences:start";
const AGENTS_END = "<!-- fences:end -->";

type RGB = [number, number, number];
const C_FENCE: RGB = [214, 170, 84];
const C_FENCE_DIM: RGB = [150, 122, 70];
const C_OK: RGB = [120, 205, 140];
const C_MOVED: RGB = [110, 180, 255];
const C_EDIT: RGB = [235, 200, 90];
const C_BAD: RGB = [255, 95, 95];
const C_BAD_BG: RGB = [90, 24, 28];
const C_DEL_FG: RGB = [230, 130, 130];
const C_DEL_BG: RGB = [55, 20, 24];
const C_DIM: RGB = [130, 135, 150];
const C_NOTE: RGB = [225, 205, 150];

let store: FenceStore = { version: 1, fences: [] };
let panelBufferId: number | null = null;
let panelSplitId: number | null = null;
/** Last known status per fence id, to alert only on new breaches. */
const lastStatus = new Map<string, Status>();
/** Directory watch handles, by directory. */
const watches = new Map<string, number>();
const decorated = new Set<number>();

// ── Small helpers ───────────────────────────────────────────────────────

function root(): string {
  return editor.getCwd().replace(/\/+$/, "");
}

function storePath(): string {
  return editor.pathJoin(root(), FENCE_FILE);
}

function relPath(path: string): string {
  const r = root();
  if (path.startsWith(r + "/")) return path.slice(r.length + 1);
  return path;
}

function absPath(file: string): string {
  return editor.pathIsAbsolute(file) ? file : editor.pathJoin(root(), file);
}

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 1 && lines[0] === "") return [];
  return lines;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function newId(): string {
  return Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
}

function clip(s: string, w: number): string {
  if (w <= 1) return "";
  if (editor.stringWidth(s) <= w) return s;
  let out = "";
  for (const ch of s) {
    if (editor.stringWidth(out + ch) > w - 1) break;
    out += ch;
  }
  return out + "…";
}

function fenceNumber(f: Fence): number {
  return store.fences.findIndex((x) => x.id === f.id) + 1;
}

/** Width for header/footer rules: the narrowest pane showing the buffer,
 * minus its gutter, so the rules never wrap. */
function ruleWidth(bufferId: number, lineCount: number): number {
  const gutter = String(Math.max(1, lineCount)).length + 5;
  let w = 0;
  for (const sp of editor.listSplits()) {
    if (sp.bufferId === bufferId && sp.width > 0) w = w === 0 ? sp.width : Math.min(w, sp.width);
  }
  if (w === 0) w = 100;
  return Math.max(24, Math.min(110, w - gutter - 2));
}

function lineLabel(r: Resolved): string {
  if (r.end <= r.start) return `L${r.start + 1} (gone)`;
  return r.end - r.start === 1 ? `L${r.start + 1}` : `L${r.start + 1}–${r.end}`;
}

/** Width of the panel pane. */
function panelWidth(): number {
  for (const sp of editor.listSplits()) {
    if (sp.splitId === panelSplitId && sp.width > 0) return Math.max(30, sp.width - 1);
  }
  return 48;
}

// ── Persistence ─────────────────────────────────────────────────────────

function load(): void {
  const raw = editor.fileExists(storePath()) ? editor.readFile(storePath()) : null;
  if (!raw) {
    store = { version: 1, fences: [] };
    return;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<FenceStore>;
    const list = Array.isArray(parsed.fences) ? parsed.fences : [];
    store = {
      version: 1,
      fences: list.filter((f) => f && typeof f.file === "string" && typeof f.text === "string").map((f) => ({
        id: typeof f.id === "string" ? f.id : newId(),
        file: f.file,
        start: typeof f.start === "number" ? f.start : 1,
        end: typeof f.end === "number" ? f.end : 1,
        reason: typeof f.reason === "string" ? f.reason : "",
        text: f.text,
        sealed: typeof f.sealed === "string" ? f.sealed : today(),
      })),
    };
  } catch (_e) {
    editor.warn(`fences: ${FENCE_FILE} is not valid JSON; ignoring it`);
    editor.setStatus(editor.t("status.bad_store", { file: FENCE_FILE }));
  }
}

let savedJson = "";
function save(): boolean {
  const json = JSON.stringify({ version: 1, fences: store.fences }, null, 2) + "\n";
  if (json === savedJson) return true;
  if (store.fences.length === 0 && !editor.fileExists(storePath())) return true;
  savedJson = json;
  if (!editor.replaceFile(storePath(), json)) {
    editor.setStatus(editor.t("status.write_failed", { path: storePath() }));
    return false;
  }
  return true;
}

// ── Locating a fence in a file ──────────────────────────────────────────

function matchesAt(lines: string[], fl: string[], i: number): boolean {
  if (i < 0 || i + fl.length > lines.length) return false;
  for (let k = 0; k < fl.length; k++) if (lines[i + k] !== fl[k]) return false;
  return true;
}

function nearest(candidates: number[], target: number): number {
  let best = -1;
  for (const c of candidates) if (best < 0 || Math.abs(c - target) < Math.abs(best - target)) best = c;
  return best;
}

function indicesOf(lines: string[], needle: string): number[] {
  const out: number[] = [];
  if (needle.trim() === "") return out;
  for (let i = 0; i < lines.length; i++) if (lines[i] === needle) out.push(i);
  return out;
}

/** Line diff of the fenced text against a region of the file (LCS). */
function diffLines(orig: string[], cur: string[], offset: number): DiffOp[] {
  const n = orig.length;
  const m = cur.length;
  if (n * m > 250000) {
    // Too big to diff cheaply: show it as a full replacement.
    return [
      ...orig.map((t) => ({ kind: "del" as const, text: t, at: offset })),
      ...cur.map((t, j) => ({ kind: "add" as const, text: t, at: offset + j })),
    ];
  }
  const dp: number[][] = [];
  for (let i = 0; i <= n; i++) dp.push(new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = orig[i] === cur[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && orig[i] === cur[j]) {
      ops.push({ kind: "same", text: cur[j], at: offset + j });
      i++;
      j++;
    } else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) {
      ops.push({ kind: "del", text: orig[i], at: offset + j });
      i++;
    } else {
      ops.push({ kind: "add", text: cur[j], at: offset + j });
      j++;
    }
  }
  return ops;
}

function resolveIn(fence: Fence, lines: string[] | null, unsaved: boolean): Resolved {
  const base: Resolved = { fence, status: "missing", start: 0, end: 0, diff: [], added: 0, removed: 0 };
  if (lines === null) return base;
  const fl = fence.text.split("\n");
  const len = fl.length;
  const stored = fence.start - 1;
  if (matchesAt(lines, fl, stored)) {
    return { ...base, status: "intact", start: stored, end: stored + len };
  }
  // Followed: the exact text is elsewhere in the file (an agent added or
  // removed lines above it). Take the copy nearest to where it was.
  const starts = indicesOf(lines, fl[0]).filter((i) => matchesAt(lines, fl, i));
  if (fl[0].trim() === "" && starts.length === 0) {
    for (let i = 0; i + len <= lines.length; i++) if (matchesAt(lines, fl, i)) starts.push(i);
  }
  if (starts.length > 0) {
    const s = nearest(starts, stored);
    return { ...base, status: "moved", start: s, end: s + len };
  }
  // Breached: find the region the fence now covers, by its first and last
  // lines where they survive.
  const firsts = indicesOf(lines, fl[0]);
  const lasts = indicesOf(lines, fl[len - 1]);
  let a = nearest(firsts, stored);
  let b = -1;
  if (a >= 0) {
    const after = lasts.filter((x) => x >= a && x - a <= len * 3 + 20);
    if (len > 1 && after.length > 0) b = nearest(after, a + len - 1);
  } else {
    b = nearest(lasts.filter((x) => Math.abs(x - (stored + len - 1)) <= len * 3 + 20), stored + len - 1);
  }
  let start: number;
  let end: number;
  if (a >= 0 && b >= 0) {
    start = a;
    end = b + 1;
  } else if (a >= 0) {
    start = a;
    end = Math.min(lines.length, a + len);
  } else if (b >= 0) {
    start = Math.max(0, b - len + 1);
    end = b + 1;
  } else {
    // Neither end survived. Compare against what sits at the old place, but
    // only keep lines that still look like the fence; otherwise treat the
    // fenced code as deleted.
    start = Math.min(Math.max(0, stored), lines.length);
    end = Math.min(lines.length, start + len);
    const region = lines.slice(start, end);
    const keep = diffLines(fl, region, start).filter((o) => o.kind === "same").length;
    if (keep === 0) end = start;
  }
  // An end that did not survive is a guess: drop guessed blank lines at that
  // edge, which are the gap before the next block, not the agent's change.
  const inFence = new Set(fl);
  const gap = (l: string) => l.trim() === "" && !inFence.has(l);
  if (b < 0) while (end > start && gap(lines[end - 1])) end--;
  if (a < 0) while (start < end && gap(lines[start])) start++;
  const diff = diffLines(fl, lines.slice(start, end), start);
  const added = diff.filter((o) => o.kind === "add").length;
  const removed = diff.filter((o) => o.kind === "del").length;
  return { ...base, status: unsaved ? "editing" : "breached", start, end, diff, added, removed };
}

/** Fences the human changed in the editor this session. Their saved edits
 * are the owner's, not a breach: they stay amber until re-sealed or undone. */
const humanEdited = new Set<string>();

function classify(r: Resolved): Resolved {
  const id = r.fence.id;
  if (r.status === "editing") humanEdited.add(id);
  else if (r.status === "intact" || r.status === "moved") humanEdited.delete(id);
  else if (r.status === "breached" && humanEdited.has(id)) return { ...r, status: "editing" };
  return r;
}

/** Current text of a file: the open buffer when there is one, else disk. */
async function linesOf(file: string): Promise<{ lines: string[] | null; bufferId: number; unsaved: boolean }> {
  const path = absPath(file);
  const bufferId = editor.findBufferByPath(path);
  if (bufferId > 0) {
    try {
      const text = await editor.getBufferText(bufferId);
      return { lines: splitLines(text), bufferId, unsaved: editor.isBufferModified(bufferId) };
    } catch (_e) {
      // fall through to disk
    }
  }
  if (!editor.fileExists(path)) return { lines: null, bufferId, unsaved: false };
  const text = editor.readFile(path);
  return { lines: text === null ? null : splitLines(text), bufferId, unsaved: false };
}

async function resolveAll(): Promise<Resolved[]> {
  const cache = new Map<string, { lines: string[] | null; unsaved: boolean }>();
  const out: Resolved[] = [];
  for (const f of store.fences) {
    let entry = cache.get(f.file);
    if (!entry) {
      const r = await linesOf(f.file);
      entry = { lines: r.lines, unsaved: r.unsaved };
      cache.set(f.file, entry);
    }
    out.push(classify(resolveIn(f, entry.lines, entry.unsaved)));
  }
  followMoves(out);
  return out;
}

/** Persist the new position of fences that followed their code. */
function followMoves(resolved: Resolved[]): void {
  let changed = false;
  for (const r of resolved) {
    if (r.status !== "moved") continue;
    const f = r.fence;
    if (f.start !== r.start + 1 || f.end !== r.end) {
      f.start = r.start + 1;
      f.end = r.end;
      changed = true;
    }
  }
  if (changed) save();
}

// ── Decorations ─────────────────────────────────────────────────────────

function clearDecorations(bufferId: number): void {
  editor.clearNamespace(bufferId, DECOR_NS);
  editor.clearLineIndicators(bufferId, DECOR_NS);
  editor.clearScrollbarMarkers(bufferId, DECOR_NS);
  editor.clearVirtualTextNamespace(bufferId, DECOR_NS);
}

function rule(label: string, width: number, open: string): string {
  const head = `${open}─ ${label} `;
  const w = editor.stringWidth(head);
  return w >= width ? clip(head, width) : head + "─".repeat(width - w);
}

function headerText(r: Resolved): string {
  const n = fenceNumber(r.fence);
  const reason = r.fence.reason ? ` · ${r.fence.reason}` : "";
  switch (r.status) {
    case "breached":
      return editor.t("decor.breached", {
        n: String(n),
        reason,
        changes: changeSummary(r),
      });
    case "editing":
      return editor.t("decor.editing", { n: String(n), reason });
    default:
      return editor.t("decor.fence", { n: String(n), reason, since: r.fence.sealed });
  }
}

function changeSummary(r: Resolved): string {
  if (r.end <= r.start) return editor.t("change.deleted", { lines: String(r.removed) });
  return editor.t("change.summary", { added: String(r.added), removed: String(r.removed) });
}

async function decorateBuffer(bufferId: number): Promise<void> {
  if (bufferId === panelBufferId) return;
  const path = editor.getBufferPath(bufferId);
  if (!path) return;
  const file = relPath(path);
  const fences = store.fences.filter((f) => f.file === file);
  if (fences.length === 0) {
    if (decorated.has(bufferId)) clearDecorations(bufferId);
    decorated.delete(bufferId);
    updateStatusToken(bufferId, []);
    return;
  }
  let text: string;
  try {
    text = await editor.getBufferText(bufferId);
  } catch (_e) {
    return;
  }
  const lines = splitLines(text);
  const unsaved = editor.isBufferModified(bufferId);
  const starts: number[] = [];
  let off = 0;
  for (const l of lines) {
    starts.push(off);
    off += editor.utf8ByteLength(l) + 1;
  }
  const lineStart = (i: number): number => (i < starts.length ? starts[i] : off);

  clearDecorations(bufferId);
  decorated.add(bufferId);
  const resolved: Resolved[] = [];
  const markers: ScrollbarMarker[] = [];
  const W = ruleWidth(bufferId, lines.length);
  for (const f of fences) {
    const r = classify(resolveIn(f, lines, unsaved));
    resolved.push(r);
    const bad = r.status === "breached";
    const editing = r.status === "editing";
    const color: RGB = bad ? C_BAD : editing ? C_EDIT : C_FENCE;
    const glyph = bad ? "✖" : editing ? "✎" : "╫";
    const empty = r.end <= r.start;

    // Header above the first line, footer below the last.
    const anchor = lineStart(Math.min(r.start, Math.max(0, lines.length - 1)));
    const aboveFirst = !(empty && r.start >= lines.length && lines.length > 0);
    editor.addVirtualLine(
      bufferId, anchor, rule(headerText(r), W, "╭"),
      { fg: color, gutterGlyph: glyph, gutterColor: color },
      aboveFirst, DECOR_NS, 0,
    );

    // Rail in the gutter.
    const rows: number[] = [];
    for (let l = r.start; l < r.end; l++) rows.push(l);
    if (!bad && !editing) {
      editor.setLineIndicators(bufferId, rows, DECOR_NS, "┃", color[0], color[1], color[2], 40);
    } else {
      const changed = new Set(r.diff.filter((o) => o.kind === "add").map((o) => o.at));
      const kept = rows.filter((l) => !changed.has(l));
      if (kept.length > 0) editor.setLineIndicators(bufferId, kept, DECOR_NS, "┃", color[0], color[1], color[2], 40);
      const ch = [...changed];
      if (ch.length > 0) editor.setLineIndicators(bufferId, ch, DECOR_NS, "▌", C_BAD[0], C_BAD[1], C_BAD[2], 60);
      // Mark changed lines and show the original lines that are gone.
      for (const o of r.diff) {
        if (o.kind === "add" && bad) {
          const s = lineStart(o.at);
          const e = s + editor.utf8ByteLength(lines[o.at] ?? "");
          editor.addOverlay(bufferId, DECOR_NS, s, Math.max(e, s), { bg: C_BAD_BG, extendToLineEnd: true });
        }
      }
      // Deleted lines go above the current line they precede; deleted
      // lines at the very end go below the region's last line.
      const pendingByAt = new Map<number, string[]>();
      for (const o of r.diff) {
        if (o.kind !== "del") continue;
        const list = pendingByAt.get(o.at) ?? [];
        list.push(o.text);
        pendingByAt.set(o.at, list);
      }
      let prio = 1;
      for (const [at, texts] of pendingByAt) {
        const atEnd = at >= r.end;
        const anchorLine = atEnd ? Math.max(r.start, r.end - 1) : at;
        const pos = lineStart(Math.min(anchorLine, Math.max(0, lines.length - 1)));
        const above = !atEnd || r.end <= r.start;
        for (const t of texts) {
          editor.addVirtualLine(
            bufferId, pos, "- " + t,
            { fg: C_DEL_FG, bg: C_DEL_BG, gutterGlyph: "−", gutterColor: C_BAD },
            above && aboveFirst, DECOR_NS, prio++,
          );
        }
      }
    }

    // Footer below the last line (or right under the header for an empty region).
    if (!empty) {
      editor.addVirtualLine(
        bufferId, lineStart(r.end - 1), rule(bad ? editor.t("decor.footer_breached") : "", W, "╰").replace("╰─  ", "╰───"),
        { fg: bad ? C_BAD : C_FENCE_DIM },
        false, DECOR_NS, 1000,
      );
    }
    markers.push({
      position: lineStart(r.start),
      end: lineStart(Math.max(r.start, r.end - 1)) + 1,
      color: color,
      priority: bad ? 5 : 1,
    } as ScrollbarMarker);
  }
  if (markers.length > 0) editor.setScrollbarMarkers(bufferId, DECOR_NS, markers);
  updateStatusToken(bufferId, resolved);
  followMoves(resolved);
}

function updateStatusToken(bufferId: number, resolved: Resolved[]): void {
  let value = "";
  const bad = resolved.filter((r) => r.status === "breached").length;
  if (bad > 0) value = editor.t("statusbar.breached", { n: String(bad) });
  else if (resolved.length > 0) value = editor.t("statusbar.ok", { n: String(resolved.length) });
  editor.setStatusBarValue(bufferId, STATUS_TOKEN, value);
}

async function decorateAll(): Promise<void> {
  for (const b of editor.listBuffers()) {
    if (!b.path || b.id === panelBufferId) continue;
    await decorateBuffer(b.id);
  }
}

// ── Checking & alerts ───────────────────────────────────────────────────

/** Re-check every fence against disk and alert on fresh breaches. */
async function check(announce: boolean): Promise<Resolved[]> {
  const resolved = await resolveAll();
  const fresh: Resolved[] = [];
  for (const r of resolved) {
    const prev = lastStatus.get(r.fence.id);
    if (r.status === "breached" && prev !== undefined && prev !== "breached") fresh.push(r);
    lastStatus.set(r.fence.id, r.status);
  }
  if (fresh.length > 0) {
    const r = fresh[0];
    const msg = editor.t(fresh.length === 1 ? "alert.one" : "alert.many", {
      n: String(fenceNumber(r.fence)),
      where: `${r.fence.file}:${r.start + 1}`,
      reason: r.fence.reason || editor.t("alert.no_reason"),
      count: String(fresh.length),
    });
    editor.warn("fences: " + msg);
    editor.setStatus(msg);
  } else if (announce) {
    const bad = resolved.filter((r) => r.status === "breached").length;
    const missing = resolved.filter((r) => r.status === "missing").length;
    if (resolved.length === 0) editor.setStatus(editor.t("status.none"));
    else if (bad === 0 && missing === 0) editor.setStatus(editor.t("status.all_ok", { n: String(resolved.length) }));
    else editor.setStatus(editor.t("status.some_bad", { bad: String(bad), missing: String(missing), n: String(resolved.length) }));
  }
  await refreshPanel(resolved);
  await decorateAll();
  return resolved;
}

let checkQueued = false;
function queueCheck(): void {
  if (checkQueued) return;
  checkQueued = true;
  editor.delay(200).then(async () => {
    checkQueued = false;
    try {
      await check(false);
    } catch (e) {
      editor.error("fences: check failed: " + String(e));
    }
  });
}

const decorateQueued = new Set<number>();
function queueDecorate(bufferId: number): void {
  if (decorateQueued.has(bufferId)) return;
  decorateQueued.add(bufferId);
  editor.delay(150).then(async () => {
    decorateQueued.delete(bufferId);
    try {
      await decorateBuffer(bufferId);
    } catch (e) {
      editor.error("fences: decorate failed: " + String(e));
    }
  });
}

async function syncWatches(): Promise<void> {
  const dirs = new Set<string>([root()]);
  for (const f of store.fences) dirs.add(editor.pathDirname(absPath(f.file)));
  for (const [dir, handle] of watches) {
    if (!dirs.has(dir)) {
      editor.unwatchPath(handle);
      watches.delete(dir);
    }
  }
  for (const dir of dirs) {
    if (watches.has(dir) || !editor.fileExists(dir)) continue;
    try {
      watches.set(dir, await editor.watchPath(dir, false));
    } catch (_e) {
      editor.debug(`fences: could not watch ${dir}`);
    }
  }
}

// ── Panel ───────────────────────────────────────────────────────────────

const STATUS_GLYPH: Record<Status, string> = {
  intact: "╫", moved: "↕", breached: "✖", editing: "✎", missing: "?",
};
const STATUS_COLOR: Record<Status, RGB> = {
  intact: C_OK, moved: C_MOVED, breached: C_BAD, editing: C_EDIT, missing: C_BAD,
};

function panelIsOpen(): boolean {
  return panelBufferId !== null && editor.getBufferInfo(panelBufferId) !== null;
}

function buildPanel(resolved: Resolved[]): TextPropertyEntry[] {
  const W = panelWidth();
  const entries: TextPropertyEntry[] = [];
  const bad = resolved.filter((r) => r.status === "breached").length;
  entries.push({ text: " " + editor.t("panel.title") + "  ", style: { fg: C_FENCE, bold: true } });
  if (resolved.length === 0) {
    entries.push({ text: "\n\n", style: {} });
    entries.push({ text: " " + editor.t("panel.empty1") + "\n", style: { fg: C_DIM } });
    entries.push({ text: " " + editor.t("panel.empty2") + "\n", style: { fg: C_DIM } });
  } else {
    entries.push(bad > 0
      ? { text: editor.t("panel.breached", { n: String(bad) }) + "\n", style: { fg: C_BAD, bold: true } }
      : { text: editor.t("panel.all_ok", { n: String(resolved.length) }) + "\n", style: { fg: C_OK } });
    entries.push({ text: " " + "─".repeat(W - 2) + "\n", style: { fg: C_DIM } });
    // Breaches first, then the rest in file order.
    const order = [...resolved].sort((x, y) => {
      const rank = (r: Resolved) => (r.status === "breached" ? 0 : r.status === "missing" ? 1 : r.status === "editing" ? 2 : 3);
      return rank(x) - rank(y) || x.fence.file.localeCompare(y.fence.file) || x.start - y.start;
    });
    for (const r of order) {
      const props = { fence: r.fence.id };
      const n = String(fenceNumber(r.fence)).padStart(2, " ");
      const where = r.status === "missing" ? r.fence.file : `${r.fence.file}:${lineLabel(r).slice(1)}`;
      entries.push({
        text: `${n} ${STATUS_GLYPH[r.status]} `,
        properties: props,
        style: { fg: STATUS_COLOR[r.status], bold: true },
      });
      entries.push({ text: clip(where, W - 6) + "\n", properties: props, style: { fg: [220, 222, 230] } });
      if (r.fence.reason) {
        entries.push({ text: "     " + clip(r.fence.reason, W - 6) + "\n", properties: props, style: { fg: C_NOTE, italic: true } });
      }
      let detail: string;
      switch (r.status) {
        case "breached": detail = editor.t("panel.d_breached", { changes: changeSummary(r) }); break;
        case "editing": detail = editor.t("panel.d_editing"); break;
        case "moved": detail = editor.t("panel.d_moved"); break;
        case "missing": detail = editor.t("panel.d_missing"); break;
        default: detail = editor.t("panel.d_intact", { since: r.fence.sealed });
      }
      entries.push({ text: "     " + clip(detail, W - 6) + "\n", properties: props, style: { fg: r.status === "breached" ? C_BAD : C_DIM } });
    }
  }
  entries.push({ text: "\n", style: {} });
  const keys: [string, string][] = [
    ["Enter", editor.t("keys.open")], ["r", editor.t("keys.restore")], ["s", editor.t("keys.reseal")],
    ["e", editor.t("keys.reason")], ["d", editor.t("keys.remove")], ["a", editor.t("keys.agents")],
    ["g", editor.t("keys.check")], ["q", editor.t("keys.close")],
  ];
  let line = " ";
  for (const [k, label] of keys) {
    const piece = `${k} ${label}`;
    if (editor.stringWidth(line) + editor.stringWidth(piece) + 3 > W && line.trim()) {
      entries.push({ text: line + "\n", style: { fg: C_DIM } });
      line = " ";
    }
    line += (line.trim() ? " · " : "") + piece;
  }
  if (line.trim()) entries.push({ text: line + "\n", style: { fg: C_DIM } });
  return entries;
}

async function refreshPanel(resolved?: Resolved[]): Promise<void> {
  if (!panelIsOpen() || panelBufferId === null) return;
  const r = resolved ?? (await resolveAll());
  editor.setVirtualBufferContent(panelBufferId, buildPanel(r));
}

async function openPanel(): Promise<void> {
  const resolved = await resolveAll();
  for (const r of resolved) lastStatus.set(r.fence.id, r.status);
  if (panelIsOpen() && panelBufferId !== null) {
    editor.setVirtualBufferContent(panelBufferId, buildPanel(resolved));
    if (panelSplitId !== null) editor.focusSplit(panelSplitId);
    return;
  }
  const res = await editor.createVirtualBufferInSplit({
    name: "*Fences*",
    mode: PANEL_MODE,
    readOnly: true,
    entries: buildPanel(resolved),
    ratio: 0.6,
    direction: "vertical",
    panelId: PANEL_ID,
    showLineNumbers: false,
    showCursors: true,
    editingDisabled: true,
    lineWrap: false,
  });
  panelBufferId = res.bufferId;
  panelSplitId = res.splitId ?? null;
  editor.setVirtualBufferContent(panelBufferId, buildPanel(resolved));
  await decorateAll();
}

function closePanel(): void {
  if (panelBufferId !== null) editor.closeBuffer(panelBufferId);
  if (panelSplitId !== null) editor.closeSplit(panelSplitId);
  panelBufferId = null;
  panelSplitId = null;
  queueCheck();
}

function fenceAtPanelCursor(): Fence | null {
  if (panelBufferId === null) return null;
  for (const p of editor.getTextPropertiesAtCursor(panelBufferId)) {
    const id = p.fence;
    if (typeof id === "string") return store.fences.find((f) => f.id === id) ?? null;
  }
  return null;
}

function openFenceFile(f: Fence, line: number): void {
  const path = absPath(f.file);
  const other = panelIsOpen() ? editor.listSplits().find((s) => s.splitId !== panelSplitId) : undefined;
  if (other) {
    editor.openFileInSplit(other.splitId, path, line, 1);
    editor.focusSplit(other.splitId);
    editor.delay(30).then(() => {
      const id = editor.findBufferByPath(path);
      if (id > 0) editor.scrollToLineCenter(other.splitId, id, Math.max(0, line - 1));
    });
  } else {
    editor.openFile(path, line, 1);
  }
}

// ── Commands ────────────────────────────────────────────────────────────

function activeFile(): { id: number; path: string } | null {
  const id = editor.getActiveBufferId();
  if (id === panelBufferId) return null;
  const path = editor.getBufferPath(id);
  return path ? { id, path } : null;
}

/** The fence under the cursor in the active buffer, or (in the panel) the selected one. */
async function fenceHere(): Promise<{ fence: Fence; resolved: Resolved } | null> {
  if (panelBufferId !== null && editor.getActiveBufferId() === panelBufferId) {
    const f = fenceAtPanelCursor();
    if (!f) return null;
    const { lines, unsaved } = await linesOf(f.file);
    return { fence: f, resolved: resolveIn(f, lines, unsaved) };
  }
  const buf = activeFile();
  if (!buf) return null;
  const file = relPath(buf.path);
  const fences = store.fences.filter((f) => f.file === file);
  if (fences.length === 0) return null;
  const lines = splitLines(await editor.getBufferText(buf.id));
  const cur = editor.getPrimaryCursor();
  const line = cur && cur.line !== null && cur.line !== undefined ? cur.line : editor.getCursorLine();
  let best: { fence: Fence; resolved: Resolved } | null = null;
  for (const f of fences) {
    const r = resolveIn(f, lines, editor.isBufferModified(buf.id));
    const s = r.start - 1; // header line counts as "on" the fence
    const e = Math.max(r.end, r.start + 1);
    if (line >= s && line < e) {
      if (!best || r.end - r.start < best.resolved.end - best.resolved.start) best = { fence: f, resolved: r };
    }
  }
  if (!best && fences.length === 1) {
    const f = fences[0];
    best = { fence: f, resolved: resolveIn(f, lines, editor.isBufferModified(buf.id)) };
  }
  return best;
}

async function fenceSelection(): Promise<void> {
  const buf = activeFile();
  if (!buf) {
    editor.setStatus(editor.t("status.no_file"));
    return;
  }
  const file = relPath(buf.path);
  if (editor.pathIsAbsolute(file)) {
    editor.setStatus(editor.t("status.outside", { path: buf.path }));
    return;
  }
  const text = await editor.getBufferText(buf.id);
  const lines = splitLines(text);
  if (lines.length === 0) {
    editor.setStatus(editor.t("status.empty_file"));
    return;
  }
  const cur = editor.getPrimaryCursor();
  let startLine: number;
  let endLine: number;
  const sel = cur && cur.selection;
  if (sel && sel.start !== sel.end) {
    const a = Math.min(sel.start, sel.end);
    let b = Math.max(sel.start, sel.end);
    const before = await editor.getBufferText(buf.id, 0, a);
    const selected = await editor.getBufferText(buf.id, a, b);
    // A selection ending at the start of a line does not include that line.
    if (selected.endsWith("\n") && selected.length > 1) b -= 1;
    startLine = before.split("\n").length - 1;
    const body = selected.endsWith("\n") && selected.length > 1 ? selected.slice(0, -1) : selected;
    endLine = startLine + body.split("\n").length - 1;
  } else {
    const line = cur && cur.line !== null && cur.line !== undefined ? cur.line : editor.getCursorLine();
    startLine = line;
    endLine = line;
  }
  endLine = Math.min(endLine, lines.length - 1);
  // Trim blank lines at the edges: a fence anchored on a blank line is fragile.
  while (startLine < endLine && lines[startLine].trim() === "") startLine++;
  while (endLine > startLine && lines[endLine].trim() === "") endLine--;
  const fenced = lines.slice(startLine, endLine + 1).join("\n");
  if (fenced.trim() === "") {
    editor.setStatus(editor.t("status.blank"));
    return;
  }
  const overlap = store.fences.find((f) => f.file === file && !(endLine + 1 < f.start || startLine + 1 > f.end));
  if (overlap) {
    editor.setStatus(editor.t("status.overlap", { n: String(fenceNumber(overlap)) }));
    return;
  }
  const where = `${file}:${startLine + 1}-${endLine + 1}`;
  const reason = await editor.prompt(editor.t("prompt.reason", { where }), "");
  if (reason === null) {
    editor.setStatus(editor.t("status.cancelled"));
    return;
  }
  const fence: Fence = {
    id: newId(), file, start: startLine + 1, end: endLine + 1,
    reason: reason.trim(), text: fenced, sealed: today(),
  };
  store.fences.push(fence);
  if (!save()) return;
  lastStatus.set(fence.id, "intact");
  await syncWatches();
  await decorateBuffer(buf.id);
  await refreshPanel();
  const unsavedNote = editor.isBufferModified(buf.id) ? " " + editor.t("status.unsaved_note") : "";
  editor.setStatus(editor.t("status.fenced", { n: String(fenceNumber(fence)), where }) + unsavedNote);
}

async function removeFence(): Promise<void> {
  const here = await fenceHere();
  if (!here) {
    editor.setStatus(editor.t("status.no_fence"));
    return;
  }
  const n = fenceNumber(here.fence);
  store.fences = store.fences.filter((f) => f !== here.fence);
  lastStatus.delete(here.fence.id);
  save();
  await syncWatches();
  await decorateAll();
  await refreshPanel();
  editor.setStatus(editor.t("status.removed", { n: String(n), file: here.fence.file }));
}

async function resealFence(): Promise<void> {
  const here = await fenceHere();
  if (!here) {
    editor.setStatus(editor.t("status.no_fence"));
    return;
  }
  const r = here.resolved;
  if (r.status === "missing") {
    editor.setStatus(editor.t("status.missing", { file: here.fence.file }));
    return;
  }
  if (r.end <= r.start) {
    editor.setStatus(editor.t("status.reseal_empty"));
    return;
  }
  const { lines } = await linesOf(here.fence.file);
  if (!lines) return;
  const f = here.fence;
  f.text = lines.slice(r.start, r.end).join("\n");
  f.start = r.start + 1;
  f.end = r.end;
  f.sealed = today();
  lastStatus.set(f.id, "intact");
  humanEdited.delete(f.id);
  save();
  await decorateAll();
  await refreshPanel();
  editor.setStatus(editor.t("status.resealed", { n: String(fenceNumber(f)), where: `${f.file}:${f.start}-${f.end}` }));
}

async function restoreFence(): Promise<void> {
  const here = await fenceHere();
  if (!here) {
    editor.setStatus(editor.t("status.no_fence"));
    return;
  }
  const f = here.fence;
  const r = here.resolved;
  if (r.status === "intact" || r.status === "moved") {
    editor.setStatus(editor.t("status.already_intact", { n: String(fenceNumber(f)) }));
    return;
  }
  if (r.status === "missing") {
    editor.setStatus(editor.t("status.missing", { file: f.file }));
    return;
  }
  const path = absPath(f.file);
  let bufferId = editor.findBufferByPath(path);
  if (bufferId <= 0) {
    openFenceFile(f, r.start + 1);
    for (let i = 0; i < 20 && bufferId <= 0; i++) {
      await editor.delay(25);
      bufferId = editor.findBufferByPath(path);
    }
    if (bufferId <= 0) return;
  }
  const text = await editor.getBufferText(bufferId);
  const lines = splitLines(text);
  // Re-resolve against the buffer we are about to edit.
  const cur = resolveIn(f, lines, editor.isBufferModified(bufferId));
  let off = 0;
  const starts: number[] = [];
  for (const l of lines) {
    starts.push(off);
    off += editor.utf8ByteLength(l) + 1;
  }
  const total = editor.utf8ByteLength(text);
  let ok: boolean;
  if (cur.end <= cur.start) {
    const at = cur.start < starts.length ? starts[cur.start] : total;
    const needsLead = at === total && total > 0 && !text.endsWith("\n");
    ok = editor.insertText(bufferId, at, (needsLead ? "\n" : "") + f.text + (at === total ? "" : "\n"));
  } else {
    const s = starts[cur.start];
    const e = starts[cur.end - 1] + editor.utf8ByteLength(lines[cur.end - 1]);
    ok = await editor.replaceRange(bufferId, s, e, f.text);
  }
  if (!ok) {
    editor.setStatus(editor.t("status.restore_failed"));
    return;
  }
  f.start = cur.start + 1;
  f.end = cur.start + f.text.split("\n").length;
  save();
  await decorateBuffer(bufferId);
  await refreshPanel();
  editor.setStatus(editor.t("status.restored", { n: String(fenceNumber(f)) }));
}

async function editReason(): Promise<void> {
  const here = await fenceHere();
  if (!here) {
    editor.setStatus(editor.t("status.no_fence"));
    return;
  }
  const f = here.fence;
  const value = await editor.prompt(editor.t("prompt.reason", { where: `${f.file}:${f.start}-${f.end}` }), f.reason);
  if (value === null) return;
  f.reason = value.trim();
  save();
  await decorateAll();
  await refreshPanel();
}

async function nextBreach(): Promise<void> {
  const resolved = await resolveAll();
  const bad = resolved.filter((r) => r.status === "breached" || r.status === "editing");
  if (bad.length === 0) {
    editor.setStatus(editor.t(resolved.length ? "status.all_ok" : "status.none", { n: String(resolved.length) }));
    return;
  }
  const active = activeFile();
  const curFile = active ? relPath(active.path) : "";
  const line = editor.getCursorLine();
  bad.sort((x, y) => x.fence.file.localeCompare(y.fence.file) || x.start - y.start);
  const next = bad.find((r) => r.fence.file > curFile || (r.fence.file === curFile && r.start > line)) ?? bad[0];
  openFenceFile(next.fence, next.start + 1);
  editor.setStatus(editor.t("status.at_breach", {
    n: String(fenceNumber(next.fence)), i: String(bad.indexOf(next) + 1), count: String(bad.length),
  }));
}

// ── AGENTS.md & hook ────────────────────────────────────────────────────

function agentsBlock(resolved: Resolved[]): string {
  const out: string[] = [];
  out.push(`${AGENTS_START} (managed by the Fresh "fences" plugin; update with "Fences: Write to AGENTS.md") -->`);
  out.push("## Fenced code: do not modify");
  out.push("");
  out.push("A human has fenced the regions below. Do not edit, move, reformat or delete them,");
  out.push("even to fix a bug or a lint warning. If your task seems to need a change inside a");
  out.push(`fence, stop and ask. The exact fenced text is in \`${FENCE_FILE}\`.`);
  out.push("");
  for (const r of resolved) {
    const f = r.fence;
    const first = f.text.split("\n").find((l) => l.trim() !== "") ?? "";
    const lines = f.start === f.end ? `line ${f.start}` : `lines ${f.start}–${f.end}`;
    const reason = f.reason ? ` — ${f.reason}` : "";
    out.push(`- \`${f.file}\` ${lines}${reason} (starts with \`${clip(first.trim().replace(/`/g, "'"), 60)}\`)`);
  }
  out.push(AGENTS_END);
  return out.join("\n");
}

async function writeAgents(): Promise<void> {
  const resolved = await resolveAll();
  if (resolved.length === 0) {
    editor.setStatus(editor.t("status.none"));
    return;
  }
  const defaultTarget = ["AGENTS.md", "CLAUDE.md"].map((n) => editor.pathJoin(root(), n)).find((p) => editor.fileExists(p))
    ?? editor.pathJoin(root(), "AGENTS.md");
  const target = await editor.prompt(editor.t("prompt.agents"), defaultTarget);
  if (target === null || target.trim() === "") {
    editor.setStatus(editor.t("status.cancelled"));
    return;
  }
  const path = absPath(target.trim());
  const block = agentsBlock(resolved);
  const bufferId = editor.findBufferByPath(path);
  let existing = "";
  if (bufferId > 0) existing = await editor.getBufferText(bufferId);
  else if (editor.fileExists(path)) existing = editor.readFile(path) ?? "";
  const s = existing.indexOf(AGENTS_START);
  const e = existing.indexOf(AGENTS_END);
  let next: string;
  if (s >= 0 && e > s) {
    next = existing.slice(0, s) + block + existing.slice(e + AGENTS_END.length);
  } else {
    const sep = existing === "" ? "" : existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    next = existing + sep + block + "\n";
  }
  if (bufferId > 0) {
    const ok = await editor.replaceRange(bufferId, 0, editor.utf8ByteLength(existing), next);
    if (!ok) {
      editor.setStatus(editor.t("status.write_failed", { path }));
      return;
    }
    editor.setStatus(editor.t("status.agents_buffer", { path: relPath(path), n: String(resolved.length) }));
    return;
  }
  if (!(editor.fileExists(path) ? editor.replaceFile(path, next) : editor.writeFile(path, next))) {
    editor.setStatus(editor.t("status.write_failed", { path }));
    return;
  }
  editor.setStatus(editor.t("status.agents", { path: relPath(path), n: String(resolved.length) }));
}

function copyHook(): void {
  const script = editor.pathJoin(editor.getPluginDir(), "fence-guard.mjs");
  const config = {
    hooks: {
      PreToolUse: [
        {
          matcher: "Edit|MultiEdit|Write",
          hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }],
        },
      ],
    },
  };
  editor.setClipboard(JSON.stringify(config, null, 2));
  editor.setStatus(editor.t("status.hook_copied"));
}

// ── Wiring ──────────────────────────────────────────────────────────────

function safe<A extends unknown[]>(fn: (...args: A) => Promise<void> | void): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await fn(...args);
    } catch (e) {
      editor.error("fences: " + String(e));
      editor.setStatus(editor.t("status.error", { error: String(e) }));
    }
  };
}

registerHandler("fences_fence", safe(fenceSelection));
registerHandler("fences_remove", safe(removeFence));
registerHandler("fences_restore", safe(restoreFence));
registerHandler("fences_reseal", safe(resealFence));
registerHandler("fences_reason", safe(editReason));
registerHandler("fences_next", safe(nextBreach));
registerHandler("fences_check", safe(async () => { await check(true); }));
registerHandler("fences_agents", safe(writeAgents));
registerHandler("fences_hook", safe(copyHook));
registerHandler("fences_panel", safe(async () => {
  if (panelIsOpen() && editor.getActiveBufferId() === panelBufferId) closePanel();
  else await openPanel();
}));
registerHandler("fences_panel_open", safe(async () => {
  const f = fenceAtPanelCursor();
  if (!f) return;
  const { lines, unsaved } = await linesOf(f.file);
  if (lines === null) {
    editor.setStatus(editor.t("status.missing", { file: f.file }));
    return;
  }
  const r = resolveIn(f, lines, unsaved);
  openFenceFile(f, r.start + 1);
}));
registerHandler("fences_panel_close", safe(closePanel));

editor.defineMode(PANEL_MODE, [
  ["Return", "fences_panel_open"],
  ["r", "fences_restore"],
  ["s", "fences_reseal"],
  ["e", "fences_reason"],
  ["d", "fences_remove"],
  ["Delete", "fences_remove"],
  ["a", "fences_agents"],
  ["g", "fences_check"],
  ["q", "fences_panel_close"],
  ["Escape", "fences_panel_close"],
], true);

editor.registerCommand("%cmd.fence", "%cmd.fence_desc", "fences_fence");
editor.registerCommand("%cmd.panel", "%cmd.panel_desc", "fences_panel");
editor.registerCommand("%cmd.check", "%cmd.check_desc", "fences_check");
editor.registerCommand("%cmd.next", "%cmd.next_desc", "fences_next");
editor.registerCommand("%cmd.restore", "%cmd.restore_desc", "fences_restore");
editor.registerCommand("%cmd.reseal", "%cmd.reseal_desc", "fences_reseal");
editor.registerCommand("%cmd.reason", "%cmd.reason_desc", "fences_reason");
editor.registerCommand("%cmd.remove", "%cmd.remove_desc", "fences_remove");
editor.registerCommand("%cmd.agents", "%cmd.agents_desc", "fences_agents");
editor.registerCommand("%cmd.hook", "%cmd.hook_desc", "fences_hook");

editor.registerStatusBarElement(STATUS_TOKEN, editor.t("statusbar.label"));

registerHandler("fences_on_activated", (d: { buffer_id: number }) => {
  if (d && d.buffer_id !== panelBufferId) queueDecorate(d.buffer_id);
});
registerHandler("fences_on_modified", (d: { buffer_id: number }) => {
  if (!d || d.buffer_id === panelBufferId || store.fences.length === 0) return;
  const path = editor.getBufferPath(d.buffer_id);
  if (path && store.fences.some((f) => f.file === relPath(path))) queueDecorate(d.buffer_id);
});
registerHandler("fences_on_disk", () => {
  if (store.fences.length > 0) queueCheck();
});
// A save comes from the human at the keyboard; agents write to disk behind
// the editor's back (seen as a revert or a path change). So a fence that a
// save breaks is the owner's edit, not a breach.
registerHandler("fences_on_save", async (d: { path: string; buffer_id: number }) => {
  if (!d || !d.path || store.fences.length === 0) return;
  const file = relPath(d.path);
  const mine = store.fences.filter((f) => f.file === file);
  if (mine.length > 0) {
    const lines = splitLines(await editor.getBufferText(d.buffer_id));
    for (const f of mine) {
      const st = resolveIn(f, lines, false).status;
      if (st === "breached") humanEdited.add(f.id);
    }
  }
  queueCheck();
});
registerHandler("fences_on_path", (d: { path: string; kind: string }) => {
  if (!d || !d.path) return;
  if (d.path === storePath()) {
    // Ignore our own writes; reload when someone else (git, a teammate's
    // pull, a hand edit) changed the file.
    const raw = editor.fileExists(d.path) ? editor.readFile(d.path) : null;
    if (raw === savedJson) return;
    const before = JSON.stringify(store.fences);
    load();
    savedJson = raw ?? "";
    if (JSON.stringify(store.fences) !== before) {
      syncWatches();
      queueCheck();
    }
    return;
  }
  const file = relPath(d.path);
  if (store.fences.some((f) => f.file === file)) queueCheck();
});
registerHandler("fences_on_closed", (d: { buffer_id: number }) => {
  if (d && d.buffer_id === panelBufferId) {
    panelBufferId = null;
    panelSplitId = null;
  }
  if (d) decorated.delete(d.buffer_id);
});

editor.on("buffer_activated", "fences_on_activated");
editor.on("after_file_open", "fences_on_activated");
editor.on("buffer_modified", "fences_on_modified");
editor.on("after_file_save", "fences_on_save");
editor.on("after_file_revert", "fences_on_disk");
editor.on("path_changed", "fences_on_path");
editor.on("buffer_closed", "fences_on_closed");
registerHandler("fences_on_resize", () => {
  if (store.fences.length > 0) queueCheck();
});
editor.on("resize", "fences_on_resize");

load();
savedJson = JSON.stringify({ version: 1, fences: store.fences }, null, 2) + "\n";
syncWatches();
if (store.fences.length > 0) {
  // Seed statuses quietly so only breaches that happen from now on alert,
  // then report what is already broken.
  resolveAll().then(async (resolved) => {
    for (const r of resolved) lastStatus.set(r.fence.id, r.status);
    const bad = resolved.filter((r) => r.status === "breached").length;
    if (bad > 0) editor.setStatus(editor.t("status.startup_bad", { bad: String(bad), n: String(resolved.length) }));
    await decorateAll();
  });
}
editor.debug(`fences: loaded ${store.fences.length} fence(s) from ${storePath()}`);
