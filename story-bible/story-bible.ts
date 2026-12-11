/// <reference path="./lib/fresh.d.ts" />

// Story Bible — your codex, woven into the manuscript.
//
// Keep your characters, places and things in a plain Markdown file next to
// the manuscript (BIBLE.md, story-bible.md or codex.md):
//
//     # Characters
//     ## Mara Quill
//     aka: Mara, Quill, the Cartographer
//     Thirty-one. Draws coastlines for the Admiralty; ink always on her cuff.
//
// and every chapter lights up: each mention is coloured by its category,
// the note appears under the line when the cursor lands on a name, all
// other mentions of that entry are spotlit, names that are *almost* in the
// bible ("Tobias" when the bible says "Tobiah") are flagged, and a Cast
// panel maps who appears where in the chapter.
//
// It only remembers what you wrote down. It never invents a name, a fact or
// a sentence: the story stays yours.

const editor = getEditor();

// ─── Bible model ────────────────────────────────────────────────────────────

interface Entry {
  id: number;
  name: string;
  category: string;
  cat: number; // index into the bible's categories (colour)
  aliases: string[];
  tagline: string; // first line of the note
  line: number; // 0-based line of the entry's heading in the bible
}

interface Bible {
  path: string;
  entries: Entry[];
  categories: string[];
  ignore: Set<string>; // names never flagged as drift
  matcher: RegExp | null; // every name and alias, longest first
  catLevel: number; // heading level of a category (1 or 2)
  lastCategory: string; // the category an entry appended at the end lands in
  byTerm: Map<string, Entry>; // normalised term -> entry
  parts: Map<string, Entry>; // single capitalised name words -> entry (drift)
  caseSensitive: boolean;
}

const BIBLE_NAMES = ["BIBLE.md", "bible.md", "story-bible.md", "STORY-BIBLE.md", "codex.md", "CODEX.md", "Codex.md", "Bible.md"];
const MAX_UP = 6; // directories to climb looking for a bible
const ALIAS_RE = /^\s*(?:[-*]\s*)?(?:\*\*|__)?(?:aka|a\.k\.a\.|aliases?|also(?: known as)?|called)(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/i;
const IGNORE_CATS = /^(ignore|ignored|not names?|stop ?words)$/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function norm(s: string, caseSensitive: boolean): string {
  const t = s.replace(/\s+/g, " ").replace(/’/g, "'").trim();
  return caseSensitive ? t : t.toLowerCase();
}

/** Look a matched span up, letting "The Widow" find the alias "the Widow". */
function lookup(b: Bible, text: string): Entry | undefined {
  const k = norm(text, b.caseSensitive);
  if (!b.caseSensitive) return b.byTerm.get(k);
  const c = k.charAt(0);
  const flip = c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase();
  return b.byTerm.get(k) ?? b.byTerm.get(flip + k.slice(1));
}

function stripMd(s: string): string {
  return s
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\W)[*_](\S[^*_]*)[*_](?=\W|$)/g, "$1$2")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();
}

/** Parse a bible. With `###` headings present, `##` is a category and `###`
 *  an entry (so a `#` title can sit on top); otherwise `#` is a category
 *  and `##` an entry. */
