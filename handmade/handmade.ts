/// <reference path="./lib/fresh.d.ts" />

// Handmade — an authorship ledger for your writing.
//
// Every byte in a buffer is attributed to how it got there:
//   typed     keystroke by keystroke, by you
//   pasted    a block that arrived in one go (paste, completion, a plugin)
//   agent     changed on disk by another program while the file was open
//             or closed (an AI agent, a script, git)
//   rewritten undo/redo, replace-all, multi-cursor edits, the formatter
//   original  text that was already there before the ledger started
//
// The ledger is kept per file and saved with the file (in Fresh's plugin
// state, never in your project), so the gutter, X-ray highlights and the
// report survive restarts. Nothing is generated and nothing leaves the
// machine: the plugin only watches how text arrives.

const editor = getEditor();

type Kind = "T" | "P" | "X" | "E" | "O";
type Seg = { k: Kind; n: number }; // n = bytes

interface Stats {
  keys: number; // typed insert events
  pastes: number; // pasted insert events
  externals: number; // reloads that changed text
  activeMs: number; // time spent typing (gaps under IDLE_MS)
  lastKeyAt: number;
  days: Record<string, number>; // yyyy-mm-dd -> typed bytes
  firstSeen: number;
}

interface Ledger {
  ready: boolean;
  path: string;
  text: string; // shadow copy of the buffer, kept in sync with events
  segs: Seg[];
  stats: Stats;
  version: number; // bumped by every edit event
  lastEventAt: number;
  lastDraftAt: number;
}

const KINDS: Kind[] = ["T", "P", "X", "E", "O"];
const COLOR: Record<Kind, [number, number, number]> = {
  T: [120, 205, 140],
  P: [235, 175, 65],
  X: [180, 135, 250],
  E: [110, 160, 215],
  O: [125, 125, 135],
};
const XRAY_BG: Record<Kind, [number, number, number] | null> = {
  T: null,
  P: [92, 66, 18],
  X: [70, 42, 110],
  E: [32, 52, 82],
  O: null,
};
const NS_GUTTER = "handmade";
const NS_XRAY = "handmade-xray";
const STATE_NS = "handmade";
const STATUS_TOKEN = "share";
const PANEL_MODE = "handmade-report";
const PANEL_NAME = "*Handmade*";
const IDLE_MS = 60_000;
const SETTLE_MS = 120;
const MAX_TRACK_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;

const ledgers = new Map<number, Ledger>();
let xray = false;
let gutter = true;
let panelBufferId: number | null = null;
let panelSplitId: number | null = null;
let panelSource: number | null = null;
let settleTimer: number | null = null;

// ─── Small helpers ──────────────────────────────────────────────────────────

const blen = (s: string): number => editor.utf8ByteLength(s);

/** FNV-1a over UTF-16 code units, as 8 hex digits. Not cryptographic —
 *  just a fingerprint that tells "same text" from "changed text". */
function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function newStats(): Stats {
  return { keys: 0, pastes: 0, externals: 0, activeMs: 0, lastKeyAt: 0, days: {}, firstSeen: Date.now() };
}

/** Char index of a byte offset in `s` (clamped). */
function charIndexOfByte(s: string, byte: number): number {
  if (byte <= 0) return 0;
  let b = 0;
  let i = 0;
  while (i < s.length && b < byte) {
    const c = s.charCodeAt(i);
    if (c < 0x80) b += 1;
    else if (c < 0x800) b += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      b += 4;
      i++;
    } else b += 3;
    i++;
  }
  return i;
}

// ─── Segment list (run-length attribution, in bytes) ────────────────────────

function total(segs: Seg[]): number {
  let n = 0;
  for (const s of segs) n += s.n;
  return n;
}

function normalize(segs: Seg[]): Seg[] {
  const out: Seg[] = [];
  for (const s of segs) {
    if (s.n <= 0) continue;
    const last = out[out.length - 1];
    if (last && last.k === s.k) last.n += s.n;
    else out.push({ k: s.k, n: s.n });
  }
  return out;
}

/** Split so that a segment boundary falls exactly at `pos`; returns index of
 *  the first segment starting at or after `pos`. */
function splitAt(segs: Seg[], pos: number): number {
  let at = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (pos === at) return i;
    if (pos < at + s.n) {
      const left = pos - at;
      segs.splice(i, 1, { k: s.k, n: left }, { k: s.k, n: s.n - left });
      return i + 1;
    }
    at += s.n;
  }
  return segs.length;
}

