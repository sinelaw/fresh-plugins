/// <reference path="./lib/fresh.d.ts" />

// Bonsai — a little tree that grows as you write.
//
// Every day you get a new seed. Each word you type by hand (in any file)
// grows today's bonsai a little; when you reach your daily goal it blooms
// and sheds a few petals. Pasted text, agent edits and other plugins'
// inserts don't count, and deleting never takes growth away: the tree
// measures effort, not output.
//
// The tree is grown by a small seeded random-walk "gardener" (inspired by
// the terminal toy cbonsai): a trunk climbs and sways, throws off branches
// that trend left and right, and every dying tip bursts into leaves. The
// whole tree is planned up front from the seed and the panel size, then
// revealed stroke by stroke as you write, so the same day always grows the
// same tree.
//
// Nothing is generated into your text. The plugin only watches keystrokes.

const editor = getEditor();

type RGB = [number, number, number];
type Kind = "trunk" | "left" | "right" | "dying" | "leaf";

interface Stroke {
  x: number;
  y: number;
  ch: string;
  kind: Kind;
  shade: number; // index into the palette for its kind
  t: number; // growth time: steps from the seed along its branch
}

interface Day {
  words: number; // words typed by hand today
  chars: number; // hand-typed characters since the last finished word
  seed: number; // replanting bumps this
  bloomed: boolean;
}

interface Petal {
  x: number;
  y: number;
  vy: number;
  ch: string;
  shade: number;
}

interface Panel {
  bufferId: number;
  splitId: number;
  w: number;
  h: number;
  plan: Stroke[];
  planKey: string;
  shown: number; // strokes drawn last render
  lapse: number | null; // time-lapse: strokes revealed so far, or null
  timer: number | null;
  petals: Petal[];
  petalFrames: number; // frames of shedding left
  hold: number; // time-lapse: frames spent showing the full tree
}

const NS = "bonsai";
const STATUS_TOKEN = "growth";
const PANEL_COLS = 44;
const HEADER_ROWS = 3;
const POT_ROWS = 4;
const WORD_CHARS = 6; // a word in progress grows the tree a sixth per letter

const TRUNK: RGB[] = [[150, 96, 52], [122, 78, 40], [176, 118, 66], [98, 64, 36]];
const LEAF: RGB[] = [[84, 168, 72], [58, 132, 56], [126, 196, 94], [42, 110, 52], [160, 210, 110]];
const BLOSSOM: RGB[] = [[255, 176, 206], [255, 214, 228], [238, 128, 172], [255, 238, 244]];
const POT_RIM: RGB = [70, 140, 160];
const POT_BODY: RGB = [46, 104, 128];
const POT_SHADOW: RGB = [30, 70, 90];
const SOIL: RGB = [112, 80, 52];
const MOSS: RGB = [96, 150, 70];
const DIM = ["editor", "line_number_fg"].join(".");

const t = (key: string, params?: Record<string, string>): string => editor.t(key, params);

// --------------------------------------------------------------------------
// Settings & state
// --------------------------------------------------------------------------

editor.defineConfigInteger("daily_goal", {
  default: 500,
  minimum: 10,
  maximum: 20000,
  description: "Words typed by hand that grow today's bonsai to full size (it blooms when you reach them).",
});
editor.defineConfigBoolean("status_bar_badge", {
  default: true,
  description: "Show today's growth (e.g. 🌱 62%) in the status bar.",
});

function cfg(): { daily_goal?: number; status_bar_badge?: boolean } {
  return (editor.getPluginConfig() ?? {}) as { daily_goal?: number; status_bar_badge?: boolean };
}

function goal(): number {
  const override = editor.stateGet(NS, "goal");
  const n = override ? parseInt(override, 10) : (cfg().daily_goal ?? 500);
  return Number.isFinite(n) && n > 0 ? n : 500;
}

