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
  snow: number; // 0 = not snow, 1..SNOW_LEVELS.length = settled depth (thin layer → full block)
}

interface Flake {
  x: number;
  y: number; // float rows
  vy: number;
  ch: string;
  fg: RGB;
  ledge: number; // last line of text this flake met, and whether it stuck there
  caught: boolean;
}

/** A kind of falling flake: its glyphs, speed range and colour. */
interface FlakeKind {
  chars: string[];
  speed: [number, number];
  fg: RGB;
  weight: number; // share of flakes of this kind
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
  flakeKinds: FlakeKind[]; // let it snow: picked once, by the Nerd Font setting
  finished: boolean;
}

let run: Run | null = null;
let starting = false;

const TAB_WIDTH = 4;
const FRAME_MS: Record<Kind, number> = { rain: 45, life: 110, snow: 70 };
// Settled snow, one eighth of a cell at a time.
const SNOW_LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const SNOW_RGB: RGB = [240, 246, 255]; // the surface of a drift
const SNOW_SHADE: RGB = [196, 212, 236]; // snow buried under more snow
// The two ends of a drift, rounded off instead of square.
const DRIFT_RISE = "◢";
const DRIFT_FALL = "◣";
// Theme key for gutter numbers. Joined at runtime so `fresh --cmd script check`
// doesn't mistake the string for an `editor.*` API call.
const LINE_NUMBER_FG = ["editor", "line_number_fg"].join(".");
const LEDGE_CATCH = 0.6; // share of flakes a line of text catches
const GUTTER_SEPARATOR = " │ "; // what Fresh draws after the line numbers…
const GUTTER_PAD = " "; // …or, when the theme turns the separator off, this

// Far flakes are small, dim and slow; near ones are big, bright and quick.
const FLAKES_PLAIN: FlakeKind[] = [
  { chars: ["·", "∙"], speed: [0.15, 0.3], fg: [150, 175, 215], weight: 4 },
  { chars: ["•", "*", "+"], speed: [0.25, 0.45], fg: [200, 222, 255], weight: 3 },
  { chars: ["❄", "❅", "❆", "✻", "✼"], speed: [0.4, 0.6], fg: [255, 255, 255], weight: 2 },
];
// With a Nerd Font, the big flakes are its snowflake glyphs: Font Awesome
// (U+F2DC), Weather Icons (U+E36F, Nerd Fonts' home for wi-snowflake-cold)
// and Material Design (U+F0717, U+F0F2A).
const FLAKES_NERD: FlakeKind[] = [
  { chars: ["·", "∙"], speed: [0.15, 0.3], fg: [150, 175, 215], weight: 4 },
  { chars: ["•", "*"], speed: [0.25, 0.45], fg: [200, 222, 255], weight: 3 },
  { chars: ["\u{f2dc}", "\u{e36f}", "\u{f0717}", "\u{f0f2a}"], speed: [0.4, 0.6], fg: [255, 255, 255], weight: 2 },
];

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

interface ConfigView {
  theme?: string;
  editor?: { line_numbers?: boolean; nerd_font_icons?: boolean };
}

function config(): ConfigView {
  return (editor.getConfig() as ConfigView | null) ?? {};
}

/**
 * Whether the active theme draws the `│` between the line numbers and the
 * text. Themes such as "quiet" turn it off (`chrome.gutter_separator`), and a
 * theme that `extends` another inherits the setting. Fresh's default is on.
 */
function gutterSeparatorDrawn(): boolean {
  let name = config().theme;
  for (let hops = 0; name && hops < 8; hops++) {
    const data = editor.getThemeData(name) as {
      extends?: string;
      chrome?: { gutter_separator?: boolean };
    } | null;
    if (!data) break;
    const drawn = data.chrome?.gutter_separator;
    if (typeof drawn === "boolean") return drawn;
    name = data.extends;
  }
  return true;
}

/**
 * Rebuild the gutter text the source pane shows for each row: the indicator
 * column, the line number right-aligned in max(digits + 1, 2) columns, then
 * the theme's separator (" │ ", or a single space when it has none).
 */
async function gutterRows(vp: ViewportInfo): Promise<string[]> {
  if (config().editor?.line_numbers === false) return [];
  const total = Math.max(1, (await editor.getBufferLineCount()) ?? 1);
  const width = Math.max(String(total).length + 1, 2);
  const sep = gutterSeparatorDrawn() ? GUTTER_SEPARATOR : GUTTER_PAD;
  const rows: string[] = [];
  for (let row = 0; row < vp.height; row++) {
    const n = vp.topLine === null ? null : vp.topLine + row + 1;
    const label = n !== null && n <= total ? String(n) : "";
    rows.push(" " + label.padStart(width) + sep);
  }
  return rows;
}

