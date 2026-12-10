/// <reference path="./lib/fresh.d.ts" />

// Cellular Automaton — your code, as a toy.
//
// A port of the much-loved Neovim joke plugin cellular-automaton.nvim
// (https://github.com/Eandrju/cellular-automaton.nvim), plus a seasonal
// extra. Run a command and the text on screen comes alive, keeping its
// syntax colours:
//
//   Make It Rain   every character crumbles and falls like sand
//   Game of Life   characters are cells; Conway's rules decide who lives
//   Let It Snow    snow drifts down and piles up on top of your code
//
// Your file is never touched. The plugin copies what is visible into a
// throwaway view in the same pane and animates that; q / Esc / Enter /
// Space puts your buffer back exactly as it was.

const editor = getEditor();

type RGB = [number, number, number];

interface Cell {
  ch: string; // " " = empty
  fg: RGB | null;
  bold: boolean;
  snow: number; // 0 = not snow, 1..5 = settled snow depth (thin layer → full block)
  cap?: boolean; // snow resting directly on a line of text: stays a thin cap
}

interface Flake {
  x: number;
  y: number; // float rows
  vy: number;
  ch: string;
  ledge: number; // last line of text this flake met, and whether it stuck there
  caught: boolean;
}

type Kind = "rain" | "life" | "snow";

interface Run {
  kind: Kind;
  splitId: number;
  origBuffer: number;
  viewBuffer: number;
  w: number;
  h: number;
  vp: ViewportInfo; // the source pane's view when the animation started
  gutter: string[]; // per row: a copy of the source pane's line-number gutter
  grid: Cell[][];
  flakes: Flake[];
  frame: number;
  still: number; // frames in a row with nothing changing
  timer: number | null;
  seen: Map<string, number>; // game of life: board hashes → frame seen
  finished: boolean;
}

let run: Run | null = null;
let starting = false;

const TAB_WIDTH = 4;
const FRAME_MS: Record<Kind, number> = { rain: 45, life: 110, snow: 70 };
const SNOW_LEVELS = ["▁", "▂", "▄", "▆", "█"]; // depth 1..5
const SNOW_RGB: RGB = [235, 242, 255];
const FLAKE_CHARS = ["*", "·", "•", "❄", "*", "·"];
// Theme key for gutter numbers. Joined at runtime so `fresh --cmd script check`
// doesn't mistake the string for an `editor.*` API call.
const LINE_NUMBER_FG = ["editor", "line_number_fg"].join(".");
const CAP_DEPTH = 2; // snow on a line of text stays a thin cap ("▂")
const LEDGE_CATCH = 0.4; // share of flakes a line of text catches
const FLAKE_RGB: RGB[] = [[255, 255, 255], [200, 225, 255], [170, 205, 255]];

const t = (key: string, params?: Record<string, string>): string => editor.t(key, params);

// --------------------------------------------------------------------------
// Snapshot the visible text (with syntax colours) into a grid
// --------------------------------------------------------------------------

function emptyCell(): Cell {
  return { ch: " ", fg: null, bold: false, snow: 0 };
}

