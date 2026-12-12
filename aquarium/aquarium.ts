/// <reference path="./lib/fresh.d.ts" />

// Aquarium — an asciiquarium that lives in the margins of your text.
//
// Fish swim through the empty space to the right of every line, slip behind
// your words where a line is long, and blow bubbles. Typing sends bubbles up
// from the line you are on; saving drops food and the fish race for it.
// Seaweed sways along the bottom of the window and, now and then, a shark
// goes past.
//
// Nothing here touches the buffer. Every creature is inline virtual text
// anchored at the end of a line and padded out to its column, so the file on
// disk, undo history and cursor movement are exactly as they were.

const editor = getEditor();

type RGB = [number, number, number];

// ─── Creatures ──────────────────────────────────────────────────────────────

interface Species {
  /** Rows of the right-facing sprite; spaces are transparent. */
  sprite: string[];
  /** Columns per tick, as [min, max]. */
  speed: [number, number];
  /** Relative spawn weight among ordinary fish. */
  weight: number;
}

const FISH: Species[] = [
  { sprite: ["><>"], speed: [0.35, 0.8], weight: 5 },
  { sprite: ["><(((°>"], speed: [0.3, 0.6], weight: 4 },
  { sprite: [">))'>"], speed: [0.4, 0.8], weight: 3 },
  { sprite: ["><=°>"], speed: [0.45, 0.9], weight: 3 },
  { sprite: [" __", "\\/ o\\", "/\\__/"], speed: [0.25, 0.45], weight: 2 },
  { sprite: ["  ,", ">=(°>", "  `"], speed: [0.3, 0.55], weight: 2 },
  { sprite: ["   _", "\\_/ \\_", "/_\\_°_>"], speed: [0.2, 0.35], weight: 1 },
];

const SHARK: Species = {
  sprite: ["         __", "\\_______/  \\_____", " >_____________ °_\\", "/"],
  speed: [1.0, 1.3],
  weight: 0,
};

const JELLY_TOP = [" .-.", "(   )"];
const JELLY_LEGS = [" ))) ", " ((( "];

const PALETTE: RGB[] = [
  [255, 149, 0], // orange
  [255, 214, 10], // yellow
  [90, 200, 250], // cyan
  [255, 105, 180], // pink
  [163, 230, 53], // lime
  [180, 140, 255], // violet
  [255, 127, 80], // coral
  [64, 224, 208], // turquoise
];
const SHARK_RGB: RGB = [150, 165, 180];
const JELLY_RGB: RGB = [230, 160, 255];
const BUBBLE_RGB: RGB = [130, 190, 235];
const WEED_RGB: RGB[] = [
  [46, 160, 67],
  [86, 190, 90],
];
const FOOD_RGB: RGB = [222, 184, 135];

const MIRROR: Record<string, string> = {
  "<": ">", ">": "<", "(": ")", ")": "(", "/": "\\", "\\": "/",
  "[": "]", "]": "[", "{": "}", "}": "{", "`": "'", "'": "`", ",": ",",
};

function mirror(sprite: string[]): string[] {
  const w = Math.max(...sprite.map((r) => r.length));
  return sprite.map((r) =>
    r.padEnd(w, " ").split("").reverse().map((c) => MIRROR[c] ?? c).join(""),
  );
}

interface Fish {
  rows: string[];
  w: number;
  x: number;
  y: number;
  dir: 1 | -1;
  speed: number;
  color: number; // colour index into `colors`
  shark: boolean;
  bobble: number;
}

interface Bubble {
  x: number;
  y: number;
  age: number;
}

interface Weed {
  x: number;
  h: number;
  phase: number;
}

interface Food {
  x: number;
  y: number;
}

interface Jelly {
  x: number;
  y: number;
  t: number;
}

