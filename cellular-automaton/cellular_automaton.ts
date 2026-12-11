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
// It takes over the whole editor: every split on screen comes alive at
// once, each in its own pane. Your files are never touched. The plugin
// copies each pane exactly as the editor drew it (editor.getRenderedRows():
// wrapped lines, gutter, colours and all) into a throwaway view in that
// pane and animates that; q / Esc / Enter / Space puts every pane back
// exactly as it was.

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

/** One row of the source pane's gutter, as text plus its colours. */
interface GutterRow {
  text: string;
  overlays: InlineOverlay[];
}

/** One animated pane. */
interface Run {
  kind: Kind;
  splitId: number;
  origBuffer: number;
  viewBuffer: number;
  w: number;
  h: number;
  pane: RenderedPane; // the source pane as drawn when the animation started
  gutter: GutterRow[]; // per row: the source pane's gutter, cell for cell
  grid: Cell[][];
  flakes: Flake[];
  frame: number;
  still: number; // frames in a row with nothing changing
  seen: Map<string, number>; // game of life: board hashes → frame seen
  flakeKinds: FlakeKind[]; // let it snow: picked once, by the Nerd Font setting
  finished: boolean;
}

/** The animation running across the editor: one Run per pane, one timer. */
interface Show {
  kind: Kind;
  runs: Run[];
  focus: number; // the split that had focus, which gets it back
  timer: number | null;
  frame: number;
  finished: boolean;
}

let show: Show | null = null;
let starting = false;

const FRAME_MS: Record<Kind, number> = { rain: 45, life: 110, snow: 70 };
// Settled snow, one eighth of a cell at a time.
const SNOW_LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const SNOW_RGB: RGB = [240, 246, 255]; // the surface of a drift
const SNOW_SHADE: RGB = [196, 212, 236]; // snow buried under more snow
// The two ends of a drift, rounded off instead of square.
const DRIFT_RISE = "◢";
const DRIFT_FALL = "◣";
const LEDGE_CATCH = 0.6; // share of flakes a line of text catches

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
// The pane as the editor drew it
// --------------------------------------------------------------------------

function emptyCell(): Cell {
  return { ch: " ", fg: null, bold: false, snow: 0 };
}

interface ConfigView {
  editor?: { nerd_font_icons?: boolean };
}

function config(): ConfigView {
  return (editor.getConfig() as ConfigView | null) ?? {};
}

/**
 * Where the text starts in each row: after the gutter, and in compose mode
 * after the margin around the centred page too. Everything before it is
 * kept as a still prefix while the text comes alive.
 */
function textStart(pane: RenderedPane): number {
  return pane.gutterStart + pane.gutterWidth;
}

/**
 * The text area of each row, one grid cell per screen column. Each
 * animation moves single cells, so a double-width character (drawn across
 * two columns) is left out rather than split in half.
 */
function gridFromPane(pane: RenderedPane): Cell[][] {
  return pane.rows.map((row) => {
    const cells = row.cells.slice(textStart(pane));
    return cells.map((c, x) => {
      const wide = x + 1 < cells.length && cells[x + 1].ch === "";
      if (c.ch === "" || c.ch === " " || wide) return emptyCell();
      return { ch: c.ch, fg: c.fg, bold: c.bold, snow: 0 };
    });
  });
}

