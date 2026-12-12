/// <reference path="./lib/fresh.d.ts" />

// Read Receipts — eyes-on coverage for code you didn't write.
//
// Agents write the code now; you sign off on it. Read Receipts quietly
// watches what is actually on your screen while you work and keeps, per
// line, how long it has had your attention. Lines get a receipt once they
// have been on screen long enough to read them at your reading speed:
//
//   read       on screen long enough to read            dim green │
//   skimmed    scrolled past, not long enough            amber ╎
//   unread     never on screen while you were here       red ┃
//   new        appeared since you first opened the file  violet ┃
//              (an agent rewrote it on disk, a paste…) and not read yet
//
// Receipts are keyed by the *content* of a line, not its number, so they
// follow a line when code moves around and vanish the moment an agent
// changes it. Blank lines and lone brackets never need reading.
//
// Nothing is sent anywhere and nothing is generated: the plugin only counts
// seconds of screen time. It is a mirror for "have I actually looked at
// this?", not a proof that you understood it.

const editor = getEditor();

type Cls = "R" | "S" | "U" | "N" | "-";

interface FileRecord {
  v: 1;
  path: string;
  base: number; // epoch seconds the file was first tracked
  // line-content hash -> [seconds of attention, epoch seconds first seen]
  h: Record<string, [number, number]>;
  // summary for the report, refreshed on every save of the record
  sum?: { total: number; read: number; skim: number; unread: number; fresh: number; at: number };
}

interface Doc {
  path: string;
  text: string;
  keys: string[]; // per line; "" = trivial line (nothing to read)
  need: number[]; // seconds needed to read each line
  cls: Cls[];
  rec: FileRecord;
  dirty: boolean;
  typed: Set<number>; // lines you typed on since the last settle
}

const NS_GUTTER = "read-receipts";
const NS_SPOT = "read-receipts-spotlight";
const STATE_NS = "read-receipts";
const STATUS_TOKEN = "coverage";
const PANEL_MODE = "read-receipts-report";
const PANEL_NAME = "*Read Receipts*";
const TICK_MS = 1000;
const SETTLE_MS = 350;
const SAVE_EVERY_MS = 5_000;
const MAX_TRACK_BYTES = 2 * 1024 * 1024;
const FOCUS_RADIUS = 4; // lines around the cursor get extra attention
const FOCUS_WEIGHT = 3;

const COLOR: Record<Exclude<Cls, "-">, [number, number, number]> = {
  R: [96, 170, 112],
  S: [226, 172, 62],
  U: [226, 86, 86],
  N: [176, 128, 250],
};
const SYMBOL: Record<Exclude<Cls, "-">, string> = { R: "│", S: "╎", U: "┃", N: "┃" };
const SPOT_BG: Record<Exclude<Cls, "-">, [number, number, number] | null> = {
  R: null,
  S: [70, 54, 18],
  U: [92, 26, 32],
  N: [62, 34, 104],
};

const docs = new Map<number, Doc>();
const tooBig = new Set<number>(); // buffers we've already said no to
const loading = new Set<number>();
let gutter = true;
let spotlight = false;
let lastActivity = Date.now();
let lastTickAt = Date.now();
let lastSaveAt = Date.now();
let lastViewKey = "";
let settleTimer: number | null = null;
const pendingSettle = new Set<number>();
let panelBufferId: number | null = null;
let panelSplitId: number | null = null;

// ─── Config ─────────────────────────────────────────────────────────────────

editor.defineConfigInteger("reading_speed", {
  default: 25,
  description: "Characters per second you read code at. A line gets its receipt after (its length ÷ this) seconds on screen. Lower is stricter.",
});
editor.defineConfigInteger("idle_seconds", {
  default: 60,
  description: "Stop counting screen time after this many seconds with no scrolling, cursor movement or typing (you've probably looked away).",
});
editor.defineConfigBoolean("status_bar_badge", {
  default: true,
  description: "Show how much of the current file you have read (e.g. ◉ 62% read) in the status bar.",
});

function cfg(): { reading_speed?: number; idle_seconds?: number; status_bar_badge?: boolean } {
  return (editor.getPluginConfig() ?? {}) as { reading_speed?: number; idle_seconds?: number; status_bar_badge?: boolean };
}
function readingSpeed(): number {
  const v = cfg().reading_speed;
  return typeof v === "number" && v > 0 ? v : 25;
}
function idleMs(): number {
  const v = cfg().idle_seconds;
  return (typeof v === "number" && v > 0 ? v : 60) * 1000;
}