function parseBible(path: string, text: string, caseSensitive: boolean): Bible {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  let inFence = false;
  let deep = false;
  for (const l of lines) {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    else if (!inFence && /^###\s+\S/.test(l)) deep = true;
  }
  const catLevel = deep ? 2 : 1;
  const entryLevel = deep ? 3 : 2;

  const entries: Entry[] = [];
  const categories: string[] = [];
  const ignore = new Set<string>();
  let category = "";
  let cur: Entry | null = null;
  let ignoring = false;
  inFence = false;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (h) {
      const level = h[1].length;
      const title = stripMd(h[2]);
      if (level === catLevel) {
        category = title;
        cur = null;
        ignoring = IGNORE_CATS.test(title);
      } else if (level === entryLevel && title) {
        if (ignoring) {
          ignore.add(norm(title, false));
          cur = null;
          return;
        }
        const cat = category || editor.t("cat.default");
        let ci = categories.indexOf(cat);
        if (ci < 0) {
          categories.push(cat);
          ci = categories.length - 1;
        }
        cur = { id: entries.length, name: title, category: cat, cat: ci, aliases: [], tagline: "", line: i };
        entries.push(cur);
      } else if (level < entryLevel) {
        cur = null;
      }
      return;
    }
    const a = ALIAS_RE.exec(l);
    if (a && (cur || ignoring)) {
      const names = a[1]
        .split(/[,;]|\s+\/\s+/)
        .map((x) => stripMd(x).replace(/^["“']|["”']$/g, "").trim())
        .filter((x) => x.length > 0);
      if (ignoring) names.forEach((n) => ignore.add(norm(n, false)));
      else if (cur) cur.aliases.push(...names);
      return;
    }
    if (ignoring) {
      // plain lines / bullets in an Ignore section are names too
      const t = stripMd(l.replace(/^\s*[-*+]\s+/, ""));
      if (t) t.split(/[,;]/).forEach((n) => n.trim() && ignore.add(norm(n, false)));
      return;
    }
    const e = cur as Entry | null;
    if (e && !e.tagline) {
      const t = stripMd(l.replace(/^\s*(?:[-*+]|>)\s+/, ""));
      if (t && !/^[-=*_]{3,}$/.test(t)) e.tagline = t;
    }
  });

  const byTerm = new Map<string, Entry>();
  const parts = new Map<string, Entry>();
  const terms: string[] = [];
  for (const e of entries) {
    for (const t of [e.name, ...e.aliases]) {
      const k = norm(t, caseSensitive);
      if (!k || byTerm.has(k)) continue;
      byTerm.set(k, e);
      terms.push(t.replace(/\s+/g, " ").trim());
      for (const w of t.split(/[\s\-]+/)) {
        if (w.length >= 4 && /^\p{Lu}/u.test(w) && !parts.has(w)) parts.set(w, e);
      }
    }
  }
  terms.sort((x, y) => y.length - x.length);
  let matcher: RegExp | null = null;
  if (terms.length > 0) {
    const alt = terms
      .map((t) => {
      let r = escapeRe(t).replace(/ /g, "\\s+").replace(/'/g, "['’]");
      // "the Widow" also matches "The Widow" at a sentence start, and
      // "The Shoals" also matches "the Shoals" mid-sentence
      if (caseSensitive && (/^\p{Ll}/u.test(t) || /^(The|A|An)\s/.test(t))) {
        r = `[${t[0].toLowerCase()}${t[0].toUpperCase()}]` + r.slice(1);
      }
      return r;
    })
      .join("|");
    matcher = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alt})(?![\\p{L}\\p{N}_])`, caseSensitive ? "gu" : "giu");
  }
  return { path, entries, categories, ignore, matcher, byTerm, parts, caseSensitive, catLevel, lastCategory: category };
}

const bibles = new Map<string, Bible>(); // bible path -> parsed
const bibleOfDir = new Map<string, string | null>(); // directory -> bible path

function caseSensitive(): boolean {
  const cfg = (editor.getPluginConfig() ?? {}) as { case_sensitive?: boolean };
  return cfg.case_sensitive !== false;
}

function findBiblePath(filePath: string): string | null {
  let dir = editor.pathDirname(filePath);
  const seen: string[] = [];
  for (let i = 0; i <= MAX_UP && dir; i++) {
    if (bibleOfDir.has(dir)) {
      const hit = bibleOfDir.get(dir) ?? null;
      seen.forEach((d) => bibleOfDir.set(d, hit));
      return hit;
    }
    seen.push(dir);
    for (const n of BIBLE_NAMES) {
      const p = editor.pathJoin(dir, n);
      if (editor.fileExists(p)) {
        seen.forEach((d) => bibleOfDir.set(d, p));
        return p;
      }
    }
    const up = editor.pathDirname(dir);
    if (!up || up === dir) break;
    dir = up;
  }
  seen.forEach((d) => bibleOfDir.set(d, null));
  return null;
}

function loadBible(path: string, force = false): Bible | null {
  if (!force && bibles.has(path)) return bibles.get(path) ?? null;
  const text = editor.readFile(path);
  if (text === null) {
    bibles.delete(path);
    return null;
  }
  const b = parseBible(path, text, caseSensitive());
  bibles.set(path, b);
  return b;
}

function isBibleFile(path: string): boolean {
  return BIBLE_NAMES.includes(editor.pathBasename(path));
}

// ─── Manuscript analysis ────────────────────────────────────────────────────

interface Mention {
  start: number; // byte offsets
  end: number;
  entry: Entry;
}

interface Drift {
  start: number;
  end: number;
  word: string;
  guess: Entry;
  guessWord: string;
}

interface Analysis {
  mentions: Mention[]; // sorted by start
  drifts: Drift[];
  length: number; // bytes
  lineStarts: number[]; // byte offset of each line start
}

/** UTF-8 byte offset of every char index of `text` (length n+1). */
function byteOffsets(text: string): Uint32Array {
  const out = new Uint32Array(text.length + 1);
  let b = 0;
  for (let i = 0; i < text.length; i++) {
    out[i] = b;
    const c = text.charCodeAt(i);
    if (c < 0x80) b += 1;
    else if (c < 0x800) b += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      b += 4;
      out[++i] = b;
      continue;
    } else b += 3;
  }
  out[text.length] = b;
  return out;
}

/** Damerau–Levenshtein (optimal string alignment), bailing out above `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const m = a.length;
  const n = b.length;
  let prev2 = new Array<number>(n + 1).fill(0);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = new Array<number>(n + 1);
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[n];
}

const CAP_WORD = /(?<![\p{L}\p{N}_'’])\p{Lu}[\p{Ll}\p{M}]+(?:['’-]\p{Lu}?[\p{Ll}\p{M}]+)*(?![\p{L}\p{N}_])/gu;

function analyze(text: string, bible: Bible): Analysis {
  const bytes = /[^\x00-\x7f]/.test(text) ? byteOffsets(text) : null;
  const at = (i: number) => (bytes ? bytes[i] : i);
  const mentions: Mention[] = [];
  const covered: [number, number][] = [];
  if (bible.matcher) {
    const re = bible.matcher;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const e = lookup(bible, m[0]);
      if (e) {
        mentions.push({ start: at(m.index), end: at(m.index + m[0].length), entry: e });
        covered.push([m.index, m.index + m[0].length]);
      }
    }
  }

  // Name drift: capitalised words that are one slip away from a bible name.
  const drifts: Drift[] = [];
  if (bible.parts.size > 0) {
    // Words the writer also uses in lower case are ordinary words ("Then", "Mare").
    const lower = new Set<string>();
    const LW = /(?<![\p{L}])\p{Ll}[\p{Ll}\p{M}'’-]*/gu;
    let lw: RegExpExecArray | null;
    while ((lw = LW.exec(text)) !== null) lower.add(lw[0]);
    const verdict = new Map<string, [Entry, string] | null>();
    let ci = 0;
    CAP_WORD.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CAP_WORD.exec(text)) !== null) {
      const w = m[0];
      const s = m.index;
      while (ci < covered.length && covered[ci][1] <= s) ci++;
      if (ci < covered.length && covered[ci][0] <= s) continue;
      if (w.length < 4) continue;
      let v = verdict.get(w);
      if (v === undefined) {
        v = null;
        const key = norm(w, false);
        if (!bible.parts.has(w) && !bible.ignore.has(key) && !lower.has(w.toLowerCase()) && !lookup(bible, w)) {
          const max = w.length >= 8 ? 2 : 1;
          let best = max + 1;
          for (const [p, e] of bible.parts) {
            if (p[0] !== w[0] && max === 1) continue;
            const d = editDistance(w, p, max);
            if (d > 0 && d < best) {
              best = d;
              v = [e, p];
            }
          }
        }
        verdict.set(w, v);
      }
      if (v) drifts.push({ start: at(s), end: at(s + w.length), word: w, guess: v[0], guessWord: v[1] });
    }
  }

  const lineStarts = [0];
  let p = text.indexOf("\n");
  while (p >= 0) {
    lineStarts.push(at(p + 1));
    p = text.indexOf("\n", p + 1);
  }
  return { mentions, drifts, length: at(text.length), lineStarts };
}