// Colours by index, so a grid cell is a small number.
const colors: RGB[] = [...PALETTE, SHARK_RGB, JELLY_RGB, BUBBLE_RGB, WEED_RGB[0], WEED_RGB[1], FOOD_RGB];
const C_SHARK = PALETTE.length;
const C_JELLY = C_SHARK + 1;
const C_BUBBLE = C_SHARK + 2;
const C_WEED = C_SHARK + 3;
const C_FOOD = C_SHARK + 5;

// ─── Tank geometry ──────────────────────────────────────────────────────────

/** One visible screen row of the text area. */
interface Row {
  /** Byte to anchor the row's creatures at, or -1 when nothing may be drawn. */
  anchor: number;
  /** Anchor is the line's newline (draw before it) rather than its last char. */
  before: boolean;
  /** First screen column after the line's own text. */
  textEnd: number;
}

interface Tank {
  buf: number;
  timer: number;
  rows: Row[];
  width: number;
  fish: Fish[];
  bubbles: Bubble[];
  weeds: Weed[];
  food: Food[];
  jelly: Jelly | null;
  tick: number;
  /** Last frame drawn per row, so unchanged rows are left alone. */
  drawn: Map<number, string>;
  geometryPending: boolean;
  geometryBusy: boolean;
  nextShark: number;
  eaten: number;
}

const FRAME_MS = 100;
const NS = "aq:";
const READ_CAP = 256 * 1024;

let tank: Tank | null = null;

function rand(a: number, b: number): number {
  return a + Math.random() * (b - a);
}

function irand(a: number, b: number): number {
  return Math.floor(rand(a, b + 1));
}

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

function displayWidth(line: string, tab: number): number {
  let col = 0;
  for (const ch of line) {
    if (ch === "\t") col += tab - (col % tab);
    else col += editor.charWidth(ch.codePointAt(0) ?? 32);
  }
  return col;
}

/** Width of the text area of the active split, gutter excluded. */
function textAreaWidth(vpWidth: number, lineCount: number): number {
  const cfg = editor.getConfig() as { editor?: { line_numbers?: boolean } };
  const numbers = cfg.editor?.line_numbers !== false;
  // Gutter: indicator column + line number digits + separator.
  const gutter = numbers ? Math.max(String(Math.max(1, lineCount)).length, 3) + 3 : 1;
  return Math.max(0, vpWidth - gutter);
}

async function measure(t: Tank): Promise<void> {
  if (t.geometryBusy) {
    t.geometryPending = true;
    return;
  }
  t.geometryBusy = true;
  try {
    do {
      t.geometryPending = false;
      await measureOnce(t);
    } while (t.geometryPending && tank === t);
  } finally {
    t.geometryBusy = false;
  }
}