// ─── Lines, hashes, records ─────────────────────────────────────────────────

const nowSec = (): number => Math.floor(Date.now() / 1000);
const blen = (s: string): number => editor.utf8ByteLength(s);

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** The part of a line worth reading: whitespace collapsed. Empty when the
 *  line is blank or only brackets/punctuation. */
function meaningful(line: string): string {
  const t = line.trim().replace(/\s+/g, " ");
  if (t.replace(/[\s{}()[\];,.<>/\\|*#=`'"-]/g, "").length < 2) return "";
  return t;
}

function splitLines(text: string): string[] {
  const ls = text.split("\n");
  if (ls.length > 1 && ls[ls.length - 1] === "") ls.pop();
  return ls;
}

// State keys must be a single path component, so the path is hashed (both
// ways round, to make collisions vanishingly unlikely) and kept in the record.
function stateKey(path: string): string {
  return "f" + fnv(path) + fnv(path.split("").reverse().join(""));
}

function loadRecord(path: string): FileRecord | null {
  if (!path) return null;
  const raw = editor.stateGet(STATE_NS, stateKey(path));
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as FileRecord;
    if (r && r.v === 1 && r.path === path && typeof r.base === "number" && r.h) return r;
  } catch (_e) {
    // fall through: a corrupt record starts over
  }
  return null;
}

function saveRecord(d: Doc): void {
  if (!d.path) return;
  // Keep only lines that still exist, so the record can't grow forever.
  const live: Record<string, [number, number]> = {};
  for (const k of d.keys) if (k && d.rec.h[k]) live[k] = d.rec.h[k];
  d.rec.h = live;
  d.rec.path = d.path;
  d.rec.sum = { ...tally(d), at: nowSec() };
  editor.stateSet(STATE_NS, stateKey(d.path), JSON.stringify(d.rec));
  d.dirty = false;
}

/** Re-read the buffer's lines; lines never seen before get a first-seen stamp. */
function indexText(d: Doc, text: string): void {
  d.text = text;
  const lines = splitLines(text);
  const speed = readingSpeed();
  const t = nowSec();
  d.keys = new Array(lines.length);
  d.need = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const m = meaningful(lines[i]);
    if (!m) {
      d.keys[i] = "";
      d.need[i] = 0;
      continue;
    }
    const k = fnv(m);
    d.keys[i] = k;
    d.need[i] = Math.min(8, Math.max(0.5, m.length / speed));
    if (!d.rec.h[k]) {
      d.rec.h[k] = [0, t];
      d.dirty = true;
    }
  }
}

function classify(d: Doc, i: number): Cls {
  const k = d.keys[i];
  if (!k) return "-";
  const e = d.rec.h[k];
  if (!e) return "U";
  if (e[0] >= d.need[i]) return "R";
  // Arrived after the file was first tracked → changed under you. It stays
  // "new" until it has been properly read, not just scrolled past.
  if (e[1] > d.rec.base + 2) return "N";
  return e[0] >= Math.max(0.15, d.need[i] * 0.25) ? "S" : "U";
}

function tally(d: Doc): { total: number; read: number; skim: number; unread: number; fresh: number } {
  const t = { total: 0, read: 0, skim: 0, unread: 0, fresh: 0 };
  for (let i = 0; i < d.keys.length; i++) {
    const c = d.cls[i] ?? classify(d, i);
    if (c === "-") continue;
    t.total++;
    if (c === "R") t.read++;
    else if (c === "S") t.skim++;
    else if (c === "U") t.unread++;
    else t.fresh++;
  }
  return t;
}

function trackable(bufferId: number): boolean {
  const info = editor.getBufferInfo(bufferId);
  if (!info || info.is_virtual || !info.path) return false;
  return bufferId !== panelBufferId;
}

async function ensure(bufferId: number): Promise<Doc | null> {
  const existing = docs.get(bufferId);
  if (existing) return existing;
  if (!trackable(bufferId) || tooBig.has(bufferId) || loading.has(bufferId)) return null;
  loading.add(bufferId);
  try {
    return await load(bufferId);
  } finally {
    loading.delete(bufferId);
  }
}

async function load(bufferId: number): Promise<Doc | null> {
  const path = editor.getBufferPath(bufferId);
  const text = await editor.getBufferText(bufferId);
  if (docs.has(bufferId)) return docs.get(bufferId)!;
  if (blen(text) > MAX_TRACK_BYTES) {
    tooBig.add(bufferId);
    editor.setStatus(editor.t("status.too_big"));
    return null;
  }
  const rec = loadRecord(path) ?? { v: 1 as const, path, base: nowSec(), h: {} };
  const d: Doc = { path, text: "", keys: [], need: [], cls: [], rec, dirty: false, typed: new Set() };
  indexText(d, text);
  docs.set(bufferId, d);
  const before = tally(d);
  paint(bufferId);
  if (before.fresh > 0 && rec.sum) {
    editor.setStatus(editor.t("status.changed_since", { n: String(before.fresh) }));
  }
  return d;
}

// ─── Painting ───────────────────────────────────────────────────────────────

function lineStarts(text: string): number[] {
  const starts = [0];
  let pos = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    pos += blen(lines[i]) + 1;
    starts.push(pos);
  }
  return starts;
}