function segInsert(segs: Seg[], pos: number, n: number, k: Kind): Seg[] {
  if (n <= 0) return segs;
  const i = splitAt(segs, Math.min(pos, total(segs)));
  segs.splice(i, 0, { k, n });
  return normalize(segs);
}

function segDelete(segs: Seg[], start: number, end: number): Seg[] {
  if (end <= start) return segs;
  const t = total(segs);
  end = Math.min(end, t);
  if (start >= end) return segs;
  // Split at the start first: splitting there afterwards would shift `j`.
  const i = splitAt(segs, start);
  const j = splitAt(segs, end);
  segs.splice(i, j - i);
  return normalize(segs);
}

/** Bytes per kind. */
function tally(segs: Seg[]): Record<Kind, number> {
  const out: Record<Kind, number> = { T: 0, P: 0, X: 0, E: 0, O: 0 };
  for (const s of segs) out[s.k] += s.n;
  return out;
}

// ─── Reconciling text that changed without per-edit events ──────────────────

function lineStarts(text: string): { chars: number[]; bytes: number[] } {
  const chars = [0];
  const bytes = [0];
  let b = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) b += 1;
    else if (c < 0x800) b += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      b += 4;
      i++;
    } else b += 3;
    if (c === 10) {
      chars.push(i + 1);
      bytes.push(b);
    }
  }
  chars.push(text.length);
  bytes.push(b);
  return { chars, bytes };
}

/** Re-attribute `segs` (which describe `oldText`) to `newText`: unchanged
 *  text keeps its attribution, changed text becomes `kind`. Line diff first,
 *  then a common prefix/suffix inside each hunk so a one-word undo doesn't
 *  repaint the whole line. */
function reconcile(oldText: string, newText: string, segs: Seg[], kind: Kind): Seg[] {
  if (oldText === newText) return segs;
  const hunks = editor.computeLineDiff(oldText, newText);
  const o = lineStarts(oldText);
  const n = lineStarts(newText);
  const lastIdx = (ls: { chars: number[] }) => ls.chars.length - 1;
  const at = (ls: { chars: number[]; bytes: number[] }, line: number) => {
    const i = Math.min(line, lastIdx(ls));
    return { c: ls.chars[i], b: ls.bytes[i] };
  };
  for (let h = hunks.length - 1; h >= 0; h--) {
    const hk = hunks[h];
    const oa = at(o, hk.oldStart);
    const ob = at(o, hk.oldStart + hk.oldCount);
    const na = at(n, hk.newStart);
    const nb = at(n, hk.newStart + hk.newCount);
    const oldChunk = oldText.slice(oa.c, ob.c);
    const newChunk = newText.slice(na.c, nb.c);
    let p = 0;
    const maxP = Math.min(oldChunk.length, newChunk.length);
    while (p < maxP && oldChunk.charCodeAt(p) === newChunk.charCodeAt(p)) p++;
    let s = 0;
    while (
      s < maxP - p &&
      oldChunk.charCodeAt(oldChunk.length - 1 - s) === newChunk.charCodeAt(newChunk.length - 1 - s)
    ) s++;
    const preB = blen(oldChunk.slice(0, p));
    const delB = blen(oldChunk.slice(p, oldChunk.length - s));
    const insB = blen(newChunk.slice(p, newChunk.length - s));
    const start = oa.b + preB;
    segs = segDelete(segs, start, start + delB);
    segs = segInsert(segs, start, insB, kind);
  }
  return segs;
}

// ─── Persistence ────────────────────────────────────────────────────────────

function stateKey(path: string): string {
  return "f" + fnv(path) + fnv(path.split("").reverse().join(""));
}

function encodeSegs(segs: Seg[]): string {
  return segs.map((s) => s.k + s.n.toString(36)).join(",");
}

function decodeSegs(str: string): Seg[] {
  if (!str) return [];
  return str.split(",").map((x) => ({ k: x[0] as Kind, n: parseInt(x.slice(1), 36) }));
}

/** Persist the ledger. `draft` records track unsaved edits (so a restart
 *  that restores unsaved changes keeps their attribution); the plain
 *  record matches the file as last saved. */
function save(l: Ledger, draft = false): void {
  if (!l.ready || !l.path) return;
  const text = l.text;
  const record = {
    v: 1,
    path: l.path,
    hash: fnv(text),
    len: blen(text),
    segs: encodeSegs(l.segs),
    stats: l.stats,
    snapshot: blen(text) <= MAX_SNAPSHOT_BYTES ? text : null,
    savedAt: Date.now(),
  };
  editor.stateSet(STATE_NS, stateKey(l.path) + (draft ? "d" : ""), JSON.stringify(record));
  if (draft) l.lastDraftAt = Date.now();
  else editor.stateDelete(STATE_NS, stateKey(l.path) + "d");
}