// --------------------------------------------------------------------------
// Rendering
// --------------------------------------------------------------------------

function sameStyle(a: Cell, b: Cell): boolean {
  if (a.snow || b.snow) return a.snow > 0 && b.snow > 0 && a.fg === b.fg;
  if (a.bold !== b.bold) return false;
  if (a.fg === b.fg) return true;
  if (!a.fg || !b.fg) return false;
  return a.fg[0] === b.fg[0] && a.fg[1] === b.fg[1] && a.fg[2] === b.fg[2];
}

/**
 * How a settled snow cell is drawn. Snow under more snow is shaded a little
 * blue; the top of a drift is bright. A full cell at the end of a drift is
 * drawn as a wedge, so drifts have sloped ends instead of square ones.
 */
function snowLook(r: Run, x: number, y: number): Cell {
  const c = r.grid[y][x];
  const buried = y > 0 && r.grid[y - 1][x].snow > 0;
  let ch = c.ch;
  if (!buried && c.snow >= SNOW_LEVELS.length) {
    const left = x > 0 && r.grid[y][x - 1].snow > 0;
    const right = x < r.w - 1 && r.grid[y][x + 1].snow > 0;
    if (!left && right) ch = DRIFT_RISE;
    else if (left && !right) ch = DRIFT_FALL;
  }
  return { ch, fg: buried ? SNOW_SHADE : SNOW_RGB, bold: false, snow: c.snow };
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
        cells.push({ ch: f.ch, fg: f.fg, bold: false, snow: 0 });
      } else if (row[x].snow) {
        cells.push(snowLook(r, x, y));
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
          overlays.push({ start: off + runStart, end: off + x + 1, unit: "char", style: { fg: c.fg ?? SNOW_RGB } });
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

function newSnow(): Cell {
  return { ch: SNOW_LEVELS[0], fg: SNOW_RGB, bold: false, snow: 1 };
}

/** Add one layer to settled snow; false when it is already a full block. */
function deepen(c: Cell): boolean {
  if (c.snow >= SNOW_LEVELS.length) return false;
  c.snow++;
  c.ch = SNOW_LEVELS[c.snow - 1];
  return true;
}

/**
 * Where snow arriving in column `x` at row `y` would come to rest: the cell
 * that gets the snow, and its surface height in eighths of a cell from the
 * top of the pane (bigger is lower). "edge" when there is nothing under the
 * cell to hold it; null when the column is blocked there.
 */
type Spot = { y: number; p: number } | "edge" | null;

function spot(r: Run, x: number, y: number): Spot {
  if (x < 0 || x >= r.w || y < 0 || y >= r.h) return null;
  const full = SNOW_LEVELS.length;
  const c = r.grid[y][x];
  if (c.snow) return c.snow < full ? { y, p: y * 8 + 8 - c.snow } : null;
  if (!isOpen(r, x, y)) return null;
  if (y + 1 >= r.h) return { y, p: y * 8 + 8 };
  const b = r.grid[y + 1][x];
  if (b.snow) return b.snow < full ? { y: y + 1, p: y * 8 + 16 - b.snow } : { y, p: y * 8 + 8 };
  if (b.ch !== " " || isWordGap(r, x, y + 1)) return { y, p: y * 8 + 8 }; // resting on text
  return "edge";
}

/**
 * Settle a flake that reached snow or a surface at (`x`, `y`). Snow slides
 * down to a neighbour more than a third of a cell lower, a few times, so it
 * builds smooth drifts instead of single-column towers; at the end of a
 * ledge it sometimes tumbles off and keeps falling. True when it settled
 * (or melted on a full, enclosed spot), false when it fell on.
 */
function settle(r: Run, f: Flake, x: number, y: number): boolean {
  let here = spot(r, x, y);
  if (!here || here === "edge") return true; // nowhere to rest: it melts
  for (let step = 0; step < 4; step++) {
    const d = Math.random() < 0.5 ? -1 : 1;
    let moved = false;
    for (const nx of [x + d, x - d]) {
      const next = spot(r, nx, here.y);
      if (next === "edge") {
        if (Math.random() < 0.5) {
          f.x = nx;
          f.y = here.y + 0.5;
          f.ledge = -1;
          return false;
        }
        continue;
      }
      if (next && next.p > here.p + 2) {
        x = nx;
        here = next;
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }
  const c = r.grid[here.y][x];
  if (!c.snow) r.grid[here.y][x] = newSnow();
  else deepen(c);
  return true;
}

/** A blank between two letters on the same row: snow caps words, it doesn't fill them. */
function isWordGap(r: Run, x: number, y: number): boolean {
  if (y < 0 || y >= r.h || x <= 0 || x >= r.w - 1) return false;
  const row = r.grid[y];
  const l = row[x - 1];
  const rr = row[x + 1];
  return l.ch !== " " && !l.snow && rr.ch !== " " && !rr.snow;
}

/** A free cell snow can settle in. */
function isOpen(r: Run, x: number, y: number): boolean {
  return isEmpty(r, x, y) && !isWordGap(r, x, y);
}

/**
 * The flake kinds this terminal can show: Nerd Font snowflakes when
 * `editor.nerd_font_icons` is on, plain Unicode otherwise. Any glyph that
 * isn't one column wide is dropped, so a flake never pushes text sideways.
 */
function flakeKinds(): FlakeKind[] {
  const kinds = config().editor?.nerd_font_icons ? FLAKES_NERD : FLAKES_PLAIN;
  const usable: FlakeKind[] = [];
  for (const k of kinds) {
    const chars = k.chars.filter((ch) => editor.charWidth(ch.codePointAt(0) ?? 32) === 1);
    if (chars.length > 0) usable.push({ ...k, chars });
  }
  return usable.length > 0 ? usable : [{ chars: ["*"], speed: [0.25, 0.5], fg: [255, 255, 255], weight: 1 }];
}

function newFlake(r: Run): Flake {
  const total = r.flakeKinds.reduce((sum, k) => sum + k.weight, 0);
  let pick = Math.random() * total;
  let kind = r.flakeKinds[0];
  for (const k of r.flakeKinds) {
    pick -= k.weight;
    if (pick < 0) {
      kind = k;
      break;
    }
  }
  const [lo, hi] = kind.speed;
  return {
    x: Math.floor(Math.random() * r.w),
    y: -Math.random(),
    vy: lo + Math.random() * (hi - lo),
    ch: kind.chars[Math.floor(Math.random() * kind.chars.length)],
    fg: kind.fg,
    ledge: -1,
    caught: false,
  };
}

/**
 * Let It Snow: flakes drift down and settle on whatever is below — the
 * bottom of the screen, a line of text, or snow that is already there — and
 * the drifts keep growing upwards.
 */
function stepSnow(r: Run): boolean {
  const g = r.grid;
  // Spawn — gentle at first, then a proper snowfall.
  const rate = Math.min(0.09, 0.02 + r.frame * 0.0008) * r.w;
  let spawn = Math.floor(rate) + (Math.random() < rate % 1 ? 1 : 0);
  while (spawn-- > 0) r.flakes.push(newFlake(r));
  const wind = Math.sin(r.frame / 40) * 0.35;
  const alive: Flake[] = [];
  for (const f of r.flakes) {
    const oldY = Math.floor(f.y);
    f.y += f.vy;
    if (Math.random() < Math.abs(wind) * 0.5) {
      const nx = f.x + (wind > 0 ? 1 : -1);
      if (nx >= 0 && nx < r.w && (oldY < 0 || g[oldY][nx].ch === " ")) f.x = nx;
    }
    const y = Math.floor(f.y);
    // Walk down cell by cell so a fast flake can't skip over a ledge.
    // Lines of text are ledges: each catches some flakes, and the rest drift
    // on behind the letters to the lines below.
    let landed = false;
    for (let yy = Math.max(0, oldY); yy <= Math.min(y, r.h - 1); yy++) {
      const here = g[yy][f.x];
      if (here.snow) {
        // Fell into a drift: settle on its surface (or above it, if full).
        landed = settle(r, f, f.x, here.snow < SNOW_LEVELS.length ? yy : yy - 1);
        break;
      }
      if (here.ch !== " " || isWordGap(r, f.x, yy)) continue; // behind a letter
      const below = yy + 1 < r.h ? g[yy + 1][f.x] : null;
      if (!below || below.snow) {
        landed = settle(r, f, f.x, yy);
        break;
      }
      if (below.ch !== " " || isWordGap(r, f.x, yy + 1)) {
        if (f.ledge !== yy + 1) {
          f.ledge = yy + 1;
          f.caught = Math.random() < LEDGE_CATCH;
        }
        if (f.caught) {
          landed = settle(r, f, f.x, yy);
          break;
        }
      }
    }
    if (!landed && Math.floor(f.y) < r.h) alive.push(f);
  }
  r.flakes = alive;
  // Done once the top row has nowhere left for snow to settle. Gaps between
  // the letters of a word never fill, so they don't count.
  for (let x = 0; x < r.w; x++) if (isOpen(r, x, 0)) return true;
  return false;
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
      flakeKinds: kind === "snow" ? flakeKinds() : [],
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