function paintGutter(bufferId: number, d: Doc): void {
  editor.clearLineIndicators(bufferId, NS_GUTTER);
  if (!gutter) return;
  const groups: Record<string, number[]> = { R: [], S: [], U: [], N: [] };
  for (let i = 0; i < d.cls.length; i++) {
    const c = d.cls[i];
    if (c !== "-") groups[c].push(i);
  }
  for (const c of ["R", "S", "U", "N"] as Exclude<Cls, "-">[]) {
    if (groups[c].length === 0) continue;
    const [r, g, b] = COLOR[c];
    editor.setLineIndicators(bufferId, groups[c], NS_GUTTER, SYMBOL[c], r, g, b, c === "R" ? 2 : 5);
  }
}

function paintSpotlight(bufferId: number, d: Doc): void {
  editor.clearNamespace(bufferId, NS_SPOT);
  if (!spotlight) return;
  const starts = lineStarts(d.text);
  const lines = d.text.split("\n");
  let i = 0;
  while (i < d.cls.length) {
    const c = d.cls[i];
    if (c === "-" || c === "R") {
      // Read lines fade back so the unread ones stand out.
      if (c === "R") {
        editor.addOverlay(bufferId, NS_SPOT, starts[i], starts[i] + blen(lines[i]), { fg: [110, 118, 128] });
      }
      i++;
      continue;
    }
    // Merge a run of same-class lines (blank/trivial lines inside the run join it).
    let j = i;
    while (j + 1 < d.cls.length && (d.cls[j + 1] === c || (d.cls[j + 1] === "-" && d.cls[j + 2] === c))) j++;
    const bg = SPOT_BG[c];
    if (bg) editor.addOverlay(bufferId, NS_SPOT, starts[i], starts[j] + blen(lines[j]), { bg, extendToLineEnd: true });
    i = j + 1;
  }
}

function badge(d: Doc): string {
  const t = tally(d);
  if (t.total === 0) return "◉ —";
  const pct = Math.floor((t.read * 100) / t.total);
  const base = editor.t("badge", { pct: String(pct) });
  return t.fresh > 0 ? base + " · " + editor.t("badge_new", { n: String(t.fresh) }) : base;
}

function paintStatus(bufferId: number): void {
  const d = docs.get(bufferId);
  if (!d) return;
  editor.setStatusBarValue(bufferId, STATUS_TOKEN, badge(d));
}

function reclassify(d: Doc): boolean {
  let changed = d.cls.length !== d.keys.length;
  const cls = new Array<Cls>(d.keys.length);
  for (let i = 0; i < d.keys.length; i++) {
    cls[i] = classify(d, i);
    if (cls[i] !== d.cls[i]) changed = true;
  }
  d.cls = cls;
  return changed;
}

function paint(bufferId: number): void {
  const d = docs.get(bufferId);
  if (!d) return;
  reclassify(d);
  paintGutter(bufferId, d);
  paintSpotlight(bufferId, d);
  paintStatus(bufferId);
}

// ─── Watching the screen ────────────────────────────────────────────────────

function poke(): void {
  lastActivity = Date.now();
}