/** A record (draft or saved) that describes exactly `text`. */
function loadExact(path: string, suffix: string, text: string): { segs: Seg[]; stats: Stats } | null {
  const raw = editor.stateGet(STATE_NS, stateKey(path) + suffix);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw) as Record1;
    const segs = decodeSegs(rec.segs);
    if (rec.hash !== fnv(text) || total(segs) !== blen(text)) return null;
    return { segs, stats: { ...newStats(), ...(rec.stats ?? {}) } };
  } catch {
    return null;
  }
}

interface Record1 {
  v: number;
  hash: string;
  len: number;
  segs: string;
  stats: Stats;
  snapshot: string | null;
}

function load(path: string, text: string): { segs: Seg[]; stats: Stats; changedOutside: boolean } | null {
  const draft = loadExact(path, "d", text);
  if (draft) return { ...draft, changedOutside: false };
  const raw = editor.stateGet(STATE_NS, stateKey(path));
  if (!raw) return null;
  let rec: Record1;
  try {
    rec = JSON.parse(raw) as Record1;
  } catch {
    return null;
  }
  const stats = { ...newStats(), ...(rec.stats ?? {}) };
  let segs = decodeSegs(rec.segs);
  if (rec.hash === fnv(text) && total(segs) === blen(text)) {
    return { segs, stats, changedOutside: false };
  }
  // The file changed while Fresh wasn't looking. With a snapshot we can tell
  // exactly which parts; without one, nothing is attributable any more.
  if (rec.snapshot !== null && rec.snapshot !== undefined && total(segs) === blen(rec.snapshot)) {
    segs = reconcile(rec.snapshot, text, segs, "X");
    stats.externals++;
    return { segs, stats, changedOutside: true };
  }
  return null;
}

// ─── Tracking ───────────────────────────────────────────────────────────────

function trackable(bufferId: number): boolean {
  if (bufferId === panelBufferId) return false;
  const info = editor.getBufferInfo(bufferId);
  if (!info || info.is_virtual) return false;
  return true;
}

async function ensure(bufferId: number): Promise<Ledger | null> {
  const existing = ledgers.get(bufferId);
  if (existing) return existing;
  if (!trackable(bufferId)) return null;
  const info = editor.getBufferInfo(bufferId);
  const path = info?.path ?? "";
  const l: Ledger = {
    ready: false,
    path,
    text: "",
    segs: [],
    stats: newStats(),
    version: 0,
    lastEventAt: 0,
    lastDraftAt: 0,
  };
  ledgers.set(bufferId, l);
  const text = await editor.getBufferText(bufferId);
  if (blen(text) > MAX_TRACK_BYTES) {
    ledgers.delete(bufferId);
    editor.setStatus(editor.t("status.too_big"));
    return null;
  }
  l.text = text;
  const restored = path ? load(path, text) : null;
  if (restored) {
    l.segs = restored.segs;
    l.stats = restored.stats;
    if (restored.changedOutside) {
      const x = tally(l.segs).X;
      if (x > 0) editor.setStatus(editor.t("status.changed_outside", { n: String(x) }));
    }
  } else {
    l.segs = normalize([{ k: "O", n: blen(text) }]);
  }
  l.ready = true;
  // Record what we just worked out, so the outside change is counted once.
  if (restored?.changedOutside && !editor.isBufferModified(bufferId)) save(l);
  paint(bufferId);
  return l;
}

/** Is a single insert something a person typed? One character, Enter with
 *  auto-indent, an auto-closed pair, or an indent are all "typing". */
const PAIRS = new Set(["()", "[]", "{}", '""', "''", "``", "<>", "**", "__", "“”", "‘’"]);
function looksTyped(text: string): boolean {
  if ([...text].length === 1) return true;
  if (/^\r?\n[ \t]*$/.test(text)) return true;
  if (/^[ \t]{1,8}$/.test(text)) return true;
  return PAIRS.has(text);
}

editor.on("after_insert", (d) => {
  const l = ledgers.get(d.buffer_id);
  if (!l) {
    void ensure(d.buffer_id);
    return;
  }
  if (!l.ready) return;
  const now = Date.now();
  const kind: Kind = looksTyped(d.text) ? "T" : "P";
  const n = blen(d.text);
  l.segs = segInsert(l.segs, d.position, n, kind);
  const ci = charIndexOfByte(l.text, d.position);
  l.text = l.text.slice(0, ci) + d.text + l.text.slice(ci);
  if (kind === "T") {
    l.stats.keys++;
    const gap = now - l.stats.lastKeyAt;
    if (gap > 0 && gap < IDLE_MS) l.stats.activeMs += gap;
    l.stats.lastKeyAt = now;
    const day = today();
    l.stats.days[day] = (l.stats.days[day] ?? 0) + n;
  } else {
    l.stats.pastes++;
  }
  touched(d.buffer_id, l);
});