function todayKey(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

let dayKey = todayKey();
let day: Day = loadDay(dayKey);
let dirty = false;

function loadDay(key: string): Day {
  const raw = editor.stateGet(NS, "day:" + key);
  if (raw) {
    try {
      const d = JSON.parse(raw) as Partial<Day>;
      return { words: d.words ?? 0, chars: d.chars ?? 0, seed: d.seed ?? 0, bloomed: !!d.bloomed };
    } catch {
      // fall through to a fresh day
    }
  }
  return { words: 0, chars: 0, seed: 0, bloomed: false };
}

function saveDay(): void {
  if (!dirty) return;
  editor.stateSet(NS, "day:" + dayKey, JSON.stringify(day));
  dirty = false;
}

/** Roll over at midnight: yesterday's tree is kept in the garden. */
function checkDay(): void {
  const k = todayKey();
  if (k === dayKey) return;
  saveDay();
  dayKey = k;
  day = loadDay(k);
  if (panel) panel.planKey = "";
}

function progress(): number {
  const g = goal();
  return Math.min(1, (day.words + Math.min(1, day.chars / WORD_CHARS)) / g);
}

// --------------------------------------------------------------------------
// The gardener: plan a whole tree from a seed
// --------------------------------------------------------------------------

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Pick from weighted buckets: pick(r, [[-1, 2], [0, 5], [1, 3]]). */
function pick(r: () => number, table: [number, number][]): number {
  let total = 0;
  for (const [, w] of table) total += w;
  let roll = r() * total;
  for (const [v, w] of table) {
    roll -= w;
    if (roll < 0) return v;
  }
  return table[table.length - 1][0];
}

function plan(w: number, h: number, seed: number): Stroke[] {
  const r = rng(seed);
  const strokes: Stroke[] = [];
  // A tall pane grows a taller tree; a wide one a wider crown.
  const life0 = Math.max(16, Math.min(52, Math.round(h * 1.45 + w * 0.2)));
  const spread = Math.max(4, Math.round(w / 9)); // steps between branch forks
  let sides = r() < 0.5 ? 0 : 1;
  let budget = 2600; // hard cap on strokes, so a freak seed can't run away

  const draw = (x: number, y: number, ch: string, kind: Kind, time: number) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const palette = kind === "leaf" || kind === "dying" ? LEAF : TRUNK;
    strokes.push({ x, y, ch, kind, shade: Math.floor(r() * palette.length), t: time });
  };

  const glyph = (kind: Kind, life: number, dx: number, dy: number): string => {
    if (life < 3 || kind === "dying" || kind === "leaf") {
      return pick(r, [[0, 7], [1, 2], [2, 1]]) === 0 ? "&" : r() < 0.5 ? "@" : "%";
    }
    if (kind === "trunk") {
      if (dy === 0) return r() < 0.5 ? "/~" : "~\\";
      if (dx < 0) return "\\|";
      if (dx > 0) return "|/";
      return "/|\\";
    }
    // branches
    if (dy > 0) return kind === "left" ? "\\" : "/";
    if (dy === 0) return kind === "left" ? "\\_" : "_/";
    if (dx < 0) return "\\|";
    if (dx > 0) return "/";
    return "/|";
  };

  const grow = (x: number, y: number, kind: Kind, life: number, t0: number) => {
    const start = life;
    let cooldown = spread;
    while (life > 0 && budget > 0) {
      budget--;
      life--;
      const age = start - life;
      const now = t0 + age;
      let dx = 0;
      let dy = 0;
      switch (kind) {
        case "trunk":
          if (age <= 2 || life < 4) {
            dx = pick(r, [[-1, 1], [0, 1], [1, 1]]);
          } else if (age < spread * 3) {
            // a young trunk flares out at the base
            dy = age % Math.max(1, Math.floor(spread / 2)) === 0 ? -1 : 0;
            dx = pick(r, [[-2, 1], [-1, 3], [0, 2], [1, 3], [2, 1]]);
          } else {
            dy = r() < 0.72 ? -1 : 0;
            dx = pick(r, [[-1, 1], [0, 1], [1, 1]]);
          }
          break;
        case "left":
        case "right": {
          dy = pick(r, [[-1, 2], [0, 6], [1, 2]]);
          const out = pick(r, [[2, 2], [1, 4], [0, 3], [-1, 1]]);
          dx = kind === "left" ? -out : out;
          break;
        }
        case "dying":
          dy = pick(r, [[-1, 2], [0, 7], [1, 1]]);
          dx = pick(r, [[-3, 1], [-2, 2], [-1, 3], [0, 3], [1, 3], [2, 2], [3, 1]]);
          break;
        case "leaf":
          dy = pick(r, [[-1, 3], [0, 4], [1, 3]]);
          dx = pick(r, [[-1, 1], [0, 1], [1, 1]]);
          break;
      }
      if (dy > 0 && y > h - 3) dy = 0; // don't dig into the pot
      if (dy < 0 && y < 2) dy = 0; // nor out through the header
      if (x + dx < 2) dx = Math.abs(dx); // and keep off the panel's edges
      if (x + dx > w - 4) dx = -Math.abs(dx);

      if (life < 3) {
        grow(x, y, "leaf", kind === "leaf" ? life : life + 2, now);
      } else if (kind === "trunk" && life < spread + 2) {
        grow(x, y, "dying", life, now);
      } else if ((kind === "left" || kind === "right") && life < spread + 2) {
        grow(x, y, "dying", life, now);
      } else if (kind === "trunk" && age > spread * 1.5 && y < h - 6 && (r() < 0.4 || life % spread === 0)) {
        if (r() < 0.125 && life > 7) {
          cooldown = spread * 2;
          grow(x, y, "trunk", life + pick(r, [[-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1]]), now);
        } else if (cooldown <= 0) {
          cooldown = Math.round(spread * 1.4);
          sides++;
          grow(x, y, sides % 2 === 0 ? "left" : "right", Math.round(life * 0.75) + spread, now);
        }
      }
      cooldown--;

      x += dx;
      y += dy;
      const s = glyph(kind, life, dx, dy);
      for (let i = 0; i < s.length; i++) draw(x + i, y, s[i], life < 3 ? "leaf" : kind, now);
    }
  };

  grow(Math.floor(w / 2) - 1, h - 1, "trunk", life0, 0);
  // Reveal the tree as it would really grow: every branch at once, trunk
  // first, leaves last (a stable sort keeps the walk order within a step).
  return strokes.map((s, i) => ({ s, i })).sort((a, b) => a.s.t - b.s.t || a.i - b.i).map((e) => e.s);
}