async function measureOnce(t: Tank): Promise<void> {
  const vp = editor.getViewport();
  const info = editor.getBufferInfo(t.buf);
  if (!vp || !info) return;
  const len = editor.getBufferLength(t.buf);
  const lineCount = info.line_count ?? (await editor.getBufferLineCount()) ?? 1;
  const width = textAreaWidth(vp.width, lineCount);
  const tab = info.tab_size || 4;
  const cfg = editor.getConfig() as { editor?: { line_wrap?: boolean } };
  const wrap = cfg.editor?.line_wrap === true;
  const end = Math.min(len, vp.topByte + READ_CAP);
  const text = vp.topByte < len ? await editor.getBufferText(t.buf, vp.topByte, end) : "";
  if (tank !== t) return;
  const cursor = editor.getCursorPosition();
  const lines = text.split("\n");
  const rows: Row[] = [];
  let byte = vp.topByte;
  for (let i = 0; i < lines.length && rows.length < vp.height; i++) {
    const line = lines[i];
    const last = i === lines.length - 1;
    if (last && end < len) break; // truncated read: stop rather than guess
    const lineBytes = utf8Len(line);
    const eol = byte + lineBytes;
    const w = displayWidth(line, tab);
    const visibleEnd = w - vp.leftColumn;
    let anchor = -1;
    let before = true;
    if (line.length === 0 && !blankLines()) {
      anchor = -1; // see `swim_on_blank_lines`
    } else if (!last) {
      anchor = eol; // the newline
    } else if (line.length > 0) {
      // Final line with no newline: hang the creatures after its last char.
      const lastChar = String.fromCodePoint(line.codePointAt(line.length - 1) ?? 32);
      const lc = line.length >= 2 && /[\udc00-\udfff]/.test(line[line.length - 1])
        ? line.slice(-2)
        : lastChar;
      anchor = eol - utf8Len(lc);
      before = false;
    }
    // A cursor sitting at the end of a line would be drawn after the fish.
    if (cursor === eol) anchor = -1;
    if (wrap && w >= width) {
      const n = Math.max(1, Math.ceil(w / Math.max(1, width)));
      for (let k = 0; k < n && rows.length < vp.height; k++) {
        rows.push({ anchor: -1, before, textEnd: width });
      }
    } else {
      rows.push({ anchor, before, textEnd: Math.max(0, visibleEnd) });
    }
    byte = eol + 1;
  }
  const resized = width !== t.width || rows.length !== t.rows.length;
  const old = t.rows;
  t.rows = rows;
  t.width = width;
  cachedLeft = vp.leftColumn;
  // Forget every row whose anchor or text moved; the rest keep their fish.
  const n = Math.max(old.length, rows.length);
  for (let y = 0; y < n; y++) {
    const a = old[y];
    const b = rows[y];
    const same = a && b && a.anchor === b.anchor && a.before === b.before && a.textEnd === b.textEnd;
    if (!same || resized) {
      if (t.drawn.has(y)) editor.removeVirtualTextsByPrefix(t.buf, `${NS}${y}:`);
      t.drawn.delete(y);
    }
  }
  if (resized) settle(t);
  if (t.fish.length || t.weeds.length) render(t);
}

/** Keep creatures inside a (possibly resized) tank. */
function settle(t: Tank): void {
  const H = t.rows.length;
  for (const f of t.fish) {
    if (f.y + f.rows.length > H) f.y = Math.max(0, H - f.rows.length);
  }
  plantWeeds(t);
}

function plantWeeds(t: Tank): void {
  const H = t.rows.length;
  const W = t.width;
  t.weeds = [];
  if (H < 4 || W < 20) return;
  const n = Math.max(2, Math.floor(W / 14));
  for (let i = 0; i < n; i++) {
    t.weeds.push({
      x: irand(Math.floor(W * 0.35), W - 3),
      h: irand(3, Math.max(3, Math.min(8, Math.floor(H / 2)))),
      phase: irand(0, 1),
    });
  }
}

// ─── Spawning ───────────────────────────────────────────────────────────────

function pickSpecies(): Species {
  const total = FISH.reduce((s, f) => s + f.weight, 0);
  let r = Math.random() * total;
  for (const f of FISH) {
    r -= f.weight;
    if (r <= 0) return f;
  }
  return FISH[0];
}

function spawnFish(t: Tank, species: Species | null, anywhere: boolean): Fish | null {
  const H = t.rows.length;
  const W = t.width;
  const sp = species ?? pickSpecies();
  if (H < sp.sprite.length || W < 10) return null;
  const dir: 1 | -1 = Math.random() < 0.5 ? 1 : -1;
  const rows = dir === 1 ? sp.sprite.map((r) => r) : mirror(sp.sprite);
  const w = Math.max(...rows.map((r) => r.length));
  const y = pickRow(t, rows.length);
  let x: number;
  if (anywhere) x = rand(t.rows[y] ? t.rows[y].textEnd + 2 : 0, W - w);
  else x = dir === 1 ? -w - rand(0, 20) : W + rand(0, 20);
  return {
    rows,
    w,
    x,
    y,
    dir,
    speed: rand(sp.speed[0], sp.speed[1]),
    color: sp === SHARK ? C_SHARK : irand(0, PALETTE.length - 1),
    shark: sp === SHARK,
    bobble: irand(30, 90),
  };
}