function utf8Len(cp: number): number {
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

async function snapshot(bufferId: number, vp: ViewportInfo, w: number, h: number): Promise<Cell[][]> {
  const len = editor.getBufferLength(bufferId);
  const start = Math.max(0, Math.min(vp.topByte, len));
  // Enough bytes for h lines of generous length; we cut to h lines below.
  const end = Math.min(len, start + Math.max(4096, h * (vp.leftColumn + w + 1) * 4));
  const text = start < end ? await editor.getBufferText(bufferId, start, end) : "";
  let spans: TsHighlightSpan[] = [];
  try {
    if (start < end) spans = await editor.getHighlights(bufferId, start, end);
  } catch (_e) {
    spans = [];
  }
  spans.sort((a, b) => a.start - b.start);

  const grid: Cell[][] = [];
  let byte = start;
  let spanIdx = 0;
  const lines = text.split("\n");
  for (let row = 0; row < h; row++) {
    const cells: Cell[] = [];
    for (let i = 0; i < w; i++) cells.push(emptyCell());
    if (row < lines.length) {
      const line = lines[row];
      let col = 0;
      for (const ch of line) {
        const cp = ch.codePointAt(0) ?? 32;
        const b = byte;
        byte += utf8Len(cp);
        if (ch === "\r") continue;
        if (ch === "\t") {
          col += TAB_WIDTH - (col % TAB_WIDTH);
          continue;
        }
        const cw = cp < 0x7f ? 1 : editor.charWidth(cp);
        if (cw <= 0) continue;
        const x = col - vp.leftColumn;
        col += cw;
        if (cw !== 1 || x < 0 || x >= w || ch === " ") continue;
        while (spanIdx < spans.length && spans[spanIdx].end <= b) spanIdx++;
        let fg: RGB | null = null;
        let bold = false;
        for (let s = spanIdx; s < spans.length && spans[s].start <= b; s++) {
          if (spans[s].end > b) {
            fg = spans[s].color;
            bold = spans[s].bold;
          }
        }
        cells[x] = { ch, fg, bold, snow: 0 };
      }
      byte += 1; // the newline
    }
    grid.push(cells);
  }
  return grid;
}

/** Rebuild the gutter text ("  12 │ ") the source pane shows for each row. */
async function gutterRows(vp: ViewportInfo): Promise<string[]> {
  const cfg = editor.getConfig() as Record<string, { line_numbers?: boolean } | undefined> | null;
  const editorCfg = cfg ? cfg["editor"] : undefined;
  if (editorCfg && editorCfg.line_numbers === false) return [];
  const total = Math.max(1, (await editor.getBufferLineCount()) ?? 1);
  const digits = String(total).length;
  const rows: string[] = [];
  for (let row = 0; row < vp.height; row++) {
    const n = vp.topLine === null ? null : vp.topLine + row + 1;
    const label = n !== null && n <= total ? String(n) : "";
    rows.push("  " + label.padStart(digits) + " │ ");
  }
  return rows;
}

// --------------------------------------------------------------------------
// Rendering
// --------------------------------------------------------------------------

function sameStyle(a: Cell, b: Cell): boolean {
  if (a.snow || b.snow) return a.snow > 0 && b.snow > 0;
  if (a.bold !== b.bold) return false;
  if (a.fg === b.fg) return true;
  if (!a.fg || !b.fg) return false;
  return a.fg[0] === b.fg[0] && a.fg[1] === b.fg[1] && a.fg[2] === b.fg[2];
}

function render(r: Run): TextPropertyEntry[] {
  // Overlay falling flakes on a copy of the row characters.
  const flakeAt = new Map<number, Flake>();
  for (const f of r.flakes) {
    const y = Math.floor(f.y);
    if (y >= 0 && y < r.h) flakeAt.set(y * r.w + f.x, f);
  }
  const entries: TextPropertyEntry[] = [];
  for (let y = 0; y < r.h; y++) {
    const row = r.grid[y];
    const cells: Cell[] = [];
    for (let x = 0; x < r.w; x++) {
      const f = flakeAt.get(y * r.w + x);
      if (f && row[x].ch === " ") {
        cells.push({ ch: f.ch, fg: FLAKE_RGB[(f.x + y) % FLAKE_RGB.length], bold: false, snow: 0 });
      } else {
        cells.push(row[x]);
      }
    }
    let last = cells.length;
    while (last > 0 && cells[last - 1].ch === " ") last--;
    const prefix = r.gutter[y] ?? "";
    const off = prefix.length;
    let text = prefix;
    const overlays: InlineOverlay[] = [];
    if (off > 0) overlays.push({ start: 0, end: off, unit: "char", style: { fg: LINE_NUMBER_FG } });
    let runStart = 0;
    for (let x = 0; x < last; x++) {
      text += cells[x].ch;
      if (x === last - 1 || !sameStyle(cells[x], cells[x + 1])) {
        const c = cells[x];
        if (c.snow) {
          overlays.push({ start: off + runStart, end: off + x + 1, unit: "char", style: { fg: SNOW_RGB } });
        } else if (c.fg) {
          overlays.push({ start: off + runStart, end: off + x + 1, unit: "char", style: { fg: c.fg, bold: c.bold } });
        }
        runStart = x + 1;
      }
    }
    entries.push({ text: text + "\n", inlineOverlays: overlays });
  }
  return entries;
}

// --------------------------------------------------------------------------
// Animations
// --------------------------------------------------------------------------

function isEmpty(r: Run, x: number, y: number): boolean {
  return x >= 0 && x < r.w && y >= 0 && y < r.h && r.grid[y][x].ch === " ";
}

/** Make It Rain: characters fall like sand, sliding off each other. */
function stepRain(r: Run): boolean {
  let moved = false;
  const g = r.grid;
  // Warm-up: in the first frames only some letters let go, so the text
  // visibly crumbles from the bottom up instead of dropping as a block.
  const letGo = Math.min(1, 0.04 + r.frame * 0.012);
  for (let y = r.h - 2; y >= 0; y--) {
    const leftFirst = Math.random() < 0.5;
    for (let i = 0; i < r.w; i++) {
      const x = leftFirst ? i : r.w - 1 - i;
      const c = g[y][x];
      // Rows are swept bottom-up and letters only move down, so a letter
      // that moved this frame is never visited twice.
      if (c.ch === " ") continue;
      if (Math.random() > letGo) continue;
      let nx = -1;
      if (isEmpty(r, x, y + 1)) {
        nx = x;
      } else {
        const dir = Math.random() < 0.5 ? -1 : 1;
        if (isEmpty(r, x + dir, y + 1) && isEmpty(r, x + dir, y)) nx = x + dir;
        else if (isEmpty(r, x - dir, y + 1) && isEmpty(r, x - dir, y)) nx = x - dir;
      }
      if (nx >= 0) {
        g[y + 1][nx] = c;
        g[y][x] = emptyCell();
        moved = true;
      }
    }
  }
  return moved;
}

/** Game of Life: non-blank characters are alive. Births borrow a parent's glyph and colour. */
function stepLife(r: Run): boolean {
  const g = r.grid;
  const next: Cell[][] = [];
  let changed = false;
  for (let y = 0; y < r.h; y++) {
    const row: Cell[] = [];
    for (let x = 0; x < r.w; x++) {
      const parents: Cell[] = [];
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const yy = y + dy;
          const xx = x + dx;
          if (yy < 0 || yy >= r.h || xx < 0 || xx >= r.w) continue;
          if (g[yy][xx].ch !== " ") parents.push(g[yy][xx]);
        }
      }
      const alive = g[y][x].ch !== " ";
      const n = parents.length;
      if (alive && (n === 2 || n === 3)) {
        row.push(g[y][x]);
      } else if (!alive && n === 3) {
        const p = parents[Math.floor(Math.random() * 3)];
        row.push({ ch: p.ch, fg: p.fg, bold: p.bold, snow: 0 });
        changed = true;
      } else {
        if (alive) changed = true;
        row.push(alive ? emptyCell() : g[y][x]);
      }
    }
    next.push(row);
  }
  r.grid = next;
  // Detect oscillators (blinkers, still lifes): stop when a board repeats.
  let hash = "";
  for (const row of next) for (const c of row) hash += c.ch === " " ? "0" : "1";
  const seenAt = r.seen.get(hash);
  r.seen.set(hash, r.frame);
  if (r.seen.size > 64) r.seen.delete(r.seen.keys().next().value as string);
  if (seenAt !== undefined && r.frame - seenAt <= 12) return false;
  return changed;
}