// --------------------------------------------------------------------------
// Rendering
// --------------------------------------------------------------------------

interface Cell {
  ch: string;
  fg: RGB | string | null;
  bold?: boolean;
}

function blank(w: number, h: number): Cell[][] {
  const g: Cell[][] = [];
  for (let y = 0; y < h; y++) {
    const row: Cell[] = [];
    for (let x = 0; x < w; x++) row.push({ ch: " ", fg: null });
    g.push(row);
  }
  return g;
}

function put(g: Cell[][], x: number, y: number, s: string, fg: RGB | string | null, bold = false): void {
  if (y < 0 || y >= g.length) return;
  const chars = [...s];
  for (let i = 0; i < chars.length; i++) {
    const xx = x + i;
    if (xx >= 0 && xx < g[y].length) g[y][xx] = { ch: chars[i], fg, bold };
  }
}

function drawPot(g: Cell[][], top: number, w: number, frac: number): void {
  const pw = Math.min(w - 4, 30);
  const x0 = Math.floor((w - pw) / 2);
  // soil, with a little moss once something is growing
  for (let i = 0; i < pw - 2; i++) {
    const moss = frac > 0 && (i * 5 + 3) % 7 < 2;
    put(g, x0 + 1 + i, top, "▄", moss ? MOSS : SOIL);
  }
  put(g, x0, top + 1, "▐" + "▀".repeat(pw - 2) + "▌", POT_RIM);
  put(g, x0 + 1, top + 2, "▜" + "█".repeat(pw - 4) + "▛", POT_BODY);
  put(g, x0 + 2, top + 3, "▀" + " ".repeat(pw - 6) + "▀", POT_SHADOW);
}

function bar(frac: number, width: number): string {
  const full = Math.round(frac * width);
  return "▰".repeat(full) + "▱".repeat(Math.max(0, width - full));
}