/** Open water across rows y..y+h-1, or -1 if any of them is solid. */
function openWater(t: Tank, y: number, h: number): number {
  let open = 0;
  for (let k = 0; k < h; k++) {
    const r = t.rows[y + k];
    if (!r || r.anchor < 0) return -1;
    open += Math.max(0, t.width - r.textEnd);
  }
  return open;
}

/** Prefer rows with open water, so fish are not all hidden behind text. */
function pickRow(t: Tank, h: number): number {
  const H = t.rows.length;
  let best = irand(0, Math.max(0, H - h));
  let bestOpen = -1;
  for (let tries = 0; tries < 8; tries++) {
    const y = irand(0, Math.max(0, H - h));
    const open = openWater(t, y, h) + Math.random() * 30;
    if (open > bestOpen) {
      bestOpen = open;
      best = y;
    }
  }
  return best;
}

function populate(t: Tank): void {
  const H = t.rows.length;
  const W = t.width;
  const n = Math.max(3, Math.min(14, Math.round((W * H) / 260)));
  t.fish = [];
  for (let i = 0; i < n; i++) {
    const f = spawnFish(t, null, true);
    if (f) t.fish.push(f);
  }
  t.jelly = H >= 8 ? { x: irand(Math.floor(W * 0.5), Math.max(Math.floor(W * 0.5), W - 6)), y: H - 3, t: 0 } : null;
  plantWeeds(t);
}

// ─── Simulation ─────────────────────────────────────────────────────────────

function step(t: Tank): void {
  const H = t.rows.length;
  const W = t.width;
  t.tick++;

  // Food sinks; fish nearby chase the nearest flake.
  for (const f of t.food) {
    f.y += 0.18;
    if (Math.random() < 0.15) f.x += Math.random() < 0.5 ? -1 : 1;
  }
  t.food = t.food.filter((f) => f.y < H);

  for (let i = 0; i < t.fish.length; i++) {
    const f = t.fish[i];
    const target = f.shark ? null : nearestFood(t, f);
    if (target) {
      const mouth = f.dir === 1 ? f.x + f.w : f.x;
      const dx = target.x - mouth;
      if (Math.abs(dx) > 2 && Math.sign(dx) !== f.dir) turn(f);
      const midY = f.y + Math.floor(f.rows.length / 2);
      if (t.tick % 3 === 0 && Math.round(target.y) !== midY) {
        f.y += Math.round(target.y) > midY ? 1 : -1;
        f.y = Math.max(0, Math.min(H - f.rows.length, f.y));
      }
      f.x += f.dir * Math.min(f.speed * 1.6, 1.2);
      if (Math.abs(target.x - mouth) <= 1.5 && Math.abs(Math.round(target.y) - midY) <= 1) {
        t.food.splice(t.food.indexOf(target), 1);
        t.eaten++;
        t.bubbles.push({ x: Math.round(mouth), y: midY - 1, age: 0 });
      }
    } else {
      f.x += f.dir * f.speed;
      if (--f.bobble <= 0) {
        f.bobble = irand(30, 90);
        const ny = f.y + (Math.random() < 0.5 ? -1 : 1);
        if (ny >= 0 && ny + f.rows.length <= H && openWater(t, ny, f.rows.length) >= 0) f.y = ny;
      }
    }
    if (!f.shark && Math.random() < 0.004) {
      const mouth = f.dir === 1 ? f.x + f.w : f.x - 1;
      t.bubbles.push({ x: Math.round(mouth), y: f.y, age: 0 });
    }
    // Swam off the edge: a new fish comes in from somewhere.
    if ((f.dir === 1 && f.x > W + 2) || (f.dir === -1 && f.x + f.w < -2)) {
      if (f.shark) {
        t.fish.splice(i--, 1);
        continue;
      }
      const nf = spawnFish(t, null, false);
      if (nf) t.fish[i] = nf;
    }
  }

  // Sharks are rare visitors.
  if (t.tick >= t.nextShark) {
    t.nextShark = t.tick + irand(450, 1200);
    if (H >= SHARK.sprite.length + 2 && W >= 40) {
      const s = spawnFish(t, SHARK, false);
      if (s) t.fish.push(s);
    }
  }

  // Bubbles rise, wobble, grow and pop at the surface.
  for (const b of t.bubbles) {
    b.age++;
    b.y -= 0.35;
    if (Math.random() < 0.1) b.x += Math.random() < 0.5 ? -1 : 1;
  }
  t.bubbles = t.bubbles.filter((b) => b.y >= 0 && b.age < 120);

  if (t.jelly) {
    const j = t.jelly;
    j.t++;
    if (j.t % 4 === 0) j.y -= 1;
    if (j.t % 9 === 0) j.x += Math.round(Math.sin(j.t / 20) * 1.2);
    if (j.y + 3 < 0) {
      j.y = H;
      j.x = irand(Math.floor(W * 0.4), Math.max(Math.floor(W * 0.4), W - 6));
    }
  }

  if (t.tick % 7 === 0) for (const w of t.weeds) w.phase ^= 1;
}