function lineOf(a: Analysis, byte: number): number {
  let lo = 0;
  let hi = a.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (a.lineStarts[mid] <= byte) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ─── Colours ────────────────────────────────────────────────────────────────

type RGB = [number, number, number];
const PALETTE: RGB[] = [
  [242, 167, 102], // amber    — usually Characters
  [110, 196, 214], // sea      — usually Places
  [178, 150, 240], // lilac
  [140, 210, 120], // moss
  [236, 128, 160], // rose
  [226, 206, 104], // brass
];
const SPOT_BG: RGB[] = [
  [95, 55, 0],
  [0, 75, 95],
  [55, 35, 95],
  [35, 75, 0],
  [95, 0, 55],
  [75, 75, 0],
];
const DRIFT_FG: RGB = [255, 95, 95];
const DIM: RGB = [128, 128, 140];
const CARD_FG: RGB = [200, 200, 210];

function colour(cat: number): RGB {
  return PALETTE[cat % PALETTE.length];
}

// ─── Per-buffer state ───────────────────────────────────────────────────────

interface State {
  bible: string; // bible path
  analysis: Analysis | null;
  dirty: boolean;
  spot: number; // entry id spotlit, -1 none
  card: string; // key of the card shown ("" none)
  top: number;
  lo: number;
  hi: number;
}

const NS_LENS = "story-bible";
const NS_SPOT = "story-bible-spot";
const NS_CARD = "story-bible-card";
const PANEL_MODE = "story-bible-cast";
const PANEL_NAME = "*Cast*";
const SETTLE_MS = 160;
const MAX_BYTES = 4 * 1024 * 1024;
const PAINT_ALL_BELOW = 96 * 1024;
const PAINT_BEFORE = 8 * 1024;
const PAINT_AFTER = 32 * 1024;

const states = new Map<number, State>();
let settleTimer: number | null = null;
let panelBufferId: number | null = null;
let panelSplitId: number | null = null;
let panelSource: number | null = null;

function cfg(): { auto_enable?: boolean; inline_card?: boolean; case_sensitive?: boolean } {
  return (editor.getPluginConfig() ?? {}) as { auto_enable?: boolean; inline_card?: boolean; case_sensitive?: boolean };
}

function bibleFor(st: State): Bible | null {
  return loadBible(st.bible);
}

async function refresh(bufferId: number): Promise<void> {
  const st = states.get(bufferId);
  if (!st) return;
  const info = editor.getBufferInfo(bufferId);
  if (!info) {
    states.delete(bufferId);
    return;
  }
  const bible = bibleFor(st);
  if (!bible || info.length > MAX_BYTES) {
    clearAll(bufferId);
    states.delete(bufferId);
    if (info.length > MAX_BYTES) editor.setStatus(editor.t("status.too_big"));
    return;
  }
  const text = await editor.getBufferText(bufferId);
  st.analysis = analyze(text, bible);
  st.dirty = false;
  st.card = "";
  editor.clearVirtualTextNamespace(bufferId, NS_CARD);
  paint(bufferId);
  if (bufferId === editor.getActiveBufferId()) updateCard(bufferId, editor.getCursorPosition());
  if (panelSource === bufferId) renderPanel();
}

function clearAll(bufferId: number): void {
  editor.clearNamespace(bufferId, NS_LENS);
  editor.clearNamespace(bufferId, NS_SPOT);
  editor.clearVirtualTextNamespace(bufferId, NS_CARD);
}

function paint(bufferId: number): void {
  const st = states.get(bufferId);
  editor.clearNamespace(bufferId, NS_LENS);
  if (!st || !st.analysis) return;
  const a = st.analysis;
  let lo = 0;
  let hi = Number.MAX_SAFE_INTEGER;
  if (a.length > PAINT_ALL_BELOW) {
    lo = Math.max(0, st.top - PAINT_BEFORE);
    hi = st.top + PAINT_AFTER;
  }
  st.lo = lo;
  st.hi = hi;
  for (const m of a.mentions) {
    if (m.end < lo || m.start > hi) continue;
    editor.addOverlay(bufferId, NS_LENS, m.start, m.end, { fg: colour(m.entry.cat), bold: true });
  }
  for (const d of a.drifts) {
    if (d.end < lo || d.start > hi) continue;
    editor.addOverlay(bufferId, NS_LENS, d.start, d.end, { fg: DRIFT_FG, underline: true, italic: true });
  }
  paintSpot(bufferId);
}

function paintSpot(bufferId: number): void {
  const st = states.get(bufferId);
  editor.clearNamespace(bufferId, NS_SPOT);
  if (!st || !st.analysis || st.spot < 0) return;
  for (const m of st.analysis.mentions) {
    if (m.entry.id !== st.spot || m.end < st.lo || m.start > st.hi) continue;
    editor.addOverlay(bufferId, NS_SPOT, m.start, m.end, { bg: SPOT_BG[m.entry.cat % SPOT_BG.length] });
  }
}

function mentionAt(a: Analysis, pos: number): Mention | null {
  let lo = 0;
  let hi = a.mentions.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const m = a.mentions[mid];
    if (pos < m.start) hi = mid - 1;
    else if (pos > m.end) lo = mid + 1;
    else return m;
  }
  return null;
}