registerHandler("read_receipts_tick", () => {
  const now = Date.now();
  const dt = Math.min(2, (now - lastTickAt) / 1000);
  lastTickAt = now;
  const bufferId = editor.getActiveBufferId();
  const d = docs.get(bufferId);
  if (!d) {
    if (trackable(bufferId)) void ensure(bufferId);
    return;
  }
  const vp = editor.getViewport();
  if (!vp || vp.topLine === null) return;
  const cursorLine = editor.getPrimaryCursor()?.line ?? null;
  // Scrolling counts as being here, even without a keypress.
  const viewKey = bufferId + ":" + vp.topLine + ":" + vp.height + ":" + cursorLine;
  if (viewKey !== lastViewKey) {
    lastViewKey = viewKey;
    poke();
  }
  if (now - lastActivity > idleMs()) return;

  const first = vp.topLine;
  const last = Math.min(d.keys.length - 1, first + Math.max(1, vp.height) - 1);
  let wsum = 0;
  const vis: Array<[number, number]> = [];
  for (let i = first; i <= last; i++) {
    if (!d.keys[i]) continue;
    const w = cursorLine !== null && Math.abs(i - cursorLine) <= FOCUS_RADIUS ? FOCUS_WEIGHT : 1;
    vis.push([i, w]);
    wsum += w;
  }
  if (wsum === 0) return;
  // A screenful shares your attention: each second is split across the
  // visible lines, with the lines around the cursor getting the most.
  // The budget is a little over one second per second because you take in
  // short lines at a glance.
  const budget = dt * 1.5;
  for (const [i, w] of vis) {
    const e = d.rec.h[d.keys[i]];
    if (!e) continue;
    const cap = d.need[i] * 2;
    if (e[0] >= cap) continue;
    e[0] = Math.min(cap, e[0] + (budget * w) / wsum);
    d.dirty = true;
  }
  if (reclassify(d)) {
    paintGutter(bufferId, d);
    paintSpotlight(bufferId, d);
  }
  paintStatus(bufferId);
  if (now - lastSaveAt > SAVE_EVERY_MS) {
    lastSaveAt = now;
    for (const doc of docs.values()) if (doc.dirty) saveRecord(doc);
  }
});

registerHandler("read_receipts_settle", async () => {
  settleTimer = null;
  const ids = [...pendingSettle];
  pendingSettle.clear();
  for (const id of ids) {
    const d = docs.get(id);
    if (!d) continue;
    const text = await editor.getBufferText(id);
    if (text === d.text) continue;
    indexText(d, text);
    // You wrote the lines you typed on: that's a receipt. (Pastes don't count.)
    const cursor = editor.getActiveBufferId() === id ? editor.getPrimaryCursor()?.line ?? null : null;
    if (cursor !== null && d.typed.size > 0) d.typed.add(cursor);
    for (const line of d.typed) {
      if (line < 0 || line >= d.keys.length || !d.keys[line]) continue;
      const e = d.rec.h[d.keys[line]];
      if (e) e[0] = Math.max(e[0], d.need[line]);
    }
    d.typed.clear();
    paint(id);
  }
});

function scheduleSettle(bufferId: number): void {
  pendingSettle.add(bufferId);
  if (settleTimer === null) settleTimer = editor.setTimeout(SETTLE_MS, "read_receipts_settle");
}

/** One keystroke's worth: a character, Enter with auto-indent, an indent. */
function looksTyped(text: string): boolean {
  return [...text].length <= 2 || /^\r?\n[ \t]*$/.test(text) || /^[ \t]{1,8}$/.test(text);
}
function touch(d: Doc, from: number, to: number): void {
  for (let l = from; l <= Math.min(to, from + 2); l++) d.typed.add(l);
}
editor.on("after_insert", (e) => {
  const d = docs.get(e.buffer_id);
  if (!d) return;
  if (looksTyped(e.text)) touch(d, e.start_line, e.end_line);
  poke();
});
editor.on("after_delete", (e) => {
  const d = docs.get(e.buffer_id);
  if (!d) return;
  if ([...e.deleted_text].length <= 2) touch(d, e.start_line, e.start_line);
  poke();
});
editor.on("buffer_modified", (e) => {
  if (docs.has(e.buffer_id)) scheduleSettle(e.buffer_id);
});
editor.on("cursor_moved", () => poke());

editor.on("after_file_revert", async (e) => {
  const d = docs.get(e.buffer_id);
  if (!d) return;
  const text = await editor.getBufferText(e.buffer_id);
  if (text === d.text) return;
  const before = tally(d).fresh;
  d.typed.clear(); // not typed by you
  indexText(d, text);
  paint(e.buffer_id);
  const added = tally(d).fresh - before;
  if (added > 0) editor.setStatus(editor.t("status.changed_on_disk", { n: String(added) }));
});