editor.on("after_delete", (d) => {
  const l = ledgers.get(d.buffer_id);
  if (!l || !l.ready) return;
  l.segs = segDelete(l.segs, d.start, d.end);
  const a = charIndexOfByte(l.text, d.start);
  const b = charIndexOfByte(l.text, d.end);
  l.text = l.text.slice(0, a) + l.text.slice(b);
  touched(d.buffer_id, l);
});

editor.on("buffer_modified", (d) => {
  const l = ledgers.get(d.buffer_id);
  if (!l) {
    void ensure(d.buffer_id);
    return;
  }
  touched(d.buffer_id, l, false);
});

const dirty = new Set<number>();

function touched(bufferId: number, l: Ledger, bump = true): void {
  if (bump) l.version++;
  l.lastEventAt = Date.now();
  dirty.add(bufferId);
  if (settleTimer === null) settleTimer = editor.setTimeout(SETTLE_MS, "handmade_settle");
}

/** Once edits pause, check the shadow copy against the real buffer. Any
 *  difference came from an edit that carried no insert/delete event (undo,
 *  replace-all, multi-cursor typing, a formatter) and is attributed as
 *  "rewritten". Then redraw. */
registerHandler("handmade_settle", async () => {
  settleTimer = null;
  const now = Date.now();
  const ids = [...dirty];
  let pending = false;
  for (const id of ids) {
    const l = ledgers.get(id);
    if (!l || !l.ready) {
      dirty.delete(id);
      continue;
    }
    if (now - l.lastEventAt < SETTLE_MS) {
      pending = true;
      continue;
    }
    dirty.delete(id);
    if (!editor.getBufferInfo(id)) continue;
    const v = l.version;
    const text = await editor.getBufferText(id);
    if (l.version !== v) {
      dirty.add(id);
      pending = true;
      continue;
    }
    if (text !== l.text) {
      const untouched = l.version === 0 && l.stats.keys === 0 && l.stats.pastes === 0;
      const known = l.path ? (untouched ? load(l.path, text) : loadExact(l.path, "d", text)) : null;
      if (known) {
        // The buffer was filled in after we first looked (a late load, or
        // unsaved changes restored from the last session) and we have a
        // ledger for exactly this text.
        l.segs = known.segs;
        l.stats = known.stats;
      } else if (untouched && l.text === "") {
        l.segs = normalize([{ k: "O", n: blen(text) }]);
      } else {
        l.segs = reconcile(l.text, text, l.segs, "E");
      }
      l.text = text;
    }
    if (total(l.segs) !== blen(l.text)) {
      // Should not happen; recover rather than drift.
      const t = total(l.segs);
      const want = blen(l.text);
      l.segs = t > want ? segDelete(l.segs, want, t) : segInsert(l.segs, t, want - t, "E");
    }
    const every = blen(l.text) > 256 * 1024 ? 10_000 : 1_000;
    if (l.path && now - l.lastDraftAt > every && editor.isBufferModified(id)) save(l, true);
    paint(id);
  }
  if (pending && settleTimer === null) settleTimer = editor.setTimeout(SETTLE_MS, "handmade_settle");
});

editor.on("after_file_revert", async (d) => {
  const l = ledgers.get(d.buffer_id);
  if (!l || !l.ready) return;
  const text = await editor.getBufferText(d.buffer_id);
  if (text === l.text) return;
  l.segs = reconcile(l.text, text, l.segs, "X");
  l.text = text;
  l.stats.externals++;
  save(l);
  paint(d.buffer_id);
  editor.setStatus(editor.t("status.agent_edit", { n: String(tally(l.segs).X) }));
});

editor.on("after_file_open", (d) => {
  void ensure(d.buffer_id);
});

editor.on("buffer_activated", (d) => {
  if (!ledgers.has(d.buffer_id)) void ensure(d.buffer_id);
  else paintStatus(d.buffer_id);
});

editor.on("after_file_save", async (d) => {
  const l = ledgers.get(d.buffer_id);
  if (!l || !l.ready) return;
  // Save-as may have changed the path; on-save formatters change the text.
  l.path = d.path;
  const text = await editor.getBufferText(d.buffer_id);
  if (text !== l.text) {
    l.segs = reconcile(l.text, text, l.segs, "E");
    l.text = text;
  }
  save(l);
  paint(d.buffer_id);
});