function driftAt(a: Analysis, pos: number): Drift | null {
  for (const d of a.drifts) if (pos >= d.start && pos <= d.end) return d;
  return null;
}

function trunc(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
}

function cardSegments(m: Mention, a: Analysis): [string, Record<string, unknown>[]] {
  const e = m.entry;
  const all = a.mentions.filter((x) => x.entry.id === e.id);
  const idx = all.findIndex((x) => x.start === m.start) + 1;
  const segs: [string, Record<string, unknown>][] = [
    ["    ◆ ", { fg: colour(e.cat) }],
    [e.name, { fg: colour(e.cat), bold: true }],
    ["  " + e.category, { fg: DIM, italic: true }],
  ];
  if (e.tagline) segs.push(["  — " + trunc(e.tagline, 90), { fg: CARD_FG }]);
  segs.push(["   " + editor.t("card.count", { i: String(idx), n: String(all.length) }), { fg: DIM }]);
  return layout(segs);
}

function driftSegments(d: Drift): [string, Record<string, unknown>[]] {
  const segs: [string, Record<string, unknown>][] = [
    ["    ✎ ", { fg: DRIFT_FG }],
    [editor.t("card.drift", { word: d.word }), { fg: DRIFT_FG, italic: true }],
    [" " + editor.t("card.did_you_mean") + " ", { fg: DIM }],
    [d.guessWord, { fg: colour(d.guess.cat), bold: true }],
  ];
  if (d.guessWord !== d.guess.name) segs.push(["  (" + d.guess.name + ")", { fg: DIM }]);
  return layout(segs);
}

function layout(segs: [string, Record<string, unknown>][]): [string, Record<string, unknown>[]] {
  let text = "";
  const textOverlays: Record<string, unknown>[] = [];
  let off = 0;
  for (const [t, style] of segs) {
    const n = editor.utf8ByteLength(t);
    textOverlays.push({ start: off, end: off + n, ...style });
    text += t;
    off += n;
  }
  return [text, textOverlays];
}