/** A blank between two letters on the same row: snow caps words, it doesn't fill them. */
function newSnow(): Cell {
  return { ch: SNOW_LEVELS[0], fg: SNOW_RGB, bold: false, snow: 1 };
}

function maxDepth(c: Cell): number {
  return c.cap ? CAP_DEPTH : SNOW_LEVELS.length;
}

function isWordGap(r: Run, x: number, y: number): boolean {
  if (y < 0 || y >= r.h || x <= 0 || x >= r.w - 1) return false;
  const row = r.grid[y];
  const l = row[x - 1];
  const rr = row[x + 1];
  return l.ch !== " " && !l.snow && rr.ch !== " " && !rr.snow;
}

/** Let It Snow: flakes drift down and settle on top of whatever is below. */
function stepSnow(r: Run): boolean {
  const g = r.grid;
  // Spawn — gentle at first, then a proper snowfall.
  const rate = Math.min(0.09, 0.02 + r.frame * 0.0008) * r.w;
  let spawn = Math.floor(rate) + (Math.random() < rate % 1 ? 1 : 0);
  while (spawn-- > 0) {
    r.flakes.push({
      x: Math.floor(Math.random() * r.w),
      y: -Math.random(),
      vy: 0.25 + Math.random() * 0.35,
      ch: FLAKE_CHARS[Math.floor(Math.random() * FLAKE_CHARS.length)],
      ledge: -1,
      caught: false,
    });
  }
  const wind = Math.sin(r.frame / 40) * 0.35;
  const alive: Flake[] = [];
  let full = true;
  for (const f of r.flakes) {
    const oldY = Math.floor(f.y);
    f.y += f.vy;
    if (Math.random() < Math.abs(wind) * 0.5) {
      const nx = f.x + (wind > 0 ? 1 : -1);
      if (nx >= 0 && nx < r.w && (oldY < 0 || g[oldY][nx].ch === " ")) f.x = nx;
    }
    const y = Math.floor(f.y);
    // Walk down cell by cell so a fast flake can't skip over a ledge.
    // Lines of text are ledges: each catches some flakes (a snow cap on the
    // line), and the rest drift on behind the letters to the lines below.
    let landed = false;
    for (let yy = Math.max(0, oldY); yy <= Math.min(y, r.h - 1); yy++) {
      const here = g[yy][f.x];
      if (here.snow) {
        if (here.snow < maxDepth(here)) {
          here.snow++;
          here.ch = SNOW_LEVELS[here.snow - 1];
        } else if (!here.cap && yy > 0 && g[yy - 1][f.x].ch === " " && !isWordGap(r, f.x, yy - 1)) {
          g[yy - 1][f.x] = newSnow();
        }
        landed = true;
        break;
      }
      if (here.ch !== " " || isWordGap(r, f.x, yy)) continue; // behind a letter
      if (yy + 1 >= r.h) {
        g[yy][f.x] = newSnow();
        landed = true;
        break;
      }
      const below = g[yy + 1][f.x];
      if (below.snow && below.snow < maxDepth(below)) {
        below.snow++;
        below.ch = SNOW_LEVELS[below.snow - 1];
        landed = true;
        break;
      }
      if (below.cap) {
        // A cap on a line of text is full: the flake melts.
        landed = true;
        break;
      }
      if (below.snow) {
        // Landing on a full drift: slide off sideways if there is a lower
        // spot next to it, so snow spreads into drifts instead of towers.
        const d = Math.random() < 0.5 ? -1 : 1;
        let slid = false;
        for (const nx of [f.x + d, f.x - d]) {
          if (nx >= 0 && nx < r.w && g[yy][nx].ch === " " && g[yy + 1][nx].ch === " ") {
            f.x = nx;
            f.y = yy + 0.5;
            slid = true;
            break;
          }
        }
        if (slid) break;
        g[yy][f.x] = newSnow();
        landed = true;
        break;
      }
      if (below.ch !== " " || isWordGap(r, f.x, yy + 1)) {
        if (f.ledge !== yy + 1) {
          f.ledge = yy + 1;
          f.caught = Math.random() < LEDGE_CATCH;
        }
        if (f.caught) {
          g[yy][f.x] = { ...newSnow(), cap: !below.snow };
          landed = true;
          break;
        }
      }
    }
    if (!landed && Math.floor(f.y) < r.h) alive.push(f);
  }
  r.flakes = alive;
  for (let x = 0; x < r.w && full; x++) if (g[0][x].ch === " ") full = false;
  return !full;
}

