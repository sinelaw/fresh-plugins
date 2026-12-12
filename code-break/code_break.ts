/// <reference path="./lib/fresh.d.ts" />

// Code Break — play Breakout with your own code.
//
// A port of the Vim classic vim-game-code-break
// (https://github.com/johngrib/vim-game-code-break). Run "Code Break: Play"
// and the code on screen becomes a brick wall: every visible character is a
// brick, in its own syntax colour. Bounce a ball off your paddle and knock
// the source out of the pane letter by letter. Knocked-out letters tumble
// down; catch them on the paddle for a bonus. Clear a whole line of code for
// a line bonus, keep the ball off the paddle for a combo.
//
// Your file is never touched. The game copies what is visible into a
// throwaway view in the same pane; q / Esc puts your buffer back exactly as
// it was.

const editor = getEditor();

type RGB = [number, number, number];

interface Brick {
  ch: string;
  fg: RGB | null;
  bold: boolean;
}

interface Ball {
  x: number; // float columns
  y: number; // float rows
  vx: number; // columns per tick
  vy: number; // rows per tick
  stuck: boolean; // resting on the paddle, waiting for Space
  trail: Array<[number, number]>;
}

interface Debris {
  x: number;
  y: number;
  vy: number;
  ch: string;
  fg: RGB;
}

interface Spark {
  x: number;
  y: number;
  life: number;
}

interface Popup {
  x: number;
  y: number;
  text: string;
  life: number;
  rgb: RGB;
}

type Phase = "play" | "paused" | "won" | "lost";

interface Game {
  splitId: number;
  origBuffer: number;
  viewBuffer: number;
  w: number;
  h: number;
  gutter: string[];
  lineNo: Array<number | null>; // per row: the line number it shows
  original: Array<Array<Brick | null>>; // the wall as it was, for "play again"
  bricks: Array<Array<Brick | null>>;
  rowLeft: number[];
  total: number;
  left: number;
  balls: Ball[];
  debris: Debris[];
  sparks: Spark[];
  popups: Popup[];
  paddleX: number;
  paddleW: number;
  lives: number;
  score: number;
  combo: number;
  bestCombo: number;
  caught: number;
  linesCleared: number;
  god: boolean;
  usedGod: boolean;
  phase: Phase;
  frame: number;
  timer: number | null;
  best: number;
  newBest: boolean;
}

let game: Game | null = null;
let starting = false;

const TAB_WIDTH = 4;
const FRAME_MS = 33;
const LIVES = 3;
const MAX_BALLS = 3;
const PADDLE_STEP = 3;
const BASE_SPEED = 0.36; // rows per tick
const MAX_SPEED = 0.72;
const STATE_BEST = "best";

const BALL_RGB: RGB = [255, 255, 255];
const TRAIL_RGB: RGB[] = [[170, 170, 190], [95, 95, 115]];
const PADDLE_RGB: RGB = [80, 220, 255];
const GOD_RGB: RGB = [255, 200, 60];
const SPARK_RGB: RGB = [255, 230, 120];
const HEART_RGB: RGB = [255, 85, 110];
const HUD_RGB: RGB = [200, 205, 220];
const HUD_DIM: RGB = [120, 125, 145];
const SCORE_RGB: RGB = [255, 215, 90];
const COMBO_RGB: RGB = [255, 130, 220];
const CARD_BG: RGB = [24, 26, 38];
const CARD_BORDER: RGB = [80, 220, 255];
const WIN_RGB: RGB = [120, 255, 160];
const LOSE_RGB: RGB = [255, 95, 120];
const DEFAULT_BRICK: RGB = [200, 200, 210];
// Theme key for gutter numbers. Joined at runtime so `fresh --cmd script check`
// doesn't mistake the string for an `editor.*` API call.
const LINE_NUMBER_FG = ["editor", "line_number_fg"].join(".");

const t = (key: string, params?: Record<string, string>): string => editor.t(key, params);

// --------------------------------------------------------------------------
// Snapshot the visible text (with syntax colours) into a wall of bricks
// --------------------------------------------------------------------------