function updateCard(bufferId: number, pos: number): void {
  const st = states.get(bufferId);
  if (!st || !st.analysis) return;
  const a = st.analysis;
  const m = mentionAt(a, pos);
  const d = m ? null : driftAt(a, pos);
  const spot = m ? m.entry.id : -1;
  if (spot !== st.spot) {
    st.spot = spot;
    paintSpot(bufferId);
  }
  const key = m ? `m${m.start}` : d ? `d${d.start}` : "";
  if (key === st.card) return;
  const had = st.card !== "";
  st.card = key;
  editor.clearVirtualTextNamespace(bufferId, NS_CARD);
  if (!m && !d) {
    if (had) editor.setStatus("");
    return;
  }
  const showInline = cfg().inline_card !== false;
  if (m) {
    const e = m.entry;
    const [text, textOverlays] = cardSegments(m, a);
    if (showInline) editor.addVirtualLine(bufferId, m.start, text, { textOverlays }, false, NS_CARD, 0);
    editor.setStatus(`◆ ${e.name} · ${e.category}${e.tagline ? " — " + trunc(e.tagline, 120) : ""}`);
  } else if (d) {
    const [text, textOverlays] = driftSegments(d);
    if (showInline) editor.addVirtualLine(bufferId, d.start, text, { textOverlays }, false, NS_CARD, 0);
    editor.setStatus("✎ " + editor.t("card.drift", { word: d.word }) + " " + editor.t("card.did_you_mean") + " " + d.guessWord);
  }
}

/** Move the cursor and show the card there (plugin moves fire no cursor_moved). */
function jump(bufferId: number, pos: number): void {
  editor.setBufferCursor(bufferId, pos);
  updateCard(bufferId, pos);
}

function schedule(bufferId: number): void {
  const st = states.get(bufferId);
  if (!st) return;
  st.dirty = true;
  const delay = st.analysis && st.analysis.length > PAINT_ALL_BELOW ? SETTLE_MS * 3 : SETTLE_MS;
  if (settleTimer === null) settleTimer = editor.setTimeout(delay, "story_bible_settle");
}

registerHandler("story_bible_settle", async () => {
  settleTimer = null;
  for (const [id, st] of states) if (st.dirty) await refresh(id);
});

editor.on("after_insert", (d) => schedule(d.buffer_id));
editor.on("after_delete", (d) => schedule(d.buffer_id));
editor.on("after_file_revert", (d) => schedule(d.buffer_id));
editor.on("cursor_moved", (d) => {
  const st = states.get(d.buffer_id);
  if (!st || st.dirty) return;
  updateCard(d.buffer_id, d.new_position);
});
editor.on("viewport_changed", (d) => {
  const st = states.get(d.buffer_id);
  if (!st || !st.analysis || st.analysis.length <= PAINT_ALL_BELOW) return;
  st.top = d.top_byte;
  const needBefore = st.lo > 0 && d.top_byte < st.lo + 2048;
  const needAfter = d.top_byte + 12 * 1024 > st.hi;
  if (needBefore || needAfter) paint(d.buffer_id);
});
editor.on("after_file_save", (d) => {
  // Saving the bible re-reads it and re-lights every chapter that uses it.
  if (!bibles.has(d.path) && !isBibleFile(d.path)) return;
  bibleOfDir.clear();
  loadBible(d.path, true);
  for (const [id, st] of states) if (st.bible === d.path) void refresh(id);
  for (const b of editor.listBuffers()) {
    if (!b.is_virtual && b.path && !states.has(b.id)) autoEnable(b.id, b.path);
  }
  const b = bibles.get(d.path);
  if (b) editor.setStatus(editor.t("status.reloaded", { n: String(b.entries.length) }));
});
editor.on("buffer_activated", (d) => {
  const st = states.get(d.buffer_id);
  if (st && !st.dirty) updateCard(d.buffer_id, editor.getCursorPosition());
  if (panelBufferId !== null && d.buffer_id !== panelBufferId && states.has(d.buffer_id)) {
    panelSource = d.buffer_id;
    renderPanel();
  }
});
editor.on("buffer_closed", (d) => {
  states.delete(d.buffer_id);
  if (d.buffer_id === panelBufferId) {
    panelBufferId = null;
    panelSplitId = null;
  }
});

// ─── Cast panel ─────────────────────────────────────────────────────────────

const STRIP_W = 26;
const SPARK = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

function strip(positions: number[], length: number): string {
  const bins = new Array<number>(STRIP_W).fill(0);
  for (const p of positions) bins[Math.min(STRIP_W - 1, Math.floor((p / Math.max(1, length)) * STRIP_W))]++;
  const max = Math.max(...bins);
  return bins.map((n) => (n === 0 ? "·" : SPARK[Math.min(SPARK.length - 1, Math.ceil((n / max) * SPARK.length) - 1)])).join("");
}