function render(p: Panel): TextPropertyEntry[] {
  const w = p.w;
  const treeH = Math.max(4, p.h - HEADER_ROWS - POT_ROWS);
  const frac = p.lapse !== null ? p.lapse / Math.max(1, p.plan.length) : progress();
  const n = p.lapse !== null ? p.lapse : Math.round(frac * p.plan.length);
  p.shown = n;
  const bloom = p.lapse === null ? day.bloomed || frac >= 1 : p.lapse >= p.plan.length && day.bloomed;

  const g = blank(w, p.h);
  // header
  const g0 = goal();
  const growing = p.lapse !== null && p.lapse < p.plan.length;
  const title = growing ? t("panel.lapse") : bloom ? t("panel.bloomed") : t("panel.title");
  put(g, 1, 0, title, bloom ? BLOSSOM[2] : LEAF[2], true);
  put(g, Math.max(1, w - dayKey.length - 1), 0, dayKey, DIM);
  const bw = Math.max(6, Math.min(20, w - 22));
  put(g, 1, 1, bar(frac, bw), bloom ? BLOSSOM[0] : LEAF[0]);
  const words = t("panel.words", { n: String(day.words), goal: String(g0) });
  put(g, bw + 2, 1, words, DIM);

  // tree
  const tg = blank(w, treeH);
  for (let i = 0; i < n && i < p.plan.length; i++) {
    const s = p.plan[i];
    let fg: RGB;
    if (s.kind === "leaf" || s.kind === "dying") {
      const flower = bloom && (s.x * 7 + s.y * 13 + s.shade) % 4 === 0;
      fg = flower ? BLOSSOM[(s.x + s.y) % BLOSSOM.length] : LEAF[s.shade % LEAF.length];
      tg[s.y][s.x] = { ch: flower ? "✿" : s.ch, fg, bold: flower || s.shade === 2 };
    } else {
      fg = TRUNK[s.shade % TRUNK.length];
      tg[s.y][s.x] = { ch: s.ch, fg, bold: s.shade === 2 };
    }
  }
  if (n === 0) put(tg, Math.floor(w / 2) - 1, treeH - 1, ".", LEAF[0]);
  // petals drifting down
  for (const pe of p.petals) {
    const x = Math.round(pe.x);
    const y = Math.floor(pe.y);
    if (y >= 0 && y < treeH && x >= 0 && x < w && tg[y][x].ch === " ") {
      tg[y][x] = { ch: pe.ch, fg: BLOSSOM[pe.shade % BLOSSOM.length] };
    }
  }
  for (let y = 0; y < treeH; y++) g[HEADER_ROWS + y] = tg[y];
  drawPot(g, HEADER_ROWS + treeH, w, frac);

  // to entries
  const entries: TextPropertyEntry[] = [];
  for (let y = 0; y < g.length; y++) {
    const row = g[y];
    let last = row.length;
    while (last > 0 && row[last - 1].ch === " ") last--;
    let text = "";
    const overlays: InlineOverlay[] = [];
    let runStart = 0;
    for (let x = 0; x < last; x++) {
      text += row[x].ch;
      const c = row[x];
      const nx = row[x + 1];
      const end = x === last - 1 || !nx || nx.fg !== c.fg || !!nx.bold !== !!c.bold;
      if (end) {
        if (c.fg) overlays.push({ start: runStart, end: x + 1, unit: "char", style: { fg: c.fg, bold: !!c.bold } });
        runStart = x + 1;
      }
    }
    entries.push({ text: text + "\n", inlineOverlays: overlays });
  }
  return entries;
}

// --------------------------------------------------------------------------
// The panel
// --------------------------------------------------------------------------

let panel: Panel | null = null;
let opening = false;

function measure(p: Panel): void {
  const s = editor.listSplits().find((x) => x.splitId === p.splitId);
  if (s) {
    p.w = Math.max(16, s.width - 1);
    p.h = Math.max(10, s.height - 1);
  }
}

function ensurePlan(p: Panel): void {
  const treeH = Math.max(4, p.h - HEADER_ROWS - POT_ROWS);
  const seed = hash(`${dayKey}#${day.seed}`);
  const key = `${seed}:${p.w}x${treeH}`;
  if (key === p.planKey) return;
  p.plan = plan(p.w, treeH, seed);
  p.planKey = key;
}