function utf8Len(cp: number): number {
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

async function snapshot(bufferId: number, vp: ViewportInfo, w: number, rows: number): Promise<Array<Array<Brick | null>>> {
  const len = editor.getBufferLength(bufferId);
  const start = Math.max(0, Math.min(vp.topByte, len));
  const end = Math.min(len, start + Math.max(4096, rows * (vp.leftColumn + w + 1) * 4));
  const text = start < end ? await editor.getBufferText(bufferId, start, end) : "";
  let spans: TsHighlightSpan[] = [];
  try {
    if (start < end) spans = await editor.getHighlights(bufferId, start, end);
  } catch (_e) {
    spans = [];
  }
  spans.sort((a, b) => a.start - b.start);

  const wall: Array<Array<Brick | null>> = [];
  let byte = start;
  let spanIdx = 0;
  const lines = text.split("\n");
  for (let row = 0; row < rows; row++) {
    const cells: Array<Brick | null> = new Array(w).fill(null);
    if (row < lines.length) {
      let col = 0;
      for (const ch of lines[row]) {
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
        // Double-width glyphs would break the one-cell-per-brick grid.
        if (cw !== 1 || x < 0 || x >= w || ch === " " || ch === " ") continue;
        while (spanIdx < spans.length && spans[spanIdx].end <= b) spanIdx++;
        let fg: RGB | null = null;
        let bold = false;
        for (let s = spanIdx; s < spans.length && spans[s].start <= b; s++) {
          if (spans[s].end > b) {
            fg = spans[s].color;
            bold = spans[s].bold;
          }
        }
        cells[x] = { ch, fg, bold };
      }
      byte += 1; // the newline
    }
    wall.push(cells);
  }
  return wall;
}

/** Rebuild the gutter text ("  12 │ ") the source pane shows for each row. */
async function gutterRows(vp: ViewportInfo): Promise<{ text: string[]; nums: Array<number | null> }> {
  const total = Math.max(1, (await editor.getBufferLineCount()) ?? 1);
  const nums: Array<number | null> = [];
  for (let row = 0; row < vp.height; row++) {
    const n = vp.topLine === null ? null : vp.topLine + row + 1;
    nums.push(n !== null && n <= total ? n : null);
  }
  const cfg = editor.getConfig() as Record<string, { line_numbers?: boolean } | undefined> | null;
  const editorCfg = cfg ? cfg["editor"] : undefined;
  if (editorCfg && editorCfg.line_numbers === false) return { text: [], nums };
  const digits = String(total).length;
  const text = nums.map((n) => "  " + (n === null ? "" : String(n)).padStart(digits) + " │ ");
  return { text, nums };
}

// --------------------------------------------------------------------------
// Game state
// --------------------------------------------------------------------------

function cloneWall(wall: Array<Array<Brick | null>>): Array<Array<Brick | null>> {
  return wall.map((row) => row.slice());
}

function speed(g: Game): number {
  const broken = g.total - g.left;
  return Math.min(MAX_SPEED, BASE_SPEED + broken * 0.0005 + (g.total > 0 ? (broken / g.total) * 0.12 : 0));
}

function paddleRow(g: Game): number {
  return g.h - 2;
}

function paddleSpan(g: Game): [number, number] {
  return g.god ? [0, g.w] : [g.paddleX, g.paddleX + g.paddleW];
}

function stuckBall(g: Game): Ball {
  return { x: g.paddleX + g.paddleW / 2, y: paddleRow(g) - 0.5, vx: 0, vy: 0, stuck: true, trail: [] };
}

function resetWall(g: Game): void {
  g.bricks = cloneWall(g.original);
  g.rowLeft = g.bricks.map((row) => row.filter((b) => b !== null).length);
  g.total = g.rowLeft.reduce((a, b) => a + b, 0);
  g.left = g.total;
  g.paddleX = Math.max(0, Math.floor((g.w - g.paddleW) / 2));
  g.balls = [stuckBall(g)];
  g.debris = [];
  g.sparks = [];
  g.popups = [];
  g.lives = LIVES;
  g.score = 0;
  g.combo = 0;
  g.bestCombo = 0;
  g.caught = 0;
  g.linesCleared = 0;
  g.usedGod = g.god;
  g.phase = "play";
  g.frame = 0;
  g.newBest = false;
}

function popup(g: Game, x: number, y: number, text: string, rgb: RGB): void {
  const px = Math.max(0, Math.min(g.w - text.length, Math.round(x - text.length / 2)));
  g.popups.push({ x: px, y, text, life: 28, rgb });
  if (g.popups.length > 8) g.popups.shift();
}

function dim(c: RGB, k: number): RGB {
  return [Math.round(c[0] * k), Math.round(c[1] * k), Math.round(c[2] * k)];
}

function breakBrick(g: Game, x: number, y: number): void {
  const b = g.bricks[y]?.[x];
  if (!b) return;
  g.bricks[y][x] = null;
  g.left--;
  g.rowLeft[y]--;
  g.combo++;
  if (g.combo > g.bestCombo) g.bestCombo = g.combo;
  g.score += 10 * Math.min(g.combo, 25);
  g.sparks.push({ x, y, life: 4 });
  if (g.debris.length < 160) {
    g.debris.push({ x, y: y + 0.4, vy: 0.08 + Math.random() * 0.06, ch: b.ch, fg: b.fg ?? DEFAULT_BRICK });
  }
  if (g.combo === 5 || g.combo === 10 || g.combo === 25 || g.combo === 50 || (g.combo > 50 && g.combo % 50 === 0)) {
    popup(g, x, Math.min(y + 2, g.h - 3), t("pop.combo", { n: String(g.combo) }), COMBO_RGB);
  }
  if (g.rowLeft[y] === 0) {
    g.score += 100;
    g.linesCleared++;
    const n = g.lineNo[y];
    popup(g, g.w / 2, y, n === null ? t("pop.line_plain") : t("pop.line", { n: String(n) }), WIN_RGB);
  }
  if (g.left === 0) finish(g, true);
}

function isBrick(g: Game, x: number, y: number): boolean {
  return y >= 0 && y < g.bricks.length && x >= 0 && x < g.w && g.bricks[y][x] !== null;
}

function bounceOffPaddle(g: Game, b: Ball, cx: number): void {
  const [px0, px1] = paddleSpan(g);
  const width = Math.max(1, px1 - px0);
  // -1 at the left edge, +1 at the right edge: the edges send the ball wide.
  let o = ((cx - px0 + 0.5) / width) * 2 - 1;
  if (g.god) o = (Math.random() * 2 - 1) * 0.8;
  o = Math.max(-1, Math.min(1, o));
  const s = speed(g);
  b.vy = -s * (1 - 0.3 * Math.abs(o));
  b.vx = o * s * 2.2 + (Math.random() - 0.5) * 0.05;
  g.combo = 0;
  // The last few bricks of a wall can take minutes to find. God mode aims
  // every bounce at a brick that is left; in a normal game the ball leans
  // toward the nearest one once the wall is nearly gone.
  const endgame = g.left <= Math.max(8, Math.floor(g.total * 0.03));
  if (!g.god && !endgame) return;
  const target = pickTarget(g, cx, !g.god);
  if (!target) return;
  const [tx, ty] = target;
  const flight = (paddleRow(g) - 0.01 - (ty + 0.5)) / Math.abs(b.vy);
  if (flight <= 0) return;
  const want = Math.max(-s * 2.4, Math.min(s * 2.4, (tx + 0.5 - b.x) / flight));
  b.vx = g.god ? want : b.vx * 0.5 + want * 0.5;
}

/** A brick to aim at: the nearest one to column `x`, or a random one. */
function pickTarget(g: Game, x: number, nearest: boolean): [number, number] | null {
  let best: [number, number] | null = null;
  let bestD = Infinity;
  let seen = 0;
  for (let y = g.bricks.length - 1; y >= 0; y--) {
    if (g.rowLeft[y] === 0) continue;
    const row = g.bricks[y];
    for (let bx = 0; bx < row.length; bx++) {
      if (!row[bx]) continue;
      if (nearest) {
        const d = Math.abs(bx - x);
        if (d < bestD) {
          bestD = d;
          best = [bx, y];
        }
      } else if (Math.random() * ++seen < 1) {
        best = [bx, y]; // reservoir sampling: every brick equally likely
      }
    }
  }
  return best;
}

/** Move one ball one tick. Returns false when it fell off the bottom. */
function stepBall(g: Game, b: Ball): boolean {
  if (b.stuck) {
    const [px0, px1] = paddleSpan(g);
    b.x = g.god ? g.paddleX + g.paddleW / 2 : (px0 + px1) / 2;
    b.y = paddleRow(g) - 0.5;
    return true;
  }
  b.trail.unshift([Math.floor(b.x), Math.floor(b.y)]);
  if (b.trail.length > 2) b.trail.pop();
  const n = Math.max(1, Math.ceil(Math.max(Math.abs(b.vx), Math.abs(b.vy)) / 0.25));
  const pr = paddleRow(g);
  for (let i = 0; i < n && g.phase === "play"; i++) {
    let nx = b.x + b.vx / n;
    let ny = b.y + b.vy / n;
    if (nx < 0) {
      nx = -nx;
      b.vx = Math.abs(b.vx);
    } else if (nx >= g.w) {
      nx = 2 * g.w - nx - 0.001;
      b.vx = -Math.abs(b.vx);
    }
    if (ny < 0) {
      ny = -ny;
      b.vy = Math.abs(b.vy);
    }
    const cx0 = Math.floor(b.x);
    const cy0 = Math.floor(b.y);
    const cx = Math.floor(nx);
    const cy = Math.floor(ny);
    if ((cx !== cx0 || cy !== cy0) && isBrick(g, cx, cy)) {
      const hx = cx !== cx0 && isBrick(g, cx, cy0);
      const hy = cy !== cy0 && isBrick(g, cx0, cy);
      if (hx) {
        breakBrick(g, cx, cy0);
        b.vx = -b.vx;
      }
      if (hy) {
        breakBrick(g, cx0, cy);
        b.vy = -b.vy;
      }
      if (!hx && !hy) {
        breakBrick(g, cx, cy);
        if (cx !== cx0) b.vx = -b.vx;
        if (cy !== cy0) b.vy = -b.vy;
      }
      continue; // stay put this sub-step; the ball has turned around
    }
    if (b.vy > 0 && cy0 < pr && cy >= pr) {
      const [px0, px1] = paddleSpan(g);
      if (cx >= px0 - 1 && cx <= px1) {
        bounceOffPaddle(g, b, cx);
        b.x = nx;
        b.y = pr - 0.01;
        continue;
      }
    }
    b.x = nx;
    b.y = ny;
    if (b.y >= g.h - 1) return false;
  }
  return true;
}

function stepDebris(g: Game): void {
  const pr = paddleRow(g);
  const [px0, px1] = paddleSpan(g);
  const keep: Debris[] = [];
  for (const d of g.debris) {
    const y0 = Math.floor(d.y);
    d.vy = Math.min(0.6, d.vy + 0.02);
    d.y += d.vy;
    const y1 = Math.floor(d.y);
    if (y0 < pr && y1 >= pr && d.x >= px0 && d.x < px1) {
      g.caught++;
      g.score += 5;
      g.sparks.push({ x: d.x, y: pr - 1, life: 3 });
      continue;
    }
    if (d.y < g.h - 1) keep.push(d);
  }
  g.debris = keep;
  g.sparks = g.sparks.filter((s) => --s.life > 0);
  for (const p of g.popups) {
    p.life--;
    if (p.life % 7 === 0 && p.y > 0) p.y--;
  }
  g.popups = g.popups.filter((p) => p.life > 0);
}

function finish(g: Game, won: boolean): void {
  g.phase = won ? "won" : "lost";
  if (!g.usedGod && g.score > g.best) {
    g.best = g.score;
    g.newBest = true;
    editor.setGlobalState(STATE_BEST, g.score);
  }
  editor.setStatus(won ? t("status.won", { score: String(g.score) }) : t("status.lost", { score: String(g.score) }));
}

function tick(): void {
  const g = game;
  if (!g) return;
  g.frame++;
  if (g.phase === "play") {
    g.balls = g.balls.filter((b) => stepBall(g, b));
    if (g.phase === "play" && g.balls.length === 0) {
      g.lives--;
      g.combo = 0;
      if (g.lives <= 0) {
        finish(g, false);
      } else {
        g.balls = [stuckBall(g)];
        popup(g, g.w / 2, Math.floor(g.h * 0.6), t("pop.ball_lost"), LOSE_RGB);
        editor.setStatus(t("status.ball_lost", { lives: String(g.lives) }));
      }
    }
  }
  if (g.phase !== "paused") stepDebris(g);
  const ok = editor.setVirtualBufferContent(g.viewBuffer, render(g) as unknown as Record<string, unknown>[]);
  if (!ok) stop(false); // the view was closed from under us
}

// --------------------------------------------------------------------------
// Rendering
// --------------------------------------------------------------------------

interface Cell {
  ch: string;
  fg: RGB | null;
  bg: RGB | null;
  bold: boolean;
}

const BLANK: Cell = { ch: " ", fg: null, bg: null, bold: false };

function same(a: Cell, b: Cell): boolean {
  const eq = (x: RGB | null, y: RGB | null) => x === y || (!!x && !!y && x[0] === y[0] && x[1] === y[1] && x[2] === y[2]);
  return a.bold === b.bold && eq(a.fg, b.fg) && eq(a.bg, b.bg);
}

function put(grid: Cell[][], x: number, y: number, c: Cell): void {
  if (y >= 0 && y < grid.length && x >= 0 && x < grid[y].length) grid[y][x] = c;
}

function putText(grid: Cell[][], x: number, y: number, text: string, fg: RGB, bold: boolean, bg: RGB | null = null): number {
  for (const ch of text) {
    put(grid, x, y, { ch, fg, bg, bold });
    x++;
  }
  return x;
}

function hud(g: Game, grid: Cell[][]): void {
  const y = g.h - 1;
  let x = 0;
  for (let i = 0; i < LIVES; i++) x = putText(grid, x, y, i < g.lives ? "♥" : "♡", HEART_RGB, true);
  x = putText(grid, x + 2, y, String(g.score).padStart(6, "0"), SCORE_RGB, true);
  if (g.combo >= 2) x = putText(grid, x + 2, y, t("hud.combo", { n: String(g.combo) }), COMBO_RGB, true);
  const pct = g.total > 0 ? Math.round(((g.total - g.left) / g.total) * 100) : 0;
  x = putText(grid, x + 2, y, t("hud.bricks", { left: String(g.left), pct: String(pct) }), HUD_RGB, false);
  if (g.god) x = putText(grid, x + 2, y, t("hud.god"), GOD_RGB, true);
  const right =
    g.balls.some((b) => b.stuck) && g.phase === "play"
      ? t("hud.keys_launch")
      : t("hud.keys");
  const best = g.best > 0 ? t("hud.best", { n: String(g.best) }) + "  " : "";
  const tail = best + right;
  if (x + 2 + tail.length <= g.w) putText(grid, g.w - tail.length, y, tail, HUD_DIM, false);
  else if (x + 2 + right.length <= g.w) putText(grid, g.w - right.length, y, right, HUD_DIM, false);
}

function card(g: Game, grid: Cell[][]): void {
  const lines: Array<[string, RGB, boolean]> = [];
  if (g.phase === "paused") {
    lines.push([t("card.paused"), CARD_BORDER, true]);
    lines.push(["", HUD_RGB, false]);
    lines.push([t("card.paused_keys"), HUD_DIM, false]);
  } else {
    const won = g.phase === "won";
    lines.push([won ? t("card.won") : t("card.lost"), won ? WIN_RGB : LOSE_RGB, true]);
    lines.push(["", HUD_RGB, false]);
    lines.push([t("card.score", { score: String(g.score) }), SCORE_RGB, true]);
    if (g.newBest) lines.push([t("card.new_best"), COMBO_RGB, true]);
    else if (g.best > 0) lines.push([t("card.best", { n: String(g.best) }), HUD_DIM, false]);
    if (g.usedGod) lines.push([t("card.god_used"), GOD_RGB, false]);
    lines.push(["", HUD_RGB, false]);
    lines.push([t("card.broken", { n: String(g.total - g.left), total: String(g.total) }), HUD_RGB, false]);
    lines.push([t("card.lines", { n: String(g.linesCleared) }), HUD_RGB, false]);
    lines.push([t("card.combo", { n: String(g.bestCombo) }), HUD_RGB, false]);
    lines.push([t("card.caught", { n: String(g.caught) }), HUD_RGB, false]);
    lines.push(["", HUD_RGB, false]);
    lines.push([t("card.keys"), HUD_DIM, false]);
  }
  const inner = Math.min(g.w - 4, Math.max(...lines.map((l) => [...l[0]].length)) + 4);
  if (inner < 8) return;
  const bw = inner + 2;
  const bh = lines.length + 2;
  const x0 = Math.max(0, Math.floor((g.w - bw) / 2));
  const y0 = Math.max(0, Math.floor((g.h - 1 - bh) / 2));
  putText(grid, x0, y0, "╭" + "─".repeat(inner) + "╮", CARD_BORDER, false, CARD_BG);
  for (let i = 0; i < lines.length; i++) {
    const y = y0 + 1 + i;
    putText(grid, x0, y, "│" + " ".repeat(inner) + "│", CARD_BORDER, false, CARD_BG);
    const [text, rgb, bold] = lines[i];
    const chars = [...text].slice(0, inner);
    const lx = x0 + 1 + Math.floor((inner - chars.length) / 2);
    putText(grid, lx, y, chars.join(""), rgb, bold, CARD_BG);
  }
  putText(grid, x0, y0 + bh - 1, "╰" + "─".repeat(inner) + "╯", CARD_BORDER, false, CARD_BG);
}

function render(g: Game): TextPropertyEntry[] {
  const grid: Cell[][] = [];
  for (let y = 0; y < g.h; y++) {
    const row: Cell[] = new Array(g.w).fill(BLANK);
    const wallRow = g.bricks[y];
    if (wallRow) {
      for (let x = 0; x < g.w; x++) {
        const b = wallRow[x];
        if (b) row[x] = { ch: b.ch, fg: b.fg, bg: null, bold: b.bold };
      }
    }
    grid.push(row);
  }
  for (const d of g.debris) {
    const y = Math.floor(d.y);
    if (y >= 0 && y < g.h - 1 && grid[y][d.x] === BLANK) put(grid, d.x, y, { ch: d.ch, fg: dim(d.fg, 0.55), bg: null, bold: false });
  }
  for (const s of g.sparks) put(grid, s.x, s.y, { ch: s.life > 2 ? "✦" : "·", fg: SPARK_RGB, bg: null, bold: true });
  // Paddle
  const pr = paddleRow(g);
  const [px0, px1] = paddleSpan(g);
  for (let x = Math.max(0, px0); x < Math.min(g.w, px1); x++) {
    put(grid, x, pr, { ch: "▀", fg: g.god ? GOD_RGB : PADDLE_RGB, bg: null, bold: false });
  }
  // Balls and their trails
  for (const b of g.balls) {
    b.trail.forEach(([x, y], i) => {
      if (y >= 0 && y < pr && grid[y][x] === BLANK) put(grid, x, y, { ch: i === 0 ? "•" : "·", fg: TRAIL_RGB[i], bg: null, bold: false });
    });
    put(grid, Math.floor(b.x), Math.floor(b.y), { ch: "●", fg: BALL_RGB, bg: null, bold: true });
  }
  for (const p of g.popups) putText(grid, p.x, p.y, p.text, p.life > 6 ? p.rgb : dim(p.rgb, 0.6), true);
  hud(g, grid);
  if (g.phase !== "play") card(g, grid);

  const entries: TextPropertyEntry[] = [];
  const gw = (g.gutter[0] ?? "").length;
  for (let y = 0; y < g.h; y++) {
    const cells = grid[y];
    let last = cells.length;
    while (last > 0 && cells[last - 1] === BLANK) last--;
    // The gutter keeps your line numbers beside the wall; below it, and on
    // the HUD row, it is blank so the playfield reads as open space.
    const prefix = y < g.bricks.length ? g.gutter[y] ?? "" : " ".repeat(gw);
    const off = prefix.length;
    let text = prefix;
    const overlays: InlineOverlay[] = [];
    if (off > 0 && y < g.bricks.length) overlays.push({ start: 0, end: off, unit: "char", style: { fg: LINE_NUMBER_FG } });
    let runStart = 0;
    for (let x = 0; x < last; x++) {
      text += cells[x].ch;
      if (x === last - 1 || !same(cells[x], cells[x + 1])) {
        const c = cells[x];
        if (c.fg || c.bg) {
          const style: Partial<OverlayOptions> = { bold: c.bold };
          if (c.fg) style.fg = c.fg;
          if (c.bg) style.bg = c.bg;
          overlays.push({ start: off + runStart, end: off + x + 1, unit: "char", style });
        }
        runStart = x + 1;
      }
    }
    entries.push({ text: text + "\n", inlineOverlays: overlays });
  }
  return entries;
}

// --------------------------------------------------------------------------
// Lifecycle
// --------------------------------------------------------------------------

async function play(): Promise<void> {
  if (starting) return;
  if (game) {
    restart();
    return;
  }
  starting = true;
  try {
    const bufferId = editor.getActiveBufferId();
    const splitId = editor.getActiveSplitId();
    const vp = editor.getViewport();
    if (!vp || vp.width < 24 || vp.height < 10) {
      editor.setStatus(t("status.too_small"));
      return;
    }
    const gut = await gutterRows(vp);
    const w = Math.max(1, vp.width - (gut.text[0] ?? "").length);
    const h = vp.height;
    // The wall is the top of the pane; the bottom third is open field.
    const free = Math.max(7, Math.floor(h * 0.34));
    const rows = Math.max(1, h - free);
    const wall = await snapshot(bufferId, vp, w, rows);
    // Don't keep empty rows at the bottom of the wall as wall.
    if (!wall.some((row) => row.some((b) => b !== null))) {
      editor.setStatus(t("status.nothing"));
      return;
    }
    const res = await editor.createVirtualBufferInExistingSplit({
      name: `*${t("buffer.name")}*`,
      splitId,
      mode: "code-break",
      readOnly: true,
      editingDisabled: true,
      showLineNumbers: false,
      showCursors: false,
      lineWrap: false,
      entries: [],
    });
    const stored = editor.getGlobalState(STATE_BEST);
    const g: Game = {
      splitId,
      origBuffer: bufferId,
      viewBuffer: res.bufferId,
      w,
      h,
      gutter: gut.text,
      lineNo: gut.nums,
      original: wall,
      bricks: [],
      rowLeft: [],
      total: 0,
      left: 0,
      balls: [],
      debris: [],
      sparks: [],
      popups: [],
      paddleX: 0,
      paddleW: Math.max(7, Math.min(15, Math.floor(w / 7))),
      lives: LIVES,
      score: 0,
      combo: 0,
      bestCombo: 0,
      caught: 0,
      linesCleared: 0,
      god: false,
      usedGod: false,
      phase: "play",
      frame: 0,
      timer: null,
      best: typeof stored === "number" ? stored : 0,
      newBest: false,
    };
    resetWall(g);
    game = g;
    editor.setVirtualBufferContent(g.viewBuffer, render(g) as unknown as Record<string, unknown>[]);
    g.timer = editor.setInterval(FRAME_MS, "code_break_tick");
    editor.setStatus(t("status.start", { n: String(g.total) }));
  } finally {
    starting = false;
  }
}

function stop(announce: boolean): void {
  const g = game;
  if (!g) return;
  game = null;
  if (g.timer !== null) editor.clearInterval(g.timer);
  editor.setSplitBuffer(g.splitId, g.origBuffer);
  editor.closeBuffer(g.viewBuffer, true);
  if (announce) editor.setStatus(t("status.restored"));
}

function restart(): void {
  const g = game;
  if (!g) return;
  resetWall(g);
  editor.setStatus(t("status.start", { n: String(g.total) }));
}

function move(dir: number): void {
  const g = game;
  if (!g || g.phase !== "play") return;
  g.paddleX = Math.max(0, Math.min(g.w - g.paddleW, g.paddleX + dir * PADDLE_STEP));
}

function launch(): void {
  const g = game;
  if (!g) return;
  if (g.phase === "paused") {
    g.phase = "play";
    return;
  }
  if (g.phase !== "play") {
    restart();
    return;
  }
  const s = speed(g);
  const waiting = g.balls.find((b) => b.stuck);
  if (waiting) {
    waiting.stuck = false;
    waiting.vy = -s;
    waiting.vx = (Math.random() < 0.5 ? -1 : 1) * s * (0.5 + Math.random() * 0.6);
    editor.setStatus(t("status.playing", { lives: String(g.lives) }));
    return;
  }
  if (g.balls.length < MAX_BALLS) {
    // Multi-ball, as in the original: Space serves another ball.
    const b = stuckBall(g);
    b.stuck = false;
    b.vy = -s;
    b.vx = (Math.random() * 2 - 1) * s * 1.6;
    g.balls.push(b);
    popup(g, b.x, Math.floor(g.h * 0.6), t("pop.multiball"), PADDLE_RGB);
  }
}

function togglePause(): void {
  const g = game;
  if (!g) return;
  if (g.phase === "play") g.phase = "paused";
  else if (g.phase === "paused") g.phase = "play";
}

function toggleGod(): void {
  const g = game;
  if (!g) return;
  g.god = !g.god;
  if (g.god) g.usedGod = true;
  editor.setStatus(g.god ? t("status.god_on") : t("status.god_off"));
}

function quitCommand(): void {
  if (!game) {
    editor.setStatus(t("status.idle"));
    return;
  }
  stop(true);
}

function onBufferClosed(data: { buffer_id: number }): void {
  if (game && data && data.buffer_id === game.viewBuffer) {
    if (game.timer !== null) editor.clearInterval(game.timer);
    game = null;
  }
}

registerHandler("code_break_play", play);
registerHandler("code_break_quit", quitCommand);
registerHandler("code_break_tick", tick);
registerHandler("code_break_left", () => move(-1));
registerHandler("code_break_right", () => move(1));
registerHandler("code_break_launch", launch);
registerHandler("code_break_pause", togglePause);
registerHandler("code_break_restart", restart);
registerHandler("code_break_god", toggleGod);
registerHandler("code_break_buffer_closed", onBufferClosed);

editor.defineMode(
  "code-break",
  [
    ["Left", "code_break_left"],
    ["Right", "code_break_right"],
    ["h", "code_break_left"],
    ["l", "code_break_right"],
    ["a", "code_break_left"],
    ["d", "code_break_right"],
    ["Space", "code_break_launch"],
    ["Up", "code_break_launch"],
    ["p", "code_break_pause"],
    ["r", "code_break_restart"],
    ["g", "code_break_god"],
    ["q", "code_break_quit"],
    ["Escape", "code_break_quit"],
  ],
  true,
);

editor.registerCommand("%cmd.play", "%cmd.play_desc", "code_break_play");
editor.registerCommand("%cmd.quit", "%cmd.quit_desc", "code_break_quit");

editor.on("buffer_closed", "code_break_buffer_closed");