function castEntries(bufferId: number): TextPropertyEntry[] {
  const st = states.get(bufferId);
  const out: TextPropertyEntry[] = [];
  const info = editor.getBufferInfo(bufferId);
  const name = info?.path ? editor.pathBasename(info.path) : editor.t("panel.untitled");
  out.push({ text: " ◆ " + editor.t("panel.title") + " · " + name + "\n", style: { fg: PALETTE[0], bold: true } });
  const bible = st ? bibleFor(st) : null;
  if (!st || !st.analysis || !bible) {
    out.push({ text: "\n " + editor.t("panel.no_bible") + "\n", style: { fg: DIM } });
    return out;
  }
  const a = st.analysis;
  const present = new Set(a.mentions.map((m) => m.entry.id));
  out.push({
    text:
      " " +
      editor.t("panel.subtitle", {
        bible: editor.pathBasename(bible.path),
        entries: String(bible.entries.length),
        here: String(present.size),
        mentions: String(a.mentions.length),
      }) +
      "\n",
    style: { fg: DIM, italic: true },
  });
  const nameW = Math.min(22, Math.max(10, ...bible.entries.map((e) => e.name.length)));
  out.push({
    text: "",
    segments: [
      { text: " ".repeat(nameW + 10), style: { fg: DIM } },
      { text: editor.t("panel.start") + " ".repeat(Math.max(1, STRIP_W - editor.t("panel.start").length - editor.t("panel.end").length)) + editor.t("panel.end") + "\n", style: { fg: DIM } },
    ],
  });

  bible.categories.forEach((cat, ci) => {
    const es = bible.entries.filter((e) => e.cat === ci);
    if (es.length === 0) return;
    out.push({ text: "\n " + cat.toUpperCase() + "\n", style: { fg: colour(ci), bold: true } });
    const rows = es
      .map((e) => ({ e, pos: a.mentions.filter((m) => m.entry.id === e.id).map((m) => m.start) }))
      .sort((x, y) => y.pos.length - x.pos.length || x.e.id - y.e.id);
    for (const { e, pos } of rows) {
      const label = trunc(e.name, nameW).padEnd(nameW, " ");
      if (pos.length === 0) {
        out.push({
          text: "",
          segments: [
            { text: "   " + label, style: { fg: DIM } },
            { text: "     —  " + editor.t("panel.absent") + "\n", style: { fg: DIM, italic: true } },
          ],
          properties: { story_bible_entry: e.id },
        });
        continue;
      }
      const first = lineOf(a, pos[0]) + 1;
      out.push({
        text: "",
        segments: [
          { text: "   " + label, style: { fg: colour(ci), bold: true } },
          { text: String(pos.length).padStart(5, " ") + "  ", style: { bold: true } },
          { text: strip(pos, a.length), style: { fg: colour(ci) } },
          { text: "  " + editor.t("panel.first", { line: String(first) }) + "\n", style: { fg: DIM } },
        ],
        properties: { story_bible_entry: e.id, story_bible_pos: pos[0] },
      });
    }
  });

  if (a.drifts.length > 0) {
    out.push({ text: "\n ✎ " + editor.t("panel.drift").toUpperCase() + "\n", style: { fg: DRIFT_FG, bold: true } });
    const byWord = new Map<string, Drift[]>();
    for (const d of a.drifts) byWord.set(d.word, [...(byWord.get(d.word) ?? []), d]);
    for (const [w, ds] of byWord) {
      const d = ds[0];
      out.push({
        text: "",
        segments: [
          { text: "   " + trunc(w, nameW).padEnd(nameW, " "), style: { fg: DRIFT_FG, italic: true } },
          { text: ("×" + ds.length).padStart(5, " ") + "  ", style: { bold: true } },
          { text: "→ ", style: { fg: DIM } },
          { text: d.guessWord, style: { fg: colour(d.guess.cat), bold: true } },
          { text: "?  " + editor.t("panel.first", { line: String(lineOf(a, d.start) + 1) }) + "\n", style: { fg: DIM } },
        ],
        properties: { story_bible_pos: d.start },
      });
    }
  }
  out.push({ text: "\n " + editor.t("panel.footer") + "\n", style: { fg: DIM, italic: true } });
  return out;
}

function renderPanel(): void {
  if (panelBufferId === null || panelSource === null) return;
  if (!editor.getBufferInfo(panelBufferId)) {
    panelBufferId = null;
    return;
  }
  editor.setVirtualBufferContent(panelBufferId, castEntries(panelSource));
}

function closePanel(): void {
  if (panelSplitId !== null) editor.closeSplit(panelSplitId);
  if (panelBufferId !== null) editor.closeBuffer(panelBufferId, true);
  panelBufferId = null;
  panelSplitId = null;
}

// ─── Enabling ───────────────────────────────────────────────────────────────

async function enable(bufferId: number, quiet = false): Promise<State | null> {
  const info = editor.getBufferInfo(bufferId);
  if (!info || info.is_virtual || !info.path) {
    if (!quiet) editor.setStatus(editor.t("status.not_file"));
    return null;
  }
  if (isBibleFile(info.path)) {
    if (!quiet) editor.setStatus(editor.t("status.is_bible"));
    return null;
  }
  if (info.length > MAX_BYTES) {
    if (!quiet) editor.setStatus(editor.t("status.too_big"));
    return null;
  }
  let st = states.get(bufferId);
  if (!st) {
    const bp = findBiblePath(info.path);
    if (!bp || !loadBible(bp)) {
      if (!quiet) editor.setStatus(editor.t("status.no_bible"));
      return null;
    }
    const vp = editor.getViewport();
    const top = vp && bufferId === editor.getActiveBufferId() ? vp.topByte : 0;
    st = { bible: bp, analysis: null, dirty: true, spot: -1, card: "", top, lo: 0, hi: 0 };
    states.set(bufferId, st);
  }
  await refresh(bufferId);
  return states.get(bufferId) ?? null;
}