editor.on("after_file_open", (e) => {
  void ensure(e.buffer_id);
});
editor.on("buffer_activated", (e) => {
  poke();
  if (!docs.has(e.buffer_id)) void ensure(e.buffer_id);
  else paintStatus(e.buffer_id);
});
editor.on("after_file_save", async (e) => {
  const d = docs.get(e.buffer_id);
  if (!d) return;
  if (e.path && e.path !== d.path) d.path = e.path;
  const text = await editor.getBufferText(e.buffer_id);
  if (text !== d.text) indexText(d, text);
  saveRecord(d);
  paint(e.buffer_id);
});
editor.on("buffer_closed", (e) => {
  if (e.buffer_id === panelBufferId) {
    panelBufferId = null;
    panelSplitId = null;
    return;
  }
  const d = docs.get(e.buffer_id);
  if (d && d.dirty) saveRecord(d);
  docs.delete(e.buffer_id);
  tooBig.delete(e.buffer_id);
});

// ─── Report ─────────────────────────────────────────────────────────────────

interface Row {
  path: string;
  total: number;
  read: number;
  skim: number;
  unread: number;
  fresh: number;
  open: boolean;
}

function collectRows(): Row[] {
  const rows = new Map<string, Row>();
  for (const key of editor.stateKeys(STATE_NS)) {
    const raw = editor.stateGet(STATE_NS, key);
    if (!raw) continue;
    try {
      const r = JSON.parse(raw) as FileRecord;
      if (r && r.v === 1 && r.path && r.sum) rows.set(r.path, { path: r.path, ...r.sum, open: false });
    } catch (_e) {
      // skip unreadable records
    }
  }
  for (const d of docs.values()) {
    if (!d.path) continue;
    rows.set(d.path, { path: d.path, ...tally(d), open: true });
  }
  return [...rows.values()]
    .filter((r) => r.total > 0)
    .sort((a, b) => (b.unread + b.fresh) - (a.unread + a.fresh) || a.path.localeCompare(b.path));
}

function bar(r: Row, width: number): TextPropertyEntry[] {
  const seg = (n: number) => Math.round((n * width) / Math.max(1, r.total));
  let read = seg(r.read);
  let skim = seg(r.skim);
  let fresh = seg(r.fresh);
  if (read + skim + fresh > width) fresh = Math.max(0, width - read - skim);
  const unread = Math.max(0, width - read - skim - fresh);
  const out: TextPropertyEntry[] = [];
  if (read) out.push({ text: "█".repeat(read), style: { fg: COLOR.R } });
  if (skim) out.push({ text: "▓".repeat(skim), style: { fg: COLOR.S } });
  if (fresh) out.push({ text: "█".repeat(fresh), style: { fg: COLOR.N } });
  if (unread) out.push({ text: "░".repeat(unread), style: { fg: COLOR.U } });
  return out;
}

function shortPath(p: string, cwd: string): string {
  if (cwd && p.startsWith(cwd + "/")) return p.slice(cwd.length + 1);
  return p;
}

