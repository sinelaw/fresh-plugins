/// <reference path="./lib/fresh.d.ts" />

// Bonsai — a little tree that grows as you write.
//
// A file only counts once you say so. For each file you pick one of:
//
//   Daily goal    its hand-typed words grow today's shared tree
//   File goal     it grows a tree of its own, with its own daily goal
//                 (its words still add to the daily total)
//   Don't count   never counted, never asked about again
//
// Until you choose, the file is "Not counted": words typed there are kept
// aside for the day and credited the moment you choose a goal, so you can
// start writing first and decide later.
//
// Only words typed by hand count. Pasted text, agent edits and other
// plugins' inserts don't, and deleting never takes growth away: the tree
// measures effort, not output. Reach a goal and the tree blooms.
//
// The tree is grown by a small seeded random-walk "gardener" (inspired by
// the terminal toy cbonsai). The whole tree is planned up front from a seed
// and revealed stroke by stroke as you write, so the same day always grows
// the same tree.
//
// The panel is a sidebar section built from Fresh's widget API: the tree
// is a `raw` block, the choice a radio group, the goal a number field.
//
// Nothing is ever written into your files. The plugin only watches.

const editor = getEditor();

type RGB = [number, number, number];
type Kind = "trunk" | "left" | "right" | "dying" | "leaf";
type Mode = "daily" | "file" | "off";

interface Stroke {
  x: number;
  y: number;
  ch: string;
  kind: Kind;
  shade: number; // index into the palette for its kind
  t: number; // growth time: steps from the seed along its branch
}

/** What you chose for one file. Absent = not counted yet. */
interface FileSetting {
  mode: Mode;
  goal: number; // the file goal (only read in "file" mode)
}

/** Today's shared tree. */
interface Day {
  words: number; // counted words typed by hand today, all files
  seed: number; // "New Shape" bumps this
  bloomed: boolean;
  goal?: number; // the daily goal in force (for History; absent in 0.1's records)
}

/** Today, in one file. */
interface FileDay {
  words: number; // words typed by hand here today (counted or not)
  pending: number; // of those, typed while the file was not counted yet
  seed: number;
  bloomed: boolean;
}

interface Petal {
  x: number;
  y: number;
  vy: number;
  ch: string;
  shade: number;
}

const NS = "bonsai";
const STATUS_TOKEN = "growth";
const PANEL_ID = 1;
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
const AMBER: RGB = [214, 170, 90];
// Theme key, joined at runtime so `fresh --cmd script check` doesn't read the
// literal as an `editor.*` API call.
const DIM = ["editor", "line_number_fg"].join(".");

const t = (key: string, params?: Record<string, string>): string => editor.t(key, params);

// --------------------------------------------------------------------------
// Settings
// --------------------------------------------------------------------------

const GOAL_MIN = 10;
const GOAL_MAX = 100000;

editor.defineConfigInteger("daily_goal", {
  default: 500,
  minimum: GOAL_MIN,
  maximum: GOAL_MAX,
  description: "Words typed by hand (in files you count toward the daily goal) that grow today's tree to full size.",
});
editor.defineConfigBoolean("status_bar_badge", {
  default: true,
  description: "Show this file's progress (e.g. Daily 42%) in the status bar.",
});
editor.defineConfigInteger("panel_rows", {
  default: 0,
  minimum: 0,
  maximum: 80,
  description: "Height of the Bonsai sidebar section in rows (0 = fit the screen).",
});

interface Cfg {
  daily_goal?: number;
  status_bar_badge?: boolean;
  panel_rows?: number;
}
function cfg(): Cfg {
  return (editor.getPluginConfig() ?? {}) as Cfg;
}

function validGoal(n: number): boolean {
  return Number.isFinite(n) && n >= GOAL_MIN && n <= GOAL_MAX;
}

// The daily goal is read on every keystroke, and `stateGet` reads a file, so
// it is cached. A goal set from the panel or a command overrides the setting
// until the setting itself is changed.
let goalCache: number | null = null;
let lastCfgGoal = cfg().daily_goal;

interface GoalOverride {
  n: number; // the goal set from the panel or a command
  cfg?: number; // the `daily_goal` setting at that moment
}

function dailyGoal(): number {
  if (goalCache === null) {
    const setting = cfg().daily_goal ?? 500;
    const o = readGoalOverride();
    // The override stands until the setting itself changes (even while
    // Fresh was closed).
    const n = o && o.cfg === cfg().daily_goal ? o.n : setting;
    goalCache = validGoal(n) ? n : 500;
  }
  return goalCache;
}

function readGoalOverride(): GoalOverride | null {
  const raw = editor.stateGet(NS, "goal");
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as GoalOverride | number;
    if (typeof o !== "number") return o;
    // 0.1 stored a bare number: keep it, and record the setting it goes with.
    const upgraded: GoalOverride = { n: o, cfg: cfg().daily_goal };
    editor.stateSet(NS, "goal", JSON.stringify(upgraded));
    return upgraded;
  } catch {
    return null;
  }
}

function storeDailyGoal(n: number): void {
  const o: GoalOverride = { n, cfg: cfg().daily_goal };
  editor.stateSet(NS, "goal", JSON.stringify(o));
  goalCache = n;
}

// --------------------------------------------------------------------------
// State: today, and each file
// --------------------------------------------------------------------------
//
// Plugin-state keys become file names on disk (`<key>.json`), so they use
// only letters, digits and "-": no ":" (not allowed in Windows file names)
// and no paths (file keys are hashed).

const K = {
  day: (date: string) => `day-${date}`,
  file: (slot: string) => `file-${slot}`,
  fday: (date: string, slot: string) => `fday-${date}-${slot}`,
};