function summary(st: State): string {
  const a = st.analysis;
  const b = bibleFor(st);
  if (!a || !b) return "";
  const present = new Set(a.mentions.map((m) => m.entry.id)).size;
  return editor.t("status.summary", {
    bible: editor.pathBasename(b.path),
    here: String(present),
    entries: String(b.entries.length),
    mentions: String(a.mentions.length),
    drift: String(a.drifts.length),
  });
}

// ─── Commands ───────────────────────────────────────────────────────────────

registerHandler("story_bible_toggle", async () => {
  const bufferId = editor.getActiveBufferId();
  if (bufferId === panelBufferId) return;
  if (states.has(bufferId)) {
    states.delete(bufferId);
    clearAll(bufferId);
    editor.setStatus(editor.t("status.off"));
    return;
  }
  const st = await enable(bufferId);
  if (st) editor.setStatus("◆ " + editor.t("status.on") + " · " + summary(st));
});

registerHandler("story_bible_cast", async () => {
  const bufferId = editor.getActiveBufferId();
  if (bufferId === panelBufferId) {
    closePanel();
    return;
  }
  const st = states.get(bufferId) ?? (await enable(bufferId));
  if (!st) return;
  panelSource = bufferId;
  const entries = castEntries(bufferId);
  if (panelBufferId !== null && editor.getBufferInfo(panelBufferId)) {
    editor.setVirtualBufferContent(panelBufferId, entries);
  } else {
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
  }
  editor.setStatus(summary(st));
});

registerHandler("story_bible_cast_close", () => closePanel());

registerHandler("story_bible_cast_goto", () => {
  if (panelBufferId === null || panelSource === null) return;
  const props = editor.getTextPropertiesAtCursor(panelBufferId);
  const hit = props.find((p) => typeof p.story_bible_pos === "number");
  if (!hit) {
    editor.setStatus(editor.t("status.absent_here"));
    return;
  }
  const source = panelSource;
  closePanel();
  editor.showBuffer(source);
  jump(source, hit.story_bible_pos as number);
});

async function currentState(): Promise<[number, State] | null> {
  const bufferId = editor.getActiveBufferId();
  const st = states.get(bufferId) ?? (await enable(bufferId));
  if (!st || !st.analysis) return null;
  return [bufferId, st];
}

registerHandler("story_bible_next", async () => {
  const cur = await currentState();
  if (!cur) return;
  const [bufferId, st] = cur;
  const a = st.analysis as Analysis;
  if (a.mentions.length === 0) {
    editor.setStatus(editor.t("status.no_mentions"));
    return;
  }
  const pos = editor.getCursorPosition();
  const here = mentionAt(a, pos);
  const pool = here ? a.mentions.filter((m) => m.entry.id === here.entry.id) : a.mentions;
  const after = pool.find((m) => m.start > (here ? here.end : pos));
  const next = after ?? pool[0];
  jump(bufferId, next.start);
  const own = a.mentions.filter((m) => m.entry.id === next.entry.id);
  const i = own.indexOf(next) + 1;
  editor.setStatus(editor.t("status.mention", { name: next.entry.name, i: String(i), n: String(own.length) }) + (after ? "" : " · " + editor.t("status.wrapped")));
});

registerHandler("story_bible_next_drift", async () => {
  const cur = await currentState();
  if (!cur) return;
  const [bufferId, st] = cur;
  const a = st.analysis as Analysis;
  if (a.drifts.length === 0) {
    editor.setStatus(editor.t("status.no_drift"));
    return;
  }
  const pos = editor.getCursorPosition();
  const here = driftAt(a, pos);
  const next = a.drifts.find((d) => (here ? d.start > here.start : d.start >= pos)) ?? a.drifts[0];
  jump(bufferId, next.start);
});

registerHandler("story_bible_open_entry", async () => {
  const bufferId = editor.getActiveBufferId();
  const st = states.get(bufferId);
  if (!st) {
    const info = editor.getBufferInfo(bufferId);
    const bp = info?.path ? findBiblePath(info.path) : null;
    if (bp) editor.openFile(bp);
    else editor.setStatus(editor.t("status.no_bible"));
    return;
  }
  const m = st.analysis ? mentionAt(st.analysis, editor.getCursorPosition()) : null;
  if (m) editor.openFile(st.bible, m.entry.line + 1, 1);
  else editor.openFile(st.bible);
});

