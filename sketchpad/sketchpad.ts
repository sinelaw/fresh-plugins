/// <reference path="./lib/fresh.d.ts" />

// Sketchpad — draw boxes, lines and arrows in plain text, by hand.
//
// Toggle it on and the cursor becomes a pen: the arrow keys draw lines
// with Unicode box-drawing characters, corners and crossings join up on
// their own (─ meets │ and becomes ┼), `r` drops a rectangle between two
// corners, `a` puts an arrowhead on the end of a stroke and `t` lets you
// type a label anywhere on the page. It is Monodraw / asciiflow /
// venn.nvim inside your editor, for diagrams in READMEs, notes, design
// docs, zines and plain-text art. Nothing is generated: every stroke is
// yours, and the result is ordinary text that any editor can open.
//
// The canvas is the buffer itself. The pen may wander past the end of a
// line (empty space is shown, not written); a line is only padded with
// spaces when you actually draw there, and trailing spaces are trimmed
// again, so a drawing never leaves whitespace litter behind. Every
// stroke is one edit and one undo step.

const editor = getEditor();

// ---------------------------------------------------------------------------
// Glyphs
// ---------------------------------------------------------------------------

// Directions are a bit mask: which neighbours a cell's line connects to.
const N = 1;
const E = 2;
const S = 4;
const W = 8;

type Dir = typeof N | typeof E | typeof S | typeof W;

const OPPOSITE: Record<number, number> = { [N]: S, [E]: W, [S]: N, [W]: E };
const STEP: Record<number, [number, number]> = {
  [N]: [-1, 0],
  [E]: [0, 1],
  [S]: [1, 0],
  [W]: [0, -1],
};

interface Brush {
  id: string;
  // Indexed by direction mask 0..15.
  glyphs: string;
  // Arrowheads pointing N, E, S, W.
  heads: [string, string, string, string];
}

const BRUSHES: Brush[] = [
  { id: "light", glyphs: " │─└││┌├─┘─┴┐┤┬┼", heads: ["▲", "▶", "▼", "◀"] },
  { id: "rounded", glyphs: " │─╰││╭├─╯─┴╮┤┬┼", heads: ["▲", "▶", "▼", "◀"] },
  { id: "heavy", glyphs: " ┃━┗┃┃┏┣━┛━┻┓┫┳╋", heads: ["▲", "▶", "▼", "◀"] },
  { id: "double", glyphs: " ║═╚║║╔╠═╝═╩╗╣╦╬", heads: ["▲", "▶", "▼", "◀"] },
  { id: "ascii", glyphs: " |-+||++-+-+++++", heads: ["^", ">", "v", "<"] },
];