function reportEntries(): TextPropertyEntry[] {
  const dim: [number, number, number] = [130, 136, 146];
  const rows = collectRows();
  const out: TextPropertyEntry[] = [];
  out.push({ text: " ◉ " + editor.t("report.title") + "\n", style: { fg: COLOR.R, bold: true } });
  out.push({ text: " " + editor.t("report.subtitle") + "\n", style: { fg: dim, italic: true } });
  out.push({ text: " " + editor.t("report.subtitle2") + "\n\n", style: { fg: dim, italic: true } });
  if (rows.length === 0) {
    out.push({ text: " " + editor.t("report.empty") + "\n", style: { fg: dim } });
    return out;
  }
  const tot = rows.reduce(
    (a, r) => ({ total: a.total + r.total, read: a.read + r.read, fresh: a.fresh + r.fresh }),
    { total: 0, read: 0, fresh: 0 },
  );
  const pct = Math.floor((tot.read * 100) / Math.max(1, tot.total));
  out.push({
    text: " " + editor.t("report.overall", { pct: String(pct), read: String(tot.read), total: String(tot.total), files: String(rows.length) }) + "\n",
    style: { bold: true },
  });
  if (tot.fresh > 0) {
    out.push({ text: " " + editor.t("report.overall_new", { n: String(tot.fresh) }) + "\n", style: { fg: COLOR.N } });
  }
  out.push({ text: "\n" });
  const cwd = editor.getCwd();
  const names = rows.map((r) => shortPath(r.path, cwd));
  const w = Math.min(28, Math.max(...names.map((n) => n.length)));
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let name = names[i];
    if (name.length > w) name = "…" + name.slice(name.length - w + 1);
    const p = Math.floor((r.read * 100) / Math.max(1, r.total));
    const props = { rr_path: r.path };
    out.push({ text: " " + (r.open ? "●" : " ") + " ", style: { fg: dim }, properties: props });
    out.push({ text: name.padEnd(w) + "  ", properties: props });
    for (const b of bar(r, 20)) out.push({ ...b, properties: props });
    out.push({ text: " " + String(p).padStart(3) + "%\n", style: { bold: true }, properties: props });
    const notes: string[] = [];
    if (r.fresh > 0) notes.push(editor.t("report.new", { n: String(r.fresh) }));
    if (r.unread > 0) notes.push(editor.t("report.unread", { n: String(r.unread) }));
    if (r.skim > 0) notes.push(editor.t("report.skim", { n: String(r.skim) }));
    if (notes.length === 0) notes.push(editor.t("report.all_read"));
    out.push({
      text: "   " + notes.join(" · ") + "\n",
      style: { fg: r.fresh > 0 ? COLOR.N : r.unread > 0 ? dim : COLOR.R },
      properties: props,
    });
  }
  out.push({ text: "\n" });
  out.push({ text: " █ ", style: { fg: COLOR.R } });
  out.push({ text: editor.t("legend.read") + "  ", style: { fg: dim } });
  out.push({ text: "▓ ", style: { fg: COLOR.S } });
  out.push({ text: editor.t("legend.skim") + "  ", style: { fg: dim } });
  out.push({ text: "█ ", style: { fg: COLOR.N } });
  out.push({ text: editor.t("legend.new") + "  ", style: { fg: dim } });
  out.push({ text: "░ ", style: { fg: COLOR.U } });
  out.push({ text: editor.t("legend.unread") + "\n", style: { fg: dim } });
  out.push({ text: " " + editor.t("report.footer") + "\n", style: { fg: dim, italic: true } });
  return out;
}

registerHandler("read_receipts_report", async () => {
  for (const d of docs.values()) if (d.dirty) saveRecord(d);
  await ensure(editor.getActiveBufferId());
  const entries = reportEntries();
  if (panelBufferId !== null && editor.getBufferInfo(panelBufferId)) {
    editor.setVirtualBufferContent(panelBufferId, entries);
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
    lineWrap: false,
    entries,
  });
  panelBufferId = res.bufferId;
  panelSplitId = res.splitId;
  editor.setStatus(editor.t("status.report"));
});

function closePanel(): void {
  if (panelSplitId !== null) editor.closeSplit(panelSplitId);
  if (panelBufferId !== null) editor.closeBuffer(panelBufferId, true);
  panelBufferId = null;
  panelSplitId = null;
}

registerHandler("read_receipts_close_report", () => closePanel());

registerHandler("read_receipts_report_open", async () => {
  if (panelBufferId === null) return;
  const props = editor.getTextPropertiesAtCursor(panelBufferId);
  const hit = props.find((p) => typeof p.rr_path === "string");
  if (!hit) return;
  closePanel();
  editor.openFile(hit.rr_path as string, null, null);
  // Land on the first line you haven't read.
  await editor.delay(150);
  await jumpNext(false);
});

// ─── Commands ───────────────────────────────────────────────────────────────