function nearestFood(t: Tank, f: Fish): Food | null {
  let best: Food | null = null;
  let bestD = 30;
  const cx = f.x + f.w / 2;
  const cy = f.y + f.rows.length / 2;
  for (const food of t.food) {
    const d = Math.abs(food.x - cx) + Math.abs(food.y - cy) * 2;
    if (d < bestD) {
      bestD = d;
      best = food;
    }
  }
  return best;
}

function turn(f: Fish): void {
  f.dir = f.dir === 1 ? -1 : 1;
  f.rows = mirror(f.rows);
}

// ─── Rendering ──────────────────────────────────────────────────────────────

function render(t: Tank): void {
  const H = t.rows.length;
  const W = t.width;
  const ch: string[][] = [];
  const col: number[][] = [];
  for (let y = 0; y < H; y++) {
    ch.push(new Array(W).fill(" "));
    col.push(new Array(W).fill(-1));
  }
  const put = (x: number, y: number, c: string, ci: number) => {
    if (y < 0 || y >= H || x < 0 || x >= W || c === " ") return;
    ch[y][x] = c;
    col[y][x] = ci;
  };

  // Back to front: seaweed, jelly, food, fish, bubbles.
  for (const w of t.weeds) {
    for (let k = 0; k < w.h; k++) {
      const y = H - 1 - k;
      const lean = (k + w.phase) % 2 === 0 ? "(" : ")";
      put(w.x + ((k + w.phase) % 2), y, lean, C_WEED + (k % 2));
    }
  }
  if (t.jelly) {
    const j = t.jelly;
    const legs = JELLY_LEGS[Math.floor(j.t / 6) % 2];
    const sprite = [...JELLY_TOP, legs];
    sprite.forEach((row, k) => {
      for (let i = 0; i < row.length; i++) put(j.x + i, j.y + k, row[i], C_JELLY);
    });
  }
  for (const f of t.food) put(Math.round(f.x), Math.round(f.y), "·", C_FOOD);
  for (const f of t.fish) {
    const x0 = Math.round(f.x);
    f.rows.forEach((row, k) => {
      for (let i = 0; i < row.length; i++) put(x0 + i, f.y + k, row[i], f.color);
    });
  }
  for (const b of t.bubbles) {
    const y = Math.round(b.y);
    const glyph = y <= 0 ? "°" : b.age < 6 ? "." : b.age < 14 ? "o" : "O";
    put(b.x, y, glyph, C_BUBBLE);
  }

  for (let y = 0; y < H; y++) {
    const row = t.rows[y];
    if (row.anchor < 0) {
      if (t.drawn.has(y)) {
        editor.removeVirtualTextsByPrefix(t.buf, `${NS}${y}:`);
        t.drawn.delete(y);
      }
      continue;
    }
    // One column of clear water after the text, and one before the edge.
    const from = row.textEnd + 1;
    const to = W - 1;
    const runs: { start: number; end: number; text: string; ci: number }[] = [];
    let x = Math.max(0, from);
    while (x < to) {
      if (col[y][x] < 0) {
        x++;
        continue;
      }
      const ci = col[y][x];
      const start = x;
      let text = "";
      while (x < to && col[y][x] === ci) {
        text += ch[y][x];
        x++;
      }
      runs.push({ start, end: x, text, ci });
    }
    const key = runs.map((r) => `${r.start},${r.ci},${r.text}`).join("|");
    if ((t.drawn.get(y) ?? "") === key) continue;
    editor.removeVirtualTextsByPrefix(t.buf, `${NS}${y}:`);
    runs.forEach((r, k) => {
      editor.addVirtualTextStyled(
        t.buf,
        `${NS}${y}:${String(k).padStart(3, "0")}`,
        row.anchor,
        r.text,
        { fg: colors[r.ci], padToColumn: r.end + leftColumn(), bold: r.ci === C_SHARK },
        row.before,
      );
    });
    if (runs.length) t.drawn.set(y, key);
    else t.drawn.delete(y);
  }
}