// --------------------------------------------------------------------------
// Lifecycle
// --------------------------------------------------------------------------

async function start(kind: Kind): Promise<void> {
  if (starting) return;
  // Switching animations: the pane still shows the old animation, so start
  // over from the buffer and view it replaced, not from the animation.
  const prev = run;
  if (prev) stop(false);
  starting = true;
  try {
    const bufferId = prev ? prev.origBuffer : editor.getActiveBufferId();
    const splitId = prev ? prev.splitId : editor.getActiveSplitId();
    const vp = prev ? prev.vp : editor.getViewport();
    if (!vp || vp.width < 4 || vp.height < 2) {
      editor.setStatus(t("status.too_small"));
      return;
    }
    // The viewport width includes the line-number gutter. Draw a static copy
    // of it so the hand-over from your buffer to the animation is seamless.
    const gutter = prev ? prev.gutter : await gutterRows(vp);
    const w = Math.max(1, vp.width - (gutter[0] ?? "").length);
    const h = vp.height;
    const grid = await snapshot(bufferId, vp, w, h);
    const hasText = grid.some((row) => row.some((c) => c.ch !== " "));
    if (!hasText && kind !== "snow") {
      editor.setStatus(t("status.nothing"));
      return;
    }
    const name = `*${t("buffer." + kind)}*`;
    const res = await editor.createVirtualBufferInExistingSplit({
      name,
      splitId,
      mode: "cellular-automaton",
      readOnly: true,
      editingDisabled: true,
      showLineNumbers: false,
      showCursors: false,
      lineWrap: false,
      entries: [],
    });
    run = {
      kind,
      splitId,
      origBuffer: bufferId,
      viewBuffer: res.bufferId,
      w,
      h,
      vp,
      gutter,
      grid,
      flakes: [],
      frame: 0,
      still: 0,
      timer: null,
      seen: new Map(),
      finished: false,
    };
    editor.setVirtualBufferContent(run.viewBuffer, render(run) as unknown as Record<string, unknown>[]);
    run.timer = editor.setInterval(FRAME_MS[kind], "cellular_automaton_tick");
    editor.setStatus(t("status.running", { name: t("anim." + kind) }));
  } finally {
    starting = false;
  }
}