registerHandler("story_bible_add", async () => {
  // Pin the word under the cursor as a new entry: opens the bible with a
  // fresh heading for you to fill in. Nothing is written but the name.
  const bufferId = editor.getActiveBufferId();
  const info = editor.getBufferInfo(bufferId);
  if (!info || info.is_virtual || !info.path) {
    editor.setStatus(editor.t("status.not_file"));
    return;
  }
  const pos = editor.getCursorPosition();
  const from = Math.max(0, pos - 64);
  const to = Math.min(info.length, pos + 64);
  const around = await editor.getBufferText(bufferId, from, to);
  // byte offset of the cursor inside `around` -> char index
  let ci = 0;
  let b = 0;
  while (ci < around.length && b < pos - from) {
    b += editor.utf8ByteLength(around[ci]);
    ci++;
  }
  let s = ci;
  let e = ci;
  while (s > 0 && /[\p{L}\p{M}'’-]/u.test(around[s - 1])) s--;
  while (e < around.length && /[\p{L}\p{M}'’-]/u.test(around[e])) e++;
  const word = around.slice(s, e).replace(/['’]s$/, "").replace(/^['’-]+|['’-]+$/g, "");
  if (!word) {
    editor.setStatus(editor.t("status.no_word"));
    return;
  }
  let bp = findBiblePath(info.path);
  if (!bp) {
    bp = editor.pathJoin(editor.pathDirname(info.path), "BIBLE.md");
    editor.writeFile(bp, "");
    bibleOfDir.clear();
  }
  const bible = loadBible(bp, true);
  const catLevel = bible ? bible.catLevel : 1;
  const unsorted = editor.t("cat.unsorted");
  const needCat = !bible || bible.lastCategory !== unsorted;
  const heading = (needCat ? `${"#".repeat(catLevel)} ${unsorted}\n\n` : "") + `${"#".repeat(catLevel + 1)} ${word}\n`;
  editor.openFile(bp);
  let bibleBuf = 0;
  for (let i = 0; i < 40 && !bibleBuf; i++) {
    bibleBuf = editor.findBufferByPath(bp);
    if (!bibleBuf) await editor.delay(25);
  }
  const binfo = bibleBuf ? editor.getBufferInfo(bibleBuf) : null;
  if (!binfo) return;
  const tail = binfo.length > 0 ? await editor.getBufferText(bibleBuf, Math.max(0, binfo.length - 2), binfo.length) : "";
  const lead = binfo.length === 0 ? "" : tail.endsWith("\n\n") ? "" : tail.endsWith("\n") ? "\n" : "\n\n";
  const insert = lead + heading;
  editor.insertText(bibleBuf, binfo.length, insert);
  editor.setBufferCursor(bibleBuf, binfo.length + editor.utf8ByteLength(insert));
  editor.setStatus(editor.t("status.added", { word }));
});

registerHandler("story_bible_reload", async () => {
  bibles.clear();
  bibleOfDir.clear();
  for (const [id] of states) await refresh(id);
  const bufferId = editor.getActiveBufferId();
  const st = states.get(bufferId) ?? (await enable(bufferId));
  if (st) editor.setStatus(editor.t("status.reloaded", { n: String(bibleFor(st)?.entries.length ?? 0) }) + " · " + summary(st));
});

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "story_bible_toggle", null);
editor.registerCommand("%cmd.cast", "%cmd.cast_desc", "story_bible_cast", null);
editor.registerCommand("%cmd.next", "%cmd.next_desc", "story_bible_next", null);
editor.registerCommand("%cmd.next_drift", "%cmd.next_drift_desc", "story_bible_next_drift", null);
editor.registerCommand("%cmd.open_entry", "%cmd.open_entry_desc", "story_bible_open_entry", null);
editor.registerCommand("%cmd.add", "%cmd.add_desc", "story_bible_add", null);
editor.registerCommand("%cmd.reload", "%cmd.reload_desc", "story_bible_reload", null);

editor.defineMode(
  PANEL_MODE,
  [
    ["q", "story_bible_cast_close"],
    ["Escape", "story_bible_cast_close"],
    ["Return", "story_bible_cast_goto"],
  ],
  true,
  false,
  true,
);

// ─── Settings ───────────────────────────────────────────────────────────────

editor.defineConfigBoolean("auto_enable", {
  default: true,
  description: "Light up prose files (.md, .txt, .fountain, .org, …) automatically when a BIBLE.md, story-bible.md or codex.md sits in their folder or a parent folder.",
});
editor.defineConfigBoolean("inline_card", {
  default: true,
  description: "Show the entry's note on a line under the cursor when it rests on a name (otherwise only in the status bar).",
});
editor.defineConfigBoolean("case_sensitive", {
  default: true,
  description: "Match names with their capitals only, so 'Quill' the character is not confused with 'quill' the pen.",
});

const PROSE_EXT = /\.(md|markdown|mdx|txt|text|fountain|spmd|org|rst|adoc|tex)$/i;

function autoEnable(bufferId: number, path: string): void {
  if (cfg().auto_enable === false || !PROSE_EXT.test(path) || states.has(bufferId) || isBibleFile(path)) return;
  void enable(bufferId, true);
}

editor.on("after_file_open", (d) => autoEnable(d.buffer_id, d.path));
for (const b of editor.listBuffers()) {
  if (!b.is_virtual && b.path) autoEnable(b.id, b.path);
}

editor.debug("Story Bible plugin loaded");