let cachedLeft = 0;
function leftColumn(): number {
  return cachedLeft;
}

// ─── Lifecycle ──────────────────────────────────────────────────────────────

async function start(buf: number): Promise<void> {
  stop(false);
  const t: Tank = {
    buf,
    timer: 0,
    rows: [],
    width: 0,
    fish: [],
    bubbles: [],
    weeds: [],
    food: [],
    jelly: null,
    tick: 0,
    drawn: new Map(),
    geometryPending: false,
    geometryBusy: false,
    nextShark: irand(300, 700),
    eaten: 0,
  };
  tank = t;
  await measure(t);
  if (tank !== t) return;
  populate(t);
  t.timer = editor.setInterval(FRAME_MS, "aquarium_tick");
  editor.setStatus(editor.t("status.on", { n: String(t.fish.length) }));
}

function stop(announce: boolean): void {
  const t = tank;
  if (!t) return;
  tank = null;
  if (t.timer) editor.clearInterval(t.timer);
  editor.removeVirtualTextsByPrefix(t.buf, NS);
  if (announce) editor.setStatus(editor.t("status.off"));
}

registerHandler("aquarium_tick", () => {
  const t = tank;
  if (!t) return;
  if (editor.getActiveBufferId() !== t.buf) return; // paused while away
  const vp = editor.getViewport();
  if (vp) cachedLeft = vp.leftColumn;
  if (t.rows.length === 0) return;
  step(t);
  render(t);
});

registerHandler("aquarium_toggle", async () => {
  const buf = editor.getActiveBufferId();
  if (tank && tank.buf === buf) {
    stop(true);
    return;
  }
  const info = editor.getBufferInfo(buf);
  if (!info || info.is_terminal) {
    editor.setStatus(editor.t("status.no_buffer"));
    return;
  }
  await start(buf);
});

function feed(t: Tank, quiet: boolean): void {
  const W = t.width;
  const open = t.rows.map((r, y) => ({ r, y })).filter((o) => o.r.anchor >= 0 && W - o.r.textEnd > 6);
  const n = irand(5, 9);
  const minX = open.length ? Math.min(...open.map((o) => o.r.textEnd)) + 2 : Math.floor(W / 2);
  for (let i = 0; i < n; i++) {
    t.food.push({ x: irand(Math.max(minX, Math.floor(W * 0.3)), W - 3), y: rand(0, 2) });
  }
  if (!quiet) editor.setStatus(editor.t("status.fed", { n: String(n) }));
}

registerHandler("aquarium_feed", () => {
  if (!tank) {
    editor.setStatus(editor.t("status.not_running"));
    return;
  }
  feed(tank, false);
});