function tick(): void {
  const r = run;
  if (!r || r.finished) return;
  r.frame++;
  const changed = r.kind === "rain" ? stepRain(r) : r.kind === "life" ? stepLife(r) : stepSnow(r);
  const ok = editor.setVirtualBufferContent(r.viewBuffer, render(r) as unknown as Record<string, unknown>[]);
  if (!ok) {
    // The view was closed from under us (tab closed, split gone).
    stop(false);
    return;
  }
  r.still = changed ? 0 : r.still + 1;
  const limit = r.kind === "life" ? 1 : 20;
  const tooLong = r.frame > (r.kind === "life" ? 600 : 3000);
  if (r.still >= limit || tooLong) {
    r.finished = true;
    if (r.timer !== null) editor.clearInterval(r.timer);
    r.timer = null;
    editor.setStatus(t("status.done", { name: t("anim." + r.kind), frames: String(r.frame) }));
  }
}

function stop(announce: boolean): void {
  const r = run;
  if (!r) return;
  run = null;
  if (r.timer !== null) editor.clearInterval(r.timer);
  editor.setSplitBuffer(r.splitId, r.origBuffer);
  editor.closeBuffer(r.viewBuffer, true);
  if (announce) editor.setStatus(t("status.restored"));
}

function onBufferClosed(data: { buffer_id: number }): void {
  if (run && data && data.buffer_id === run.viewBuffer) {
    if (run.timer !== null) editor.clearInterval(run.timer);
    run = null;
  }
}

async function makeItRain(): Promise<void> {
  await start("rain");
}
async function gameOfLife(): Promise<void> {
  await start("life");
}
async function letItSnow(): Promise<void> {
  await start("snow");
}
function stopCommand(): void {
  if (!run) {
    editor.setStatus(t("status.idle"));
    return;
  }
  stop(true);
}

registerHandler("cellular_automaton_rain", makeItRain);
registerHandler("cellular_automaton_life", gameOfLife);
registerHandler("cellular_automaton_snow", letItSnow);
registerHandler("cellular_automaton_stop", stopCommand);
registerHandler("cellular_automaton_tick", tick);
registerHandler("cellular_automaton_buffer_closed", onBufferClosed);

editor.defineMode(
  "cellular-automaton",
  [
    ["q", "cellular_automaton_stop"],
    ["Escape", "cellular_automaton_stop"],
    ["Return", "cellular_automaton_stop"],
    ["Space", "cellular_automaton_stop"],
  ],
  true,
);

editor.registerCommand("%cmd.rain", "%cmd.rain_desc", "cellular_automaton_rain");
editor.registerCommand("%cmd.life", "%cmd.life_desc", "cellular_automaton_life");
editor.registerCommand("%cmd.snow", "%cmd.snow_desc", "cellular_automaton_snow");
editor.registerCommand("%cmd.stop", "%cmd.stop_desc", "cellular_automaton_stop");

editor.on("buffer_closed", "cellular_automaton_buffer_closed");