function paint(force = false): void {
  const p = panel;
  if (!p) return;
  measure(p);
  ensurePlan(p);
  const want = p.lapse !== null ? p.lapse : Math.round(progress() * p.plan.length);
  if (!force && want === p.shown && p.petals.length === 0) return;
  const ok = editor.setVirtualBufferContent(p.bufferId, render(p) as unknown as Record<string, unknown>[]);
  if (!ok) closed();
}

async function openPanel(): Promise<void> {
  if (panel || opening) return;
  opening = true;
  try {
    checkDay();
    const origSplit = editor.getActiveSplitId();
    const screen = editor.getScreenSize();
    const ratio = Math.max(0.45, Math.min(0.8, 1 - PANEL_COLS / Math.max(60, screen.width)));
    const res = await editor.createVirtualBufferInSplit({
      name: "*Bonsai*",
      mode: "bonsai",
      readOnly: true,
      editingDisabled: true,
      showLineNumbers: false,
      showCursors: false,
      lineWrap: false,
      direction: "vertical",
      ratio,
      entries: [],
    });
    panel = {
      bufferId: res.bufferId,
      splitId: res.splitId ?? editor.getActiveSplitId(),
      w: PANEL_COLS,
      h: Math.max(12, screen.height - 4),
      plan: [],
      planKey: "",
      shown: -1,
      lapse: null,
      timer: null,
      petals: [],
      petalFrames: 0,
      hold: 0,
    };
    paint(true);
    if (origSplit !== panel.splitId) editor.focusSplit(origSplit);
    editor.setStatus(t("status.opened", { pct: String(Math.floor(progress() * 100)) }));
  } finally {
    opening = false;
  }
}

function closePanel(): void {
  const p = panel;
  if (!p) return;
  panel = null;
  if (p.timer !== null) editor.clearInterval(p.timer);
  editor.closeBuffer(p.bufferId, true);
  editor.closeSplit(p.splitId);
}

function closed(): void {
  const p = panel;
  if (!p) return;
  if (p.timer !== null) editor.clearInterval(p.timer);
  panel = null;
}

async function toggle(): Promise<void> {
  if (panel) {
    closePanel();
    editor.setStatus(t("status.closed"));
  } else {
    await openPanel();
  }
}

// --------------------------------------------------------------------------
// Animation: time-lapse and falling petals share one timer
// --------------------------------------------------------------------------

function startTimer(): void {
  const p = panel;
  if (!p || p.timer !== null) return;
  p.timer = editor.setInterval(60, "bonsai_tick");
}

function tick(): void {
  const p = panel;
  if (!p) return;
  if (p.lapse !== null) {
    if (p.lapse < p.plan.length) {
      const step = Math.max(2, Math.ceil(p.plan.length / 40));
      p.lapse = Math.min(p.plan.length, p.lapse + step);
      if (p.lapse >= p.plan.length && day.bloomed) shed(p, 45);
    } else if (p.hold++ > 25 && p.petalFrames === 0) {
      // held the full tree for a moment: back to today's growth
      p.lapse = null;
      p.hold = 0;
      editor.setStatus(t("status.lapse_done", { pct: String(Math.floor(progress() * 100)) }));
    }
  }
  if (p.petals.length > 0 || p.petalFrames > 0) stepPetals(p);
  paint(true);
  if (p.lapse === null && p.petals.length === 0 && p.petalFrames === 0) {
    if (p.timer !== null) editor.clearInterval(p.timer);
    p.timer = null;
  }
}

/** Petals shed from the leaves for a few seconds after blooming. */
function shed(p: Panel, frames: number): void {
  p.petalFrames = frames;
  startTimer();
}

function stepPetals(p: Panel): void {
  const treeH = Math.max(4, p.h - HEADER_ROWS - POT_ROWS);
  if (p.petalFrames > 0) {
    p.petalFrames--;
    const upTo = Math.max(0, Math.min(p.plan.length, p.shown));
    for (let tries = 0; tries < 6; tries++) {
      if (upTo === 0 || Math.random() > 0.5) continue;
      const s = p.plan[Math.floor(Math.random() * upTo)];
      if (s.kind !== "leaf" && s.kind !== "dying") continue;
      p.petals.push({
        x: s.x,
        y: s.y + 1,
        vy: 0.2 + Math.random() * 0.3,
        ch: ["❀", "·", "*", "✿", "•", "·"][Math.floor(Math.random() * 6)],
        shade: Math.floor(Math.random() * BLOSSOM.length),
      });
    }
  }
  const sway = Math.sin(Date.now() / 400) * 0.4;
  p.petals = p.petals.filter((pe) => {
    pe.y += pe.vy;
    pe.x += sway + (Math.random() - 0.5) * 0.6;
    return pe.y < treeH && pe.x >= 0 && pe.x < p.w;
  });
}