editor.on("buffer_closed", (d) => {
  if (d.buffer_id === panelBufferId) {
    panelBufferId = null;
    panelSplitId = null;
    return;
  }
  ledgers.delete(d.buffer_id);
  dirty.delete(d.buffer_id);
});

// ─── Drawing ────────────────────────────────────────────────────────────────

/** Per-line byte counts by kind, newline excluded. */
function perLine(l: Ledger): { len: number; c: Record<Kind, number> }[] {
  const ls = lineStarts(l.text).bytes;
  const lines: { len: number; c: Record<Kind, number> }[] = [];
  const nLines = ls.length - 1;
  for (let i = 0; i < nLines; i++) {
    lines.push({ len: 0, c: { T: 0, P: 0, X: 0, E: 0, O: 0 } });
  }
  let pos = 0;
  let li = 0;
  for (const s of l.segs) {
    let a = pos;
    const b = pos + s.n;
    while (a < b && li < nLines) {
      const lineEnd = ls[li + 1];
      const take = Math.min(b, lineEnd) - a;
      // The last byte of every line but the final one is its newline.
      const nlInside = li < nLines - 1 && a + take === lineEnd ? 1 : 0;
      lines[li].c[s.k] += take - nlInside;
      lines[li].len += take - nlInside;
      a += take;
      if (a >= lineEnd) li++;
    }
    pos = b;
  }
  return lines;
}

function paintGutter(bufferId: number, l: Ledger): void {
  editor.clearLineIndicators(bufferId, NS_GUTTER);
  if (!gutter) return;
  const groups = new Map<string, number[]>();
  const lines = perLine(l);
  for (let i = 0; i < lines.length; i++) {
    const { len, c } = lines[i];
    if (len === 0) continue;
    let best: Kind | null = null;
    for (const k of ["P", "X", "E"] as Kind[]) {
      if (c[k] > 0 && (best === null || c[k] > c[best])) best = k;
    }
    if (best === null) {
      if (c.T > 0) {
        const key = (c.T * 2 >= len ? "T│" : "T╎");
        (groups.get(key) ?? groups.set(key, []).get(key)!).push(i);
      }
      continue;
    }
    const key = best + (c[best] * 2 >= len ? "┃" : "╏");
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(i);
  }
  for (const [key, lineNos] of groups) {
    const k = key[0] as Kind;
    const [r, g, b] = COLOR[k];
    editor.setLineIndicators(bufferId, lineNos, NS_GUTTER, key.slice(1), r, g, b, k === "T" ? 3 : 6);
  }
}

function paintXray(bufferId: number, l: Ledger): void {
  editor.clearNamespace(bufferId, NS_XRAY);
  if (!xray) return;
  let pos = 0;
  for (const s of l.segs) {
    const bg = XRAY_BG[s.k];
    if (bg) {
      editor.addOverlay(bufferId, NS_XRAY, pos, pos + s.n, { bg, fg: COLOR[s.k] });
    } else if (s.k === "O") {
      editor.addOverlay(bufferId, NS_XRAY, pos, pos + s.n, { fg: COLOR.O, italic: true });
    }
    pos += s.n;
  }
}

function handShare(l: Ledger): string {
  const t = tally(l.segs);
  const all = KINDS.reduce((a, k) => a + t[k], 0);
  if (all === 0) return "¶ —";
  return editor.t("badge", { pct: String(Math.round((t.T * 100) / all)) });
}

function paintStatus(bufferId: number): void {
  const l = ledgers.get(bufferId);
  if (!l || !l.ready) return;
  editor.setStatusBarValue(bufferId, STATUS_TOKEN, handShare(l));
}

function paint(bufferId: number): void {
  const l = ledgers.get(bufferId);
  if (!l || !l.ready) return;
  paintGutter(bufferId, l);
  paintXray(bufferId, l);
  paintStatus(bufferId);
  if (panelBufferId !== null && panelSource === bufferId) renderReport(bufferId);
}

// ─── Report ─────────────────────────────────────────────────────────────────

function bar(frac: number, width: number): string {
  const eighths = Math.round(frac * width * 8);
  const full = Math.floor(eighths / 8);
  const part = eighths % 8;
  const parts = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
  let s = "█".repeat(full) + parts[part];
  return s + " ".repeat(Math.max(0, width - [...s].length));
}

function fmtDuration(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 60) return m + "m";
  return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m";
}

