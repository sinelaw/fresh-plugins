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
  name: string; // file name, for History
}

/** Today's shared tree. */
interface Day {
  words: number; // counted words typed by hand today, all files
  seed: number; // "New Shape" bumps this
  bloomed: boolean;
  goal: number; // the daily goal in force (for History)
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

editor.defineConfigInteger("daily_goal", {
  default: 500,
  minimum: 10,
  maximum: 20000,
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

function dailyGoal(): number {
  const override = editor.stateGet(NS, "goal");
  const n = override ? parseInt(override, 10) : (cfg().daily_goal ?? 500);
  return Number.isFinite(n) && n > 0 ? n : 500;
}

// --------------------------------------------------------------------------
// State: today, and each file
// --------------------------------------------------------------------------

function todayKey(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

let dayKey = todayKey();
let day: Day = loadDay(dayKey);
const fileDays = new Map<string, FileDay>(); // today's, by file key
const settings = new Map<string, FileSetting | null>(); // by file key
const dirtyFiles = new Set<string>();
let dayDirty = false;

function readJson<T>(key: string): Partial<T> | null {
  const raw = editor.stateGet(NS, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Partial<T>;
  } catch {
    return null;
  }
}

function loadDay(key: string): Day {
  const d = readJson<Day>("day:" + key);
  return { words: d?.words ?? 0, seed: d?.seed ?? 0, bloomed: !!d?.bloomed, goal: d?.goal ?? dailyGoal() };
}

/** A file's identity: its path, or the buffer for an unsaved one. */
function fileKey(bufferId: number): string {
  const path = editor.getBufferPath(bufferId);
  if (!path) return "b:" + bufferId;
  const key = "p:" + path;
  // An unsaved buffer that was just saved: carry its choice over.
  const was = "b:" + bufferId;
  if (settings.has(was) && !settings.get(key)) {
    const s = settings.get(was);
    settings.delete(was);
    if (s) {
      s.name = editor.pathBasename(path);
      settings.set(key, s);
      saveSetting(key);
    }
    const fd = fileDays.get(was);
    if (fd) {
      fileDays.delete(was);
      fileDays.set(key, fd);
      dirtyFiles.add(key);
    }
  }
  return key;
}

/** Plugin-state keys are file names on disk, so paths are hashed. */
function slot(key: string): string {
  return hash(key).toString(16);
}

function setting(key: string): FileSetting | null {
  if (settings.has(key)) return settings.get(key) ?? null;
  let s: FileSetting | null = null;
  if (key.startsWith("p:")) {
    const d = readJson<FileSetting>("file:" + slot(key));
    if (d && (d.mode === "daily" || d.mode === "file" || d.mode === "off")) {
      s = { mode: d.mode, goal: d.goal ?? dailyGoal(), name: d.name ?? "" };
    }
  }
  settings.set(key, s);
  return s;
}

function saveSetting(key: string): void {
  if (!key.startsWith("p:")) return; // unsaved buffers: this session only
  const s = settings.get(key);
  if (s) editor.stateSet(NS, "file:" + slot(key), JSON.stringify(s));
  else editor.stateDelete(NS, "file:" + slot(key));
}

function fileDay(key: string): FileDay {
  let fd = fileDays.get(key);
  if (!fd) {
    const d = key.startsWith("p:") ? readJson<FileDay>(`fday:${dayKey}:${slot(key)}`) : null;
    fd = { words: d?.words ?? 0, pending: d?.pending ?? 0, seed: d?.seed ?? 0, bloomed: !!d?.bloomed };
    fileDays.set(key, fd);
  }
  return fd;
}

function flush(): void {
  if (dayDirty) {
    day.goal = dailyGoal();
    editor.stateSet(NS, "day:" + dayKey, JSON.stringify(day));
    dayDirty = false;
  }
  for (const key of dirtyFiles) {
    const fd = fileDays.get(key);
    if (fd && key.startsWith("p:")) editor.stateSet(NS, `fday:${dayKey}:${slot(key)}`, JSON.stringify(fd));
  }
  dirtyFiles.clear();
}

let saveTimer: number | null = null;
function saveSoon(): void {
  if (saveTimer !== null) return;
  saveTimer = editor.setTimeout(2000, "bonsai_save");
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

function viewOf(bufferId: number): View {
  const key = fileKey(bufferId);
  const path = editor.getBufferPath(bufferId);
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

function sidebarCols(): number {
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

function treeHeight(): number {
  return Math.max(5, panelRows() - POT_ROWS - 8);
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
    min: 10,
    max: 100000,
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
      v.fd.pending > 0 ? t("panel.pending", { n: String(v.fd.pending) }) : t("panel.unset_msg");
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
  // Controls first: if the sidebar gives the section fewer rows than it
  // asked for, the top of the tree's sky is what gets cut, not the choices.
  return col([
    raw("head", head),
    modeChoices(v),
    row([goalField(v), spacer(2), button("history", t("btn.history"))]),
    raw("tree", [...toEntries(treeRows(strokes, frac, bloom, w, h)), ...toEntries(potRows(w, frac))]),
    hints(true),
  ]);
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function dayLabel(k: string): string {
  const [y, m, d] = k.split("-").map((x) => parseInt(x, 10));
  const date = new Date(y, m - 1, d, 12);
  return `${WEEKDAYS[date.getDay()]} ${MONTHS[m - 1]} ${String(d).padStart(2, " ")}`;
}

function historySpec(w: number): Spec {
  checkDay();
  const keys = editor
    .stateKeys(NS)
    .filter((k) => k.startsWith("day:"))
    .map((k) => k.slice(4))
    .filter((k) => k !== dayKey);
  keys.push(dayKey);
  const days = [...new Set(keys)].sort().slice(-14).reverse();
  let total = 0;
  let reached = 0;
  const rows: TextPropertyEntry[] = [line(t("history.title"), LEAF[2], true), line("")];
  for (const k of days) {
    const d = k === dayKey ? day : loadDay(k);
    const g = k === dayKey ? dailyGoal() : d.goal;
    total += d.words;
    const ok = d.bloomed || d.words >= g;
    if (ok) reached++;
    const label = dayLabel(k);
    const nums = `${d.words} / ${g}`;
    const pad = Math.max(1, Math.min(w, 34) - label.length - nums.length - 2);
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
  return col([raw("history", rows), row([button("back", t("btn.back"), "primary")])]);
}

function refresh(): void {
  checkDay();
  if (activeFile !== null) badge(activeFile);
  if (!panelOpen) return;
  if (activeFile === null) return;
  const v = viewOf(activeFile);
  const title = t("panel.title", { name: v.name });
  const spec = buildSpec(v);
  const json = JSON.stringify(spec);
  if (title !== panelTitle) {
    // The title is fixed at mount time; remounting the same id replaces the
    // section in place.
    editor.mountSidebarSection(PANEL_ID, spec, title, panelRows(), { closable: true, startBlurred: true, scope: "editor" });
    panelTitle = title;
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
  if (mode === null) {
    settings.set(v.key, null);
  } else {
    const prev = v.s;
    settings.set(v.key, { mode, goal: goal ?? prev?.goal ?? dailyGoal(), name: v.name });
  }
  saveSetting(v.key);
  let credited = 0;
  if (mode === "daily" || mode === "file") {
    // Words typed before you chose count now.
    credited = v.fd.pending;
    if (credited > 0) {
      day.words += credited;
      v.fd.pending = 0;
      dayDirty = true;
      dirtyFiles.add(v.key);
    }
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
  editor.setStatus(credited > 0 ? `${msg} ${t("status.credited", { n: String(credited) })}` : msg);
  checkGoals(bufferId, -1, -1);
  badge(bufferId);
  refresh();
}

function currentBuffer(): number | null {
  const id = editor.getActiveBufferId();
  if (id && !isVirtual(id)) return id;
  return activeFile;
}

async function chooseFileGoal(): Promise<void> {
  const id = currentBuffer();
  if (id === null) {
    editor.setStatus(t("status.no_file"));
    return;
  }
  const v = viewOf(id);
  const start = v.s?.mode === "file" ? v.s.goal : dailyGoal();
  const answer = await editor.prompt(t("prompt.file_goal", { name: v.name }), String(start));
  if (answer === null) return;
  const n = parseInt(answer.trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > 100000) {
    editor.setStatus(t("status.bad_goal"));
    return;
  }
  choose(id, "file", n);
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
  const v = await editor.prompt(t("prompt.goal"), String(dailyGoal()));
  if (v === null) return;
  const n = parseInt(v.trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > 100000) {
    editor.setStatus(t("status.bad_goal"));
    return;
  }
  applyDailyGoal(n);
  rev++;
  refresh();
}

function applyDailyGoal(n: number): void {
  editor.stateSet(NS, "goal", String(n));
  if (day.words < n && day.bloomed) {
    // raising the goal un-blooms today's tree until you get there again
    day.bloomed = false;
  }
  dayDirty = true;
  flush();
  editor.setStatus(t("status.goal", { n: String(n), pct: String(Math.floor(dailyFrac() * 100)) }));
}

function applyFileGoal(bufferId: number, n: number): void {
  const v = viewOf(bufferId);
  if (!v.s) return;
  v.s.goal = n;
  if (v.fd.words < n && v.fd.bloomed) {
    v.fd.bloomed = false;
    dirtyFiles.add(v.key);
  }
  saveSetting(v.key);
  flush();
  editor.setStatus(t("status.file_goal", { name: v.name, n: String(n) }));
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

/** Announce goals reached and quarter milestones. */
function checkGoals(bufferId: number, beforeDaily: number, beforeFile: number): void {
  const v = viewOf(bufferId);
  if (!counted(v.s)) return;
  if (!day.bloomed && day.words >= dailyGoal()) {
    day.bloomed = true;
    dayDirty = true;
    flush();
    editor.setStatus(t("status.bloom_daily", { n: String(dailyGoal()) }));
    if (v.s?.mode === "daily") shed(90);
    return;
  }
  if (v.s?.mode === "file") {
    const g = v.s.goal;
    if (!v.fd.bloomed && v.fd.words >= g) {
      v.fd.bloomed = true;
      dirtyFiles.add(v.key);
      flush();
      editor.setStatus(t("status.bloom_file", { name: v.name, n: String(g) }));
      shed(90);
      return;
    }
    const after = fileFrac(v);
    if (beforeFile >= 0 && Math.floor(after * 4) > Math.floor(beforeFile * 4) && after < 1) {
      editor.setStatus(t("status.milestone_file", { pct: String(Math.floor(after * 100)) }));
    }
  } else {
    const after = dailyFrac();
    if (beforeDaily >= 0 && Math.floor(after * 4) > Math.floor(beforeDaily * 4) && after < 1) {
      editor.setStatus(t("status.milestone_daily", { pct: String(Math.floor(after * 100)) }));
    }
  }
}

function onInsert(d: { buffer_id: number; text: string }): void {
  if (!d || !looksTyped(d.text) || isVirtual(d.buffer_id)) return;
  checkDay();
  const id = d.buffer_id;
  const v = viewOf(id);
  if (v.s?.mode === "off") return;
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
    dirtyFiles.add(v.key);
    if (counted(v.s)) {
      day.words++;
      dayDirty = true;
      checkGoals(id, beforeDaily, beforeFile);
    } else {
      v.fd.pending++;
      if (!nudged.has(v.key)) {
        nudged.add(v.key);
        editor.setStatus(t("status.nudge", { name: v.name }));
      }
    }
    saveSoon();
  }
  if (id === activeFile) refresh();
  else badge(id);
}

// --------------------------------------------------------------------------
// Status bar
// --------------------------------------------------------------------------

function badge(bufferId: number): void {
  if (cfg().status_bar_badge === false || isVirtual(bufferId)) return;
  const v = viewOf(bufferId);
  let text = "";
  if (!v.s) text = t("badge.unset");
  else if (v.s.mode === "daily") text = t("badge.daily", { pct: String(Math.floor(fracFor(v) * 100)) });
  else if (v.s.mode === "file") text = t("badge.file", { pct: String(Math.floor(fracFor(v) * 100)) });
  editor.setStatusBarValue(bufferId, STATUS_TOKEN, text);
}

editor.registerStatusBarElement(STATUS_TOKEN, t("statusbar.label"));
function placeBadge(): void {
  pickActive();
  if (cfg().status_bar_badge !== false) {
    const token = `{${editor.pluginName()}:${STATUS_TOKEN}}`;
    const sb = editor.getConfig().editor?.status_bar ?? {};
    const placed = [...(sb.left ?? []), ...(sb.right ?? [])].includes(token);
    // Joined at runtime: `fresh --cmd script check` reads a literal
    // "editor" + "." + name as an editor API call.
    const rightPath = ["editor", "status_bar", "right"].join(".");
    if (!placed) editor.setSetting(rightPath, [token, ...(sb.right ?? [])]);
  }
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
  if (panelOpen) refresh();
  else openPanel();
});
registerHandler("bonsai_new_shape", newShape);
registerHandler("bonsai_tick", tick);
registerHandler("bonsai_save", () => {
  saveTimer = null;
  flush();
});
registerHandler("bonsai_ready", placeBadge);

editor.on("after_insert", onInsert);
editor.on("buffer_activated", (d) => {
  if (!d || isVirtual(d.buffer_id)) return;
  if (activeFile !== d.buffer_id) {
    activeFile = d.buffer_id;
    petals = [];
    petalFrames = 0;
  }
  refresh();
});
editor.on("after_file_save", (d) => {
  if (d && d.buffer_id === activeFile) {
    panelTitle = "";
    refresh();
  }
});
editor.on("buffer_closed", (d) => {
  if (!d) return;
  lastWasLetter.delete(d.buffer_id);
  charsInWord.delete(d.buffer_id);
  virtualBuffers.delete(d.buffer_id);
  if (d.buffer_id === activeFile) {
    activeFile = null;
    pickActive();
    refresh();
  }
});
editor.on("resize", () => {
  lastSpec = "";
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
      refresh();
    } else if (k === "back") {
      showHistory = false;
      refresh();
    }
    return;
  }
  if (e.event_type === "change") {
    if (k.startsWith("goal-daily") && typeof p.value === "number") {
      applyDailyGoal(Math.round(p.value));
      refresh();
    } else if (k.startsWith("goal-file") && typeof p.value === "number") {
      applyFileGoal(id, Math.round(p.value));
      refresh();
    }
  }
});
editor.on("ready", "bonsai_ready");
editor.on("config_changed", "bonsai_ready");

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "bonsai_toggle");
editor.registerCommand("%cmd.focus", "%cmd.focus_desc", "bonsai_focus");
editor.registerCommand("%cmd.daily", "%cmd.daily_desc", "bonsai_daily");
editor.registerCommand("%cmd.file", "%cmd.file_desc", "bonsai_file");
editor.registerCommand("%cmd.off", "%cmd.off_desc", "bonsai_off");
editor.registerCommand("%cmd.reset", "%cmd.reset_desc", "bonsai_reset");
editor.registerCommand("%cmd.daily_goal", "%cmd.daily_goal_desc", "bonsai_daily_goal");
editor.registerCommand("%cmd.history", "%cmd.history_desc", "bonsai_history");
editor.registerCommand("%cmd.new_shape", "%cmd.new_shape_desc", "bonsai_new_shape");

if ((editor.getConfig().editor?.status_bar?.right ?? []).length > 0) placeBadge();

editor.debug("Bonsai plugin loaded");