async function jumpNext(after: boolean): Promise<void> {
  const bufferId = editor.getActiveBufferId();
  const d = await ensure(bufferId);
  if (!d) {
    editor.setStatus(editor.t("status.not_tracked"));
    return;
  }
  reclassify(d);
  const cur = after ? (editor.getPrimaryCursor()?.line ?? 0) : -1;
  const isTarget = (c: Cls) => c === "U" || c === "N" || c === "S";
  const n = d.cls.length;
  // Start of the next run of unread lines after the cursor's own run,
  // wrapping around to the top.
  let from = cur + 1;
  if (after && cur >= 0 && isTarget(d.cls[cur])) {
    while (from < n && (isTarget(d.cls[from]) || d.cls[from] === "-")) from++;
  }
  for (let step = 0; step < n; step++) {
    const i = (from + step) % n;
    if (!isTarget(d.cls[i])) continue;
    let j = i;
    while (j + 1 < n && (isTarget(d.cls[j + 1]) || d.cls[j + 1] === "-")) j++;
    while (j > i && d.cls[j] === "-") j--;
    const starts = lineStarts(d.text);
    editor.setBufferCursor(bufferId, starts[i]);
    const kind = d.cls[i] === "N" ? editor.t("kind.new") : d.cls[i] === "S" ? editor.t("kind.skim") : editor.t("kind.unread");
    editor.setStatus(editor.t("status.jumped", { kind, from: String(i + 1), to: String(j + 1) }));
    return;
  }
  editor.setStatus(editor.t("status.all_read"));
}

registerHandler("read_receipts_next", () => jumpNext(true));

registerHandler("read_receipts_toggle_spotlight", async () => {
  spotlight = !spotlight;
  await ensure(editor.getActiveBufferId());
  for (const id of docs.keys()) paint(id);
  editor.setStatus(editor.t(spotlight ? "status.spotlight_on" : "status.spotlight_off"));
});

registerHandler("read_receipts_toggle_gutter", async () => {
  gutter = !gutter;
  await ensure(editor.getActiveBufferId());
  for (const id of docs.keys()) paint(id);
  editor.setStatus(editor.t(gutter ? "status.gutter_on" : "status.gutter_off"));
});

let forgetArmedFor: number | null = null;
let forgetArmedAt = 0;

registerHandler("read_receipts_forget", async () => {
  const bufferId = editor.getActiveBufferId();
  const d = await ensure(bufferId);
  if (!d) {
    editor.setStatus(editor.t("status.not_tracked"));
    return;
  }
  const now = Date.now();
  if (forgetArmedFor !== bufferId || now - forgetArmedAt > 5000) {
    forgetArmedFor = bufferId;
    forgetArmedAt = now;
    editor.setStatus(editor.t("status.forget_confirm"));
    return;
  }
  forgetArmedFor = null;
  d.rec = { v: 1, path: d.path, base: nowSec(), h: {} };
  indexText(d, d.text);
  saveRecord(d);
  paint(bufferId);
  editor.setStatus(editor.t("status.forgot"));
});

editor.registerCommand("%cmd.report", "%cmd.report_desc", "read_receipts_report", null);
editor.registerCommand("%cmd.next", "%cmd.next_desc", "read_receipts_next", null);
editor.registerCommand("%cmd.spotlight", "%cmd.spotlight_desc", "read_receipts_toggle_spotlight", null);
editor.registerCommand("%cmd.gutter", "%cmd.gutter_desc", "read_receipts_toggle_gutter", null);
editor.registerCommand("%cmd.forget", "%cmd.forget_desc", "read_receipts_forget", null);

editor.defineMode(PANEL_MODE, [
  ["q", "read_receipts_close_report"],
  ["Escape", "read_receipts_close_report"],
  ["Return", "read_receipts_report_open"],
], true, false, true);

// ─── Status bar badge ───────────────────────────────────────────────────────

editor.registerStatusBarElement(STATUS_TOKEN, editor.t("statusbar.label"));
function placeBadge(): void {
  if (cfg().status_bar_badge === false) return;
  const token = `{${editor.pluginName()}:${STATUS_TOKEN}}`;
  const bar = editor.getConfig().editor?.status_bar ?? {};
  const placed = [...(bar.left ?? []), ...(bar.right ?? [])].includes(token);
  // Runtime layer only, not config.json. The path is joined at runtime
  // because `fresh --cmd script check` reads a literal "editor" + "." + name
  // as a call on the editor API.
  const rightPath = ["editor", "status_bar", "right"].join(".");
  if (!placed) editor.setSetting(rightPath, [token, ...(bar.right ?? [])]);
  paintStatus(editor.getActiveBufferId());
}
registerHandler("read_receipts_ready", placeBadge);
editor.on("ready", "read_receipts_ready");
editor.on("config_changed", "read_receipts_ready");
if ((editor.getConfig().editor?.status_bar?.right ?? []).length > 0) placeBadge();

for (const b of editor.listBuffers()) {
  if (!b.is_virtual) void ensure(b.id);
}
editor.setInterval(TICK_MS, "read_receipts_tick");
editor.debug("Read Receipts plugin loaded");