async function timeLapse(): Promise<void> {
  if (!panel) await openPanel();
  const p = panel;
  if (!p) return;
  p.lapse = 0;
  p.hold = 0;
  startTimer();
  editor.setStatus(t("status.lapse"));
}

// --------------------------------------------------------------------------
// Watching the writer
// --------------------------------------------------------------------------

const PAIRS = new Set(["()", "[]", "{}", '""', "''", "``", "<>", "**", "__", "“”", "‘’"]);
function looksTyped(text: string): boolean {
  if ([...text].length === 1) return true;
  if (/^\r?\n[ \t]*$/.test(text)) return true;
  return PAIRS.has(text);
}

const lastWasLetter = new Map<number, boolean>();
const virtualBuffers = new Map<number, boolean>();

function isVirtual(bufferId: number): boolean {
  const known = virtualBuffers.get(bufferId);
  if (known !== undefined) return known;
  const info = editor.getBufferInfo(bufferId);
  if (!info) return false; // not in the snapshot yet: ask again next keystroke
  virtualBuffers.set(bufferId, info.is_virtual);
  return info.is_virtual;
}

function onInsert(d: { buffer_id: number; text: string }): void {
  if (!d || !looksTyped(d.text) || isVirtual(d.buffer_id)) return;
  checkDay();
  const ch = d.text[0];
  const letter = /[\p{L}\p{N}'’-]/u.test(ch);
  const was = lastWasLetter.get(d.buffer_id) ?? false;
  const before = progress();
  if (letter) {
    day.chars++;
  } else if (was && day.chars > 0) {
    // a word just ended
    day.words++;
    day.chars = 0;
    saveSoon();
  }
  lastWasLetter.set(d.buffer_id, letter);
  dirty = true;
  const after = progress();
  if (after >= 1 && !day.bloomed) {
    day.bloomed = true;
    dirty = true;
    saveDay();
    editor.setStatus(t("status.bloom", { n: String(goal()) }));
    if (panel) {
      paint(true);
      shed(panel, 90);
    }
  } else if (Math.floor(after * 4) > Math.floor(before * 4) && after < 1) {
    editor.setStatus(t("status.milestone", { pct: String(Math.floor(after * 100)) }));
  }
  paint();
  badge(d.buffer_id);
}

let saveTimer: number | null = null;
function saveSoon(): void {
  if (saveTimer !== null) return;
  saveTimer = editor.setTimeout(2000, "bonsai_save");
}
function flushSave(): void {
  saveTimer = null;
  saveDay();
}

// --------------------------------------------------------------------------
// Status bar
// --------------------------------------------------------------------------

function sprout(frac: number): string {
  if (day.bloomed || frac >= 1) return "🌸";
  if (frac >= 0.5) return "🌳";
  if (frac >= 0.15) return "🌿";
  return "🌱";
}

function badge(bufferId?: number): void {
  if (cfg().status_bar_badge === false) return;
  const id = bufferId ?? editor.getActiveBufferId();
  const f = progress();
  editor.setStatusBarValue(id, STATUS_TOKEN, `${sprout(f)} ${Math.floor(f * 100)}%`);
}

editor.registerStatusBarElement(STATUS_TOKEN, t("statusbar.label"));
function placeBadge(): void {
  if (cfg().status_bar_badge === false) return;
  const token = `{${editor.pluginName()}:${STATUS_TOKEN}}`;
  const sb = editor.getConfig().editor?.status_bar ?? {};
  const placed = [...(sb.left ?? []), ...(sb.right ?? [])].includes(token);
  // Joined at runtime: `fresh --cmd script check` reads a literal
  // "editor" + "." + name as an editor API call.
  const rightPath = ["editor", "status_bar", "right"].join(".");
  if (!placed) editor.setSetting(rightPath, [token, ...(sb.right ?? [])]);
  badge();
}

// --------------------------------------------------------------------------
// Commands
// --------------------------------------------------------------------------

function replant(): void {
  checkDay();
  day.seed++;
  dirty = true;
  saveDay();
  if (panel) {
    panel.planKey = "";
    paint(true);
  }
  editor.setStatus(t("status.replanted"));
}

async function setGoal(): Promise<void> {
  const v = await editor.prompt(t("prompt.goal"), String(goal()));
  if (v === null) return;
  const n = parseInt(v.trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > 100000) {
    editor.setStatus(t("status.bad_goal"));
    return;
  }
  editor.stateSet(NS, "goal", String(n));
  if (progress() < 1 && day.bloomed) {
    // raising the goal un-blooms today's tree until you get there again
    day.bloomed = false;
    dirty = true;
    saveDay();
  }
  editor.setStatus(t("status.goal", { n: String(n), pct: String(Math.floor(progress() * 100)) }));
  paint(true);
  badge();
}

function garden(): void {
  checkDay();
  const keys = editor
    .stateKeys(NS)
    .filter((k) => k.startsWith("day:"))
    .map((k) => k.slice(4))
    .sort();
  const days = keys.slice(-14);
  if (days.length === 0) {
    editor.setStatus(t("status.garden_empty"));
    return;
  }
  const g = goal();
  let total = 0;
  let blooms = 0;
  const strip = days
    .map((k) => {
      const d = k === dayKey ? day : loadDay(k);
      total += d.words;
      if (d.bloomed) blooms++;
      const f = Math.min(1, d.words / g);
      return d.bloomed ? "🌸" : f >= 0.5 ? "🌳" : f >= 0.15 ? "🌿" : f > 0 ? "🌱" : "·";
    })
    .join("");
  editor.setStatus(
    t("status.garden", { strip, days: String(days.length), words: String(total), blooms: String(blooms) }),
  );
}

registerHandler("bonsai_toggle", toggle);
registerHandler("bonsai_close", () => {
  closePanel();
  editor.setStatus(t("status.closed"));
});
registerHandler("bonsai_replant", replant);
registerHandler("bonsai_timelapse", timeLapse);
registerHandler("bonsai_goal", setGoal);
registerHandler("bonsai_garden", garden);
registerHandler("bonsai_tick", tick);
registerHandler("bonsai_save", flushSave);
registerHandler("bonsai_ready", placeBadge);
registerHandler("bonsai_insert", onInsert);
registerHandler("bonsai_resize", () => paint(true));
registerHandler("bonsai_buffer_activated", (d: { buffer_id: number }) => badge(d?.buffer_id));
registerHandler("bonsai_buffer_closed", (d: { buffer_id: number }) => {
  if (panel && d && d.buffer_id === panel.bufferId) closed();
  lastWasLetter.delete(d?.buffer_id);
  virtualBuffers.delete(d?.buffer_id);
});

editor.defineMode(
  "bonsai",
  [
    ["q", "bonsai_close"],
    ["Escape", "bonsai_close"],
    ["r", "bonsai_replant"],
    ["t", "bonsai_timelapse"],
    ["g", "bonsai_garden"],
  ],
  true,
);

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "bonsai_toggle");
editor.registerCommand("%cmd.timelapse", "%cmd.timelapse_desc", "bonsai_timelapse");
editor.registerCommand("%cmd.replant", "%cmd.replant_desc", "bonsai_replant");
editor.registerCommand("%cmd.goal", "%cmd.goal_desc", "bonsai_goal");
editor.registerCommand("%cmd.garden", "%cmd.garden_desc", "bonsai_garden");

editor.on("after_insert", "bonsai_insert");
editor.on("resize", "bonsai_resize");
editor.on("buffer_activated", "bonsai_buffer_activated");
editor.on("buffer_closed", "bonsai_buffer_closed");
editor.on("ready", "bonsai_ready");
editor.on("config_changed", "bonsai_ready");
if ((editor.getConfig().editor?.status_bar?.right ?? []).length > 0) placeBadge();

editor.debug("Bonsai plugin loaded");