function sparkline(days: Record<string, number>, n: number): { line: string; labels: string } {
  const ticks = " ▁▂▃▄▅▆▇█";
  const vals: number[] = [];
  const d = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() - i);
    const p = (v: number) => String(v).padStart(2, "0");
    vals.push(days[`${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`] ?? 0);
  }
  const max = Math.max(1, ...vals);
  const line = vals.map((v) => (v === 0 ? "·" : ticks[Math.max(1, Math.round((v / max) * 8))])).join("");
  return { line, labels: editor.t("report.days_ago", { n: String(n) }) };
}

interface Passage {
  k: Kind;
  start: number;
  bytes: number;
  line: number;
  preview: string;
}

/** Runs of text not typed by hand. Adjacent pasted / agent / rewritten
 *  segments merge into one passage, labelled with whichever kind has the
 *  most bytes in it (a pasted quote with one word replaced is still one
 *  pasted passage). */
function passages(l: Ledger): Passage[] {
  const ls = lineStarts(l.text);
  const out: Passage[] = [];
  const runs: { start: number; end: number; by: Record<Kind, number> }[] = [];
  let pos = 0;
  for (const s of l.segs) {
    if (s.k === "P" || s.k === "X" || s.k === "E") {
      const last = runs[runs.length - 1];
      if (last && last.end === pos) {
        last.end += s.n;
        last.by[s.k] += s.n;
      } else {
        const by: Record<Kind, number> = { T: 0, P: 0, X: 0, E: 0, O: 0 };
        by[s.k] = s.n;
        runs.push({ start: pos, end: pos + s.n, by });
      }
    }
    pos += s.n;
  }
  for (const r of runs) {
    let k: Kind = "P";
    for (const c of ["P", "X", "E"] as Kind[]) if (r.by[c] > r.by[k]) k = c;
    // Point at the first visible character, not a leading newline.
    const ci0 = charIndexOfByte(l.text, r.start);
    const ce0 = charIndexOfByte(l.text, r.end);
    const lead = l.text.slice(ci0, ce0).match(/^\s*/)![0];
    const at = r.start + blen(lead);
    // Find the line of `at` by binary search over line byte starts.
    let lo = 0;
    let hi = ls.bytes.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ls.bytes[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    let preview = l.text.slice(ci0, Math.min(ce0, ci0 + 200)).replace(/\s+/g, " ").trim();
    if (preview.length > 46) preview = preview.slice(0, 45) + "…";
    if (preview.length > 0) out.push({ k, start: at, bytes: r.end - r.start, line: lo, preview });
  }
  return out;
}

function kindLabel(k: Kind): string {
  return editor.t("kind." + k);
}

function reportEntries(bufferId: number, l: Ledger): TextPropertyEntry[] {
  const out: TextPropertyEntry[] = [];
  const dim: [number, number, number] = [140, 140, 150];
  const info = editor.getBufferInfo(bufferId);
  const name = info?.name || l.path || "untitled";
  const t = tally(l.segs);
  const all = KINDS.reduce((a, k) => a + t[k], 0);

  out.push({ text: " ¶ " + editor.t("report.title") + " · " + name + "\n", style: { fg: COLOR.T, bold: true } });
  out.push({ text: " " + editor.t("report.subtitle") + "\n\n", style: { fg: dim, italic: true } });

  const W = 28;
  for (const k of KINDS) {
    const frac = all > 0 ? t[k] / all : 0;
    const label = (" " + kindLabel(k)).padEnd(12, " ");
    const pct = (frac * 100).toFixed(1).padStart(5, " ") + "%";
    const bytes = t[k].toLocaleString("en-US").padStart(8, " ") + " B";
    const barText = bar(frac, W);
    const text = label + " " + barText + " " + pct + "  " + bytes + "\n";
    const lb = blen(label);
    const bb = blen(barText);
    out.push({
      text,
      inlineOverlays: [
        { start: 0, end: lb, style: { fg: COLOR[k], bold: k === "T" } },
        { start: lb + 1, end: lb + 1 + bb, style: { fg: COLOR[k] } },
        { start: lb + 1 + bb, end: blen(text), style: { fg: dim } },
      ],
    });
  }

  const s = l.stats;
  out.push({ text: "\n", style: {} });
  const rows: [string, string][] = [
    [editor.t("report.keystrokes"), s.keys.toLocaleString("en-US")],
    [editor.t("report.active"), fmtDuration(s.activeMs)],
    [editor.t("report.pastes"), String(s.pastes)],
    [editor.t("report.externals"), String(s.externals)],
  ];
  for (const [label, value] of rows) {
    const padded = (" " + label + ":").padEnd(22, " ");
    out.push({
      text: padded + value + "\n",
      inlineOverlays: [{ start: 0, end: blen(padded), style: { fg: dim } }],
    });
  }
  const sp = sparkline(s.days, 21);
  const padded = (" " + editor.t("report.by_hand_daily") + ":").padEnd(22, " ");
  out.push({
    text: padded + sp.line + "  " + sp.labels + "\n",
    inlineOverlays: [
      { start: 0, end: blen(padded), style: { fg: dim } },
      { start: blen(padded), end: blen(padded + sp.line), style: { fg: COLOR.T } },
      { start: blen(padded + sp.line), end: blen(padded + sp.line + "  " + sp.labels), style: { fg: dim } },
    ],
  });

  const ps = passages(l);
  out.push({
    text: "\n " + editor.t("report.passages", { n: String(ps.length) }) + "\n",
    style: { bold: true, underline: true },
  });
  if (ps.length === 0) {
    const msg = t.T > 0 ? editor.t("report.none") : editor.t("report.empty");
    out.push({ text: "   " + msg + "\n", style: { fg: COLOR.T, italic: true } });
  }
  const shown = [...ps].sort((a, b) => b.bytes - a.bytes).slice(0, 12).sort((a, b) => a.start - b.start);
  for (const p of shown) {
    const head = "  " + (p.k === "P" ? "▌" : p.k === "X" ? "▌" : "▌") + " L" + String(p.line + 1).padEnd(5, " ");
    const kl = kindLabel(p.k).padEnd(10, " ");
    const size = (p.bytes + " B").padStart(8, " ");
    const text = head + kl + size + "  “" + p.preview + "”\n";
    out.push({
      text,
      properties: { handmade_pos: p.start },
      inlineOverlays: [
        { start: 0, end: blen(head), style: { fg: COLOR[p.k] } },
        { start: blen(head), end: blen(head + kl), style: { fg: COLOR[p.k] } },
        { start: blen(head + kl), end: blen(head + kl + size), style: { fg: dim } },
      ],
    });
  }
  if (ps.length > shown.length) {
    out.push({ text: "   " + editor.t("report.more", { n: String(ps.length - shown.length) }) + "\n", style: { fg: dim } });
  }

  out.push({
    text: "\n " + editor.t("report.fingerprint") + ": text " + fnv(l.text) + " · ledger " + fnv(encodeSegs(l.segs)) + "\n",
    style: { fg: dim },
  });
  out.push({ text: " " + editor.t("report.footer") + "\n", style: { fg: dim, italic: true } });
  return out;
}

function renderReport(bufferId: number): void {
  const l = ledgers.get(bufferId);
  if (!l || panelBufferId === null) return;
  editor.setVirtualBufferContent(panelBufferId, reportEntries(bufferId, l));
}

registerHandler("handmade_report", async () => {
  const bufferId = editor.getActiveBufferId();
  if (bufferId === panelBufferId) return;
  const l = await ensure(bufferId);
  if (!l || !l.ready) {
    editor.setStatus(editor.t("status.not_tracked"));
    return;
  }
  panelSource = bufferId;
  const entries = reportEntries(bufferId, l);
  if (panelBufferId !== null && editor.getBufferInfo(panelBufferId)) {
    editor.setVirtualBufferContent(panelBufferId, entries);
  } else {
    const res = await editor.createVirtualBufferInSplit({
      name: PANEL_NAME,
      mode: PANEL_MODE,
      readOnly: true,
      editingDisabled: true,
      showLineNumbers: false,
      direction: "vertical",
      ratio: 0.5,
      lineWrap: false,
      entries,
    });
    panelBufferId = res.bufferId;
    panelSplitId = res.splitId;
  }
  editor.setStatus(editor.t("status.report", { share: handShare(l) }));
});

function closePanel(): void {
  if (panelSplitId !== null) editor.closeSplit(panelSplitId);
  if (panelBufferId !== null) editor.closeBuffer(panelBufferId, true);
  panelBufferId = null;
  panelSplitId = null;
}

registerHandler("handmade_close_report", () => closePanel());

registerHandler("handmade_report_goto", () => {
  if (panelBufferId === null || panelSource === null) return;
  const props = editor.getTextPropertiesAtCursor(panelBufferId);
  const hit = props.find((p) => typeof p.handmade_pos === "number");
  if (!hit) return;
  const source = panelSource;
  closePanel();
  editor.showBuffer(source);
  editor.setBufferCursor(source, hit.handmade_pos as number);
});

// ─── Commands ───────────────────────────────────────────────────────────────

function repaintAll(): void {
  for (const id of ledgers.keys()) paint(id);
}

registerHandler("handmade_toggle_xray", async () => {
  xray = !xray;
  await ensure(editor.getActiveBufferId());
  repaintAll();
  editor.setStatus(editor.t(xray ? "status.xray_on" : "status.xray_off"));
});

registerHandler("handmade_toggle_gutter", async () => {
  gutter = !gutter;
  await ensure(editor.getActiveBufferId());
  repaintAll();
  editor.setStatus(editor.t(gutter ? "status.gutter_on" : "status.gutter_off"));
});

registerHandler("handmade_next", async () => {
  const bufferId = editor.getActiveBufferId();
  const l = await ensure(bufferId);
  if (!l || !l.ready) return;
  const cur = editor.getCursorPosition();
  const ps = passages(l);
  if (ps.length === 0) {
    editor.setStatus(editor.t("status.all_hand"));
    return;
  }
  const next = ps.find((p) => p.start > cur) ?? ps[0];
  editor.setBufferCursor(bufferId, next.start);
  editor.setStatus(editor.t("status.jumped", {
    kind: kindLabel(next.k),
    bytes: String(next.bytes),
    line: String(next.line + 1),
  }));
});

let forgetArmedFor: number | null = null;
let forgetArmedAt = 0;

registerHandler("handmade_forget", async () => {
  const bufferId = editor.getActiveBufferId();
  const l = await ensure(bufferId);
  if (!l || !l.ready) return;
  // Destructive, so ask for it twice: run the command again within 5s.
  const now = Date.now();
  if (forgetArmedFor !== bufferId || now - forgetArmedAt > 5000) {
    forgetArmedFor = bufferId;
    forgetArmedAt = now;
    editor.setStatus(editor.t("status.forget_confirm"));
    return;
  }
  forgetArmedFor = null;
  l.segs = normalize([{ k: "O", n: blen(l.text) }]);
  l.stats = newStats();
  if (l.path) editor.stateDelete(STATE_NS, stateKey(l.path));
  paint(bufferId);
  editor.setStatus(editor.t("status.forgot"));
});

editor.registerCommand("%cmd.report", "%cmd.report_desc", "handmade_report", null);
editor.registerCommand("%cmd.xray", "%cmd.xray_desc", "handmade_toggle_xray", null);
editor.registerCommand("%cmd.gutter", "%cmd.gutter_desc", "handmade_toggle_gutter", null);
editor.registerCommand("%cmd.next", "%cmd.next_desc", "handmade_next", null);
editor.registerCommand("%cmd.forget", "%cmd.forget_desc", "handmade_forget", null);

editor.defineMode(PANEL_MODE, [
  ["q", "handmade_close_report"],
  ["Escape", "handmade_close_report"],
  ["Return", "handmade_report_goto"],
], true, false, true);

// ─── Status bar badge ───────────────────────────────────────────────────────

editor.defineConfigBoolean("status_bar_badge", {
  default: true,
  description: "Show how much of the current file you typed by hand (e.g. ¶ 87% by hand) in the status bar.",
});
editor.registerStatusBarElement(STATUS_TOKEN, editor.t("statusbar.label"));
function placeBadge(): void {
  const cfg = (editor.getPluginConfig() ?? {}) as { status_bar_badge?: boolean };
  if (cfg.status_bar_badge === false) return;
  const token = `{${editor.pluginName()}:${STATUS_TOKEN}}`;
  const bar = editor.getConfig().editor?.status_bar ?? {};
  const placed = [...(bar.left ?? []), ...(bar.right ?? [])].includes(token);
  // Written to the runtime layer, not config.json: turning the setting off
  // removes the badge at next start.
  // The setting path is joined at runtime because `fresh --cmd script check`
  // reads any literal "editor" + "." + name as a call on the editor API.
  const rightPath = ["editor", "status_bar", "right"].join(".");
  if (!placed) editor.setSetting(rightPath, [token, ...(bar.right ?? [])]);
  paintStatus(editor.getActiveBufferId());
}
registerHandler("handmade_ready", placeBadge);
editor.on("ready", "handmade_ready");
editor.on("config_changed", "handmade_ready");
// Installed mid-session ("ready" already fired): place it now if the
// config is readable already.
if ((editor.getConfig().editor?.status_bar?.right ?? []).length > 0) placeBadge();

// Start a ledger for whatever is open when the plugin loads.
for (const b of editor.listBuffers()) {
  if (!b.is_virtual) void ensure(b.id);
}
editor.debug("Handmade plugin loaded");