// Reverse table: box-drawing glyph -> direction mask, across every brush
// (so a heavy line crossing a light one still joins up). ASCII `+` is
// ambiguous and resolved from its neighbours instead.
const GLYPH_MASK: Map<string, number> = new Map();
for (const b of BRUSHES) {
  if (b.id === "ascii") continue;
  const gl = Array.from(b.glyphs);
  for (let m = 1; m < 16; m++) {
    // Straight runs (│ ─) stand for both of their directions.
    let mask = m;
    if (mask === N || mask === S) mask = N | S;
    if (mask === E || mask === W) mask = E | W;
    if (!GLYPH_MASK.has(gl[m])) GLYPH_MASK.set(gl[m], mask);
  }
}
// Half lines and the remaining light/heavy/double mixes Fresh users are
// likely to paste in from elsewhere.
for (const [ch, m] of [
  ["╴", W], ["╵", N], ["╶", E], ["╷", S],
  ["╸", W], ["╹", N], ["╺", E], ["╻", S],
  ["|", N | S], ["-", E | W],
] as [string, number][]) {
  if (!GLYPH_MASK.has(ch)) GLYPH_MASK.set(ch, m);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface Pen {
  row: number;
  col: number;
}

interface Sketch {
  bid: number;
  pen: Pen;
  down: boolean; // pen touching the page
  eraser: boolean;
  brush: number; // index into BRUSHES
  lastDir: Dir;
  mark: Pen | null; // first corner of a pending rectangle
  textHome: number | null; // column where the current label started
  strokes: number;
  tail: string; // the blank lines/spaces the buffer ended with on entry
}

let sk: Sketch | null = null;

// The window of lines the last stroke wrote, still accurate right after
// that stroke; lets the pen be repainted without another round trip.
let fresh: Canvas | null = null;

// Every key is a read-modify-write of the page, and the buffer calls are
// asynchronous, so keys are applied strictly one after another: a fast
// typist (or a held arrow key) never has two strokes reading the same
// stale line.
let queue: Promise<void> = Promise.resolve();
function serial(fn: () => void | Promise<void>): () => Promise<void> {
  return () => {
    const next = queue.then(fn, fn);
    queue = next.catch((e) => editor.debug(`sketchpad: ${e}`));
    return next;
  };
}

const MODE_DRAW = "sketchpad";
const MODE_TEXT = "sketchpad-text";
const NS = "sketchpad";
const VT_PREFIX = "sketchpad:";
const NS_LEGEND = "sketchpad-legend";

const PEN_BG: [number, number, number] = [214, 120, 70];
const PEN_FG: [number, number, number] = [20, 20, 24];
const MARK_BG: [number, number, number] = [70, 130, 200];
const ERASER_BG: [number, number, number] = [160, 60, 80];
const GHOST_FG: [number, number, number] = [95, 95, 110];

// ---------------------------------------------------------------------------
// Text helpers (columns are code points; byte offsets are UTF-8)
// ---------------------------------------------------------------------------

function utf8Len(s: string): number {
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

function rtrim(s: string): string {
  return s.replace(/[ ]+$/, "");
}

interface Row {
  start: number; // byte offset of the line start
  cells: string[]; // one entry per code point, without the line break
  cr: boolean; // line ended with \r\n
  bytes: number; // byte length as loaded, \r included
  dirty: boolean;
}

/** A window of buffer lines [lo, hi] that strokes are composed in before
 *  being written back as one edit. Rows lo-1 and hi+1 are loaded too
 *  (when they exist) so that `+` corners can look at their neighbours. */
class Canvas {
  rows: Map<number, Row> = new Map();

  constructor(public bid: number) {}

  async load(lo: number, hi: number): Promise<boolean> {
    const first = Math.max(0, lo - 1);
    const s0 = await editor.getLineStartPosition(first);
    if (s0 === null) return false;
    let last = hi + 1;
    let e1 = await editor.getLineEndPosition(last);
    if (e1 === null) {
      last = hi;
      e1 = await editor.getLineEndPosition(last);
      if (e1 === null) return false;
    }
    const text = await editor.getBufferText(this.bid, s0, e1);
    const lines = text.split("\n");
    let off = s0;
    for (let i = 0; i < lines.length; i++) {
      let t = lines[i];
      const cr = t.endsWith("\r");
      if (cr) t = t.slice(0, -1);
      this.rows.set(first + i, { start: off, cells: Array.from(t), cr, bytes: utf8Len(lines[i]), dirty: false });
      off += utf8Len(lines[i]) + 1;
    }
    return true;
  }

  get(r: number, c: number): string {
    const row = this.rows.get(r);
    if (!row || c < 0 || c >= row.cells.length) return " ";
    return row.cells[c];
  }

  set(r: number, c: number, ch: string): void {
    const row = this.rows.get(r);
    if (!row || c < 0) return;
    while (row.cells.length < c) row.cells.push(" ");
    if (row.cells[c] === ch) return;
    row.cells[c] = ch;
    row.dirty = true;
  }

  /** Directions the line glyph at (r, c) already connects to.
   *
   *  Corners and junctions say so themselves. A straight run (`─`, `│`)
   *  or an ASCII `+` is ambiguous: a line that ends here looks the same
   *  as one passing through. So it only counts the sides whose neighbour
   *  reaches back, and a stroke that turns at the end of a line makes a
   *  corner (`┐`) rather than a tee (`┬`). */
  mask(r: number, c: number): number {
    const ch = this.get(r, c);
    const raw = ch === "+" ? N | E | S | W : GLYPH_MASK.get(ch);
    if (raw === undefined) return 0;
    const straight = raw === (N | S) || raw === (E | W) || ch === "+";
    if (!straight) return raw;
    let out = 0;
    for (const d of [N, E, S, W]) {
      if (!(raw & d)) continue;
      const [dr, dc] = STEP[d];
      if (reach(this.get(r + dr, c + dc)) & OPPOSITE[d]) out |= d;
    }
    return out || (ch === "+" ? 0 : raw);
  }

  /** Join `dirs` into the line glyph at (r, c), in the given brush. */
  join(r: number, c: number, dirs: number, brush: Brush): void {
    if (r < 0 || c < 0) return;
    const m = this.mask(r, c) | dirs;
    this.set(r, c, Array.from(brush.glyphs)[m]);
  }

  /** Write every changed row back as a single edit (one undo step). */
  async commit(): Promise<boolean> {
    const keys = [...this.rows.keys()].filter((k) => this.rows.get(k)!.dirty).sort((a, b) => a - b);
    if (keys.length === 0) return true;
    const lo = keys[0];
    const hi = keys[keys.length - 1];
    const parts: string[] = [];
    for (let r = lo; r <= hi; r++) {
      const row = this.rows.get(r)!;
      const body = row.cells.join("");
      parts.push((row.dirty ? rtrim(body) : body) + (row.cr ? "\r" : ""));
    }
    const first = this.rows.get(lo)!;
    const last = this.rows.get(hi)!;
    lastEditedRow = Math.max(lastEditedRow, hi);
    const text = parts.join("\n");
    const ok = await editor.replaceRange(this.bid, first.start, last.start + last.bytes, text);
    if (ok) {
      // Bring the window up to date with what is now in the buffer, so the
      // pen can be painted without asking for the lines again.
      const delta = utf8Len(text) - (last.start + last.bytes - first.start);
      let off = first.start;
      for (let r = lo; r <= hi; r++) {
        const row = this.rows.get(r)!;
        if (row.dirty) row.cells = Array.from(rtrim(row.cells.join("")));
        row.start = off;
        row.bytes = utf8Len(row.cells.join("")) + (row.cr ? 1 : 0);
        row.dirty = false;
        off += row.bytes + 1;
      }
      for (const [r, row] of this.rows) if (r > hi) row.start += delta;
      fresh = this;
    }
    return ok;
  }

  line(r: number): { start: number; cells: string[] } | null {
    const row = this.rows.get(r);
    return row ? { start: row.start, cells: row.cells } : null;
  }
}

/** The sides a glyph could possibly connect to, taken at face value. */
function reach(ch: string): number {
  if (ch === "+") return N | E | S | W;
  return GLYPH_MASK.get(ch) ?? 0;
}

async function canvasFor(lo: number, hi: number): Promise<Canvas | null> {
  if (!sk) return null;
  const cv = new Canvas(sk.bid);
  if (!(await cv.load(lo, hi))) return null;
  return cv;
}

// ---------------------------------------------------------------------------
// Pen display
// ---------------------------------------------------------------------------

function brush(): Brush {
  return BRUSHES[sk ? sk.brush : 0];
}

function status(note?: string): void {
  if (!sk) return;
  const b = brush();
  const g = Array.from(b.glyphs);
  const swatch = `${g[6]}${g[10]}${g[12]}`;
  const tool = sk.eraser
    ? editor.t("tool.eraser")
    : sk.down
      ? editor.t("tool.pen_down")
      : editor.t("tool.pen_up");
  const pos = `${sk.pen.row + 1}:${sk.pen.col + 1}`;
  let msg: string;
  if (sk.textHome !== null) {
    msg = editor.t("status.text", { pos });
  } else if (sk.mark) {
    msg = editor.t("status.box", { pos, from: `${sk.mark.row + 1}:${sk.mark.col + 1}` });
  } else {
    msg = editor.t("status.draw", { swatch, brush: editor.t(`brush.${b.id}`), tool, pos });
  }
  editor.setStatus(note ? `${msg} · ${note}` : msg);
}

/** The key legend, drawn as virtual lines under the last line of the page
 *  (so it never becomes part of the drawing). `?` hides and shows it. */
let legendOn = true;
let legendKey = "";
let lastEditedRow = -1; // lowest-down row a stroke rewrote since the legend was drawn
async function showLegend(): Promise<void> {
  if (!sk) return;
  const bid = sk.bid;
  // Under the second-to-last line: the last one is the empty margin row,
  // and lines anchored at the very end of a buffer aren't drawn.
  const count = editor.getBufferInfo(bid)?.line_count ?? 1;
  // Redraw only when it would land somewhere else or say something else.
  const key = `${bid}:${count}:${legendOn}:${sk.textHome !== null}`;
  const anchorRow = Math.max(0, count - 2);
  // A stroke that rewrote the anchor line may have taken the legend with it.
  if (key === legendKey && lastEditedRow < anchorRow) return;
  legendKey = key;
  lastEditedRow = -1;
  editor.clearVirtualTextNamespace(bid, NS_LEGEND);
  if (!legendOn) return;
  const anchor = await editor.getLineStartPosition(anchorRow);
  if (anchor === null || !sk) return;
  const keys = sk.textHome !== null ? ["legend.text"] : ["legend.draw1", "legend.draw2"];
  keys.forEach((k, i) => {
    const text = editor.t(k);
    editor.addVirtualLine(bid, anchor, text, {
      fg: GHOST_FG,
      textOverlays: [{ start: 0, end: utf8Len(text.slice(0, 12)), fg: PEN_BG, bold: true }],
    }, false, NS_LEGEND, i);
  });
}

/** Put the editor cursor on the pen, and paint the pen (and the pending
 *  rectangle's first corner). Past the end of a line the cell does not
 *  exist yet, so it is drawn as virtual text. */
async function showPen(): Promise<void> {
  if (!sk) return;
  const bid = sk.bid;
  const cv = fresh;
  fresh = null;
  // Keep a line under the pen, so the pen's own line always ends in a
  // newline (virtual text past the last byte of a buffer isn't drawn).
  if (!cv || !cv.line(sk.pen.row + 1)) await ensureRow(sk.pen.row + 1);
  editor.clearNamespace(bid, NS);
  editor.removeVirtualTextsByPrefix(bid, VT_PREFIX);
  const bg = sk.eraser ? ERASER_BG : PEN_BG;
  await paintCell(sk.pen, bg, "pen", true, cv);
  if (sk.mark) await paintCell(sk.mark, MARK_BG, "mark", false, cv);
  await showLegend();
  status();
}

async function paintCell(
  p: Pen,
  bg: [number, number, number],
  id: string,
  moveCursor: boolean,
  cv: Canvas | null,
): Promise<void> {
  if (!sk) return;
  const bid = sk.bid;
  let s: number;
  let cells: string[];
  const known = cv ? cv.line(p.row) : null;
  if (known) {
    s = known.start;
    cells = known.cells;
  } else {
    const ls = await editor.getLineStartPosition(p.row);
    const le = await editor.getLineEndPosition(p.row);
    if (ls === null || le === null) return;
    const text = await editor.getBufferText(bid, ls, le);
    s = ls;
    cells = Array.from(text.endsWith("\r") ? text.slice(0, -1) : text);
  }
  if (p.col < cells.length) {
    const at = s + utf8Len(cells.slice(0, p.col).join(""));
    const w = utf8Len(cells[p.col]);
    editor.addOverlay(bid, NS, at, at + w, { bg, fg: PEN_FG, bold: true });
    if (moveCursor) editor.setBufferCursor(bid, at);
  } else {
    const lineEnd = s + utf8Len(cells.join(""));
    const gap = p.col - cells.length;
    // padToColumn pins each piece to its column, instead of the usual
    // space of inlay padding around virtual text.
    if (gap > 0) {
      editor.addVirtualTextStyled(bid, `${VT_PREFIX}${id}-gap`, lineEnd, "·".repeat(gap), {
        fg: GHOST_FG,
        padToColumn: p.col,
      }, true);
    }
    editor.addVirtualTextStyled(bid, `${VT_PREFIX}${id}`, lineEnd, " ", {
      bg,
      fg: PEN_FG,
      padToColumn: p.col + 1,
    }, true);
    if (moveCursor) editor.setBufferCursor(bid, lineEnd);
  }
}

/** Make sure buffer line `row` exists, growing the page downwards. */
async function ensureRow(row: number): Promise<void> {
  if (!sk) return;
  let have = await editor.getLineStartPosition(row);
  let guard = 0;
  while (have === null && guard++ < 256) {
    const len = editor.getBufferLength(sk.bid);
    await editor.replaceRange(sk.bid, len, len, "\n");
    have = await editor.getLineStartPosition(row);
  }
}

// ---------------------------------------------------------------------------
// Entering and leaving
// ---------------------------------------------------------------------------

function stillHere(): boolean {
  if (!sk) return false;
  if (editor.getActiveBufferId() !== sk.bid) {
    leave(false);
    return false;
  }
  return true;
}

async function enter(): Promise<void> {
  const bid = editor.getActiveBufferId();
  const info = editor.getBufferInfo(bid);
  if (!info) return;
  const cur = editor.getPrimaryCursor();
  const pos = cur ? cur.position : editor.getCursorPosition();
  const row = editor.getCursorLine();
  const s = (await editor.getLineStartPosition(row)) ?? 0;
  const before = pos > s ? await editor.getBufferText(bid, s, pos) : "";
  sk = {
    bid,
    pen: { row, col: Array.from(before).length },
    down: true,
    eraser: false,
    brush: sk ? sk.brush : 0,
    lastDir: E,
    mark: null,
    textHome: null,
    strokes: 0,
    tail: await trailingBlank(bid),
  };
  editor.setEditorMode(MODE_DRAW);
  await showPen();
}

/** The run of newlines and spaces a buffer ends with. */
async function trailingBlank(bid: number): Promise<string> {
  const len = editor.getBufferLength(bid);
  const from = Math.max(0, len - 4096);
  const tail = await editor.getBufferText(bid, from, len);
  const m = /[ \r\n]*$/.exec(tail);
  return m ? m[0] : "";
}

/** Give back the blank lines the pen added below the drawing. */
async function tidyTail(bid: number, orig: string): Promise<void> {
  const now = await trailingBlank(bid);
  if (now.length <= orig.length || !now.endsWith(orig)) return;
  const len = editor.getBufferLength(bid);
  const extra = utf8Len(now) - utf8Len(orig);
  await editor.replaceRange(bid, len - utf8Len(now), len - utf8Len(now) + extra, "");
}

function leave(announce: boolean): void {
  if (!sk) return;
  const bid = sk.bid;
  void tidyTail(bid, sk.tail);
  const strokes = sk.strokes;
  editor.clearNamespace(bid, NS);
  editor.removeVirtualTextsByPrefix(bid, VT_PREFIX);
  editor.clearVirtualTextNamespace(bid, NS_LEGEND);
  legendKey = "";
  const mode = editor.getEditorMode();
  if (mode === MODE_DRAW || mode === MODE_TEXT) editor.setEditorMode(null);
  sk = null;
  if (announce) editor.setStatus(editor.t("status.left", { n: String(strokes) }));
}

async function sketchpad_toggle(): Promise<void> {
  if (sk) leave(true);
  else await enter();
}
registerHandler("sketchpad_toggle", serial(sketchpad_toggle));

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

async function stroke(dir: Dir): Promise<void> {
  if (!stillHere() || !sk) return;
  const [dr, dc] = STEP[dir];
  const from = { ...sk.pen };
  const to = { row: from.row + dr, col: from.col + dc };
  if (to.row < 0 || to.col < 0) {
    status(editor.t("note.edge"));
    return;
  }
  await ensureRow(to.row);
  if (sk.down && !sk.mark) {
    const cv = await canvasFor(Math.min(from.row, to.row), Math.max(from.row, to.row));
    if (cv) {
      if (sk.eraser) {
        cv.set(from.row, from.col, " ");
        cv.set(to.row, to.col, " ");
      } else {
        const b = brush();
        // A stroke that turns keeps its corner: the cell we leave gains
        // the new direction, the cell we enter gains the way back.
        cv.join(from.row, from.col, dir, b);
        cv.join(to.row, to.col, OPPOSITE[dir], b);
      }
      await cv.commit();
      sk.strokes++;
    }
  }
  sk.pen = to;
  sk.lastDir = dir;
  await showPen();
}

async function glide(dir: Dir): Promise<void> {
  if (!stillHere() || !sk) return;
  const [dr, dc] = STEP[dir];
  const to = { row: sk.pen.row + dr, col: sk.pen.col + dc };
  if (to.row < 0 || to.col < 0) {
    status(editor.t("note.edge"));
    return;
  }
  await ensureRow(to.row);
  sk.pen = to;
  sk.lastDir = dir;
  await showPen();
}

registerHandler("sketchpad_up", serial(() => stroke(N)));
registerHandler("sketchpad_down", serial(() => stroke(S)));
registerHandler("sketchpad_left", serial(() => stroke(W)));
registerHandler("sketchpad_right", serial(() => stroke(E)));
registerHandler("sketchpad_move_up", serial(() => glide(N)));
registerHandler("sketchpad_move_down", serial(() => glide(S)));
registerHandler("sketchpad_move_left", serial(() => glide(W)));
registerHandler("sketchpad_move_right", serial(() => glide(E)));

async function sketchpad_pen(): Promise<void> {
  if (!stillHere() || !sk) return;
  sk.down = !sk.down;
  await showPen();
}
registerHandler("sketchpad_pen", serial(sketchpad_pen));

async function sketchpad_brush(): Promise<void> {
  if (!stillHere() || !sk) return;
  sk.brush = (sk.brush + 1) % BRUSHES.length;
  sk.eraser = false;
  await showPen();
}
registerHandler("sketchpad_brush", serial(sketchpad_brush));

async function sketchpad_eraser(): Promise<void> {
  if (!stillHere() || !sk) return;
  sk.eraser = !sk.eraser;
  if (sk.eraser) sk.down = true;
  await showPen();
}
registerHandler("sketchpad_eraser", serial(sketchpad_eraser));

async function sketchpad_erase_here(): Promise<void> {
  if (!stillHere() || !sk) return;
  const cv = await canvasFor(sk.pen.row, sk.pen.row);
  if (cv) {
    cv.set(sk.pen.row, sk.pen.col, " ");
    await cv.commit();
  }
  await showPen();
}
registerHandler("sketchpad_erase_here", serial(sketchpad_erase_here));

async function sketchpad_arrow(): Promise<void> {
  if (!stillHere() || !sk) return;
  const idx = sk.lastDir === N ? 0 : sk.lastDir === E ? 1 : sk.lastDir === S ? 2 : 3;
  const cv = await canvasFor(sk.pen.row, sk.pen.row);
  if (cv) {
    cv.set(sk.pen.row, sk.pen.col, brush().heads[idx]);
    await cv.commit();
    sk.strokes++;
  }
  await showPen();
}
registerHandler("sketchpad_arrow", serial(sketchpad_arrow));

/** First press marks a corner; the second draws the rectangle between the
 *  mark and the pen, joining into any lines it crosses. */
async function sketchpad_box(): Promise<void> {
  if (!stillHere() || !sk) return;
  if (!sk.mark) {
    sk.mark = { ...sk.pen };
    await showPen();
    return;
  }
  const a = sk.mark;
  const b = sk.pen;
  sk.mark = null;
  const r0 = Math.min(a.row, b.row);
  const r1 = Math.max(a.row, b.row);
  const c0 = Math.min(a.col, b.col);
  const c1 = Math.max(a.col, b.col);
  if (r0 === r1 && c0 === c1) {
    await showPen();
    status(editor.t("note.box_tiny"));
    return;
  }
  const cv = await canvasFor(r0, r1);
  if (cv) {
    const br = brush();
    const hline = (r: number) => {
      for (let c = c0; c <= c1; c++) {
        cv.join(r, c, (c > c0 ? W : 0) | (c < c1 ? E : 0), br);
      }
    };
    const vline = (c: number) => {
      for (let r = r0; r <= r1; r++) {
        cv.join(r, c, (r > r0 ? N : 0) | (r < r1 ? S : 0), br);
      }
    };
    if (r0 === r1) hline(r0);
    else if (c0 === c1) vline(c0);
    else {
      hline(r0);
      hline(r1);
      vline(c0);
      vline(c1);
    }
    await cv.commit();
    sk.strokes++;
  }
  await showPen();
  status(editor.t("note.box_done", { w: String(c1 - c0 + 1), h: String(r1 - r0 + 1) }));
}
registerHandler("sketchpad_box", serial(sketchpad_box));

async function sketchpad_undo(): Promise<void> {
  if (!stillHere() || !sk) return;
  editor.executeAction("undo");
  await showPen();
}
registerHandler("sketchpad_undo", serial(sketchpad_undo));

async function sketchpad_escape(): Promise<void> {
  if (!sk) return;
  if (sk.mark) {
    sk.mark = null;
    await showPen();
    status(editor.t("note.box_cancel"));
    return;
  }
  leave(true);
}
registerHandler("sketchpad_escape", serial(sketchpad_escape));

function sketchpad_quit(): void {
  leave(true);
}
registerHandler("sketchpad_quit", serial(sketchpad_quit));

async function sketchpad_help(): Promise<void> {
  if (!stillHere()) return;
  legendOn = !legendOn;
  await showLegend();
  status();
}
registerHandler("sketchpad_help", serial(sketchpad_help));

// ---------------------------------------------------------------------------
// Labels: type over the page in replace mode
// ---------------------------------------------------------------------------

async function sketchpad_text(): Promise<void> {
  if (!stillHere() || !sk) return;
  sk.mark = null;
  sk.textHome = sk.pen.col;
  editor.setEditorMode(MODE_TEXT);
  await showPen();
}
registerHandler("sketchpad_text", serial(sketchpad_text));

async function sketchpad_text_done(): Promise<void> {
  if (!sk) return;
  sk.textHome = null;
  editor.setEditorMode(MODE_DRAW);
  await showPen();
}
registerHandler("sketchpad_text_done", serial(sketchpad_text_done));

async function typeChars(text: string): Promise<void> {
  if (!stillHere() || !sk) return;
  const chars = Array.from(text).filter((ch) => ch >= " " && ch !== "\x7f");
  if (chars.length === 0) return;
  const cv = await canvasFor(sk.pen.row, sk.pen.row);
  if (!cv) return;
  for (const ch of chars) {
    cv.set(sk.pen.row, sk.pen.col, ch);
    sk.pen.col++;
  }
  await cv.commit();
  await showPen();
}

async function sketchpad_text_back(): Promise<void> {
  if (!stillHere() || !sk || sk.pen.col === 0) return;
  sk.pen.col--;
  const cv = await canvasFor(sk.pen.row, sk.pen.row);
  if (cv) {
    cv.set(sk.pen.row, sk.pen.col, " ");
    await cv.commit();
  }
  await showPen();
}
registerHandler("sketchpad_text_back", serial(sketchpad_text_back));

async function sketchpad_text_newline(): Promise<void> {
  if (!stillHere() || !sk) return;
  const home = sk.textHome ?? sk.pen.col;
  await ensureRow(sk.pen.row + 1);
  sk.pen = { row: sk.pen.row + 1, col: home };
  await showPen();
}
registerHandler("sketchpad_text_newline", serial(sketchpad_text_newline));

function sketchpad_ignore(): void {
  status(editor.t("note.unbound"));
}
registerHandler("sketchpad_ignore", serial(sketchpad_ignore));

// Printable keys. In the text sub-mode they are typed over the page; in
// the drawing mode an unbound letter just reminds you of the keys.
function mode_text_input(args: { text: string }): Promise<void> | void {
  if (!sk || !args?.text) return;
  const mode = editor.getEditorMode();
  if (mode === MODE_TEXT) return serial(() => typeChars(args.text))();
  if (mode === MODE_DRAW) sketchpad_ignore();
}
registerHandler("mode_text_input", mode_text_input);

// ---------------------------------------------------------------------------
// Modes, commands
// ---------------------------------------------------------------------------

editor.defineMode(
  MODE_DRAW,
  [
    ["Up", "sketchpad_up"],
    ["Down", "sketchpad_down"],
    ["Left", "sketchpad_left"],
    ["Right", "sketchpad_right"],
    ["S-Up", "sketchpad_move_up"],
    ["S-Down", "sketchpad_move_down"],
    ["S-Left", "sketchpad_move_left"],
    ["S-Right", "sketchpad_move_right"],
    ["Space", "sketchpad_pen"],
    ["b", "sketchpad_brush"],
    ["e", "sketchpad_eraser"],
    ["x", "sketchpad_erase_here"],
    ["Delete", "sketchpad_erase_here"],
    ["r", "sketchpad_box"],
    ["a", "sketchpad_arrow"],
    ["t", "sketchpad_text"],
    ["Return", "sketchpad_text"],
    ["u", "sketchpad_undo"],
    ["C-z", "sketchpad_undo"],
    ["?", "sketchpad_help"],
    ["Escape", "sketchpad_escape"],
    ["q", "sketchpad_quit"],
    ["Backspace", "sketchpad_ignore"],
    ["Tab", "sketchpad_ignore"],
  ],
  false, // the buffer stays editable (we write to it)
  true, // unbound printable keys come to mode_text_input, not the page
  true, // everything else (save, palette, splits…) works as usual
  true, // a stroke settles before the next key is read
);

editor.defineMode(
  MODE_TEXT,
  [
    ["Escape", "sketchpad_text_done"],
    ["Return", "sketchpad_text_newline"],
    ["Backspace", "sketchpad_text_back"],
    ["Up", "sketchpad_move_up"],
    ["Down", "sketchpad_move_down"],
    ["Left", "sketchpad_move_left"],
    ["Right", "sketchpad_move_right"],
    ["S-Up", "sketchpad_move_up"],
    ["S-Down", "sketchpad_move_down"],
    ["S-Left", "sketchpad_move_left"],
    ["S-Right", "sketchpad_move_right"],
    ["Tab", "sketchpad_ignore"],
  ],
  false,
  true,
  true,
  true,
);

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "sketchpad_toggle", null);