function todayKey(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function readJson<T>(key: string): Partial<T> | null {
  const raw = editor.stateGet(NS, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Partial<T>;
  } catch {
    return null;
  }
}

/** One-time housekeeping at load: rename 0.1's `day:<date>` keys, and drop
 *  per-file records older than a month (History only reads `day-*`). */
function migrateAndPrune(): void {
  const keys = editor.stateKeys(NS);
  const have = new Set(keys);
  const cutoff = new Date(Date.now() - 31 * 86400000);
  const p = (n: number) => String(n).padStart(2, "0");
  const old = `${cutoff.getFullYear()}-${p(cutoff.getMonth() + 1)}-${p(cutoff.getDate())}`;
  for (const k of keys) {
    if (k.startsWith("day:")) {
      const date = k.slice(4);
      const raw = editor.stateGet(NS, k);
      if (raw && !have.has(K.day(date))) editor.stateSet(NS, K.day(date), raw);
      editor.stateDelete(NS, k);
    } else if (k.startsWith("fday-") && k.slice(5, 15) < old) {
      editor.stateDelete(NS, k);
    }
  }
}
migrateAndPrune();

function loadDay(key: string): Day {
  const d = readJson<Day>(K.day(key));
  return { words: d?.words ?? 0, seed: d?.seed ?? 0, bloomed: !!d?.bloomed, goal: d?.goal };
}

let dayKey = todayKey();
let day: Day = loadDay(dayKey);
const fileDays = new Map<string, FileDay>(); // today's, by file key
const settings = new Map<string, FileSetting | null>(); // by file key
const dirtyFiles = new Set<string>();
let dayDirty = false;

/**
 * Last known path of each buffer ("" = unsaved). `getBufferInfo` only sees
 * the active window's buffers, so a buffer in another window is answered
 * from here instead of being mistaken for a new, unsaved one.
 */
const pathCache = new Map<number, string>();

function bufferPath(bufferId: number): string | null {
  const info = editor.getBufferInfo(bufferId);
  if (!info) return pathCache.get(bufferId) ?? null;
  const path = info.path ?? "";
  const was = pathCache.get(bufferId);
  pathCache.set(bufferId, path);
  if (was !== undefined && was !== path && path) moved(bufferId, was, path);
  return path;
}

/** A file's identity: its path, or the buffer for an unsaved one. Null when
 *  the buffer is unknown (not in this window, never seen). */
function fileKey(bufferId: number): string | null {
  const path = bufferPath(bufferId);
  if (path === null) return null;
  return path ? "p:" + path : "b:" + bufferId;
}

/** A buffer was saved under a new path (first save, or Save As). Its choice
 *  goes with it; an unsaved buffer's progress today goes with it too. */
function moved(bufferId: number, from: string, to: string): void {
  const oldKey = from ? "p:" + from : "b:" + bufferId;
  const newKey = "p:" + to;
  const s = setting(oldKey);
  if (s && !setting(newKey)) {
    settings.set(newKey, { ...s });
    saveSetting(newKey);
  }
  if (!from) {
    // Unsaved → saved: the words typed in it belong to the file now.
    const fd = fileDays.get(oldKey);
    if (fd) {
      const into = fileDay(newKey);
      into.words += fd.words;
      into.pending += fd.pending;
      into.bloomed = into.bloomed || fd.bloomed;
      fileDays.delete(oldKey);
      dirtyFiles.add(newKey);
    }
    settings.delete(oldKey);
  }
  saveSoon();
}

/** Plugin-state keys are file names on disk, so paths are hashed. */
function slot(key: string): string {
  return hash(key).toString(16);
}

function setting(key: string): FileSetting | null {
  if (settings.has(key)) return settings.get(key) ?? null;
  let s: FileSetting | null = null;
  if (key.startsWith("p:")) {
    const d = readJson<FileSetting>(K.file(slot(key)));
    if (d && (d.mode === "daily" || d.mode === "file" || d.mode === "off")) {
      s = { mode: d.mode, goal: d.goal && validGoal(d.goal) ? d.goal : dailyGoal() };
    }
  }
  settings.set(key, s);
  return s;
}

function saveSetting(key: string): void {
  if (!key.startsWith("p:")) return; // unsaved buffers: this session only
  const s = settings.get(key);
  if (s) editor.stateSet(NS, K.file(slot(key)), JSON.stringify(s));
  else editor.stateDelete(NS, K.file(slot(key)));
}

function fileDay(key: string): FileDay {
  let fd = fileDays.get(key);
  if (!fd) {
    const d = key.startsWith("p:") ? readJson<FileDay>(K.fday(dayKey, slot(key))) : null;
    fd = { words: d?.words ?? 0, pending: d?.pending ?? 0, seed: d?.seed ?? 0, bloomed: !!d?.bloomed };
    fileDays.set(key, fd);
  }
  return fd;
}

function flush(): void {
  if (dayDirty) {
    day.goal = dailyGoal();
    editor.stateSet(NS, K.day(dayKey), JSON.stringify(day));
    dayDirty = false;
  }
  for (const key of dirtyFiles) {
    const fd = fileDays.get(key);
    // Only counted files are written: a file you never chose for (say, code
    // you edit every day) leaves nothing on disk. Its held-back words live
    // until Fresh closes.
    if (fd && key.startsWith("p:") && counted(setting(key))) {
      editor.stateSet(NS, K.fday(dayKey, slot(key)), JSON.stringify(fd));
    }
  }
  dirtyFiles.clear();
}

let saveTimer: number | null = null;
function saveSoon(): void {
  if (saveTimer !== null) return;
  saveTimer = editor.setTimeout(1000, "bonsai_save");
}

/** Roll over at midnight: yesterday stays in History. */
function checkDay(): void {
  const k = todayKey();
  if (k === dayKey) return;
  flush();
  dayKey = k;
  day = loadDay(k);
  fileDays.clear();
  plans.clear();
  historyCache = null;
}

function counted(s: FileSetting | null): boolean {
  return !!s && s.mode !== "off";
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
// Drawing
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

function toEntries(g: Cell[][]): TextPropertyEntry[] {
  const entries: TextPropertyEntry[] = [];
  for (const row of g) {
    let last = row.length;
    while (last > 0 && row[last - 1].ch === " ") last--;
    let text = "";
    const overlays: InlineOverlay[] = [];
    let runStart = 0;
    for (let x = 0; x < last; x++) {
      const c = row[x];
      text += c.ch;
      const nx = row[x + 1];
      if (x === last - 1 || !nx || nx.fg !== c.fg || !!nx.bold !== !!c.bold) {
        if (c.fg) overlays.push({ start: runStart, end: x + 1, unit: "char", style: { fg: c.fg, bold: !!c.bold } });
        runStart = x + 1;
      }
    }
    entries.push({ text: text + "\n", inlineOverlays: overlays });
  }
  return entries;
}

function line(text: string, fg: RGB | string | null = null, bold = false): TextPropertyEntry {
  return {
    text: text + "\n",
    inlineOverlays: fg && text.length > 0 ? [{ start: 0, end: [...text].length, unit: "char", style: { fg, bold } }] : [],
  };
}

function bar(frac: number, width: number): string {
  const full = Math.round(frac * width);
  return "▰".repeat(full) + "▱".repeat(Math.max(0, width - full));
}

function potRows(w: number, frac: number): Cell[][] {
  const g = blank(w, POT_ROWS);
  const pw = Math.max(8, Math.min(w - 4, 30));
  const x0 = Math.floor((w - pw) / 2);
  for (let i = 0; i < pw - 2; i++) {
    const moss = frac > 0 && (i * 5 + 3) % 7 < 2;
    put(g, x0 + 1 + i, 0, "▄", moss ? MOSS : SOIL);
  }
  put(g, x0, 1, "▐" + "▀".repeat(pw - 2) + "▌", POT_RIM);
  put(g, x0 + 1, 2, "▜" + "█".repeat(pw - 4) + "▛", POT_BODY);
  put(g, x0 + 2, 3, "▀" + " ".repeat(pw - 6) + "▀", POT_SHADOW);
  return g;
}

const plans = new Map<string, Stroke[]>();
function planFor(seed: number, w: number, h: number): Stroke[] {
  const k = `${seed}:${w}x${h}`;
  let p = plans.get(k);
  if (!p) {
    if (plans.size > 16) plans.clear();
    p = plan(w, h, seed);
    plans.set(k, p);
  }
  return p;
}

/** The tree rows (without the pot). */
function treeRows(strokes: Stroke[], frac: number, bloom: boolean, w: number, h: number): Cell[][] {
  const g = blank(w, h);
  const n = Math.round(frac * strokes.length);
  for (let i = 0; i < n; i++) {
    const s = strokes[i];
    if (s.kind === "leaf" || s.kind === "dying") {
      const flower = bloom && (s.x * 7 + s.y * 13 + s.shade) % 4 === 0;
      g[s.y][s.x] = {
        ch: flower ? "✿" : s.ch,
        fg: flower ? BLOSSOM[(s.x + s.y) % BLOSSOM.length] : LEAF[s.shade % LEAF.length],
        bold: flower || s.shade === 2,
      };
    } else {
      g[s.y][s.x] = { ch: s.ch, fg: TRUNK[s.shade % TRUNK.length], bold: s.shade === 2 };
    }
  }
  if (n === 0) put(g, Math.floor(w / 2) - 1, h - 1, ".", LEAF[0]);
  for (const pe of petals) {
    const x = Math.round(pe.x);
    const y = Math.floor(pe.y);
    if (y >= 0 && y < h && x >= 0 && x < w && g[y][x].ch === " ") {
      g[y][x] = { ch: pe.ch, fg: BLOSSOM[pe.shade % BLOSSOM.length] };
    }
  }
  return g;
}

// --------------------------------------------------------------------------
// The file being looked at
// --------------------------------------------------------------------------

const lastWasLetter = new Map<number, boolean>();
const charsInWord = new Map<number, number>();
const virtualBuffers = new Map<number, boolean>();
const nudged = new Set<string>();
let activeFile: number | null = null;

function isVirtual(bufferId: number): boolean {
  const known = virtualBuffers.get(bufferId);
  if (known !== undefined) return known;
  const info = editor.getBufferInfo(bufferId);
  if (!info) return false; // not in the snapshot yet: ask again next time
  virtualBuffers.set(bufferId, info.is_virtual);
  return info.is_virtual;
}

interface View {
  bufferId: number;
  key: string;
  name: string;
  s: FileSetting | null;
  fd: FileDay;
}

function viewOf(bufferId: number): View | null {
  const key = fileKey(bufferId);
  if (key === null) return null;
  const path = pathCache.get(bufferId) ?? "";
  const name = path ? editor.pathBasename(path) : (editor.getBufferInfo(bufferId)?.name ?? t("panel.untitled"));
  return { bufferId, key, name, s: setting(key), fd: fileDay(key) };
}

function partial(bufferId: number): number {
  return Math.min(1, (charsInWord.get(bufferId) ?? 0) / WORD_CHARS);
}

function dailyFrac(extra = 0): number {
  return Math.min(1, (day.words + extra) / dailyGoal());
}

function fileFrac(v: View, extra = 0): number {
  const g = v.s?.goal ?? dailyGoal();
  return Math.min(1, (v.fd.words + extra) / Math.max(1, g));
}

/** The progress that matters for this file: its own goal, or the daily one. */
function fracFor(v: View): number {
  const extra = counted(v.s) ? partial(v.bufferId) : 0;
  return v.s?.mode === "file" ? fileFrac(v, extra) : dailyFrac(extra);
}

// --------------------------------------------------------------------------
// The panel (a sidebar section)
// --------------------------------------------------------------------------

let panelOpen = false;
let panelTitle = "";
let lastSpec = "";
let alignedFor = "";
let showHistory = false;
let rev = 0; // bumped when a choice changes from outside the panel
let petals: Petal[] = [];
let petalFrames = 0;
let timer: number | null = null;

// Sidebar width, from the configured explorer width (the plugin cannot read
// the section's real size). Recomputed on open, resize and config change,
// not per keystroke: `getConfig` converts the whole config.
let colsCache: number | null = null;
function sidebarCols(): number {
  if (colsCache === null) colsCache = measureCols();
  return colsCache;
}

function measureCols(): number {
  const screen = editor.getScreenSize();
  const c = editor.getConfig() as unknown as { file_explorer?: { width?: string | number } };
  const raw = String(c.file_explorer?.width ?? "30%").trim();
  let cols: number;
  if (raw.endsWith("%")) cols = Math.floor((screen.width * parseFloat(raw)) / 100);
  else if (raw.includes(".")) cols = Math.floor(screen.width * parseFloat(raw));
  else cols = parseInt(raw, 10);
  if (!Number.isFinite(cols) || cols <= 0) cols = Math.floor(screen.width * 0.3);
  return Math.max(20, Math.min(56, cols - 2));
}

function panelRows(): number {
  const want = cfg().panel_rows ?? 0;
  if (want > 0) return want;
  const h = editor.getScreenSize().height;
  return Math.max(14, Math.min(26, h - 16));
}

/** Rows left for the tree: the section's rows minus the header (up to 3
 *  lines), the choices (2, wrapped), the goal row, the pot and the hints. */
function treeHeight(): number {
  return Math.max(3, panelRows() - POT_ROWS - 7);
}

type Spec = WidgetSpec;

const col = (children: Spec[]): Spec => ({ kind: "col", children });
const row = (children: Spec[]): Spec => ({ kind: "row", children, wrap: true, justifyEnd: false });
const raw = (key: string, entries: TextPropertyEntry[]): Spec => ({ kind: "raw", key, entries });
const spacer = (cols: number): Spec => ({ kind: "spacer", cols, flex: false });
const button = (key: string, label: string, intent: ButtonKind = "normal"): Spec => ({
  kind: "button",
  key,
  label,
  focused: false,
  intent,
  disabled: false,
  focusable: true,
  bare: false,
  fullWidth: false,
});

/**
 * The three choices, drawn like a radio group but built from bare buttons
 * in a wrapping row: a `radio` widget never wraps, and the sidebar is often
 * narrower than "(•) Daily goal ( ) File goal ( ) Don't count".
 */
function modeChoices(v: View): Spec {
  const mode = v.s?.mode;
  const opt = (m: Mode, label: string): Spec => ({
    kind: "button",
    key: "choose-" + m,
    label: `${mode === m ? "(•)" : "( )"} ${label}`,
    focused: false,
    intent: "normal",
    disabled: false,
    focusable: true,
    bare: true,
    fullWidth: false,
    style: mode === m ? { bold: true } : undefined,
  });
  return row([opt("daily", t("opt.daily")), spacer(1), opt("file", t("opt.file")), spacer(1), opt("off", t("opt.off"))]);
}

function goalField(v: View): Spec {
  const isFile = v.s?.mode === "file";
  return {
    kind: "number",
    key: isFile ? `goal-file-${slot(v.key)}-${rev}` : `goal-daily-${rev}`,
    label: isFile ? t("opt.file") : t("opt.daily"),
    value: isFile ? (v.s?.goal ?? dailyGoal()) : dailyGoal(),
    min: GOAL_MIN,
    max: GOAL_MAX,
    step: 50,
    integer: true,
    percent: false,
    focused: false,
    labelWidth: 0,
  };
}

function hints(goal: boolean): Spec {
  const entries: HintEntry[] = [
    { keys: "Tab", label: t("hint.next") },
    { keys: "Space", label: t("hint.select") },
  ];
  if (goal) entries.push({ keys: "←/→", label: t("hint.goal") });
  return { kind: "hintBar", entries };
}

function dailyLine(): TextPropertyEntry {
  return line(t("panel.daily_line", { n: String(day.words), goal: String(dailyGoal()) }), DIM);
}

function progressLine(words: number, goal: number, frac: number, w: number, bloom: boolean): TextPropertyEntry {
  const bw = Math.max(6, Math.min(20, w - 24));
  const b = bar(frac, bw);
  const rest = `  ${t("panel.words", { n: String(words), goal: String(goal) })}  ${Math.floor(frac * 100)}%`;
  const color = bloom ? BLOSSOM[0] : LEAF[0];
  return {
    text: b + rest + "\n",
    inlineOverlays: [
      { start: 0, end: bw, unit: "char", style: { fg: color } },
      { start: bw, end: bw + [...rest].length, unit: "char", style: { fg: DIM } },
    ],
  };
}

function buildSpec(v: View): Spec {
  const w = sidebarCols();
  if (showHistory) return historySpec(w);
  const mode = v.s?.mode;

  if (!mode) {
    const seedRow = blank(w, 1);
    put(seedRow, Math.floor(w / 2) - 1, 0, ".", LEAF[0]);
    const pot = [...seedRow, ...potRows(w, 0)];
    const msg =
      v.fd.pending === 1
        ? t("panel.pending_one")
        : v.fd.pending > 1
          ? t("panel.pending", { n: String(v.fd.pending) })
          : t("panel.unset_msg");
    return col([
      raw("head", [line(t("state.unset"), AMBER, true), line(msg, DIM), line(""), line(t("panel.choose"))]),
      modeChoices(v),
      raw("pot", [line(""), ...toEntries(pot), line(""), dailyLine()]),
      hints(false),
    ]);
  }

  if (mode === "off") {
    return col([
      raw("head", [line(t("state.off"), DIM, true), line(t("panel.off_msg"), DIM), line(""), dailyLine(), line("")]),
      modeChoices(v),
      row([button("history", t("btn.history"))]),
      hints(false),
    ]);
  }

  const isFile = mode === "file";
  const h = treeHeight();
  const seed = isFile ? hash(`${dayKey}#${v.key}#${v.fd.seed}`) : hash(`${dayKey}#${day.seed}`);
  const frac = fracFor(v);
  const bloom = isFile ? v.fd.bloomed || frac >= 1 : day.bloomed || frac >= 1;
  const strokes = planFor(seed, w, h);
  const head: TextPropertyEntry[] = [
    line(isFile ? t("state.file") : t("state.daily"), bloom ? BLOSSOM[2] : LEAF[2], true),
    isFile
      ? progressLine(v.fd.words, v.s?.goal ?? dailyGoal(), frac, w, bloom)
      : progressLine(day.words, dailyGoal(), frac, w, bloom),
  ];
  if (isFile) head.push(dailyLine());
  // Controls first: if the sidebar gives the section fewer rows than its
  // content needs (a short screen, a narrow sidebar wrapping the choices),
  // the bottom of the tree and pot are cut, never the controls.
  return col([
    raw("head", head),
    modeChoices(v),
    row([goalField(v), spacer(2), button("history", t("btn.history"))]),
    raw("tree", [...toEntries(treeRows(strokes, frac, bloom, w, h)), ...toEntries(potRows(w, frac))]),
    hints(true),
  ]);
}

function dayLabel(k: string): string {
  const [y, m, d] = k.split("-").map((x) => parseInt(x, 10));
  const date = new Date(y, m - 1, d, 12);
  const weekdays = t("date.weekdays").split(",");
  const months = t("date.months").split(",");
  return `${weekdays[date.getDay()] ?? ""} ${months[m - 1] ?? m} ${String(d).padStart(2, " ")}`;
}

// History reads the namespace listing and up to 14 day records: built when
// opened, not on every keystroke.
let historyCache: TextPropertyEntry[] | null = null;

function historyRows(w: number): TextPropertyEntry[] {
  const keys = editor
    .stateKeys(NS)
    .filter((k) => k.startsWith("day-"))
    .map((k) => k.slice(4))
    .filter((k) => k !== dayKey);
  keys.push(dayKey);
  const days = [...new Set(keys)].sort().slice(-14).reverse();
  let total = 0;
  let reached = 0;
  const rows: TextPropertyEntry[] = [line(t("history.title"), LEAF[2], true), line(t("history.subtitle"), DIM), line("")];
  for (const k of days) {
    const d = k === dayKey ? day : loadDay(k);
    // Days saved by 0.1 have no goal on record: show the words alone.
    const g = k === dayKey ? dailyGoal() : d.goal;
    total += d.words;
    const ok = d.bloomed || (g !== undefined && d.words >= g);
    if (ok) reached++;
    const label = dayLabel(k);
    const nums = g !== undefined ? `${d.words} / ${g}` : `${d.words}`;
    const pad = Math.max(1, Math.min(w, 34) - [...label].length - nums.length - 2);
    const text = `${label}${" ".repeat(pad)}${nums}${ok ? "  ✓" : ""}`;
    rows.push({
      text: text + "\n",
      inlineOverlays: ok ? [{ start: [...text].length - 1, end: [...text].length, unit: "char", style: { fg: LEAF[2], bold: true } }] : [],
    });
  }
  rows.push(line(""));
  rows.push(line(t("history.total", { words: String(total) }), DIM));
  rows.push(line(t("history.reached", { reached: String(reached), days: String(days.length) }), DIM));
  rows.push(line(""));
  return rows;
}

function historySpec(w: number): Spec {
  if (!historyCache) historyCache = historyRows(w);
  return col([raw("history", historyCache), row([button("back", t("btn.back"), "primary")])]);
}

function refresh(): void {
  checkDay();
  if (activeFile !== null) badge(activeFile);
  if (!panelOpen) return;
  if (activeFile === null) return;
  const v = viewOf(activeFile);
  if (!v) return;
  const title = t("panel.title", { name: v.name });
  const spec = buildSpec(v);
  const json = JSON.stringify(spec);
  if (title !== panelTitle) {
    // The title is fixed at mount time; remounting the same id replaces the
    // section in place.
    editor.mountSidebarSection(PANEL_ID, spec, title, panelRows(), { closable: true, startBlurred: true, scope: "editor" });
    panelTitle = title;
    alignedFor = ""; // a remount starts with no focus: put the band back
  } else if (json !== lastSpec) {
    editor.updateFloatingWidget(PANEL_ID, spec);
  }
  lastSpec = json;
  // The section draws its focus band even while blurred, on the first
  // control by default. Keep it on the chosen option so the band never
  // contradicts "(•)" — but only when the choice (or the file) changed, so
  // it never fights someone tabbing through the panel.
  const want = showHistory ? "" : `${v.key}:${v.s?.mode ?? ""}`;
  if (want && want !== alignedFor) {
    editor.widgetMutate(PANEL_ID, { kind: "setFocusKey", widgetKey: "choose-" + (v.s?.mode ?? "daily") });
  }
  alignedFor = want;
}

function openPanel(): void {
  if (activeFile === null) pickActive();
  if (activeFile === null) {
    editor.setStatus(t("status.no_file"));
    return;
  }
  panelOpen = true;
  panelTitle = "";
  lastSpec = "";
  alignedFor = "";
  colsCache = null;
  historyCache = null;
  refresh();
  // An explicit open: make sure the sidebar is showing it.
  editor.floatingPanelControl(PANEL_ID, "reveal", 0);
}

function closePanel(): void {
  if (!panelOpen) return;
  panelOpen = false;
  panelTitle = "";
  stopTimer();
  editor.unmountFloatingWidget(PANEL_ID);
}

function pickActive(): void {
  const id = editor.getActiveBufferId();
  if (id && !isVirtual(id)) activeFile = id;
}

// --------------------------------------------------------------------------
// Petals
// --------------------------------------------------------------------------

function shed(frames: number): void {
  if (!panelOpen) return;
  petalFrames = frames;
  if (timer === null) timer = editor.setInterval(70, "bonsai_tick");
}

function stopTimer(): void {
  if (timer !== null) editor.clearInterval(timer);
  timer = null;
  petals = [];
  petalFrames = 0;
}

function tick(): void {
  if (!panelOpen || activeFile === null) {
    stopTimer();
    return;
  }
  const v = viewOf(activeFile);
  if (!v) return;
  const w = sidebarCols();
  const h = treeHeight();
  if (petalFrames > 0 && counted(v.s)) {
    petalFrames--;
    const isFile = v.s?.mode === "file";
    const seed = isFile ? hash(`${dayKey}#${v.key}#${v.fd.seed}`) : hash(`${dayKey}#${day.seed}`);
    const strokes = planFor(seed, w, h);
    for (let i = 0; i < 4; i++) {
      if (strokes.length === 0 || Math.random() > 0.5) continue;
      const s = strokes[Math.floor(Math.random() * strokes.length)];
      if (s.kind !== "leaf" && s.kind !== "dying") continue;
      petals.push({
        x: s.x,
        y: s.y + 1,
        vy: 0.2 + Math.random() * 0.3,
        ch: ["❀", "·", "*", "✿", "•", "·"][Math.floor(Math.random() * 6)],
        shade: Math.floor(Math.random() * BLOSSOM.length),
      });
    }
  }
  const sway = Math.sin(Date.now() / 400) * 0.4;
  petals = petals.filter((pe) => {
    pe.y += pe.vy;
    pe.x += sway + (Math.random() - 0.5) * 0.6;
    return pe.y < h && pe.x >= 0 && pe.x < w;
  });
  refresh();
  if (petalFrames === 0 && petals.length === 0) stopTimer();
}

// --------------------------------------------------------------------------
// Choosing how a file counts
// --------------------------------------------------------------------------

function choose(bufferId: number, mode: Mode | null, goal?: number, fromPanel = false): void {
  checkDay();
  const v = viewOf(bufferId);
  if (!v) return;
  const beforeDaily = dailyFrac();
  if (mode === null) {
    settings.set(v.key, null);
  } else {
    settings.set(v.key, { mode, goal: goal ?? v.s?.goal ?? dailyGoal() });
  }
  saveSetting(v.key);
  let credited = 0;
  if (mode === "daily" || mode === "file") {
    // Words typed before you chose count now.
    credited = v.fd.pending;
    v.fd.pending = 0;
    if (credited > 0) {
      day.words += credited;
      dayDirty = true;
    }
    dirtyFiles.add(v.key);
  }
  if (!fromPanel) rev++;
  flush();
  const msg =
    mode === "daily"
      ? t("status.mode_daily", { name: v.name })
      : mode === "file"
        ? t("status.mode_file", { name: v.name, goal: String(settings.get(v.key)?.goal ?? dailyGoal()) })
        : mode === "off"
          ? t("status.mode_off", { name: v.name })
          : t("status.mode_unset", { name: v.name });
  const extra = credited === 1 ? t("status.credited_one") : credited > 1 ? t("status.credited", { n: String(credited) }) : "";
  editor.setStatus(extra ? `${msg} ${extra}` : msg);
  checkGoals(bufferId, beforeDaily, -1);
  refresh();
  badge(bufferId);
}

function currentBuffer(): number | null {
  const id = editor.getActiveBufferId();
  if (id && !isVirtual(id)) return id;
  return activeFile;
}

function parseGoal(answer: string): number | null {
  const n = parseInt(answer.trim(), 10);
  if (!validGoal(n)) {
    editor.setStatus(t("status.bad_goal", { min: String(GOAL_MIN), max: String(GOAL_MAX) }));
    return null;
  }
  return n;
}

async function chooseFileGoal(): Promise<void> {
  const id = currentBuffer();
  const v = id !== null ? viewOf(id) : null;
  if (id === null || !v) {
    editor.setStatus(t("status.no_file"));
    return;
  }
  const start = v.s?.mode === "file" ? v.s.goal : dailyGoal();
  const answer = await editor.prompt(t("prompt.file_goal", { name: v.name }), String(start));
  if (answer === null) return;
  const n = parseGoal(answer);
  if (n !== null) choose(id, "file", n);
}

function chooseCommand(mode: Mode): void {
  const id = currentBuffer();
  if (id === null) {
    editor.setStatus(t("status.no_file"));
    return;
  }
  choose(id, mode);
}

async function setDailyGoal(): Promise<void> {
  const answer = await editor.prompt(t("prompt.goal"), String(dailyGoal()));
  if (answer === null) return;
  const n = parseGoal(answer);
  if (n === null) return;
  applyDailyGoal(n);
  rev++;
  refresh();
}

function applyDailyGoal(n: number): void {
  storeDailyGoal(n);
  if (day.words < n && day.bloomed) {
    // raising the goal un-blooms today's tree until you get there again
    day.bloomed = false;
  }
  dayDirty = true;
  flush();
  editor.setStatus(t("status.goal", { n: String(n), pct: String(Math.floor(dailyFrac() * 100)) }));
  // Lowering it below today's words reaches it now.
  if (activeFile !== null) checkGoals(activeFile, -1, -1);
}

function applyFileGoal(bufferId: number, n: number): void {
  const v = viewOf(bufferId);
  if (!v || !v.s) return;
  v.s.goal = n;
  if (v.fd.words < n && v.fd.bloomed) {
    v.fd.bloomed = false;
    dirtyFiles.add(v.key);
  }
  saveSetting(v.key);
  flush();
  editor.setStatus(t("status.file_goal", { name: v.name, n: String(n) }));
  checkGoals(bufferId, -1, -1);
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

/** Announce goals reached and quarter milestones (a negative "before"
 *  skips the milestone check). Both goals are checked: one word can reach
 *  the daily goal and a file goal at once. */
function checkGoals(bufferId: number, beforeDaily: number, beforeFile: number): void {
  const v = viewOf(bufferId);
  if (!v || !counted(v.s)) return;
  const messages: string[] = [];
  let bloomed = false;
  if (!day.bloomed && day.words >= dailyGoal()) {
    day.bloomed = true;
    dayDirty = true;
    messages.push(t("status.bloom_daily", { n: String(dailyGoal()) }));
    if (v.s?.mode === "daily") bloomed = true;
  }
  if (v.s?.mode === "file" && !v.fd.bloomed && v.fd.words >= v.s.goal) {
    v.fd.bloomed = true;
    dirtyFiles.add(v.key);
    messages.push(t("status.bloom_file", { name: v.name, n: String(v.s.goal) }));
    bloomed = true;
  }
  if (messages.length > 0) {
    flush();
    editor.setStatus(messages.join("  "));
    if (bloomed) shed(90);
    return;
  }
  const isFile = v.s?.mode === "file";
  const before = isFile ? beforeFile : beforeDaily;
  const after = isFile ? fileFrac(v) : dailyFrac();
  if (before >= 0 && Math.floor(after * 4) > Math.floor(before * 4) && after < 1) {
    const key = isFile ? "status.milestone_file" : "status.milestone_daily";
    editor.setStatus(t(key, { pct: String(Math.floor(after * 100)) }));
  }
}

/** Words typed in a file that isn't counted before Bonsai mentions it: a
 *  quick fix in a code file shouldn't earn a reminder. */
const NUDGE_WORDS = 20;

function onInsert(d: { buffer_id: number; text: string }): void {
  if (!d || !looksTyped(d.text) || isVirtual(d.buffer_id)) return;
  checkDay();
  const id = d.buffer_id;
  const v = viewOf(id);
  if (!v || v.s?.mode === "off") return;
  const letter = /[\p{L}\p{N}'’-]/u.test(d.text[0]);
  const was = lastWasLetter.get(id) ?? false;
  lastWasLetter.set(id, letter);
  if (letter) {
    charsInWord.set(id, (charsInWord.get(id) ?? 0) + 1);
  } else if (was && (charsInWord.get(id) ?? 0) > 0) {
    // a word just ended
    charsInWord.set(id, 0);
    const beforeDaily = dailyFrac();
    const beforeFile = fileFrac(v);
    v.fd.words++;
    if (counted(v.s)) {
      dirtyFiles.add(v.key);
      day.words++;
      dayDirty = true;
      checkGoals(id, beforeDaily, beforeFile);
      saveSoon();
    } else {
      // Held in memory until you choose (nothing is written for a file
      // you haven't chosen to count).
      v.fd.pending++;
      if (v.fd.pending >= NUDGE_WORDS && !nudged.has(v.key)) {
        nudged.add(v.key);
        editor.setStatus(t("status.nudge", { name: v.name }));
      }
    }
  }
  if (id === activeFile) refresh();
  else badge(id);
}

// --------------------------------------------------------------------------
// Status bar
// --------------------------------------------------------------------------

function badgeOn(): boolean {
  return cfg().status_bar_badge !== false;
}

function badge(bufferId: number): void {
  if (isVirtual(bufferId)) return;
  let text = "";
  const v = badgeOn() ? viewOf(bufferId) : null;
  if (v) {
    if (!v.s) text = t("badge.unset");
    else if (v.s.mode === "daily") text = t("badge.daily", { pct: String(Math.floor(fracFor(v) * 100)) });
    else if (v.s.mode === "file") text = t("badge.file", { pct: String(Math.floor(fracFor(v) * 100)) });
  }
  editor.setStatusBarValue(bufferId, STATUS_TOKEN, text);
}

editor.registerStatusBarElement(STATUS_TOKEN, t("statusbar.label"));

/** Add the badge to the status bar, or take it out again when the setting
 *  is off. Written to the runtime layer, not config.json. */
function placeBadge(): void {
  const token = `{${editor.pluginName()}:${STATUS_TOKEN}}`;
  const sb = editor.getConfig().editor?.status_bar ?? {};
  const right = sb.right ?? [];
  // Joined at runtime: `fresh --cmd script check` reads a literal
  // "editor" + "." + name as an editor API call.
  const rightPath = ["editor", "status_bar", "right"].join(".");
  const placed = [...(sb.left ?? []), ...right].includes(token);
  if (badgeOn() && !placed) editor.setSetting(rightPath, [token, ...right]);
  if (!badgeOn() && right.includes(token)) editor.setSetting(rightPath, right.filter((x) => x !== token));
}

function onConfigChanged(): void {
  // A changed `daily_goal` setting wins over a goal set from the panel.
  const g = cfg().daily_goal;
  if (g !== lastCfgGoal) {
    lastCfgGoal = g;
    editor.stateDelete(NS, "goal"); // the setting wins over a goal set in the panel
    goalCache = null;
    rev++; // the goal field shows the new value
  }
  colsCache = null;
  lastSpec = "";
  placeBadge();
  if (panelOpen) editor.floatingPanelControl(PANEL_ID, "sidebar_rows", panelRows());
  refresh();
}

// --------------------------------------------------------------------------
// Commands, events
// --------------------------------------------------------------------------

function newShape(): void {
  checkDay();
  const id = currentBuffer();
  const v = id !== null ? viewOf(id) : null;
  if (v && v.s?.mode === "file") {
    v.fd.seed++;
    dirtyFiles.add(v.key);
  } else {
    day.seed++;
    dayDirty = true;
  }
  flush();
  editor.setStatus(t("status.new_shape"));
  refresh();
}

registerHandler("bonsai_toggle", () => {
  if (panelOpen) {
    closePanel();
    editor.setStatus(t("status.closed"));
  } else {
    showHistory = false;
    openPanel();
  }
});
registerHandler("bonsai_focus", () => {
  if (!panelOpen) openPanel();
  if (!panelOpen) return;
  editor.floatingPanelControl(PANEL_ID, "reveal", 0);
  editor.floatingPanelControl(PANEL_ID, "focus", 0);
});
registerHandler("bonsai_daily", () => chooseCommand("daily"));
registerHandler("bonsai_file", chooseFileGoal);
registerHandler("bonsai_off", () => chooseCommand("off"));
registerHandler("bonsai_reset", () => {
  const id = currentBuffer();
  if (id !== null) choose(id, null);
});
registerHandler("bonsai_daily_goal", setDailyGoal);
registerHandler("bonsai_history", () => {
  showHistory = true;
  historyCache = null;
  if (panelOpen) refresh();
  else openPanel();
});
registerHandler("bonsai_new_shape", newShape);
registerHandler("bonsai_tick", tick);
registerHandler("bonsai_save", () => {
  saveTimer = null;
  flush();
});
registerHandler("bonsai_ready", () => {
  pickActive();
  placeBadge();
  refresh();
});
registerHandler("bonsai_config_changed", onConfigChanged);

editor.on("after_insert", onInsert);
editor.on("buffer_activated", (d) => {
  if (!d || isVirtual(d.buffer_id)) return;
  bufferPath(d.buffer_id); // remember its path while it is in view
  if (activeFile !== d.buffer_id) {
    activeFile = d.buffer_id;
    petals = [];
    petalFrames = 0;
  }
  refresh();
});
editor.on("after_file_save", (d) => {
  if (!d) return;
  bufferPath(d.buffer_id); // a first save or Save As moves its choice
  flush();
  // A new name changes the section's title, which refresh() remounts for.
  if (d.buffer_id === activeFile) refresh();
});
editor.on("buffer_closed", (d) => {
  if (!d) return;
  flush();
  lastWasLetter.delete(d.buffer_id);
  charsInWord.delete(d.buffer_id);
  virtualBuffers.delete(d.buffer_id);
  pathCache.delete(d.buffer_id);
  if (d.buffer_id === activeFile) {
    activeFile = null;
    pickActive();
    refresh();
  }
});
editor.on("resize", () => {
  colsCache = null;
  lastSpec = "";
  if (panelOpen) editor.floatingPanelControl(PANEL_ID, "sidebar_rows", panelRows());
  refresh();
});
editor.on("widget_event", (e) => {
  if (!e || e.panel_id !== PANEL_ID) return;
  if (e.event_type === "cancel") {
    // The section's ×: the host already removed it.
    panelOpen = false;
    panelTitle = "";
    stopTimer();
    return;
  }
  const id = activeFile;
  if (id === null) return;
  const k = e.widget_key ?? "";
  const p = (e.payload ?? {}) as { value?: number };
  if (e.event_type === "activate") {
    if (k === "choose-daily" || k === "choose-file" || k === "choose-off") {
      choose(id, k.slice(7) as Mode, undefined, true);
    } else if (k === "history") {
      showHistory = true;
      historyCache = null;
      refresh();
    } else if (k === "back") {
      showHistory = false;
      refresh();
    }
    return;
  }
  if (e.event_type === "change" && typeof p.value === "number") {
    const n = Math.round(p.value);
    if (!validGoal(n)) return;
    if (k.startsWith("goal-daily")) applyDailyGoal(n);
    else if (k.startsWith("goal-file")) applyFileGoal(id, n);
    refresh();
  }
});
editor.on("ready", "bonsai_ready");
editor.on("config_changed", "bonsai_config_changed");

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "bonsai_toggle");
editor.registerCommand("%cmd.focus", "%cmd.focus_desc", "bonsai_focus");
editor.registerCommand("%cmd.daily", "%cmd.daily_desc", "bonsai_daily");
editor.registerCommand("%cmd.file", "%cmd.file_desc", "bonsai_file");
editor.registerCommand("%cmd.off", "%cmd.off_desc", "bonsai_off");
editor.registerCommand("%cmd.reset", "%cmd.reset_desc", "bonsai_reset");
editor.registerCommand("%cmd.daily_goal", "%cmd.daily_goal_desc", "bonsai_daily_goal");
editor.registerCommand("%cmd.history", "%cmd.history_desc", "bonsai_history");
editor.registerCommand("%cmd.new_shape", "%cmd.new_shape_desc", "bonsai_new_shape");

// Installed mid-session ("ready" already fired): set up now.
if ((editor.getConfig().editor?.status_bar?.right ?? []).length > 0) {
  pickActive();
  placeBadge();
  refresh();
}

editor.debug("Bonsai plugin loaded");