/** The gutter of each row (with any compose margin), copied cell for cell with its colours. */
function gutterFromPane(pane: RenderedPane): GutterRow[] {
  return pane.rows.map((row) => {
    let text = "";
    let len = 0; // in characters, the unit the overlays use
    const overlays: InlineOverlay[] = [];
    for (const c of row.cells.slice(0, textStart(pane))) {
      if (c.ch === "") continue; // second half of a double-width character
      text += c.ch;
      len++;
      if (!c.fg) continue;
      const last = overlays[overlays.length - 1];
      const fg = last?.style?.fg as RGB | undefined;
      if (last && last.end === len - 1 && fg && fg[0] === c.fg[0] && fg[1] === c.fg[1] && fg[2] === c.fg[2] && last.style?.bold === c.bold) {
        last.end = len;
      } else {
        overlays.push({ start: len - 1, end: len, unit: "char", style: { fg: c.fg, bold: c.bold } });
      }
    }
    return { text, overlays };
  });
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
    const gutter = r.gutter[y] ?? { text: "", overlays: [] };
    const off = [...gutter.text].length;
    let text = gutter.text;
    const overlays: InlineOverlay[] = [...gutter.overlays];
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

/** A pane copied as drawn, ready to animate, or null if it can't be. */
interface Source {
  splitId: number;
  bufferId: number;
  pane: RenderedPane;
}

/**
 * Every split on screen, exactly as drawn. The requests go out together, so
 * they are answered from the same frame. A split that is hidden (behind a
 * maximized one) or not drawn as text answers null and is left alone.
 */
async function visiblePanes(): Promise<Source[]> {
  const splits = editor.listSplits();
  const panes = await Promise.all(splits.map((s) => editor.getRenderedRows(s.splitId)));
  const out: Source[] = [];
  splits.forEach((s, i) => {
    const pane = panes[i];
    if (pane) out.push({ splitId: s.splitId, bufferId: s.bufferId as unknown as number, pane });
  });
  return out;
}

async function start(kind: Kind): Promise<void> {
  if (starting) return;
  // Switching animations: the panes still show the old animation, so start
  // over from the panes and buffers it replaced, not from the animation.
  const prev = show;
  if (prev) stop(false);
  starting = true;
  try {
    const focus = prev ? prev.focus : editor.getActiveSplitId();
    const live = new Set(editor.listSplits().map((s) => s.splitId));
    const sources: Source[] = prev
      ? prev.runs
          .filter((r) => live.has(r.splitId))
          .map((r) => ({ splitId: r.splitId, bufferId: r.origBuffer, pane: r.pane }))
      : await visiblePanes();
    const usable = sources.filter((src) => {
      const w = src.pane.width - textStart(src.pane);
      return w >= 4 && src.pane.height >= 2;
    });
    if (usable.length === 0) {
      editor.setStatus(t("status.too_small"));
      return;
    }
    const withText = usable.filter(
      (src) => kind === "snow" || gridFromPane(src.pane).some((row) => row.some((c) => c.ch !== " ")),
    );
    if (withText.length === 0) {
      editor.setStatus(t("status.nothing"));
      return;
    }
    const name = `*${t("buffer." + kind)}*`;
    const kinds = kind === "snow" ? flakeKinds() : [];
    const runs: Run[] = [];
    for (const src of withText) {
      // In place, in its own pane, with that pane's settings for line
      // numbers and wrapping overridden: the copied gutter is part of the
      // rows, and rows are exactly as wide as the pane.
      const res = await editor.createVirtualBufferInExistingSplit({
        name,
        splitId: src.splitId,
        mode: "cellular-automaton",
        readOnly: true,
        editingDisabled: true,
        showLineNumbers: false,
        showCursors: false,
        lineWrap: false,
        entries: [],
      });
      const run: Run = {
        kind,
        splitId: src.splitId,
        origBuffer: src.bufferId,
        viewBuffer: res.bufferId,
        w: src.pane.width - textStart(src.pane),
        h: src.pane.height,
        pane: src.pane,
        gutter: gutterFromPane(src.pane),
        grid: gridFromPane(src.pane),
        flakes: [],
        frame: 0,
        still: 0,
        seen: new Map(),
        flakeKinds: kinds,
        finished: false,
      };
      editor.setVirtualBufferContent(run.viewBuffer, render(run) as unknown as Record<string, unknown>[]);
      runs.push(run);
    }
    // The stop keys only work in an animated pane. Keep focus where it was
    // if that pane is animating; otherwise (it was too small, or had no
    // text) move it to the biggest animated pane, or q / Enter / Space would
    // be typed into the file underneath. `stop` gives focus back.
    const keys = runs.some((r) => r.splitId === focus)
      ? focus
      : runs.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a)).splitId;
    editor.focusSplit(keys);
    show = { kind, runs, focus, timer: null, frame: 0, finished: false };
    show.timer = editor.setInterval(FRAME_MS[kind], "cellular_automaton_tick");
    editor.setStatus(t("status.running", { name: t("anim." + kind) }));
  } finally {
    starting = false;
  }
}

function step(r: Run): void {
  r.frame++;
  const changed = r.kind === "rain" ? stepRain(r) : r.kind === "life" ? stepLife(r) : stepSnow(r);
  r.still = changed ? 0 : r.still + 1;
  const limit = r.kind === "life" ? 1 : 20;
  const tooLong = r.frame > (r.kind === "life" ? 600 : 3000);
  if (r.still >= limit || tooLong) r.finished = true;
}

function tick(): void {
  const sh = show;
  if (!sh || sh.finished) return;
  sh.frame++;
  for (const r of sh.runs) {
    if (r.finished) continue;
    step(r);
    if (!editor.setVirtualBufferContent(r.viewBuffer, render(r) as unknown as Record<string, unknown>[])) {
      // This view was closed from under us (tab closed, split gone).
      r.finished = true;
    }
  }
  if (sh.runs.every((r) => r.finished)) {
    sh.finished = true;
    if (sh.timer !== null) editor.clearInterval(sh.timer);
    sh.timer = null;
    editor.setStatus(t("status.done", { name: t("anim." + sh.kind), frames: String(sh.frame) }));
  }
}

function stop(announce: boolean): void {
  const sh = show;
  if (!sh) return;
  show = null;
  if (sh.timer !== null) editor.clearInterval(sh.timer);
  // A split closed while it was animating is gone: put buffers back only in
  // the splits that still exist, and just drop the views of the rest.
  const live = new Set(editor.listSplits().map((s) => s.splitId));
  for (const r of sh.runs) {
    if (live.has(r.splitId)) editor.setSplitBuffer(r.splitId, r.origBuffer);
    editor.closeBuffer(r.viewBuffer, true);
  }
  if (live.has(sh.focus)) editor.focusSplit(sh.focus);
  if (announce) editor.setStatus(t("status.restored"));
}

function onBufferClosed(data: { buffer_id: number }): void {
  const sh = show;
  if (!sh || !data) return;
  // A view closed from outside (its tab or split): forget that pane.
  sh.runs = sh.runs.filter((r) => r.viewBuffer !== data.buffer_id);
  if (sh.runs.length === 0) {
    if (sh.timer !== null) editor.clearInterval(sh.timer);
    show = null;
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
  if (!show) {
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