registerHandler("aquarium_add_fish", () => {
  const t = tank;
  if (!t) {
    editor.setStatus(editor.t("status.not_running"));
    return;
  }
  const f = spawnFish(t, null, false);
  if (f) {
    t.fish.push(f);
    editor.setStatus(editor.t("status.added", { n: String(t.fish.length) }));
  }
});

registerHandler("aquarium_shark", () => {
  const t = tank;
  if (!t) {
    editor.setStatus(editor.t("status.not_running"));
    return;
  }
  const s = spawnFish(t, SHARK, false);
  if (s) {
    t.fish.push(s);
    editor.setStatus(editor.t("status.shark"));
  } else {
    editor.setStatus(editor.t("status.too_small"));
  }
});

// ─── Events ─────────────────────────────────────────────────────────────────

function remeasure(buf: number): void {
  const t = tank;
  if (!t || t.buf !== buf) return;
  void measure(t);
}

/** Bubbles rise from the end of the line you are typing on. */
function typingBubbles(buf: number): void {
  const t = tank;
  if (!t || t.buf !== buf || !bubblesOnTyping()) return;
  const vp = editor.getViewport();
  if (!vp || vp.topLine === null) return;
  const y = editor.getCursorLine() - vp.topLine;
  if (y < 0 || y >= t.rows.length) return;
  if (Math.random() < 0.6) {
    const x = Math.min(t.width - 2, t.rows[y].textEnd + irand(2, 4));
    t.bubbles.push({ x, y: y - 0.2, age: 0 });
  }
}

editor.on("after_insert", (d) => {
  remeasure(d.buffer_id);
  typingBubbles(d.buffer_id);
});
editor.on("after_delete", (d) => remeasure(d.buffer_id));
editor.on("buffer_modified", (d) => remeasure(d.buffer_id));
editor.on("viewport_changed", (d) => remeasure(d.buffer_id));
editor.on("cursor_moved", (d) => remeasure(d.buffer_id));
editor.on("resize", () => {
  if (tank) void measure(tank);
});
editor.on("buffer_activated", (d) => remeasure(d.buffer_id));
editor.on("after_file_save", (d) => {
  const t = tank;
  if (t && t.buf === d.buffer_id && feedOnSave()) feed(t, true);
});
editor.on("buffer_closed", (d) => {
  if (tank && tank.buf === d.buffer_id) {
    const t = tank;
    tank = null;
    if (t.timer) editor.clearInterval(t.timer);
  }
});

// ─── Commands & settings ────────────────────────────────────────────────────

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "aquarium_toggle", null);
editor.registerCommand("%cmd.feed", "%cmd.feed_desc", "aquarium_feed", null);
editor.registerCommand("%cmd.add_fish", "%cmd.add_fish_desc", "aquarium_add_fish", null);
editor.registerCommand("%cmd.shark", "%cmd.shark_desc", "aquarium_shark", null);

editor.defineConfigBoolean("feed_on_save", {
  default: true,
  description: "Drop food into the aquarium every time you save.",
});
editor.defineConfigBoolean("swim_on_blank_lines", {
  default: false,
  description:
    "Let fish swim across empty lines too. Needs a Fresh build where an empty line with end-of-line virtual text keeps its line number; on older builds those lines lose their number.",
});
editor.defineConfigBoolean("bubbles_on_typing", {
  default: true,
  description: "Send a bubble up from the line you are typing on.",
});

interface Settings {
  feed_on_save?: boolean;
  bubbles_on_typing?: boolean;
  swim_on_blank_lines?: boolean;
}
function settings(): Settings {
  return (editor.getPluginConfig() ?? {}) as Settings;
}
function blankLines(): boolean {
  return settings().swim_on_blank_lines === true;
}
function feedOnSave(): boolean {
  return settings().feed_on_save !== false;
}
function bubblesOnTyping(): boolean {
  return settings().bubbles_on_typing !== false;
}

editor.debug("Aquarium plugin loaded");
